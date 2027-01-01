import { compileResolvedCondition } from '../resolved-condition-compiler.js';
/** A recursive include is a correlated scalar aggregate, never a root JOIN. */

import {
	type ResolvedCondition,
	type ResolvedRange,
	toColumnList,
} from '@dbsp/types';
import type { Node, SelectStmt } from '@pgsql/types';
import {
	buildChunkedJsonObject,
	coalesceExpr,
	emptyJsonArrayNode,
	funcCall,
	nullConstNode,
	sortBy,
	sqlColumnRef,
	sqlRangeVar,
	sqlResTarget,
	stringConstNode,
	typeCast,
} from '../ast-helpers.js';
import {
	assertDeclaredTableNameable,
	queryScope,
	rangeBinding,
} from '../binding-registry.js';
import { truncateIdentifier } from '../column-metadata.js';
import type {
	CompilerContext,
	CompilerState,
	Decision,
	IncludeResult,
} from '../handlers/types.js';
import {
	createCompilerState,
	expressionQualifiedColumnRef,
} from '../handlers/types.js';
import { allocateScopeAlias } from '../handlers/where/exists.js';
import { includedValueNode } from '../included-values.js';
import {
	requireRelationTargetColumns,
	resolveRelationTarget,
} from '../relation-target-projection.js';
import {
	queryLocal,
	resolveDeclaredIdentifier,
	type SqlIdentifier,
} from '../sql-identifier.js';
import { buildRecursiveCte } from './cte-compiler.js';

export function compileRecursiveInclude(
	decision: Decision,
	ctx: CompilerContext,
	state: CompilerState = createCompilerState(),
): IncludeResult {
	const options = decision.recursiveInclude!;
	const table = decision.targetTable!;
	const relation = decision.relation!;
	const maxDepth = options.maxDepth ?? 100;
	const pk = toColumnList(decision.parentKey);
	const fk = toColumnList(decision.foreignKey);
	if (pk.length !== 1 || fk.length !== 1)
		throw new Error(
			'Recursive include requires a single parentKey and foreignKey',
		);
	const target = resolveRelationTarget(queryLocal(table), ctx);
	if (target.cteName !== undefined)
		throw new Error('Recursive include of a binding target is not supported');
	const tableName = resolveDeclaredIdentifier(
		ctx.declaredNames,
		ctx.dbCasing ?? 'preserve',
		{ kind: 'table', table },
	);
	assertDeclaredTableNameable(
		table,
		tableName,
		ctx.scope,
		ctx.bindingNames,
		ctx.schema !== undefined,
	);
	if (decision.columns?.length === 0)
		throw new Error(
			'Recursive include option select requires at least one field',
		);
	const columns =
		decision.columns?.length && !decision.columns.includes('*')
			? decision.columns
			: ctx.model?.getTable(table)?.columns.map((c) => c.name);
	if (!columns?.length)
		throw new Error(
			'Recursive include requires model columns or explicit select',
		);
	const walkColumns = [
		...new Set([
			...columns,
			pk[0]!,
			fk[0]!,
			...toColumnList(ctx.model?.getTable(table)?.primaryKey),
		]),
	];
	requireRelationTargetColumns(
		target,
		walkColumns.map(queryLocal),
		'traversal column',
		relation,
	);
	const declared = (column: string) =>
		resolveDeclaredIdentifier(ctx.declaredNames, ctx.dbCasing ?? 'preserve', {
			kind: 'column',
			table,
			column,
		});
	const dbPk = declared(pk[0]!);
	const dbFk = declared(fk[0]!);
	const outer = ctx.currentAlias ?? ctx.rootTable;
	const cycle = ctx.compilerDialect?.recursiveIncludeCycle;
	const json = ctx.compilerDialect?.includeJson;
	const fold = cycle && ctx.compilerDialect?.foldIdentifier;
	const foldName = fold ?? ((name: string) => name);
	const scopeNames = [...(ctx.bindingNames ?? []), ...state.ctes.keys()];
	const privateRanges = fold
		? new Set(
				[
					outer,
					tableName,
					...scopeNames,
					...(ctx.scope?.bindings.keys() ?? []),
				].map(fold),
			)
		: undefined;
	const allocate = (base: string) => {
		const candidate = (suffix: number) => {
			const postfix = suffix === 0 ? '' : `_${suffix}`;
			// Reserve the ASCII suffix bytes before shortening the UTF-8 base.
			return truncateIdentifier(base, 63 - postfix.length) + postfix;
		};
		if (!fold || !privateRanges)
			return queryLocal(
				allocateScopeAlias(ctx, state, candidate, 0, scopeNames),
			);
		let alias = candidate(0);
		for (let suffix = 1; privateRanges.has(fold(alias)); suffix++)
			alias = candidate(suffix);
		privateRanges.add(fold(alias));
		return queryLocal(alias);
	};
	const modelColumns = ctx.model?.getTable(table)?.columns;
	const unavailable = new Set(
		(modelColumns?.map((column) => column.name) ?? walkColumns).flatMap(
			(column) => [foldName(column), foldName(declared(column))],
		),
	);
	const internal = (base: string) => {
		let candidate = base;
		for (let suffix = 1; unavailable.has(foldName(candidate)); suffix++)
			candidate = `${base}_${suffix}`;
		unavailable.add(foldName(candidate));
		return queryLocal(candidate);
	};
	const depthName = internal('__depth');
	const visitedName = internal('__visited');
	const nodeTextName = internal('__node_text');
	const parentTextName = internal('__parent_text');
	let renamedColumns: Map<SqlIdentifier, SqlIdentifier> | undefined;
	if (cycle?.hasUnstableOutputName) {
		for (const column of walkColumns) {
			const name = declared(column);
			if (cycle.hasUnstableOutputName(name)) {
				renamedColumns ??= new Map();
				renamedColumns.set(name, internal('__dbsp_walk_column'));
			}
		}
	}
	const walkName = (column: SqlIdentifier) =>
		renamedColumns?.get(column) ?? column;
	for (const column of walkColumns) {
		if (
			modelColumns &&
			!modelColumns.some((candidate) => candidate.name === column)
		)
			throw new Error(
				`Recursive include '${relation}' cannot compile column '${column}' on table '${table}'`,
			);
	}
	const declaration = (column: string) => {
		const field = modelColumns?.find(({ name }) => name === column);
		if (!field) throw new Error(`Missing declared include column "${column}".`);
		return field;
	};
	const resolved = decision.payloadShape!;
	const jsonAlias = resolved.outputLabel;
	const include = decision.resolvedInclude;
	const ranges = include?.recursiveRanges;
	const anchorRange = include?.targetRange;
	const walk =
		fold || !ranges
			? allocate(ranges?.walk.alias ?? `${relation}_walk`)
			: queryLocal(ranges.walk.alias);
	const innerAlias =
		fold || !ranges
			? allocate(ranges?.next.alias ?? '__n')
			: queryLocal(ranges.next.alias);
	const anchorAlias =
		fold && anchorRange && ranges && anchorRange.alias !== ranges.next.alias
			? allocate(anchorRange.alias)
			: innerAlias;
	const compileFilter = (
		condition: ResolvedCondition,
		range: ResolvedRange,
		alias: SqlIdentifier,
	) => {
		if (!cycle) return compileResolvedCondition(condition, ctx, state);
		const scope = queryScope([]);
		const filter = compileResolvedCondition(
			condition,
			{
				...ctx,
				currentAlias: range.alias,
				scope: {
					...scope,
					ranges: new Map([
						[range.alias, rangeBinding(alias, range.table, undefined)],
					]),
				},
			},
			state,
		);
		return (
			ctx.compilerDialect?.lowerPredicateBody?.(
				{ ...range, alias },
				filter,
				state.parameters,
			) ?? filter
		);
	};
	const col = (alias: string, column: string) =>
		sqlColumnRef(queryLocal(column), queryLocal(alias));
	const { cte } = buildRecursiveCte({
		cteAlias: walk,
		...(anchorRange &&
			ranges?.anchorDefaultFilter && {
				anchorWhere: compileFilter(
					ranges.anchorDefaultFilter,
					anchorRange,
					anchorAlias,
				),
			}),
		...(ranges?.stepDefaultFilter && {
			stepWhere: compileFilter(
				ranges.stepDefaultFilter,
				ranges.next,
				innerAlias,
			),
		}),
		internalNames: {
			anchor: anchorAlias,
			node: innerAlias,
			depth: depthName,
			visited: visitedName,
			...(renamedColumns && { columns: renamedColumns }),
		},
		table: tableName,
		pkColumn: dbPk,
		fkColumn: dbFk,
		anchor: { mode: 'standalone' },
		isAncestors: options.direction === 'ancestors',
		maxDepth,
		selectColumns: walkColumns.map(declared),
		ctx,
		correlation: {
			seed: expressionQualifiedColumnRef(
				options.direction === 'ancestors' ? fk[0]! : pk[0]!,
				outer,
				ctx,
			),
			rootId: expressionQualifiedColumnRef(pk[0]!, outer, ctx),
		},
	});
	const identityColumn = (role: 'node' | 'parent') =>
		resolved.privateFields!.find((field) => field.role === role)!.physicalName;
	const identityTargets = (alias: string) => [
		sqlResTarget(
			typeCast(col(alias, identityColumn('node')), 'text'),
			nodeTextName,
		),
		sqlResTarget(
			typeCast(col(alias, identityColumn('parent')), 'text'),
			parentTextName,
		),
	];
	const walkQuery = (
		cte as { CommonTableExpr: { ctequery: { SelectStmt: SelectStmt } } }
	).CommonTableExpr.ctequery.SelectStmt;
	walkQuery.larg!.targetList!.push(...identityTargets(anchorAlias));
	walkQuery.rarg!.targetList!.push(...identityTargets(innerAlias));
	const args = resolved.columns.flatMap((column) => {
		const value = col(walk, walkName(queryLocal(column.physicalName)));
		return [
			stringConstNode(column.publicKey),
			json
				? json.encodeValue(value, declaration(column.logicalName))
				: includedValueNode(value, column),
		];
	});
	for (const field of resolved.privateFields!) {
		const value = col(
			walk,
			field.role === 'depth'
				? depthName
				: field.role === 'node'
					? nodeTextName
					: parentTextName,
		);
		args.push(stringConstNode(field.jsonKey), value);
	}
	const payload = json ? json.object(args) : buildChunkedJsonObject(args);
	const orderFields = [
		pk[0]!,
		...toColumnList(ctx.model?.getTable(table)?.primaryKey).filter(
			(column) => declared(column) !== dbPk,
		),
	];
	const aggregate = funcCall(json?.aggregate ?? 'json_agg', [payload], {
		orderBy: [
			sortBy(col(walk, depthName)),
			...orderFields.flatMap((column) => {
				const sort = sortBy(col(walk, walkName(declared(column))));
				return json && 'SortBy' in sort
					? json.order(sort, declaration(column))
					: [sort];
			}),
		],
	});
	const emptyArray = json?.emptyArray ?? emptyJsonArrayNode;
	// Self is a depth-zero output row, separate from the recursive seed.
	if (options.omitSelf === false) {
		const self: SelectStmt = {
			targetList: walkColumns.map((column) =>
				sqlResTarget(
					expressionQualifiedColumnRef(column, outer, ctx),
					walkName(declared(column)),
				),
			),
			fromClause: [],
		};
		const selfKey = expressionQualifiedColumnRef(pk[0]!, outer, ctx);
		self.targetList!.push(
			sqlResTarget({ A_Const: { ival: { ival: 0 } } }, depthName),
			sqlResTarget(
				cycle
					? cycle.seed(selfKey)
					: funcCall('array_remove', [
							{
								A_ArrayExpr: {
									elements: [selfKey],
								},
							},
							nullConstNode(),
						]),
				visitedName,
			),
		);
		self.targetList!.push(...identityTargets(outer));
		const outputWalk = allocate(`${relation}_output`);
		const outputQuery: Node = {
			SelectStmt: {
				op: 'SETOP_UNION',
				all: true,
				larg: {
					targetList: walkColumns.map((column) =>
						sqlResTarget(col(walk, walkName(declared(column)))),
					),
					fromClause: [sqlRangeVar(walk)],
				},
				rarg: self,
			},
		};
		(
			outputQuery as { SelectStmt: SelectStmt }
		).SelectStmt.larg!.targetList!.push(
			sqlResTarget(col(walk, depthName)),
			sqlResTarget(col(walk, visitedName)),
			sqlResTarget(col(walk, nodeTextName)),
			sqlResTarget(col(walk, parentTextName)),
		);
		// Keep the aggregate qualifier stable using a range alias.
		const select: Node = {
			SelectStmt: {
				withClause: {
					recursive: true,
					ctes: [
						cte,
						{ CommonTableExpr: { ctename: outputWalk, ctequery: outputQuery } },
					],
				},
				targetList: [sqlResTarget(aggregate)],
				fromClause: [sqlRangeVar(outputWalk, walk)],
			},
		};
		return {
			targets: [
				sqlResTarget(
					coalesceExpr([
						{ SubLink: { subLinkType: 'EXPR_SUBLINK', subselect: select } },
						emptyArray(),
					]),
					queryLocal(jsonAlias),
				),
			],
		};
	}
	const select: Node = {
		SelectStmt: {
			withClause: { recursive: true, ctes: [cte] },
			targetList: [sqlResTarget(aggregate)],
			fromClause: [sqlRangeVar(walk)],
		},
	};
	return {
		targets: [
			sqlResTarget(
				coalesceExpr([
					{ SubLink: { subLinkType: 'EXPR_SUBLINK', subselect: select } },
					emptyArray(),
				]),
				queryLocal(jsonAlias),
			),
		],
	};
}
