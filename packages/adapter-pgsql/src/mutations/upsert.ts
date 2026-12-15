/**
 * Upsert (INSERT ... ON CONFLICT) Compiler
 *
 * Compiles UPSERT statements with ON CONFLICT handling.
 * Supports:
 * - ON CONFLICT DO NOTHING
 * - ON CONFLICT DO UPDATE SET ...
 * - Conflict target (columns or constraint name)
 * - WHERE clause for conflict resolution
 */

import { InvalidOperationError } from '@dbsp/core';
import type { MutationReturningItem, WhereIntent } from '@dbsp/types';
import type { InferClause, Node, OnConflictClause } from '@pgsql/types';
import { sqlColumnRef } from '../ast-helpers.js';
import {
	batchMutationLabel,
	guardColumnArrayNulls,
	isKnownNativeArrayType,
} from '../column-array-null-guard.js';
import {
	inferPgArrayType,
	parseRawExpression,
	stripArraySuffix,
	transposeToColumnArrays,
	validateBatchCardinality,
} from '../compiler-utils.js';
import type { CompilerContext, CompilerState } from '../handlers/types.js';
import { unwrapIssuedParamIntent } from '../param-intent.js';
import { createTypeCastParamRef } from '../param-ref.js';
import { queryLocal, type SqlIdentifier } from '../sql-identifier.js';
import {
	arrayInsertionSelect,
	authoredJsonPositions,
	inferJsonArrayType,
	type JsonInputColumn,
} from './json-array-transport.js';
import {
	buildReturningExprs,
	isCompiledMutationValue,
	type MutationColumnAddress,
	type MutationColumnMetadata,
	type MutationTableMetadata,
	mutationColumnValueType,
	mutationColumnWitness,
	valueToNode,
} from './mutation-compiler.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Conflict resolution strategy
 */
export type ConflictAction = 'nothing' | 'update';

/**
 * Conflict target specification
 */
export interface ConflictTarget {
	/** Column names that form the unique constraint */
	columns?: SqlIdentifier[];
	columnAddresses?: MutationColumnAddress[];
	/** Addressed constraint declared by the target table. */
	constraint?: SqlIdentifier;
	constraintAddress?: {
		readonly logicalTable: string;
		readonly logicalConstraint: string;
		readonly physicalName: SqlIdentifier;
	};
}

/**
 * Configuration for UPSERT compilation
 */
export interface UpsertConfig {
	/** Table to upsert into */
	table: SqlIdentifier;
	tableMetadata?: MutationTableMetadata;
	/** Columns to insert */
	columns: SqlIdentifier[];
	/** Values for each column (array of rows) */
	values: unknown[][];
	/** Conflict target (unique columns or constraint) */
	conflictTarget: ConflictTarget;
	/** What to do on conflict */
	conflictAction: ConflictAction;
	/** Columns to update on conflict (for 'update' action) */
	updateColumns?: SqlIdentifier[];
	updateColumnAddresses?: MutationColumnAddress[];
	/** Optional direct WHERE intent for ON CONFLICT DO UPDATE */
	actionWhereIntent?: WhereIntent;
	/** Compile the direct action WHERE intent using the caller's WHERE compiler */
	compileActionWhere?: (where: WhereIntent, state: CompilerState) => Node;
	/** Use EXCLUDED.column for update values (default: true) */
	useExcluded?: boolean;
	/** Explicit scalar SET values, independent of INSERT values. */
	updateValues?: ReadonlyMap<SqlIdentifier, unknown>;
	/** Columns to return (RETURNING clause) */
	returning?: string[];
	returningSources?: SqlIdentifier[];
	/** Alias-aware RETURNING projection items */
	returningItems?: readonly MutationReturningItem[];
	/** Optional column type hints for unnest casting (schema-driven) */
	columnTypes?: Record<string, string | MutationColumnMetadata>;
	/**
	 * Raw SQL expressions for specific update columns.
	 * These are injected verbatim into the ON CONFLICT DO UPDATE SET clause.
	 * Keys are addressed target columns, values are raw SQL fragments.
	 *
	 * @warning SECURITY: fragments are inserted without parameterization.
	 *   Only use with hardcoded expressions. Never with user input.
	 *
	 * @example { last_parsed: 'now()', count: 'excluded.count + 1' }
	 */
	updateExpressions?: ReadonlyMap<SqlIdentifier, string>;
}

// ============================================================================
// ON CONFLICT Builder
// ============================================================================

function buildActionWhereClause(
	config: UpsertConfig,
	state: CompilerState,
): Node | undefined {
	if (config.actionWhereIntent) {
		if (!config.compileActionWhere) {
			throw new Error(
				'Upsert actionWhereIntent requires compileActionWhere callback',
			);
		}
		return config.compileActionWhere(config.actionWhereIntent, state);
	}
	return undefined;
}

/**
 * Build ON CONFLICT clause for INSERT statement.
 */
export function buildOnConflictClause(
	config: UpsertConfig,
	state: CompilerState,
): OnConflictClause {
	const action = config.conflictAction;

	// Build conflict target
	let infer: InferClause | undefined;
	if (
		config.conflictTarget.columns &&
		config.conflictTarget.columns.length > 0
	) {
		// Conflict on columns
		infer = {
			indexElems: (
				config.conflictTarget.columnAddresses?.map(
					(address) => address.physicalName,
				) ?? config.conflictTarget.columns
			).map((col) => ({
				IndexElem: {
					name: col,
				},
			})),
		};
	} else if (config.conflictTarget.constraint) {
		// Conflict on named constraint
		infer = {
			conname:
				config.conflictTarget.constraintAddress?.physicalName ??
				config.conflictTarget.constraint,
		};
	}

	// DO NOTHING case
	if (action === 'nothing') {
		return {
			action: 'ONCONFLICT_NOTHING',
			...(infer && { infer }),
		};
	}

	// DO UPDATE needs an arbiter: PostgreSQL rejects it without one (#1137).
	if (infer === undefined)
		throw new InvalidOperationError(
			'upsert',
			'ON CONFLICT DO UPDATE needs a conflict target: name the conflict columns or a constraint, or use doNothing()',
		);

	// DO UPDATE SET case
	const updateColumns =
		config.updateColumnAddresses?.map((address) => address.physicalName) ??
		config.updateColumns ??
		config.columns;
	if (updateColumns.length === 0)
		throw new InvalidOperationError(
			'upsert',
			'ON CONFLICT DO UPDATE has nothing to assign: the explicit set is empty, or every column this statement inserts is a conflict column; use doNothing() or name a column to update',
		);
	const useExcluded = config.useExcluded ?? true;

	const targetList: Node[] = updateColumns.map((col) => {
		const dbCol = col;

		// Raw SQL expression: emit the parsed AST node verbatim
		const updateExpressions = config.updateExpressions;
		const rawExpr = updateExpressions?.get(col);
		if (rawExpr !== undefined) {
			return {
				ResTarget: {
					name: dbCol,
					val: parseRawExpression(rawExpr),
				},
			};
		}

		if (config.updateValues?.has(col)) {
			return {
				ResTarget: {
					name: dbCol,
					val: valueToNode(
						config.updateValues.get(col),
						state,
						mutationColumnValueType(config.columnTypes, col),
						true,
						mutationColumnWitness(config.columnTypes, col),
					),
				},
			};
		}

		return {
			ResTarget: {
				name: dbCol,
				val: useExcluded
					? // Use EXCLUDED.column (the value that would have been inserted)
						{
							ColumnRef: {
								fields: [
									{ String: { sval: 'excluded' } },
									{ String: { sval: dbCol } },
								],
							},
						}
					: // Use parameter placeholder
						valueToParam(state),
			},
		};
	});
	const whereClause = buildActionWhereClause(config, state);

	return {
		action: 'ONCONFLICT_UPDATE',
		...(infer && { infer }),
		targetList,
		...(whereClause && { whereClause }),
	};
}

/**
 * Compile a complete UPSERT statement.
 */
export function compileUpsert(
	config: UpsertConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const dbTable = config.tableMetadata?.physicalName ?? config.table;
	const dbColumns = config.columns;

	// Build column names
	const cols = dbColumns.map((c) => ({ String: { sval: c } }));

	// Build VALUES lists
	const valuesList: Node[] = config.values.map((row) => ({
		List: {
			items: row.map((val, index) =>
				valueToParam(
					state,
					val,
					mutationColumnValueType(config.columnTypes, dbColumns[index]!),
					mutationColumnWitness(config.columnTypes, dbColumns[index]!),
				),
			),
		},
	}));

	// Build ON CONFLICT clause
	const onConflict = buildOnConflictClause(config, state);

	// Build RETURNING clause if specified
	const returningExprs = buildReturningExprs(
		config.returning,
		dbTable,
		config.returningSources,
		config.returningItems,
	);

	// Build INSERT statement with ON CONFLICT
	return {
		InsertStmt: {
			relation: {
				relname: dbTable,
				...(ctx.schema && { schemaname: ctx.schema }),
				inh: true,
				relpersistence: 'p',
			},
			cols,
			selectStmt: {
				SelectStmt: {
					valuesLists: valuesList,
				},
			},
			onConflictClause: onConflict,
			...(returningExprs && { returningClause: { exprs: returningExprs } }),
			override: 'OVERRIDING_NOT_SET',
		},
	};
}

/**
 * Compile a UPSERT statement using the unnest strategy for large batches.
 *
 * Generates:
 *   INSERT INTO "table" ("col1", "col2")
 *   SELECT unnest($1::type[]), unnest($2::type[])
 *   ON CONFLICT ("conflict_col") DO UPDATE SET "col2" = EXCLUDED."col2"
 *   [RETURNING ...]
 *
 * This avoids the PostgreSQL 65535 parameter limit. Uses N parameters
 * (one per column) regardless of row count.
 */
export function compileUnnestUpsert(
	config: UpsertConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const dbTable = config.tableMetadata?.physicalName ?? config.table;
	const { values, columnTypes } = config;
	const columns = config.columns;

	// Validate cardinality before any SQL generation (INV-02)
	validateBatchCardinality(columns, values);

	// Transpose row-major → column-major
	const columnArrays = transposeToColumnArrays(columns, values);

	// Build SELECT target list: unnest($N::type[]) AS "col"
	const transport: JsonInputColumn[] = columns.map((col, i) => {
		const colArray: unknown[] = columnArrays[i] ?? [];

		// Find a non-null sample value for runtime type fallback
		const sampleValue = colArray.find((v) => v !== null && v !== undefined);

		// Strip trailing [] to get base type
		const pgArrayType = inferPgArrayType(col, columnTypes, sampleValue);
		const pgBaseType = stripArraySuffix(pgArrayType);

		// Add array parameter and get its 1-based index
		state.parameters.push(colArray);
		state.paramIndex++;
		const paramIdx = state.paramIndex;

		const metadata = columnTypes?.[col];
		const json =
			config.conflictAction === 'nothing' &&
			typeof metadata === 'object' &&
			metadata.implicitJson
				? authoredJsonPositions(colArray, undefined)
				: undefined;
		return {
			name: col,
			array:
				json === undefined
					? createTypeCastParamRef(paramIdx, pgBaseType, true)
					: inferJsonArrayType(paramIdx, dbTable, col, ctx.schema, state),
			...(json !== undefined && { json }),
		};
	});

	// Build the SELECT statement for INSERT ... SELECT
	const arrayGuard = guardColumnArrayNulls(
		columnArrays,
		transport.map(({ array }) => array),
		() => batchMutationLabel('upsert into', dbTable, ctx.schema),
	);
	const selectQuery = arrayInsertionSelect(
		transport,
		arrayGuard,
		dbTable,
		ctx.schema,
	);

	// Build ON CONFLICT clause (same as VALUES path)
	const onConflict = buildOnConflictClause(config, state);

	// Build RETURNING clause if specified
	const returningExprs = buildReturningExprs(
		config.returning,
		dbTable,
		config.returningSources,
		config.returningItems,
	);

	// Build INSERT INTO "table" ("col1", "col2") <selectQuery> ON CONFLICT ...
	return {
		InsertStmt: {
			relation: {
				relname: dbTable,
				...(ctx.schema && { schemaname: ctx.schema }),
				inh: true,
				relpersistence: 'p',
			},
			cols: columns.map((c) => ({
				ResTarget: { name: c },
			})),
			selectStmt: selectQuery,
			onConflictClause: onConflict,
			...(returningExprs && { returningClause: { exprs: returningExprs } }),
			override: 'OVERRIDING_NOT_SET',
		},
	};
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Convert value to a parameter reference.
 */
function valueToParam(
	state: CompilerState,
	value?: unknown,
	dbType?: string,
	typeWitness?: MutationColumnMetadata['typeWitness'],
): Node {
	if (isCompiledMutationValue(value)) return value.compile(state);
	if (value === null) return { A_Const: { isnull: true } };
	const bound = unwrapIssuedParamIntent(value) ?? null;
	if (Array.isArray(bound) && dbType && isKnownNativeArrayType(dbType)) {
		return valueToNode(bound, state, dbType, true, typeWitness);
	}
	state.parameters.push(bound);
	state.paramIndex++;

	return {
		ParamRef: {
			number: state.paramIndex,
		},
	};
}

/**
 * Build EXCLUDED.column reference.
 * EXCLUDED is a special table alias in ON CONFLICT ... DO UPDATE
 * that refers to the row that would have been inserted.
 */
export function excludedRef(column: SqlIdentifier): Node {
	return {
		ColumnRef: {
			fields: [{ String: { sval: 'excluded' } }, { String: { sval: column } }],
		},
	};
}

/**
 * Build conditional update using COALESCE.
 *
 * Produces: COALESCE(EXCLUDED.col, table.col)
 * This keeps existing value if new value is NULL.
 */
export function conditionalUpdate(
	column: SqlIdentifier,
	table: SqlIdentifier,
	ctx: CompilerContext,
): Node {
	return {
		FuncCall: {
			funcname: [{ String: { sval: 'coalesce' } }],
			args: [
				excludedRef(column),
				sqlColumnRef(
					column,
					table,
					ctx.schema ? queryLocal(ctx.schema) : undefined,
				),
			],
		},
	};
}
