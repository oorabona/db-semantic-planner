import { andExpr } from '../../ast-helpers.js';
import { compileResolvedCondition } from '../../resolved-condition-compiler.js';
/**
 * LATERAL Include Strategy Handler
 *
 * Implements the 'lateral' include strategy using LATERAL subquery.
 * This allows row-by-row evaluation with access to outer query columns.
 *
 * Supports deep nesting via recursive child compilation — each child
 * becomes an additional LEFT JOIN LATERAL that correlates with its parent's alias.
 *
 * Produces: LEFT JOIN LATERAL (SELECT ... WHERE fk = outer.pk) AS alias ON true
 */

import { type ColumnListInput, toColumnList } from '@dbsp/types';
import type { JoinExpr, Node, SelectStmt } from '@pgsql/types';
import {
	sortBy,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlRangeAlias,
	sqlRangeVar,
	sqlResTarget,
} from '../../ast-helpers.js';
import {
	assertDeclaredTableNameable,
	rangeBinding,
	withRanges,
} from '../../binding-registry.js';
import {
	contextScope,
	requireRelationTargetColumns,
	resolveRelationTarget,
} from '../../relation-target-projection.js';
import { queryLocal, resolveDeclaredIdentifier } from '../../sql-identifier.js';
import type {
	CompilerContext,
	CompilerState,
	Decision,
	IncludeHandler,
	IncludeResult,
} from '../types.js';
import { expressionQualifiedColumnRef } from '../types.js';
import { buildKeyCorrelation } from '../where/exists.js';
import {
	includeRequestsWildcard,
	resolveIncludeOrder,
	wildcardAliasColumns,
} from './shared.js';

/**
 * Build column targets for the LATERAL subquery
 */
function buildLateralTargets(
	columns: readonly string[] | undefined,
	alias: string,
	ctx: CompilerContext,
	localTarget = false,
): Node[] {
	if (columns && columns.length > 0 && !columns.includes('*')) {
		return columns.map((col) =>
			sqlResTarget(
				localTarget
					? sqlColumnRef(queryLocal(col), queryLocal(alias))
					: expressionQualifiedColumnRef(col, alias, ctx),
			),
		);
	}

	// Select all columns
	return [sqlResTarget(sqlColumnRefStar(queryLocal(alias)))];
}

/**
 * Build a LATERAL subquery
 */
function buildLateralSubquery(
	targetTable: string,
	innerAlias: string,
	outerAlias: string,
	sourceColumn: ColumnListInput,
	targetColumn: ColumnListInput,
	columns: readonly string[] | undefined,
	limit: number | undefined,
	decision: Decision,
	ctx: CompilerContext,
	state: CompilerState,
): SelectStmt {
	const localTarget = resolveRelationTarget(
		queryLocal(targetTable),
		ctx,
	).cteName;
	const tableName =
		localTarget ??
		resolveDeclaredIdentifier(ctx.declaredNames, ctx.dbCasing ?? 'preserve', {
			kind: 'table',
			table: targetTable,
		});
	if (localTarget === undefined)
		assertDeclaredTableNameable(
			targetTable,
			tableName,
			ctx.scope,
			ctx.bindingNames,
			ctx.schema !== undefined,
		);
	// Build the correlation condition
	// LATERAL can reference outer columns directly
	let whereClause = buildKeyCorrelation(
		innerAlias,
		targetColumn,
		outerAlias,
		sourceColumn,
		ctx,
	);

	const defaultFilter = decision.resolvedInclude?.defaultFilter;
	if (defaultFilter)
		whereClause = andExpr(
			whereClause,
			compileResolvedCondition(defaultFilter, ctx, state),
		);

	// Build target list
	const targetList = buildLateralTargets(
		localTarget === undefined
			? columns
			: columns?.map(
					(column) =>
						decision.payloadShape?.columns.find(
							(output) => output.logicalName === column,
						)?.physicalName ?? column,
				),
		innerAlias,
		ctx,
		localTarget !== undefined,
	);
	const presence = decision.payloadShape?.presence;
	if (presence)
		targetList.push(
			sqlResTarget(
				presence.physicalName
					? sqlColumnRef(
							queryLocal(presence.physicalName),
							queryLocal(innerAlias),
						)
					: { A_Const: { ival: { ival: 1 } } },
				queryLocal(presence.outputLabel),
			),
		);

	const flatOrder =
		decision.resolvedInclude?.outputMode === 'flat'
			? ctx.compilerDialect?.includeFlat?.order
			: undefined;
	const flatOrderTable = flatOrder && ctx.model?.getTable(targetTable);
	return {
		targetList,
		fromClause: [
			sqlRangeVar(
				tableName,
				queryLocal(innerAlias),
				localTarget !== undefined || ctx.schema === undefined
					? undefined
					: queryLocal(ctx.schema),
			),
		],
		whereClause,
		...(limit !== undefined && {
			sortClause: resolveIncludeOrder(
				decision,
				targetTable,
				ctx,
			).entries.flatMap((entry) => {
				const sort = sortBy(
					expressionQualifiedColumnRef(entry.field, innerAlias, ctx),
					entry.direction,
					entry.nulls,
				);
				const column = flatOrderTable?.columns.find(
					({ name }) => name === entry.field,
				);
				return flatOrder && column && 'SortBy' in sort
					? flatOrder(sort, column)
					: [sort];
			}),
		}),
		...(limit !== undefined && {
			limitCount: { A_Const: { ival: { ival: limit } } },
		}),
	};
}

/**
 * Build a LEFT JOIN LATERAL expression
 */
function buildLateralJoin(subquery: Node, lateralAlias: string): Node {
	// Wrap subquery as a RangeSubselect
	const rangeSubselect: Node = {
		RangeSubselect: {
			lateral: true,
			subquery,
			alias: sqlRangeAlias(queryLocal(lateralAlias)),
		},
	};

	// LEFT JOIN LATERAL ... ON true
	const joinExpr: JoinExpr = {
		jointype: 'JOIN_LEFT',
		rarg: rangeSubselect,
		quals: { A_Const: { boolval: { boolval: true } } },
	};

	return { JoinExpr: joinExpr };
}

// Correlation keys are resolved before include emission.

/**
 * Recursively compile a decision and its children into a cascade of LATERAL JOINs.
 *
 * Returns an array of JOIN nodes: [self, child1, grandchild1, child2, ...]
 */
function compileLateralCascade(
	decision: Decision,
	outerAlias: string,
	sourceColumn: ColumnListInput,
	targetColumn: ColumnListInput,
	ctx: CompilerContext,
	state: CompilerState,
): { joins: Node[]; targets: Node[]; lateralAlias: string } {
	const targetTable = decision.targetTable ?? decision.relation;
	if (!targetTable) {
		throw new Error('LATERAL include requires targetTable');
	}
	const target = resolveRelationTarget(queryLocal(targetTable), ctx);
	const columns =
		target.openOutputs && includeRequestsWildcard(decision)
			? ['*']
			: decision.payloadShape
				? [
						...new Set([
							...decision.payloadShape.columns.map((c) => c.logicalName),
							...(decision.children ?? []).flatMap((child) =>
								toColumnList(child.sourceColumn),
							),
						]),
					]
				: decision.columns;
	const limit = typeof decision.limit === 'number' ? decision.limit : undefined;

	requireRelationTargetColumns(
		target,
		toColumnList(targetColumn).map(queryLocal),
		'join key',
		decision.relation,
	);
	if (columns) {
		requireRelationTargetColumns(
			target,
			columns.filter((column) => column !== '*').map(queryLocal),
			'selected column',
			decision.relation,
		);
	}

	// Generate unique aliases
	const existingAliases = state.aliases.size;
	const innerAlias =
		decision.resolvedInclude?.targetRange.alias ??
		`${targetTable}_inner_${existingAliases}`;
	const lateralAlias =
		decision.resolvedInclude?.outputRange.alias ??
		`${targetTable}_lat_${existingAliases}`;
	state.aliases.set(`lateral_${targetTable}_${existingAliases}`, lateralAlias);
	const parentScope = contextScope(ctx);
	const scopedCtx: CompilerContext = {
		...ctx,
		scope: withRanges(parentScope, [
			rangeBinding(queryLocal(innerAlias), targetTable, parentScope),
			rangeBinding(queryLocal(lateralAlias), targetTable, parentScope),
		]),
	};

	// Build the LATERAL subquery
	const subquery = buildLateralSubquery(
		targetTable,
		innerAlias,
		outerAlias,
		sourceColumn,
		targetColumn,
		columns,
		limit,
		decision,
		scopedCtx,
		state,
	);

	const flatJoin =
		decision.resolvedInclude?.outputMode === 'flat'
			? scopedCtx.compilerDialect?.includeFlat?.join
			: undefined;
	const join = flatJoin
		? flatJoin(
				subquery,
				lateralAlias,
				toColumnList(ctx.model?.getTable(targetTable)?.primaryKey).map(
					(field) => ({
						inner: expressionQualifiedColumnRef(field, innerAlias, scopedCtx),
						outer: expressionQualifiedColumnRef(field, lateralAlias, scopedCtx),
					}),
				),
			)
		: buildLateralJoin({ SelectStmt: subquery }, lateralAlias);
	const joins: Node[] = [join];

	// Build outer SELECT targets referencing the lateral alias
	const openWildcard = target.openOutputs && includeRequestsWildcard(decision);
	const targets: Node[] = openWildcard
		? [
				sqlResTarget(sqlColumnRefStar(queryLocal(lateralAlias))),
				...wildcardAliasColumns(decision).map((column) =>
					sqlResTarget(
						sqlColumnRef(
							queryLocal(column.physicalName),
							queryLocal(lateralAlias),
						),
						queryLocal(column.outputLabel),
					),
				),
			]
		: decision.payloadShape
			? decision.payloadShape.columns.map((column) =>
					sqlResTarget(
						sqlColumnRef(
							queryLocal(column.physicalName),
							queryLocal(lateralAlias),
						),
						queryLocal(column.outputLabel),
					),
				)
			: buildLateralTargets(columns, lateralAlias, scopedCtx);

	const presence = decision.payloadShape?.presence;
	if (presence && !openWildcard)
		targets.push(
			sqlResTarget(
				sqlColumnRef(
					queryLocal(presence.outputLabel),
					queryLocal(lateralAlias),
				),
				queryLocal(presence.outputLabel),
			),
		);

	// Recursively compile children
	if (decision.children && decision.children.length > 0) {
		for (const child of decision.children) {
			const childSrc = child.sourceColumn;
			const childTgt = child.targetColumn;
			if (childSrc === undefined || childTgt === undefined)
				throw new Error(
					'LATERAL include requires resolved child correlation keys',
				);

			const childResult = compileLateralCascade(
				child,
				lateralAlias,
				childSrc,
				childTgt,
				scopedCtx,
				state,
			);
			joins.push(...childResult.joins);
			targets.push(...childResult.targets);
		}
	}

	return { joins, targets, lateralAlias };
}

/**
 * LATERAL strategy include handler
 *
 * Uses LATERAL subquery to fetch related records row-by-row.
 * Best for: Complex includes with LIMIT, or when you need correlated access.
 *
 * Supports deep nesting: each child relation produces an additional
 * LEFT JOIN LATERAL that correlates with its parent's lateral alias.
 *
 * Advantages:
 * - Can apply LIMIT per parent row
 * - Avoids row explosion
 * - Can apply complex filtering per row
 * - Supports arbitrarily deep relation chains (| flat)
 */
export const lateralIncludeHandler: IncludeHandler = {
	strategy: 'lateral',

	compile(
		decision: Decision,
		ctx: CompilerContext,
		state: CompilerState,
	): IncludeResult {
		const sourceColumn = toColumnList(decision.sourceColumn);
		if (sourceColumn.length === 0) {
			throw new Error(
				"Missing required column 'sourceColumn' in lateral include",
			);
		}
		const targetColumn = decision.targetColumn;
		if (!targetColumn)
			throw new Error(
				"Missing required column 'targetColumn' in lateral include",
			);
		const outerAlias = ctx.currentAlias ?? ctx.rootTable;

		const { joins, targets } = compileLateralCascade(
			decision,
			outerAlias,
			sourceColumn,
			targetColumn,
			ctx,
			state,
		);

		// First join is the primary, rest are additional (for children)
		const [primary, ...additional] = joins as [Node, ...Node[]];

		return {
			targets,
			lateral: primary,
			join: primary,
			...(additional.length > 0 && { additionalJoins: additional }),
		};
	},
};
