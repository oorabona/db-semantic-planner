/**
 * JSON_AGG Include Strategy Handler
 *
 * Implements the 'json_agg' include strategy using PostgreSQL's json_agg.
 * Uses to_jsonb(__t__) for wildcard row selection, with recursive nesting
 * via jsonb_build_object merge for child relations.
 *
 * Produces: COALESCE((SELECT json_agg(to_jsonb(__t__) [|| jsonb_build_object(...)] ORDER BY __t__.pk ASC NULLS LAST) FROM target AS __t__ WHERE ...), '[]'::json) AS relation
 */

import type { Node } from '@pgsql/types';
import {
	andExpr,
	sqlColumnRef,
	sqlJsonAggSubquery,
	typeCast,
} from '../../ast-helpers.js';
import { rangeBinding, withRanges } from '../../binding-registry.js';
import { includedValueNode } from '../../included-values.js';
import {
	jsonAggContainerShape,
	resolveJsonAggColumnReadHandling,
} from '../../json-agg-read-handling.js';
import { contextScope } from '../../relation-target-projection.js';
import {
	identifierText,
	queryLocal,
	resolveDeclaredIdentifier,
	type SqlIdentifier,
} from '../../sql-identifier.js';
import type {
	CompilerContext,
	CompilerState,
	Decision,
	IncludeHandler,
	IncludeResult,
	ResTargetNode,
} from '../types.js';
import { buildKeyCorrelation } from '../where/exists.js';
import { compileIncludeDefaultFilter, resolveIncludeOrder } from './shared.js';

export function chosenRelationColumnAlias(
	alias: string | undefined,
	defaultRelationColumnLabel: boolean | undefined,
): string | undefined {
	return defaultRelationColumnLabel ? undefined : alias;
}

function resolveJsonAggProjection(
	decision: Decision,
	targetTable: string,
	ctx: CompilerContext,
	shape: ReturnType<typeof jsonAggContainerShape>,
): readonly SqlIdentifier[] | undefined {
	const requested = decision.columns;
	const hasExplicitProjection =
		requested !== undefined &&
		(requested.length > 0 || decision.emptyProjection === true) &&
		!(requested.length === 1 && requested[0] === '*');
	if (hasExplicitProjection) {
		return requested.map((column) =>
			column === '*'
				? queryLocal(column)
				: resolveDeclaredIdentifier(
						ctx.declaredNames,
						ctx.dbCasing ?? 'preserve',
						{ kind: 'column', table: targetTable, column },
					),
		);
	}

	const table = ctx.model?.getTable(targetTable);
	const needsExplicitProjection =
		table?.columns.some(
			(column) =>
				resolveJsonAggColumnReadHandling(targetTable, column, shape) !==
				undefined,
		) ?? false;
	if (!needsExplicitProjection || !table) return requested?.map(queryLocal);
	return table.columns.map((column) =>
		resolveDeclaredIdentifier(ctx.declaredNames, ctx.dbCasing ?? 'preserve', {
			kind: 'column',
			table: targetTable,
			column: column.name,
		}),
	);
}

function buildJsonAggColumnValueOverrides(
	targetTable: string,
	columns: readonly SqlIdentifier[] | undefined,
	innerAlias: string,
	ctx: CompilerContext,
	shape: ReturnType<typeof jsonAggContainerShape>,
): ReadonlyMap<string, Node> | undefined {
	if (
		!columns ||
		columns.length === 0 ||
		(columns.length === 1 && identifierText(columns[0]!) === '*')
	)
		return undefined;
	const table = ctx.model?.getTable(targetTable);
	if (!table) return undefined;
	const overrides = new Map<string, Node>();
	for (const columnName of columns) {
		const logicalColumn =
			ctx.declaredNames?.logicalColumn(
				targetTable,
				identifierText(columnName),
			) ?? identifierText(columnName);
		const column = table.columns.find(
			(candidate) => candidate.name === logicalColumn,
		);
		if (
			!column ||
			resolveJsonAggColumnReadHandling(targetTable, column, shape) === undefined
		) {
			continue;
		}
		overrides.set(
			identifierText(columnName),
			typeCast(sqlColumnRef(columnName, queryLocal(innerAlias)), 'text'),
		);
	}
	return overrides.size > 0 ? overrides : undefined;
}

/**
 * Recursively compile a json_agg decision into a ResTarget node.
 * For nested includes, produces nested json_agg with jsonb_build_object merging.
 * Each depth level uses a unique alias (__t0__, __t1__, etc.) to avoid conflicts.
 */
function compileJsonAggRecursive(
	decision: Decision,
	parentAlias: string,
	depth: number,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const innerAlias =
		decision.resolvedInclude?.targetRange.alias ??
		(depth === 0 ? '__t__' : `__t${depth}__`);

	const relation = decision.relation ?? decision.relationName;
	const targetTable = decision.targetTable ?? relation;

	if (!targetTable) {
		throw new Error('JSON_AGG include requires targetTable');
	}
	if (!relation) {
		throw new Error('JSON_AGG include requires relation name');
	}

	if (
		decision.includeSelectForm !== undefined &&
		decision.includeSelectForm !== 'fields' &&
		decision.includeSelectForm !== 'all'
	) {
		throw new Error(
			`JSON_AGG include '${decision.relationPath ?? relation}' does not support select form '${decision.includeSelectForm}'`,
		);
	}

	// Build correlation WHERE based on relation type
	const sourceColumn = decision.sourceColumn;
	const targetColumn = decision.targetColumn;
	if (sourceColumn === undefined || targetColumn === undefined)
		throw new Error('JSON_AGG include requires resolved correlation keys');

	const parentScope = contextScope(ctx);
	const innerCtx: CompilerContext = {
		...ctx,
		rootTable: targetTable,
		currentAlias: innerAlias,
		outerAlias: parentAlias,
		scope: withRanges(parentScope, [
			rangeBinding(queryLocal(innerAlias), targetTable, parentScope),
		]),
	};
	let whereExpr: Node = buildKeyCorrelation(
		innerAlias,
		targetColumn,
		parentAlias,
		sourceColumn,
		innerCtx,
	);

	const defaultFilter = compileIncludeDefaultFilter(
		decision.resolvedInclude,
		innerCtx,
		state,
	);
	if (defaultFilter) whereExpr = andExpr(whereExpr, defaultFilter);

	// Recursively compile children
	let childNodes: { key: SqlIdentifier; node: Node }[] | undefined;
	if (decision.children && decision.children.length > 0) {
		childNodes = [];
		for (const child of decision.children) {
			const childRelation = child.relation ?? child.relationName;
			if (childRelation && child.targetTable && child.relationType) {
				const childResTarget = compileJsonAggRecursive(
					child,
					innerAlias,
					depth + 1,
					innerCtx,
					state,
				);
				// Extract the COALESCE node from the ResTarget wrapper
				const resTarget = childResTarget as ResTargetNode;
				if (resTarget.ResTarget?.val) {
					childNodes.push({
						key: queryLocal(child.payloadShape?.publicKey ?? childRelation),
						node: resTarget.ResTarget.val,
					});
				}
			}
		}
		if (childNodes.length === 0) childNodes = undefined;
	}

	const limit = typeof decision.limit === 'number' ? decision.limit : undefined;
	const resolvedOrder = resolveIncludeOrder(decision, targetTable, innerCtx);
	const limitedOrder = resolvedOrder.entries;

	const shape = jsonAggContainerShape(decision.relationType);
	const jsonDialect = ctx.compilerDialect?.includeJson;
	const table = jsonDialect ? ctx.model?.getTable(targetTable) : undefined;
	// Presence marker allocation compiles a projection without payloads to inspect its labels.
	const labelsOnly =
		jsonDialect !== undefined && decision.payloadShape === undefined;
	let columns = labelsOnly
		? []
		: decision.payloadShape
			? decision.payloadShape.columns.map((column) =>
					queryLocal(column.publicKey),
				)
			: resolveJsonAggProjection(decision, targetTable, innerCtx, shape);
	let columnValueOverrides = decision.payloadShape
		? new Map(
				decision.payloadShape.columns.map((column) => {
					const value = sqlColumnRef(
						queryLocal(column.physicalName),
						queryLocal(innerAlias),
					);
					if (!jsonDialect)
						return [column.publicKey, includedValueNode(value, column)];
					const declared = table?.columns.find(
						(candidate) => candidate.name === column.logicalName,
					);
					if (!declared)
						throw new Error(
							`Missing declared include column "${column.logicalName}".`,
						);
					return [column.publicKey, jsonDialect.encodeValue(value, declared)];
				}),
			)
		: buildJsonAggColumnValueOverrides(
				targetTable,
				columns,
				innerAlias,
				innerCtx,
				shape,
			);

	if (!decision.payloadShape && decision.columnAliases && columns) {
		const values = new Map<string, Node>();
		columns = columns.map((column, index) => {
			const requested = decision.columns?.[index];
			const alias = requested
				? chosenRelationColumnAlias(
						decision.columnAliases?.[requested],
						decision.defaultRelationColumnLabels?.[requested],
					)
				: undefined;
			const key = identifierText(column);
			const output = alias ?? key;
			values.set(
				output,
				columnValueOverrides?.get(key) ??
					sqlColumnRef(column, queryLocal(innerAlias)),
			);
			return alias ? queryLocal(alias) : column;
		});
		columnValueOverrides = values;
	}

	const declaredTarget = resolveDeclaredIdentifier(
		ctx.declaredNames,
		ctx.dbCasing ?? 'preserve',
		{ kind: 'table', table: targetTable },
	);
	return sqlJsonAggSubquery(
		declaredTarget,
		whereExpr,
		queryLocal(decision.payloadShape?.outputLabel ?? `${relation}_json`),
		ctx.schema !== undefined ? queryLocal(ctx.schema) : undefined,
		{
			...(jsonDialect && { jsonDialect }),
			...(childNodes && { childNodes }),
			innerAlias: queryLocal(innerAlias),
			...(limit !== undefined && { limit }),
			...(columns && { columns }),
			...((decision.emptyProjection || labelsOnly) && {
				emptyProjection: true,
			}),
			...(columnValueOverrides && { columnValueOverrides }),
			...(limitedOrder && {
				limitedOrder: limitedOrder.map((entry) => {
					const declaration = table?.columns.find(
						(column) => column.name === entry.field,
					);
					return {
						column: resolveDeclaredIdentifier(
							innerCtx.declaredNames,
							innerCtx.dbCasing ?? 'preserve',
							{ kind: 'column', table: targetTable, column: entry.field },
						),
						...(declaration && { declaration }),
						direction: entry.direction,
						nulls: entry.nulls,
					};
				}),
			}),
			...(resolvedOrder.fallback && { orderByFallback: true }),
		},
	);
}

/**
 * JSON_AGG strategy include handler
 *
 * Uses correlated subquery with json_agg + to_jsonb to embed related records as JSON array.
 * Supports recursive nesting for deep relation traversal.
 *
 * Advantages:
 * - No row explosion (parent row count is preserved)
 * - Full related data in a single column
 * - Recursive nesting via jsonb_build_object merge
 *
 * Disadvantages:
 * - Correlated subquery can be slower for large datasets
 * - JSON manipulation required on client
 */
export const jsonAggIncludeHandler: IncludeHandler = {
	strategy: 'json_agg',

	compile(
		decision: Decision,
		ctx: CompilerContext,
		state: CompilerState,
	): IncludeResult {
		const outerAlias = ctx.currentAlias ?? ctx.rootTable;

		const resTarget = compileJsonAggRecursive(
			decision,
			outerAlias,
			0,
			ctx,
			state,
		);

		return {
			targets: [resTarget],
		};
	},
};
