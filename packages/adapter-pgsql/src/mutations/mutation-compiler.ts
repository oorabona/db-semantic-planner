/**
 * Mutation Compiler
 *
 * Compiles INSERT, UPDATE, and DELETE statements from plan decisions.
 * Supports:
 * - INSERT with values/from subquery
 * - INSERT with RETURNING
 * - UPDATE with SET and WHERE
 * - DELETE with WHERE
 * - RETURNING clause for all mutations
 */

import { InvalidOperationError, isSqlRaw } from '@dbsp/core';
import {
	isParamIntent,
	type MutationReturningItem,
	type ParamIntent,
} from '@dbsp/types';
import { issuedValueMark, PARAM_INTENT_IDENTITY } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import {
	binaryExpr,
	coalesceExpr,
	nullConstNode,
	type SqlDeleteOptions,
	type SqlInsertOptions,
	type SqlUpdateOptions,
	selectStmt,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlDeleteStmt,
	sqlInsertStmt,
	sqlRangeVar,
	sqlResTarget,
	sqlUpdateStmt,
	stringNode,
	typeCast,
} from '../ast-helpers.js';
import type { RelationBinding } from '../binding-registry.js';
import {
	batchMutationLabel,
	guardColumnArrayNulls,
	isKnownNativeArrayType,
} from '../column-array-null-guard.js';
import {
	captureAssignmentArrayParameter,
	hasCustomPostgresSerializer,
} from '../compiled-parameter-capture.js';
import {
	inferPgArrayType,
	parseRawExpression,
	stripArraySuffix,
	transposeToColumnArrays,
	validateBatchCardinality,
} from '../compiler-utils.js';
import { batchTransportType } from '../db-type.js';
import type {
	CompilerContext,
	CompilerState,
	InsertStmtNode,
} from '../handlers/types.js';
import {
	CAPTURED_PARAM,
	unwrapIssuedParamIntent,
	unwrapParamIntent,
} from '../param-intent.js';
import {
	type AssignmentInput,
	assignmentParamRef,
	createTypeCastParamRef,
} from '../param-ref.js';
import { deparse } from '../pgsql-deparser.js';
import { queryLocal, type SqlIdentifier } from '../sql-identifier.js';
import { commonTableExpression } from '../statement-ast.js';
import { unnestRange } from '../unnest-range.js';
import type { DuplicateMatchCheckParts } from './duplicate-match-check.js';
import {
	arrayInsertionSelect,
	authoredJsonPositions,
	inferJsonArrayType,
	type JsonInputColumn,
	jsonArraySource,
} from './json-array-transport.js';

// ============================================================================
// Shared Helpers
// ============================================================================

/**
 * Build RETURNING clause AST nodes from column names.
 * Shared across INSERT, UPDATE, DELETE, UPSERT, and INSERT FROM.
 */
export function buildReturningExprs(
	columns: readonly string[] | undefined,
	table: SqlIdentifier,
	sourceInput: readonly SqlIdentifier[] | undefined,
	returningItems?: readonly MutationReturningItem[],
): Node[] | undefined {
	const addressedSources = sourceInput;
	if (returningItems !== undefined) {
		const returning = columns ?? [];
		if (returningItems.length !== returning.length) {
			throw new Error(
				`Invalid mutation RETURNING items: returningItems length (${returningItems.length}) must match returning length (${returning.length}).`,
			);
		}
		if (
			returning.includes('*') ||
			returningItems.some((item) => item.output === '*' || item.source === '*')
		) {
			throw new Error(
				'Invalid mutation RETURNING items: star RETURNING cannot carry alias-aware returningItems.',
			);
		}
		if (returningItems.length === 0) return undefined;
		const emittedOutputs = new Map<string, string>();
		return returningItems.map((item, index) => {
			if (item.output !== returning[index]) {
				throw new Error(
					`Invalid mutation RETURNING items: returningItems[${index}].output '${item.output}' must match returning[${index}] '${returning[index]}'.`,
				);
			}
			// RETURNING labels are query-local output identifiers, not declared
			// columns. Keep the alias exactly as the caller wrote it.
			const emittedOutput = item.output;
			const previousOutput = emittedOutputs.get(emittedOutput);
			if (previousOutput !== undefined) {
				throw new Error(
					`Duplicate mutation RETURNING output: '${emittedOutput}' from '${previousOutput}' and '${item.output}'.`,
				);
			}
			emittedOutputs.set(emittedOutput, item.output);
			const source = addressedSources?.[index];
			if (source === undefined) {
				throw new Error(
					`Mutation RETURNING source '${item.source}' has no addressed identifier.`,
				);
			}
			return sqlResTarget(
				sqlColumnRef(source, table),
				queryLocal(emittedOutput),
			);
		});
	}
	if (!columns || columns.length === 0) return undefined;
	return columns.map((col, index) =>
		col === '*'
			? sqlResTarget(sqlColumnRefStar())
			: sqlResTarget(
					sqlColumnRef(
						requireAddressedReturningSource(addressedSources, index, col),
						table,
					),
					queryLocal(col),
				),
	);
}

function requireAddressedReturningSource(
	sources: readonly SqlIdentifier[] | undefined,
	index: number,
	label: string,
): SqlIdentifier {
	const source = sources?.[index];
	if (source === undefined) {
		throw new Error(
			`Mutation RETURNING source '${label}' has no addressed identifier.`,
		);
	}
	return source;
}

function sourceColumnPair(column: {
	target: SqlIdentifier;
	source: SqlIdentifier;
	targetAddress?: MutationColumnAddress;
	sourceAddress?: MutationColumnAddress;
}): { target: SqlIdentifier; source: SqlIdentifier } {
	return {
		target: column.targetAddress?.physicalName ?? column.target,
		source: column.sourceAddress?.physicalName ?? column.source,
	};
}

// ============================================================================
// Types
// ============================================================================

/** Resolver-addressed declared column carried beside its physical SQL name. */
export interface MutationColumnAddress {
	readonly logicalTable: string;
	readonly logicalColumn: string;
	readonly physicalName: SqlIdentifier;
}

export interface MutationColumnMetadata extends MutationColumnAddress {
	readonly databaseType: string;
	readonly assignmentInput?: AssignmentInput;
	/** An unqualified array declaration without a physical scope cannot type a bind. */
	readonly arrayValueTypeProven?: false;
	readonly typeWitness?: {
		readonly table: SqlIdentifier;
		readonly column: SqlIdentifier;
		readonly schema?: string;
	};
	readonly implicitJson?: true;
	/** Element type used by the generated column-array bind. */
	readonly arrayBase?: string;
	/** The producer establishes the element's PostgreSQL catalog identity. */
	readonly catalogArrayKey?: true;
}

/** Brand of a mutation value already resolved to SQL (an expression or a `sql()` marker). */
export const COMPILED_MUTATION_VALUE: unique symbol = Symbol(
	'compiled mutation value',
);

/**
 * A mutation value resolved before compilation: it emits its SQL node, and
 * records its parameters, when the statement reaches it, so parameters keep
 * statement order.
 */
export interface CompiledMutationValue {
	readonly [COMPILED_MUTATION_VALUE]: true;
	readonly compile: (state: CompilerState) => Node;
}

export function isCompiledMutationValue(
	value: unknown,
): value is CompiledMutationValue {
	return issuedValueMark(value, COMPILED_MUTATION_VALUE) === true;
}

export interface MutationTableMetadata {
	readonly logicalTable: string;
	readonly physicalName: SqlIdentifier;
}

export type MutationColumnTypes = Record<
	string,
	string | MutationColumnMetadata
>;

export function mutationColumnType(
	columnTypes: MutationColumnTypes | undefined,
	physicalName: SqlIdentifier,
): string | undefined {
	const metadata = columnTypes?.[physicalName];
	if (typeof metadata === 'object' && metadata.physicalName !== physicalName) {
		throw new Error(
			`Mutation column metadata for '${metadata.logicalTable}.${metadata.logicalColumn}' addresses physical '${metadata.physicalName}' while the compiler uses '${physicalName}'.`,
		);
	}
	return typeof metadata === 'string' ? metadata : metadata?.databaseType;
}

/** Use only physically established types to cast direct array values. */
export function mutationColumnValueType(
	columnTypes: MutationColumnTypes | undefined,
	physicalName: SqlIdentifier,
): string | undefined {
	const metadata = columnTypes?.[physicalName];
	return typeof metadata === 'object' && metadata.arrayValueTypeProven === false
		? undefined
		: mutationColumnType(columnTypes, physicalName);
}

export function mutationColumnWitness(
	columnTypes: MutationColumnTypes | undefined,
	physicalName: SqlIdentifier,
): MutationColumnMetadata['typeWitness'] {
	const metadata = columnTypes?.[physicalName];
	return typeof metadata === 'object' ? metadata.typeWitness : undefined;
}

export function mutationAssignmentInput(
	columnTypes: MutationColumnTypes | undefined,
	physicalName: SqlIdentifier,
	transposed = false,
): AssignmentInput | undefined {
	const metadata = columnTypes?.[physicalName];
	const assignment =
		typeof metadata === 'object' ? metadata.assignmentInput : undefined;
	if (!transposed) return assignment;
	return assignment?.json ? { ...assignment, transposed: true } : undefined;
}

/**
 * Configuration for INSERT compilation
 */
export interface InsertConfig {
	/** Table to insert into */
	table: SqlIdentifier;
	tableMetadata?: MutationTableMetadata;
	/** Columns to insert */
	columns: SqlIdentifier[];
	/** Values for each column (array of rows) */
	values: unknown[][];
	/** Columns to return (RETURNING clause) */
	returning?: string[];
	/** Addressed declared sources for RETURNING labels. */
	returningSources?: SqlIdentifier[];
	/** Alias-aware RETURNING projection items */
	returningItems?: readonly MutationReturningItem[];
	/** Subquery for INSERT ... SELECT */
	selectQuery?: Node;
	/** Column database types for type-cast emission (e.g. range types) */
	columnTypes?: MutationColumnTypes;
}

/**
 * Configuration for UPDATE compilation
 */
export interface UpdateConfig {
	/** A WHERE resolved by core, compiled at the WHERE step so its parameters follow SET's. */
	readonly whereCompiler?: (ctx: CompilerContext, state: CompilerState) => Node;
	/** Table to update */
	table: SqlIdentifier;
	tableMetadata?: MutationTableMetadata;
	/** Column-value pairs to set */
	set: { column: SqlIdentifier; value: unknown }[];
	/** Columns to return (RETURNING clause) */
	returning?: string[];
	returningSources?: SqlIdentifier[];
	/** Alias-aware RETURNING projection items */
	returningItems?: readonly MutationReturningItem[];
	/** Column database types for type-cast emission (e.g. range types) */
	columnTypes?: MutationColumnTypes;
}

/**
 * Configuration for DELETE compilation
 */
export interface DeleteConfig {
	/** A WHERE resolved by core, compiled at the WHERE step. */
	readonly whereCompiler?: (ctx: CompilerContext, state: CompilerState) => Node;
	/** Table to delete from */
	table: SqlIdentifier;
	tableMetadata?: MutationTableMetadata;
	/** Columns to return (RETURNING clause) */
	returning?: string[];
	returningSources?: SqlIdentifier[];
	/** Alias-aware RETURNING projection items */
	returningItems?: readonly MutationReturningItem[];
}

/**
 * Configuration for INSERT FROM SELECT compilation
 */
export interface InsertFromConfig {
	/** Target table to insert into */
	targetTable: SqlIdentifier;
	targetTableMetadata?: MutationTableMetadata;
	/** Source table to select from */
	source: RelationBinding;
	/** Optional range alias, distinct from any unqualified projected column. */
	sourceAlias?: SqlIdentifier;
	/** Resolve inferred projections as columns of the only FROM range. */
	unqualifiedSourceColumns?: true;
	/** Addressed target and source columns. */
	columns?: {
		target: SqlIdentifier;
		source: SqlIdentifier;
		targetAddress?: MutationColumnAddress;
		sourceAddress?: MutationColumnAddress;
	}[];
	/** Core-resolved source WHERE. */
	readonly whereCompiler?: (ctx: CompilerContext, state: CompilerState) => Node;
	/** LIMIT for source query */
	limit?: number | ParamIntent;
	/** Columns to return (RETURNING clause) */
	returning?: string[];
	returningSources?: SqlIdentifier[];
	/** Alias-aware RETURNING projection items */
	returningItems?: readonly MutationReturningItem[];
}

export interface UpsertFromConfig {
	/** Target table to upsert into */
	targetTable: SqlIdentifier;
	targetTableMetadata?: MutationTableMetadata;
	/** Source table to select from */
	source: RelationBinding;
	/** Conflict target columns for ON CONFLICT */
	conflictColumns: SqlIdentifier[];
	conflictColumnAddresses?: MutationColumnAddress[];
	/** Addressed target and source columns. */
	columns?: {
		target: SqlIdentifier;
		source: SqlIdentifier;
		targetAddress?: MutationColumnAddress;
		sourceAddress?: MutationColumnAddress;
	}[];
	/** Core-resolved source WHERE. */
	readonly whereCompiler?: (ctx: CompilerContext, state: CompilerState) => Node;
	/** LIMIT for source query */
	limit?: number | ParamIntent;
	/** Columns to return (RETURNING clause) */
	returning?: string[];
	returningSources?: SqlIdentifier[];
	/** Alias-aware RETURNING projection items */
	returningItems?: readonly MutationReturningItem[];
}

// ============================================================================
// Compilers
// ============================================================================

/**
 * Compile an INSERT statement from configuration.
 *
 * This low-level compiler does not apply the ModelIR-driven JSON conversion
 * of arrays (#1135): a JavaScript array cell is compiled by the cell rules
 * below. The ORM builders and the adapter's `compileInsert` method convert an
 * array written to a json/jsonb column before reaching it.
 */
export function compileInsert(
	config: InsertConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const dbTable = config.tableMetadata?.physicalName ?? config.table;
	const dbColumns = config.columns;

	// Build VALUES as Node[][] (each row is Node[])
	const columnTypes = config.columnTypes;
	const columns = config.columns;
	const valuesRows: Node[][] = config.values.map((row) =>
		row.map((val, i) => {
			const colName = columns[i];
			const dbType = colName
				? mutationColumnValueType(columnTypes, colName)
				: undefined;
			return val === DEFAULT_INSERT_CELL
				? { SetToDefault: {} }
				: valueToNode(
						val,
						state,
						dbType,
						false,
						colName ? mutationColumnWitness(columnTypes, colName) : undefined,
						colName ? mutationAssignmentInput(columnTypes, colName) : undefined,
					);
		}),
	);

	// Build RETURNING clause if specified
	const returningExprs = buildReturningExprs(
		config.returning,
		dbTable,
		config.returningSources,
		config.returningItems,
	);

	// Build INSERT statement using helper
	// Use spread to conditionally include optional properties (exactOptionalPropertyTypes)
	const options: SqlInsertOptions = {
		table: dbTable,
		columns: dbColumns,
		values: valuesRows,
	};
	if (ctx.schema) options.schema = queryLocal(ctx.schema);
	if (returningExprs) options.returning = returningExprs;

	return sqlInsertStmt(options);
}

/**
 * Compile an INSERT statement using the unnest strategy for large batches.
 *
 * Generates:
 *   INSERT INTO "table" ("col1", "col2")
 *   SELECT unnest($1::int4[]), unnest($2::text[])
 *   [RETURNING ...]
 *
 * This avoids the PostgreSQL 65535 parameter limit that VALUES clauses hit
 * at ~5000 rows with 12 columns. Uses N parameters regardless of row count.
 */
/**
 * Compile an INSERT statement using the unnest strategy for large batches.
 *
 * Generates:
 *   INSERT INTO "table" ("col1", "col2")
 *   SELECT unnest($1::int4[]), unnest($2::text[])
 *   [RETURNING ...]
 *
 * This avoids the PostgreSQL 65535 parameter limit that VALUES clauses hit
 * at ~5000 rows with 12 columns. Uses N parameters regardless of row count.
 */
export function compileUnnestInsert(
	config: InsertConfig,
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
		// columnArrays[i] is always defined (transposeToColumnArrays maps over columns),
		// but TypeScript doesn't know that — use a safe fallback.
		const colArray: unknown[] = columnArrays[i] ?? [];

		const pgArrayType = inferPgArrayType(col, columnTypes, 'insert');
		const pgBaseType = stripArraySuffix(pgArrayType);

		// Add array parameter and get its 1-based index
		state.parameters.push(colArray);
		state.paramIndex++;
		const paramIdx = state.paramIndex;

		const metadata = columnTypes?.[col];
		const json =
			typeof metadata === 'object' && metadata.implicitJson
				? authoredJsonPositions(colArray, undefined)
				: undefined;
		return {
			name: col,
			array:
				json === undefined
					? createTypeCastParamRef(
							paramIdx,
							pgBaseType,
							true,
							undefined,
							mutationAssignmentInput(columnTypes, col, true),
						)
					: inferJsonArrayType(paramIdx, dbTable, col, ctx.schema, state),
			...(json !== undefined && { json }),
		};
	});

	// Build the SELECT statement for INSERT ... SELECT (no op field = SETOP_NONE by default)
	const arrayGuard = guardColumnArrayNulls(
		columnArrays,
		transport.map(({ array }) => array),
		() => batchMutationLabel('insert into', dbTable, ctx.schema),
	);
	const selectQuery = arrayInsertionSelect(
		transport,
		arrayGuard,
		dbTable,
		ctx.schema,
	);

	// Build RETURNING clause if specified
	const returningExprs = buildReturningExprs(
		config.returning,
		dbTable,
		config.returningSources,
		config.returningItems,
	);

	// Build INSERT INTO "table" ("col1", "col2") <selectQuery>
	const options: SqlInsertOptions = {
		table: dbTable,
		columns,
		selectQuery,
	};
	if (ctx.schema) options.schema = queryLocal(ctx.schema);
	if (returningExprs) options.returning = returningExprs;

	return sqlInsertStmt(options);
}

/**
 * Compile an UPDATE statement from configuration.
 */
export function compileUpdate(
	config: UpdateConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const tableAlias = config.tableMetadata?.physicalName ?? config.table;

	// Build SET clause - convert unknown values to Node.
	// Raw SQL expressions (SqlRawExpression) are parsed directly into AST nodes;
	// all other values become parameterized $N references.
	const columnTypes = config.columnTypes;
	const setClause: Array<{ column: SqlIdentifier; value: Node }> =
		config.set.map(({ column, value }) => ({
			column,
			value: assignmentToNode(
				value,
				state,
				mutationColumnValueType(columnTypes, column),
				mutationColumnWitness(columnTypes, column),
				mutationAssignmentInput(columnTypes, column),
			),
		}));

	// Build WHERE clause if present
	let whereClause: Node | undefined;
	if (config.whereCompiler) {
		whereClause = config.whereCompiler(
			{ ...ctx, currentAlias: tableAlias },
			state,
		);
	}

	// Build RETURNING clause if specified
	const returningExprs = buildReturningExprs(
		config.returning,
		tableAlias,
		config.returningSources,
		config.returningItems,
	);

	// Build UPDATE statement (exactOptionalPropertyTypes compatible)
	const options: SqlUpdateOptions = {
		table: tableAlias,
		set: setClause,
	};
	if (ctx.schema) options.schema = queryLocal(ctx.schema);
	if (whereClause) options.where = whereClause;
	if (returningExprs) options.returning = returningExprs;

	return sqlUpdateStmt(options);
}

/**
 * Compile a DELETE statement from configuration.
 */

/**
 * Configuration for batch UPDATE via unnest (BATCH-001).
 */
export interface BatchUpdateConfig {
	/** Target table name */
	table: SqlIdentifier;
	tableMetadata?: MutationTableMetadata;
	/** Column(s) used to join for WHERE clause */
	matchColumns: SqlIdentifier[];
	/** All columns (match + update), extracted from updates[0] */
	allColumns: SqlIdentifier[];
	/** Column-major arrays: [[match_vals...], [update_vals...], ...] */
	columnArrays: unknown[][];
	/** A dialect-specific range binds its parameters in the current statement. */
	compileRange?: (alias: string, state: CompilerState) => Node;
	/** MSB-first row positions serialized from JavaScript arrays, by column. */
	serializedArrays?: ReadonlyMap<number, Uint8Array>;
	duplicateMatchCheck?: true;
	/** Optional scalar SET assignments applied to all rows */
	scalarSet?: { column: SqlIdentifier; value: unknown }[];
	/** Columns to return (RETURNING clause) */
	returning?: string[];
	returningSources?: SqlIdentifier[];
	/** Alias-aware RETURNING projection items */
	returningItems?: readonly MutationReturningItem[];
	/** Column database types for type-cast emission */
	columnTypes?: MutationColumnTypes;
	/** Optional extra WHERE guard appended as AND after match conditions */
	whereGuard?: Node;
}

/**
 * Compile a batch UPDATE statement using the unnest FROM strategy (BATCH-001).
 *
 * Generates:
 *   UPDATE "table" SET "update_col" = t."update_col" [, "scalar_col" = $N]
 *   FROM (SELECT pg_catalog.unnest(CAST($1 AS type[])) AS "match_col",
 *                pg_catalog.unnest(CAST($2 AS type[])) AS "update_col") AS t
 *   WHERE "table"."match_col" = t."match_col"
 *   [RETURNING ...]
 *
 * `duplicateMatchCheck: true` on the intent wraps this statement in its check
 * (see `duplicate-match-check.ts`).
 */
export function compileUnnestUpdate(
	config: BatchUpdateConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	return compileUnnestUpdateParts(config, ctx, state).statement;
}

/**
 * The batch UPDATE of {@link compileUnnestUpdate}, with what its duplicate
 * match check reads from it.
 */
export function compileUnnestUpdateParts(
	config: BatchUpdateConfig,
	ctx: CompilerContext,
	state: CompilerState,
): {
	statement: Node;
	check: Omit<DuplicateMatchCheckParts, 'logicalTable'>;
} {
	const { table, matchColumns, allColumns, columnArrays, columnTypes } = config;
	const dbTable = table;
	const tableIdentity = config.compileRange ? dbTable.toLowerCase() : dbTable;
	let sourceAlias = 't';
	for (let index = 1; sourceAlias === tableIdentity; index++)
		sourceAlias = `t${index}`;
	const dbMatchColumns = matchColumns;
	const dbAllColumns = allColumns;
	const customRange = config.compileRange?.(sourceAlias, state);
	// Build unnest arguments: CAST($N AS type[]) for each column
	const transport: JsonInputColumn[] = (customRange ? [] : dbAllColumns).map(
		(col, i) => {
			const colArray: unknown[] = columnArrays[i] ?? [];
			const pgArrayType = inferPgArrayType(col, columnTypes, 'batchSet');
			// pgArrayType is already "type[]"; strip [] to get base type for createTypeCastParamRef
			const pgBaseType = stripArraySuffix(pgArrayType);

			state.parameters.push(colArray);
			state.paramIndex++;
			const paramIdx = state.paramIndex;

			const metadata = columnTypes?.[col];
			const json =
				typeof metadata === 'object' &&
				metadata.implicitJson &&
				!dbMatchColumns.includes(col)
					? authoredJsonPositions(colArray, config.serializedArrays?.get(i))
					: undefined;
			return {
				name: col,
				array:
					json === undefined
						? createTypeCastParamRef(
								paramIdx,
								pgBaseType,
								true,
								undefined,
								dbMatchColumns.includes(col)
									? undefined
									: mutationAssignmentInput(columnTypes, col, true),
							)
						: inferJsonArrayType(paramIdx, dbTable, col, ctx.schema, state),
				...(json !== undefined && { json }),
			};
		},
	);
	const unnestArgs = transport.map(({ array }) => array);
	const arrayGuard = customRange
		? undefined
		: guardColumnArrayNulls(columnArrays, unnestArgs, () =>
				batchMutationLabel('update', dbTable, ctx.schema),
			);

	// Build SET clause: update cols = t."col", scalar cols = $N
	const scalarSet = (config.scalarSet ?? []).map(({ column, value }) => ({
		column,
		value: assignmentToNode(
			value,
			state,
			mutationColumnValueType(columnTypes, column),
			mutationColumnWitness(columnTypes, column),
			mutationAssignmentInput(columnTypes, column),
		),
	}));
	const source = queryLocal(sourceAlias);
	const lexical = transport.some(({ json }) => json !== undefined)
		? jsonArraySource(
				transport,
				arrayGuard,
				dbTable,
				ctx.schema,
				[dbTable, source, ...dbAllColumns],
				[
					...scalarSet.map(({ column, value }) => sqlResTarget(value, column)),
					...(config.whereGuard ? [config.whereGuard] : []),
				],
			)
		: undefined;
	const from: Node[] = customRange
		? [customRange]
		: lexical === undefined
			? [unnestRange(sourceAlias, transport, undefined, arrayGuard)]
			: [
					lexical.range,
					{
						RangeSubselect: {
							lateral: true,
							subquery: selectStmt({
								targetList: transport.map(({ name }, index) =>
									sqlResTarget(lexical.typedValue(index), name),
								),
							}),
							alias: { aliasname: source },
						},
					},
				];
	const setClause = [
		...dbAllColumns.flatMap((name, index) =>
			dbMatchColumns.includes(name)
				? []
				: [
						{
							column: name,
							value:
								transport[index]?.json === undefined || lexical === undefined
									? sqlColumnRef(name, source)
									: lexical.assignment(index),
						},
					],
		),
		...scalarSet,
	];

	// Build WHERE: "table"."match_col" = t."match_col" [AND ...]
	const matchKeys = dbMatchColumns.map((column) => {
		const metadata = columnTypes?.[column];
		return {
			column,
			parameter: unnestArgs[dbAllColumns.indexOf(column)] as Node,
			operator:
				!customRange && typeof metadata === 'object' && metadata.catalogArrayKey
					? ['pg_catalog', '=']
					: '=',
		};
	});
	const matchConditions = matchKeys.map(({ column, operator }) =>
		binaryExpr(
			operator,
			sqlColumnRef(column, dbTable),
			sqlColumnRef(column, source),
		),
	);

	const matchWhere: Node =
		matchConditions.length === 1
			? matchConditions[0]!
			: {
					BoolExpr: {
						boolop: 'AND_EXPR',
						args: matchConditions,
					},
				};

	// Append optional whereGuard as AND <extra> after the batch match condition
	const whereClause: Node = config.whereGuard
		? {
				BoolExpr: {
					boolop: 'AND_EXPR',
					args: [matchWhere, config.whereGuard],
				},
			}
		: matchWhere;

	// Build RETURNING clause if specified
	const returningExprs = buildReturningExprs(
		config.returning,
		dbTable,
		config.returningSources,
		config.returningItems,
	);

	// Build UPDATE statement
	const options: SqlUpdateOptions = {
		table: dbTable,
		set: setClause,
		from,
		where: whereClause,
	};
	if (ctx.schema) options.schema = queryLocal(ctx.schema);
	if (returningExprs) {
		options.returning =
			lexical === undefined || config.duplicateMatchCheck
				? returningExprs
				: returningExprs.flatMap((item, index) =>
						config.returning?.[index] === '*'
							? [
									sqlResTarget(sqlColumnRefStar(dbTable)),
									sqlResTarget(sqlColumnRefStar(source)),
								]
							: [item],
					);
	}

	return {
		statement: sqlUpdateStmt(options),
		check: {
			target: dbTable,
			sourceAlias: queryLocal(sourceAlias),
			sourceColumns: dbAllColumns,
			matchKeys,
		},
	};
}

export function compileDelete(
	config: DeleteConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const tableAlias = config.tableMetadata?.physicalName ?? config.table;

	// Build WHERE clause if present
	let whereClause: Node | undefined;
	if (config.whereCompiler) {
		whereClause = config.whereCompiler(
			{ ...ctx, currentAlias: tableAlias },
			state,
		);
	}

	// Build RETURNING clause if specified
	const returningExprs = buildReturningExprs(
		config.returning,
		tableAlias,
		config.returningSources,
		config.returningItems,
	);

	// Build DELETE statement (exactOptionalPropertyTypes compatible)
	const options: SqlDeleteOptions = {
		table: tableAlias,
	};
	if (ctx.schema) options.schema = queryLocal(ctx.schema);
	if (whereClause) options.where = whereClause;
	if (returningExprs) options.returning = returningExprs;

	return sqlDeleteStmt(options);
}

/**
 * Compile an INSERT FROM SELECT statement from configuration.
 * INSERT INTO target (cols) SELECT cols FROM source WHERE ... LIMIT ... RETURNING ...
 */
export function compileInsertFrom(
	config: InsertFromConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const source = config.source;
	const sourceAlias = config.sourceAlias ?? source.qualifier;
	const sourceSchema =
		source.kind === 'declared-table' && ctx.schema
			? queryLocal(ctx.schema)
			: undefined;
	const dbColumns = config.columns
		?.map(sourceColumnPair)
		.map(({ target }) => target);

	// Build SELECT target list
	let targetList: Node[];
	if (config.columns && config.columns.length > 0) {
		targetList = config.columns
			.map(sourceColumnPair)
			.map(({ target, source: sourceColumn }) =>
				sqlResTarget(
					config.unqualifiedSourceColumns
						? sqlColumnRef(sourceColumn)
						: sqlColumnRef(sourceColumn, sourceAlias, sourceSchema),
					target,
				),
			);
	} else {
		// SELECT *
		targetList = [
			{
				ResTarget: {
					val: { ColumnRef: { fields: [{ A_Star: {} }] } },
				},
			},
		];
	}

	// Build WHERE clause for source query if present
	let whereClause: Node | undefined;
	if (config.whereCompiler) {
		whereClause = config.whereCompiler(
			{ ...ctx, currentAlias: sourceAlias },
			state,
		);
	}

	// Build LIMIT clause if specified
	let limitCount: Node | undefined;
	if (config.limit !== undefined) {
		limitCount = limitToNode(config.limit, state);
	}

	// Build the SELECT query
	const selectQuery: Node = {
		SelectStmt: {
			targetList,
			fromClause: [
				sqlRangeVar(source.qualifier, config.sourceAlias, sourceSchema),
			],
			...(whereClause && { whereClause }),
			...(limitCount && { limitCount }),
		},
	};

	// Build RETURNING clause for INSERT if specified
	const targetTable =
		config.targetTableMetadata?.physicalName ?? config.targetTable;
	const returningExprs = buildReturningExprs(
		config.returning,
		targetTable,
		config.returningSources,
		config.returningItems,
	);

	// Build INSERT statement with SELECT query
	// Note: dbTargetTable is computed but table in options uses logical name
	// The addressed target is passed directly to the typed AST facade.
	const options: SqlInsertOptions = {
		table: targetTable,
		selectQuery,
	};
	if (dbColumns) options.columns = dbColumns;
	if (ctx.schema) options.schema = queryLocal(ctx.schema);
	if (returningExprs) options.returning = returningExprs;

	return sqlInsertStmt(options);
}

/**
 * Compile an UPSERT FROM statement (INSERT ... SELECT ... ON CONFLICT DO UPDATE).
 *
 * Produces: INSERT INTO target SELECT ... FROM source ON CONFLICT (cols) DO UPDATE SET col = EXCLUDED.col
 */
export function compileUpsertFrom(
	config: UpsertFromConfig,
	ctx: CompilerContext,
	state: CompilerState,
): Node {
	const source = config.source;
	const sourceAlias = source.qualifier;
	const sourceSchema =
		source.kind === 'declared-table' && ctx.schema
			? queryLocal(ctx.schema)
			: undefined;
	const dbColumns = config.columns
		?.map(sourceColumnPair)
		.map(({ target }) => target);

	// Build SELECT target list
	let targetList: Node[];
	if (config.columns && config.columns.length > 0) {
		targetList = config.columns
			.map(sourceColumnPair)
			.map(({ target, source: sourceColumn }) =>
				sqlResTarget(
					sqlColumnRef(sourceColumn, sourceAlias, sourceSchema),
					target,
				),
			);
	} else {
		// SELECT *
		targetList = [
			{
				ResTarget: {
					val: { ColumnRef: { fields: [{ A_Star: {} }] } },
				},
			},
		];
	}

	// Build WHERE clause for source query if present
	let whereClause: Node | undefined;
	if (config.whereCompiler) {
		whereClause = config.whereCompiler(
			{ ...ctx, currentAlias: sourceAlias },
			state,
		);
	}

	// Build LIMIT clause if specified
	let limitCount: Node | undefined;
	if (config.limit !== undefined) {
		limitCount = limitToNode(config.limit, state);
	}

	// Build the SELECT query
	const selectQuery: Node = {
		SelectStmt: {
			targetList,
			fromClause: [
				{
					RangeVar: {
						relname: sourceAlias,
						...(sourceSchema !== undefined && { schemaname: sourceSchema }),
						inh: true,
						relpersistence: 'p',
					},
				},
			],
			...(whereClause && { whereClause }),
			...(limitCount && { limitCount }),
		},
	};

	// Build RETURNING clause
	const targetTable =
		config.targetTableMetadata?.physicalName ?? config.targetTable;
	const returningExprs = buildReturningExprs(
		config.returning,
		targetTable,
		config.returningSources,
		config.returningItems,
	);

	// Build ON CONFLICT clause: DO UPDATE SET col = EXCLUDED.col for non-conflict columns
	const conflictColumns =
		config.conflictColumnAddresses?.map((address) => address.physicalName) ??
		config.conflictColumns;
	if (conflictColumns.length === 0)
		throw new InvalidOperationError(
			'upsert',
			'upsert-from needs at least one conflict column: ON CONFLICT DO UPDATE requires a conflict target',
		);
	const conflictInfer = {
		indexElems: conflictColumns.map((col) => ({
			IndexElem: {
				name: col,
			},
		})),
	};

	// Determine update columns: all source columns minus conflict columns
	const updateColumns = config.columns
		? config.columns
				.map(sourceColumnPair)
				.filter(({ target }) => !conflictColumns.includes(target))
		: [];
	if (updateColumns.length === 0)
		throw new InvalidOperationError(
			'upsert',
			'upsert-from has nothing to update: every column this statement inserts is a conflict column; for rows without conflicts use insert-from with a source projecting the target columns, or the fluent builder with doNothing()',
		);

	const onConflictTargetList: Node[] = updateColumns.map(
		({ target: dbCol }) => {
			return {
				ResTarget: {
					name: dbCol,
					val: {
						ColumnRef: {
							fields: [
								{ String: { sval: 'excluded' } },
								{ String: { sval: dbCol } },
							],
						},
					},
				},
			};
		},
	);

	// Build INSERT statement with SELECT query + ON CONFLICT
	const options: SqlInsertOptions = {
		table: targetTable,
		selectQuery,
	};
	if (dbColumns) options.columns = dbColumns;
	if (ctx.schema) options.schema = queryLocal(ctx.schema);
	if (returningExprs) options.returning = returningExprs;

	// Get base InsertStmt and add onConflictClause manually
	const node = sqlInsertStmt(options);
	const insertNode = (node as InsertStmtNode).InsertStmt;
	insertNode.onConflictClause = {
		action: 'ONCONFLICT_UPDATE',
		infer: conflictInfer,
		...(onConflictTargetList.length > 0 && {
			targetList: onConflictTargetList,
		}),
	};

	return node;
}

// ============================================================================
// Helpers
// ============================================================================

function physicallyTypedArrayValue(
	boundValue: unknown[],
	paramRef: Node,
	witness: NonNullable<MutationColumnMetadata['typeWitness']>,
): Node {
	const relation = deparse(
		sqlRangeVar(
			witness.table,
			undefined,
			witness.schema ? queryLocal(witness.schema) : undefined,
		),
	);
	const physicalColumn: Node = {
		A_Indirection: {
			arg: typeCast(nullConstNode(), relation),
			indirection: [stringNode(witness.column)],
		},
	};
	const typeWitness = commonTableExpression(
		'bound_array_type',
		selectStmt({
			targetList: [sqlResTarget(coalesceExpr([physicalColumn, paramRef]))],
		}),
	);
	const guard = guardColumnArrayNulls(
		[boundValue],
		[paramRef],
		() => 'array assignment',
	);
	return {
		SubLink: {
			subLinkType: 'EXPR_SUBLINK',
			subselect: selectStmt({
				withClause: { ctes: [typeWitness] },
				targetList: [
					sqlResTarget(
						guard === undefined
							? paramRef
							: {
									CaseExpr: {
										args: [{ CaseWhen: { expr: guard, result: paramRef } }],
										defresult: nullConstNode(),
									},
								},
					),
				],
			}),
		},
	};
}

export function valueToNode(
	value: unknown,
	state: CompilerState,
	dbType?: string,
	forceParam = false,
	typeWitness?: MutationColumnMetadata['typeWitness'],
	assignmentInput?: AssignmentInput,
): Node {
	if (isCompiledMutationValue(value)) return value.compile(state);
	const boundValue = unwrapIssuedParamIntent(value);
	const isParam =
		boundValue !== value ||
		issuedValueMark(value, PARAM_INTENT_IDENTITY) === true ||
		issuedValueMark(value, CAPTURED_PARAM) === true;
	if (boundValue === null || boundValue === undefined) {
		if (forceParam || isParam) {
			state.parameters.push(boundValue ?? null);
			state.paramIndex++;
			return assignmentParamRef(state.paramIndex, assignmentInput);
		}
		return { A_Const: { isnull: true } };
	}

	// Add to parameters and return a ParamRef
	state.parameters.push(
		assignmentInput !== undefined && Array.isArray(boundValue)
			? captureAssignmentArrayParameter(boundValue, assignmentInput)
			: boundValue,
	);
	state.paramIndex++;
	const paramRef = assignmentParamRef(state.paramIndex, assignmentInput);
	if (
		assignmentInput === undefined &&
		Array.isArray(boundValue) &&
		!hasCustomPostgresSerializer(boundValue) &&
		dbType !== undefined &&
		isKnownNativeArrayType(dbType)
	) {
		if (typeWitness !== undefined)
			return physicallyTypedArrayValue(boundValue, paramRef, typeWitness);
		const cast = typeCast(paramRef, batchTransportType(dbType));
		const guard = guardColumnArrayNulls(
			[boundValue],
			[cast],
			() => 'array assignment',
		);
		if (guard !== undefined) {
			return {
				CaseExpr: {
					args: [{ CaseWhen: { expr: guard, result: cast } }],
					defresult: nullConstNode(),
				},
			};
		}
		return cast;
	}

	return paramRef;
}

function limitToNode(limit: number | ParamIntent, state: CompilerState): Node {
	if (isParamIntent(limit)) {
		state.parameters.push(unwrapParamIntent(limit));
		state.paramIndex++;
		return {
			ParamRef: {
				number: state.paramIndex,
			},
		};
	}
	return { A_Const: { ival: { ival: limit } } };
}

/** Internal sentinel for an absent insert cell; explicit undefined is SQL NULL. */
export const DEFAULT_INSERT_CELL = Symbol('default insert cell');

function assignmentToNode(
	value: unknown,
	state: CompilerState,
	dbType: string | undefined,
	typeWitness?: MutationColumnMetadata['typeWitness'],
	assignmentInput?: AssignmentInput,
): Node {
	return isSqlRaw(value)
		? parseRawExpression(value.sql)
		: valueToNode(value, state, dbType, false, typeWitness, assignmentInput);
}
