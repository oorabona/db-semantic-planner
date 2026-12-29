/**
 * Pseudo-Column Expression Handlers
 *
 * Handles hierarchy pseudo-columns that compile to scalar subqueries.
 * - Single-hop: parent, child → LEFT JOIN
 * - Recursive: ascendant, descendant → WITH RECURSIVE scalar subquery
 *
 * Produces scalar subqueries for recursive traversals.
 */

import type { CommonTableExpr, Node, SelectStmt, SubLink } from '@pgsql/types';
import { requiredColumn } from '../../assert-field.js';
import {
	binaryExpr,
	coalesceExpr,
	emptyJsonArrayNode,
	eqExpr,
	funcCall,
	integerNode,
	sortBy,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlResTarget,
} from '../../ast-helpers.js';
import { sourceBindingFor } from '../../binding-registry.js';
import {
	requireRelationTargetColumns,
	resolveRelationTarget,
} from '../../relation-target-projection.js';
import {
	queryLocal,
	resolveDeclaredIdentifier,
	type SqlIdentifier,
} from '../../sql-identifier.js';
import type {
	CompilerState,
	Decision,
	ExpressionCompilerContext,
	ExpressionHandler,
} from '../types.js';
import { emittedRange, expressionColumnIdentifier } from '../types.js';

// ============================================================================
// Helper: Build Recursive CTE
// ============================================================================

/**
 * The schema of the table that a traversal walks. A binding that has the name
 * of the table in the model leaves it out only when the physical name, which
 * is the one written, is the name of a visible binding too.
 */
function traversalSchema(
	table: string,
	dbTable: SqlIdentifier,
	ctx: ExpressionCompilerContext,
): SqlIdentifier | undefined {
	return ctx.schema === undefined ||
		(sourceBindingFor(ctx.scope, queryLocal(table)) !== undefined &&
			sourceBindingFor(ctx.scope, dbTable) !== undefined)
		? undefined
		: queryLocal(ctx.schema);
}

/**
 * A qualifier is either a query-local range variable/CTE or a declared table.
 * Only the latter crosses the physical-name boundary.  Keeping this decision
 * here prevents pseudo traversals from silently changing a binding such as
 * `activeCategories` into a non-existent `active_categories` range variable.
 */
function emittedQualifier(
	ctx: ExpressionCompilerContext,
	qualifier: string,
): SqlIdentifier {
	return emittedRange(qualifier, ctx).qualifier;
}

function emittedQualifierColumn(
	ctx: ExpressionCompilerContext,
	qualifier: string,
	column: string,
): SqlIdentifier {
	return expressionColumnIdentifier(
		column,
		emittedRange(qualifier, ctx),
		ctx.declaredNames,
	);
}

/**
 * Configuration for recursive CTE builder
 */
export interface RecursiveCteConfig {
	cteAlias: string;
	table: string;
	pkColumn: string;
	fkColumn: string;
	outerAlias: string;
	outerSeedColumn?: string;
	isAncestors: boolean;
	maxDepth: number;
	selectColumn: string;
	ctx: ExpressionCompilerContext;
	bindingScalar?: true;
}

/**
 * Build a WITH RECURSIVE scalar subquery for hierarchy traversal.
 *
 * Generates:
 * ```sql
 * (WITH RECURSIVE __rc AS (
 *   -- Anchor: start from FK (ancestors) or PK (descendants)
 *   SELECT t.*, 1 AS __depth, ARRAY[t.pk] AS __visited
 *   FROM table t
 *   WHERE t.pk = outer.fk (ancestors) OR t.fk = outer.pk (descendants)
 *
 *   UNION ALL
 *
 *   -- Recursive: traverse up/down
 *   SELECT n.*, __rc.__depth + 1, __rc.__visited || n.pk
 *   FROM __rc
 *   INNER JOIN table n ON n.pk = __rc.fk (ancestors) OR n.fk = __rc.pk (descendants)
 *   WHERE __rc.__depth < maxDepth AND n.pk <> ALL(__rc.__visited)
 * )
 * SELECT COALESCE(json_agg(__rc.column ORDER BY __rc.__depth), '[]'::json)
 * FROM __rc)
 * ```
 */
export function buildRecursiveScalarSubquery(config: RecursiveCteConfig): Node {
	const {
		cteAlias,
		table,
		pkColumn,
		fkColumn,
		outerAlias,
		outerSeedColumn,
		isAncestors,
		maxDepth,
		selectColumn,
		ctx,
	} = config;
	requireRelationTargetColumns(
		resolveRelationTarget(queryLocal(table), ctx),
		[pkColumn, fkColumn, selectColumn].map(queryLocal),
		'traversal column',
	);
	const dbTable = resolveDeclaredIdentifier(
		ctx.declaredNames,
		ctx.dbCasing ?? 'preserve',
		{ kind: 'table', table },
	);
	const dbPk = resolveDeclaredIdentifier(
		ctx.declaredNames,
		ctx.dbCasing ?? 'preserve',
		{ kind: 'column', table, column: pkColumn },
	);
	const dbFk = resolveDeclaredIdentifier(
		ctx.declaredNames,
		ctx.dbCasing ?? 'preserve',
		{ kind: 'column', table, column: fkColumn },
	);
	const dbSelectCol = resolveDeclaredIdentifier(
		ctx.declaredNames,
		ctx.dbCasing ?? 'preserve',
		{ kind: 'column', table, column: selectColumn },
	);
	const dbOuter = emittedQualifier(ctx, outerAlias);
	const dbOuterSeed = emittedQualifierColumn(
		ctx,
		outerAlias,
		outerSeedColumn ?? (isAncestors ? fkColumn : pkColumn),
	);
	const schemaName = traversalSchema(table, dbTable, ctx);

	// Inner alias for CTE iterations
	let innerAlias = '__n';
	const foldName = ctx.compilerDialect?.foldIdentifier;
	if (config.bindingScalar && foldName)
		while (foldName(dbOuter) === innerAlias) innerAlias += '_';
	const cycle = config.bindingScalar
		? ctx.compilerDialect?.recursiveIncludeCycle
		: undefined;
	const inputColumns = [...new Set([dbPk, dbFk, dbSelectCol])];
	const used = new Set(foldName ? inputColumns.map(foldName) : []);
	const privateName = (base: string) => {
		let name = base;
		while (used.has(name)) name += '_';
		used.add(name);
		return name;
	};
	const depthName = config.bindingScalar ? privateName('__depth') : '__depth';
	const visitedName = config.bindingScalar
		? privateName('__visited')
		: '__visited';
	const renamed = new Map(
		inputColumns
			.filter((column) => cycle?.hasUnstableOutputName?.(column))
			.map(
				(column) =>
					[column, queryLocal(privateName('__dbsp_walk_column'))] as const,
			),
	);
	const walkName = (column: SqlIdentifier) => renamed.get(column) ?? column;
	const inputTargets = config.bindingScalar
		? inputColumns.map((column) =>
				sqlResTarget(
					sqlColumnRef(column, queryLocal(innerAlias)),
					renamed.get(column),
				),
			)
		: [sqlResTarget(sqlColumnRefStar(queryLocal(innerAlias)))];
	const rowKey = sqlColumnRef(dbPk, queryLocal(innerAlias));
	const visited = sqlColumnRef(queryLocal(visitedName), queryLocal(cteAlias));

	// Build anchor SELECT
	const anchorSelect: SelectStmt = {
		targetList: [
			...inputTargets,
			// __depth = 1
			{
				ResTarget: {
					val: integerNode(1),
					name: depthName,
				},
			},
			// __visited = ARRAY[pk]
			{
				ResTarget: {
					val: cycle?.seed(rowKey) ?? {
						A_ArrayExpr: {
							elements: [
								{
									ColumnRef: {
										fields: [
											{ String: { sval: innerAlias } },
											{ String: { sval: dbPk } },
										],
									},
								},
							],
						},
					},
					name: visitedName,
				},
			},
		],
		fromClause: [
			{
				RangeVar: {
					relname: dbTable,
					...(schemaName && { schemaname: schemaName }),
					inh: true,
					relpersistence: 'p',
					alias: { aliasname: innerAlias },
				},
			},
		],
		// Anchor WHERE: depends on direction
		whereClause: isAncestors
			? // Ancestors: start from parent of outer row (outer.fk)
				eqExpr(
					{
						ColumnRef: {
							fields: [
								{ String: { sval: innerAlias } },
								{ String: { sval: dbPk } },
							],
						},
					},
					{
						ColumnRef: {
							fields: [
								{ String: { sval: dbOuter } },
								{ String: { sval: dbOuterSeed } },
							],
						},
					},
				)
			: // Descendants: start from children of outer row (where fk = outer.pk)
				eqExpr(
					{
						ColumnRef: {
							fields: [
								{ String: { sval: innerAlias } },
								{ String: { sval: dbFk } },
							],
						},
					},
					{
						ColumnRef: {
							fields: [
								{ String: { sval: dbOuter } },
								{ String: { sval: dbOuterSeed } },
							],
						},
					},
				),
	};

	// A referenced UNIQUE key can be null: that row has no descendant, and is one.
	const keyMayBeNull =
		!isAncestors &&
		ctx.model?.getTable(table)?.columns.find(({ name }) => name === pkColumn)
			?.nullable === true;
	const notVisited: Node = cycle?.allows(visited, rowKey) ?? {
		A_Expr: {
			kind: 'AEXPR_OP_ALL',
			name: [{ String: { sval: '<>' } }],
			lexpr: {
				ColumnRef: {
					fields: [
						{ String: { sval: innerAlias } },
						{ String: { sval: dbPk } },
					],
				},
			},
			rexpr: {
				ColumnRef: {
					fields: [
						{ String: { sval: cteAlias } },
						{ String: { sval: visitedName } },
					],
				},
			},
		},
	};

	// Build recursive SELECT
	const recursiveSelect: SelectStmt = {
		targetList: [
			...inputTargets,
			// __depth + 1
			{
				ResTarget: {
					val: binaryExpr(
						'+',
						{
							ColumnRef: {
								fields: [
									{ String: { sval: cteAlias } },
									{ String: { sval: depthName } },
								],
							},
						},
						integerNode(1),
					),
					name: depthName,
				},
			},
			// __visited || pk (array concatenation)
			{
				ResTarget: {
					val:
						cycle?.append(visited, rowKey) ??
						binaryExpr(
							'||',
							{
								ColumnRef: {
									fields: [
										{ String: { sval: cteAlias } },
										{ String: { sval: visitedName } },
									],
								},
							},
							{
								ColumnRef: {
									fields: [
										{ String: { sval: innerAlias } },
										{ String: { sval: dbPk } },
									],
								},
							},
						),
					name: visitedName,
				},
			},
		],
		fromClause: [
			// FROM __rc INNER JOIN table AS __n
			{
				JoinExpr: {
					jointype: 'JOIN_INNER',
					larg: {
						RangeVar: {
							relname: cteAlias,
							inh: true,
							relpersistence: 'p',
						},
					},
					rarg: {
						RangeVar: {
							relname: dbTable,
							...(schemaName && { schemaname: schemaName }),
							inh: true,
							relpersistence: 'p',
							alias: { aliasname: innerAlias },
						},
					},
					// Join condition depends on direction
					quals: isAncestors
						? // Ancestors: n.pk = __rc.fk (traverse up)
							eqExpr(
								{
									ColumnRef: {
										fields: [
											{ String: { sval: innerAlias } },
											{ String: { sval: dbPk } },
										],
									},
								},
								{
									ColumnRef: {
										fields: [
											{ String: { sval: cteAlias } },
											{ String: { sval: walkName(dbFk) } },
										],
									},
								},
							)
						: // Descendants: n.fk = __rc.pk (traverse down)
							eqExpr(
								{
									ColumnRef: {
										fields: [
											{ String: { sval: innerAlias } },
											{ String: { sval: dbFk } },
										],
									},
								},
								{
									ColumnRef: {
										fields: [
											{ String: { sval: cteAlias } },
											{ String: { sval: walkName(dbPk) } },
										],
									},
								},
							),
				},
			},
		],
		// WHERE: depth check AND cycle detection
		whereClause: {
			BoolExpr: {
				boolop: 'AND_EXPR',
				args: [
					// __depth < maxDepth
					binaryExpr(
						'<',
						{
							ColumnRef: {
								fields: [
									{ String: { sval: cteAlias } },
									{ String: { sval: depthName } },
								],
							},
						},
						integerNode(maxDepth),
					),
					// pk <> ALL(__visited) - cycle detection
					keyMayBeNull
						? {
								BoolExpr: {
									boolop: 'OR_EXPR',
									args: [
										{
											NullTest: {
												arg: {
													ColumnRef: {
														fields: [
															{ String: { sval: innerAlias } },
															{ String: { sval: dbPk } },
														],
													},
												},
												nulltesttype: 'IS_NULL',
											},
										},
										notVisited,
									],
								},
							}
						: notVisited,
				],
			},
		},
	};

	// Build CTE: anchor UNION ALL recursive
	const cteSelect: Node = {
		SelectStmt: {
			op: 'SETOP_UNION',
			all: true,
			larg: anchorSelect,
			rarg: recursiveSelect,
		},
	};

	const cte: CommonTableExpr = {
		ctename: cteAlias,
		ctequery: cteSelect,
		cterecursive: true,
	};

	// Build final SELECT with json_agg
	const selected = sqlColumnRef(walkName(dbSelectCol), queryLocal(cteAlias));
	const order = sortBy(
		sqlColumnRef(queryLocal(depthName), queryLocal(cteAlias)),
	);
	const aggregate = config.bindingScalar
		? ctx.compilerDialect?.aggregateRelationColumn?.(
				selected,
				order,
				ctx.model
					?.getTable(table)
					?.columns.find(({ name }) => name === selectColumn),
			)
		: undefined;
	const finalSelect: SelectStmt = {
		targetList: [
			{
				ResTarget: {
					val:
						aggregate ??
						coalesceExpr([
							funcCall('json_agg', [selected], { orderBy: [order] }),
							emptyJsonArrayNode(),
						]),
				},
			},
		],
		fromClause: [
			{
				RangeVar: {
					relname: cteAlias,
					inh: true,
					relpersistence: 'p',
				},
			},
		],
		// ORDER BY __depth inside json_agg would go here but json_agg doesn't support it directly
		// We'd need to use json_agg(col ORDER BY __depth) — handled by FuncCall aggregate
		withClause: {
			ctes: [{ CommonTableExpr: cte }],
			recursive: true,
		},
	};

	// Wrap in SubLink (scalar subquery)
	const subLink: SubLink = {
		subLinkType: 'EXPR_SUBLINK',
		subselect: { SelectStmt: finalSelect },
	};

	return { SubLink: subLink };
}

// ============================================================================
// Handlers
// ============================================================================

/**
 * Pseudo-column handler for recursive traversals (ascendant/descendant)
 *
 * Produces: (WITH RECURSIVE ... SELECT json_agg(...))
 */
export const pseudoColumnHandler: ExpressionHandler = {
	types: ['pseudoColumn', 'pseudo', 'hierarchy'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node {
		const traversal = decision.traversal;
		const targetColumn = requiredColumn(
			decision.column,
			'column',
			'pseudo traversal',
		);
		const table = decision.table ?? ctx.rootTable;
		const pkColumn = requiredColumn(
			decision.pkColumn,
			'pkColumn',
			'pseudo traversal',
		);
		const fkColumn = decision.fkColumn ?? 'parent_id';
		const maxDepth = decision.maxDepth ?? ctx.maxRecursiveDepth;

		if (!traversal) {
			throw new Error('Pseudo-column handler requires traversal');
		}

		// Determine direction based on traversal keyword
		const isAncestors =
			traversal === 'ascendant' ||
			traversal === 'ancestors' ||
			traversal === 'parent' ||
			traversal === 'managementChain' ||
			traversal.startsWith('ascendant');

		// Generate unique CTE alias
		const cteIndex = state.ctes.size;
		const cteAlias = `__rc_${cteIndex}`;

		const outerAlias = ctx.currentAlias ?? ctx.rootTable;

		return buildRecursiveScalarSubquery({
			cteAlias,
			table,
			pkColumn,
			fkColumn,
			outerAlias,
			isAncestors,
			maxDepth,
			selectColumn: targetColumn,
			ctx,
		});
	},
};

/**
 * Single-hop pseudo-column handler (parent/child)
 *
 * For single-hop traversals, we use a correlated subquery rather than JOIN
 * to keep it as a scalar expression.
 *
 * Produces: (SELECT col FROM table WHERE pk = outer.fk)
 */
export const singleHopPseudoHandler: ExpressionHandler = {
	types: ['singleHopPseudo', 'parentPseudo', 'childPseudo'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		_state: CompilerState,
	): Node {
		const targetColumn = requiredColumn(
			decision.column,
			'column',
			'single-hop pseudo',
		);
		const table = decision.table ?? ctx.rootTable;
		const pkColumn = requiredColumn(
			decision.pkColumn,
			'pkColumn',
			'single-hop pseudo',
		);
		const fkColumn = decision.fkColumn ?? 'parent_id';
		const traversal = decision.traversal ?? 'parent';
		requireRelationTargetColumns(
			resolveRelationTarget(queryLocal(table), ctx),
			[pkColumn, fkColumn, targetColumn].map(queryLocal),
			'traversal column',
		);
		const dbTable = resolveDeclaredIdentifier(
			ctx.declaredNames,
			ctx.dbCasing ?? 'preserve',
			{ kind: 'table', table },
		);
		const dbPk = resolveDeclaredIdentifier(
			ctx.declaredNames,
			ctx.dbCasing ?? 'preserve',
			{ kind: 'column', table, column: pkColumn },
		);
		const schemaName = traversalSchema(table, dbTable, ctx);
		const dbCol = resolveDeclaredIdentifier(
			ctx.declaredNames,
			ctx.dbCasing ?? 'preserve',
			{ kind: 'column', table, column: targetColumn },
		);
		const outerAlias = emittedQualifier(ctx, ctx.currentAlias ?? ctx.rootTable);
		const outerParentFk = emittedQualifierColumn(
			ctx,
			ctx.currentAlias ?? ctx.rootTable,
			fkColumn,
		);
		const outerChildPk = emittedQualifierColumn(
			ctx,
			ctx.currentAlias ?? ctx.rootTable,
			pkColumn,
		);

		const innerAlias = '__p';

		// Determine direction
		const isParent = traversal === 'parent' || traversal === 'manager';

		// Build subquery: SELECT col FROM table WHERE pk = outer.fk (parent)
		//                 SELECT col FROM table WHERE fk = outer.pk (child - returns first)
		const subSelect: SelectStmt = {
			targetList: [
				{
					ResTarget: {
						val: {
							ColumnRef: {
								fields: [
									{ String: { sval: innerAlias } },
									{ String: { sval: dbCol } },
								],
							},
						},
					},
				},
			],
			fromClause: [
				{
					RangeVar: {
						relname: dbTable,
						...(schemaName && { schemaname: schemaName }),
						inh: true,
						relpersistence: 'p',
						alias: { aliasname: innerAlias },
					},
				},
			],
			whereClause: isParent
				? eqExpr(
						{
							ColumnRef: {
								fields: [
									{ String: { sval: innerAlias } },
									{ String: { sval: dbPk } },
								],
							},
						},
						{
							ColumnRef: {
								fields: [
									{ String: { sval: outerAlias } },
									{ String: { sval: outerParentFk } },
								],
							},
						},
					)
				: eqExpr(
						{
							ColumnRef: {
								fields: [
									{ String: { sval: innerAlias } },
									{
										String: {
											sval: resolveDeclaredIdentifier(
												ctx.declaredNames,
												ctx.dbCasing ?? 'preserve',
												{ kind: 'column', table, column: fkColumn },
											),
										},
									},
								],
							},
						},
						{
							ColumnRef: {
								fields: [
									{ String: { sval: outerAlias } },
									{ String: { sval: outerChildPk } },
								],
							},
						},
					),
			limitCount: integerNode(1), // Return only first match for child
		};

		const subLink: SubLink = {
			subLinkType: 'EXPR_SUBLINK',
			subselect: { SelectStmt: subSelect },
		};

		return { SubLink: subLink };
	},
};

/**
 * Chained pseudo-column handler (parent.parent.name)
 *
 * For chained traversals, we build nested correlated subqueries.
 *
 * Produces: (SELECT (SELECT col FROM t WHERE t.pk = p.fk) FROM t AS p WHERE p.pk = outer.fk)
 */
export const chainedPseudoHandler: ExpressionHandler = {
	types: ['chainedPseudo', 'multiHopPseudo'],

	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		_state: CompilerState,
	): Node {
		const traversals = decision.traversals;
		const table = decision.table ?? ctx.rootTable;
		const pkColumn = requiredColumn(
			decision.pkColumn,
			'pkColumn',
			'chained pseudo',
		);
		const fkColumn = decision.fkColumn ?? 'parent_id';

		if (!traversals || traversals.length === 0) {
			throw new Error('Chained pseudo handler requires traversals array');
		}

		const dbTable = resolveDeclaredIdentifier(
			ctx.declaredNames,
			ctx.dbCasing ?? 'preserve',
			{ kind: 'table', table },
		);
		const dbPk = resolveDeclaredIdentifier(
			ctx.declaredNames,
			ctx.dbCasing ?? 'preserve',
			{ kind: 'column', table, column: pkColumn },
		);
		const dbFk = resolveDeclaredIdentifier(
			ctx.declaredNames,
			ctx.dbCasing ?? 'preserve',
			{ kind: 'column', table, column: fkColumn },
		);
		const schemaName = traversalSchema(table, dbTable, ctx);

		// Build from innermost to outermost
		// Start with the final column selection
		const lastTraversal = traversals[traversals.length - 1]!;
		const targetColumn = requiredColumn(
			lastTraversal.targetColumn,
			'targetColumn',
			'chained pseudo',
		);
		requireRelationTargetColumns(
			resolveRelationTarget(queryLocal(table), ctx),
			[pkColumn, fkColumn, targetColumn].map(queryLocal),
			'traversal column',
		);
		const targetCol = resolveDeclaredIdentifier(
			ctx.declaredNames,
			ctx.dbCasing ?? 'preserve',
			{ kind: 'column', table, column: targetColumn },
		);

		// Build nested subqueries from inside out
		let currentExpr: Node = {
			ColumnRef: {
				fields: [
					{ String: { sval: `__p${traversals.length - 1}` } },
					{ String: { sval: targetCol } },
				],
			},
		};

		// Wrap in subqueries for each hop (reverse order)
		for (let i = traversals.length - 1; i >= 0; i--) {
			const alias = `__p${i}`;
			const outerRef =
				i === 0
					? emittedQualifier(ctx, ctx.currentAlias ?? ctx.rootTable)
					: `__p${i - 1}`;

			const subSelect: SelectStmt = {
				targetList: [{ ResTarget: { val: currentExpr } }],
				fromClause: [
					{
						RangeVar: {
							relname: dbTable,
							...(schemaName && { schemaname: schemaName }),
							inh: true,
							relpersistence: 'p',
							alias: { aliasname: alias },
						},
					},
				],
				whereClause: eqExpr(
					{
						ColumnRef: {
							fields: [{ String: { sval: alias } }, { String: { sval: dbPk } }],
						},
					},
					{
						ColumnRef: {
							fields: [
								{ String: { sval: outerRef } },
								{ String: { sval: dbFk } },
							],
						},
					},
				),
			};

			if (i > 0) {
				// Intermediate levels: wrap in sublink
				currentExpr = {
					SubLink: {
						subLinkType: 'EXPR_SUBLINK',
						subselect: { SelectStmt: subSelect },
					},
				};
			} else {
				// Outermost: return the sublink
				return {
					SubLink: {
						subLinkType: 'EXPR_SUBLINK',
						subselect: { SelectStmt: subSelect },
					},
				};
			}
		}

		// Fallback (shouldn't reach here)
		return currentExpr;
	},
};
