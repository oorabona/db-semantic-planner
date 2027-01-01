import {
	csvHeaderRecord,
	includeStrategyOf,
	planInScope,
	readCsvHeader,
	requireServerBoolean,
	resolveFromlessExpression,
	selectDeclaredIncludeStrategy,
	unsupportedSchemaFeatures,
	validateRecursiveSetOperation,
} from '@dbsp/core/internal';
import {
	closePgCheckout,
	connectPgCheckout,
	isExclusivePgCheckout,
	lostPgCheckout,
	notePgCheckoutError,
	queryPgCheckout,
	releasePgCheckout,
} from './pool-checkout.js';
import { assertRelationalOutput } from './relational-output.js';
/**
 * PgAdapter - Implements the Adapter interface for PostgreSQL using native pg driver.
 *
 * This adapter wraps a pg Pool instance and provides the unified
 * adapter interface for the db-semantic-planner ORM.
 *
 * @module pgsql-adapter
 */

import { randomBytes } from 'node:crypto';
import { isProxy } from 'node:util/types';
import type {
	AlterColumnOptions,
	CreateIndexOptions,
	DropIndexOptions,
	IndexInfo,
	TruncateOptions,
	VacuumOptions,
} from '@dbsp/core';
import { InvalidOperationError, POSTGRESQL_CAPABILITIES } from '@dbsp/core';
import {
	getRelationalReadPolicy,
	inspectMutationRows,
} from '@dbsp/core/internal';
import type {
	Adapter,
	AdapterCapabilities,
	AdapterLogger,
	AdapterStreamOptions,
	BatchUpdateIntent,
	ColumnIR,
	ColumnJsReadType,
	ColumnType,
	CompiledNqlQuery,
	CompiledQuery,
	CompileOptions,
	CsvExport,
	CsvFormat,
	CsvSource,
	CteQueryIntent,
	DbCasing,
	DecodedJsonColumns,
	DeleteIntent,
	DialectCapabilities,
	Dump,
	DumpMeta,
	ExplainReadOptions,
	ExpressionIntent,
	IncludePayloadShape,
	IncludeStrategyDecision,
	IncludeStrategyRequest,
	InsertFromIntent,
	InsertIntent,
	InsertSelectIntent,
	ModelIR,
	MutationReturningItem,
	NqlBindingColumnTypeInfo,
	NqlRuntimeBinding,
	OutputDescriptor,
	PinnedConnectionOptions,
	PlanReport,
	QueryIntent,
	RecursivePlanReport,
	SetOperationIntent,
	TableIR,
	TransactionBeginOptions,
	TransactionOptions,
	UpdateIntent,
	UpsertFromIntent,
	UpsertIntent,
	UpsertSelectIntent,
	WhereIntent,
} from '@dbsp/types';
import { EXPRESSION_BRAND } from '@dbsp/types';
import {
	assertCompiledQuery,
	compiledQueryFromProjection,
	requiresUnnamedCompiledQuery,
} from '@dbsp/types/adapter-sdk';
import type { SchemaTranslationAnswers } from '@dbsp/types/internal';
import {
	type ConnectionAvailability,
	cursorSlotsOf,
	enableCountReads,
	enableCursorReads,
	getNqlBindingRefName,
	getTrustedNqlRelationFilterFields,
	isNqlBindingRef,
	issuedValueMark,
	issueValue,
	NQL_BINDING_ARRAY_CELLS,
	NQL_BINDING_PRODUCER,
	NQL_BINDING_ROW_TEXT,
	NQL_BINDING_SUBMITTED_SQL,
	type NqlBindingProducer,
	type PredicateScope,
	predicateFieldPath,
	predicateScopes,
	recordCursorCells,
	resolveDeclaredRelationPath,
	SERVER_TEXT_ANSWER,
	type ServerTextReceiver,
	unknownColumnMessage,
} from '@dbsp/types/internal';
import type { Node, SelectStmt } from '@pgsql/types';
import type {
	FieldDef,
	Query as PgDriverQuery,
	Pool,
	PoolClient,
	QueryConfig,
	QueryResult,
	QueryResultRow,
} from 'pg';
import pg from 'pg';

import {
	type AdapterCompilerDeps,
	includePlanningScope,
} from './adapter-compiler-deps.js';
import {
	compileBatchUpdate as compileBatchUpdateImpl,
	compileDelete as compileDeleteImpl,
	compileInsertFrom as compileInsertFromImpl,
	compileInsert as compileInsertImpl,
	compileInsertSelect as compileInsertSelectImpl,
	compileNqlWriteSourcePolicy,
	compileUpdate as compileUpdateImpl,
	compileUpsertFrom as compileUpsertFromImpl,
	compileUpsert as compileUpsertImpl,
	compileUpsertSelect as compileUpsertSelectImpl,
	POSTGRESQL_PARAMETER_LIMIT,
	prepareBatchSelect,
	requiredWriteBindings,
	resolveWriteFromSource,
	returnsRowsWithoutData,
	validateMutationRowCount,
	type WriteFromSource,
} from './adapter-compiler-mutations.js';
import {
	bindingOf,
	compileCteQueryEnvelope,
	compileCteQuery as compileCteQueryImpl,
	compileRecursive as compileRecursiveImpl,
	createPlanReportForQuery,
	explicitCteOutputNames,
	explicitSelectNames,
	issuedReadPlan,
} from './adapter-compiler-recursive.js';
import {
	assertPlannedReportAuthority,
	compileSelect,
	compileSelectEnvelope,
	nestedSelectCompiler,
} from './adapter-compiler-select.js';
import {
	DEFAULT_PK_COLUMN,
	defaultFkDerivation,
	type FkColumnDerivation,
} from './assert-field.js';
import {
	andExpr,
	funcCall,
	integerNode,
	selectStmt,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlRangeVar,
	sqlResTarget,
	stringConstNode,
	stringNode,
	typeCast,
} from './ast-helpers.js';
import {
	type BindingNameRegistry,
	emittedBindName,
	hasBindingName,
	type QueryScope,
	sourceBindingFor,
	sourceClassifier,
} from './binding-registry.js';
import {
	guardTypedArrayValue,
	isKnownNativeArrayType,
} from './column-array-null-guard.js';
import {
	beginGuardCapture,
	captureParameter,
	compiledCaptureFor,
	detachedPublishedParameters,
	isCapturedArray,
	rememberCompiledCapture,
} from './compiled-parameter-capture.js';
import {
	bindReadTemplate,
	type CapturedCompiler,
	compileReadTemplate,
} from './compiler-template.js';
import {
	assertExportSettings,
	type CopyOut,
	type CsvCopyTarget,
	CsvSourceFailure,
	CsvSourceReader,
	copyFromSql,
	copyIn,
	copyOut,
	copyToSql,
	EXPORT_SETTINGS_SQL,
	Interruption,
} from './csv-copy.js';
import {
	dbTypeCastTarget,
	fixedWidthArrayCastTarget,
	isDeclaredEnumType,
	renderColumnDbType,
	splitQualifiedIdentifier,
	validateDbType,
} from './db-type.js';
import type { GenerateDDLOptions } from './ddl/index.js';
import {
	generateCreateIndexSQL,
	generateDropIndexSQL,
	normalizeCreateIndexOptions,
} from './ddl/index-operations.js';
import { generateDDL as generateDDLStatements } from './ddl/public-api.js';
import {
	generateAlterColumnSQL,
	generateTruncateSQL,
	generateVacuumSQL,
} from './ddl/table-operations.js';
import {
	createDeclaredNameResolver,
	declaredColumnName,
	declaredTableName,
	getCachedPgPhysicalModel,
} from './declared-name-resolver.js';
import { deparseQuoted } from './deparse.js';
import { describeArrayInput } from './describe-array-input.js';
import { registerPgGroupedTextSender } from './grouped-text.js';
import { type CompilerContext, createCompilerState } from './handlers/types.js';
import {
	includedValueShapes,
	readIncludedValues,
	type TextParserOf,
} from './included-values.js';
import {
	type IntrospectedModelIR,
	type IntrospectionOptions,
	introspectWithExecutor as introspectDb,
} from './introspection.js';
import {
	decodedJsonKind,
	encodeReturnedArrayEvidence,
	isCatalogJsonTypeName,
	nqlArrayTypeCatalog,
	type ReturnedArrayCell,
	type ReturnedArrayEvidence,
	rebindReturnedCell,
	verifyReturnedArray,
} from './json-array-cells.js';
import {
	JsonParserFailure,
	jsonText,
	type ListRead,
	readList,
	UnreadJson,
} from './list-values.js';
import {
	decodeMatchInput,
	matchInputResultFor,
	requireMatchInputArrayTerminal,
} from './mutations/insert-match-input.js';
import {
	type ArrayInputCheck,
	type ArrayInputSite,
	annotateArrayInputSql,
	arrayInputCheck,
	arrayInputSites,
	captureArrayInputSites,
	hasSuspectArrayInput,
} from './native-array-input.js';
import {
	normalizeOpenLocalFlatPayloads,
	normalizeOpenLocalJsonPayloads,
} from './open-local-json-payload.js';
import { createParamRef } from './param-ref.js';
import type { PgPhysicalModel } from './physical-model/index.js';
import {
	getPostgresqlCapabilitiesTargetVersion,
	supportsPgTransactionTimeout,
} from './postgresql-capabilities.js';
import {
	derivePreparedStatementFingerprint,
	normalizeMaxPreparedStatements,
	PreparedStatementRegistry,
} from './prepared-statements.js';
import {
	assertNqlProjectionNames,
	compiledStatementAst,
	finalizeEnvelope,
	fromCompiledQuery,
	fromOutputDescriptors,
	outputKeyMapFor,
	type ProjectionEnvelope,
	preserveOneToOne,
	privateCursorWidth,
	projectNamedFields,
} from './projection-envelope.js';
import { modelColumnReadSource } from './read-policy.js';
import { MAX_DEPTH_LIMIT } from './recursive/cte-compiler.js';
import { queryScopeForBindingProjections } from './relation-target-projection.js';
import {
	compileResolvedExpression,
	withIssuedReadDeps,
} from './resolved-condition-compiler.js';
import {
	arrayInputSitesFor,
	type BoundResultSlot,
	bindResultProjection,
	encodeResultProjection,
	fixedResultSlots,
	hasLists,
	materializeResultRow,
	type ResultProjection,
	type ResultSlot,
	requireResultFields,
	requireResultRowWidth,
	resultJsonColumns,
	statementProjectionFor,
	writtenRead,
} from './result-projection.js';

type DeferredFieldParser = (value: string | Buffer) => unknown;
/** Leave a value as PostgreSQL sent it. */
const asReceived = (value: string | Buffer): unknown => value;
type NqlArrayCaptureSlot = {
	readonly key: string;
	readonly column: string;
};
const NQL_ARRAY_CAPTURE_OUTPUT = '__dbsp_binding_cells';
type NqlArrayCapture = {
	readonly producer: string;
	readonly slots: readonly NqlArrayCaptureSlot[];
	readonly sql: string;
	readonly arrayInput: readonly ArrayInputSite[] | undefined;
	readonly mutationCommand?: 'INSERT' | 'UPDATE' | 'DELETE';
	readonly recordSql: (sql: string) => void;
};
/** Where a consumed binding finds each of its columns in a returned row. */
type ReturnedTextColumns = ReadonlyMap<
	string,
	{ readonly index: number; readonly typeOid: number }
>;
/** The cells of a returned row as PostgreSQL sent them, before any parser. */
type ReturnedRowText = {
	readonly columns: ReturnedTextColumns;
	readonly cells: readonly unknown[];
};
type NqlArrayObservation =
	| { readonly rows: readonly (readonly ReturnedArrayEvidence[])[] }
	| { readonly missingKey: string; readonly reason?: string };
const capturedNqlArrayResults = new WeakMap<object, NqlArrayObservation>();

/** An absent or repeated output label supplies no position. */
function uniqueNqlFieldPositions<T>(
	fields: readonly T[],
	label: (field: T) => string | undefined,
): ReadonlyMap<string, number | undefined> {
	const positions = new Map<string, number | undefined>();
	for (const [index, field] of fields.entries()) {
		const name = label(field);
		if (name !== undefined)
			positions.set(name, positions.has(name) ? undefined : index);
	}
	return positions;
}

/** Remove the private suffix before pg selects or invokes any public parser. */
function observeNqlArrayResult<T extends QueryResultRow>(
	statement: PgDriverQuery<T>,
	capture: NqlArrayCapture,
): () => NqlArrayObservation {
	type RowDescription = {
		readonly fields: readonly FieldDef[];
		readonly fieldCount: number;
	};
	type DataRow = {
		readonly fields: readonly (string | null)[];
		readonly fieldCount: number;
	};
	const query = statement as typeof statement & {
		handleRowDescription(message: RowDescription): void;
		handleDataRow(message: DataRow): void;
	};
	const describe = query.handleRowDescription.bind(query);
	const data = query.handleDataRow.bind(query);
	const rows: ReturnedArrayEvidence[][] = [];
	let positions: number[] = [];
	let width: number | undefined;
	let missingKey: string | undefined;
	let reason: string | undefined;
	const firstKey = capture.slots[0]!.key;
	query.handleRowDescription = (message) => {
		const hasProof = message.fields.at(-1)?.name === NQL_ARRAY_CAPTURE_OUTPUT;
		width = message.fields.length - Number(hasProof);
		const publicFields = message.fields.slice(0, width);
		const publicPositions = uniqueNqlFieldPositions(
			publicFields,
			(field) => field.name,
		);
		positions = capture.slots.map(
			({ column }) => publicPositions.get(column) ?? -1,
		);
		missingKey ??= hasProof
			? capture.slots[positions.indexOf(-1)]?.key
			: firstKey;
		describe({
			...message,
			fields: publicFields,
			fieldCount: width,
		});
	};
	query.handleDataRow = (message) => {
		const publicWidth = width ?? 0;
		if (missingKey === undefined) {
			const field = message.fields[publicWidth];
			let payloads: unknown;
			if (
				width !== undefined &&
				message.fields.length === width + 1 &&
				field != null
			) {
				try {
					payloads = JSON.parse(field);
				} catch {
					missingKey = firstKey;
				}
			}
			if (!Array.isArray(payloads) || payloads.length !== positions.length) {
				missingKey = firstKey;
			} else {
				const evidence: ReturnedArrayEvidence[] = [];
				for (const [index, position] of positions.entries()) {
					const payload: unknown = payloads[index];
					const [status, textBase64, binaryBase64, widening, encoding] =
						Array.isArray(payload) ? payload : [];
					if (
						status !== 'array' ||
						(message.fields[position] === null
							? textBase64 !== null
							: typeof textBase64 !== 'string') ||
						typeof binaryBase64 !== 'string' ||
						typeof encoding !== 'string' ||
						(widening !== null &&
							(!Array.isArray(widening) ||
								widening.length !== 3 ||
								!Number.isInteger(widening[0]) ||
								widening[0] <= 0 ||
								typeof widening[1] !== 'string' ||
								typeof widening[2] !== 'string'))
					) {
						missingKey = capture.slots[index]!.key;
						if (status === 'scalar')
							reason =
								'PostgreSQL returned a scalar where a native array was declared';
						else if (status === 'missingSender')
							reason =
								'the PostgreSQL array element type lacks a binary send function';
						break;
					}
					evidence.push({
						textBase64,
						binaryBase64,
						encoding,
						...(widening !== null && {
							widening: {
								replayOid: widening[0],
								sourceSchema: widening[1],
								sourceType: widening[2],
							},
						}),
					});
				}
				if (missingKey === undefined) rows.push(evidence);
			}
		}
		data({
			...message,
			fields: message.fields.slice(0, publicWidth),
			fieldCount: publicWidth,
		});
	};
	return () =>
		missingKey === undefined && width !== undefined
			? { rows }
			: {
					missingKey: missingKey ?? firstKey,
					...(reason !== undefined && { reason }),
				};
}
/** The parser of each position of a result received unparsed. */
const deferredResultParsers = new WeakMap<
	object,
	readonly DeferredFieldParser[]
>();

/** Parse a row received unparsed, except the positions dbsp converts. */
function parseDeferredRow(
	row: unknown[],
	slots: readonly BoundResultSlot[],
	parsers: readonly DeferredFieldParser[],
	offset = 0,
): void {
	for (const [index, slot] of slots.entries()) {
		if (slot.conversion !== undefined) continue;
		const parser = parsers[index + offset];
		const value = row[index];
		if (
			(typeof value === 'string' || Buffer.isBuffer(value)) &&
			parser !== undefined
		)
			row[index] = parser(value);
	}
}

/**
 * An array of numbers as JSON texts. PostgreSQL quotes no element of such an
 * array, and writes the bounds first when they do not start at 1.
 */
function arrayTextAsJson(value: string | Buffer): string {
	return String(value)
		.replace(/^.*=/, '')
		.replace(/[^{},]+/g, (item) => (item === 'NULL' ? 'null' : `"${item}"`))
		.replaceAll('{', '[')
		.replaceAll('}', ']');
}

/** Read a `numeric[]` with the exact text of each element. */
function readNumericArray(value: string | Buffer): unknown {
	return JSON.parse(arrayTextAsJson(value));
}

/** Read an `int8[]` with a `bigint` for each element, like an `int8` column. */
function readInt8Array(value: string | Buffer): unknown {
	return JSON.parse(arrayTextAsJson(value), (_key, item) =>
		typeof item === 'string' ? BigInt(item) : item,
	);
}

/** The arrays that dbsp reads itself, by type OID. */
const exactArrayReaders: ReadonlyMap<
	number,
	(value: string | Buffer) => unknown
> = new Map([
	[1016, readInt8Array],
	[1231, readNumericArray],
]);

/** The text parsers of a client, or the driver's when it has none of its own. */
function textParserOf(client: object): TextParserOf {
	const own = client as Partial<Pick<PoolClient, 'getTypeParser'>>;
	return (oid) =>
		exactArrayReaders.get(oid) ??
		(typeof own.getTypeParser === 'function'
			? own.getTypeParser(oid, 'text')
			: pg.types.getTypeParser(oid, 'text'));
}

/** Why the included values of a result could not be read. */
const failedIncludedReads = new WeakMap<object, { readonly error: unknown }>();

/** The outputs of a result whose values travel as JSON. */
type JsonValues = {
	readonly includes: readonly IncludePayloadShape[];
	/** The lists of a result, by position. */
	readonly lists?: (
		fields: readonly FieldDef[],
	) => ReadonlyMap<number, { readonly key: string; readonly list: ListRead }>;
};

function jsonValuesOf(
	query: CompiledQuery,
	projection: ResultProjection | undefined,
	publicWidth: (fields: readonly FieldDef[]) => number = ({ length }) => length,
): JsonValues | undefined {
	const includes = includedValueShapes(query.hydrationPlan?.includePayloads);
	if (!hasLists(projection)) return includes && { includes };
	return {
		includes: includes ?? [],
		lists(fields) {
			let slots: readonly BoundResultSlot[];
			try {
				slots = bindResultProjection(
					projection,
					fields.slice(0, publicWidth(fields)),
				);
			} catch {
				// The caller binds the same projection and reports why it cannot.
				return new Map();
			}
			return new Map(
				slots.flatMap(({ key, list }, position) =>
					list === undefined ? [] : [[position, { key, list }] as const],
				),
			);
		},
	};
}

/** Read the lists of the rows, and parse every other JSON output kept as text. */
function readResultLists(
	result: QueryResult,
	lists: ReadonlyMap<number, { readonly key: string; readonly list: ListRead }>,
	parserOf: TextParserOf,
): void {
	const rows = result.rows as unknown[][];
	// A failure of the client's own parser fails the statement, so it comes
	// before the failure of a list, which leaves the statement executed.
	for (const row of rows)
		for (const [position, cell] of row.entries())
			if (cell instanceof UnreadJson && !lists.has(position))
				row[position] = cell.parse();
	for (const row of rows)
		for (const [position, { key, list }] of lists) {
			const cell = row[position];
			if (cell === null || cell === undefined) continue;
			const json =
				cell instanceof UnreadJson
					? cell.text
					: typeof cell === 'string' || Buffer.isBuffer(cell)
						? jsonText(cell)
						: JSON.stringify(cell);
			row[position] = readList(json, list, key, parserOf);
		}
}

/** Runs while the statement holds its client; its own failure is raised after it. */
function readResultIncludes(
	result: QueryResult,
	{ includes, lists }: JsonValues,
	parserOf: TextParserOf,
	deferredParsers?: DeferredFieldParser[],
): void {
	try {
		if (lists !== undefined) {
			const read = lists(result.fields);
			readResultLists(result, read, parserOf);
			if (deferredParsers !== undefined)
				for (const position of read.keys())
					deferredParsers[position] = asReceived;
		}
		const positions = readIncludedValues(
			result.rows as unknown[][],
			result.fields,
			includes,
			parserOf,
			deferredParsers === undefined
				? undefined
				: (cell, position) =>
						typeof cell === 'string' || Buffer.isBuffer(cell)
							? deferredParsers[position]!(cell)
							: cell,
		);
		if (deferredParsers !== undefined)
			for (const position of positions) deferredParsers[position] = asReceived;
	} catch (error) {
		// The client's own parser fails the statement, as inside the driver.
		if (error instanceof JsonParserFailure) throw error.thrown;
		failedIncludedReads.set(result, { error });
	}
}

function assertIncludesRead(result: QueryResult): void {
	const failed = failedIncludedReads.get(result);
	if (failed !== undefined) markCompletedStatementError(failed.error);
}

function markCompletedStatementError(error: unknown): never {
	const message = error instanceof Error ? error.message : String(error);
	const wrapped =
		error instanceof RangeError
			? new RangeError(`PostgreSQL statement executed, but ${message}`, {
					cause: error,
				})
			: new Error(`PostgreSQL statement executed, but ${message}`, {
					cause: error,
				});
	Object.defineProperty(wrapped, 'statementExecuted', {
		value: true,
		enumerable: true,
	});
	throw wrapped;
}

function materializeExecutedResultRow(
	row: readonly unknown[],
	slots: Parameters<typeof materializeResultRow>[1],
): Record<string, unknown> {
	try {
		return materializeResultRow(row, slots);
	} catch (error) {
		if (error instanceof RangeError) markCompletedStatementError(error);
		throw error;
	}
}

import { pgSchemaTranslationAnswers } from './schema-translation.js';
import {
	compileSetOperationEnvelope as compileSetOperationEnvelopeImpl,
	type SetOperationLeafCompiler,
} from './set-operation.js';
import {
	catalogName,
	declaredColumn,
	declaredTable,
	identifierText,
	queryLocal,
	type SqlIdentifier,
} from './sql-identifier.js';
import {
	commonTableExpression,
	requireStatementAst,
	setOperationStatement,
	shiftParameters,
	withLeadingCtes,
} from './statement-ast.js';
import { generateCursorName } from './streaming/cursor.js';
import {
	type PgsqlTransactionTimeoutParameter,
	type PgsqlTransactionTimeoutStatement,
	setLocalTransactionTimeoutSql,
	transactionTimeoutStatements,
} from './transaction-timeouts.js';
import { validateIdentifier } from './validate.js';
import { disambiguateNqlWriteSources } from './write-source-names.js';
import {
	isCatalogUuidColumn,
	isCatalogUuidDeclaration,
} from './write-source-types.js';

// ============================================================================
// Internal types
// ============================================================================

type StreamRowMapper<T> = {
	readonly positional?: true;
	readonly arrayInput?: readonly ArrayInputSite[];
	readonly includes?: JsonValues | undefined;
	readonly read: (result: QueryResult) => T[];
};

const MAX_NQL_RUNTIME_BINDING_VALUES_PARAMETERS = 32_000;
const MAX_POSTGRESQL_RESULT_COLUMNS = 1_664;

const PGSQL_CONNECTION_AVAILABLE: ConnectionAvailability = {
	status: 'available',
};

const PGSQL_CONNECTION_UNAVAILABLE: ConnectionAvailability = {
	status: 'unavailable',
	reason: 'this PgAdapter was constructed without a connection.',
	fix: 'Use createPgAdapter(pool) to execute database operations.',
};

/**
 * SQL that resolves a table name (bound as the given positional param, e.g. '$1')
 * to its schema the way an unqualified reference does — the first search_path
 * schema containing it — for catalog reads with no explicit schema. Evaluates to
 * NULL when the table is not visible on the current search_path. Runs in the same
 * query as the catalog read, so a pooled connection cannot resolve against one
 * session and read against another.
 */
const RESOLVE_TABLE_SCHEMA_SQL = (tableParam: string): string =>
	'(SELECT n.nspname FROM pg_catalog.pg_class c ' +
	'JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace ' +
	`WHERE c.oid = to_regclass(quote_ident(${tableParam})))`;

const NO_ACTIVE_SQL_TRANSACTION = '25P01';
const IN_FAILED_SQL_TRANSACTION = '25P02';
const INVALID_SAVEPOINT_SPECIFICATION = '3B001';
const SAVEPOINT_RANDOM_BYTES = 16;

const RAW_SQL_TRANSACTION_CONTROL_MESSAGE =
	'Transaction control through raw SQL inside a scope dbsp is managing is unsupported. ' +
	'`COMMIT`, `ROLLBACK`, and `PREPARE TRANSACTION` end the transaction dbsp is working inside; dbsp detects that and fails loudly, but the data is already whatever your statement made it. ' +
	'Raw savepoint control (`SAVEPOINT`, `RELEASE SAVEPOINT`, `ROLLBACK TO SAVEPOINT`) can alter the savepoint stack before dbsp sees the command tag; dbsp poisons the scope, but it cannot make that command un-run. ' +
	"Manage your transaction outside dbsp's calls.";

const RAW_SQL_MULTI_COMMAND_MESSAGE =
	'dbsp cannot reason about a multi-command raw call inside a transaction it manages. ' +
	'Those commands have already run, and dbsp cannot undo what they already did. ' +
	'Send one command per call, or manage the transaction yourself.';

const ABORTED_COMMIT_MESSAGE =
	'PostgreSQL returned ROLLBACK for COMMIT. The transaction was already aborted, no changes were committed, and dbsp is reporting that failed commit explicitly.';

const TRANSACTION_ABORTED_MESSAGE =
	'PostgreSQL transaction is aborted because a statement failed inside a dbsp-managed scope and that failure was caught. Roll back the surrounding transaction; the swallowed statement failure is the cause worth reporting.';

const TRANSACTION_ABORT_SIGNAL_MESSAGE =
	'transaction aborted via AbortSignal before it committed';

const PINNED_CONNECTION_ABORT_SIGNAL_MESSAGE =
	'pinned connection aborted via AbortSignal before the call completed';

const BORROWED_TRANSACTION_ABORT_SIGNAL_MESSAGE =
	'AbortSignal is only supported for a pool-owned top-level transaction; it cannot be used with a borrowed or nested transaction because dbsp does not own that connection.';

const BORROWED_PINNED_CONNECTION_ABORT_SIGNAL_MESSAGE =
	'AbortSignal is only supported for a pool-owned withPinnedConnection(); it cannot be used with a borrowed or nested pinned connection because dbsp does not own that connection.';

const ADVISORY_LOCK_LOST_MESSAGE =
	'The connection was lost before PostgreSQL confirmed the release of the advisory lock. Another session may have taken the lock while the callback was running. Work that was already committed stays committed.';
const ADVISORY_LOCK_CLEANUP_OWNERSHIP_MESSAGE =
	'the session may still hold the advisory lock; pool-owned connections are destroyed to free it, but borrowed connections remain caller-owned and must not be returned to a pool while they may still hold the lock';

const NESTED_TRANSACTION_OPTIONS_MESSAGE =
	'isolationLevel/readOnly apply only to a top-level transaction, not a nested savepoint';

const TRANSACTION_TIMEOUT_MESSAGE =
	'PostgreSQL transaction timeout elapsed inside a dbsp-managed transaction.';

const SAVEPOINT_SCOPE_BUSY_MESSAGE =
	'Cannot start another dbsp savepoint scope on this PostgreSQL connection because one is already active. Savepoint scopes are single-flight per connection; await the active dbsp operation before starting another.';

const SAVEPOINT_SCOPE_OWNER_MESSAGE =
	'This PostgreSQL connection is currently inside a dbsp-managed scope owned by another transaction adapter. Use the transaction adapter passed to the callback instead of an ancestor adapter.';

const TRANSACTION_SCOPE_ENDED_MESSAGE =
	'This PostgreSQL transaction adapter belongs to a transaction that has ended.';

const PINNED_CONNECTION_SCOPE_ENDED_MESSAGE =
	'This PostgreSQL pinned connection adapter belongs to a withPinnedConnection() scope that has ended.';

const TRANSFER_OPEN_MESSAGE =
	'An exportCsv() or importCsv() is open on this PostgreSQL connection. Wait for its end, or leave the export, before another operation.';

const TRANSFER_NOT_AWAITED_MESSAGE =
	'An exportCsv() or importCsv() was still open when the callback around it ended. Await the import, and read the export to its end or leave it, before the callback returns. The transaction was rolled back.';

const NESTED_TRANSACTION_NOT_AWAITED_MESSAGE =
	'Nested transactions must be awaited before the transaction callback returns.';

const TRANSACTION_CONTROL_COMMAND_TAGS = new Set([
	'BEGIN',
	'START',
	'START TRANSACTION',
	'COMMIT',
	'ROLLBACK',
	'SAVEPOINT',
	'RELEASE',
	'PREPARE',
	'PREPARE TRANSACTION',
]);
const PREPARE_COMMAND_TAG = 'PREPARE';
const pgsqlAdapterInternalOptionsKey: unique symbol = Symbol(
	'dbsp-pgsql-adapter-internal-options',
);
const rollbackOnlyPgsqlScopeBrand: unique symbol = Symbol(
	'dbsp.pgsql.rollback-only-scope',
);

/** A scope minted by withScratchScope and guaranteed to roll back on success. */
export type PgRollbackOnlyScope<DB = unknown> = PgAdapter<DB> & {
	readonly [rollbackOnlyPgsqlScopeBrand]: typeof rollbackOnlyPgsqlScopeBrand;
};

type DbspClientScopeKind =
	| 'transaction'
	| 'pinned-connection'
	| 'transaction-savepoint'
	| 'statement-savepoint';

type DbspScopeToken = symbol;

type DbspClientScope = {
	readonly kind: DbspClientScopeKind;
	readonly token: DbspScopeToken;
	readonly state: DbspScopeState;
};

type DbspScopeState = {
	poisoned: DbspScopePoison | undefined;
	/** The transfer open in this scope, or in one nested in it. */
	transfer: OpenTransfer | undefined;
	statementLock: DbspScopeStatementLock;
	children: DbspScopeChildren;
	closing: boolean;
	streamFailureRecovery: (() => Promise<void>) | undefined;
	streamRecoveryStarted: boolean;
};

type DbspScopeChildren = {
	open: number;
	failure: DbspScopeFailure | undefined;
	transactions: Set<DbspChildTransaction>;
};

type DbspChildTransaction = {
	observed: boolean;
	failure: DbspScopeFailure | undefined;
	settled: boolean;
	settledPromise: Promise<void>;
	resolveSettled: () => void;
};

type DbspChildTransactionObserver = {
	observed: boolean;
	child: DbspChildTransaction;
	parentChildren: DbspScopeChildren;
	release: (failure?: DbspScopeFailure) => void;
};

type DbspScopePoisonOrigin = 'caller' | 'cleanup';

type DbspScopePoison = {
	readonly error: Error;
	readonly origin: DbspScopePoisonOrigin;
};

type DbspScopeFailure = {
	readonly error: unknown;
};

type DbspScopeStatementLock = {
	tail: Promise<void> | undefined;
};

type QueryResultMetadata = {
	readonly command: string | undefined;
	readonly rowCount: number | null;
};

const activeClientScopes = new WeakMap<PoolClient, DbspClientScope[]>();

/** An `exportCsv()` or `importCsv()` that runs on a client others can use. */
type OpenTransfer = {
	/** Ends the steps of the transfer: a scope, the connection or PostgreSQL did. */
	readonly interruption: Interruption;
	/** Called when a scope around the transfer ends first. */
	readonly onStop: (() => void) | undefined;
	/** `ending` is the scope that ends, when it is not the innermost one. */
	stop(reason: Error, ending?: DbspScopeState): void;
	/** Resolves once the transfer has given its client back. */
	readonly closed: Promise<void>;
	/** Set while `COPY` runs: frees the client from it without an answer. */
	release: (() => void) | undefined;
	/** The scopes around the transfer, the innermost last. */
	readonly scopes: readonly DbspClientScope[];
};

const openTransfers = new WeakMap<PoolClient, OpenTransfer>();

/**
 * Cursors of `stream()` and `streamRaw()` that a caller has begun to read, each
 * with the scope that it reads in. The end of this scope ends the cursor too.
 */
const openCursors = new WeakMap<
	PoolClient,
	Set<{ readonly scope: DbspClientScope | undefined }>
>();

/** The statements that run on a borrowed client, outside a scope of dbsp. */
const runningStatements = new WeakMap<PoolClient, Set<Promise<unknown>>>();

/** Callbacks of `withPinnedConnection()` that run on a borrowed client. */
const pinnedCallbacks = new WeakMap<PoolClient, number>();

// Raw aliases can outlive the adapter scope that exposed them. Keep this taint
// on the physical connection so a later pool checkout cannot replay on a
// session another caller may have changed.
const rawClientExposures = new WeakSet<PoolClient>();
const preparedStatementRegistries = new WeakMap<
	Pool | PoolClient,
	{
		readonly maxStatements: number;
		readonly registry: PreparedStatementRegistry;
	}
>();

/**
 * Named statements that a specific physical client can no longer execute.
 *
 * This is deliberately client-local: a pooled query releases its errored
 * client, so no failure state must outlive that client through the pool.
 */
type PreparedStatementQuarantine = {
	allStatements: boolean;
	readonly fingerprints: Set<string>;
};

const preparedStatementQuarantines = new WeakMap<
	PoolClient,
	PreparedStatementQuarantine
>();

type StatementExecutionOptions = {
	readonly allowedScopeToken?: DbspScopeToken;
	readonly allowAncestorScopeToken?: boolean;
	readonly allowClosingScope?: boolean;
	readonly allowPoisonedScope?: boolean;
	readonly inspectTransactionControl?: boolean;
	readonly protectBorrowedClientTransaction?: boolean;
	/** Set only by execute()/executeWithMeta() for compiled parameterized SQL. */
	readonly prepareEligible?: boolean;
	/** Set only for dbsp's own grouped scratch text: several results are expected. */
	readonly severalCommands?: (ran: number) => void;
	readonly positional?: boolean;
	/** Ask for text results whatever the binary setting of the client. */
	readonly textResults?: true;
	/** Receive unparsed values, with the parser of each position beside them. */
	readonly deferParsers?: true;
	/** Return the text PostgreSQL sent, whatever parsers the application set. */
	readonly serverText?: boolean;
	readonly rawSqlStatement?: boolean;
	/** The transfer that sends this statement: others are refused while it is open. */
	readonly transfer?: OpenTransfer;
	/** Runs the statement in place of a query, for the protocol of `COPY`. */
	readonly send?: (client: PoolClient) => Promise<QueryResult>;
	readonly arrayInput?: ArrayInputCheck;
	readonly nqlArrayCapture?: NqlArrayCapture;
	/** Includes whose values are read with the parsers of the executing client. */
	readonly includes?: JsonValues | undefined;
};

type ClientTransactionSuccessAction = 'commit' | 'rollback';
type SavepointTransactionSuccessAction = 'release' | 'rollback' | 'keep';

type MaybeMultipleQueryResults<T extends QueryResultRow = QueryResultRow> =
	| QueryResult<T>
	| QueryResult<T>[];

type CleanupFailureError = AggregateError & {
	readonly cleanupError: unknown;
	readonly originalError?: unknown;
};

export type PgAdvisoryLockKey =
	| bigint
	| { readonly classId: number; readonly objId: number };

export type PgAdvisoryLockResult<T> =
	| { readonly acquired: true; readonly value: T }
	| { readonly acquired: false };

type ResolvedPgAdvisoryLockKey =
	| {
			readonly kind: 'bigint';
			readonly parameters: readonly [bigint];
			readonly lockSql: 'SELECT pg_advisory_lock($1)';
			readonly tryLockSql: 'SELECT pg_try_advisory_lock($1) AS acquired';
			readonly unlockSql: 'SELECT pg_advisory_unlock($1) AS unlocked';
			readonly description: string;
	  }
	| {
			readonly kind: 'pair';
			readonly parameters: readonly [number, number];
			readonly lockSql: 'SELECT pg_advisory_lock($1, $2)';
			readonly tryLockSql: 'SELECT pg_try_advisory_lock($1, $2) AS acquired';
			readonly unlockSql: 'SELECT pg_advisory_unlock($1, $2) AS unlocked';
			readonly description: string;
	  };

type PgsqlTransactionTimeoutSnapshot = readonly {
	readonly parameter: PgsqlTransactionTimeoutParameter;
	readonly value: string;
}[];

export interface ResolvedPgsqlTransactionBeginOptions {
	readonly isolationLevel?:
		| 'read committed'
		| 'repeatable read'
		| 'serializable';
	readonly readOnly?: boolean;
	readonly lockTimeoutMs?: number;
	readonly statementTimeoutMs?: number;
	readonly timeoutStatements: readonly PgsqlTransactionTimeoutStatement[];
	readonly hasLockTimeout: boolean;
	readonly hasStatementTimeout: boolean;
}

interface ResolvedPgsqlTransactionOptions
	extends ResolvedPgsqlTransactionBeginOptions {
	readonly idleInTransactionTimeoutMs?: number;
	readonly transactionTimeoutMs?: number;
	readonly signal?: AbortSignal;
}

export class PgRawSqlTransactionControlError extends Error {
	readonly dbspRawSqlTransactionControl = true;

	constructor(cause: unknown) {
		super(RAW_SQL_TRANSACTION_CONTROL_MESSAGE, { cause });
		this.name = 'PgRawSqlTransactionControlError';
	}
}

export class PgTransactionAbortedCommitError extends Error {
	readonly dbspTransactionAbortedCommit = true;

	constructor(cause: unknown) {
		super(ABORTED_COMMIT_MESSAGE, { cause });
		this.name = 'PgTransactionAbortedCommitError';
	}
}

export class PgTransactionAbortedError extends Error {
	readonly dbspTransactionAborted = true;

	constructor(cause: unknown) {
		super(TRANSACTION_ABORTED_MESSAGE, { cause });
		this.name = 'PgTransactionAbortedError';
	}
}

/**
 * Raised when a pool-owned top-level transaction is aborted through
 * `TransactionOptions.signal`, including while it waits for a pool client. A
 * client that arrives after the abort returns to the pool unused.
 */
export class PgTransactionAbortSignalError extends Error {
	readonly dbspTransactionAbortSignal = true;

	constructor() {
		super(TRANSACTION_ABORT_SIGNAL_MESSAGE);
		this.name = 'PgTransactionAbortSignalError';
	}
}

/**
 * Raised when a pool-owned `withPinnedConnection()` or `withAdvisoryLock()` is
 * aborted through its `signal`, including while it waits for a pool client. A
 * client that arrives after the abort returns to the pool unused.
 */
export class PgPinnedConnectionAbortSignalError extends Error {
	readonly dbspPinnedConnectionAbortSignal = true;

	constructor() {
		super(PINNED_CONNECTION_ABORT_SIGNAL_MESSAGE);
		this.name = 'PgPinnedConnectionAbortSignalError';
	}
}

export class PgTransactionOptionsError extends Error {
	readonly dbspTransactionOptions = true;

	constructor(message: string) {
		super(message);
		this.name = 'PgTransactionOptionsError';
	}
}

export class PgAdvisoryLockOptionsError extends Error {
	readonly dbspAdvisoryLockOptions = true;

	constructor(message: string) {
		super(message);
		this.name = 'PgAdvisoryLockOptionsError';
	}
}

/**
 * Raised when a statement inside a dbsp-managed transaction fails with a SQLSTATE
 * that matches a timeout the caller configured for that transaction: `55P03`
 * (`lock_not_available`) when `lockTimeoutMs` was set, or `57014` (`query_canceled`)
 * when `statementTimeoutMs` was set. The original PostgreSQL error is preserved as
 * `cause`.
 *
 * Classification is by SQLSTATE only. PostgreSQL assigns these codes to the OUTCOME,
 * not the cause: `55P03` is also raised by `FOR UPDATE NOWAIT`, and `57014` is also
 * raised by an external cancel (e.g. `pg_cancel_backend`). There is no locale-stable
 * structured field that separates the timeout from the other cause, so the message
 * text is deliberately NOT parsed. A `55P03` here is the configured `lock_timeout`
 * unless the statement used `NOWAIT` (the `noWait()` of a query, or raw SQL); a `57014` is the configured `statement_timeout` unless the backend was
 * cancelled from outside. Inspect `cause` when that distinction matters.
 */
export class PgTransactionTimeoutError extends Error {
	readonly dbspTransactionTimeout = true;

	constructor(
		cause: unknown,
		readonly timeout: 'lock_timeout' | 'statement_timeout',
	) {
		super(TRANSACTION_TIMEOUT_MESSAGE, { cause });
		this.name = 'PgTransactionTimeoutError';
	}
}

/** A configured PostgreSQL transaction timeout terminated the database session. */
export class PgTransactionSessionTimeoutError extends Error {
	constructor(
		cause: unknown,
		readonly timeout:
			| 'idle_in_transaction_session_timeout'
			| 'transaction_timeout',
	) {
		super('PostgreSQL terminated the session after a transaction timeout.', {
			cause,
		});
		this.name = 'PgTransactionSessionTimeoutError';
	}
}

/**
 * Raised when the single safe unnamed replay after a prepared-statement
 * infrastructure failure also fails. `message` is always the safe constant
 * `Prepared statement recovery replay failed.`; `cause` is the replay error;
 * `infrastructureError` is the original infrastructure error; and
 * `admissionFingerprint` identifies the admitted statement. DBSP-authored
 * messages carry no parameter values; preserved upstream errors, including the
 * standard Error `cause`, are unsanitized.
 */
export class PgPreparedStatementReplayError extends Error {
	readonly dbspPreparedStatementReplay = true;
	readonly originalInfrastructureError: unknown;
	readonly originalError: unknown;

	constructor(
		readonly admissionFingerprint: string,
		readonly infrastructureError: unknown,
		cause: unknown,
	) {
		super('Prepared statement recovery replay failed.', { cause });
		this.name = 'PgPreparedStatementReplayError';
		this.originalInfrastructureError = infrastructureError;
		this.originalError = infrastructureError;
	}
}

/**
 * A `pg.PoolClient` is a `pg.Pool` plus `release()`, and that structural shape
 * identifies the physical executor form. The validated structural form selects
 * executor-specific prepared-statement behavior; the caller's declaration controls
 * ownership and lifecycle.
 *
 * It must not throw: the type says `Pool | PoolClient`, but a JavaScript caller
 * reaches this with whatever they like, and a shape check that raises a TypeError
 * on `undefined` tells them nothing about what they did wrong.
 */
function isPoolClientLike(
	connection: Pool | PoolClient | undefined,
): connection is PoolClient {
	return (
		typeof connection === 'object' &&
		connection !== null &&
		'release' in connection &&
		typeof connection.release === 'function'
	);
}

/**
 * Whether PostgreSQL's last answer on this client left a transaction open, a
 * failed one included. `undefined` when the driver does not record it.
 */
export function poolClientTransactionOpen(
	client: PoolClient,
): boolean | undefined {
	const status = (client as { readonly _txStatus?: unknown })._txStatus;
	if (status === 'T' || status === 'E') return true;
	if (status === 'I') return false;
	return undefined;
}

/**
 * Whether a savepoint could only be refused, as no transaction is open. The
 * status is the one of the last answer, so a `BEGIN` still without answer does
 * not show: the operation that keeps the client awaits its own, and a client
 * lent by a caller never qualifies.
 */
function isOutsideTransaction(client: PoolClient): boolean {
	return (
		isExclusivePgCheckout(client) && poolClientTransactionOpen(client) === false
	);
}

function isPgErrorWithCode(error: unknown, code: string): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code?: unknown }).code === code
	);
}

/**
 * node-postgres throws this before sending a query when its client-local parsed
 * statement map already associates our exact name with other SQL. It has no
 * SQLSTATE, so recognize only its canonical message for the attempted name.
 */
function isDriverLocalPreparedStatementNameCollision(
	error: unknown,
	attemptedName: string,
): boolean {
	const message = `Prepared statements must be unique - '${attemptedName}' was used for a different statement`;
	return (
		error instanceof Error && !('code' in error) && error.message === message
	);
}

function isVerifiedPreparedStatementInfrastructureError(
	error: unknown,
): boolean {
	if (!hasPostgresSqlStateCode(error)) return false;
	if (typeof error !== 'object' || error === null) return false;
	const { code, routine } = error as {
		readonly code?: unknown;
		readonly routine?: unknown;
	};
	return (
		(code === '0A000' && routine === 'RevalidateCachedQuery') ||
		(code === '26000' && routine === 'FetchPreparedStatement') ||
		(code === '42P05' && routine === 'StorePreparedStatement')
	);
}

/**
 * Read the statement identity PostgreSQL reports in its top-level `message`
 * field for server-side prepared statement errors. The same extractor serves
 * missing- and duplicate-name errors: either can arise from a prepared-
 * statement operation nested inside the outer named statement, so the
 * code/routine pair alone cannot authorize replaying or quarantining that
 * outer statement. Do not consult diagnostic text from nested execution.
 *
 * This recognizes canonical/C-locale PostgreSQL messages only, and correlates
 * `does not exist` to 26000 and `already exists` to 42P05. Localized or
 * cross-paired deployments propagate 26000/42P05 failures without replay or
 * quarantine.
 */
function reportedPreparedStatementName(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null) return undefined;
	const { code, message } = error as {
		readonly code?: unknown;
		readonly message?: unknown;
	};
	if (typeof message !== 'string') return undefined;
	const match =
		/^prepared statement "([^"]+)" (does not exist|already exists)$/.exec(
			message,
		);
	if (match === null) return undefined;
	const [, name, suffix] = match;
	if (
		(code === '26000' && suffix === 'does not exist') ||
		(code === '42P05' && suffix === 'already exists')
	)
		return name;
	return undefined;
}

/**
 * 0A000 does not report a prepared-statement identity, so preserve its
 * existing conservative text-scoped quarantine. 26000 and 42P05 must name
 * precisely the statement this adapter submitted before either can affect
 * client state.
 */
function shouldQuarantinePreparedStatementInfrastructureError(
	error: unknown,
	attemptedName: string,
): boolean {
	if (!isVerifiedPreparedStatementInfrastructureError(error)) return false;
	const { code, routine } = error as {
		readonly code?: unknown;
		readonly routine?: unknown;
	};
	if (code === '0A000' && routine === 'RevalidateCachedQuery') return true;
	return reportedPreparedStatementName(error) === attemptedName;
}

function canReplayPreparedStatementInfrastructureError(
	error: unknown,
	attemptedName: string,
	replayInvalidatedPlans: boolean,
): boolean {
	if (!isVerifiedPreparedStatementInfrastructureError(error)) return false;
	const { code, routine } = error as {
		readonly code?: unknown;
		readonly routine?: unknown;
	};
	if (code === '0A000' && routine === 'RevalidateCachedQuery')
		return replayInvalidatedPlans;
	if (
		(code === '26000' && routine === 'FetchPreparedStatement') ||
		(code === '42P05' && routine === 'StorePreparedStatement')
	)
		return reportedPreparedStatementName(error) === attemptedName;
	return false;
}

type ReplayableParameterSnapshot = unknown[];

/**
 * Replay is an optional recovery path, so its defensive copy must remain
 * bounded. These limits apply independently to each snapshot or replay copy:
 * 64 Ki visited values, 16 MiB of UTF-8 string data, and 16 MiB of Buffer
 * data. Parameters above a limit remain valid for the named submission but
 * decline transparent replay.
 */
const REPLAY_SNAPSHOT_MAX_VISITED_NODES = 64 * 1024;
const REPLAY_SNAPSHOT_MAX_STRING_BYTES = 16 * 1024 * 1024;
const REPLAY_SNAPSHOT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array.prototype),
	'byteLength',
)!.get!;

type ReplayableParameterSnapshotBudget = {
	visitedNodes: number;
	stringBytes: number;
	bufferBytes: number;
};

function createReplayableParameterSnapshotBudget(): ReplayableParameterSnapshotBudget {
	return {
		visitedNodes: REPLAY_SNAPSHOT_MAX_VISITED_NODES,
		stringBytes: REPLAY_SNAPSHOT_MAX_STRING_BYTES,
		bufferBytes: REPLAY_SNAPSHOT_MAX_BUFFER_BYTES,
	};
}

function consumeReplayableParameterSnapshotNode(
	budget: ReplayableParameterSnapshotBudget,
): void {
	if (budget.visitedNodes === 0)
		throw new TypeError('replayable parameter snapshot node budget exceeded');
	budget.visitedNodes -= 1;
}

function consumeReplayableParameterSnapshotString(
	value: string,
	budget: ReplayableParameterSnapshotBudget,
): void {
	// Every UTF-8 code unit occupies at least one byte. Refuse oversized
	// strings before Buffer.byteLength() scans their full contents.
	if (value.length > budget.stringBytes)
		throw new TypeError('replayable parameter snapshot string budget exceeded');
	const bytes = Buffer.byteLength(value);
	if (bytes > budget.stringBytes)
		throw new TypeError('replayable parameter snapshot string budget exceeded');
	budget.stringBytes -= bytes;
}

function consumeReplayableParameterSnapshotBuffer(
	value: Buffer,
	budget: ReplayableParameterSnapshotBudget,
): void {
	// Check before Buffer.from() allocates its copy.
	const byteLength = Reflect.apply(
		TYPED_ARRAY_BYTE_LENGTH_GETTER,
		value,
		[],
	) as number;
	if (byteLength > budget.bufferBytes)
		throw new TypeError('replayable parameter snapshot Buffer budget exceeded');
	budget.bufferBytes -= byteLength;
}

/**
 * Produces the deliberately small parameter domain that can be replayed
 * without consulting caller-owned state. JSON-like arrays/plain objects are
 * copied recursively; Date and Buffer are the only supported object built-ins.
 * Everything else is intentionally replay-ineligible while still being valid
 * for the initial node-postgres submission.
 */
function captureReplayableParameterSnapshot(
	parameters: readonly unknown[],
): ReplayableParameterSnapshot | undefined {
	try {
		return cloneReplayableParameterValues(parameters);
	} catch {
		return undefined;
	}
}

function cloneReplayableParameterValues(
	parameters: readonly unknown[],
): ReplayableParameterSnapshot {
	const active = new WeakSet<object>();
	const copies = new WeakMap<object, unknown>();
	const budget = createReplayableParameterSnapshotBudget();
	const copy: unknown[] = [];
	for (const parameter of parameters) {
		copy.push(cloneReplayableParameterValue(parameter, active, copies, budget));
	}
	return copy;
}

function cloneReplayableParameterValue(
	value: unknown,
	active: WeakSet<object>,
	copies: WeakMap<object, unknown>,
	budget: ReplayableParameterSnapshotBudget,
): unknown {
	consumeReplayableParameterSnapshotNode(budget);
	if (value === null || typeof value === 'boolean') return value;
	if (typeof value === 'string') {
		consumeReplayableParameterSnapshotString(value, budget);
		return value;
	}
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value !== 'object')
		throw new TypeError('parameter is outside the replayable value domain');
	if (isProxy(value)) throw new TypeError('Proxy parameter is not replayable');
	if (active.has(value))
		throw new TypeError('cyclic parameter graph is not replayable');
	const priorCopy = copies.get(value);
	if (priorCopy !== undefined) return priorCopy;

	if (value instanceof Date) {
		if (Object.getPrototypeOf(value) !== Date.prototype)
			throw new TypeError('custom Date is not replayable');
		if (Reflect.ownKeys(value).length !== 0)
			throw new TypeError('custom Date is not replayable');
		return new Date(Date.prototype.getTime.call(value));
	}
	if (Buffer.isBuffer(value)) {
		if (Object.getPrototypeOf(value) !== Buffer.prototype)
			throw new TypeError('custom Buffer is not replayable');
		consumeReplayableParameterSnapshotBuffer(value, budget);
		const copy = Buffer.allocUnsafeSlow(value.length);
		value.copy(copy);
		return copy;
	}

	active.add(value);
	try {
		if (Array.isArray(value)) {
			if (Object.getPrototypeOf(value) !== Array.prototype)
				throw new TypeError('custom array is not replayable');
			// Refuse before descriptor inspection or new Array(length) can allocate
			// for more child values than this copy may visit.
			if (value.length > budget.visitedNodes)
				throw new TypeError(
					'replayable parameter snapshot node budget exceeded',
				);
			assertReplayableArrayProperties(value);
			const copy: unknown[] = new Array(value.length);
			copies.set(value, copy);
			for (let index = 0; index < value.length; index += 1) {
				copy[index] = cloneReplayableParameterValue(
					value[index],
					active,
					copies,
					budget,
				);
			}
			return copy;
		}
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null)
			throw new TypeError('custom object is not replayable');
		const descriptors = Object.getOwnPropertyDescriptors(value);
		if (Object.getOwnPropertySymbols(value).length !== 0)
			throw new TypeError('symbol-keyed parameter is not replayable');
		const copy: Record<string, unknown> =
			prototype === null ? Object.create(null) : {};
		copies.set(value, copy);
		for (const [key, descriptor] of Object.entries(descriptors)) {
			if (!descriptor.enumerable || !('value' in descriptor))
				throw new TypeError('non-JSON parameter property is not replayable');
			consumeReplayableParameterSnapshotString(key, budget);
			Object.defineProperty(copy, key, {
				value: cloneReplayableParameterValue(
					descriptor.value,
					active,
					copies,
					budget,
				),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return copy;
	} finally {
		active.delete(value);
	}
}

function assertReplayableArrayProperties(value: unknown[]): void {
	for (let index = 0; index < value.length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (
			descriptor === undefined ||
			!descriptor.enumerable ||
			!('value' in descriptor)
		)
			throw new TypeError('non-JSON array parameter is not replayable');
	}
}

/**
 * A protocol-shaped, positionless failure is conservatively treated as
 * server-reported for reservation accounting. Its shape does not prove which
 * protocol phase was reached.
 */
function isPositionlessProtocolShapedFailure(error: unknown): boolean {
	return (
		hasPostgresSqlStateCode(error) &&
		(error as { readonly position?: unknown }).position === undefined &&
		!isVerifiedPreparedStatementInfrastructureError(error)
	);
}

function hasPostgresSqlStateCode(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const { code, severity } = error as {
		readonly code?: unknown;
		readonly severity?: unknown;
	};
	return (
		typeof severity === 'string' &&
		typeof code === 'string' &&
		/^[0-9A-Z]{5}$/.test(code)
	);
}

function shouldAbortPreparedStatementReservation(
	error: unknown,
	executor: Pool | PoolClient,
	attemptedName: string,
): boolean {
	if (
		typeof error === 'object' &&
		error !== null &&
		'position' in error &&
		(error as { readonly position?: unknown }).position !== undefined
	)
		return true;
	if (isDriverLocalPreparedStatementNameCollision(error, attemptedName))
		return true;
	// A pool may have accepted this name on a different physical client before a
	// later client reports missing state; retain the executor-scoped name there.
	if (!isPoolClientLike(executor)) return !hasPostgresSqlStateCode(error);
	if (isPositionlessProtocolShapedFailure(error)) return false;
	return true;
}

function isVerifiedClientWidePreparedStatementLoss(error: unknown): boolean {
	if (!hasPostgresSqlStateCode(error)) return false;
	if (typeof error !== 'object' || error === null) return false;
	const { code, routine } = error as {
		readonly code?: unknown;
		readonly routine?: unknown;
	};
	return code === '26000' && routine === 'FetchPreparedStatement';
}

function isPreparedStatementQuarantined(
	client: PoolClient,
	sql: string,
): boolean {
	const quarantine = preparedStatementQuarantines.get(client);
	return (
		quarantine?.allStatements === true ||
		quarantine?.fingerprints.has(derivePreparedStatementFingerprint(sql)) ===
			true
	);
}

function hasPreparedStatementQuarantine(client: PoolClient): boolean {
	return preparedStatementQuarantines.has(client);
}

function quarantinePreparedStatement(
	client: PoolClient,
	sql: string,
	clientWide: boolean,
): void {
	const quarantine = preparedStatementQuarantines.get(client);
	if (quarantine !== undefined) {
		if (clientWide) {
			quarantine.allStatements = true;
			quarantine.fingerprints.clear();
		} else if (!quarantine.allStatements) {
			quarantine.fingerprints.add(derivePreparedStatementFingerprint(sql));
		}
		return;
	}
	preparedStatementQuarantines.set(client, {
		allStatements: clientWide,
		fingerprints: clientWide
			? new Set()
			: new Set([derivePreparedStatementFingerprint(sql)]),
	});
}

function describeTransactionOptionValue(value: unknown): string {
	if (value === null) return 'null';
	if (typeof value === 'string') return `string ${JSON.stringify(value)}`;
	if (typeof value === 'number' && Number.isNaN(value)) return 'number NaN';
	try {
		return `${typeof value} ${String(value)}`;
	} catch {
		return typeof value;
	}
}

function resolvePgsqlTransactionIsolationLevel(
	value: unknown,
): ResolvedPgsqlTransactionBeginOptions['isolationLevel'] {
	if (value === undefined) return undefined;
	if (
		value === 'read committed' ||
		value === 'repeatable read' ||
		value === 'serializable'
	) {
		return value;
	}
	throw new PgTransactionOptionsError(
		`Unsupported transaction isolationLevel: ${describeTransactionOptionValue(value)}`,
	);
}

function resolvePgsqlTransactionReadOnly(
	value: unknown,
): ResolvedPgsqlTransactionBeginOptions['readOnly'] {
	if (value === undefined) return undefined;
	if (typeof value === 'boolean') return value;
	throw new PgTransactionOptionsError(
		`transaction readOnly must be a boolean when defined; received ${describeTransactionOptionValue(value)}`,
	);
}

function resolvePgsqlTransactionTimeoutMs(
	optionName:
		| 'lockTimeoutMs'
		| 'statementTimeoutMs'
		| 'idleInTransactionTimeoutMs'
		| 'transactionTimeoutMs',
	value: unknown,
): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	throw new PgTransactionOptionsError(
		`transaction ${optionName} must be a finite number when defined; received ${describeTransactionOptionValue(value)}`,
	);
}

function resolvePgsqlTransactionSignal(
	value: unknown,
): ResolvedPgsqlTransactionOptions['signal'] {
	if (value === undefined) return undefined;
	if (value instanceof AbortSignal) return value;
	throw new PgTransactionOptionsError(
		`transaction signal must be an AbortSignal when defined; received ${describeTransactionOptionValue(value)}`,
	);
}

type PgsqlTransactionBeginOptionRecord =
	| {
			readonly isolationLevel?: unknown;
			readonly readOnly?: unknown;
			readonly lockTimeoutMs?: unknown;
			readonly statementTimeoutMs?: unknown;
			readonly idleInTransactionTimeoutMs?: unknown;
			readonly transactionTimeoutMs?: unknown;
			readonly signal?: unknown;
	  }
	| null
	| undefined;

function transactionBeginOptionRecord(
	options: TransactionBeginOptions | TransactionOptions | undefined,
): PgsqlTransactionBeginOptionRecord {
	return options as PgsqlTransactionBeginOptionRecord;
}

function resolveTransactionBeginOptionsCore(
	optionRecord: PgsqlTransactionBeginOptionRecord,
): ResolvedPgsqlTransactionBeginOptions {
	const rawIsolationLevel = optionRecord?.isolationLevel;
	const rawReadOnly = optionRecord?.readOnly;
	const rawLockTimeoutMs = optionRecord?.lockTimeoutMs;
	const rawStatementTimeoutMs = optionRecord?.statementTimeoutMs;

	const isolationLevel =
		resolvePgsqlTransactionIsolationLevel(rawIsolationLevel);
	const readOnly = resolvePgsqlTransactionReadOnly(rawReadOnly);
	const lockTimeoutMs = resolvePgsqlTransactionTimeoutMs(
		'lockTimeoutMs',
		rawLockTimeoutMs,
	);
	const statementTimeoutMs = resolvePgsqlTransactionTimeoutMs(
		'statementTimeoutMs',
		rawStatementTimeoutMs,
	);
	const timeoutOptions: TransactionOptions = {
		...(lockTimeoutMs !== undefined && { lockTimeoutMs }),
		...(statementTimeoutMs !== undefined && { statementTimeoutMs }),
	};
	const timeoutStatements: readonly PgsqlTransactionTimeoutStatement[] =
		Object.freeze([...transactionTimeoutStatements(timeoutOptions)]);

	return Object.freeze({
		...(isolationLevel !== undefined && { isolationLevel }),
		...(readOnly !== undefined && { readOnly }),
		...(lockTimeoutMs !== undefined && { lockTimeoutMs }),
		...(statementTimeoutMs !== undefined && { statementTimeoutMs }),
		timeoutStatements,
		hasLockTimeout: lockTimeoutMs !== undefined,
		hasStatementTimeout: statementTimeoutMs !== undefined,
	});
}

export function resolveTransactionBeginOptions(
	options: TransactionBeginOptions | undefined,
): ResolvedPgsqlTransactionBeginOptions {
	const optionRecord = transactionBeginOptionRecord(options);
	if (
		optionRecord !== null &&
		optionRecord !== undefined &&
		'signal' in optionRecord
	) {
		throw new PgTransactionOptionsError(
			'stream transaction options do not support signal; AbortSignal is only supported by transaction()',
		);
	}
	return resolveTransactionBeginOptionsCore(optionRecord);
}

function resolveTransactionOptions(
	options: TransactionOptions | undefined,
): ResolvedPgsqlTransactionOptions {
	const optionRecord = transactionBeginOptionRecord(options);
	const beginOptions = resolveTransactionBeginOptionsCore(optionRecord);
	const rawSignal = optionRecord?.signal;
	const signal = resolvePgsqlTransactionSignal(rawSignal);
	const idleInTransactionTimeoutMs = resolvePgsqlTransactionTimeoutMs(
		'idleInTransactionTimeoutMs',
		optionRecord?.idleInTransactionTimeoutMs,
	);
	const transactionTimeoutMs = resolvePgsqlTransactionTimeoutMs(
		'transactionTimeoutMs',
		optionRecord?.transactionTimeoutMs,
	);
	const sessionTimeoutOptions = {
		...(idleInTransactionTimeoutMs === undefined
			? {}
			: { idleInTransactionTimeoutMs }),
		...(transactionTimeoutMs === undefined ? {} : { transactionTimeoutMs }),
	};

	return Object.freeze({
		...beginOptions,
		...sessionTimeoutOptions,
		timeoutStatements: Object.freeze([
			...beginOptions.timeoutStatements,
			...transactionTimeoutStatements(sessionTimeoutOptions),
		]),
		...(signal !== undefined && { signal }),
	});
}

function renderTransactionIsolationLevel(
	isolationLevel: ResolvedPgsqlTransactionBeginOptions['isolationLevel'],
): string {
	switch (isolationLevel) {
		case 'read committed':
			return 'READ COMMITTED';
		case 'repeatable read':
			return 'REPEATABLE READ';
		case 'serializable':
			return 'SERIALIZABLE';
		case undefined:
			throw new PgTransactionOptionsError(
				'transaction isolationLevel cannot be undefined when rendering BEGIN',
			);
		default:
			throw new PgTransactionOptionsError(
				`Unsupported transaction isolationLevel: ${String(isolationLevel)}`,
			);
	}
}

function transactionBeginSql(
	options: ResolvedPgsqlTransactionBeginOptions | undefined,
): string {
	const parts = ['BEGIN'];
	if (options?.isolationLevel !== undefined) {
		parts.push(
			`ISOLATION LEVEL ${renderTransactionIsolationLevel(
				options.isolationLevel,
			)}`,
		);
	}
	if (options?.readOnly === true) {
		parts.push('READ ONLY');
	} else if (options?.readOnly === false) {
		parts.push('READ WRITE');
	}
	return parts.join(' ');
}

function assertTopLevelOnlyTransactionOptionsAreAbsent(
	options: ResolvedPgsqlTransactionBeginOptions | undefined,
): void {
	if (
		options?.isolationLevel !== undefined ||
		options?.readOnly !== undefined
	) {
		throw new PgTransactionOptionsError(NESTED_TRANSACTION_OPTIONS_MESSAGE);
	}
}

function classifyPgsqlTransactionTimeout(
	error: unknown,
	options: ResolvedPgsqlTransactionBeginOptions | undefined,
): PgTransactionTimeoutError | undefined {
	if (error instanceof PgTransactionTimeoutError) {
		return error;
	}
	if (options === undefined) return undefined;
	// Classify by SQLSTATE only, gated on the caller having configured that timeout.
	// PostgreSQL overloads 55P03 (also NOWAIT) and 57014 (also external cancel) and
	// exposes no locale-stable field to separate the causes; see the JSDoc on
	// PgTransactionTimeoutError for the boundary. The original error is the `cause`.
	if (options.hasLockTimeout && isPgErrorWithCode(error, '55P03')) {
		return new PgTransactionTimeoutError(error, 'lock_timeout');
	}
	if (options.hasStatementTimeout && isPgErrorWithCode(error, '57014')) {
		return new PgTransactionTimeoutError(error, 'statement_timeout');
	}
	return undefined;
}

function transactionTimeoutErrorOrOriginal(
	error: unknown,
	options: ResolvedPgsqlTransactionBeginOptions | undefined,
): unknown {
	return classifyPgsqlTransactionTimeout(error, options) ?? error;
}

/** Reads a setting as PostgreSQL sent it, whatever parsers the application set. */
const SERVER_TEXT = { positional: true, serverText: true } as const;

function shownSetting(result: QueryResult): string {
	const row = result.rows[0] as unknown as readonly unknown[] | undefined;
	const value = row?.[0];
	if (typeof value !== 'string')
		throw new Error('SHOW did not return a string value');
	return value;
}

const transactionTimeoutSupport = new WeakMap<PoolClient, boolean>();
const transactionSessions = new WeakMap<PoolClient, PgTransactionSession>();

interface PgTransactionSession {
	readonly expired: Promise<never>;
	readonly reject: (error: Error) => void;
	readonly timeouts: Set<ResolvedPgsqlTransactionOptions>;
	scopes: number;
	deadlineScope?: DbspScopeState;
	recoveryFailure?: PgTransactionAbortedError;
	failure?: PgTransactionSessionTimeoutError;
	pendingFailure?: PgTransactionSessionTimeoutError;
	stopListening?: () => void;
}

function pgSessionTimeoutError(
	session: PgTransactionSession,
	error: unknown,
): PgTransactionSessionTimeoutError | undefined {
	const timeout = isPgErrorWithCode(error, '25P03')
		? 'idle_in_transaction_session_timeout'
		: isPgErrorWithCode(error, '25P04')
			? 'transaction_timeout'
			: undefined;
	if (timeout === undefined) return undefined;
	for (const options of session.timeouts) {
		const configured =
			timeout === 'transaction_timeout'
				? options.transactionTimeoutMs
				: options.idleInTransactionTimeoutMs;
		if (configured !== undefined)
			return new PgTransactionSessionTimeoutError(error, timeout);
	}
	return undefined;
}

function createPgTransactionSession(): PgTransactionSession {
	let rejectTimeout!: (error: Error) => void;
	const expired = new Promise<never>((_, reject) => {
		rejectTimeout = reject;
	});
	void expired.catch(() => undefined);
	return { expired, reject: rejectTimeout, scopes: 0, timeouts: new Set() };
}

function expirePgTransactionSession(
	session: PgTransactionSession,
	failure: PgTransactionSessionTimeoutError,
): void {
	if (session.failure !== undefined) return;
	session.failure = failure;
	session.reject(failure);
}

function listenForPgSessionExpiry(
	client: PoolClient,
	session: PgTransactionSession,
): () => void {
	const onError = (error: Error) => {
		const timeout =
			pgSessionTimeoutError(session, error) ?? session.pendingFailure;
		if (timeout) expirePgTransactionSession(session, timeout);
	};
	const stop = () => {
		client.removeListener('error', onError);
		client.removeListener('end', onEnd);
		delete session.stopListening;
	};
	const onEnd = () => {
		if (session.pendingFailure)
			expirePgTransactionSession(session, session.pendingFailure);
		stop();
	};
	client.on('error', onError);
	client.once('end', onEnd);
	return stop;
}

function watchPgTransactionSession(
	client: PoolClient,
	options: ResolvedPgsqlTransactionOptions | undefined,
) {
	const session =
		transactionSessions.get(client) ?? createPgTransactionSession();
	transactionSessions.set(client, session);
	session.scopes++;
	if (
		options?.idleInTransactionTimeoutMs !== undefined ||
		options?.transactionTimeoutMs !== undefined
	) {
		session.timeouts.add(options);
		session.stopListening ??= listenForPgSessionExpiry(client, session);
	}
	return {
		session,
		dispose: () => {
			if (options !== undefined) session.timeouts.delete(options);
			session.scopes--;
			// pg can emit a second error before the end event on a failed connection.
			if (session.scopes === 0 && session.failure === undefined) {
				session.stopListening?.();
				transactionSessions.delete(client);
			}
		},
	};
}

type TransferOperation = 'exportCsv' | 'importCsv';

/** The answer of a `COPY`, in the form that the statement checks read. */
function copyResult(rowCount: number): QueryResult {
	return { command: 'COPY', rowCount, oid: 0, fields: [], rows: [] };
}

async function sendRows(
	client: PoolClient,
	sql: string,
	rest: Uint8Array | undefined,
	reader: CsvSourceReader,
	transfer: OpenTransfer,
): Promise<number> {
	const { interruption } = transfer;
	const copy = copyIn(client, sql, interruption);
	transfer.release = copy.abandon;
	const nextRows = async () => {
		try {
			return await reader.next();
		} catch (error) {
			throw new CsvSourceFailure(error);
		}
	};
	try {
		if (rest?.length) await copy.write(rest);
		for (;;) {
			const chunk = await interruption.until(nextRows());
			if (chunk === undefined) break;
			if (chunk.length > 0) await copy.write(chunk);
		}
		return await copy.finish();
	} catch (error) {
		copy.abandon();
		throw error;
	} finally {
		transfer.release = undefined;
	}
}

async function runPgTransactionBody<T>(
	session: PgTransactionSession,
	body: () => Promise<T>,
): Promise<T> {
	if (session.failure) throw session.failure;
	if (session.recoveryFailure) throw session.recoveryFailure;
	const result = await Promise.race([body(), session.expired]);
	if (session.failure) throw session.failure;
	if (session.recoveryFailure) throw session.recoveryFailure;
	return result;
}

function notePgTransactionQueryError(client: PoolClient, error: unknown): void {
	const session = transactionSessions.get(client);
	if (!session || session.failure) return;
	const timeout = pgSessionTimeoutError(session, error);
	if (!timeout) return;
	const severity = (error as { readonly severity?: string }).severity;
	if (severity === 'FATAL') expirePgTransactionSession(session, timeout);
	// PostgreSQL localizes severity. Keep the error until the driver
	// confirms that the connection ended or receives a successful result.
	else if (severity !== 'ERROR') session.pendingFailure = timeout;
}

function nextSavepointName(): string {
	return `dbsp_savepoint_${randomBytes(SAVEPOINT_RANDOM_BYTES).toString('hex')}`;
}

function createScopeToken(): DbspScopeToken {
	return Symbol('dbsp-pgsql-scope');
}

function createScopeState(
	statementLock: DbspScopeStatementLock = { tail: undefined },
): DbspScopeState {
	return {
		poisoned: undefined,
		transfer: undefined,
		statementLock,
		children: {
			open: 0,
			failure: undefined,
			transactions: new Set(),
		},
		closing: false,
		streamFailureRecovery: undefined,
		streamRecoveryStarted: false,
	};
}

class ObservedChildTransactionPromise<T> extends Promise<T> {
	static override get [Symbol.species](): PromiseConstructor {
		return Promise;
	}

	readonly #markObserved: () => void;

	constructor(promise: Promise<T>, markObserved: () => void) {
		super((resolve, reject) => {
			promise.then(resolve, reject);
		});
		this.#markObserved = markObserved;
	}

	// biome-ignore lint/suspicious/noThenProperty: await and Promise.all must mark nested transaction promises observed.
	override then<TResult1 = T, TResult2 = never>(
		onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
		onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
	): Promise<TResult1 | TResult2> {
		this.#markObserved();
		return super.then(onfulfilled, onrejected);
	}

	override catch<TResult = never>(
		onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
	): Promise<T | TResult> {
		this.#markObserved();
		return super.catch(onrejected);
	}

	override finally(onfinally?: (() => void) | null): Promise<T> {
		this.#markObserved();
		return super.finally(onfinally);
	}
}

function normalizeCommandTag(command: string | undefined): string | undefined {
	return command?.trim().toUpperCase();
}

function isTransactionControlCommandTag(command: string | undefined): boolean {
	const normalized = normalizeCommandTag(command);
	return (
		normalized !== undefined && TRANSACTION_CONTROL_COMMAND_TAGS.has(normalized)
	);
}

function isPrepareCommandTag(command: string | undefined): boolean {
	return normalizeCommandTag(command) === PREPARE_COMMAND_TAG;
}

function queryResults<T extends QueryResultRow>(
	result: MaybeMultipleQueryResults<T>,
): readonly QueryResult<T>[] {
	return Array.isArray(result) ? result : [result];
}

function queryResultMetadata<T extends QueryResultRow>(
	result: QueryResult<T>,
): QueryResultMetadata {
	return {
		command: result.command,
		rowCount: result.rowCount,
	};
}

function queryResultsMetadata<T extends QueryResultRow>(
	result: MaybeMultipleQueryResults<T>,
): readonly QueryResultMetadata[] {
	return queryResults(result).map(queryResultMetadata);
}

function lastQueryResult<T extends QueryResultRow>(
	result: MaybeMultipleQueryResults<T>,
): QueryResult<T> {
	if (Array.isArray(result)) {
		const last = result.at(-1);
		if (last === undefined) {
			throw new Error('PostgreSQL returned no query results');
		}
		return last;
	}
	return result;
}

function describeThrown(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	if (typeof error === 'string') return error;
	return String(error);
}

function createCleanupFailureError(
	action: string,
	originalError: unknown,
	cleanupError: unknown,
): CleanupFailureError {
	const error = new AggregateError(
		[originalError, cleanupError],
		`${action}: ${describeThrown(cleanupError)}. The original failure is available as cause.`,
	) as CleanupFailureError;
	Object.defineProperties(error, {
		cause: { value: originalError, configurable: true },
		cleanupError: { value: cleanupError, configurable: true },
		originalError: { value: originalError, configurable: true },
	});
	return error;
}

function createCleanupOnlyError(
	action: string,
	cleanupError: unknown,
): CleanupFailureError {
	const error = new AggregateError(
		[cleanupError],
		`${action}: ${describeThrown(cleanupError)}.`,
	) as CleanupFailureError;
	Object.defineProperty(error, 'cleanupError', {
		value: cleanupError,
		configurable: true,
	});
	return error;
}

function addCleanupErrorToOriginal(
	originalError: unknown,
	cleanupError: unknown,
): unknown {
	if (originalError instanceof Error) {
		if (!Object.hasOwn(originalError, 'cause')) {
			Object.defineProperty(originalError, 'cause', {
				value: cleanupError,
				configurable: true,
			});
		}
		if (!Object.hasOwn(originalError, 'cleanupError')) {
			Object.defineProperty(originalError, 'cleanupError', {
				value: cleanupError,
				configurable: true,
			});
		}
		return originalError;
	}
	return createCleanupFailureError(
		'PostgreSQL stream cleanup failed: CLOSE cursor failed after the stream failed',
		originalError,
		cleanupError,
	);
}

function cleanupReleaseReason(error: unknown): Error | boolean | undefined {
	if (
		typeof error !== 'object' ||
		error === null ||
		!('cleanupError' in error)
	) {
		return undefined;
	}
	const cleanupError = (error as { readonly cleanupError?: unknown })
		.cleanupError;
	return cleanupError instanceof Error ? cleanupError : true;
}

const PG_ADVISORY_LOCK_INT64_MIN = -(1n << 63n);
const PG_ADVISORY_LOCK_INT64_MAX = (1n << 63n) - 1n;
const PG_ADVISORY_LOCK_INT32_MIN = -(2 ** 31);
const PG_ADVISORY_LOCK_INT32_MAX = 2 ** 31 - 1;

function resolvePgAdvisoryLockWait(wait: unknown): 'block' | 'try' {
	if (wait === undefined) return 'block';
	if (wait === 'block' || wait === 'try') return wait;
	throw new PgAdvisoryLockOptionsError(
		"PostgreSQL advisory lock wait option must be 'block' or 'try'.",
	);
}

function assertPgAdvisoryLockBigintKey(key: bigint): void {
	if (key < PG_ADVISORY_LOCK_INT64_MIN || key > PG_ADVISORY_LOCK_INT64_MAX) {
		throw new PgAdvisoryLockOptionsError(
			`PostgreSQL advisory lock bigint key must fit signed int64 (${PG_ADVISORY_LOCK_INT64_MIN} to ${PG_ADVISORY_LOCK_INT64_MAX}).`,
		);
	}
}

function assertPgAdvisoryLockInt32KeyPart(
	value: unknown,
	name: 'classId' | 'objId',
): asserts value is number {
	if (
		typeof value !== 'number' ||
		!Number.isInteger(value) ||
		value < PG_ADVISORY_LOCK_INT32_MIN ||
		value > PG_ADVISORY_LOCK_INT32_MAX
	) {
		throw new PgAdvisoryLockOptionsError(
			`PostgreSQL advisory lock ${name} must fit signed int32 (${PG_ADVISORY_LOCK_INT32_MIN} to ${PG_ADVISORY_LOCK_INT32_MAX}).`,
		);
	}
}

function resolvePgAdvisoryLockKey(
	key: PgAdvisoryLockKey,
): ResolvedPgAdvisoryLockKey {
	if (typeof key === 'bigint') {
		assertPgAdvisoryLockBigintKey(key);
		return {
			kind: 'bigint',
			parameters: [key],
			lockSql: 'SELECT pg_advisory_lock($1)',
			tryLockSql: 'SELECT pg_try_advisory_lock($1) AS acquired',
			unlockSql: 'SELECT pg_advisory_unlock($1) AS unlocked',
			description: `bigint key ${key}`,
		};
	}

	if (typeof key === 'object' && key !== null) {
		const classId = (key as { readonly classId?: unknown }).classId;
		const objId = (key as { readonly objId?: unknown }).objId;
		assertPgAdvisoryLockInt32KeyPart(classId, 'classId');
		assertPgAdvisoryLockInt32KeyPart(objId, 'objId');
		return {
			kind: 'pair',
			parameters: [classId, objId],
			lockSql: 'SELECT pg_advisory_lock($1, $2)',
			tryLockSql: 'SELECT pg_try_advisory_lock($1, $2) AS acquired',
			unlockSql: 'SELECT pg_advisory_unlock($1, $2) AS unlocked',
			description: `classId ${classId}, objId ${objId}`,
		};
	}

	throw new PgAdvisoryLockOptionsError(
		'PostgreSQL advisory lock key must be a bigint or { classId, objId }; strings are not accepted and dbsp does not hash lock keys.',
	);
}

/** Whether `target` is already among the causes of `error`. */
function hasErrorCause(error: unknown, target: unknown): boolean {
	const seen = new Set<unknown>();
	const pending: unknown[] = [error];
	while (pending.length > 0) {
		const item = pending.pop();
		if (item === target) return true;
		if (typeof item !== 'object' || item === null || seen.has(item)) continue;
		seen.add(item);
		pending.push((item as { readonly cause?: unknown }).cause);
		if (item instanceof AggregateError) pending.push(...item.errors);
	}
	return false;
}

function isRawSqlTransactionControlError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'dbspRawSqlTransactionControl' in error &&
		(error as { readonly dbspRawSqlTransactionControl?: unknown })
			.dbspRawSqlTransactionControl === true
	);
}

function isSavepointUnavailableError(error: unknown): boolean {
	return (
		isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION) ||
		isPgErrorWithCode(error, INVALID_SAVEPOINT_SPECIFICATION)
	);
}

function addRawSqlTransactionContext(error: unknown): unknown {
	const context =
		'dbsp rolled back the failed raw SQL to a savepoint, so the surrounding transaction is still usable. Side effects that do not participate in transactional rollback, including sequence advancement and session-level advisory locks, are not undone.';
	if (error instanceof Error) {
		error.message = `${error.message}; ${context}`;
		Object.defineProperty(error, 'dbspRawSqlContext', {
			value: context,
			configurable: true,
		});
	}
	return error;
}

function protectedStatementCleanupAction(
	rawSqlStatement: boolean,
	detail: string,
): string {
	const prefix = rawSqlStatement
		? 'PostgreSQL raw SQL cleanup failed'
		: 'PostgreSQL protected statement cleanup failed';
	return `${prefix}: ${detail}`;
}

function raise(error: unknown): never {
	throw error;
}

/** PostgreSQL returns identifiers truncated to its 63-byte identifier limit. */
function pgReturnedIdentifier(identifier: string): string {
	let result = '';
	let byteLength = 0;
	for (const character of identifier) {
		const width = Buffer.byteLength(character, 'utf8');
		if (byteLength + width > 63) break;
		result += character;
		byteLength += width;
	}
	return result;
}

function isCompiledNqlQuery(
	input: PlanReport | CompiledNqlQuery,
): input is CompiledNqlQuery {
	return (
		!('rootTable' in input) &&
		!('intent' in input) &&
		('query' in input ||
			'cteQuery' in input ||
			'mutation' in input ||
			'setOperation' in input ||
			'bindings' in input ||
			'mutationBindings' in input ||
			'runtimeBindings' in input)
	);
}

function findNqlBindingRefMarker(
	value: unknown,
	path: string,
	seen = new Set<object>(),
): { ref: string; path: string } | undefined {
	if (value === null || typeof value !== 'object') {
		return undefined;
	}

	if (isNqlBindingRef(value)) {
		return {
			ref: getNqlBindingRefName(value),
			path,
		};
	}

	// Only structural array slots can hold unresolved markers. Bound documents
	// are opaque, including documents with an accessor or a Proxy prototype.
	if (!Array.isArray(value) || isProxy(value)) return undefined;

	if (seen.has(value)) {
		return undefined;
	}
	seen.add(value);

	for (let i = 0; i < value.length; i++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, i);
		if (!descriptor || !('value' in descriptor)) continue;
		// Only an object can hold a marker: build no path for a scalar.
		if (descriptor.value === null || typeof descriptor.value !== 'object')
			continue;
		const found = findNqlBindingRefMarker(
			descriptor.value,
			`${path}[${i}]`,
			seen,
		);
		if (found) return found;
	}

	return undefined;
}

const compiledParameters = new WeakMap<CompiledQuery, readonly unknown[]>();

/**
 * Snapshots found free of markers when compiled, whose arrays nobody outside the
 * adapter has received. The first execution takes its snapshot out of this set,
 * because the driver receives the arrays and can write to them.
 */
const checkedSnapshots = new WeakSet<readonly unknown[]>();

function parametersForExecution(
	query: CompiledQuery,
	arrayInput?: readonly ArrayInputSite[],
): readonly unknown[] {
	return (
		compiledParameters.get(query) ??
		captureArrayInputSites(query.parameters, arrayInput, true)
	);
}

function guardCompiledQuery<T>(
	query: CompiledQuery<T>,
	context: string,
): CompiledQuery<T> {
	assertCompiledQuery(query);
	const executing = context === 'execute' || context === 'stream';
	const compiling = !executing && !compiledParameters.has(query);
	if (compiling) {
		const captured = compiledCaptureFor(query);
		if (captured !== undefined) compiledParameters.set(query, captured);
		else {
			const seen = new WeakMap<object, unknown>();
			compiledParameters.set(
				query,
				query.parameters.map((value) => captureParameter(value, seen)),
			);
		}
	}
	const parameters = parametersForExecution(query);
	const checked = executing && checkedSnapshots.delete(parameters);
	if (checked && context === 'execute') return query;
	const arrays = new Set<object>();
	const found = findNqlBindingRefMarker(parameters, 'parameters', arrays);
	if (found) {
		throw new Error(
			`NQL binding reference marker '${found.ref}' survived into emitted SQL parameters at ${found.path} while compiling ${context}. ` +
				'Binding references must resolve to CTE subqueries before SQL emission.',
		);
	}
	if (compiling && [...arrays].every(isCapturedArray))
		checkedSnapshots.add(parameters);
	return query;
}

function orderedNqlBindingNames(bundle: CompiledNqlQuery): string[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (const name of bundle.bindings?.keys() ?? []) {
		names.push(name);
		seen.add(name);
	}
	for (const name of bundle.runtimeBindings?.keys() ?? []) {
		if (!seen.has(name)) {
			names.push(name);
			seen.add(name);
		}
	}
	return names;
}

function statementReadsNqlBinding(
	statement: Node | undefined,
	bindings: readonly string[],
): boolean {
	if (statement === undefined || bindings.length === 0) return false;
	const emitted = new Set<string>(
		bindings.map((name) => emittedBindName(queryLocal(name))),
	);
	const visitsBinding = (node: unknown): boolean => {
		if (node === null || typeof node !== 'object') return false;
		if (Array.isArray(node)) return node.some(visitsBinding);
		const range = (node as { RangeVar?: { relname?: string } }).RangeVar;
		if (range?.relname !== undefined && emitted.has(range.relname)) return true;
		return Object.values(node).some(visitsBinding);
	};
	return visitsBinding(statement);
}

function shadowingLocalCteNames(bundle: CompiledNqlQuery): readonly string[] {
	return bundle.cteQuery?.ctes.map((cte) => cte.name) ?? [];
}

type NqlWriteSourceContext = {
	record(
		mutation: InsertFromIntent | UpsertFromIntent,
		source: WriteFromSource,
		declaredBody?: boolean,
	): void;
	readonly builtBindings: ReadonlySet<string>;
	readonly writableBindings: ReadonlySet<string>;
	readonly previewedBindings: ReadonlySet<string>;
	readonly forwardBindings?: ReadonlySet<string>;
	readonly recursiveNames?: BindingNameRegistry;
	readonly pendingOutputNames?: ReadonlyMap<string, ReadonlySet<string>>;
};

function* legacyPredicateSources(
	where: WhereIntent | undefined,
	source: string,
	model: ModelIR,
	scopes: readonly PredicateScope[] = [{ table: source }],
): Iterable<string> {
	if (where === undefined) return;
	const relationPath = (segments: readonly string[], from = source) =>
		resolveDeclaredRelationPath(model, from, segments);
	if ('field' in where) {
		const { table, relations } = predicateFieldPath(
			where,
			scopes,
			(table, name) => relationPath([name], table).ok,
		);
		if (relations.length > 0) {
			const path = relationPath(relations, table);
			if (path.ok) for (const hop of path.hops) yield hop.toTable;
		}
	}
	switch (where.kind) {
		case 'and':
		case 'or':
			for (const condition of where.conditions)
				yield* legacyPredicateSources(condition, source, model, scopes);
			break;
		case 'not':
			yield* legacyPredicateSources(where.condition, source, model, scopes);
			break;
		case 'in':
		case 'existsSubquery':
		case 'notExistsSubquery':
		case 'subquery':
			if (where.subquery)
				yield* legacyReadSources(where.subquery, model, scopes);
			break;
		case 'comparison':
		case 'expression': {
			const emitted =
				issuedValueMark(where.value, EXPRESSION_BRAND) === true
					? (where.value as { intent: ExpressionIntent }).intent
					: undefined;
			if (emitted)
				yield* legacyExpressionSources(emitted, source, model, scopes);
			if (where.kind === 'expression')
				yield* legacyExpressionSources(where.expr, source, model, scopes);
			break;
		}
		case 'relationFilter':
		case 'exists':
		case 'notExists': {
			const trusted = getTrustedNqlRelationFilterFields(where);
			if (trusted !== undefined) {
				for (const hop of trusted.hops) yield hop.target;
				yield trusted.targetTable;
				yield* legacyPredicateSources(
					where.where,
					trusted.targetTable,
					model,
					predicateScopes(where, trusted.targetTable, scopes),
				);
				break;
			}
			const segments =
				typeof where.relation === 'string'
					? where.relation.split('.')
					: where.relation;
			const path = relationPath(segments);
			if (path.ok) {
				for (const hop of path.hops) yield hop.toTable;
				yield* legacyPredicateSources(
					where.where,
					path.targetTable,
					model,
					predicateScopes(where, path.targetTable, scopes),
				);
			}
			break;
		}
	}
}

function* legacyExpressionSources(
	expression: ExpressionIntent,
	source: string,
	model: ModelIR,
	scopes: readonly PredicateScope[],
): Iterable<string> {
	switch (expression.kind) {
		case 'subquery':
			yield* legacyReadSources(expression.query, model, scopes);
			return;
		case 'customFn':
			for (const argument of expression.args)
				yield* legacyExpressionSources(argument, source, model, scopes);
			yield* legacyPredicateSources(expression.filter, source, model, scopes);
			return;
		case 'customOp':
			yield* legacyExpressionSources(expression.left, source, model, scopes);
			yield* legacyExpressionSources(expression.right, source, model, scopes);
			return;
		case 'cast':
			yield* legacyExpressionSources(expression.expr, source, model, scopes);
			return;
		case 'unary':
			yield* legacyExpressionSources(expression.operand, source, model, scopes);
			return;
		case 'namedArg':
			yield* legacyExpressionSources(expression.value, source, model, scopes);
			return;
		case 'array':
			for (const element of expression.elements)
				yield* legacyExpressionSources(element, source, model, scopes);
			return;
		case 'case':
			for (const { condition, result } of expression.when) {
				yield* legacyPredicateSources(condition, source, model, scopes);
				yield* legacyExpressionSources(result, source, model, scopes);
			}
			if (expression.else)
				yield* legacyExpressionSources(expression.else, source, model, scopes);
	}
}

function* legacyReadSources(
	query: QueryIntent,
	model: ModelIR,
	enclosing: readonly PredicateScope[] = [],
): Iterable<string> {
	const source = query.from;
	const scopes = [{ table: source }, ...enclosing];
	yield source;
	yield* legacyPredicateSources(query.where, source, model, scopes);
	yield* legacyPredicateSources(query.having, source, model, scopes);
	for (const join of query.joins ?? []) {
		if (join.table !== undefined) yield join.table;
		if (join.relation !== undefined) {
			const path = resolveDeclaredRelationPath(
				model,
				source,
				join.relation.split('.'),
			);
			if (path.ok) for (const hop of path.hops) yield hop.toTable;
		}
		yield* legacyPredicateSources(join.on, source, model, scopes);
	}
	if (query.select?.type === 'expressions') {
		for (const expression of query.select.columns)
			yield* legacyExpressionSources(expression, source, model, scopes);
	}
}

function recursiveOutputNames(
	bundle: CompiledNqlQuery,
	bindingNames: readonly string[],
): ReadonlyMap<string, ReadonlySet<string>> {
	const names = new Map<string, ReadonlySet<string>>();
	for (const name of bindingNames) {
		const runtime = bundle.runtimeBindings?.get(name);
		const mutation = bundle.mutationBindings?.get(name);
		if (runtime !== undefined) {
			names.set(name, new Set(runtime.columns));
		} else if (mutation !== undefined) {
			const outputs =
				'returningItems' in mutation ? mutation.returningItems : undefined;
			names.set(name, new Set(outputs?.map((item) => item.output)));
		} else {
			names.set(name, explicitSelectNames(bundle.bindings?.get(name)));
		}
	}
	for (const [name, outputs] of explicitCteOutputNames(
		bundle.cteQuery?.ctes ?? [],
	)) {
		names.set(name, outputs);
	}
	return names;
}

function removeShadowedNqlBindingNames(
	bindingNames: readonly string[],
	localCteNames: readonly string[],
): string[] {
	if (bindingNames.length === 0 || localCteNames.length === 0) {
		return [...bindingNames];
	}
	const localNames = new Set(localCteNames);
	return bindingNames.filter((name) => !localNames.has(name));
}

type NqlPolicyWrite = {
	readonly mutation: InsertFromIntent | UpsertFromIntent;
	readonly offset: number;
};

function inferNqlInsertFromColumns(
	intent: InsertFromIntent,
	model: ModelIR,
): readonly string[] {
	if (intent.columns !== undefined) {
		throw new InvalidOperationError(
			'insert_from',
			`empty column list for target '${intent.table}'`,
		);
	}

	const target = model.getTable(intent.table);
	const source = model.getTable(intent.source);
	if (!target || !source) {
		const role = target ? 'source' : 'target';
		const name = target ? intent.source : intent.table;
		throw new InvalidOperationError(
			'insert_from',
			`${role} '${name}' is missing from the model`,
		);
	}

	const columns = target.columns.map(({ name }) => name);
	const targetNames = new Set(columns);
	const sourceNames = new Set(source.columns.map(({ name }) => name));
	const sourceOnly = [...sourceNames].filter((name) => !targetNames.has(name));
	const targetOnly = columns.filter((name) => !sourceNames.has(name));
	if (sourceOnly.length > 0 || targetOnly.length > 0) {
		const sides = [];
		if (sourceOnly.length > 0)
			sides.push(
				`source-only columns in '${intent.source}': ${sourceOnly.map((name) => `'${name}'`).join(', ')}`,
			);
		if (targetOnly.length > 0)
			sides.push(
				`target-only columns in '${intent.table}': ${targetOnly.map((name) => `'${name}'`).join(', ')}`,
			);
		throw new InvalidOperationError(
			'insert_from',
			`${sides.join('; ')}. Use a binding with an explicit projection.`,
		);
	}
	if (columns.length === 0) {
		throw new InvalidOperationError(
			'insert_from',
			`source '${intent.source}' and target '${intent.table}' have no columns in the model`,
		);
	}
	return columns;
}

function isNqlPolicyWrite(
	mutation: CompiledNqlQuery['mutation'],
	deps: AdapterCompilerDeps,
): mutation is NqlPolicyWrite['mutation'] {
	return (
		(mutation?.type === 'insert_from' || mutation?.type === 'upsert_from') &&
		deps.defaultFilters !== undefined &&
		Object.hasOwn(deps.defaultFilters, mutation.source) &&
		deps.model.getTable(mutation.source) !== undefined
	);
}

function nqlWriteSourceLimit(operation: NqlPolicyWrite['mutation']['type']) {
	return new InvalidOperationError(
		operation,
		`${operation}: the NQL statement's default filters exceed PostgreSQL limit ${POSTGRESQL_PARAMETER_LIMIT}`,
	);
}

function addNqlWriteSourcePredicate(statement: Node, predicate: Node): Node {
	if (!('InsertStmt' in statement))
		throw new Error('Expected an NQL insert-from or upsert-from statement.');
	const body = statement.InsertStmt.selectStmt;
	if (!body || !('SelectStmt' in body))
		throw new Error('Expected a SELECT body for an NQL write source.');
	const { whereClause } = body.SelectStmt;
	return {
		InsertStmt: {
			...statement.InsertStmt,
			selectStmt: {
				SelectStmt: {
					...body.SelectStmt,
					whereClause: whereClause
						? andExpr(predicate, whereClause)
						: predicate,
				},
			},
		},
	};
}

function applyNqlWriteSourceFilters<T>(
	original: CompiledQuery<T>,
	leaf: ProjectionEnvelope<T>,
	ctes: readonly Node[],
	writes: ReadonlyMap<number, NqlPolicyWrite>,
	deps: AdapterCompilerDeps,
): CompiledQuery<T> {
	// Preserve the compile admission of a statement already beyond the wire
	// limit. PostgreSQL cannot bind it, with or without a filter.
	if (
		writes.size === 0 ||
		original.parameters.length > POSTGRESQL_PARAMETER_LIMIT
	)
		return original;
	const leafAst = requireStatementAst(leaf, 'the final NQL statement');
	const placements = new Map<
		number,
		{ predicate: Node; parameters: readonly unknown[]; offset: number }
	>();
	let added = 0;
	for (const [index, { mutation, offset }] of writes) {
		let policy: ReturnType<typeof compileNqlWriteSourcePolicy>;
		try {
			const cte = ctes[index];
			const statement =
				cte && 'CommonTableExpr' in cte
					? cte.CommonTableExpr.ctequery
					: leafAst;
			const select =
				statement && 'InsertStmt' in statement
					? statement.InsertStmt.selectStmt
					: undefined;
			const range =
				select && 'SelectStmt' in select
					? select.SelectStmt.fromClause?.[0]
					: undefined;
			const alias =
				range && 'RangeVar' in range
					? range.RangeVar.alias?.aliasname
					: undefined;
			policy = compileNqlWriteSourcePolicy(
				mutation.source,
				deps,
				alias === undefined ? undefined : queryLocal(alias),
			);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.startsWith(
					'Invalid ParamRef: ParamRef.number exceeds maximum (65535)',
				)
			)
				throw nqlWriteSourceLimit(mutation.type);
			throw error;
		}
		if (!policy) continue;
		const preceding = added;
		added += policy.parameters.length;
		if (original.parameters.length + added > POSTGRESQL_PARAMETER_LIMIT)
			throw nqlWriteSourceLimit(mutation.type);
		placements.set(index, {
			...policy,
			predicate: shiftParameters(policy.predicate, offset + preceding),
			offset,
		});
	}
	if (placements.size === 0) return original;

	const originalParameters =
		compiledCaptureFor(original) ?? original.parameters;
	const parameters: unknown[] = [];
	let consumed = 0;
	let shift = 0;
	const apply = (statement: Node, index: number): Node => {
		const placement = placements.get(index);
		if (!placement) return shiftParameters(statement, shift);
		parameters.push(
			...originalParameters.slice(consumed, placement.offset),
			...placement.parameters,
		);
		consumed = placement.offset;
		shift += placement.parameters.length;
		return addNqlWriteSourcePredicate(
			shiftParameters(statement, shift),
			placement.predicate,
		);
	};
	const filteredCtes = ctes.map((cte, index) => {
		if (!('CommonTableExpr' in cte) || !cte.CommonTableExpr.ctequery)
			throw new Error('Expected a compiled NQL binding CTE.');
		return {
			CommonTableExpr: {
				...cte.CommonTableExpr,
				ctequery: apply(cte.CommonTableExpr.ctequery, index),
			},
		};
	});
	const leafOffset = originalParameters.length - leaf.parameters.length;
	const ast = withLeadingCtes(
		apply(shiftParameters(leafAst, leafOffset), ctes.length),
		filteredCtes,
	);
	parameters.push(...originalParameters.slice(consumed));
	return guardCompiledQuery(
		finalizeEnvelope<T>(
			preserveOneToOne<T>(leaf, {
				sql: deparseQuoted(ast),
				parameters,
				ast,
				...(requiresUnnamedCompiledQuery(original) && {
					requiresUnnamedExecution: true,
				}),
			}),
			'write',
		),
		'NQL bundle',
	);
}

function runtimeBindingSourceTable(
	bundle: CompiledNqlQuery,
	name: string,
): string | undefined {
	return (
		bundle.mutationBindings?.get(name)?.table ??
		bundle.bindings?.get(name)?.from
	);
}

function mapRuntimeBindingColumnType(type: ColumnType): string | undefined {
	switch (type) {
		case 'string':
			return 'text';
		case 'text':
			return 'text';
		case 'number':
		case 'integer':
			return 'integer';
		case 'bigint':
			return 'bigint';
		case 'decimal':
			return 'numeric';
		case 'boolean':
			return 'boolean';
		case 'date':
			return 'date';
		case 'time':
			return 'time';
		case 'datetime':
		case 'timestamp':
			return 'timestamptz';
		case 'json':
		case 'jsonb':
			return 'jsonb';
		case 'uuid':
			return 'uuid';
		case 'daterange':
			return 'daterange';
		case 'tsrange':
			return 'tsrange';
		case 'tstzrange':
			return 'tstzrange';
		case 'int4range':
			return 'int4range';
		case 'int8range':
			return 'int8range';
		case 'numrange':
			return 'numrange';
		default:
			return undefined;
	}
}

function findRuntimeBindingSourceTable(
	model: ModelIR,
	sourceTable: string,
): TableIR | undefined {
	return (
		model.getTable(sourceTable) ??
		[...model.tables.values()].find((table) => table.name === sourceTable)
	);
}

function requireDeclaredNames(deps: AdapterCompilerDeps) {
	if (deps.declaredNames === undefined) {
		throw new Error(
			'Declared SQL identifiers require a ModelIR physical-name inventory.',
		);
	}
	return deps.declaredNames;
}

function runtimeCastTargetSchema(
	schemaName: string | undefined,
): string | undefined {
	return schemaName;
}

function resolveRuntimeBindingColumnType(
	bindingName: string,
	sourceTable: TableIR,
	columnName: string,
	schemaName: string | undefined,
): string {
	const column = sourceTable.columns.find(
		(candidate) => candidate.name === columnName,
	);
	if (column === undefined) {
		throw new Error(
			`NQL runtime binding '${bindingName}' cannot resolve projected column '${columnName}' on source table '${sourceTable.name}'.`,
		);
	}
	const originalDbType = column.originalDbType?.trim();
	const dbType =
		originalDbType !== undefined
			? renderColumnDbType(column, runtimeCastTargetSchema(schemaName))
			: mapRuntimeBindingColumnType(column.type);
	if (dbType === undefined || dbType.trim() === '') {
		throw new Error(
			`NQL runtime binding '${bindingName}' cannot resolve a PostgreSQL type for projected column '${columnName}' on source table '${sourceTable.name}'.`,
		);
	}
	const typeName = dbType.trim();
	try {
		validateDbType(typeName);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`NQL runtime binding '${bindingName}' cannot use PostgreSQL cast type for projected column '${columnName}': ${reason}`,
		);
	}
	return originalDbType !== undefined ? dbTypeCastTarget(typeName) : typeName;
}

function resolveRuntimeBindingColumnTypes(
	name: string,
	binding: NqlRuntimeBinding,
	model: ModelIR | undefined,
	sourceTableName: string,
	schemaName: string | undefined,
): readonly string[] {
	if (model === undefined) {
		throw new Error(
			`NQL runtime binding '${name}' cannot materialize non-empty rows because no model is available for source-table column type resolution.`,
		);
	}
	const sourceTable = findRuntimeBindingSourceTable(model, sourceTableName);
	if (sourceTable === undefined) {
		throw new Error(
			`NQL runtime binding '${name}' cannot resolve source table '${sourceTableName}' in the model.`,
		);
	}
	return binding.columns.map((column) =>
		resolveRuntimeBindingColumnType(name, sourceTable, column, schemaName),
	);
}

function runtimeBindingDeclaredOutputsByColumn(
	declaredOutputs: readonly OutputDescriptor[],
): ReadonlyMap<string, OutputDescriptor[]> {
	const byColumn = new Map<string, OutputDescriptor[]>();
	for (const entry of declaredOutputs) {
		const outputKey = entry.outputKey;
		const entries = byColumn.get(outputKey) ?? [];
		entries.push(entry);
		byColumn.set(outputKey, entries);
	}
	return byColumn;
}

function resolveRuntimeBindingDeclaredOutputColumnTypes(
	name: string,
	binding: NqlRuntimeBinding,
	model: ModelIR | undefined,
	schemaName: string | undefined,
): readonly (string | undefined)[] | undefined {
	if (binding.declaredOutputs === undefined) return undefined;
	const descriptorsByColumn = runtimeBindingDeclaredOutputsByColumn(
		binding.declaredOutputs,
	);
	const pgTypes: (string | undefined)[] = [];
	for (const column of binding.columns) {
		const entries = descriptorsByColumn.get(column) ?? [];
		if (entries.length === 0) return undefined;
		if (entries.length > 1) {
			throw new Error(
				`NQL runtime binding '${name}' cannot materialize output column '${column}' because its declared outputs are ambiguous.`,
			);
		}
		const [descriptor] = entries;
		if (descriptor === undefined) return undefined;
		if (
			descriptor.source.kind !== 'modelColumn' ||
			descriptor.shape.kind !== 'scalar'
		) {
			pgTypes.push(undefined);
			continue;
		}
		if (model === undefined) {
			throw new Error(
				`NQL runtime binding '${name}' cannot materialize declared output rows because no model is available for column type resolution.`,
			);
		}
		const sourceTable = findRuntimeBindingSourceTable(
			model,
			descriptor.source.table,
		);
		if (sourceTable === undefined) {
			throw new Error(
				`NQL runtime binding '${name}' cannot resolve declared output table '${descriptor.source.table}' in the model.`,
			);
		}
		pgTypes.push(
			resolveRuntimeBindingColumnType(
				name,
				sourceTable,
				descriptor.source.column,
				schemaName,
			),
		);
	}
	return pgTypes;
}

function assertRuntimeBindingValuesParameterCount(
	name: string,
	binding: NqlRuntimeBinding,
	parameterOffset: number,
): void {
	const valueParameterCount = binding.rows.length * binding.columns.length;
	if (
		valueParameterCount <= MAX_NQL_RUNTIME_BINDING_VALUES_PARAMETERS &&
		parameterOffset + valueParameterCount <=
			MAX_NQL_RUNTIME_BINDING_VALUES_PARAMETERS
	) {
		return;
	}
	const totalParameterCount = parameterOffset + valueParameterCount;
	throw new Error(
		`NQL runtime binding '${name}' would materialize ${valueParameterCount} VALUES parameters; ` +
			`limit is ${MAX_NQL_RUNTIME_BINDING_VALUES_PARAMETERS}. ` +
			`Current parameter offset is ${parameterOffset}, which would make ${totalParameterCount} total parameters before compiling the final statement.`,
	);
}

/**
 * Resolve the PostgreSQL cast type name for one binding column's neutral
 * type info (#213). `kind: 'aggregate'` maps `count` to `bigint`; any other
 * aggregate kind throws, so a forged or future aggregate variant fails loud
 * here instead of silently mis-typing. Every
 * resolved type name is re-validated via validateDbType: the type names reach
 * the SQL text, so they are checked where they are emitted.
 */
function resolvePgTypeForColumnTypeInfo(
	bindingName: string,
	column: string,
	info: NqlBindingColumnTypeInfo,
	schemaName: string | undefined,
): string {
	if (info.kind === 'aggregate' && info.fn !== 'count') {
		throw new Error(
			`NQL runtime binding '${bindingName}' cannot resolve a PostgreSQL type for projected column '${column}': unsupported aggregate kind '${String(info.fn)}'.`,
		);
	}
	const originalDbType =
		info.kind === 'aggregate' ? undefined : info.originalDbType?.trim();
	const rawType =
		info.kind === 'aggregate'
			? 'bigint'
			: originalDbType !== undefined
				? renderColumnDbType(
						{
							name: column,
							type: info.type,
							nullable: true,
							originalDbType,
							...(info.originalDbTypeSchema !== undefined && {
								originalDbTypeSchema: info.originalDbTypeSchema,
							}),
							...(info.originalDbTypeSchemaScope !== undefined && {
								originalDbTypeSchemaScope: info.originalDbTypeSchemaScope,
							}),
						},
						runtimeCastTargetSchema(schemaName),
					)
				: mapRuntimeBindingColumnType(info.type);
	if (rawType === undefined || rawType.trim() === '') {
		throw new Error(
			`NQL runtime binding '${bindingName}' cannot resolve a PostgreSQL type for projected column '${column}'.`,
		);
	}
	const typeName = rawType.trim();
	try {
		validateDbType(typeName);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`NQL runtime binding '${bindingName}' cannot use PostgreSQL cast type for projected column '${column}': ${reason}`,
		);
	}
	return originalDbType !== undefined ? dbTypeCastTarget(typeName) : typeName;
}

/** Resolve PostgreSQL cast types for every column of a typed runtime binding, in column order. */
function resolveRuntimeBindingCteColumnTypes(
	name: string,
	binding: NqlRuntimeBinding,
	schemaName: string | undefined,
): readonly string[] {
	const columnTypes = binding.columnTypes;
	if (columnTypes === undefined) {
		throw new Error(
			`NQL runtime binding '${name}' cannot resolve typed columns without a columnTypes map.`,
		);
	}
	return binding.columns.map((column) => {
		const info = columnTypes[column];
		if (info === undefined) {
			throw new Error(
				`NQL runtime binding '${name}' is missing type info for projected column '${column}'.`,
			);
		}
		return resolvePgTypeForColumnTypeInfo(name, column, info, schemaName);
	});
}

/** PostgreSQL describes each of these unquoted built-in spellings as OID 20. */
function isBuiltinInt8Spelling(value: string): boolean {
	const folded = value.toLowerCase();
	return (
		folded === 'int8' || folded === 'bigint' || folded === 'pg_catalog.int8'
	);
}

/** A typed runtime binding's cast, rather than a same-named declaration, owns its output. */
function materializedRuntimeOutputDescriptors(
	name: string,
	binding: NqlRuntimeBinding,
	declaredOutputs: readonly OutputDescriptor[] | undefined,
	model: ModelIR,
	schemaName: string | undefined,
):
	| readonly (OutputDescriptor & { readonly producerColumn?: ColumnIR })[]
	| undefined {
	if (binding.columnTypes === undefined) return declaredOutputs;
	return binding.columns.map(
		(column): OutputDescriptor & { readonly producerColumn?: ColumnIR } => {
			const info = binding.columnTypes?.[column];
			if (info === undefined)
				throw new Error(
					`NQL runtime binding '${name}' is missing type info for projected column '${column}'.`,
				);
			const castType = resolvePgTypeForColumnTypeInfo(
				name,
				column,
				info,
				schemaName,
			);
			const matches =
				declaredOutputs?.filter((entry) => entry.outputKey === column) ?? [];
			const declared = matches.length === 1 ? matches[0] : undefined;
			if (
				info.kind === 'column' &&
				declared?.source.kind === 'modelColumn' &&
				declared.shape.kind === 'scalar'
			) {
				const source = declared.source;
				const sourceColumn = model
					.getTable(source.table)
					?.columns.find((candidate) => candidate.name === source.column);
				const defaultType = mapRuntimeBindingColumnType(info.type);
				const actualOriginal = info.originalDbType ?? defaultType;
				const declaredOriginal = sourceColumn?.originalDbType ?? defaultType;
				if (
					(splitQualifiedIdentifier(castType) !== null ||
						isBuiltinInt8Spelling(castType) ||
						/^(?:pg_catalog\s*\.\s*)?(?:numeric|decimal)(?:\s*\(\s*\d+\s*(?:,\s*-?\d+\s*)?\))?$/i.test(
							castType,
						)) &&
					sourceColumn?.type === info.type &&
					(actualOriginal === declaredOriginal ||
						(actualOriginal !== undefined &&
							declaredOriginal !== undefined &&
							isBuiltinInt8Spelling(actualOriginal) &&
							isBuiltinInt8Spelling(declaredOriginal)))
				)
					return {
						...declared,
						source: modelColumnReadSource(source.table, sourceColumn),
						producerColumn: sourceColumn,
					};
			}
			return {
				outputKey: column,
				source: {
					kind: 'expression',
					reason: 'runtime binding materialization cast',
					declaredType: castType,
				},
				shape: { kind: 'scalar', cardinality: 'one' },
			};
		},
	);
}

type RuntimeBindingCte = {
	cte: Node;
	parameters: readonly unknown[];
	materializedUuidOutputs?: ReadonlySet<string>;
};

/** A cast to a validated PostgreSQL type text, emitted verbatim. */
function runtimeBindingCast(arg: Node, pgType: string): Node {
	return {
		TypeCast: { arg, typeName: { names: [stringNode(pgType)], typemod: -1 } },
	};
}

function refuseNqlArrayCapture(
	producer: string,
	key: string,
	reason = 'cannot read PostgreSQL array text from the producer projection',
): never {
	throw new InvalidOperationError(`NQL binding ${producer}.${key}`, reason);
}

function nqlArrayEvidenceTarget(values: readonly Node[]): Node {
	return sqlResTarget(
		typeCast(
			funcCall(
				['pg_catalog', 'array_to_json'],
				[{ A_ArrayExpr: { elements: [...values] } }],
			),
			'pg_catalog.text',
		),
		queryLocal(NQL_ARRAY_CAPTURE_OUTPUT),
	);
}

function nqlArraySnapshotOrder(
	statement: SelectStmt,
	fields: readonly { readonly name: string }[],
	row: SqlIdentifier,
	producer: string,
	key: string,
): {
	readonly statement: SelectStmt;
	readonly orderBy: Node[];
	readonly hideSortTargets: boolean;
} {
	const order = statement.sortClause ?? [];
	if (order.length === 0)
		return { statement, orderBy: [], hideSortTargets: false };
	if ((statement.lockingClause?.length ?? 0) > 0) {
		throw new InvalidOperationError(
			`NQL binding ${producer}.${key}`,
			'cannot preserve the result order of a row-locking producer',
		);
	}

	const targetList = [...(statement.targetList ?? [])];
	const publicPositions = uniqueNqlFieldPositions(
		fields,
		(field) => field.name,
	);
	const projectedColumns = new Map<string, { index: number; name: string }>();
	const wildcards = new Map<string, number>();
	const singleRange =
		statement.fromClause?.length === 1 ? statement.fromClause[0] : undefined;
	const rangeName =
		singleRange && 'RangeVar' in singleRange
			? (singleRange.RangeVar.alias?.aliasname ?? singleRange.RangeVar.relname)
			: undefined;
	const indexWildcard = (qualifier: readonly Node[], index: number) => {
		const key = JSON.stringify(qualifier);
		if (!wildcards.has(key)) wildcards.set(key, index);
	};
	for (const [index, target] of targetList.entries()) {
		if (!('ResTarget' in target) || target.ResTarget.val === undefined)
			continue;
		const value = target.ResTarget.val;
		if (!('ColumnRef' in value)) continue;
		const parts = value.ColumnRef.fields ?? [];
		const last = parts.at(-1);
		if (last === undefined) continue;
		if ('A_Star' in last) {
			indexWildcard(parts.slice(0, -1), index);
			if (parts.length === 1 && rangeName !== undefined)
				indexWildcard([{ String: { sval: rangeName } }], index);
			continue;
		}
		const name =
			target.ResTarget.name ??
			('String' in last ? last.String.sval : undefined);
		if (name === undefined || publicPositions.get(name) === undefined) continue;
		const key = JSON.stringify(parts);
		if (!projectedColumns.has(key)) projectedColumns.set(key, { name, index });
	}
	const privateLabels = new Set(publicPositions.keys());
	const hiddenTargets = new Map<string, SqlIdentifier>();
	const orderBy = order.map((item) => {
		if (!('SortBy' in item) || item.SortBy.node === undefined)
			return refuseNqlArrayCapture(producer, key);
		const reference = item.SortBy.node;
		if (!('ColumnRef' in reference))
			return refuseNqlArrayCapture(producer, key);
		const names = reference.ColumnRef.fields ?? [];
		const first = names[0];
		if (
			names.length === 1 &&
			first &&
			'String' in first &&
			first.String.sval !== undefined
		) {
			const name = first.String.sval;
			if (publicPositions.get(name) !== undefined)
				return {
					SortBy: { ...item.SortBy, node: sqlColumnRef(queryLocal(name), row) },
				};
		}
		const referenceKey = JSON.stringify(names);
		const projected = projectedColumns.get(referenceKey);
		const finalPart = names.at(-1);
		const wildcardName =
			finalPart && 'String' in finalPart ? finalPart.String.sval : undefined;
		const wildcardIndex =
			wildcardName !== undefined &&
			publicPositions.get(wildcardName) !== undefined
				? wildcards.get(JSON.stringify(names.slice(0, -1)))
				: undefined;
		const projectedName =
			wildcardIndex !== undefined &&
			(projected === undefined || wildcardIndex < projected.index)
				? wildcardName
				: projected?.name;
		if (projectedName !== undefined)
			return {
				SortBy: {
					...item.SortBy,
					node: sqlColumnRef(queryLocal(projectedName), row),
				},
			};
		const hidden = hiddenTargets.get(referenceKey);
		if (hidden !== undefined)
			return {
				SortBy: { ...item.SortBy, node: sqlColumnRef(hidden, row) },
			};
		if (
			fields.length !== statement.targetList?.length ||
			publicPositions.size !== fields.length ||
			statement.distinctClause !== undefined ||
			statement.op !== undefined ||
			wildcards.size > 0 ||
			// The outer SELECT needs the proof and a target for this hidden sort key.
			targetList.length + 1 >= MAX_POSTGRESQL_RESULT_COLUMNS
		)
			return refuseNqlArrayCapture(producer, key);
		let index = targetList.length;
		while (privateLabels.has(`nql_binding_order_${index}`)) index++;
		const alias = `nql_binding_order_${index}`;
		const aliasIdentifier = queryLocal(alias);
		privateLabels.add(alias);
		hiddenTargets.set(referenceKey, aliasIdentifier);
		targetList.push(sqlResTarget(reference, aliasIdentifier));
		return {
			SortBy: { ...item.SortBy, node: sqlColumnRef(aliasIdentifier, row) },
		};
	});
	const hideSortTargets = targetList.length !== statement.targetList?.length;
	return {
		statement: hideSortTargets ? { ...statement, targetList } : statement,
		orderBy,
		hideSortTargets,
	};
}

function nqlArrayCaptureQuery(
	query: CompiledQuery,
	projection: ResultProjection | undefined,
	producer: NqlBindingProducer,
	model: ModelIR | undefined,
	schemaName: string | undefined,
): NqlArrayCapture | undefined {
	const { columns, columnTypes, declaredOutputs } = producer.schema;
	const arrays = new Map<
		string,
		{ declared: string; replay: string } | undefined
	>();
	const recordArray = (column: string, declared: string) => {
		const replay = fixedWidthArrayCastTarget(declared);
		arrays.set(column, replay === undefined ? undefined : { declared, replay });
	};
	for (const column of columns) {
		const typed = columnTypes?.[column];
		if (typed !== undefined) {
			if (typed.kind === 'column' && declaredNativeArray(typed)) {
				recordArray(
					column,
					renderColumnDbType(
						{ ...typed, name: column, nullable: true },
						runtimeCastTargetSchema(schemaName),
					),
				);
			}
			continue;
		}
		const output = declaredOutputs?.find(
			(candidate) => candidate.outputKey === column,
		);
		if (output?.source.kind !== 'modelColumn' || output.shape.kind !== 'scalar')
			continue;
		const source = output.source;
		const sourceTable =
			model === undefined
				? undefined
				: findRuntimeBindingSourceTable(model, source.table);
		const declared = sourceTable?.columns.find(
			({ name }) => name === source.column,
		);
		if (
			sourceTable !== undefined &&
			declared !== undefined &&
			declaredNativeArray(declared)
		) {
			recordArray(
				column,
				renderColumnDbType(declared, runtimeCastTargetSchema(schemaName)),
			);
		}
	}
	const arrayKeys = [...arrays.keys()];
	if (arrayKeys.length === 0) return undefined;

	const firstKey = arrayKeys[0]!;
	const ast = compiledStatementAst(query);
	if (ast === undefined) return refuseNqlArrayCapture(producer.name, firstKey);
	const targets =
		projection !== undefined && 'targets' in projection
			? projection.targets.flatMap<ResultSlot>((target) =>
					'range' in target ? target.range : [target],
				)
			: projection === undefined
				? []
				: (fixedResultSlots(projection) ?? []);
	const outputs = outputKeyMapFor(query);
	const fields =
		targets.length > 0
			? targets.flatMap(({ key, name }) =>
					name === undefined
						? []
						: [{ name, key: key ?? outputs?.get(name) ?? name }],
				)
			: Array.from(outputs ?? [], ([name, key]) => ({ name, key }));
	if (fields.length >= MAX_POSTGRESQL_RESULT_COLUMNS)
		return refuseNqlArrayCapture(producer.name, firstKey);
	const fieldsByKey = uniqueNqlFieldPositions(fields, (field) => field.key);
	const fieldsByName = uniqueNqlFieldPositions(fields, (field) => field.name);
	const arrayFields = arrayKeys.map((key) => {
		const position = fieldsByKey.get(key);
		const match = position === undefined ? undefined : fields[position];
		if (match === undefined || fieldsByName.get(match.name) !== position)
			return refuseNqlArrayCapture(producer.name, key);
		return match;
	});
	const slots = arrayFields.map(({ key, name }) => ({
		key,
		column: name,
	}));
	let statement: Node;
	let mutationCommand: NqlArrayCapture['mutationCommand'];
	if ('SelectStmt' in ast) {
		const source = queryLocal('nql_binding_source');
		const row = queryLocal('nql_binding_row');
		const ordered = nqlArraySnapshotOrder(
			ast.SelectStmt,
			fields,
			row,
			producer.name,
			firstKey,
		);
		// Keep DISTINCT, ordering, and expression evaluation inside the original read.
		const projected = selectStmt({
			targetList: [sqlResTarget(sqlColumnRefStar(source))],
			from: [
				{
					RangeSubselect: {
						subquery: { SelectStmt: ordered.statement },
						alias: { aliasname: identifierText(source) },
					},
				},
			],
			offset: integerNode(0),
		});
		statement = selectStmt({
			targetList: [
				...(ordered.hideSortTargets
					? fields.map(({ name }) =>
							sqlResTarget(sqlColumnRef(queryLocal(name), row)),
						)
					: [sqlResTarget(sqlColumnRefStar(row))]),
				nqlArrayEvidenceTarget(
					arrayFields.map(({ name, key }) =>
						encodeReturnedArrayEvidence(
							sqlColumnRef(queryLocal(name), row),
							arrays.get(key),
						),
					),
				),
			],
			from: [
				{
					RangeSubselect: {
						subquery: projected,
						alias: { aliasname: identifierText(row) },
					},
				},
				nqlArrayTypeCatalog(),
			],
			orderBy: ordered.orderBy,
		});
	} else {
		const mutation =
			'InsertStmt' in ast
				? ast.InsertStmt
				: 'UpdateStmt' in ast
					? ast.UpdateStmt
					: 'DeleteStmt' in ast
						? ast.DeleteStmt
						: undefined;
		if (mutation?.returningClause?.exprs === undefined)
			return refuseNqlArrayCapture(producer.name, firstKey);
		const returned = queryLocal('nql_binding_returned');
		mutationCommand =
			'InsertStmt' in ast
				? 'INSERT'
				: 'UpdateStmt' in ast
					? 'UPDATE'
					: 'DELETE';
		statement = selectStmt({
			withClause: {
				ctes: [commonTableExpression(identifierText(returned), ast)],
			},
			targetList: [
				sqlResTarget(sqlColumnRefStar(returned)),
				nqlArrayEvidenceTarget(
					arrayFields.map(({ name, key }) =>
						encodeReturnedArrayEvidence(
							sqlColumnRef(queryLocal(name), returned),
							arrays.get(key),
						),
					),
				),
			],
			from: [sqlRangeVar(returned), nqlArrayTypeCatalog()],
		});
	}
	const sql = deparseQuoted(statement);
	let arrayInput: readonly ArrayInputSite[] | undefined;
	if (mutationCommand === undefined) {
		arrayInput = arrayInputSites(statement, sql);
	} else {
		// The mutation is unchanged inside its CTE. A new SELECT ancestor must
		// not turn function arguments in that mutation into read guard sites.
		const mutationSql = deparseQuoted(ast);
		const offset = sql.indexOf(mutationSql);
		if (offset < 0) return refuseNqlArrayCapture(producer.name, firstKey);
		arrayInput = arrayInputSites(ast, mutationSql)?.map((site) => ({
			...site,
			offset: site.offset + offset,
		}));
	}
	return {
		producer: producer.name,
		slots,
		sql: annotateArrayInputSql(sql, arrayInput),
		arrayInput,
		...(mutationCommand !== undefined && { mutationCommand }),
		recordSql(sql) {
			issueValue(query, NQL_BINDING_SUBMITTED_SQL, sql);
		},
	};
}

function declaredNativeArray(column: {
	readonly originalDbType?: string;
	readonly originalDbTypeSchema?: string;
	readonly originalDbTypeSchemaScope?: 'target' | 'absolute';
}): boolean {
	const type = column.originalDbType?.trim();
	if (type === undefined || isDeclaredEnumType(column)) return false;
	return (
		isKnownNativeArrayType(type) ||
		(column.originalDbTypeSchema === 'pg_catalog' &&
			isKnownNativeArrayType(`pg_catalog.${type}`))
	);
}

function replayNativeArray(encoded: Node, type: string): Node {
	const replay = queryLocal('typed_array');
	const cell = queryLocal('cell');
	const bytes = funcCall(
		['pg_catalog', 'decode'],
		[
			funcCall(
				['pg_catalog', 'jsonb_extract_path_text'],
				[typeCast(encoded, 'pg_catalog.jsonb'), stringConstNode('0')],
			),
			stringConstNode('base64'),
		],
	);
	const text = funcCall(
		['pg_catalog', 'convert_from'],
		[bytes, stringConstNode('UTF8')],
	);
	// A JSON string in a typed record goes through the type's input function.
	const record = funcCall(
		['pg_catalog', 'jsonb_to_record'],
		[
			funcCall(
				['pg_catalog', 'jsonb_build_object'],
				[stringConstNode('cell'), text],
			),
		],
	);
	return {
		SubLink: {
			subLinkType: 'EXPR_SUBLINK',
			subselect: selectStmt({
				targetList: [sqlResTarget(sqlColumnRef(cell, replay))],
				from: [
					{
						RangeFunction: {
							functions: [{ List: { items: [record] } }],
							alias: { aliasname: identifierText(replay) },
							coldeflist: [
								{
									ColumnDef: {
										colname: identifierText(cell),
										typeName: { names: [stringNode(type)], typemod: -1 },
									},
								},
							],
						},
					},
				],
			}),
		},
	};
}

/** The rows of a bind, and the parameters that they bring. */
type BindingRows = {
	readonly relation: Node;
	readonly parameters: readonly unknown[];
};

/** How the statement that reads a bind reads one column of its rows. */
type ReturnedColumn = {
	/** The type the relation gives the column, when dbsp knows it. */
	readonly type: string | undefined;
	/** The type the parameter gives the cell, before the relation casts it. */
	readonly cellType: string;
	/** What PostgreSQL proved of a returned array, checked when it is read. */
	readonly array?: ReturnedArrayCell;
};

const MISSING_ROW_TEXT = 'the text that PostgreSQL returned is missing';

/** The text of every row of a bind, or nothing when no row carries any. */
function returnedRowTexts(
	name: string,
	binding: NqlRuntimeBinding,
): readonly ReturnedRowText[] | undefined {
	const texts = binding.rows.flatMap(
		(row) =>
			(issuedValueMark(row, NQL_BINDING_ROW_TEXT) as
				| ReturnedRowText
				| undefined) ?? [],
	);
	if (texts.length === 0) return undefined;
	if (texts.length < binding.rows.length)
		throw new InvalidOperationError(`NQL binding ${name}`, MISSING_ROW_TEXT);
	return texts;
}

/** PostgreSQL's date, timestamp and timestamptz. A domain reports its base. */
const DATE_TYPE_OIDS = new Set([1082, 1114, 1184]);
const ISO_DATE = /^(?:\d{4,}-\d\d-\d\d|-?infinity$)/;

/** One cell as JSON: PostgreSQL's text, or null for an SQL NULL. */
function returnedCell(
	label: string,
	column: string,
	{ columns, cells }: ReturnedRowText,
): string | null {
	const position = columns.get(column);
	const text = position === undefined ? undefined : cells[position.index];
	if (position === undefined || (text !== null && typeof text !== 'string'))
		throw new InvalidOperationError(label, MISSING_ROW_TEXT);
	if (
		text !== null &&
		DATE_TYPE_OIDS.has(position.typeOid) &&
		!ISO_DATE.test(text)
	)
		throw new InvalidOperationError(
			label,
			"the DateStyle of the session is not ISO, so a later statement can read another date. Run SET datestyle = 'ISO', or leave this column out of the bind",
		);
	return text;
}

/**
 * The rows of a bind as one parameter: a JSON array with one object for each
 * row, and in it the text that PostgreSQL returned for each cell. The function
 * that reads it gives each text to the input function of the column's type.
 */
function returnedRowsRelation(
	name: string,
	binding: NqlRuntimeBinding,
	parameterOffset: number,
	rowTypes: readonly (string | undefined)[],
	texts: readonly ReturnedRowText[],
): BindingRows {
	const arrays = new Map<number, ReturnedArrayCell>();
	const isArray = rowTypes.map(
		(type) => type !== undefined && isKnownNativeArrayType(type),
	);
	const labels = binding.columns.map(
		(column) => `NQL binding ${name}.${column}`,
	);
	const rows = texts.map((text, rowIndex) =>
		Object.fromEntries(
			binding.columns.map((column, index) => {
				const key = `c${index}`;
				if (!isArray[index])
					return [key, returnedCell(labels[index]!, column, text)];
				const cell = returnedArrayCell(
					labels[index]!,
					binding.rows[rowIndex]!,
					column,
					arrays.get(index),
				);
				arrays.set(index, cell);
				return [key, [cell.textBase64, cell.binaryBase64, cell.encoding]];
			}),
		),
	);
	const columns = binding.columns.map((column, index): ReturnedColumn => {
		const type = rowTypes[index];
		const array = arrays.get(index);
		if (array !== undefined)
			return { type, cellType: 'pg_catalog.text', array };
		const typeOid = texts[0]!.columns.get(column)!.typeOid;
		// A JSON column would read the text of a document as a JSON string.
		const isJson =
			decodedJsonKind(typeOid) === 'json' ||
			(type !== undefined && isCatalogJsonTypeName(type));
		return {
			type,
			cellType: type === undefined || isJson ? 'pg_catalog.text' : type,
		};
	});
	const input = queryLocal('nql_binding_input');
	const source: Node = {
		RangeFunction: {
			functions: [
				{
					List: {
						items: [
							funcCall(
								['pg_catalog', 'json_to_recordset'],
								[
									typeCast(
										createParamRef(parameterOffset + 1),
										'pg_catalog.json',
									),
								],
							),
						],
					},
				},
			],
			alias: { aliasname: identifierText(input) },
			coldeflist: columns.map(({ cellType }, index) => ({
				ColumnDef: {
					colname: `c${index}`,
					typeName: { names: [stringNode(cellType)], typemod: -1 },
				},
			})),
		},
	};
	const cells = columns.map((column, index) => {
		const position = queryLocal(`c${index}`);
		const value = sqlColumnRef(position, input);
		return {
			column,
			position,
			value,
			target: sqlResTarget(
				column.array !== undefined
					? replayNativeArray(value, column.type!)
					: column.type === undefined || column.type === column.cellType
						? value
						: runtimeBindingCast(value, column.type),
				position,
			),
		};
	});
	return {
		relation:
			arrays.size === 0
				? selectStmt({
						targetList: cells.map(({ target }) => target),
						from: [source],
					})
				: verifiedArrayRows(source, cells, labels),
		parameters: [boundRowsText(name, rows)],
	};
}

function boundRowsText(name: string, rows: readonly object[]): string {
	try {
		return JSON.stringify(rows);
	} catch (error) {
		// The only failure on plain texts: the longest string of the engine.
		if (!(error instanceof RangeError)) throw error;
		throw new InvalidOperationError(
			`NQL binding ${name}`,
			'its rows are longer than one JavaScript string, about 536 million UTF-16 code units. Bind fewer columns or rows, or copy rows with one insert ... from statement',
		);
	}
}

function returnedArrayCell(
	label: string,
	row: object,
	column: string,
	prior: ReturnedArrayCell | undefined,
): ReturnedArrayCell {
	const cells = issuedValueMark(row, NQL_BINDING_ARRAY_CELLS) as
		| ReadonlyMap<string, ReturnedArrayCell>
		| undefined;
	const cell = cells?.get(column);
	if (
		cell === undefined ||
		(prior !== undefined &&
			(prior.typeOid !== cell.typeOid ||
				prior.widening?.replayOid !== cell.widening?.replayOid ||
				prior.widening?.sourceSchema !== cell.widening?.sourceSchema ||
				prior.widening?.sourceType !== cell.widening?.sourceType))
	)
		return refuseMissingArrayText(label);
	return cell;
}

function refuseMissingArrayText(label: string): never {
	throw new InvalidOperationError(
		label,
		'PostgreSQL array text evidence is missing or inconsistent',
	);
}

/** Read the arrays of a bind back, and compare each with PostgreSQL's proof. */
function verifiedArrayRows(
	source: Node,
	cells: readonly {
		readonly column: ReturnedColumn;
		readonly position: SqlIdentifier;
		readonly value: Node;
		readonly target: Node;
	}[],
	labels: readonly string[],
): Node {
	const replayed = queryLocal('nql_binding_replayed');
	const proofs = queryLocal('cell_proofs');
	const arrays = cells.filter(({ column }) => column.array !== undefined);
	const castRows = selectStmt({
		targetList: [
			...cells.map(({ target }) => target),
			sqlResTarget(
				funcCall(
					['pg_catalog', 'jsonb_object'],
					[
						{
							A_ArrayExpr: {
								elements: arrays.map(({ position }) =>
									stringConstNode(identifierText(position)),
								),
							},
						},
						{ A_ArrayExpr: { elements: arrays.map(({ value }) => value) } },
					],
				),
				proofs,
			),
		],
		from: [source],
		// Keep the cast once per cell, even when both the proof and result use it.
		offset: integerNode(0),
	});
	return selectStmt({
		targetList: cells.map(({ column, position }, index) => {
			const value = sqlColumnRef(position, replayed);
			return sqlResTarget(
				column.array === undefined
					? value
					: verifyReturnedArray(
							value,
							typeCast(
								funcCall(
									['pg_catalog', 'jsonb_extract_path_text'],
									[
										sqlColumnRef(proofs, replayed),
										stringConstNode(identifierText(position)),
									],
								),
								'pg_catalog.jsonb',
							),
							column.array,
							labels[index]!,
						),
			);
		}),
		from: [
			{
				RangeSubselect: {
					subquery: castRows,
					alias: { aliasname: identifierText(replayed) },
				},
			},
		],
	});
}

/**
 * The runtime binding's CTE: `name (columns) AS (anchor [UNION ALL rows])`.
 * The rows that PostgreSQL returned travel as their text, in one parameter.
 * Rows without that text (a caller's own, or those of an adapter that does not
 * report it) are a VALUES list with a parameter for each cell. The parameters
 * are numbered after `parameterOffset`, those of the CTEs before it.
 */
function runtimeBindingCteNode(
	name: string,
	binding: NqlRuntimeBinding,
	parameterOffset: number,
	cteName: string,
	cteColumns: readonly string[],
	anchor: SelectStmt,
	rowTypes: readonly (string | undefined)[],
): RuntimeBindingCte {
	const header = { columns: cteColumns };
	if (binding.rows.length === 0) {
		return {
			cte: commonTableExpression(cteName, { SelectStmt: anchor }, header),
			parameters: [],
		};
	}
	const hasProducer =
		issuedValueMark(binding, NQL_BINDING_PRODUCER) !== undefined;
	const texts = hasProducer ? returnedRowTexts(name, binding) : undefined;
	const { relation, parameters } =
		texts === undefined
			? callerRowsRelation(
					name,
					binding,
					parameterOffset,
					rowTypes,
					hasProducer,
				)
			: returnedRowsRelation(name, binding, parameterOffset, rowTypes, texts);
	return {
		cte: commonTableExpression(
			cteName,
			setOperationStatement('union', true, { SelectStmt: anchor }, relation),
			header,
		),
		parameters,
	};
}

/** A VALUES list with one parameter for each JavaScript value. */
function callerRowsRelation(
	name: string,
	binding: NqlRuntimeBinding,
	parameterOffset: number,
	rowTypes: readonly (string | undefined)[],
	hasProducer: boolean,
): BindingRows {
	assertRuntimeBindingValuesParameterCount(name, binding, parameterOffset);
	const parameters: unknown[] = [];
	let nextParam = parameterOffset + 1;
	const valuesLists: Node[] = binding.rows.map((row) => ({
		List: {
			items: binding.columns.map((column, columnIndex) => {
				const pgType = rowTypes[columnIndex];
				const label = `NQL binding ${name}.${column}`;
				const isArray = pgType !== undefined && isKnownNativeArrayType(pgType);
				if (hasProducer && isArray) return refuseMissingArrayText(label);
				// The driver decoded a returned JSON cell into its JSON value; it
				// goes back as JSON text, or the driver would send an array as a
				// PostgreSQL array (#1171, #1181). This reads the values pg's default
				// json/jsonb parsers return.
				const rebound = rebindReturnedCell(
					binding.decodedJsonColumns === undefined
						? 'unreported'
						: Object.hasOwn(binding.decodedJsonColumns, column)
							? binding.decodedJsonColumns[column]
							: undefined,
					pgType,
					row[column],
				);
				parameters.push(rebound);
				const paramRef = createParamRef(nextParam++);
				if (pgType === undefined) return paramRef;
				const cast = runtimeBindingCast(paramRef, pgType);
				return isArray ? guardTypedArrayValue(rebound, cast, label) : cast;
			}),
		},
	}));
	return { relation: { SelectStmt: { valuesLists } }, parameters };
}

const falseConstant: Node = { A_Const: { boolval: { boolval: false } } };

/**
 * Compile a runtime-binding CTE anchored on a SYNTHETIC typed NULL row
 * (`SELECT NULL::<t> AS "<col>", ... WHERE false`) rather than the
 * source table. Used when the binding carries per-column type info
 * (#213) — the source-table anchor cannot be reused because aliased/typed
 * output column names may not exist as physical columns on any one table.
 */
function compileTypedNqlRuntimeBindingCte(
	name: string,
	binding: NqlRuntimeBinding,
	parameterOffset: number,
	cteName: string,
	cteColumns: readonly string[],
	targetSchema: string | undefined,
): RuntimeBindingCte {
	const pgTypes = resolveRuntimeBindingCteColumnTypes(
		name,
		binding,
		targetSchema,
	);
	return compileNqlRuntimeBindingCteWithPgTypes(
		name,
		binding,
		parameterOffset,
		cteName,
		cteColumns,
		pgTypes,
	);
}

function compileNqlRuntimeBindingCteWithPgTypes(
	name: string,
	binding: NqlRuntimeBinding,
	parameterOffset: number,
	cteName: string,
	cteColumns: readonly string[],
	pgTypes: readonly (string | undefined)[],
): RuntimeBindingCte {
	const nullConstant: Node = { A_Const: { isnull: true } };
	const anchor: SelectStmt = {
		targetList: binding.columns.map((column, columnIndex) => {
			validateIdentifier(column, 'column');
			const pgType = pgTypes[columnIndex];
			return {
				ResTarget: {
					name: column,
					val:
						pgType === undefined
							? nullConstant
							: runtimeBindingCast(nullConstant, pgType),
				},
			};
		}),
		whereClause: falseConstant,
	};
	return {
		...runtimeBindingCteNode(
			name,
			binding,
			parameterOffset,
			cteName,
			cteColumns,
			anchor,
			pgTypes,
		),
		materializedUuidOutputs: new Set(
			cteColumns.filter((_, index) => isCatalogUuidDeclaration(pgTypes[index])),
		),
	};
}

function compileNqlRuntimeBindingCte(
	name: string,
	binding: NqlRuntimeBinding,
	deps: AdapterCompilerDeps,
	parameterOffset: number,
	sourceTable: string | undefined,
	schemaName: string | undefined,
	model: ModelIR | undefined,
	returningItems?: readonly MutationReturningItem[],
): RuntimeBindingCte {
	const sourceBinding =
		sourceTable === undefined
			? undefined
			: sourceBindingFor(deps.scope, queryLocal(sourceTable));
	// #217: an aliased mutation RETURNING projects OUTPUT names that are not
	// physical columns of the source table. The CTE header (columnSql) names
	// the outputs positionally, so the source-table anchor and the type walk
	// both resolve through the SOURCE column of each output instead.
	if (returningItems !== undefined) {
		if (
			returningItems.length !== binding.columns.length ||
			returningItems.some((item, i) => item.output !== binding.columns[i])
		) {
			throw new Error(
				`NQL runtime binding '${name}' has returningItems desynced from its projected columns.`,
			);
		}
	}
	const sourceColumnFor = (output: string): string =>
		returningItems?.find((item) => item.output === output)?.source ?? output;
	const localSourceOutputFor = (output: string): string | undefined => {
		if (sourceBinding === undefined) return undefined;
		const source = sourceColumnFor(output);
		const descriptor =
			sourceBinding.outputs?.get(queryLocal(source)) ??
			sourceBinding.outputsByLogicalKey?.get(source);
		return descriptor === undefined
			? source
			: identifierText(descriptor.outputKey);
	};
	const sourcePhysicalColumnFor = (output: string): string =>
		localSourceOutputFor(output) ??
		(sourceTable !== undefined
			? identifierText(
					declaredColumn(
						requireDeclaredNames(deps),
						sourceTable,
						sourceColumnFor(output),
					),
				)
			: sourceColumnFor(output));
	if (binding.columns.length === 0) {
		throw new Error(
			`NQL runtime binding '${name}' cannot be materialized without projected columns.`,
		);
	}
	const cteName = emittedBindName(queryLocal(name));
	validateIdentifier(cteName, 'alias');
	// A binding CTE's header is its query-local output schema, not a projection
	// of the source table. Keep aliases and aggregate labels verbatim even when
	// their source happens to be a declared model column.
	const emittedColumnNames = binding.columns.map(pgReturnedIdentifier);
	if (new Set(emittedColumnNames).size !== emittedColumnNames.length) {
		throw new Error(
			`NQL runtime binding '${name}' emits duplicate column names after PostgreSQL returned-label truncation.`,
		);
	}
	for (const column of emittedColumnNames) validateIdentifier(column, 'column');

	// #213: a binding carrying per-column type info (currently: snapshotted
	// read-bindings) anchors on a synthetic typed NULL row instead of the
	// source table, because aliased output names may not exist as physical
	// columns on it. Mutation bindings (no columnTypes in B1) keep the
	// existing model-walk + FROM-source anchor below, byte-for-byte.
	if (binding.columnTypes !== undefined) {
		return compileTypedNqlRuntimeBindingCte(
			name,
			binding,
			parameterOffset,
			cteName,
			emittedColumnNames,
			schemaName,
		);
	}
	const declaredOutputPgTypes = resolveRuntimeBindingDeclaredOutputColumnTypes(
		name,
		binding,
		model,
		schemaName,
	);
	if (declaredOutputPgTypes !== undefined) {
		return compileNqlRuntimeBindingCteWithPgTypes(
			name,
			binding,
			parameterOffset,
			cteName,
			emittedColumnNames,
			declaredOutputPgTypes,
		);
	}

	if (sourceTable === undefined) {
		throw new Error(
			`NQL runtime binding '${name}' cannot materialize a typed relation because its source table is unavailable.`,
		);
	}
	if (sourceBinding === undefined && schemaName) {
		validateIdentifier(schemaName, 'schema');
	}
	const anchorTable =
		sourceBinding === undefined
			? identifierText(declaredTable(requireDeclaredNames(deps), sourceTable))
			: sourceTable;
	validateIdentifier(anchorTable, 'table');
	const anchor: SelectStmt = {
		targetList: binding.columns.map((column) => {
			const sourceColumn = sourcePhysicalColumnFor(column);
			validateIdentifier(sourceColumn, 'column');
			return {
				ResTarget: {
					val: { ColumnRef: { fields: [stringNode(sourceColumn)] } },
				},
			};
		}),
		fromClause: [
			{
				RangeVar: {
					...(sourceBinding === undefined &&
						schemaName && { schemaname: schemaName }),
					relname: anchorTable,
					inh: true,
					relpersistence: 'p',
				},
			},
		],
		whereClause: falseConstant,
	};
	const columnTypes =
		binding.rows.length === 0
			? []
			: resolveRuntimeBindingColumnTypes(
					name,
					{ ...binding, columns: binding.columns.map(sourceColumnFor) },
					model,
					sourceTable,
					schemaName,
				);
	const physicalAnchor =
		sourceBinding === undefined && schemaName !== undefined
			? model?.getTable(sourceTable)
			: undefined;
	return {
		...runtimeBindingCteNode(
			name,
			binding,
			parameterOffset,
			cteName,
			emittedColumnNames,
			anchor,
			columnTypes,
		),
		...(physicalAnchor && {
			materializedUuidOutputs: new Set(
				emittedColumnNames.filter(
					(_, index) =>
						isCatalogUuidColumn(
							physicalAnchor.columns.find(
								({ name }) => name === sourceColumnFor(binding.columns[index]!),
							),
						) &&
						(binding.rows.length === 0 ||
							isCatalogUuidDeclaration(columnTypes[index])),
				),
			),
		}),
	};
}

type NqlBindingProjectionRegistry = ReadonlyMap<string, ProjectionEnvelope>;

const COMPILE_MODEL_REQUIRED =
	'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.';

// ============================================================================
// Options
// ============================================================================

/**
 * Options for PgAdapter.
 */
export interface PgPreparedStatementsOptions {
	/** Maximum distinct compiled statements admitted per executor (default: 500). */
	readonly maxStatements?: number;
}

export interface PgAdapterOptions {
	/** Schema name for multi-tenant queries */
	readonly schemaName?: string;
	/**
	 * DB column casing convention (intuitive semantics).
	 * - `'snake_case'`: DB columns are snake_case → transform to camelCase for JS
	 * - `'camelCase'`: DB columns are camelCase → no transformation
	 * - `'preserve'`: No transformation
	 */
	readonly dbCasing?: DbCasing;
	/**
	 * Model used by compilation when the compile options carry none. Compiling
	 * without either is refused.
	 */
	readonly model?: ModelIR;
	/** Optional logger for debug/error messages */
	readonly logger?: AdapterLogger;
	/** Default primary key column name for convention fallbacks (default: 'id') */
	readonly defaultPkColumnName?: string;
	/** Convention for deriving FK column names: (tableName, pkName) => fkColumnName */
	readonly deriveFkColumnName?: FkColumnDerivation;
	/**
	 * Opt in to node-postgres named prepared statements for compiled queries with
	 * parameters. `true` uses the default statement cap; an object overrides it.
	 */
	readonly preparedStatements?: boolean | PgPreparedStatementsOptions;
}

interface PgsqlPoolAdapterOptionsBase extends PgAdapterOptions {
	readonly borrowedClient?: false;
}

export type PgPoolAdapterOptions =
	| (PgsqlPoolAdapterOptionsBase & {
			readonly replayInvalidatedPlans?: false | undefined;
	  })
	| (Omit<PgsqlPoolAdapterOptionsBase, 'preparedStatements'> & {
			readonly preparedStatements: true | PgPreparedStatementsOptions;
			/**
			 * Enable one unnamed replay after `0A000`/`RevalidateCachedQuery` only when
			 * you assert that your statements do not invoke functions performing
			 * effectful work before nested prepared-statement operations. This requires
			 * `preparedStatements: true` (or a prepared-statements options object).
			 *
			 * Replay snapshots JSON-like values (finite numbers, strings, booleans,
			 * `null`, arrays, plain or null-prototype objects) and clean `Date`/`Buffer`
			 * instances. It excludes non-finite numbers, `undefined`, `bigint`, functions,
			 * proxies, cycles, sparse arrays, accessors, symbol-valued
			 * parameters, symbol keys on plain objects, exotic prototypes, custom built-ins,
			 * and values with their own node-postgres
			 * `toPostgres` behavior.
			 * Serialization-irrelevant symbol metadata on arrays and Buffers is ignored.
			 * The detached snapshot covers later mutations to the supplied value graph,
			 * not built-in prototypes, timezone state, or node-postgres serialization
			 * configuration; a process-global `toPostgres` or `toJSON` installed while
			 * the call is in flight is outside the guarantee. Each capture or replay copy
			 * is independently limited to 64 Ki visited values, 16 MiB of UTF-8 strings,
			 * and 16 MiB of Buffer data. An ineligible or over-budget value still receives
			 * the initial named submission, but disables transparent replay.
			 * These budgets bound copied nodes and payload bytes; enumerating a plain
			 * object's existing property table is proportional to the caller's own object.
			 *
			 * Replay needs the adapter-owned serialized physical client available from a
			 * pool; it is therefore not supported by borrowed or compile-only adapters.
			 */
			readonly replayInvalidatedPlans: true;
	  });

export interface PgBorrowedClientAdapterOptions extends PgAdapterOptions {
	/** Replay is only available to a pool-owned pinned scope. */
	readonly replayInvalidatedPlans?: never;
	/** This connection belongs to the caller. dbsp never releases it. */
	readonly borrowedClient: true;

	/**
	 * Let dbsp run transactions on your connection, through a savepoint.
	 *
	 * When your connection is already inside a transaction, dbsp creates a
	 * savepoint and rolls back dbsp's changes after that savepoint if the callback
	 * fails. `RELEASE SAVEPOINT` does not commit; it merges the work into your
	 * surrounding transaction, so a callback that succeeded is still undone if you
	 * later roll back. Deferred constraints or triggers can still make your outer
	 * `COMMIT` fail after dbsp has returned. `SET LOCAL` changes inside the callback
	 * remain in effect for the rest of your transaction after the savepoint is
	 * released. `ON COMMIT DROP` and `ON COMMIT DELETE ROWS` fire at your transaction
	 * boundary, not at the savepoint. Sequences are not transactional:
	 * `nextval`/`setval` are not reclaimed by a savepoint rollback. Session-level
	 * advisory locks ignore rollback; transaction-level advisory locks taken by a
	 * successful callback last until your transaction ends.
	 *
	 * Transaction control through raw SQL inside a scope dbsp is managing is
	 * unsupported. `COMMIT`, `ROLLBACK`, and `PREPARE TRANSACTION` end the
	 * transaction dbsp is working inside; dbsp detects that and fails loudly, but
	 * the data is already whatever your statement made it. Raw savepoint control
	 * (`SAVEPOINT`, `RELEASE SAVEPOINT`, `ROLLBACK TO SAVEPOINT`) can alter the
	 * savepoint stack before dbsp sees the command tag; dbsp poisons the scope, but
	 * it cannot make that command un-run. Manage your transaction outside dbsp's
	 * calls.
	 */
	readonly managedTransactions?: true;
}

/** Options for a connectionless adapter, which cannot own replay serialization. */
export interface PgCompileOnlyAdapterOptions extends PgAdapterOptions {
	readonly replayInvalidatedPlans?: never;
}

interface PgsqlAdapterInternalOptions extends PgAdapterOptions {
	readonly [pgsqlAdapterInternalOptionsKey]: true;
	/** Propagated only to adapter-owned client scopes created from a pool. */
	readonly replayInvalidatedPlans?: boolean;
	readonly borrowedClient: true;
	readonly managedTransactions?: true;
	readonly adapterManagedTransaction?: true;
	readonly adapterManagedPinnedConnection?: true;
	readonly rollbackOnlyScope?: true;
	readonly dbspScopeToken?: DbspScopeToken;
	readonly dbspScopeState?: DbspScopeState;
	readonly preparedStatementRegistry?: PreparedStatementRegistry;
}

type PgsqlPublicAdapterConstructionOptions =
	| PgAdapterOptions
	| PgPoolAdapterOptions
	| PgBorrowedClientAdapterOptions;

type PgsqlAdapterConstructionOptions =
	| PgsqlPublicAdapterConstructionOptions
	| PgsqlAdapterInternalOptions;

type PgsqlAdapterConstructionOverrides = Partial<PgAdapterOptions> & {
	readonly borrowedClient?: true | false;
	readonly managedTransactions?: true;
};

type PgsqlAdapterInternalConstructionOverrides =
	PgsqlAdapterConstructionOverrides & {
		readonly adapterManagedTransaction?: true;
		readonly adapterManagedPinnedConnection?: true;
		readonly rollbackOnlyScope?: true;
		readonly dbspScopeToken?: DbspScopeToken;
		readonly dbspScopeState?: DbspScopeState;
		readonly preparedStatementRegistry?: PreparedStatementRegistry;
	};

function isPropertyContainer(value: unknown): value is object {
	return (
		value !== null && (typeof value === 'object' || typeof value === 'function')
	);
}

function isPgsqlAdapterInternalOptions(
	options: PgsqlAdapterConstructionOptions | undefined,
): options is PgsqlAdapterInternalOptions {
	return (
		isPropertyContainer(options) &&
		!isProxy(options) &&
		pgsqlAdapterInternalOptionsKey in options &&
		options[pgsqlAdapterInternalOptionsKey] === true
	);
}

function hasBorrowedClientOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): options is PgBorrowedClientAdapterOptions | PgsqlAdapterInternalOptions {
	return (
		isPropertyContainer(options) &&
		!isProxy(options) &&
		'borrowedClient' in options &&
		options.borrowedClient === true
	);
}

function hasManagedTransactionsOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): boolean {
	return (
		isPropertyContainer(options) &&
		!isProxy(options) &&
		'managedTransactions' in options &&
		options.managedTransactions === true
	);
}

type ReplayInvalidatedPlansOption =
	| { readonly present: false }
	| { readonly present: true; readonly value: boolean };

function readReplayInvalidatedPlansOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): ReplayInvalidatedPlansOption {
	if (!isPropertyContainer(options)) return { present: false };
	if (isProxy(options)) {
		throw new Error('replayInvalidatedPlans: expected a boolean.');
	}
	try {
		// A revoked Proxy is no longer reported by isProxy(), but this check still
		// precedes descriptor access and lets the option reader keep its own error.
		'replayInvalidatedPlans' in options;
	} catch {
		throw new Error('replayInvalidatedPlans: expected a boolean.');
	}
	const descriptor = Object.getOwnPropertyDescriptor(
		options,
		'replayInvalidatedPlans',
	);
	if (descriptor === undefined) return { present: false };
	if (!('value' in descriptor) || typeof descriptor.value !== 'boolean') {
		throw new Error('replayInvalidatedPlans: expected a boolean.');
	}
	return { present: true, value: descriptor.value };
}

function isAdapterManagedTransactionOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): boolean {
	return (
		isPgsqlAdapterInternalOptions(options) &&
		options.adapterManagedTransaction === true
	);
}

function isAdapterManagedPinnedConnectionOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): boolean {
	return (
		isPgsqlAdapterInternalOptions(options) &&
		options.adapterManagedPinnedConnection === true
	);
}

function isRollbackOnlyScopeOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): boolean {
	return (
		isPgsqlAdapterInternalOptions(options) && options.rollbackOnlyScope === true
	);
}

function getDbspScopeTokenOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): DbspScopeToken | undefined {
	return isPgsqlAdapterInternalOptions(options)
		? options.dbspScopeToken
		: undefined;
}

function getDbspScopeStateOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): DbspScopeState | undefined {
	return isPgsqlAdapterInternalOptions(options)
		? options.dbspScopeState
		: undefined;
}

function getPreparedStatementRegistryOption(
	options: PgsqlAdapterConstructionOptions | undefined,
): PreparedStatementRegistry | undefined {
	return isPgsqlAdapterInternalOptions(options)
		? options.preparedStatementRegistry
		: undefined;
}

function getOrCreatePreparedStatementRegistry(
	executor: Pool | PoolClient,
	maxStatements: number,
): PreparedStatementRegistry {
	const configured = preparedStatementRegistries.get(executor);
	if (configured === undefined) {
		const registry = new PreparedStatementRegistry(maxStatements);
		preparedStatementRegistries.set(executor, { maxStatements, registry });
		return registry;
	}
	if (configured.maxStatements !== maxStatements) {
		const executorKind = isPoolClientLike(executor)
			? 'borrowed client'
			: 'pool';
		throw new Error(
			`preparedStatements.maxStatements is configured ${executorKind}-wide: ` +
				`expected ${configured.maxStatements}, received ${maxStatements}.`,
		);
	}
	return configured.registry;
}

type NormalizedPreparedStatementsConfig =
	| false
	| Readonly<{ maxStatements: number }>;

function normalizePreparedStatements(
	value: unknown,
): NormalizedPreparedStatementsConfig {
	if (value === undefined || value === false) return false;
	if (value === true) {
		return Object.freeze({
			maxStatements: normalizeMaxPreparedStatements(undefined),
		});
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error(
			'preparedStatements must be true, false, or a non-null options object.',
		);
	}
	return Object.freeze({
		maxStatements: normalizeMaxPreparedStatements(
			(value as PgPreparedStatementsOptions).maxStatements,
		),
	});
}

function clonePreparedStatements(
	config: NormalizedPreparedStatementsConfig,
): false | PgPreparedStatementsOptions {
	return config === false ? false : { maxStatements: config.maxStatements };
}

function createPgsqlAdapterFromConstructionOptions<DB = unknown>(
	connection: Pool | PoolClient | undefined,
	options: PgsqlAdapterConstructionOptions,
): PgAdapter<DB> {
	return new PgAdapter<DB>(connection as Pool, options as PgPoolAdapterOptions);
}

// ============================================================================
// PgAdapter
// ============================================================================

/**
 * Adapter implementation for PostgreSQL using native pg driver.
 *
 * @typeParam DB - Database schema type
 *
 * @example
 * ```typescript
 * import { Pool } from 'pg';
 * import { createPgAdapter } from '@dbsp/adapter-pgsql';
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * const adapter = createPgAdapter(pool);
 * const orm = createOrm({ model, adapter });
 * ```
 */
export class PgAdapter<DB = unknown> implements Adapter<DB> {
	private readonly pool: Pool | undefined;
	private readonly client: PoolClient | undefined;
	private readonly borrowedClient: boolean;
	private readonly managedTransactions: boolean;
	private readonly adapterManagedTransaction: boolean;
	private readonly adapterManagedPinnedConnection: boolean;
	private readonly rollbackOnlyScope: boolean;
	private readonly scopeToken: DbspScopeToken | undefined;
	private readonly scopeState: DbspScopeState | undefined;
	private readonly schemaName: string | undefined;
	private readonly _dbCasing: DbCasing;
	private readonly model: ModelIR | undefined;
	private readonly logger: AdapterLogger | undefined;
	private readonly replayInvalidatedPlans: boolean;
	private readonly preparedStatements: NormalizedPreparedStatementsConfig;
	private readonly preparedStatementRegistry:
		| PreparedStatementRegistry
		| undefined;
	private readonly _capabilities: AdapterCapabilities;
	private readonly defaultPk: string;
	private readonly deriveFk: FkColumnDerivation;

	captureCompiler(
		captureModel: (source: ModelIR) => ModelIR | undefined,
	): CapturedCompiler | undefined {
		if (isProxy(this) || Object.getPrototypeOf(this) !== PgAdapter.prototype)
			return;
		if (
			Object.getOwnPropertyNames(this).some((name) =>
				pgAdapterMethodNames.has(name),
			)
		)
			return;
		for (const [name, value] of pgAdapterFunctions) {
			const descriptor = Object.getOwnPropertyDescriptor(
				PgAdapter.prototype,
				name,
			);
			if (!descriptor || !('value' in descriptor) || descriptor.value !== value)
				return;
		}
		for (const [name, get, set] of pgAdapterAccessors) {
			const descriptor = Object.getOwnPropertyDescriptor(
				PgAdapter.prototype,
				name,
			);
			if (!descriptor || descriptor.get !== get || descriptor.set !== set)
				return;
		}
		const schemaName = ownData(this, 'schemaName');
		const dbCasing = ownData(this, '_dbCasing');
		const defaultPk = ownData(this, 'defaultPk');
		const deriveFk = ownData(this, 'deriveFk');
		const source = ownData(this, 'model');
		if (
			!schemaName ||
			(schemaName.value !== undefined &&
				typeof schemaName.value !== 'string') ||
			typeof dbCasing?.value !== 'string' ||
			!['preserve', 'camelCase', 'snake_case'].includes(dbCasing.value) ||
			typeof defaultPk?.value !== 'string' ||
			deriveFk?.value !== defaultFkDerivation ||
			!source
		)
			return;
		const dialectCapabilities = captureDialectCapabilities();
		const compileCapabilities = capturePgCompileCapabilities(
			ownData(this, '_capabilities')?.value,
		);
		if (!dialectCapabilities || !compileCapabilities) return;
		let model: ModelIR | undefined;
		if (source.value !== undefined) {
			if (source.value === null || typeof source.value !== 'object') return;
			model = captureModel(source.value as ModelIR);
			if (!model) return;
		}
		return Object.freeze(
			Object.assign(Object.create(pgCompilerPrototype) as CapturedCompiler, {
				schemaName: schemaName.value,
				dbCasing: dbCasing.value,
				_dbCasing: dbCasing.value,
				_capabilities: compileCapabilities,
				defaultPk: defaultPk.value,
				deriveFk: deriveFk.value,
				model,
				dialectCapabilities,
				compileCapabilities,
				scope(
					this: CapturedCompiler,
					options: Pick<CompileOptions, 'schemaName'>,
				) {
					// Eligible reads from one ORM root share its captured model and dialect.
					// The scope key encodes their effective schema. Explicit compile options
					// can still override the model or dialect outside this cache path.
					return options.schemaName || this.schemaName || '';
				},
				compileTemplate(
					this: CapturedCompiler,
					plan: PlanReport,
					options: CompileOptions,
					slots: readonly object[],
				) {
					return compileReadTemplate(slots, () => this.compile(plan, options));
				},
				bind(
					template: Parameters<CapturedCompiler['bind']>[0],
					values: readonly unknown[],
				) {
					return guardCompiledQuery(
						bindReadTemplate(template, values),
						'template bind',
					);
				},
			}),
		);
	}

	/**
	 * Create a new PgAdapter.
	 *
	 * Ownership of the connection is **declared**, never inferred. Handing over a
	 * `PoolClient` means nothing on its own — it says the object has a `release()`
	 * method, not that a transaction is open or that the caller owns the lifecycle.
	 * Pass `borrowedClient: true` to say so.
	 *
	 * @param pool - a pg.Pool, a caller-owned pg.PoolClient (with `borrowedClient: true`),
	 *   or nothing at all for compile-only mode
	 * @param options - configuration; declares connection ownership
	 */
	constructor(pool: Pool, options?: PgPoolAdapterOptions);
	constructor(client: PoolClient, options: PgBorrowedClientAdapterOptions);
	constructor(pool?: undefined, options?: PgCompileOnlyAdapterOptions);
	constructor(
		pool?: Pool | PoolClient | undefined,
		options?: PgsqlAdapterConstructionOptions,
	) {
		const replayInvalidatedPlansOption =
			readReplayInvalidatedPlansOption(options);
		const declaredBorrowed = hasBorrowedClientOption(options);

		if (pool != null) {
			// The validated structural form selects executor-specific prepared-statement
			// behavior. The declaration controls ownership and lifecycle.
			if (isPoolClientLike(pool)) {
				if (!declaredBorrowed) {
					throw new Error(
						'PgAdapter received a pg PoolClient without borrowedClient: true. ' +
							'A checked-out client belongs to whoever checked it out: declare it with ' +
							'borrowedClient: true, and pass managedTransactions: true if dbsp should run ' +
							'transactions on it.',
					);
				}
				this.client = pool;
				this.pool = undefined;
				this.borrowedClient = true;
			} else {
				if (declaredBorrowed) {
					throw new Error(
						'borrowedClient: true requires a pg PoolClient, not a pg Pool.',
					);
				}
				this.pool = pool;
				this.client = undefined;
				this.borrowedClient = false;
			}
		} else {
			if (declaredBorrowed) {
				throw new Error(
					'borrowedClient: true requires a pg PoolClient; no connection was given.',
				);
			}
			// Compile-only mode — no pool/client
			this.pool = undefined;
			this.client = undefined;
			this.borrowedClient = false;
		}
		if (
			replayInvalidatedPlansOption.present &&
			this.pool === undefined &&
			!isPgsqlAdapterInternalOptions(options)
		) {
			throw new Error(
				'replayInvalidatedPlans requires a pg Pool-owned adapter; it is not supported by borrowed-client or compile-only adapters.',
			);
		}
		this.managedTransactions = hasManagedTransactionsOption(options);
		this.adapterManagedTransaction = isAdapterManagedTransactionOption(options);
		this.adapterManagedPinnedConnection =
			isAdapterManagedPinnedConnectionOption(options);
		this.rollbackOnlyScope = isRollbackOnlyScopeOption(options);
		this.scopeToken = getDbspScopeTokenOption(options);
		this.scopeState = getDbspScopeStateOption(options);

		this.schemaName = options?.schemaName;
		this._dbCasing = options?.dbCasing ?? 'preserve';
		this.model = options?.model;
		this.logger = options?.logger;
		this.replayInvalidatedPlans =
			replayInvalidatedPlansOption.present &&
			replayInvalidatedPlansOption.value;
		this.preparedStatements = normalizePreparedStatements(
			options?.preparedStatements,
		);
		if (this.replayInvalidatedPlans && this.preparedStatements === false) {
			throw new Error(
				'replayInvalidatedPlans: true requires preparedStatements: true or a preparedStatements options object.',
			);
		}
		if (this.preparedStatements !== false) {
			const { maxStatements } = this.preparedStatements;
			this.preparedStatementRegistry =
				getPreparedStatementRegistryOption(options) ??
				(this.pool !== undefined
					? getOrCreatePreparedStatementRegistry(this.pool, maxStatements)
					: this.client !== undefined
						? getOrCreatePreparedStatementRegistry(this.client, maxStatements)
						: undefined);
		} else {
			this.preparedStatementRegistry = undefined;
		}
		this.defaultPk = options?.defaultPkColumnName ?? DEFAULT_PK_COLUMN;
		this.deriveFk = options?.deriveFkColumnName ?? defaultFkDerivation;

		const supportsManagedTransactions =
			this.pool != null || (this.client != null && this.managedTransactions);

		enableCursorReads(this);
		enableCountReads(this);
		// PostgreSQL capabilities — streaming requires a managed transaction.
		this._capabilities = {
			supportsReturning: true,
			supportsSchemas: true,
			supportsStreaming: supportsManagedTransactions,
			supportsTransactions: supportsManagedTransactions,
			supportsTransactionOptions: supportsManagedTransactions,
			supportsPinnedConnections: supportsManagedTransactions,
			supportsBatchDuplicateMatchCheck: true,
			supportsInsertMatchInput: true,
			supportsSetOperationTail: true,
			supportsRecursiveCTE: true,
			supportsWindowFunctions: true,
			supportsArrayType: true,
		};
	}

	/**
	 * Shared compilation dependencies — built lazily from adapter fields.
	 * Passed to compiler sub-modules instead of `this`.
	 */

	/**
	 * Return a new PgAdapterOptions that merges current config with overrides.
	 * Ensures that all configuration fields (logger, defaultPkColumnName,
	 * deriveFkColumnName, etc.) are propagated to scoped/transactional adapters.
	 */
	private cloneOptions(
		overrides: PgsqlAdapterInternalConstructionOverrides,
	): PgsqlAdapterConstructionOptions {
		const adapterManagedTransaction =
			(overrides.adapterManagedTransaction ?? this.adapterManagedTransaction)
				? true
				: undefined;
		const adapterManagedPinnedConnection =
			adapterManagedTransaction === true
				? undefined
				: (overrides.adapterManagedPinnedConnection ??
						this.adapterManagedPinnedConnection)
					? true
					: undefined;
		const scopeToken = overrides.dbspScopeToken ?? this.scopeToken;
		const scopeState = overrides.dbspScopeState ?? this.scopeState;
		const rollbackOnlyScope =
			(overrides.rollbackOnlyScope ?? this.rollbackOnlyScope)
				? true
				: undefined;
		const preparedStatementRegistry = this.preparedStatementRegistry;
		const hasInternalOptions =
			adapterManagedTransaction === true ||
			adapterManagedPinnedConnection === true ||
			rollbackOnlyScope === true ||
			scopeToken !== undefined ||
			scopeState !== undefined ||
			preparedStatementRegistry !== undefined;
		return {
			...(hasInternalOptions && {
				[pgsqlAdapterInternalOptionsKey]: true as const,
			}),
			...(this.schemaName !== undefined && { schemaName: this.schemaName }),
			...(this._dbCasing !== undefined && { dbCasing: this._dbCasing }),
			...(this.model !== undefined && { model: this.model }),
			...(this.logger !== undefined && { logger: this.logger }),
			...(this.replayInvalidatedPlans && { replayInvalidatedPlans: true }),
			...(this.preparedStatements !== false && {
				preparedStatements: clonePreparedStatements(this.preparedStatements),
			}),
			defaultPkColumnName: this.defaultPk,
			deriveFkColumnName: this.deriveFk,
			...(this.borrowedClient && { borrowedClient: true as const }),
			...(this.managedTransactions && { managedTransactions: true as const }),
			...(adapterManagedTransaction === true && { adapterManagedTransaction }),
			...(adapterManagedPinnedConnection === true && {
				adapterManagedPinnedConnection,
			}),
			...(rollbackOnlyScope === true && { rollbackOnlyScope }),
			...(scopeToken !== undefined && { dbspScopeToken: scopeToken }),
			...(scopeState !== undefined && { dbspScopeState: scopeState }),
			...(preparedStatementRegistry !== undefined && {
				preparedStatementRegistry,
			}),
			...overrides,
		};
	}

	resolveIncludeStrategy(
		request: IncludeStrategyRequest,
		dialectCapabilitiesOverride?: DialectCapabilities,
	): IncludeStrategyDecision {
		const decision = selectDeclaredIncludeStrategy(
			request,
			dialectCapabilitiesOverride ?? this.dialectCapabilities,
		);
		if (
			dialectCapabilitiesOverride !== undefined &&
			request.requested === undefined &&
			request.output === 'nested' &&
			decision.strategy === 'join' &&
			selectDeclaredIncludeStrategy(request, this.dialectCapabilities)
				.strategy !== 'join'
		) {
			return { ...decision, chosenByCapabilityOverride: true };
		}
		return decision;
	}

	private buildCompileDeps(
		options: CompileOptions | undefined,
		model: ModelIR,
		bindingNames?: BindingNameRegistry,
		relationTargetProjections?: NqlBindingProjectionRegistry,
		scope?: QueryScope,
		pendingNames?: ReadonlyMap<string, ReadonlySet<string>>,
	): AdapterCompilerDeps {
		// Validate schemaName from CompileOptions before use — prevents SQL injection
		// via direct callers of adapter.compile().  Empty string is treated as "no
		// override" (falls through to this.schemaName via ||), so we skip it here;
		// the empty-string → fallback behaviour is covered by existing tests.
		if (options?.schemaName) {
			validateIdentifier(options.schemaName, 'schema');
		}
		const schemaName = options?.schemaName || this.schemaName;
		const physicalModel = getCachedPgPhysicalModel(
			model,
			schemaName ?? 'public',
			this._dbCasing,
		);
		const declaredNames = createDeclaredNameResolver(physicalModel);
		const queryScope =
			scope ??
			queryScopeForBindingProjections(
				bindingNames,
				relationTargetProjections,
				pendingNames,
			);
		const resolveIncludeStrategy = includeStrategyOf(this);
		const dialectCapabilitiesOverride = options?.dialectCapabilities;
		return {
			...(options?.defaultFilters && {
				defaultFilters: options.defaultFilters,
			}),
			dbCasing: this._dbCasing,
			// `||` (not `??`): empty string is treated as "no override" and falls back to this.schemaName (which may be a configured schema or undefined)
			schemaName,
			model,
			physicalModel,
			declaredNames,
			dialectCapabilities:
				dialectCapabilitiesOverride ?? this.dialectCapabilities,
			...(dialectCapabilitiesOverride !== undefined && {
				dialectCapabilitiesOverride,
			}),
			...(resolveIncludeStrategy && { resolveIncludeStrategy }),
			defaultPk: this.defaultPk,
			deriveFk: this.deriveFk,
			...(bindingNames !== undefined && { bindingNames }),
			...(queryScope !== undefined && { scope: queryScope }),
			...(relationTargetProjections !== undefined && {
				relationTargetProjections,
			}),
		};
	}

	/**
	 * The model a compilation entry compiles with, read once: the compile
	 * options' model, else the adapter's. Compilation without one is refused
	 * before the intent is read; the caller's options are passed on unchanged.
	 */
	private requireCompileModel(options?: CompileOptions): ModelIR {
		const model = options?.model ?? this.model;
		if (model === undefined) throw new Error(COMPILE_MODEL_REQUIRED);
		return model;
	}

	private compileNqlMutation(
		bundle: CompiledNqlQuery,
		options: CompileOptions | undefined,
		model: ModelIR,
		bindingNames?: BindingNameRegistry,
		bindingProjections?: NqlBindingProjectionRegistry,
		writeSources?: NqlWriteSourceContext,
	): CompiledQuery {
		// Compile the original mutation first. Bundle assembly applies an eligible
		// source policy after the existing validation and parameter budgets.
		if (options?.defaultFilters)
			options = { ...options, defaultFilters: undefined };
		const mutation = bundle.mutation;
		if (mutation === undefined) {
			throw new Error('NQL bundle did not contain a mutation intent.');
		}
		const deps = this.buildCompileDeps(
			options,
			model,
			bindingNames,
			bindingProjections,
		);
		let sourceNames = bindingNames;
		let source: WriteFromSource | undefined;
		let inferColumns = false;
		if (mutation.type === 'insert_from' || mutation.type === 'upsert_from') {
			source = resolveWriteFromSource(
				mutation,
				model,
				writeSources?.builtBindings,
				writeSources?.writableBindings,
			);
			if (
				!writeSources?.builtBindings.has(mutation.source) &&
				writeSources?.recursiveNames?.has(mutation.source) &&
				(source.kind === 'local' ||
					(source.kind === 'query' &&
						mutation.sourceKind === undefined &&
						writeSources.forwardBindings?.has(mutation.source)))
			) {
				source = {
					kind: 'local',
					forward: writeSources.previewedBindings.has(mutation.source)
						? 'projected'
						: 'pending',
				};
				if (mutation.type === 'insert_from' && mutation.columns?.length === 0)
					throw new InvalidOperationError(
						'insert_from',
						`empty column list for target '${mutation.table}'`,
					);
				if (
					mutation.columns === undefined &&
					bindingProjections?.get(mutation.source)?.pendingOutputNames !==
						undefined
				)
					throw new InvalidOperationError(
						mutation.type,
						`The recursive write source '${mutation.source}' has an incomplete projection. Alias every output or provide an explicit column list.`,
					);
				if (mutation.where !== undefined)
					sourceNames = writeSources.recursiveNames;
			}
			inferColumns =
				mutation.type === 'insert_from' &&
				source.kind !== 'query' &&
				(source.kind === 'declared' ||
					(source.forward !== 'projected' &&
						!writeSources?.builtBindings.has(mutation.source))) &&
				!mutation.columns?.length;
			const declared = requireDeclaredNames(deps);
			const emittedTable = inferColumns
				? declared.table(mutation.table)
				: identifierText(declaredTable(declared, mutation.table));
			if (emittedTable !== undefined && bindingNames?.has(emittedTable)) {
				throw new Error(
					`Declared table '${mutation.table}' emits as '${emittedTable}', which is shadowed by bind or CTE '${emittedTable}' in scope.`,
				);
			}
			let declaredBody = false;
			if (source.kind === 'query') {
				const root = source.query.from;
				const emittedRoot = declared.table(root);
				const policy = getRelationalReadPolicy(source.query);
				const issued = policy !== undefined;
				let names = issued
					? (writeSources?.recursiveNames ?? bindingNames)
					: bindingNames;
				const selectedRoot =
					root === mutation.source && !writeSources?.builtBindings.has(root);
				if (
					selectedRoot &&
					names?.has(root) &&
					policy?.model.getTable(root) !== undefined
				) {
					const [, ...bodyReferences] = legacyReadSources(
						source.query,
						policy.model,
					);
					if (emittedRoot === undefined || bodyReferences.includes(root))
						throw new InvalidOperationError(
							mutation.type,
							`The supplied read of '${root}' cannot be distinguished from its recursive namesake. Give the CTE a distinct name.`,
						);
				}
				declaredBody =
					emittedRoot !== undefined &&
					!writeSources?.builtBindings.has(root) &&
					(!issued || selectedRoot || !names?.has(root));
				if (
					names &&
					declaredBody &&
					(selectedRoot || !issued) &&
					(names.has(root) ||
						(deps.schemaName === undefined &&
							emittedRoot !== undefined &&
							names.has(emittedRoot)))
				) {
					names = new Set(
						[...names].filter(
							(name) =>
								name !== root &&
								(deps.schemaName !== undefined || name !== emittedRoot),
						),
					);
				}
				if (names !== bindingNames) {
					source = {
						...source,
						readDeps: this.buildCompileDeps(
							options,
							model,
							names,
							bindingProjections,
							undefined,
							writeSources?.pendingOutputNames,
						),
					};
				}
			}
			writeSources?.record(mutation, source, declaredBody);
		}
		const mutationDeps =
			writeSources === undefined
				? deps
				: {
						...(sourceNames === bindingNames
							? deps
							: this.buildCompileDeps(
									options,
									model,
									sourceNames,
									bindingProjections,
									undefined,
									writeSources.pendingOutputNames,
								)),
						deferWriteSourceNaming: true,
						deferWriteSourceTypes: writeSources.recursiveNames !== undefined,
					};

		switch (mutation.type) {
			case 'insert':
				return compileInsertImpl(mutation, options, deps);
			case 'insert_from':
				return compileInsertFromImpl(
					mutation,
					options,
					mutationDeps,
					inferColumns ? inferNqlInsertFromColumns(mutation, model) : undefined,
					source,
				);
			case 'update':
				return compileUpdateImpl(mutation, options, deps);
			case 'delete':
				return compileDeleteImpl(mutation, options, deps);
			case 'upsert':
				return compileUpsertImpl(mutation, options, deps);
			case 'upsert_from':
				return compileUpsertFromImpl(mutation, options, mutationDeps, source);
		}
		throw new Error(
			`Unsupported NQL mutation type: ${(mutation as { type: string }).type}`,
		);
	}

	private compileNqlBundleLeafEnvelope<T = unknown>(
		bundle: CompiledNqlQuery,
		options: CompileOptions | undefined,
		model: ModelIR,
		bindingNames?: BindingNameRegistry,
		bindingProjections?: NqlBindingProjectionRegistry,
		writeSources?: NqlWriteSourceContext,
	): ProjectionEnvelope<T> {
		if (bundle.query !== undefined) {
			const deps = withIssuedReadDeps(
				bundle.query,
				this.buildCompileDeps(
					options,
					model,
					bindingNames,
					bindingProjections,
					undefined,
					bindingNames === writeSources?.recursiveNames
						? writeSources?.pendingOutputNames
						: undefined,
				),
			);
			const queryFromBinding = hasBindingName(bindingNames, bundle.query.from);
			const classifySource = sourceClassifier(bindingNames, deps.scope);
			const issued = issuedReadPlan(
				bundle.query,
				deps,
				options?.defaultFilters,
			);
			const suppliedPlan =
				getRelationalReadPolicy(bundle.query) === undefined
					? bundle.plan
					: undefined;
			const planReport =
				'report' in issued
					? issued.report
					: (suppliedPlan ??
						(queryFromBinding
							? createPlanReportForQuery(
									bundle.query as QueryIntent,
									deps.model,
									issued.filters,
									classifySource,
									bindingOf(bundle.query, deps),
								)
							: planInScope(
									bundle.query,
									deps.model,
									{
										...(issued.filters && {
											defaultFilters: issued.filters,
										}),
										dialectCapabilities:
											options?.dialectCapabilities ?? this.dialectCapabilities,
									},
									{
										classifySource,
										...includePlanningScope(deps),
									},
								)));
			const compiled = compileSelectEnvelope<T>(planReport, options, deps);
			return compiled;
		}
		if (bundle.cteQuery !== undefined) {
			const compiled = compileCteQueryEnvelope<T>(
				bundle.cteQuery,
				options,
				this.buildCompileDeps(options, model, bindingNames, bindingProjections),
				bindingProjections,
			);
			guardCompiledQuery(finalizeEnvelope<T>(compiled), 'NQL CTE query');
			return compiled;
		}
		if (bundle.setOperation !== undefined) {
			return fromCompiledQuery<T>(
				guardCompiledQuery(
					this.compileSetOperationWithBindings<T>(
						bundle.setOperation,
						model,
						options,
						bindingNames,
						bindingProjections,
					),
					'NQL set operation',
				),
			);
		}
		if (bundle.mutation !== undefined) {
			return fromCompiledQuery<T>(
				guardCompiledQuery(
					this.compileNqlMutation(
						bundle,
						options,
						model,
						bindingNames,
						bindingProjections,
						writeSources,
					),
					'NQL mutation',
				),
			);
		}
		throw new Error('NQL bundle did not contain a compilable intent.');
	}

	private compileNqlBundle<T = unknown>(
		bundle: CompiledNqlQuery,
		options: CompileOptions | undefined,
		model: ModelIR,
		resolvedLocalProjections?: ReadonlyMap<string, ProjectionEnvelope>,
	): CompiledQuery<T> {
		// Binding CTEs and the final statement form one tree (ADR 0012): each
		// binding body compiled from $1 is shifted after the bindings before it.
		const ctes: Node[] = [];
		const parameters: unknown[] = [];
		const deps = this.buildCompileDeps(options, model);
		const writes = new Map<number, NqlPolicyWrite>();
		let bindingRequiresUnnamed = false;
		const localCteNames = shadowingLocalCteNames(bundle);
		const finalNames = new Set(localCteNames);
		const orderedBindings = orderedNqlBindingNames(bundle);
		const referencedBeforeLeaf = new Set<string>();
		const bindingPositions = new Map(
			orderedBindings.map((name, position) => [name, position]),
		);
		const capturedBindings = new Set([
			...(bundle.runtimeBindings?.keys() ?? []),
			...(bundle.mutationBindings?.keys() ?? []),
		]);
		const retainReadScope = (
			read: QueryIntent,
			position: number,
			viaNamesake = false,
		): void => {
			for (const name of legacyReadSources(read, model))
				retainBinding(name, position, viaNamesake);
			const select = read.select;
			const aggregates =
				select?.type === 'aggregate'
					? select.aggregates
					: select?.type === 'expressions'
						? select.columns.filter((column) => column.kind === 'aggregate')
						: [];
			for (const aggregate of aggregates) {
				for (const name of legacyPredicateSources(
					aggregate.filter,
					read.from,
					model,
				)) {
					if (
						finalNames.has(name) &&
						(bindingPositions.get(name) ?? position) < position
					)
						throw new InvalidOperationError(
							'NQL write source',
							`The aggregate filter reads an earlier binding '${name}' with a final CTE namesake. Give the CTE a distinct name.`,
						);
				}
			}
		};
		const legacyVisited = new Set<string>();
		const namesakeDependencies = new Set<string>();
		const retainBinding = (
			name: string,
			before: number,
			viaNamesake = false,
		): void => {
			const position = bindingPositions.get(name);
			if (position === undefined || position >= before) return;
			referencedBeforeLeaf.add(name);
			if (capturedBindings.has(name)) return;
			if (viaNamesake) namesakeDependencies.add(name);
			if (legacyVisited.has(name)) return;
			legacyVisited.add(name);
			const read = bundle.bindings?.get(name);
			if (read !== undefined)
				retainReadScope(read, position, viaNamesake || finalNames.has(name));
		};
		for (const [position, name] of orderedBindings.entries()) {
			const mutation = bundle.runtimeBindings?.has(name)
				? undefined
				: bundle.mutationBindings?.get(name);
			if (
				mutation?.type === 'insert_from' ||
				mutation?.type === 'upsert_from'
			) {
				for (const required of requiredWriteBindings(
					mutation,
					capturedBindings,
				)) {
					if ((bindingPositions.get(required) ?? position) < position)
						referencedBeforeLeaf.add(required);
				}
				if (mutation.sourceKind === undefined) {
					for (const name of legacyPredicateSources(
						mutation.where,
						mutation.source,
						model,
					)) {
						retainBinding(name, position);
					}
				}
				if (mutation.sourceKind !== 'declared')
					retainBinding(mutation.source, position);
				if (
					mutation.sourceKind === undefined &&
					mutation.sourceQuery !== undefined &&
					(bindingPositions.get(mutation.source) ?? position) >= position
				)
					retainReadScope(mutation.sourceQuery, position);
			}
		}
		const shadowedBindings = new Set(
			localCteNames.filter((name) => referencedBeforeLeaf.has(name)),
		);
		if (bundle.cteQuery?.ctes.some(({ kind }) => kind === 'rawCte')) {
			for (const name of namesakeDependencies) {
				const read = bundle.bindings?.get(name);
				if (
					read === undefined ||
					shadowedBindings.has(name) ||
					!finalNames.has(read.from) ||
					getRelationalReadPolicy(read) !== undefined
				)
					continue;
				const position = bindingPositions.get(name)!;
				if (
					(bindingPositions.get(read.from) ?? position) >= position &&
					model.getTable(read.from) !== undefined
				)
					throw new InvalidOperationError(
						'NQL write source',
						`The read binding '${name}' uses the physical table '${read.from}' with a recursive CTE namesake. Give the CTE a distinct name.`,
					);
			}
		}
		const bindingNamesInOrder = removeShadowedNqlBindingNames(
			orderedBindings,
			localCteNames.filter((name) => !shadowedBindings.has(name)),
		);
		const recursiveSourceNames = new Set([
			...bindingNamesInOrder,
			...localCteNames,
		]);
		const bindingNames =
			bindingNamesInOrder.length > 0 ? new Set(bindingNamesInOrder) : undefined;
		const bindingProjections = new Map<string, ProjectionEnvelope>(
			resolvedLocalProjections,
		);
		const besideWrite = [...(bundle.mutationBindings?.keys() ?? [])].some(
			(name) => !bundle.runtimeBindings?.has(name),
		);
		const bindingRelationsOf = (
			name: string,
		): Pick<ProjectionEnvelope, 'bindingRelations' | 'besideWrite'> => {
			const relations = bundle.bindingOutputSchemas?.get(name)?.relationFilters;
			return relations === undefined
				? {}
				: {
						bindingRelations: relations,
						...(besideWrite && { besideWrite }),
					};
		};
		const selectedSources = new Set<string>();
		const fallbackSources = new Map<number, string>();
		const declaredWrites = new Set<number>();
		const declaredSourceBodies = new Set<number>();
		const writePositions = new Set<number>();
		let hasForwardWrite = false;
		const builtBindings = new Set<string>();
		const writableBindings = new Set<string>();
		const previewed = new Set<string>();
		const writeSources: NqlWriteSourceContext = {
			builtBindings,
			writableBindings,
			previewedBindings: previewed,
			record(mutation, source, declaredBody) {
				writePositions.add(ctes.length);
				if (source.kind === 'query') {
					fallbackSources.set(ctes.length, mutation.source);
					if (declaredBody) declaredSourceBodies.add(ctes.length);
				} else if (source.kind === 'declared') {
					declaredWrites.add(ctes.length);
					if (isNqlPolicyWrite(mutation, deps))
						writes.set(ctes.length, { mutation, offset: parameters.length });
				} else if (source.forward) {
					hasForwardWrite ||=
						source.forward === 'pending' || mutation.where !== undefined;
					if (
						writeSources.forwardBindings?.has(mutation.source) &&
						mutation.sourceQuery !== undefined
					)
						selectedSources.add(mutation.source);
				} else if (
					builtBindings.has(mutation.source) &&
					(mutation.sourceKind !== undefined ||
						mutation.sourceQuery !== undefined)
				) {
					selectedSources.add(mutation.source);
				}
			},
			...(bundle.cteQuery?.ctes.some(({ kind }) => kind === 'rawCte') && {
				recursiveNames: recursiveSourceNames,
				forwardBindings: new Set(bindingNamesInOrder),
				pendingOutputNames: recursiveOutputNames(bundle, bindingNamesInOrder),
			}),
		};
		const forwardReads = new Map<string, QueryIntent>([
			...[...(bundle.bindings ?? [])].filter(
				([name]) =>
					!bundle.mutationBindings?.has(name) &&
					!bundle.runtimeBindings?.has(name),
			),
			...(bundle.cteQuery?.ctes.flatMap((cte) =>
				cte.kind === 'simpleCte' ? [[cte.name, cte.query] as const] : [],
			) ?? []),
		]);
		const rawCteNames = new Set(
			bundle.cteQuery?.ctes.flatMap((cte) =>
				cte.kind === 'rawCte' ? [cte.name] : [],
			) ?? [],
		);
		const previewing = new Set<string>();
		const previewForwardRead = (name: string): void => {
			if (
				writeSources.recursiveNames === undefined ||
				previewed.has(name) ||
				builtBindings.has(name)
			)
				return;
			const query = forwardReads.get(name);
			if (query === undefined) return;
			if (
				rawCteNames.has(query.from) &&
				!resolvedLocalProjections?.has(query.from)
			)
				return;
			if (previewing.has(name))
				throw new Error(
					`Recursive binding '${name}' has an insoluble producer dependency.`,
				);
			previewing.add(name);
			try {
				previewForwardRead(query.from);
				const compiled = this.compileNqlBundleLeafEnvelope(
					{ query },
					options,
					model,
					writeSources.recursiveNames,
					bindingProjections,
					writeSources,
				);
				const explicit =
					writeSources.pendingOutputNames?.get(name) ?? new Set<string>();
				const sourcePending =
					bindingProjections.get(query.from)?.pendingOutputNames !== undefined;
				// The compiled records establish the labels of direct field reads.
				// An expression list can still contain unaliased outputs that a
				// forward consumer must not address before the body is emitted.
				const provisional =
					query.select?.type === 'expressions' &&
					(sourcePending || explicit.size !== query.select.columns.length);
				bindingProjections.set(name, {
					...(provisional
						? projectNamedFields(compiled, {
								sql: compiled.sql,
								parameters: compiled.parameters,
								...(compiled.ast !== undefined && { ast: compiled.ast }),
								selections: [...explicit].map((key) => ({
									inputKey: key,
									outputKey: key,
								})),
								...(compiled.resultProjection !== undefined && {
									resultProjection: compiled.resultProjection,
								}),
							})
						: compiled),
					...(bindingProjections.get(query.from)?.sourceTypeUnresolved && {
						sourceTypeUnresolved: true,
					}),
					...(provisional
						? {
								pendingOutputNames: explicit,
							}
						: {}),
					...bindingRelationsOf(name),
				});
				previewed.add(name);
			} finally {
				previewing.delete(name);
			}
		};

		for (const name of bindingNamesInOrder) {
			previewForwardRead(bundle.bindings?.get(name)?.from ?? '');
			const mutation = bundle.mutationBindings?.get(name);
			previewForwardRead(
				mutation && 'source' in mutation && typeof mutation.source === 'string'
					? mutation.source
					: '',
			);
			if (previewed.has(name)) bindingProjections.delete(name);
			const runtimeBinding = bundle.runtimeBindings?.get(name);
			if (runtimeBinding !== undefined) {
				// Every runtime binding is compiled against the CTEs already
				// materialized in this bundle.  Their qualifiers and outputs are
				// query-local authority, never declared model addresses.
				const bindingDeps = this.buildCompileDeps(
					options,
					model,
					bindingNames,
					bindingProjections,
				);
				const declaredOutputs =
					runtimeBinding.declaredOutputs ??
					bundle.bindingOutputSchemas?.get(name)?.declaredOutputs;
				const materializedOutputs = materializedRuntimeOutputDescriptors(
					name,
					runtimeBinding,
					declaredOutputs,
					model,
					deps.schemaName,
				);
				const materializedRuntimeBinding =
					declaredOutputs !== undefined &&
					runtimeBinding.declaredOutputs === undefined
						? { ...runtimeBinding, declaredOutputs }
						: runtimeBinding;
				const runtimeSourceTable = runtimeBindingSourceTable(bundle, name);
				const returningItems =
					bundle.mutationBindings?.get(name)?.returningItems;
				const physicalOutputKeys = new Map(
					materializedRuntimeBinding.columns.map((output) => {
						// CTE column labels are query-local, including a plain
						// projection of a declared source column.
						return [output, pgReturnedIdentifier(output)] as const;
					}),
				);
				const compiledRuntimeBinding = compileNqlRuntimeBindingCte(
					name,
					materializedRuntimeBinding,
					bindingDeps,
					parameters.length,
					runtimeSourceTable,
					deps.schemaName,
					deps.model,
					returningItems,
				);
				ctes.push(compiledRuntimeBinding.cte);
				parameters.push(...compiledRuntimeBinding.parameters);
				bindingProjections.set(name, {
					...fromOutputDescriptors({
						sql: '',
						parameters: [],
						columns: runtimeBinding.columns,
						...(materializedOutputs !== undefined && {
							declaredOutputs: materializedOutputs,
						}),
						emittedOutputKeys: physicalOutputKeys,
					}),
					effectiveUuidOutputs:
						compiledRuntimeBinding.materializedUuidOutputs ?? new Set(),
					...bindingRelationsOf(name),
				});
				builtBindings.add(name);
				writableBindings.add(name);
				continue;
			}

			const queryIntent = bundle.bindings?.get(name);
			if (queryIntent === undefined) {
				throw new Error(
					`NQL binding '${name}' has no query intent or runtime rows to materialize.`,
				);
			}
			const cteName = emittedBindName(queryLocal(name));
			validateIdentifier(cteName, 'alias');
			const bindingBundle: CompiledNqlQuery = bundle.mutationBindings?.has(name)
				? { mutation: bundle.mutationBindings.get(name)! }
				: { query: queryIntent };
			const issuedRead =
				bindingBundle.query !== undefined &&
				getRelationalReadPolicy(queryIntent) !== undefined;
			const compiled = this.compileNqlBundleLeafEnvelope(
				bindingBundle,
				options,
				model,
				(issuedRead ? writeSources.recursiveNames : undefined) ??
					new Set(bindingProjections.keys()),
				bindingProjections,
				writeSources,
			);
			assertNqlProjectionNames(compiled.resultProjection);
			bindingRequiresUnnamed ||= compiled.requiresUnnamedExecution === true;
			assertRelationalOutput(compiled.hydrationPlan, 'Relational bodies');
			const bindingProjection: ProjectionEnvelope =
				(rawCteNames.has(queryIntent.from) &&
					!resolvedLocalProjections?.has(queryIntent.from)) ||
				bindingProjections.get(queryIntent.from)?.sourceTypeUnresolved
					? { ...compiled, sourceTypeUnresolved: true }
					: compiled;
			ctes.push(
				commonTableExpression(
					cteName,
					shiftParameters(
						requireStatementAst(compiled, `NQL binding '${name}'`),
						parameters.length,
					),
				),
			);
			parameters.push(...compiled.parameters);
			const effectiveUuidOutputs = compiled.effectiveUuidOutputs;
			bindingProjections.set(name, {
				...bindingProjection,
				...(effectiveUuidOutputs !== undefined && { effectiveUuidOutputs }),
				...bindingRelationsOf(name),
			});
			builtBindings.add(name);
			if (mutation !== undefined) writableBindings.add(name);
		}

		for (const cte of bundle.cteQuery?.ctes ?? []) {
			if (
				rawCteNames.size > 0 ||
				cte.kind !== 'simpleCte' ||
				cte.query.from !== cte.name ||
				!shadowedBindings.has(cte.name) ||
				cte.query.select?.type !== 'fields'
			)
				continue;
			const projection = bindingProjections.get(cte.name)?.projection;
			if (projection?.kind !== 'known') continue;
			const outputs = new Map(
				[...projection.outputs.values()].map(({ logicalKey, outputKey }) => [
					logicalKey,
					outputKey,
				]),
			);
			for (const field of cte.query.select.fields) {
				const declaredLabel = deps.declaredNames?.column(cte.name, field);
				const previousLabel = outputs.get(field);
				if (
					declaredLabel !== undefined &&
					previousLabel !== undefined &&
					declaredLabel !== previousLabel
				)
					throw new InvalidOperationError(
						'NQL write source',
						`The CTE '${cte.name}' reads column '${field}' with different physical and binding labels. Give the CTE a distinct name.`,
					);
			}
		}

		const leafBundle: CompiledNqlQuery = {
			...(bundle.query !== undefined && { query: bundle.query }),
			...(bundle.plan !== undefined && { plan: bundle.plan }),
			...(bundle.cteQuery !== undefined && { cteQuery: bundle.cteQuery }),
			...(bundle.mutation !== undefined && { mutation: bundle.mutation }),
			...(bundle.returning !== undefined && { returning: bundle.returning }),
			...(bundle.setOperation !== undefined && {
				setOperation: bundle.setOperation,
			}),
		};
		const compiledEnvelope = this.compileNqlBundleLeafEnvelope<T>(
			leafBundle,
			options,
			model,
			bindingNames,
			bindingProjections,
			writeSources,
		);
		if (
			resolvedLocalProjections === undefined &&
			rawCteNames.size > 0 &&
			(selectedSources.size > 0 || fallbackSources.size > 0 || hasForwardWrite)
		) {
			const complete = compiledEnvelope.localCteProjections;
			if (complete === undefined)
				throw new Error('Expected completed recursive CTE projections.');
			const local = new Map(
				[...complete].filter(([name]) => localCteNames.includes(name)),
			);
			return this.compileNqlBundle(bundle, options, model, local);
		}
		// Read statements compiled with their own CTEs or set operands return
		// directly. A plain query bundle can represent a materialized snapshot.
		if (
			leafBundle.mutation !== undefined ||
			leafBundle.query !== undefined ||
			(statementReadsNqlBinding(compiledEnvelope.ast, bindingNamesInOrder) &&
				(leafBundle.cteQuery !== undefined ||
					leafBundle.setOperation !== undefined))
		)
			assertNqlProjectionNames(compiledEnvelope.resultProjection);
		// The binding CTEs' parameters precede the final statement's: the composed
		// statement is the one the driver numbers on 16 bits (#1156).
		const total = parameters.length + compiledEnvelope.parameters.length;
		if (ctes.length > 0 && total > POSTGRESQL_PARAMETER_LIMIT) {
			const operation = bundle.mutation?.type ?? 'select';
			throw new InvalidOperationError(
				operation,
				`${operation}: the NQL statement requires ${total} parameters (${parameters.length} from its bindings), exceeding PostgreSQL limit ${POSTGRESQL_PARAMETER_LIMIT}`,
			);
		}

		// The final statement's own WITH, if any, keeps its CTEs after the bindings.
		let envelope = compiledEnvelope;
		if (ctes.length > 0) {
			const ast = withLeadingCtes(
				shiftParameters(
					requireStatementAst(compiledEnvelope, 'the final NQL statement'),
					parameters.length,
				),
				ctes,
			);
			envelope = preserveOneToOne<T>(compiledEnvelope, {
				sql: deparseQuoted(ast),
				parameters: [...parameters, ...compiledEnvelope.parameters],
				ast,
				...(bindingRequiresUnnamed && { requiresUnnamedExecution: true }),
			});
		}
		const mode =
			bundle.mutation || bundle.mutationBindings?.size ? 'write' : 'read';
		const original = guardCompiledQuery(
			finalizeEnvelope<T>(envelope, mode),
			'NQL bundle',
		);
		const filtered = applyNqlWriteSourceFilters(
			original,
			compiledEnvelope,
			ctes,
			writes,
			deps,
		);
		if (
			selectedSources.size === 0 &&
			fallbackSources.size === 0 &&
			declaredWrites.size === 0 &&
			shadowedBindings.size === 0
		)
			return filtered;
		const filteredAst = requireStatementAst(
			fromCompiledQuery(filtered),
			'the filtered NQL statement',
		);
		const ast = disambiguateNqlWriteSources(
			filteredAst,
			bindingNamesInOrder,
			selectedSources,
			fallbackSources,
			{ writes: declaredWrites, fallbackBodies: declaredSourceBodies },
			writePositions,
			shadowedBindings,
		);
		if (ast === filteredAst) return filtered;
		return finalizeEnvelope<T>(
			preserveOneToOne<T>(envelope, {
				sql: deparseQuoted(ast),
				parameters: compiledCaptureFor(filtered) ?? filtered.parameters,
				ast,
			}),
			mode,
		);
	}

	/**
	 * Returns the pool/client executor, or refuses a connectionless adapter.
	 */
	private requireConnection(operation: string): Pool | PoolClient {
		const executor = this.client ?? this.pool;
		if (!executor) {
			throw new Error(
				`Cannot ${operation}: this PgAdapter was constructed without a connection. ` +
					'Use createPgAdapter(pool) to execute database operations.',
			);
		}
		return executor;
	}

	/** Adapter capabilities for feature detection */
	get capabilities(): AdapterCapabilities {
		return this._capabilities;
	}

	/** Per-instance connection state, distinct from PostgreSQL capabilities. */
	get connectionAvailability(): ConnectionAvailability {
		return (this.client ?? this.pool)
			? PGSQL_CONNECTION_AVAILABLE
			: PGSQL_CONNECTION_UNAVAILABLE;
	}

	/** Side-effect-free execution availability for core feature detection. */
	executionAvailable(): boolean {
		return (this.client ?? this.pool) !== undefined;
	}

	/** PostgreSQL dialect capabilities for planner strategy selection */
	get dialectCapabilities(): DialectCapabilities {
		return POSTGRESQL_CAPABILITIES;
	}

	schemaFeatureAdmission(model: ModelIR, profile = this.dialectCapabilities) {
		if (!profile)
			return { adapter: POSTGRESQL_CAPABILITIES.name, unsupported: [] };
		return {
			adapter: profile.name,
			unsupported: unsupportedSchemaFeatures(model, profile),
		};
	}

	/** What a schema made from the introspected model asks of PostgreSQL. */
	get schemaTranslation(): SchemaTranslationAnswers {
		return pgSchemaTranslationAnswers;
	}

	/**
	 * DB column casing convention used by this adapter.
	 */
	get dbCasing(): DbCasing {
		return this._dbCasing;
	}

	/**
	 * Get the underlying pg Pool or borrowed PoolClient instance.
	 *
	 * Exposing raw access from a pool-owned dbsp-managed scope permanently taints that
	 * physical client: external callers can queue commands outside dbsp's statement
	 * lock, so replay is disabled and dbsp destroys the client at scope release.
	 * Expect pool churn; session state on that exposed connection does not survive the
	 * release. A borrowed client remains caller-owned: dbsp never releases it, and the
	 * caller decides its fate after raw exposure.
	 */
	getPoolInstance(): Pool | PoolClient {
		const executor = this.requireConnection('getPoolInstance()');
		if (
			isPoolClientLike(executor) &&
			(this.adapterManagedTransaction || this.adapterManagedPinnedConnection)
		) {
			if (!this.adapterManagedScopeIsLive()) {
				throw new Error(this.managedScopeEndedMessage());
			}
			rawClientExposures.add(executor);
		}
		return executor;
	}

	// =========================================================================
	// CompilingAdapter Methods
	// =========================================================================

	/**
	 * Compile a plan to executable SQL.
	 *
	 * When passed a direct `CompiledNqlQuery`, the adapter trusts that the bundle
	 * has already been semantically validated by the NQL compiler. This method
	 * still performs adapter-owned SQL safety checks for emitted binding names
	 * before CTE emission.
	 */
	compile<T = unknown>(
		plan: PlanReport | CompiledNqlQuery,
		options?: CompileOptions,
	): CompiledQuery<T> {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		if (isCompiledNqlQuery(plan)) {
			return this.compileNqlBundle<T>(plan, options, model);
		}
		assertPlannedReportAuthority(plan);
		const deps = this.buildCompileDeps(options, model);
		this.assertDeclaredPlanReferences(plan, options, model);
		return guardCompiledQuery(
			compileSelect<T>(plan, options, deps),
			'select plan',
		);
	}

	/**
	 * Compile a FROM-less SELECT expression to SQL.
	 *
	 * Produces: SELECT <expr>
	 * Example: SELECT nextval('my_seq')
	 *
	 * Core resolves the whole expression (`resolveFromlessExpression`): a
	 * column or relation read outside a subquery body is refused, and each
	 * body compiles as in a read, with the default filters in force.
	 *
	 * @param expr - ExpressionIntent to evaluate
	 * @returns Compiled SQL and parameters
	 */
	compileSelectExpression<T = unknown>(
		expr: ExpressionIntent,
		options?: CompileOptions,
	): CompiledQuery<T> {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		const deps = this.buildCompileDeps(options, model);
		// Core resolves the whole expression: a FROM-less SELECT has no row, so
		// every read outside a subquery body is refused there, and each body is
		// the one a read compiles (default filters, a builder's own policy).
		const resolved = resolveFromlessExpression(expr, model, {
			defaultFilters: options?.defaultFilters,
		});
		const state = createCompilerState();
		const ctx = {
			...deps,
			...(deps.schemaName !== undefined && { schema: deps.schemaName }),
			rootTable: '',
			maxRecursiveDepth: MAX_DEPTH_LIMIT,
			compileNestedSelect: nestedSelectCompiler(options, deps),
		} as CompilerContext;
		const node = compileResolvedExpression(resolved, ctx, state);
		// Keep PostgreSQL's implicit cast output name when the array guard adds
		// a CASE around a top-level cast.
		const projected =
			expr.kind === 'cast' && 'CaseExpr' in node
				? runtimeBindingCast(node, expr.typeName)
				: node;
		// The expression's alias (`.as()`, `.asExpr()`) names the result column.
		const alias = (expr as { readonly as?: unknown }).as;
		const ast = selectStmt({
			targetList: [
				{
					ResTarget: {
						val: projected,
						...(typeof alias === 'string' && alias !== '' && { name: alias }),
					},
				},
			],
		});
		const originalSql = deparseQuoted(ast);
		const arrayInput = arrayInputSites(ast, originalSql);
		const sql = annotateArrayInputSql(originalSql, arrayInput);
		const published = detachedPublishedParameters(
			captureArrayInputSites(state.parameters, arrayInput),
		);
		const js = (expr as { readonly js?: ColumnJsReadType }).js;
		const projection: ResultProjection | undefined =
			js === undefined
				? undefined
				: { targets: [{ requestedRead: writtenRead(js) }] };
		const compiled = compiledQueryFromProjection<T>({
			sql,
			parameters: published,
			parameterSources: state.parameters,
			columnMetadata: new Map(),
			...((arrayInput !== undefined || projection !== undefined) && {
				resultProjection: encodeResultProjection(sql, projection, arrayInput),
			}),
		});
		rememberCompiledCapture(compiled, published);
		return guardCompiledQuery(compiled, 'select expression');
	}

	/**
	 * Compile an insert intent to executable SQL.
	 *
	 * Strategy switch (per CompileOptions):
	 * - rows <= batchThreshold (default 50): VALUES ($1,$2),($3,$4),...
	 * - rows > batchThreshold, or batchThreshold === 0 for a non-empty batch:
	 *   SELECT unnest($1::type[]),... when the rows are homogeneous, no column is
	 *   array-typed or of a non-comma-delimiter type (box, geometry, geography),
	 *   and every cell travels in a column array as VALUES would store it
	 *   (binary cells only in bytea); VALUES otherwise.
	 */
	compileInsert(intent: InsertIntent, options?: CompileOptions): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		const rowShape = inspectMutationRows(intent.values ?? [], {
			operation: 'insert',
		});
		validateMutationRowCount('insert', intent.values ?? [], options);
		this.assertDeclaredMutationReferences(
			intent.table,
			[
				...rowShape.columns,
				...(intent.returningItems?.map((item) => item.source) ??
					intent.returning ??
					[]),
			],
			options,
			model,
		);
		return guardCompiledQuery(
			compileInsertImpl(
				intent,
				options,
				this.buildCompileDeps(options, model),
				rowShape,
			),
			'insert',
		);
	}

	/**
	 * Compile an insert-from intent to executable SQL (NQL-ALIGN).
	 * INSERT INTO target (cols) SELECT cols FROM source WHERE ... LIMIT ... RETURNING ...
	 */
	compileInsertFrom(
		intent: InsertFromIntent,
		options?: CompileOptions,
	): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		this.assertDeclaredMutationReferences(
			intent.table,
			[
				...(intent.columns ?? []),
				...(intent.returningItems?.map((item) => item.source) ??
					intent.returning ??
					[]),
			],
			options,
			model,
		);
		if (intent.sourceQuery === undefined) {
			this.assertDeclaredMutationReferences(
				intent.source,
				intent.columns ?? [],
				options,
				model,
			);
		}
		return guardCompiledQuery(
			compileInsertFromImpl(
				intent,
				options,
				this.buildCompileDeps(options, model),
			),
			'insert from',
		);
	}

	/**
	 * Compile an update intent to executable SQL.
	 */
	compileUpdate(intent: UpdateIntent, options?: CompileOptions): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		this.assertDeclaredMutationReferences(
			intent.table,
			[
				...Object.keys(intent.set ?? {}),
				...(intent.returningItems?.map((item) => item.source) ??
					intent.returning ??
					[]),
			],
			options,
			model,
		);
		return guardCompiledQuery(
			compileUpdateImpl(intent, options, this.buildCompileDeps(options, model)),
			'update',
		);
	}

	/**
	 * Compile a batch update intent to executable SQL using unnest FROM strategy (BATCH-001).
	 *
	 * Generates:
	 *   UPDATE "table" SET "update_col" = t."update_col" [, "scalar_col" = $N]
	 *   FROM (SELECT pg_catalog.unnest(CAST($1 AS type[])) AS "match_col",
	 *                pg_catalog.unnest(CAST($2 AS type[])) AS "update_col") AS t
	 *   WHERE "table"."match_col" = t."match_col"
	 *   [RETURNING ...]
	 *
	 * With `duplicateMatchCheck: true` on the intent the statement carries the
	 * duplicate match check (`capabilities.supportsBatchDuplicateMatchCheck`).
	 */
	compileBatchUpdate(
		intent: BatchUpdateIntent,
		options?: CompileOptions,
	): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		return guardCompiledQuery(
			compileBatchUpdateImpl(
				intent,
				options,
				this.buildCompileDeps(options, model),
			),
			'batch update',
		);
	}

	/**
	 * Compile a delete intent to executable SQL.
	 */
	compileDelete(intent: DeleteIntent, options?: CompileOptions): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		this.assertDeclaredMutationReferences(
			intent.table,
			intent.returningItems?.map((item) => item.source) ??
				intent.returning ??
				[],
			options,
			model,
		);
		return guardCompiledQuery(
			compileDeleteImpl(intent, options, this.buildCompileDeps(options, model)),
			'delete',
		);
	}

	/**
	 * Compile an upsert intent to executable SQL (DX-026).
	 */
	compileUpsert(intent: UpsertIntent, options?: CompileOptions): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		const rowShape = inspectMutationRows(intent.values ?? [], {
			operation: 'upsert',
			homogeneous: true,
		});
		validateMutationRowCount('upsert', intent.values ?? [], options);
		const conflictColumns =
			'columns' in intent.onConflict ? intent.onConflict.columns : [];
		const actionColumns =
			intent.action.type === 'doUpdate'
				? Object.keys(intent.action.set ?? {})
				: [];
		this.assertDeclaredMutationReferences(
			intent.table,
			[
				...rowShape.columns,
				...conflictColumns,
				...actionColumns,
				...(intent.returningItems?.map((item) => item.source) ??
					intent.returning ??
					[]),
			],
			options,
			model,
		);
		return guardCompiledQuery(
			compileUpsertImpl(
				intent,
				options,
				this.buildCompileDeps(options, model),
				rowShape,
			),
			'upsert',
		);
	}

	/**
	 * Compile an upsert-from intent to executable SQL (NQL-BIND).
	 * INSERT INTO target SELECT ... FROM source ON CONFLICT (cols) DO UPDATE SET ...
	 */
	compileUpsertFrom(
		intent: UpsertFromIntent,
		options?: CompileOptions,
	): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		this.assertDeclaredMutationReferences(
			intent.table,
			[
				...intent.conflictColumns,
				...(intent.columns ?? []),
				...(intent.returningItems?.map((item) => item.source) ??
					intent.returning ??
					[]),
			],
			options,
			model,
		);
		if (intent.sourceQuery === undefined) {
			this.assertDeclaredMutationReferences(
				intent.source,
				intent.columns ?? [],
				options,
				model,
			);
		}
		return guardCompiledQuery(
			compileUpsertFromImpl(
				intent,
				options,
				this.buildCompileDeps(options, model),
			),
			'upsert from',
		);
	}

	/**
	 * Compile an insert-select intent (#1189): INSERT INTO target (columns)
	 * SELECT ... FROM (SELECT pg_catalog.unnest(...) AS col, ...) AS batch [WHERE ...] [RETURNING ...];
	 * with `ctes` (#1212), INSERT INTO target (columns) WITH ... SELECT ...
	 * FROM cte [WHERE ...]. The read is checked on its compiled plan before
	 * the references.
	 */
	compileInsertSelect(
		intent: InsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		const deps = this.buildCompileDeps(options, model);
		const prepared = prepareBatchSelect('insert', intent, options, deps);
		this.assertDeclaredMutationReferences(
			intent.table,
			[
				...intent.columns,
				...(intent.returningItems?.map((item) => item.source) ??
					intent.returning ??
					[]),
			],
			options,
			model,
		);
		return guardCompiledQuery(
			compileInsertSelectImpl(intent, prepared, options, deps),
			'insert select',
		);
	}

	/**
	 * Compile an upsert-select intent (#1189): the insert-select statement with
	 * the ON CONFLICT clause `.values()` upserts compile.
	 */
	compileUpsertSelect(
		intent: UpsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		const deps = this.buildCompileDeps(options, model);
		const prepared = prepareBatchSelect('upsert', intent, options, deps);
		this.assertDeclaredMutationReferences(
			intent.table,
			[
				...intent.columns,
				...('columns' in intent.onConflict ? intent.onConflict.columns : []),
				...(intent.action.type === 'doUpdate'
					? Object.keys(intent.action.set ?? {})
					: []),
				...(intent.returningItems?.map((item) => item.source) ??
					intent.returning ??
					[]),
			],
			options,
			model,
		);
		return guardCompiledQuery(
			compileUpsertSelectImpl(intent, prepared, options, deps),
			'upsert select',
		);
	}

	/**
	 * Compile a recursive CTE plan to executable SQL.
	 * Supports adjacency-list and edge-table traversal modes.
	 */
	compileRecursive<T = unknown>(
		report: RecursivePlanReport,
		model: ModelIR,
		options?: CompileOptions,
	): CompiledQuery<T> {
		beginGuardCapture();
		const compileOptions: CompileOptions = { ...options, model };
		return guardCompiledQuery(
			compileRecursiveImpl<T>(
				report,
				model,
				compileOptions,
				this.buildCompileDeps(compileOptions, model),
			),
			'recursive query',
		);
	}

	/**
	 * Compile a CTE query backed by unnest() arrays (BATCH-001 Block 5).
	 *
	 * Strategy: compile CTE nodes to SQL fragments, compile outer query
	 * independently (parameters starting at $1), then renumber outer params
	 * to start after CTE params and prepend WITH clause.
	 */
	compileCteQuery<T = unknown>(
		intent: CteQueryIntent,
		options?: CompileOptions,
	): CompiledQuery<T> {
		beginGuardCapture();
		const model = this.requireCompileModel(options);
		return guardCompiledQuery(
			compileCteQueryImpl<T>(
				intent,
				options,
				this.buildCompileDeps(options, model),
			),
			'CTE query',
		);
	}

	/**
	 * Compile a set operation (UNION / INTERSECT / EXCEPT) to SQL.
	 */
	compileSetOperation<T = unknown>(
		intent: SetOperationIntent,
		model: ModelIR,
		options?: CompileOptions,
	): CompiledQuery<T> {
		beginGuardCapture();
		return guardCompiledQuery(
			this.compileSetOperationWithBindings<T>(intent, model, options),
			'set operation',
		);
	}

	private compileSetOperationWithBindings<T = unknown>(
		intent: SetOperationIntent,
		model: ModelIR,
		options?: CompileOptions,
		bindingNames?: BindingNameRegistry,
		bindingProjections?: NqlBindingProjectionRegistry,
	): CompiledQuery<T> {
		validateRecursiveSetOperation(intent, model, this.dialectCapabilities);
		const compileFn: SetOperationLeafCompiler = (query) => {
			const deps = withIssuedReadDeps(
				query,
				this.buildCompileDeps(options, model, bindingNames, bindingProjections),
			);
			const queryFromBinding = hasBindingName(bindingNames, query.from);
			const classifySource = sourceClassifier(bindingNames, deps.scope);
			const issued = issuedReadPlan(query, deps, options?.defaultFilters);
			const planReport =
				'report' in issued
					? issued.report
					: queryFromBinding
						? createPlanReportForQuery(
								query,
								deps.model,
								issued.filters,
								classifySource,
								bindingOf(query, deps),
							)
						: planInScope(
								query,
								deps.model,
								{
									...(issued.filters && {
										defaultFilters: issued.filters,
									}),
									dialectCapabilities:
										options?.dialectCapabilities ?? this.dialectCapabilities,
								},
								{
									classifySource,
									...includePlanningScope(deps),
								},
							);
			const compiled = compileSelectEnvelope(planReport, options, deps);
			return compiled;
		};
		const envelope = compileSetOperationEnvelopeImpl(intent, compileFn);
		return guardCompiledQuery(finalizeEnvelope<T>(envelope), 'set operation');
	}

	/**
	 * Create a dump for observability.
	 */
	createDump(plan: PlanReport, query: CompiledQuery, meta?: DumpMeta): Dump {
		const arrayInput = hasSuspectArrayInput(
			arrayInputSitesFor(query),
			parametersForExecution(query) ?? [],
		);
		return {
			plan,
			sql: query.sql,
			params: query.parameters,
			meta: {
				...(this.schemaName !== undefined && { schema: this.schemaName }),
				compiledAt: new Date(),
				...(arrayInput && { runtimeArrayInputCheck: true }),
				...meta,
			},
		};
	}

	// =========================================================================
	// ExecutingAdapter Methods
	// =========================================================================

	/**
	 * Execute a query and return all results.
	 * Map the returned positions to the public keys of the compiled result.
	 */
	async execute<T>(query: CompiledQuery<T>): Promise<T[]> {
		const result = await this.executeWithMeta(query);
		return result.rows as T[];
	}

	/**
	 * Return PostgreSQL's plan of a compiled query, through the same pool,
	 * client or transaction and parameter handling as `execute()`.
	 */
	async explain(
		query: CompiledQuery,
		options?: ExplainReadOptions,
	): Promise<unknown> {
		this.requireConnection('explain');
		const { analyze, format = 'text' } = options ?? {};
		if (format !== 'text' && format !== 'json')
			throw new Error("explain: the format is unknown. Pass 'text' or 'json'.");
		const guardedQuery = guardCompiledQuery(query, 'execute');
		const sites = statementProjectionFor(guardedQuery)?.arrayInput;
		const parameters = parametersForExecution(guardedQuery, sites);
		const json = format === 'json';
		const prefix = `EXPLAIN (ANALYZE ${analyze === true}, FORMAT ${json ? 'JSON' : 'TEXT'}) `;
		const arrayInput = arrayInputCheck(sites, parameters, prefix.length);
		const { rows } = await this.executeQueryProtectingOpenTransaction<string[]>(
			prefix + guardedQuery.sql,
			parameters,
			{
				positional: true,
				serverText: true,
				...(arrayInput !== undefined && { arrayInput }),
			},
		);
		if (rows.length === 0) throw new Error('PostgreSQL returned no plan.');
		const plan = rows.map(([line]) => line).join('\n');
		return json ? JSON.parse(plan) : plan;
	}

	/**
	 * Execute a query and return rows plus PostgreSQL result metadata.
	 * Map the returned positions to the public keys of the compiled result.
	 */
	async executeWithMeta(query: CompiledQuery): Promise<{
		readonly rows: readonly unknown[];
		readonly rowCount: number;
		readonly command?: string;
		readonly decodedJsonColumns?: DecodedJsonColumns;
	}> {
		this.requireConnection('execute');
		const guardedQuery = guardCompiledQuery(query, 'execute');
		const statementProjection = statementProjectionFor(guardedQuery);
		const projection = statementProjection?.projection;
		const privateSlots = cursorSlotsOf(guardedQuery);
		const cursorSlots = privateSlots?.length ? privateSlots : undefined;
		const matchInput = matchInputResultFor(guardedQuery);
		const producer = issuedValueMark(guardedQuery, NQL_BINDING_PRODUCER) as
			| NqlBindingProducer
			| undefined;
		const nqlArrayCapture =
			producer === undefined
				? undefined
				: nqlArrayCaptureQuery(
						guardedQuery,
						projection,
						producer,
						this.model,
						this.schemaName,
					);
		if (
			nqlArrayCapture !== undefined &&
			(matchInput !== undefined || cursorSlots !== undefined)
		)
			refuseNqlArrayCapture(
				nqlArrayCapture.producer,
				nqlArrayCapture.slots[0]!.key,
			);
		const parameters = parametersForExecution(
			guardedQuery,
			statementProjection?.arrayInput,
		);
		const arrayInput = arrayInputCheck(
			nqlArrayCapture === undefined
				? statementProjection?.arrayInput
				: nqlArrayCapture.arrayInput,
			parameters ?? [],
		);
		const receiveText = issuedValueMark(guardedQuery, SERVER_TEXT_ANSWER) as
			| ServerTextReceiver
			| undefined;
		if (receiveText !== undefined) {
			const answer = await this.executeQueryProtectingOpenTransaction<
				(string | null)[]
			>(guardedQuery.sql, parameters, {
				positional: true,
				serverText: true,
				...(arrayInput !== undefined && { arrayInput }),
				prepareEligible: !requiresUnnamedCompiledQuery(guardedQuery),
			});
			const { rowCount, command } = queryResultMetadata(answer);
			const { fields, rows } = answer;
			receiveText({ fields, rows, rowCount: rowCount ?? rows.length });
			return {
				rows: [],
				rowCount: rowCount ?? rows.length,
				...(command !== undefined && { command }),
			};
		}
		const result = await this.executeQueryProtectingOpenTransaction<unknown[]>(
			nqlArrayCapture?.sql ?? guardedQuery.sql,
			parameters,
			{
				positional: true,
				textResults: true,
				...(arrayInput !== undefined && { arrayInput }),
				...(nqlArrayCapture !== undefined && { nqlArrayCapture }),
				// The rows of a consumed binding go back to PostgreSQL as JSON.
				includes: jsonValuesOf(
					guardedQuery,
					producer === undefined ? projection : undefined,
					({ length }) =>
						cursorSlots === undefined
							? length
							: length - privateCursorWidth(cursorSlots),
				),
				// dbsp reads the private positions of these results itself, and
				// keeps the text of the rows that a later statement reads.
				...((cursorSlots !== undefined ||
					matchInput !== undefined ||
					producer !== undefined) && {
					deferParsers: true as const,
				}),
				prepareEligible:
					matchInput === undefined &&
					!requiresUnnamedCompiledQuery(guardedQuery),
			},
		);
		const metadata = queryResultMetadata(result);
		requireResultFields(result.fields);
		assertIncludesRead(result);
		// The compiler appends cursor targets after the public projection.
		// Only the public prefix participates in result decoding by label.
		const cursorStart =
			cursorSlots === undefined
				? result.fields.length
				: result.fields.length - privateCursorWidth(cursorSlots);
		if (
			cursorSlots?.some(
				(slot, index) =>
					result.fields[cursorStart + index]?.name !== slot.output,
			)
		) {
			markCompletedStatementError(
				new Error('the result description lacks the compiled cursor positions'),
			);
		}
		const fields =
			matchInput === undefined
				? cursorSlots === undefined
					? result.fields
					: result.fields.slice(0, cursorStart)
				: result.fields.slice(2);
		const arrayObservation =
			nqlArrayCapture === undefined
				? undefined
				: capturedNqlArrayResults.get(result);
		const arrayRows =
			arrayObservation && 'rows' in arrayObservation
				? arrayObservation.rows
				: undefined;
		if (
			nqlArrayCapture !== undefined &&
			arrayRows?.length !== result.rows.length
		)
			refuseNqlArrayCapture(
				nqlArrayCapture.producer,
				arrayObservation && 'missingKey' in arrayObservation
					? arrayObservation.missingKey
					: nqlArrayCapture.slots[0]!.key,
				arrayObservation && 'missingKey' in arrayObservation
					? arrayObservation.reason
					: undefined,
			);
		const slots = bindResultProjection(projection, fields);
		const resultPositions =
			nqlArrayCapture === undefined
				? undefined
				: uniqueNqlFieldPositions(slots, (slot) => slot.key);
		const arraySlots = nqlArrayCapture?.slots.map(({ key }) => {
			const index = resultPositions?.get(key);
			const field = index === undefined ? undefined : fields[index];
			if (
				field === undefined ||
				!Number.isInteger(field.dataTypeID) ||
				field.dataTypeID <= 0
			)
				return refuseNqlArrayCapture(nqlArrayCapture.producer, key);
			return { key, typeOid: field.dataTypeID };
		});
		const deferredParsers = deferredResultParsers.get(result);
		const parseRow = (row: unknown[], offset = 0): void => {
			if (deferredParsers === undefined) return;
			try {
				parseDeferredRow(row, slots, deferredParsers, offset);
			} catch (error) {
				markCompletedStatementError(error);
			}
		};
		// A checked batch update without RETURNING selects an empty list, one
		// row per updated row: those rows carry no data, only the count.
		let rows: readonly unknown[];
		let rowCount = metadata.rowCount ?? 0;
		if (matchInput !== undefined) {
			if (
				result.fields[0]?.name !== matchInput.ordinal ||
				result.fields[1]?.name !== matchInput.presence
			)
				throw new Error(
					'returning({ matchInput }): missing ordinal or presence position',
				);
			for (const row of result.rows)
				requireResultRowWidth(row, result.fields.length);
			const aligned = decodeMatchInput(result.rows, matchInput);
			rows = aligned.rows.map((row) => {
				if (row === null) return null;
				parseRow(row, 2);
				return materializeExecutedResultRow(row, slots);
			});
			rowCount = aligned.rowCount;
		} else {
			const textColumns: ReturnedTextColumns | undefined =
				producer === undefined
					? undefined
					: new Map(
							slots.map(({ key }, index) => [
								key,
								{ index, typeOid: fields[index]!.dataTypeID },
							]),
						);
			rows = returnsRowsWithoutData(guardedQuery)
				? []
				: result.rows.map((row, index) => {
						if (cursorSlots === undefined) {
							// The parsers replace each text of the row by its value.
							const text: ReturnedRowText | undefined =
								textColumns === undefined
									? undefined
									: { columns: textColumns, cells: [...row] };
							if (text !== undefined) parseRow(row);
							const data = materializeExecutedResultRow(row, slots);
							if (text !== undefined)
								issueValue(data, NQL_BINDING_ROW_TEXT, text);
							if (arraySlots !== undefined && arrayRows !== undefined) {
								const cells = new Map<string, ReturnedArrayCell>();
								for (const [
									position,
									{ key, typeOid },
								] of arraySlots.entries()) {
									const evidence = arrayRows[index]?.[position];
									if (evidence === undefined)
										return refuseNqlArrayCapture(
											nqlArrayCapture!.producer,
											key,
										);
									cells.set(key, { typeOid, ...evidence });
								}
								issueValue(data, NQL_BINDING_ARRAY_CELLS, cells);
							}
							return data;
						}
						requireResultRowWidth(row, result.fields.length);
						parseRow(row);
						const data = materializeExecutedResultRow(
							row.slice(0, cursorStart),
							slots,
						);
						recordCursorCells(
							data,
							row.slice(cursorStart, cursorStart + cursorSlots.length),
						);
						return data;
					});
		}
		normalizeOpenLocalJsonPayloads(rows, guardedQuery.hydrationPlan);
		normalizeOpenLocalFlatPayloads(rows, slots);
		return {
			rows,
			rowCount,
			...(nqlArrayCapture?.mutationCommand !== undefined
				? { command: nqlArrayCapture.mutationCommand }
				: metadata.command !== undefined
					? { command: metadata.command }
					: {}),
			decodedJsonColumns: resultJsonColumns(slots, fields),
		};
	}

	/**
	 * Execute a query and return the first result or null.
	 */
	async executeOne<T>(query: CompiledQuery<T>): Promise<T | null> {
		requireMatchInputArrayTerminal(query);
		const results = await this.execute<T>(query);
		return results[0] ?? null;
	}

	/**
	 * Execute a query and return the first result or throw.
	 */
	async executeOneOrThrow<T>(query: CompiledQuery<T>): Promise<T> {
		const result = await this.executeOne<T>(query);
		if (result === null) {
			throw new Error('No results found');
		}
		return result;
	}

	// =========================================================================
	// StreamingAdapter Methods
	// =========================================================================

	/**
	 * Stream query results as an async iterable iterator.
	 * Uses PostgreSQL cursors for efficient streaming.
	 *
	 * Note: The cursor must be used within a transaction. If not already
	 * in a transaction, this method wraps the streaming in one.
	 *
	 * @param query - Compiled query to stream
	 * @param options - Stream options (chunkSize)
	 * @returns AsyncIterableIterator that yields rows one by one
	 */
	stream<T>(
		query: CompiledQuery<T>,
		options?: AdapterStreamOptions,
	): AsyncIterableIterator<T> {
		const guardedQuery = guardCompiledQuery(query, 'stream');
		requireMatchInputArrayTerminal(guardedQuery);
		const statementProjection = statementProjectionFor(guardedQuery);
		const projection = statementProjection?.projection;
		const arrayInput = statementProjection?.arrayInput;
		return this.streamCursor<T>(
			guardedQuery.sql,
			parametersForExecution(guardedQuery, arrayInput),
			options,
			{
				positional: true,
				...(arrayInput !== undefined && { arrayInput }),
				includes: jsonValuesOf(guardedQuery, projection),
				read: (result: QueryResult<unknown[]>) => {
					const { fields, rows } = result;
					assertIncludesRead(result);
					const slots = bindResultProjection(projection, fields);
					const values = rows.map(
						(row) => materializeExecutedResultRow(row, slots) as T,
					);
					normalizeOpenLocalJsonPayloads(values, guardedQuery.hydrationPlan);
					normalizeOpenLocalFlatPayloads(values, slots);
					return values;
				},
			},
			'stream',
		);
	}

	/** Stream raw SQL directly using the same cursor machinery as stream(). */
	streamRaw<T = unknown>(
		sql: string,
		parameters: readonly unknown[] = [],
		options?: AdapterStreamOptions,
	): AsyncIterableIterator<T> {
		return this.streamCursor<T>(
			sql,
			parameters,
			options,
			{ read: ({ rows }) => rows as T[] },
			'streamRaw',
		);
	}

	private streamCursor<T>(
		sql: string,
		parameters: readonly unknown[],
		options: AdapterStreamOptions | undefined,
		mapRows: StreamRowMapper<T>,
		operation: 'stream' | 'streamRaw',
	): AsyncIterableIterator<T> {
		const chunkSize = options?.chunkSize ?? 100;
		if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
			throw new Error(
				`Invalid stream chunkSize: ${chunkSize}. Must be a positive integer.`,
			);
		}
		const resolvedOptions = resolveTransactionBeginOptions(options);
		const adapter = this;

		// Use a wrapper to create the async generator
		async function* streamGenerator(): AsyncIterableIterator<T> {
			adapter.requireConnection(operation);
			if (adapter.client) {
				const refusal = adapter.openTransferRefusal();
				if (refusal !== undefined) throw refusal;
				if (!adapter.managedTransactions) {
					throw new Error(
						'stream() requires a PostgreSQL transaction because cursors do not survive outside one. ' +
							'This adapter uses a borrowed PoolClient; pass managedTransactions: true ' +
							'to let dbsp open a transaction or savepoint for the stream.',
					);
				}
				const { client } = adapter;
				const cursor = {
					scope:
						adapter.scopeToken &&
						adapter.findClientScope(client, adapter.scopeToken),
				};
				const cursors = openCursors.get(client) ?? new Set();
				openCursors.set(client, cursors.add(cursor));
				try {
					yield* adapter.streamWithManagedClient<T>(
						client,
						sql,
						parameters,
						chunkSize,
						mapRows,
						resolvedOptions,
					);
				} finally {
					cursors.delete(cursor);
				}
				return;
			}

			// Otherwise, acquire a client and create a transaction
			const pool = adapter.requireConnection(operation) as Pool;
			const client = await connectPgCheckout(pool);
			let begun = false;
			let committed = false;
			let streamFailed = false;
			let releaseScope: (() => void) | undefined;
			let scopeToken: DbspScopeToken | undefined;
			let scopeState: DbspScopeState | undefined;
			let releaseError: Error | boolean | undefined;
			let cleanupErrorToThrow: unknown;
			let streamRolledBackBeforeClose = false;
			try {
				scopeToken = createScopeToken();
				scopeState = createScopeState();
				releaseScope = adapter.enterTransactionScope(
					client,
					scopeToken,
					scopeState,
				);
				await adapter.executeScopeBoundaryStatement(
					client,
					scopeToken,
					scopeState,
					transactionBeginSql(resolvedOptions),
				);
				begun = true;
				await adapter.applyTransactionTimeouts(
					client,
					scopeToken,
					scopeState,
					resolvedOptions,
				);
				scopeState.streamFailureRecovery = async () => {
					await adapter.rollbackTransactionIfOpen(
						client,
						scopeToken,
						scopeState,
					);
					streamRolledBackBeforeClose = true;
				};
				yield* adapter.streamWithClient<T>(
					client,
					sql,
					parameters,
					chunkSize,
					mapRows,
					scopeToken,
					scopeState.streamFailureRecovery,
				);
				adapter.closeScopeAndAssertChildren(scopeState);
				await adapter.drainScopeWork(scopeState);
				adapter.throwIfScopePoisoned(scopeState);
				const commitResult = await adapter.executeScopeBoundaryStatement(
					client,
					scopeToken,
					scopeState,
					'COMMIT',
				);
				committed = true;
				adapter.assertCommitSucceeded(commitResult);
			} catch (error) {
				let transactionError = error;
				try {
					adapter.closeScopeAndAssertChildren(scopeState);
				} catch (scopeError) {
					transactionError = scopeError;
				}
				transactionError = transactionTimeoutErrorOrOriginal(
					transactionError,
					resolvedOptions,
				);
				streamFailed = true;
				if (begun && !committed && !streamRolledBackBeforeClose) {
					try {
						await adapter.rollbackTransactionIfOpen(
							client,
							scopeToken,
							scopeState,
						);
					} catch (rollbackErr) {
						releaseError = rollbackErr instanceof Error ? rollbackErr : true;
						if (lostPgCheckout(client)) throw transactionError;
						throw createCleanupFailureError(
							'PostgreSQL stream cleanup failed: ROLLBACK failed after the stream failed',
							transactionError,
							rollbackErr,
						);
					}
				}
				throw transactionError;
			} finally {
				// On early break, yield* returns without reaching COMMIT.
				// ROLLBACK the open transaction to avoid leaking it to the pool.
				if (
					begun &&
					!committed &&
					!streamFailed &&
					!streamRolledBackBeforeClose
				) {
					adapter.closeScope(scopeState);
					try {
						await adapter.rollbackTransactionIfOpen(
							client,
							scopeToken,
							scopeState,
						);
					} catch (rollbackErr) {
						releaseError = rollbackErr instanceof Error ? rollbackErr : true;
						cleanupErrorToThrow =
							lostPgCheckout(client) ??
							createCleanupOnlyError(
								'PostgreSQL stream cleanup failed: ROLLBACK failed after the stream was closed early',
								rollbackErr,
							);
					}
				}
				releaseScope?.();
				adapter.releaseClient(client, releaseError);
				if (cleanupErrorToThrow !== undefined) {
					raise(cleanupErrorToThrow);
				}
			}
		}

		return streamGenerator();
	}

	/**
	 * Internal: Stream with an existing client using cursors.
	 */
	/** Runs one cursor statement under the stream's own limits, if it has any. */
	private async executeStreamStatement(
		limits: ResolvedPgsqlTransactionBeginOptions | undefined,
		client: PoolClient,
		sql: string,
		parameters: readonly unknown[] | undefined,
		options: StatementExecutionOptions,
	): Promise<QueryResult> {
		const scopeToken = options.allowedScopeToken ?? this.scopeToken;
		const scope = this.findClientScope(client, scopeToken);
		if (limits === undefined || limits.timeoutStatements.length === 0 || !scope)
			return this.executeConnectionStatement(client, sql, parameters, options);

		this.assertCanUseClient(client, scopeToken);
		const run = (
			text: string,
			values?: readonly unknown[],
			statementOptions: StatementExecutionOptions = {},
		) =>
			this.executeConnectionStatementUnlocked(
				client,
				text,
				values,
				{ ...statementOptions, allowClosingScope: true },
				scopeToken,
			);
		// One lock for the group: no other query of dbsp runs under these limits.
		return this.runWithScopeStatementLock(scope.state, async () => {
			const previous: string[] = [];
			for (const { parameter } of limits.timeoutStatements) {
				const shown = await run(`SHOW ${parameter}`, undefined, SERVER_TEXT);
				// statement_timeout is set last and restored first.
				previous.unshift(
					setLocalTransactionTimeoutSql(parameter, shownSetting(shown)),
				);
			}
			try {
				for (const limit of limits.timeoutStatements) await run(limit.sql);
				const result = await run(sql, parameters, options);
				for (const statement of previous) await run(statement);
				return result;
			} catch (error) {
				// The rollback that must follow also restores the limits.
				throw transactionTimeoutErrorOrOriginal(error, limits);
			}
		});
	}

	private async *streamWithClient<T>(
		client: PoolClient,
		sql: string,
		parameters: readonly unknown[],
		chunkSize: number,
		mapRows: StreamRowMapper<T>,
		allowedScopeToken?: DbspScopeToken,
		recoverFromFetchFailure?: () => Promise<void>,
		limits?: ResolvedPgsqlTransactionBeginOptions,
	): AsyncIterableIterator<T> {
		// Generate unique cursor name
		const cursorName = generateCursorName();
		const scope = this.findClientScope(
			client,
			allowedScopeToken ?? this.scopeToken,
		)?.state;

		// Declare cursor
		const declaration = `DECLARE ${cursorName} NO SCROLL CURSOR FOR `;
		const arrayInput = arrayInputCheck(
			mapRows.arrayInput,
			parameters,
			declaration.length,
		);
		await this.executeStreamStatement(
			limits,
			client,
			declaration + sql,
			parameters as unknown[],
			{
				...(allowedScopeToken !== undefined && { allowedScopeToken }),
				...(arrayInput !== undefined && { arrayInput }),
			},
		);

		let streamError: unknown;
		let fetching = false;
		try {
			// Fetch in batches
			while (true) {
				fetching = true;
				const result = await this.executeStreamStatement(
					limits,
					client,
					`FETCH FORWARD ${chunkSize} FROM ${cursorName}`,
					undefined,
					{
						...(allowedScopeToken !== undefined && { allowedScopeToken }),
						...(mapRows.positional && { positional: true }),
						includes: mapRows.includes,
					},
				);
				fetching = false;

				const transformedRows = mapRows.read(result);
				for (const row of transformedRows) {
					yield row as T;
				}

				// If we got fewer rows than batch size, we're done
				if (result.rows.length < chunkSize) {
					break;
				}
			}
		} catch (error) {
			streamError = error;
			throw error;
		} finally {
			// Rolling back the transaction or savepoint also closes its cursor.
			// A conversion error after a successful FETCH still needs an explicit CLOSE.
			if (
				fetching &&
				streamError !== undefined &&
				recoverFromFetchFailure !== undefined &&
				!scope?.streamRecoveryStarted
			) {
				// Mark the scope before queuing rollback so another cursor cannot
				// queue CLOSE behind it. The owning scope handles rollback failures.
				if (scope !== undefined) scope.streamRecoveryStarted = true;
				try {
					await recoverFromFetchFailure();
				} catch (cleanupErr) {
					// PostgreSQL rolled back when the session ended.
					if (!lostPgCheckout(client))
						raise(
							createCleanupFailureError(
								'PostgreSQL stream cleanup failed: rollback failed after FETCH failed',
								streamError,
								cleanupErr,
							),
						);
				}
			} else if (!scope?.streamRecoveryStarted) {
				try {
					await this.executeConnectionStatement(
						client,
						`CLOSE ${cursorName}`,
						undefined,
						{
							...(allowedScopeToken !== undefined && { allowedScopeToken }),
							allowPoisonedScope: true,
						},
					);
				} catch (cleanupErr) {
					const lost = lostPgCheckout(client);
					if (lost) raise(streamError ?? lost);
					if (streamError !== undefined) {
						raise(addCleanupErrorToOriginal(streamError, cleanupErr));
					}
					raise(
						createCleanupOnlyError(
							'PostgreSQL stream cleanup failed: CLOSE cursor failed',
							cleanupErr,
						),
					);
				}
			}
		}
	}

	private async *streamWithManagedClient<T>(
		client: PoolClient,
		sql: string,
		parameters: readonly unknown[],
		chunkSize: number,
		mapRows: StreamRowMapper<T>,
		options: ResolvedPgsqlTransactionBeginOptions,
	): AsyncIterableIterator<T> {
		if (this.adapterManagedPinnedConnection) {
			this.assertCanUseClient(client, this.scopeToken);
			yield* this.streamWithClientTransaction<T>(
				client,
				sql,
				parameters,
				chunkSize,
				mapRows,
				options,
			);
			return;
		}
		if (this.adapterManagedTransaction) {
			this.assertCanUseClient(client, this.scopeToken);
			for (const option of ['isolationLevel', 'readOnly'] as const) {
				if (options[option] !== undefined)
					throw new PgTransactionOptionsError(
						`The stream option ${option} applies to a whole transaction, and this stream runs inside transaction(). Set ${option} on the top-level transaction.`,
					);
			}
			// No savepoint: the caller can use the transaction between two rows.
			yield* this.streamWithClient<T>(
				client,
				sql,
				parameters,
				chunkSize,
				mapRows,
				this.scopeToken,
				this.scopeState?.streamFailureRecovery,
				options,
			);
			return;
		}
		yield* this.streamWithManagedClientSavepointScope<T>(
			client,
			sql,
			parameters,
			chunkSize,
			mapRows,
			options,
		);
	}

	private async *streamWithManagedClientSavepointScope<T>(
		client: PoolClient,
		sql: string,
		parameters: readonly unknown[],
		chunkSize: number,
		mapRows: StreamRowMapper<T>,
		options: ResolvedPgsqlTransactionBeginOptions,
	): AsyncIterableIterator<T> {
		const savepointName = nextSavepointName();
		const scopeToken = this.scopeToken ?? createScopeToken();
		const scopeState = this.scopeState ?? createScopeState();
		const releaseScope = this.enterSavepointScope(
			client,
			scopeToken,
			scopeState,
			'statement',
		);
		try {
			await this.executeConnectionStatement(
				client,
				`SAVEPOINT ${savepointName}`,
				undefined,
				{
					allowedScopeToken: scopeToken,
					inspectTransactionControl: false,
				},
			);
		} catch (error) {
			releaseScope();
			if (isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION)) {
				yield* this.streamWithClientTransaction(
					client,
					sql,
					parameters,
					chunkSize,
					mapRows,
					options,
				);
				return;
			}
			throw error;
		}

		let completed = false;
		let streamError: unknown;
		let timeoutSnapshot: PgsqlTransactionTimeoutSnapshot = [];
		let savepointRolledBackBeforeClose = false;
		const recoverStreamFailure = async () => {
			const rolledBack = await this.rollbackSavepoint(
				client,
				savepointName,
				scopeToken,
				scopeState,
			);
			savepointRolledBackBeforeClose ||= rolledBack;
		};
		try {
			assertTopLevelOnlyTransactionOptionsAreAbsent(options);
			timeoutSnapshot = await this.captureAndApplySavepointTimeouts(
				client,
				scopeToken,
				scopeState,
				options,
			);
			yield* this.streamWithClient<T>(
				client,
				sql,
				parameters,
				chunkSize,
				mapRows,
				scopeToken,
				recoverStreamFailure,
			);
			completed = true;
		} catch (error) {
			streamError = transactionTimeoutErrorOrOriginal(error, options);
			throw streamError;
		} finally {
			try {
				this.closeScope(scopeState);
				if (completed) {
					this.assertScopeChildrenSettled(scopeState);
					await this.drainScopeWork(scopeState);
					this.throwIfScopePoisoned(scopeState);
					try {
						await this.restoreSavepointTimeouts(
							client,
							scopeToken,
							scopeState,
							timeoutSnapshot,
						);
					} catch (restoreErr) {
						raise(
							await this.rollbackSavepointAfterReleaseFailure(
								client,
								savepointName,
								scopeToken,
								scopeState,
								restoreErr,
								'PostgreSQL stream cleanup failed: timeout restore failed before RELEASE SAVEPOINT after the stream completed',
							),
						);
					}
					try {
						await this.executeScopeBoundaryStatement(
							client,
							scopeToken,
							scopeState,
							`RELEASE SAVEPOINT ${savepointName}`,
							{
								allowAncestorScopeToken: true,
							},
						);
					} catch (releaseErr) {
						raise(
							await this.rollbackSavepointAfterReleaseFailure(
								client,
								savepointName,
								scopeToken,
								scopeState,
								releaseErr,
								'PostgreSQL stream cleanup failed: RELEASE SAVEPOINT failed after the stream completed',
							),
						);
					}
				} else {
					try {
						if (savepointRolledBackBeforeClose) {
							await this.releaseSavepoint(
								client,
								savepointName,
								scopeToken,
								scopeState,
							);
						} else {
							await this.rollbackAndReleaseSavepoint(
								client,
								savepointName,
								scopeToken,
								scopeState,
							);
						}
					} catch (cleanupErr) {
						if (streamError !== undefined) {
							raise(
								createCleanupFailureError(
									'PostgreSQL stream cleanup failed: savepoint cleanup failed after the stream failed',
									streamError,
									cleanupErr,
								),
							);
						}
						raise(
							createCleanupOnlyError(
								'PostgreSQL stream cleanup failed: savepoint cleanup failed after the stream was closed early',
								cleanupErr,
							),
						);
					}
				}
			} finally {
				releaseScope();
			}
		}
	}

	private async *streamWithClientTransaction<T>(
		client: PoolClient,
		sql: string,
		parameters: readonly unknown[],
		chunkSize: number,
		mapRows: StreamRowMapper<T>,
		options: ResolvedPgsqlTransactionBeginOptions,
	): AsyncIterableIterator<T> {
		let begun = false;
		let committed = false;
		let streamFailed = false;
		let cleanupErrorToThrow: unknown;
		let releaseScope: (() => void) | undefined;
		let scopeToken: DbspScopeToken | undefined;
		let scopeState: DbspScopeState | undefined;
		let streamRolledBackBeforeClose = false;
		try {
			scopeToken = createScopeToken();
			scopeState = createScopeState(this.scopeState?.statementLock);
			releaseScope = this.enterTransactionScope(client, scopeToken, scopeState);
			await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				transactionBeginSql(options),
			);
			begun = true;
			await this.applyTransactionTimeouts(
				client,
				scopeToken,
				scopeState,
				options,
			);
			scopeState.streamFailureRecovery = async () => {
				await this.rollbackTransactionIfOpen(client, scopeToken, scopeState);
				streamRolledBackBeforeClose = true;
			};
			yield* this.streamWithClient<T>(
				client,
				sql,
				parameters,
				chunkSize,
				mapRows,
				scopeToken,
				scopeState.streamFailureRecovery,
			);
			this.closeScopeAndAssertChildren(scopeState);
			await this.drainScopeWork(scopeState);
			this.throwIfScopePoisoned(scopeState);
			const commitResult = await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				'COMMIT',
			);
			committed = true;
			this.assertCommitSucceeded(commitResult);
		} catch (error) {
			let transactionError = error;
			try {
				this.closeScopeAndAssertChildren(scopeState);
			} catch (scopeError) {
				transactionError = scopeError;
			}
			transactionError = transactionTimeoutErrorOrOriginal(
				transactionError,
				options,
			);
			streamFailed = true;
			if (begun && !committed && !streamRolledBackBeforeClose) {
				try {
					await this.rollbackTransactionIfOpen(client, scopeToken, scopeState);
				} catch (rollbackErr) {
					if (lostPgCheckout(client)) throw transactionError;
					throw createCleanupFailureError(
						'PostgreSQL stream cleanup failed: ROLLBACK failed after the stream failed',
						transactionError,
						rollbackErr,
					);
				}
			}
			throw transactionError;
		} finally {
			if (
				begun &&
				!committed &&
				!streamFailed &&
				!streamRolledBackBeforeClose
			) {
				this.closeScope(scopeState);
				try {
					await this.rollbackTransactionIfOpen(client, scopeToken, scopeState);
				} catch (rollbackErr) {
					cleanupErrorToThrow =
						lostPgCheckout(client) ??
						createCleanupOnlyError(
							'PostgreSQL stream cleanup failed: ROLLBACK failed after the stream was closed early',
							rollbackErr,
						);
				}
			}
			releaseScope?.();
			if (cleanupErrorToThrow !== undefined) {
				raise(cleanupErrorToThrow);
			}
		}
	}

	// =========================================================================
	// IntrospectingAdapter Methods
	// =========================================================================

	/**
	 * Introspect the database schema and return a ModelIR.
	 *
	 * Uses the explicit schema, then the adapter's configured schema, then the
	 * current schema. For ambient introspection on a borrowed client, the caller
	 * must maintain backend affinity. Open a transaction when using a
	 * transaction-mode pooler.
	 * On a pinned adapter, await each introspection before starting another.
	 * Await ambient introspection before issuing other statements on that adapter.
	 * The literal `pg_temp` alias throws synchronously. If an earlier introspection's
	 * transaction is still active when the pinned callback exits, the callback
	 * reports the unawaited transaction error.
	 *
	 * @param options - Optional introspection options (schema, include/exclude filters)
	 * @returns IntrospectedModelIR with tables, relations, and hierarchy metadata
	 *
	 * @example
	 * ```typescript
	 * const model = await adapter.introspect();
	 * const model = await adapter.introspect({ schema: 'tenant_1' });
	 * const model = await adapter.introspect({ exclude: ['_prisma*'] });
	 * ```
	 */
	introspect(options?: IntrospectionOptions): Promise<IntrospectedModelIR> {
		const catalogExecutor = (adapter: PgAdapter<DB>) => {
			adapter.requireConnection('introspect');
			return {
				// The brand says this executor already carries the savepoint protection
				// the connection's ownership calls for. A bare PoolClient cannot get here.
				dbspProtectedCatalogExecutor: true as const,
				query: <T extends QueryResultRow = QueryResultRow>(
					sql: string,
					parameters?: readonly unknown[],
				) => adapter.executeQueryProtectingOpenTransaction<T>(sql, parameters),
				sequentialCatalogReads: adapter.client !== undefined,
			};
		};
		const pinnedClient = this.adapterManagedPinnedConnection
			? this.client
			: undefined;
		let executor: ReturnType<typeof catalogExecutor>;
		try {
			executor = catalogExecutor(this);
		} catch (error) {
			return Promise.reject(error);
		}
		return introspectDb(
			executor,
			options,
			options?.schema ?? this.schemaName,
			this.pool,
			pinnedClient
				? {
						client: pinnedClient,
						inReadOnlyTransaction: async (read) => {
							let entered = false;
							try {
								return await this.transaction(
									(adapter) => {
										entered = true;
										return read(catalogExecutor(adapter as PgAdapter<DB>));
									},
									{ readOnly: true },
								);
							} catch (error) {
								const scope = this.currentClientScope(pinnedClient);
								// BEGIN can reach PostgreSQL before the client times out.
								// A failed cleanup can also leave the transaction open.
								if (
									scope?.kind === 'pinned-connection' &&
									scope.token === this.scopeToken &&
									(!entered || cleanupReleaseReason(error) !== undefined)
								) {
									try {
										await pinnedClient.end();
									} catch (endError) {
										throw createCleanupFailureError(
											'PostgreSQL introspection could not retire its pinned connection',
											error,
											endError,
										);
									}
								}
								throw error;
							}
						},
					}
				: undefined,
		);
	}

	// =========================================================================
	// TransactionalAdapter Methods
	// =========================================================================

	/**
	 * Acquire an exclusive session-level PostgreSQL advisory lock for the callback.
	 *
	 * The lock, callback, and unlock run on one `withPinnedConnection()` adapter.
	 * dbsp performs one PostgreSQL acquire and one matching unlock per call. It
	 * does not track reentrant depth in v1; PostgreSQL's session-level stacking
	 * still applies when callers deliberately nest on the same pinned adapter.
	 */
	withAdvisoryLock<T>(
		key: PgAdvisoryLockKey,
		fn: (locked: Adapter<DB>) => Promise<T>,
	): Promise<T>;
	withAdvisoryLock<T>(
		key: PgAdvisoryLockKey,
		fn: (locked: Adapter<DB>) => Promise<T>,
		options: { readonly wait?: 'block'; readonly signal?: AbortSignal },
	): Promise<T>;
	withAdvisoryLock<T>(
		key: PgAdvisoryLockKey,
		fn: (locked: Adapter<DB>) => Promise<T>,
		options: { readonly wait: 'try'; readonly signal?: AbortSignal },
	): Promise<PgAdvisoryLockResult<T>>;
	withAdvisoryLock<T>(
		key: PgAdvisoryLockKey,
		fn: (locked: Adapter<DB>) => Promise<T>,
		options?: {
			readonly wait?: 'block' | 'try';
			readonly signal?: AbortSignal;
		},
	): Promise<T | PgAdvisoryLockResult<T>>;
	withAdvisoryLock<T>(
		key: PgAdvisoryLockKey,
		fn: (locked: Adapter<DB>) => Promise<T>,
		options?: {
			readonly wait?: 'block' | 'try';
			readonly signal?: AbortSignal;
		},
	): Promise<T | PgAdvisoryLockResult<T>> {
		const lockKey = resolvePgAdvisoryLockKey(key);
		const wait = resolvePgAdvisoryLockWait(options?.wait);
		const pinnedOptions =
			options?.signal === undefined ? undefined : { signal: options.signal };

		return this.withPinnedConnection(async (locked) => {
			const pgLocked = locked as PgAdapter<DB>;
			let acquired = false;
			let grantUnknown = false;
			let hasOriginalError = false;
			let hasResult = false;
			let originalError: unknown;
			let result: T | PgAdvisoryLockResult<T> | undefined;

			try {
				if (wait === 'try') {
					const rows = await pgLocked.executeRaw<{ acquired: boolean }>(
						lockKey.tryLockSql,
						lockKey.parameters,
					);
					const answer: unknown = rows[0]?.acquired;
					// PostgreSQL may have granted the lock: it is released below.
					grantUnknown = typeof answer !== 'boolean';
					if (!requireServerBoolean(answer, 'pg_try_advisory_lock')) {
						result = { acquired: false };
						hasResult = true;
					} else {
						acquired = true;
						const value = await fn(locked);
						result = { acquired: true, value };
						hasResult = true;
					}
				} else {
					await pgLocked.executeRaw(lockKey.lockSql, lockKey.parameters);
					acquired = true;
					result = await fn(locked);
					hasResult = true;
				}
			} catch (error) {
				hasOriginalError = true;
				originalError = error;
			}

			const notAwaited = await pgLocked.endOpenTransfer();
			if (notAwaited !== undefined && !hasOriginalError) {
				hasOriginalError = true;
				originalError = notAwaited;
			}
			if (acquired || grantUnknown) {
				try {
					if (grantUnknown)
						await pgLocked.executeRaw(lockKey.unlockSql, lockKey.parameters);
					else await this.unlockAdvisoryLock(pgLocked, lockKey);
				} catch (cleanupError) {
					const lost = pgLocked.client && lostPgCheckout(pgLocked.client);
					if (lost) {
						if (hasOriginalError) throw originalError;
						// Another session may have held the lock while the callback ran.
						throw new Error(ADVISORY_LOCK_LOST_MESSAGE, { cause: lost.cause });
					}
					if (hasOriginalError) {
						throw createCleanupFailureError(
							`PostgreSQL advisory lock cleanup failed: pg_advisory_unlock failed after the advisory lock body failed; ${ADVISORY_LOCK_CLEANUP_OWNERSHIP_MESSAGE}`,
							originalError,
							cleanupError,
						);
					}
					throw createCleanupOnlyError(
						`PostgreSQL advisory lock cleanup failed: pg_advisory_unlock failed after the advisory lock body returned; ${ADVISORY_LOCK_CLEANUP_OWNERSHIP_MESSAGE}`,
						cleanupError,
					);
				}
			}

			if (hasOriginalError) {
				throw originalError;
			}
			if (!hasResult) {
				throw new Error('PostgreSQL advisory lock callback did not settle.');
			}
			return result as T | PgAdvisoryLockResult<T>;
		}, pinnedOptions);
	}

	private async unlockAdvisoryLock(
		locked: PgAdapter<DB>,
		lockKey: ResolvedPgAdvisoryLockKey,
	): Promise<void> {
		const rows = await locked.executeRaw<{ unlocked: boolean }>(
			lockKey.unlockSql,
			lockKey.parameters,
		);
		if (!requireServerBoolean(rows[0]?.unlocked, 'pg_advisory_unlock')) {
			throw new Error(
				`pg_advisory_unlock returned false for ${lockKey.description}; the session did not hold the lock. Pool-owned connections are destroyed before reuse, but borrowed connections remain caller-owned.`,
			);
		}
	}

	withPinnedConnection<T>(
		fn: (adapter: Adapter<DB>) => Promise<T>,
		options?: PinnedConnectionOptions,
	): Promise<T> {
		if (this.client) {
			if (options?.signal !== undefined) {
				return Promise.reject(
					new PgTransactionOptionsError(
						BORROWED_PINNED_CONNECTION_ABORT_SIGNAL_MESSAGE,
					),
				);
			}
			if (this.scopeToken !== undefined && !this.adapterManagedScopeIsLive()) {
				return Promise.reject(new Error(this.managedScopeEndedMessage()));
			}
			const refusal = this.openTransferRefusal();
			if (refusal !== undefined) return Promise.reject(refusal);
			const client = this.client;
			const childObserver = this.createChildTransactionObserver();
			return this.observeChildTransaction(
				(async () => {
					let scopeFailure: DbspScopeFailure | undefined;
					try {
						pinnedCallbacks.set(client, (pinnedCallbacks.get(client) ?? 0) + 1);
						const result = await fn(this as unknown as Adapter<DB>);
						const notAwaited = await this.endOpenTransfer();
						if (notAwaited !== undefined) throw notAwaited;
						return result;
					} catch (error) {
						await this.endOpenTransfer();
						scopeFailure = { error };
						throw error;
					} finally {
						pinnedCallbacks.set(client, (pinnedCallbacks.get(client) ?? 1) - 1);
						childObserver?.release(scopeFailure);
					}
				})(),
				childObserver,
			);
		}

		let pool: Pool;
		try {
			pool = this.requireConnection('withPinnedConnection') as Pool;
		} catch (error) {
			return Promise.reject(error);
		}

		return (async () => {
			const signal = options?.signal;
			if (signal?.aborted) {
				throw new PgPinnedConnectionAbortSignalError();
			}
			const client = await this.connectUnlessAborted(
				pool,
				signal,
				() => new PgPinnedConnectionAbortSignalError(),
			);
			let released = false;
			const releaseOnce = (reason?: Error | boolean): void => {
				if (released) return;
				released = true;
				this.releaseClient(client, reason);
			};
			const abortErr =
				signal === undefined
					? undefined
					: new PgPinnedConnectionAbortSignalError();
			if (signal?.aborted) {
				releaseOnce();
				throw abortErr;
			}

			let callbackSettled = false;
			let onAbort: (() => void) | undefined;
			const removeAbortListener = (): void => {
				if (signal === undefined || onAbort === undefined) return;
				signal.removeEventListener('abort', onAbort);
				onAbort = undefined;
			};
			const abortPromise =
				signal === undefined || abortErr === undefined
					? undefined
					: new Promise<never>((_, reject) => {
							onAbort = () => {
								if (callbackSettled) return;
								try {
									releaseOnce(abortErr);
								} catch {
									// abort() must never throw out of the caller's stack.
								}
								reject(abortErr);
							};
							signal.addEventListener('abort', onAbort, { once: true });
						});

			let caughtError: unknown;
			try {
				const pinnedPromise = this.pinnedConnectionWithClient(
					client,
					async (pinnedAdapter) => {
						try {
							return await fn(pinnedAdapter);
						} finally {
							callbackSettled = true;
						}
					},
				);
				void pinnedPromise.catch(() => undefined);
				return await (abortPromise === undefined
					? pinnedPromise
					: Promise.race([pinnedPromise, abortPromise]));
			} catch (error) {
				caughtError = error;
				throw error;
			} finally {
				removeAbortListener();
				if (!released) {
					releaseOnce(this.pinnedConnectionReleaseReason(caughtError));
				}
			}
		})();
	}

	private pinnedConnectionReleaseReason(
		error: unknown,
	): Error | boolean | undefined {
		if (isRawSqlTransactionControlError(error)) {
			return error instanceof Error ? error : true;
		}
		return cleanupReleaseReason(error);
	}

	private async pinnedConnectionWithClient<T>(
		client: PoolClient,
		fn: (adapter: PgAdapter<DB>) => Promise<T>,
		childObserver?: DbspChildTransactionObserver,
	): Promise<T> {
		let releaseScope: ((failure?: DbspScopeFailure) => void) | undefined;
		let scopeFailure: DbspScopeFailure | undefined;
		let scopeToken: DbspScopeToken | undefined;
		let scopeState: DbspScopeState | undefined;
		try {
			scopeToken = createScopeToken();
			scopeState = createScopeState();
			releaseScope = this.enterPinnedConnectionScope(
				client,
				scopeToken,
				scopeState,
				childObserver,
			);
			const pinnedAdapter = this.createPinnedConnectionAdapter(
				client,
				scopeToken,
				scopeState,
			);
			const result = await fn(pinnedAdapter);
			this.closeScopeAndAssertChildren(scopeState);
			await this.drainScopeWork(scopeState);
			this.throwIfScopePoisoned(scopeState);
			// No check for a lost connection: completed statements are committed,
			// and a rejection would invite the caller to run them again.
			return result;
		} catch (error) {
			let pinnedError = error;
			try {
				this.closeScopeAndAssertChildren(scopeState);
			} catch (scopeError) {
				pinnedError = scopeError;
			}
			await this.drainScopeChildren(scopeState);
			if (scopeState !== undefined) {
				await this.drainScopeWork(scopeState);
				pinnedError = this.scopePoisonOutranksError(scopeState, pinnedError);
			}
			scopeFailure = { error: pinnedError };
			throw pinnedError;
		} finally {
			if (releaseScope === undefined) {
				if (scopeFailure !== undefined) {
					childObserver?.release(scopeFailure);
				}
			} else {
				releaseScope(scopeFailure);
			}
		}
	}

	/**
	 * Execute a callback within a database transaction.
	 *
	 * ## What this guarantees
	 *
	 * The callback's work commits together or not at all; a statement issued inside
	 * the transaction never executes after its boundary, even if you forget to
	 * `await` it; a nested `transaction()` is a real savepoint; and the connection
	 * never goes back to the pool with a transaction still open on it.
	 *
	 * ## What it cannot guarantee, and you should know before you reach for raw SQL
	 *
	 * **Raw SQL that ends the transaction ends it.** `COMMIT`, `ROLLBACK` and
	 * `PREPARE TRANSACTION` issued through `executeRaw` — or through several commands
	 * in one call — reach PostgreSQL and take effect *before* dbsp is told what they
	 * were: the command tag arrives after the statement has run. dbsp detects it, kills
	 * the scope so nothing else escapes, and throws — but **it cannot un-run what your
	 * statement already did**, and `transaction()` rejecting does not mean nothing was
	 * committed.
	 *
	 * The same holds for session state raw SQL creates: a sequence that advanced stays
	 * advanced, an advisory lock stays held, a `PREPARE` or a `SET` you issued survives
	 * on a pooled connection. dbsp cleans up only what dbsp created.
	 *
	 * This is the contract of an escape hatch, not an oversight — see #327. If you need
	 * transaction control, own the transaction: take a client, `BEGIN` on it yourself,
	 * and hand dbsp a `borrowedClient` **without** `managedTransactions`. dbsp will then
	 * contain its own statements inside *your* transaction instead of the other way round.
	 */
	transaction<T>(
		fn: (adapter: Adapter<DB>) => Promise<T>,
		options?: TransactionOptions,
	): Promise<T> {
		const resolvedOptions =
			options === undefined ? undefined : resolveTransactionOptions(options);
		const refusal = this.openTransferRefusal();
		if (refusal !== undefined) return Promise.reject(refusal);
		const childObserver = this.createChildTransactionObserver();
		if (this.client) {
			if (resolvedOptions?.signal !== undefined) {
				return Promise.reject(
					new PgTransactionOptionsError(
						BORROWED_TRANSACTION_ABORT_SIGNAL_MESSAGE,
					),
				);
			}
			if (!this.managedTransactions) {
				return Promise.reject(
					new Error(
						'transaction() was called on a PgAdapter created with a borrowed PoolClient. ' +
							'This connection is yours, so the transaction is yours. Pass managedTransactions: true ' +
							'to let dbsp run transactions on it through a savepoint, and read the managedTransactions option documentation for the limits of that contract.',
					),
				);
			}
			if (this.adapterManagedPinnedConnection) {
				return this.observeChildTransaction(
					this.transactionWithClientTransaction(
						this.client,
						fn,
						childObserver,
						'commit',
						resolvedOptions,
					),
					childObserver,
				);
			}
			return this.observeChildTransaction(
				this.transactionWithManagedClient(
					this.client,
					fn,
					childObserver,
					'release',
					resolvedOptions,
				),
				childObserver,
			);
		}

		// Otherwise, acquire a client and start transaction
		let pool: Pool;
		try {
			pool = this.requireConnection('transaction') as Pool;
		} catch (error) {
			return Promise.reject(error);
		}
		return this.observeChildTransaction(
			(async () => {
				const signal = resolvedOptions?.signal;
				if (signal?.aborted) {
					throw new PgTransactionAbortSignalError();
				}
				const client = await this.connectUnlessAborted(
					pool,
					signal,
					() => new PgTransactionAbortSignalError(),
				);
				let released = false;
				const releaseOnce = (reason?: Error | boolean): void => {
					if (released) return;
					released = true;
					this.releaseClient(client, reason);
				};
				const abortErr =
					signal === undefined
						? undefined
						: new PgTransactionAbortSignalError();
				if (signal?.aborted) {
					releaseOnce();
					throw abortErr;
				}
				let commitStarted = false;
				let onAbort: (() => void) | undefined;
				const removeAbortListener = (): void => {
					if (signal === undefined || onAbort === undefined) return;
					signal.removeEventListener('abort', onAbort);
					onAbort = undefined;
				};
				const abortPromise =
					signal === undefined || abortErr === undefined
						? undefined
						: new Promise<never>((_, reject) => {
								onAbort = () => {
									if (commitStarted) return;
									try {
										releaseOnce(abortErr);
									} catch {
										// abort() must never throw out of the caller's stack.
									}
									reject(abortErr);
								};
								signal.addEventListener('abort', onAbort, { once: true });
							});
				const onCommitStart =
					signal === undefined
						? undefined
						: () => {
								commitStarted = true;
								removeAbortListener();
							};
				let caughtError: unknown;
				try {
					const txPromise = this.transactionWithClientTransaction(
						client,
						fn,
						childObserver,
						'commit',
						resolvedOptions,
						onCommitStart,
					);
					void txPromise.catch(() => undefined);
					return await (abortPromise === undefined
						? txPromise
						: Promise.race([txPromise, abortPromise]));
				} catch (error) {
					caughtError = error;
					throw error;
				} finally {
					removeAbortListener();
					if (!released) {
						releaseOnce(cleanupReleaseReason(caughtError));
					}
				}
			})(),
			childObserver,
		);
	}

	/**
	 * Execute scratch PostgreSQL work in a scope that always rolls back on success.
	 *
	 * This is intentionally PostgreSQL-adapter-specific. It is used for catalog
	 * shaped scratch DDL such as expression canonicalisation, where the caller
	 * needs PostgreSQL's rendering but must not keep the scratch objects. This
	 * scope has exactly one successful exit: rollback. In a caller transaction,
	 * only this outer savepoint is retained after rollback; nested work releases
	 * normally, so a large canonicalisation run cannot retain one subtransaction
	 * per expression.
	 * Rollback here is cleanup of dbsp-created work, not a sandbox for arbitrary
	 * session effects.
	 */
	withScratchScope<T>(
		fn: (adapter: PgRollbackOnlyScope<DB>) => Promise<T>,
	): Promise<T> {
		const refusal = this.openTransferRefusal();
		if (refusal !== undefined) return Promise.reject(refusal);
		const childObserver = this.createChildTransactionObserver();
		if (this.client) {
			return this.observeChildTransaction(
				this.transactionWithManagedClient(
					this.client,
					fn as (adapter: PgAdapter<DB>) => Promise<T>,
					childObserver,
					'rollback',
				),
				childObserver,
			);
		}

		let pool: Pool;
		try {
			pool = this.requireConnection('withScratchScope') as Pool;
		} catch (error) {
			return Promise.reject(error);
		}
		return this.observeChildTransaction(
			(async () => {
				const client = await connectPgCheckout(pool);
				let releaseError: Error | boolean | undefined;
				try {
					return await this.transactionWithClientTransaction(
						client,
						fn as (adapter: PgAdapter<DB>) => Promise<T>,
						childObserver,
						'rollback',
					);
				} catch (error) {
					releaseError = cleanupReleaseReason(error);
					throw error;
				} finally {
					// A DDL event trigger can leave session state even after rollback.
					const discardReason =
						releaseError ??
						transactionSessions.get(client)?.failure ??
						(hasPreparedStatementQuarantine(client) ||
						rawClientExposures.has(client)
							? undefined
							: new Error('dbsp discarded its scratch client'));
					this.releaseClient(client, discardReason);
				}
			})(),
			childObserver,
		);
	}

	private createManagedClientAdapter(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		rollbackOnlyScope = false,
	): PgAdapter<DB> {
		const scoped = createPgsqlAdapterFromConstructionOptions<DB>(
			client,
			this.cloneOptions({
				borrowedClient: true,
				managedTransactions: true,
				adapterManagedTransaction: true,
				...(rollbackOnlyScope && { rollbackOnlyScope: true as const }),
				dbspScopeToken: scopeToken,
				dbspScopeState: scopeState,
			}),
		);
		if (rollbackOnlyScope)
			registerPgGroupedTextSender(scoped, async (sql) => {
				let commands = 0;
				await scoped.executeQueryProtectingOpenTransaction(sql, undefined, {
					severalCommands: (ran) => {
						commands = ran;
					},
				});
				return commands;
			});
		return scoped;
	}

	private createPinnedConnectionAdapter(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
	): PgAdapter<DB> {
		return createPgsqlAdapterFromConstructionOptions<DB>(
			client,
			this.cloneOptions({
				borrowedClient: true,
				managedTransactions: true,
				adapterManagedPinnedConnection: true,
				dbspScopeToken: scopeToken,
				dbspScopeState: scopeState,
			}),
		);
	}

	private createChildTransactionObserver():
		| DbspChildTransactionObserver
		| undefined {
		if (!this.adapterManagedScopeIsLive()) return undefined;
		const parentChildren = this.scopeState?.children;
		if (parentChildren === undefined) return undefined;

		let resolveSettled!: () => void;
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		const child: DbspChildTransaction = {
			observed: false,
			failure: undefined,
			settled: false,
			settledPromise,
			resolveSettled,
		};
		parentChildren.open++;
		parentChildren.transactions.add(child);

		let released = false;
		const release = (failure?: DbspScopeFailure) => {
			if (released) return;
			released = true;
			if (failure !== undefined && child.failure === undefined) {
				child.failure = failure;
				if (!child.observed && parentChildren.failure === undefined) {
					parentChildren.failure = failure;
				}
			}
			parentChildren.open--;
			child.settled = true;
			child.resolveSettled();
		};

		return { observed: false, child, parentChildren, release };
	}

	private observeChildTransaction<T>(
		promise: Promise<T>,
		observer: DbspChildTransactionObserver | undefined,
	): Promise<T> {
		if (observer === undefined) return promise;

		const observed = new ObservedChildTransactionPromise(promise, () => {
			this.markChildTransactionObserved(observer);
		});
		// The parent scope owns ignored child failures; suppress host-level
		// unhandled rejection reporting without marking the child observed.
		void Promise.prototype.then.call(observed, undefined, () => undefined);
		return observed;
	}

	private markChildTransactionObserved(
		observer: DbspChildTransactionObserver,
	): void {
		if (observer.observed) return;
		observer.observed = true;
		const child = observer.child;
		child.observed = true;
		const parentChildren = observer.parentChildren;
		if (
			child.failure !== undefined &&
			parentChildren.failure === child.failure
		) {
			this.refreshScopeChildrenFailure(parentChildren);
		}
	}

	private refreshScopeChildrenFailure(children: DbspScopeChildren): void {
		children.failure = undefined;
		for (const child of children.transactions) {
			if (!child.observed && child.failure !== undefined) {
				children.failure = child.failure;
				return;
			}
		}
	}

	private async transactionWithManagedClient<T>(
		client: PoolClient,
		fn: (adapter: PgAdapter<DB>) => Promise<T>,
		childObserver?: DbspChildTransactionObserver,
		successAction: SavepointTransactionSuccessAction = 'release',
		options?: ResolvedPgsqlTransactionOptions,
	): Promise<T> {
		if (isOutsideTransaction(client))
			return this.transactionWithClientTransaction(
				client,
				fn,
				childObserver,
				successAction === 'rollback' ? 'rollback' : 'commit',
				options,
			);
		return this.transactionWithManagedClientSavepointScope(
			client,
			fn,
			childObserver,
			successAction,
			options,
		);
	}

	private async transactionWithManagedClientSavepointScope<T>(
		client: PoolClient,
		fn: (adapter: PgAdapter<DB>) => Promise<T>,
		childObserver?: DbspChildTransactionObserver,
		successAction: SavepointTransactionSuccessAction = 'release',
		options?: ResolvedPgsqlTransactionOptions,
	): Promise<T> {
		const savepointName = nextSavepointName();
		const scopeToken = createScopeToken();
		const scopeState = createScopeState(this.scopeState?.statementLock);
		const txAdapter = this.createManagedClientAdapter(
			client,
			scopeToken,
			scopeState,
			successAction === 'rollback' || this.rollbackOnlyScope,
		);
		let releaseScope: (failure?: DbspScopeFailure) => void;
		try {
			releaseScope = this.enterSavepointScope(
				client,
				scopeToken,
				scopeState,
				'transaction',
				childObserver,
			);
		} catch (error) {
			childObserver?.release({ error });
			throw error;
		}
		let scopeFailure: DbspScopeFailure | undefined;
		let savepointRolledBackBeforeClose = false;
		try {
			await this.executeConnectionStatement(
				client,
				`SAVEPOINT ${savepointName}`,
				undefined,
				{
					allowedScopeToken: scopeToken,
					inspectTransactionControl: false,
				},
			);
		} catch (error) {
			if (isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION)) {
				releaseScope();
				return this.transactionWithClientTransaction(
					client,
					fn,
					childObserver,
					successAction === 'rollback' ? 'rollback' : 'commit',
					options,
				);
			}
			const failure = transactionSessions.get(client)?.failure ?? error;
			releaseScope({ error: failure });
			throw failure;
		}
		scopeState.streamFailureRecovery = async () => {
			const rolledBack = await this.rollbackSavepoint(
				client,
				savepointName,
				scopeToken,
				scopeState,
			);
			savepointRolledBackBeforeClose ||= rolledBack;
		};

		const sessionTimeout = watchPgTransactionSession(client, options);
		try {
			let result: T;
			let timeoutSnapshot: PgsqlTransactionTimeoutSnapshot = [];
			try {
				assertTopLevelOnlyTransactionOptionsAreAbsent(options);
				timeoutSnapshot = await this.captureAndApplySavepointTimeouts(
					client,
					scopeToken,
					scopeState,
					options,
				);
				result = await runPgTransactionBody(sessionTimeout.session, () =>
					fn(txAdapter),
				);
				this.closeScopeAndAssertChildren(scopeState);
				await this.drainScopeWork(scopeState);
				this.throwIfScopePoisoned(scopeState);
			} catch (error) {
				const interruption =
					sessionTimeout.session.failure ??
					sessionTimeout.session.recoveryFailure;
				if (interruption) {
					this.closeScope(scopeState);
					await this.drainScopeChildren(scopeState);
					scopeFailure = { error: interruption };
					throw interruption;
				}
				let transactionError = transactionTimeoutErrorOrOriginal(
					error,
					options,
				);
				try {
					this.closeScopeAndAssertChildren(scopeState);
				} catch (scopeError) {
					transactionError = transactionTimeoutErrorOrOriginal(
						scopeError,
						options,
					);
				}
				let cleanupErr: unknown;
				try {
					let rolledBack = savepointRolledBackBeforeClose;
					if (!rolledBack) {
						rolledBack = await this.rollbackSavepoint(
							client,
							savepointName,
							scopeToken,
							scopeState,
						);
					}
					await this.drainScopeChildren(scopeState);
					if (rolledBack && successAction === 'release') {
						await this.releaseSavepoint(
							client,
							savepointName,
							scopeToken,
							scopeState,
						);
					}
				} catch (error) {
					cleanupErr = error;
				}
				if (cleanupErr !== undefined) {
					const interruption =
						sessionTimeout.session.failure ??
						sessionTimeout.session.recoveryFailure;
					if (interruption) {
						await this.drainScopeChildren(scopeState);
						scopeFailure = { error: interruption };
						throw interruption;
					}
					await this.drainScopeChildren(scopeState);
					if (
						lostPgCheckout(client) ||
						(isRawSqlTransactionControlError(transactionError) &&
							isSavepointUnavailableError(cleanupErr))
					) {
						scopeFailure = { error: transactionError };
						throw transactionError;
					}
					const cleanupFailure = createCleanupFailureError(
						'PostgreSQL transaction cleanup failed: savepoint cleanup failed after the transaction body failed; the caller transaction may now be in an unknown state',
						transactionError,
						cleanupErr,
					);
					scopeFailure = { error: cleanupFailure };
					throw cleanupFailure;
				}
				await this.drainScopeChildren(scopeState);
				transactionError = this.scopePoisonOutranksError(
					scopeState,
					transactionError,
				);
				transactionError = transactionTimeoutErrorOrOriginal(
					transactionError,
					options,
				);
				scopeFailure = { error: transactionError };
				throw transactionError;
			}
			try {
				if (successAction === 'rollback') {
					try {
						await this.rollbackSavepoint(
							client,
							savepointName,
							scopeToken,
							scopeState,
							{ ignoreNoActiveTransaction: false },
						);
					} catch (rollbackErr) {
						const cleanupFailure =
							lostPgCheckout(client) ??
							createCleanupOnlyError(
								'PostgreSQL scratch scope cleanup failed: ROLLBACK TO SAVEPOINT failed after the scratch body returned',
								rollbackErr,
							);
						scopeFailure = { error: cleanupFailure };
						throw cleanupFailure;
					}
					return result;
				}
				if (successAction === 'keep') return result;
				try {
					await this.restoreSavepointTimeouts(
						client,
						scopeToken,
						scopeState,
						timeoutSnapshot,
					);
				} catch (restoreErr) {
					const expired = sessionTimeout.session.failure;
					if (expired) throw expired;
					const cleanupFailure =
						await this.rollbackSavepointAfterReleaseFailure(
							client,
							savepointName,
							scopeToken,
							scopeState,
							restoreErr,
							'PostgreSQL transaction cleanup failed: timeout restore failed before RELEASE SAVEPOINT after the transaction body returned',
						);
					scopeFailure = { error: cleanupFailure };
					throw cleanupFailure;
				}
				await this.executeScopeBoundaryStatement(
					client,
					scopeToken,
					scopeState,
					`RELEASE SAVEPOINT ${savepointName}`,
					{
						allowAncestorScopeToken: true,
					},
				);
			} catch (releaseErr) {
				const interruption =
					sessionTimeout.session.failure ??
					sessionTimeout.session.recoveryFailure;
				if (interruption) {
					scopeFailure = { error: interruption };
					throw interruption;
				}
				const cleanupFailure = await this.rollbackSavepointAfterReleaseFailure(
					client,
					savepointName,
					scopeToken,
					scopeState,
					releaseErr,
					'PostgreSQL transaction cleanup failed: RELEASE SAVEPOINT failed after the transaction body returned',
				);
				scopeFailure = { error: cleanupFailure };
				throw cleanupFailure;
			}
			return result;
		} finally {
			sessionTimeout.dispose();
			releaseScope(scopeFailure);
		}
	}

	private async requireTransactionTimeoutSupport(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
	): Promise<void> {
		let supported = transactionTimeoutSupport.get(client);
		if (supported === undefined) {
			const version = await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				'SHOW server_version_num',
			);
			supported = supportsPgTransactionTimeout(
				Number(version.rows[0]?.server_version_num),
			);
			transactionTimeoutSupport.set(client, supported);
		}
		if (!supported)
			throw new PgTransactionOptionsError(
				'transactionTimeoutMs requires PostgreSQL 17 or newer',
			);
	}

	private async applyTransactionTimeouts(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		options: ResolvedPgsqlTransactionBeginOptions | undefined,
	): Promise<void> {
		for (const statement of options?.timeoutStatements ?? []) {
			await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				statement.sql,
			);
		}
	}

	private async captureAndApplySavepointTimeouts(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		options: ResolvedPgsqlTransactionOptions | undefined,
	): Promise<PgsqlTransactionTimeoutSnapshot> {
		const statements = options?.timeoutStatements ?? [];
		if (statements.length === 0) return [];
		if (options?.transactionTimeoutMs !== undefined)
			throw new PgTransactionOptionsError(
				'transactionTimeoutMs applies to the physical transaction and cannot be set in a savepoint',
			);

		const snapshot: {
			readonly parameter: PgsqlTransactionTimeoutParameter;
			readonly value: string;
		}[] = [];
		for (const statement of statements) {
			const result = await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				`SHOW ${statement.parameter}`,
				SERVER_TEXT,
			);
			snapshot.push({
				parameter: statement.parameter,
				value: shownSetting(result),
			});
		}

		await this.applyTransactionTimeouts(
			client,
			scopeToken,
			scopeState,
			options,
		);
		return snapshot;
	}

	private async restoreSavepointTimeouts(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		snapshot: PgsqlTransactionTimeoutSnapshot,
	): Promise<void> {
		for (const setting of snapshot) {
			await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				setLocalTransactionTimeoutSql(setting.parameter, setting.value),
			);
		}
	}

	private async transactionWithClientTransaction<T>(
		client: PoolClient,
		fn: (adapter: PgAdapter<DB>) => Promise<T>,
		childObserver?: DbspChildTransactionObserver,
		successAction: ClientTransactionSuccessAction = 'commit',
		options?: ResolvedPgsqlTransactionOptions,
		onCommitStart?: () => void,
	): Promise<T> {
		let begun = false;
		let committed = false;
		let releaseScope: ((failure?: DbspScopeFailure) => void) | undefined;
		let scopeToken: DbspScopeToken | undefined;
		let scopeState: DbspScopeState | undefined;
		let scopeFailure: DbspScopeFailure | undefined;
		let transactionRolledBackBeforeClose = false;
		const sessionTimeout = watchPgTransactionSession(client, options);
		try {
			scopeToken = createScopeToken();
			scopeState = createScopeState(this.scopeState?.statementLock);
			releaseScope = this.enterTransactionScope(
				client,
				scopeToken,
				scopeState,
				childObserver,
			);
			await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				transactionBeginSql(options),
			);
			begun = true;
			if (options?.transactionTimeoutMs !== undefined) {
				await this.requireTransactionTimeoutSupport(
					client,
					scopeToken,
					scopeState,
				);
				const setting = await this.executeScopeBoundaryStatement(
					client,
					scopeToken,
					scopeState,
					'SHOW transaction_timeout',
				);
				if (setting.rows[0]?.transaction_timeout !== '0') {
					throw new PgTransactionOptionsError(
						'transactionTimeoutMs cannot replace an existing PostgreSQL transaction_timeout',
					);
				}
			}
			await this.applyTransactionTimeouts(
				client,
				scopeToken,
				scopeState,
				options,
			);
			if (options?.transactionTimeoutMs !== undefined)
				sessionTimeout.session.deadlineScope = scopeState;
			scopeState.streamFailureRecovery = async () => {
				await this.rollbackTransactionIfOpen(client, scopeToken, scopeState);
				transactionRolledBackBeforeClose = true;
			};
			const txAdapter = this.createManagedClientAdapter(
				client,
				scopeToken,
				scopeState,
				successAction === 'rollback',
			);
			const result = await runPgTransactionBody(sessionTimeout.session, () =>
				fn(txAdapter),
			);
			this.closeScopeAndAssertChildren(scopeState);
			await this.drainScopeWork(scopeState);
			this.throwIfScopePoisoned(scopeState);
			if (successAction === 'rollback') {
				transactionRolledBackBeforeClose = true;
				try {
					await this.rollbackTransactionIfOpen(
						client,
						scopeToken,
						scopeState,
						false,
					);
				} catch (rollbackErr) {
					const lost = lostPgCheckout(client);
					if (lost) {
						scopeFailure = { error: lost };
						throw lost;
					}
					const cleanupFailure = createCleanupOnlyError(
						'PostgreSQL scratch scope cleanup failed: ROLLBACK failed after the scratch body returned',
						rollbackErr,
					);
					scopeFailure = { error: cleanupFailure };
					throw cleanupFailure;
				}
				return result;
			}
			onCommitStart?.();
			const commitResult = await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				'COMMIT',
			);
			committed = true;
			this.assertCommitSucceeded(commitResult);
			return result;
		} catch (error) {
			const fatal = sessionTimeout.session.failure;
			if (fatal) {
				this.closeScope(scopeState);
				scopeFailure = { error: fatal };
				throw fatal;
			}
			let transactionError = transactionTimeoutErrorOrOriginal(error, options);
			const recoveryFailure = sessionTimeout.session.recoveryFailure;
			if (recoveryFailure) {
				await this.drainScopeChildren(scopeState);
				this.closeScope(scopeState);
				transactionError = recoveryFailure;
			} else {
				try {
					this.closeScopeAndAssertChildren(scopeState);
				} catch (scopeError) {
					transactionError = transactionTimeoutErrorOrOriginal(
						scopeError,
						options,
					);
				}
			}
			if (begun && !committed && !transactionRolledBackBeforeClose) {
				try {
					await this.rollbackTransactionIfOpen(client, scopeToken, scopeState);
				} catch (rollbackErr) {
					const expired = sessionTimeout.session.failure;
					if (expired) {
						scopeFailure = { error: expired };
						throw expired;
					}
					// PostgreSQL rolled back when the session ended.
					if (lostPgCheckout(client)) {
						scopeFailure = { error: transactionError };
						await this.drainScopeChildren(scopeState);
						throw transactionError;
					}
					const cleanupFailure = createCleanupFailureError(
						'PostgreSQL transaction cleanup failed: ROLLBACK failed after the transaction body failed',
						transactionError,
						rollbackErr,
					);
					scopeFailure = { error: cleanupFailure };
					await this.drainScopeChildren(scopeState);
					throw cleanupFailure;
				}
			}
			await this.drainScopeChildren(scopeState);
			transactionError = this.scopePoisonOutranksError(
				scopeState,
				transactionError,
			);
			transactionError = transactionTimeoutErrorOrOriginal(
				transactionError,
				options,
			);
			scopeFailure = { error: transactionError };
			throw transactionError;
		} finally {
			sessionTimeout.dispose();
			if (releaseScope === undefined) {
				if (scopeFailure !== undefined) {
					childObserver?.release(scopeFailure);
				}
			} else {
				releaseScope(scopeFailure);
			}
		}
	}

	/**
	 * Wait for a pool client until the signal aborts. pg cannot withdraw a waiting
	 * `connect()`, so a client that arrives after the abort goes back unused.
	 */
	private async connectUnlessAborted(
		pool: Pool,
		signal: AbortSignal | undefined,
		createAbortError: () => Error,
	): Promise<PoolClient> {
		if (signal === undefined) return await connectPgCheckout(pool);
		return new Promise<PoolClient>((deliver, reject) => {
			let abandoned = false;
			const onAbort = (): void => {
				abandoned = true;
				reject(createAbortError());
			};
			signal.addEventListener('abort', onAbort, { once: true });
			void (async () => {
				try {
					const client = await connectPgCheckout(pool);
					if (abandoned) this.releaseClient(client);
					else deliver(client);
				} catch (error) {
					// After an abort the promise is already settled: a late connection
					// failure has no caller left to report to.
					reject(error);
				} finally {
					signal.removeEventListener('abort', onAbort);
				}
			})();
		});
	}

	private releaseClient(client: PoolClient, error?: Error | boolean): void {
		error ??= transactionSessions.get(client)?.failure;
		if (
			error === undefined &&
			!hasPreparedStatementQuarantine(client) &&
			!rawClientExposures.has(client)
		) {
			releasePgCheckout(client);
			return;
		}
		// A quarantined or externally aliased physical client must not return to
		// the pool as healthy.
		releasePgCheckout(
			client,
			error ?? new Error('dbsp released an externally exposed pool client'),
		);
	}

	private async rollbackAndReleaseSavepoint(
		client: PoolClient,
		savepointName: string,
		allowedScopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		options?: { readonly ignoreNoActiveTransaction?: boolean },
	): Promise<void> {
		const rolledBack = await this.rollbackSavepoint(
			client,
			savepointName,
			allowedScopeToken,
			scopeState,
			options,
		);
		if (!rolledBack) return;
		await this.releaseSavepoint(
			client,
			savepointName,
			allowedScopeToken,
			scopeState,
		);
	}

	private async rollbackSavepoint(
		client: PoolClient,
		savepointName: string,
		allowedScopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		options?: {
			readonly ignoreNoActiveTransaction?: boolean;
			readonly cause?: unknown;
		},
	): Promise<boolean> {
		try {
			const session = transactionSessions.get(client);
			if (session?.recoveryFailure) throw session.recoveryFailure;
			if (session?.deadlineScope) {
				// Check before ROLLBACK TO clears the failed subtransaction state.
				// It cannot restore a timer PostgreSQL has disarmed.
				await this.executeScopeBoundaryStatement(
					client,
					allowedScopeToken,
					scopeState,
					'SELECT 1',
					{ allowAncestorScopeToken: true, allowPoisonedScope: true },
				);
			}
			await this.executeScopeBoundaryStatement(
				client,
				allowedScopeToken,
				scopeState,
				`ROLLBACK TO SAVEPOINT ${savepointName}`,
				{
					allowAncestorScopeToken: true,
					allowPoisonedScope: true,
				},
			);
		} catch (error) {
			const cause = isPgErrorWithCode(error, IN_FAILED_SQL_TRANSACTION)
				? (options?.cause ?? scopeState.poisoned?.error.cause ?? error)
				: error;
			const interruption = this.recordSavepointRecoveryFailure(client, cause);
			if (interruption) throw interruption;
			if (
				(options?.ignoreNoActiveTransaction ?? true) &&
				isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION)
			) {
				return false;
			}
			throw error;
		}
		return true;
	}

	private recordSavepointRecoveryFailure(
		client: PoolClient,
		cause: unknown,
	): Error | undefined {
		const session = transactionSessions.get(client);
		const interruption = session?.failure ?? session?.recoveryFailure;
		if (interruption) return interruption;
		// A lost connection has no deadline left to preserve, and rejecting the
		// outer transaction here would not wait for its callback.
		if (!session?.deadlineScope || lostPgCheckout(client)) return undefined;
		const failure = new PgTransactionAbortedError(
			new Error(
				'PostgreSQL transaction_timeout could not be preserved during savepoint recovery',
				{ cause },
			),
		);
		this.poisonScopeState(session.deadlineScope, failure);
		session.recoveryFailure = failure;
		session.reject(failure);
		return failure;
	}

	private async releaseSavepoint(
		client: PoolClient,
		savepointName: string,
		allowedScopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
	): Promise<void> {
		try {
			await this.executeScopeBoundaryStatement(
				client,
				allowedScopeToken,
				scopeState,
				`RELEASE SAVEPOINT ${savepointName}`,
				{
					allowAncestorScopeToken: true,
					allowPoisonedScope: true,
				},
			);
		} catch (error) {
			throw this.recordSavepointRecoveryFailure(client, error) ?? error;
		}
	}

	private async rollbackTransactionIfOpen(
		client: PoolClient,
		allowedScopeToken: DbspScopeToken | undefined,
		scopeState: DbspScopeState | undefined,
		ignoreNoActiveTransaction = true,
	): Promise<void> {
		if (allowedScopeToken === undefined || scopeState === undefined) {
			throw new Error(
				'Cannot roll back a dbsp-managed PostgreSQL transaction without a registered dbsp scope.',
			);
		}
		try {
			await this.executeScopeBoundaryStatement(
				client,
				allowedScopeToken,
				scopeState,
				'ROLLBACK',
				{
					allowAncestorScopeToken: true,
					allowPoisonedScope: true,
				},
			);
		} catch (error) {
			if (
				ignoreNoActiveTransaction &&
				isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION)
			) {
				return;
			}
			throw error;
		}
	}

	private classifyTransactionStateError(
		error: unknown,
	):
		| 'no-active-transaction'
		| 'transaction-aborted'
		| 'savepoint-gone'
		| undefined {
		if (isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION)) {
			return 'no-active-transaction';
		}
		if (isPgErrorWithCode(error, IN_FAILED_SQL_TRANSACTION)) {
			return 'transaction-aborted';
		}
		if (isPgErrorWithCode(error, INVALID_SAVEPOINT_SPECIFICATION)) {
			return 'savepoint-gone';
		}
		return undefined;
	}

	private async probeTransactionState(
		client: PoolClient,
		allowedScopeToken: DbspScopeToken | undefined,
	): Promise<
		'live' | 'no-active-transaction' | 'transaction-aborted' | 'unknown'
	> {
		const probeSavepointName = nextSavepointName();
		try {
			await this.executeConnectionStatement(
				client,
				`SAVEPOINT ${probeSavepointName}`,
				undefined,
				{
					...(allowedScopeToken !== undefined && { allowedScopeToken }),
					allowClosingScope: true,
					allowPoisonedScope: true,
					inspectTransactionControl: false,
					protectBorrowedClientTransaction: false,
				},
			);
		} catch (error) {
			const state = this.classifyTransactionStateError(error);
			if (state === 'no-active-transaction' || state === 'savepoint-gone') {
				return 'no-active-transaction';
			}
			if (state === 'transaction-aborted') return 'transaction-aborted';
			return 'unknown';
		}

		try {
			await this.executeConnectionStatement(
				client,
				`RELEASE SAVEPOINT ${probeSavepointName}`,
				undefined,
				{
					...(allowedScopeToken !== undefined && { allowedScopeToken }),
					allowClosingScope: true,
					allowPoisonedScope: true,
					inspectTransactionControl: false,
					protectBorrowedClientTransaction: false,
				},
			);
		} catch {
			return 'unknown';
		}
		return 'live';
	}

	private async classifySavepointReleaseFailure(
		client: PoolClient,
		allowedScopeToken: DbspScopeToken | undefined,
		releaseErr: unknown,
		cleanupAction: string,
	): Promise<Error> {
		const directState = this.classifyTransactionStateError(releaseErr);
		if (
			directState === 'no-active-transaction' ||
			directState === 'savepoint-gone'
		) {
			return this.poisonClientScopeStack(
				client,
				createCleanupOnlyError(cleanupAction, releaseErr),
				'cleanup',
			);
		}
		if (directState === 'transaction-aborted') {
			return this.poisonClientScope(
				client,
				allowedScopeToken,
				new PgTransactionAbortedError(releaseErr),
				'cleanup',
			);
		}

		const probedState = await this.probeTransactionState(
			client,
			allowedScopeToken,
		);
		if (probedState === 'no-active-transaction') {
			return this.poisonClientScopeStack(
				client,
				createCleanupOnlyError(cleanupAction, releaseErr),
				'cleanup',
			);
		}
		if (probedState === 'transaction-aborted') {
			return this.poisonClientScope(
				client,
				allowedScopeToken,
				new PgTransactionAbortedError(releaseErr),
				'cleanup',
			);
		}
		return createCleanupOnlyError(cleanupAction, releaseErr);
	}

	private async rollbackSavepointAfterReleaseFailure(
		client: PoolClient,
		savepointName: string,
		allowedScopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		releaseErr: unknown,
		cleanupAction: string,
	): Promise<unknown> {
		if (lostPgCheckout(client)) return releaseErr;
		try {
			await this.rollbackSavepoint(
				client,
				savepointName,
				allowedScopeToken,
				scopeState,
				{ ignoreNoActiveTransaction: false, cause: releaseErr },
			);
		} catch (rollbackErr) {
			const session = transactionSessions.get(client);
			const interruption = session?.failure ?? session?.recoveryFailure;
			if (interruption) return interruption;
			const classifiedRollbackFailure =
				await this.classifySavepointReleaseFailure(
					client,
					allowedScopeToken,
					rollbackErr,
					cleanupAction,
				);
			if (
				isRawSqlTransactionControlError(classifiedRollbackFailure) ||
				classifiedRollbackFailure instanceof PgTransactionAbortedError
			) {
				return classifiedRollbackFailure;
			}
			return createCleanupFailureError(
				`${cleanupAction}; ROLLBACK TO SAVEPOINT also failed and the caller transaction may now be in an unknown state`,
				releaseErr,
				rollbackErr,
			);
		}

		try {
			await this.releaseSavepoint(
				client,
				savepointName,
				allowedScopeToken,
				scopeState,
			);
		} catch (releaseAfterRollbackErr) {
			return createCleanupFailureError(
				`${cleanupAction}; RELEASE SAVEPOINT also failed after ROLLBACK TO SAVEPOINT and the caller transaction may now be in an unknown state`,
				releaseErr,
				releaseAfterRollbackErr,
			);
		}

		return createCleanupOnlyError(cleanupAction, releaseErr);
	}

	private enterTransactionScope(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		childObserver?: DbspChildTransactionObserver,
	): (failure?: DbspScopeFailure) => void {
		const current = this.currentClientScope(client);
		if (current === undefined && this.scopeToken !== undefined) {
			throw new Error(TRANSACTION_SCOPE_ENDED_MESSAGE);
		}
		if (current !== undefined) {
			const ownScope =
				this.scopeToken === undefined
					? undefined
					: this.findClientScope(client, this.scopeToken);
			if (ownScope?.state.closing) {
				throw new Error(TRANSACTION_SCOPE_ENDED_MESSAGE);
			}
			if (current.state.closing) {
				throw new Error(TRANSACTION_SCOPE_ENDED_MESSAGE);
			}
			this.assertScopeNotPoisoned(current);
			if (current.token !== this.scopeToken) {
				throw new Error(SAVEPOINT_SCOPE_OWNER_MESSAGE);
			}
			if (current.kind === 'pinned-connection') {
				return this.pushClientScope(
					client,
					{
						kind: 'transaction',
						token: scopeToken,
						state: scopeState,
					},
					childObserver,
				);
			}
			throw new Error(SAVEPOINT_SCOPE_BUSY_MESSAGE);
		}
		return this.pushClientScope(
			client,
			{
				kind: 'transaction',
				token: scopeToken,
				state: scopeState,
			},
			childObserver,
		);
	}

	private enterPinnedConnectionScope(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		childObserver?: DbspChildTransactionObserver,
	): (failure?: DbspScopeFailure) => void {
		const current = this.currentClientScope(client);
		if (current !== undefined) {
			if (current.state.closing) {
				throw new Error(TRANSACTION_SCOPE_ENDED_MESSAGE);
			}
			this.assertScopeNotPoisoned(current);
			throw new Error(SAVEPOINT_SCOPE_BUSY_MESSAGE);
		}
		return this.pushClientScope(
			client,
			{
				kind: 'pinned-connection',
				token: scopeToken,
				state: scopeState,
			},
			childObserver,
		);
	}

	private enterSavepointScope(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		purpose: 'statement' | 'transaction',
		childObserver?: DbspChildTransactionObserver,
	): (failure?: DbspScopeFailure) => void {
		const current = this.currentClientScope(client);
		if (current === undefined && this.scopeToken !== undefined) {
			throw new Error(TRANSACTION_SCOPE_ENDED_MESSAGE);
		}
		if (current !== undefined) {
			const ownScope =
				this.scopeToken === undefined
					? undefined
					: this.findClientScope(client, this.scopeToken);
			if (ownScope?.state.closing) {
				throw new Error(TRANSACTION_SCOPE_ENDED_MESSAGE);
			}
			if (current.state.closing) {
				throw new Error(TRANSACTION_SCOPE_ENDED_MESSAGE);
			}
			this.assertScopeNotPoisoned(current);
			if (current.state.statementLock.tail !== undefined) {
				throw new Error(SAVEPOINT_SCOPE_BUSY_MESSAGE);
			}
			if (current.kind === 'statement-savepoint') {
				throw new Error(SAVEPOINT_SCOPE_BUSY_MESSAGE);
			}
			if (current.token !== this.scopeToken) {
				throw new Error(SAVEPOINT_SCOPE_OWNER_MESSAGE);
			}
			if (purpose !== 'transaction') {
				throw new Error(SAVEPOINT_SCOPE_BUSY_MESSAGE);
			}
		}
		return this.pushClientScope(
			client,
			{
				kind:
					purpose === 'transaction'
						? 'transaction-savepoint'
						: 'statement-savepoint',
				token: scopeToken,
				state: scopeState,
			},
			childObserver,
		);
	}

	private pushClientScope(
		client: PoolClient,
		scope: DbspClientScope,
		childObserver?: DbspChildTransactionObserver,
	): (failure?: DbspScopeFailure) => void {
		const stack = activeClientScopes.get(client);
		if (stack === undefined) {
			activeClientScopes.set(client, [scope]);
		} else {
			stack.push(scope);
		}
		let released = false;
		return (failure?: DbspScopeFailure) => {
			if (released) return;
			released = true;
			try {
				const currentStack = activeClientScopes.get(client);
				if (currentStack === undefined) return;
				const index = currentStack.indexOf(scope);
				if (index === -1) return;
				currentStack.splice(index, 1);
				if (currentStack.length === 0) {
					activeClientScopes.delete(client);
				}
				for (const cursor of openCursors.get(client) ?? [])
					if (cursor.scope === scope) openCursors.get(client)?.delete(cursor);
			} finally {
				childObserver?.release(failure);
			}
		};
	}

	private currentClientScope(client: PoolClient): DbspClientScope | undefined {
		return activeClientScopes.get(client)?.at(-1);
	}

	private managedScopeEndedMessage(): string {
		return this.adapterManagedPinnedConnection
			? PINNED_CONNECTION_SCOPE_ENDED_MESSAGE
			: TRANSACTION_SCOPE_ENDED_MESSAGE;
	}

	private assertCanUseClient(
		client: PoolClient,
		allowedScopeToken = this.scopeToken,
		allowAncestorScopeToken = false,
		allowClosingScope = false,
		allowPoisonedScope = false,
	): void {
		const stack = activeClientScopes.get(client);
		const current = stack?.at(-1);
		if (allowedScopeToken === undefined) {
			if (current === undefined) return;
			throw new Error(SAVEPOINT_SCOPE_OWNER_MESSAGE);
		}
		if (current?.token === allowedScopeToken) {
			this.assertUsableScopeAncestors(
				stack!,
				stack!.length - 1,
				allowClosingScope,
				allowPoisonedScope,
			);
			if (current.state.closing && !allowClosingScope) {
				throw new Error(this.managedScopeEndedMessage());
			}
			if (!allowPoisonedScope) {
				this.assertScopeNotPoisoned(current);
			}
			return;
		}
		const allowedScope = this.findClientScope(client, allowedScopeToken);
		if (allowedScope?.state.closing && !allowClosingScope) {
			throw new Error(this.managedScopeEndedMessage());
		}
		if (allowAncestorScopeToken && allowedScope !== undefined) {
			this.assertUsableScopeAncestors(
				stack!,
				stack!.indexOf(allowedScope),
				allowClosingScope,
				allowPoisonedScope,
			);
			if (!allowPoisonedScope) {
				this.assertScopeNotPoisoned(allowedScope);
			}
			return;
		}
		if (allowedScope === undefined) {
			throw new Error(this.managedScopeEndedMessage());
		}
		throw new Error(SAVEPOINT_SCOPE_OWNER_MESSAGE);
	}

	private assertUsableScopeAncestors(
		stack: DbspClientScope[],
		scopeIndex: number,
		allowClosingScope: boolean,
		allowPoisonedScope: boolean,
	): void {
		for (let index = 0; index < scopeIndex; index++) {
			const ancestor = stack[index];
			if (ancestor === undefined) continue;
			if (ancestor.state.closing && !allowClosingScope) {
				throw new Error(this.managedScopeEndedMessage());
			}
			if (!allowPoisonedScope) {
				this.assertScopeNotPoisoned(ancestor);
			}
		}
	}

	private findClientScope(
		client: PoolClient,
		scopeToken: DbspScopeToken | undefined,
	): DbspClientScope | undefined {
		const stack = activeClientScopes.get(client);
		if (stack === undefined) return undefined;
		if (scopeToken === undefined) return stack.at(-1);
		for (let index = stack.length - 1; index >= 0; index--) {
			const scope = stack[index];
			if (scope?.token === scopeToken) return scope;
		}
		return undefined;
	}

	private assertScopeNotPoisoned(scope: DbspClientScope): void {
		this.throwIfScopePoisoned(scope.state);
	}

	private throwIfScopePoisoned(scopeState: DbspScopeState): void {
		const poison = scopeState.poisoned;
		if (poison !== undefined) {
			throw poison.error;
		}
	}

	private scopePoisonOutranksError(
		scopeState: DbspScopeState | undefined,
		error: unknown,
	): unknown {
		const poison = scopeState?.poisoned;
		if (poison === undefined || poison.error === error) return error;
		if (poison.origin === 'cleanup') {
			if (
				error instanceof Error &&
				!Object.hasOwn(error, 'cause') &&
				!hasErrorCause(poison.error, error)
			) {
				Object.defineProperty(error, 'cause', {
					value: poison.error,
					configurable: true,
				});
			}
			return error;
		}
		if (!isRawSqlTransactionControlError(poison.error)) {
			return error;
		}
		// The caller may have wrapped this very error: a loop would never end.
		if (!hasErrorCause(error, poison.error))
			Object.defineProperty(poison.error, 'cause', {
				value: error,
				configurable: true,
			});
		return poison.error;
	}

	private poisonScopeState(
		scopeState: DbspScopeState,
		error: Error,
		origin: DbspScopePoisonOrigin = 'caller',
	): Error {
		const poison = scopeState.poisoned;
		if (
			poison === undefined ||
			(poison.origin === 'cleanup' && origin === 'caller')
		) {
			scopeState.poisoned = { error, origin };
			return error;
		}
		return poison.error;
	}

	private poisonClientScope(
		client: PoolClient,
		scopeToken: DbspScopeToken | undefined,
		error: Error,
		origin?: DbspScopePoisonOrigin,
	): Error {
		const scope = this.findClientScope(client, scopeToken);
		if (scope === undefined) return error;
		return this.poisonScopeState(scope.state, error, origin);
	}

	private poisonClientScopeStack(
		client: PoolClient,
		error: Error,
		origin?: DbspScopePoisonOrigin,
	): Error {
		const stack = activeClientScopes.get(client);
		if (stack === undefined || stack.length === 0) return error;
		let poisonedError: Error | undefined;
		for (const scope of stack) {
			const scopeError = this.poisonScopeState(scope.state, error, origin);
			poisonedError ??= scopeError;
		}
		return poisonedError ?? error;
	}

	private async runWithScopeStatementLock<T>(
		scopeState: DbspScopeState,
		fn: () => Promise<T>,
	): Promise<T> {
		const lock = scopeState.statementLock;
		const previous = lock.tail ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.catch(() => undefined).then(() => next);
		lock.tail = tail;

		await previous.catch(() => undefined);
		try {
			return await fn();
		} finally {
			release();
			if (lock.tail === tail) {
				lock.tail = undefined;
			}
		}
	}

	private closeScope(scopeState: DbspScopeState | undefined): void {
		if (scopeState !== undefined) {
			scopeState.closing = true;
			scopeState.transfer?.stop(
				new Error(TRANSFER_NOT_AWAITED_MESSAGE),
				scopeState,
			);
		}
	}

	private closeScopeAndAssertChildren(
		scopeState: DbspScopeState | undefined,
	): void {
		this.closeScope(scopeState);
		if (scopeState !== undefined) {
			this.assertScopeChildrenSettled(scopeState);
		}
	}

	private async drainScopeStatements(
		scopeState: DbspScopeState,
	): Promise<void> {
		await scopeState.statementLock.tail?.catch(() => undefined);
	}

	private async drainScopeChildren(
		scopeState: DbspScopeState | undefined,
	): Promise<void> {
		if (scopeState === undefined) return;
		while (scopeState.children.open > 0) {
			const pending = [...scopeState.children.transactions].filter(
				(child) => !child.settled,
			);
			if (pending.length === 0) return;
			await Promise.all(pending.map((child) => child.settledPromise));
		}
	}

	private assertScopeChildrenSettled(scopeState: DbspScopeState): void {
		const failure = scopeState.children.failure;
		if (failure !== undefined) {
			throw failure.error;
		}
		if (scopeState.children.open > 0) {
			throw new Error(NESTED_TRANSACTION_NOT_AWAITED_MESSAGE);
		}
		for (const child of scopeState.children.transactions) {
			if (!child.observed) {
				throw new Error(NESTED_TRANSACTION_NOT_AWAITED_MESSAGE);
			}
		}
	}

	private async drainScopeWork(scopeState: DbspScopeState): Promise<void> {
		await this.drainScopeStatements(scopeState);
	}

	private async executeScopeBoundaryStatement<
		T extends QueryResultRow = QueryResultRow,
	>(
		client: PoolClient,
		scopeToken: DbspScopeToken,
		scopeState: DbspScopeState,
		sql: string,
		options: StatementExecutionOptions = {},
	): Promise<QueryResult<T>> {
		const boundaryOptions: StatementExecutionOptions = {
			...options,
			allowedScopeToken: scopeToken,
			allowClosingScope: true,
			inspectTransactionControl: false,
			protectBorrowedClientTransaction: false,
		};
		return this.runWithScopeStatementLock(scopeState, () =>
			this.executeConnectionStatementUnlocked<T>(
				client,
				sql,
				undefined,
				boundaryOptions,
				scopeToken,
			),
		);
	}

	private assertCommitSucceeded(result: QueryResult): void {
		if (result.command === 'ROLLBACK') {
			throw new PgTransactionAbortedCommitError(result);
		}
	}

	/**
	 * Create a schema-scoped adapter for multi-tenant queries.
	 */
	getSchemaName(): string | undefined {
		return this.schemaName;
	}

	withSchema(schemaName: string): Adapter<DB> {
		// Validate schema name
		validateIdentifier(schemaName, 'schema');

		// Create new adapter preserving all configuration, only overriding schemaName
		const options = this.cloneOptions({ schemaName });
		return createPgsqlAdapterFromConstructionOptions<DB>(
			this.client ?? this.pool ?? undefined,
			options,
		);
	}

	// =========================================================================
	// RawSqlAdapter Methods
	// =========================================================================

	/**
	 * Execute raw SQL directly.
	 *
	 * ⚠️  WARNING: Use parameter placeholders ($1, $2, etc.) for all values.
	 *
	 * Transaction control through raw SQL inside a scope dbsp is managing is
	 * unsupported. `COMMIT`, `ROLLBACK`, and `PREPARE TRANSACTION` end the
	 * transaction dbsp is working inside; dbsp detects that and fails loudly, but
	 * the data is already whatever your statement made it. Raw savepoint control
	 * (`SAVEPOINT`, `RELEASE SAVEPOINT`, `ROLLBACK TO SAVEPOINT`) can alter the
	 * savepoint stack before dbsp sees the command tag; dbsp poisons the scope, but
	 * it cannot make that command un-run. Manage your transaction outside dbsp's
	 * calls.
	 */
	async executeRaw<T = unknown>(
		sql: string,
		parameters: readonly unknown[] = [],
	): Promise<T[]> {
		this.requireConnection('executeRaw');
		const result =
			await this.executeQueryProtectingOpenTransaction<QueryResultRow>(
				sql,
				parameters,
				{ rawSqlStatement: true, textResults: true },
			);
		return result.rows as T[];
	}

	// =========================================================================
	// PostgreSQL DDL Methods
	// =========================================================================

	/**
	 * Generate DDL statements from the PostgreSQL physical model.
	 *
	 * Uses PostgreSQL AST nodes and pgsql-deparser for consistent SQL generation.
	 * Names are already physical: they were mapped once when the model was built
	 * with `createPgPhysicalModel`, and this method maps none again.
	 *
	 * @param physical - The physical model to generate DDL from; its schema and
	 *   `fkAutoIndex` apply
	 * @param overrideOptions - Optional rendering overrides (e.g., includeDropStatements)
	 * @returns Array of DDL statements in dependency order
	 */
	generateDDL(
		physical: PgPhysicalModel,
		overrideOptions?: GenerateDDLOptions,
	): string[] {
		const options: GenerateDDLOptions = {
			...overrideOptions,
			dialectCapabilities:
				overrideOptions?.dialectCapabilities ?? this.dialectCapabilities,
		};
		return generateDDLStatements(physical, options);
	}

	/**
	 * Execute a DDL statement directly (e.g. TRUNCATE, VACUUM, ALTER TABLE, CREATE INDEX).
	 *
	 * @throws Error if called on a compile-only adapter (no pool)
	 * @since DDL-TABLE-001
	 */
	async executeDDL(sql: string): Promise<void> {
		this.requireConnection('executeDDL');
		await this.executeQueryProtectingOpenTransaction(sql);
	}

	/**
	 * Whether a transaction is open on this adapter's connection.
	 * This is true for dbsp-managed scopes and for borrowed pg clients whose
	 * ReadyForQuery status says the caller has an open transaction.
	 *
	 * @since DDL-TABLE-001
	 */
	get inTransaction(): boolean {
		if (this.adapterManagedTransaction) return this.adapterManagedScopeIsLive();
		if (this.adapterManagedPinnedConnection) return false;
		if (this.client === undefined) return false;
		return poolClientTransactionOpen(this.client) !== false;
	}

	private adapterManagedScopeIsLive(): boolean {
		if (
			(!this.adapterManagedTransaction &&
				!this.adapterManagedPinnedConnection) ||
			this.client === undefined ||
			this.scopeToken === undefined ||
			this.scopeState === undefined
		) {
			return false;
		}
		return (
			this.findClientScope(this.client, this.scopeToken)?.state ===
			this.scopeState
		);
	}

	private shouldProtectBorrowedClientTransaction(): boolean {
		return (
			this.client !== undefined &&
			!this.adapterManagedTransaction &&
			!this.adapterManagedPinnedConnection &&
			!isOutsideTransaction(this.client)
		);
	}

	/**
	 * An idle ReadyForQuery status says nothing about commands another owner has
	 * already queued on a PoolClient. Only a dbsp-created pinned scope both owns
	 * the checked-out physical client and holds its statement lock across the
	 * failed named execution and any unnamed replay.
	 */
	private ownsSerializedClientForPreparedStatementReplay(
		executor: Pool | PoolClient,
	): boolean {
		return (
			isPoolClientLike(executor) &&
			this.adapterManagedPinnedConnection &&
			this.adapterManagedScopeIsLive() &&
			!rawClientExposures.has(executor)
		);
	}

	private async executeQueryProtectingOpenTransaction<
		T extends QueryResultRow = QueryResultRow,
	>(
		sql: string,
		parameters?: readonly unknown[],
		options: StatementExecutionOptions = {},
	): Promise<QueryResult<T>> {
		const refusal = this.openTransferRefusal(options.transfer);
		if (refusal !== undefined) throw refusal;
		const statement = this.executeConnectionStatement<T>(
			this.requireConnection('query execution'),
			sql,
			parameters,
			{
				...options,
				protectBorrowedClientTransaction:
					this.shouldProtectBorrowedClientTransaction(),
			},
		);
		if (
			this.client === undefined ||
			this.scopeState !== undefined ||
			options.transfer !== undefined
		)
			return statement;
		const running = runningStatements.get(this.client) ?? new Set();
		runningStatements.set(this.client, running.add(statement));
		try {
			return await statement;
		} finally {
			running.delete(statement);
		}
	}

	private async executeConnectionStatement<
		T extends QueryResultRow = QueryResultRow,
	>(
		executor: Pool | PoolClient,
		sql: string,
		parameters?: readonly unknown[],
		options: StatementExecutionOptions = {},
	): Promise<QueryResult<T>> {
		const shouldProtect = options.protectBorrowedClientTransaction ?? false;
		if (shouldProtect && isPoolClientLike(executor)) {
			return this.executeConnectionStatementInSavepoint<T>(
				executor,
				sql,
				parameters,
				options,
			);
		}

		const allowedScopeToken = options.allowedScopeToken ?? this.scopeToken;
		if (isPoolClientLike(executor)) {
			this.assertCanUseClient(
				executor,
				allowedScopeToken,
				options.allowAncestorScopeToken ?? false,
				options.allowClosingScope ?? false,
				options.allowPoisonedScope ?? false,
			);
		}

		const managedScope =
			isPoolClientLike(executor) &&
			options.inspectTransactionControl !== false &&
			options.allowPoisonedScope !== true
				? this.findClientScope(executor, allowedScopeToken)
				: undefined;
		if (managedScope !== undefined) {
			return this.runWithScopeStatementLock(managedScope.state, () =>
				this.executeConnectionStatementUnlocked<T>(
					executor,
					sql,
					parameters,
					{ ...options, allowClosingScope: true },
					allowedScopeToken,
				),
			);
		}

		return this.executeConnectionStatementUnlocked<T>(
			executor,
			sql,
			parameters,
			options,
			allowedScopeToken,
		);
	}

	private async executeConnectionStatementUnlocked<
		T extends QueryResultRow = QueryResultRow,
	>(
		executor: Pool | PoolClient,
		sql: string,
		parameters: readonly unknown[] | undefined,
		options: StatementExecutionOptions,
		allowedScopeToken: DbspScopeToken | undefined,
	): Promise<QueryResult<T>> {
		const client = isPoolClientLike(executor) ? executor : undefined;
		if (client) {
			this.assertCanUseClient(
				client,
				allowedScopeToken,
				options.allowAncestorScopeToken ?? false,
				options.allowClosingScope ?? false,
				options.allowPoisonedScope ?? false,
			);
		}

		// A caller's source can reject with any value, `undefined` too.
		let failure: { readonly error: unknown } | undefined;
		let result: QueryResult<T> | undefined;
		try {
			const lost = client && lostPgCheckout(client);
			if (lost) throw lost;
			const rawResult =
				client && options.send
					? ((await options.send(client)) as QueryResult<T>)
					: await this.issueConnectionQuery<T>(
							executor,
							sql,
							parameters,
							options.prepareEligible ?? false,
							this.ownsSerializedClientForPreparedStatementReplay(executor),
							options.positional ?? false,
							options.textResults ?? false,
							options.arrayInput,
							options.nqlArrayCapture,
							options.deferParsers,
							options.serverText,
							options.includes,
						);
			if (client) {
				const session = transactionSessions.get(client);
				if (session?.pendingFailure) delete session.pendingFailure;
			}
			if (options.inspectTransactionControl !== false) {
				await this.assertNoTransactionControlCommand(
					executor,
					rawResult,
					allowedScopeToken,
				);
				if (options.severalCommands !== undefined)
					options.severalCommands(
						Array.isArray(rawResult) ? rawResult.length : 1,
					);
				else
					this.assertNoMultiCommandRawCall(
						executor,
						rawResult,
						allowedScopeToken,
					);
			}
			result = lastQueryResult(rawResult);
		} catch (error) {
			failure = { error };
			if (client && !(error instanceof CsvSourceFailure)) {
				notePgCheckoutError(client, error);
				notePgTransactionQueryError(client, error);
			}
			if (
				client &&
				options.inspectTransactionControl !== false &&
				options.allowPoisonedScope !== true
			) {
				this.poisonClientScope(
					client,
					allowedScopeToken,
					new PgTransactionAbortedError(
						// PostgreSQL's error stays the direct cause for the next calls.
						lostPgCheckout(client)?.cause ??
							(error instanceof CsvSourceFailure ? error.reason : error),
					),
				);
			}
		}

		if (failure !== undefined) {
			throw failure.error;
		}
		if (result === undefined) {
			throw new Error('PostgreSQL returned no query results');
		}
		return result;
	}

	private async executeConnectionStatementInSavepoint<
		T extends QueryResultRow = QueryResultRow,
	>(
		client: PoolClient,
		sql: string,
		parameters?: readonly unknown[],
		options: StatementExecutionOptions = {},
	): Promise<QueryResult<T>> {
		const rawSqlStatement = options.rawSqlStatement ?? false;
		const savepointName = nextSavepointName();
		const scopeToken = this.scopeToken ?? createScopeToken();
		const scopeState = this.scopeState ?? createScopeState();
		const releaseScope = this.enterSavepointScope(
			client,
			scopeToken,
			scopeState,
			'statement',
		);
		try {
			await this.executeConnectionStatement(
				client,
				`SAVEPOINT ${savepointName}`,
				undefined,
				{
					allowedScopeToken: scopeToken,
					inspectTransactionControl: false,
					protectBorrowedClientTransaction: false,
				},
			);
		} catch (error) {
			releaseScope();
			if (isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION)) {
				return this.executeConnectionStatement<T>(client, sql, parameters, {
					...options,
					inspectTransactionControl: options.inspectTransactionControl ?? true,
					protectBorrowedClientTransaction: false,
				});
			}
			throw error;
		}

		let result: QueryResult<T>;
		try {
			result = await this.executeConnectionStatement<T>(
				client,
				sql,
				parameters,
				{
					...options,
					allowedScopeToken: scopeToken,
					inspectTransactionControl: options.inspectTransactionControl ?? true,
					protectBorrowedClientTransaction: false,
				},
			);
		} catch (error) {
			this.closeScope(scopeState);
			try {
				await this.rollbackAndReleaseSavepoint(
					client,
					savepointName,
					scopeToken,
					scopeState,
				);
			} catch (cleanupErr) {
				if (
					lostPgCheckout(client) ||
					(isRawSqlTransactionControlError(error) &&
						isSavepointUnavailableError(cleanupErr))
				) {
					throw error;
				}
				throw createCleanupFailureError(
					protectedStatementCleanupAction(
						rawSqlStatement,
						'savepoint cleanup failed after the protected statement failed; the caller transaction may now be in an unknown state',
					),
					error,
					cleanupErr,
				);
			} finally {
				releaseScope();
			}
			if (isRawSqlTransactionControlError(error)) {
				throw error;
			}
			if (rawSqlStatement) {
				throw addRawSqlTransactionContext(error);
			}
			throw error;
		}
		try {
			this.closeScopeAndAssertChildren(scopeState);
			await this.drainScopeWork(scopeState);
			this.throwIfScopePoisoned(scopeState);
			await this.executeScopeBoundaryStatement(
				client,
				scopeToken,
				scopeState,
				`RELEASE SAVEPOINT ${savepointName}`,
				{
					protectBorrowedClientTransaction: false,
				},
			);
		} catch (releaseErr) {
			throw await this.rollbackSavepointAfterReleaseFailure(
				client,
				savepointName,
				scopeToken,
				scopeState,
				releaseErr,
				protectedStatementCleanupAction(
					rawSqlStatement,
					'RELEASE SAVEPOINT failed after the protected statement succeeded',
				),
			);
		} finally {
			releaseScope();
		}
		return result;
	}

	private async issueConnectionQuery<T extends QueryResultRow>(
		executor: Pool | PoolClient,
		sql: string,
		parameters: readonly unknown[] | undefined,
		prepareEligible: boolean,
		ownsSerializedClientForPreparedStatementReplay = false,
		positional = false,
		textResults = false,
		arrayInput?: ArrayInputCheck,
		nqlArrayCapture?: NqlArrayCapture,
		deferParsers = false,
		serverText = false,
		includes?: JsonValues,
	): Promise<MaybeMultipleQueryResults<T>> {
		const submit = async (
			values?: unknown[],
			name?: string,
		): Promise<MaybeMultipleQueryResults<T>> => {
			const poolOptions = isPoolClientLike(executor)
				? undefined
				: (executor.options as
						| (Pool['options'] & { binary?: boolean })
						| undefined);
			// The physical client of a pool decides its format and its parsers.
			const needsClient =
				arrayInput !== undefined ||
				nqlArrayCapture !== undefined ||
				(poolOptions !== undefined &&
					(positional ||
						(textResults &&
							(poolOptions.binary === true ||
								pg.defaults.binary === true ||
								poolOptions.Client !== undefined ||
								poolOptions.onConnect !== undefined))));
			const asksText = (client: Pool | PoolClient): boolean =>
				textResults && (client as { binary?: boolean }).binary === true;
			if (!positional && !needsClient && !asksText(executor)) {
				if (name !== undefined)
					return executor.query<T>({
						name,
						text: sql,
						...(values !== undefined && { values }),
					});
				return values === undefined
					? executor.query<T>(sql)
					: executor.query<T>(sql, values);
			}
			const query: QueryConfig = {
				text: sql,
				...(positional && { rowMode: 'array' as const }),
				...(name !== undefined && { name }),
				...(values !== undefined && { values }),
				...(serverText && { types: { getTypeParser: () => String } }),
			};
			const submitOnClient = async (
				client: PoolClient,
			): Promise<MaybeMultipleQueryResults<T>> => {
				// pg selects a parser for each position in its row description.
				const deferredParsers: DeferredFieldParser[] = [];
				if (
					positional &&
					!serverText &&
					typeof client.getTypeParser === 'function'
				) {
					query.types = {
						getTypeParser(oid, format) {
							// dbsp converts int8 and numeric from their text, by position.
							if (format === 'text' && (oid === 20 || oid === 1700)) {
								if (deferParsers) deferredParsers.push(asReceived);
								return asReceived;
							}
							const readArray =
								format === 'text' ? exactArrayReaders.get(oid) : undefined;
							if (readArray !== undefined) {
								if (!deferParsers) return readArray;
								deferredParsers.push(readArray);
								return asReceived;
							}
							const parser = client.getTypeParser(oid, format);
							// pg normalizes binary input to a Buffer in object mode.
							// Give the same input to the selected client's parser.
							const parse: DeferredFieldParser =
								format === 'binary'
									? (value) => parser(Buffer.from(value) as unknown as string)
									: (value) => parser(String(value));
							if (deferParsers) {
								deferredParsers.push(parse);
								return asReceived;
							}
							// A distinct list is jsonb.
							if (
								includes?.lists !== undefined &&
								(oid === 114 || oid === 3802)
							)
								return (value: string | Buffer) =>
									new UnreadJson(value, () => parse(value));
							if (format === 'binary') return parse;
							return parser;
						},
					};
				}
				const complete = (
					result: MaybeMultipleQueryResults<T>,
				): MaybeMultipleQueryResults<T> => {
					if (!deferParsers && includes === undefined) return result;
					const last = lastQueryResult(result);
					// Earlier statements of one command also selected parsers.
					const positionParsers =
						deferParsers && query.types !== undefined
							? deferredParsers.slice(
									deferredParsers.length - last.fields.length,
								)
							: undefined;
					if (positionParsers !== undefined)
						deferredResultParsers.set(last, positionParsers);
					if (includes !== undefined)
						readResultIncludes(
							last,
							includes,
							textParserOf(client),
							positionParsers,
						);
					return result;
				};
				const forceText = asksText(client);
				if (
					!forceText &&
					arrayInput === undefined &&
					nqlArrayCapture === undefined
				)
					return complete(await client.query<T>(query));
				return new Promise<MaybeMultipleQueryResults<T>>(
					(completeQuery, reject) => {
						const textQuery = new pg.Query<T>(query, (error, result) => {
							if (error) {
								reject(error);
								return;
							}
							const arrayRows = observedArrays?.();
							if (arrayRows !== undefined)
								capturedNqlArrayResults.set(
									lastQueryResult(result as MaybeMultipleQueryResults<T>),
									arrayRows,
								);
							try {
								completeQuery(complete(result as MaybeMultipleQueryResults<T>));
							} catch (failure) {
								reject(failure);
							}
						});
						const observedArrays =
							nqlArrayCapture === undefined
								? undefined
								: observeNqlArrayResult(textQuery, nqlArrayCapture);
						if (
							forceText ||
							(nqlArrayCapture !== undefined && arrayInput === undefined)
						) {
							const submit = textQuery.submit.bind(textQuery);
							textQuery.submit = (connection) => {
								// pg applies a client's binary default before calling submit.
								if (forceText)
									(textQuery as typeof textQuery & { binary: boolean }).binary =
										false;
								if (arrayInput === undefined) nqlArrayCapture?.recordSql(sql);
								return submit(connection);
							};
						}
						if (arrayInput !== undefined)
							describeArrayInput(
								client,
								textQuery,
								arrayInput,
								nqlArrayCapture?.recordSql,
							);
						client.query(textQuery);
					},
				);
			};
			if (isPoolClientLike(executor)) return submitOnClient(executor);
			if (!needsClient) {
				const result = await executor.query<T>(query);
				if (includes !== undefined)
					readResultIncludes(
						lastQueryResult(result),
						includes,
						textParserOf(executor),
					);
				return result;
			}
			// Prepared-statement replay remains governed by the caller's ownership.
			const client = await connectPgCheckout(executor);
			let releaseError: Error | boolean | undefined;
			try {
				return await queryPgCheckout(client, () => submitOnClient(client));
			} catch (error) {
				releaseError = error instanceof Error ? error : true;
				throw error;
			} finally {
				releasePgCheckout(client, releaseError);
			}
		};
		if (
			this.preparedStatementRegistry !== undefined &&
			arrayInput === undefined &&
			prepareEligible &&
			parameters !== undefined &&
			parameters.length > 0
		) {
			if (
				isPoolClientLike(executor) &&
				isPreparedStatementQuarantined(executor, sql)
			) {
				return submit([...parameters]);
			}
			const admission = this.preparedStatementRegistry.admit(sql);
			if (admission === undefined) {
				return submit([...parameters]);
			}
			let parameterSnapshot: ReplayableParameterSnapshot | undefined;
			let namedAttemptParameters: unknown[];
			try {
				// Only a dbsp-owned serialized client can reach the replay branch. Other
				// modes retain the established shallow copy for their named submission.
				parameterSnapshot = ownsSerializedClientForPreparedStatementReplay
					? captureReplayableParameterSnapshot(parameters)
					: undefined;
				namedAttemptParameters =
					parameterSnapshot === undefined
						? [...parameters]
						: cloneReplayableParameterValues(parameterSnapshot);
			} catch (error) {
				if (admission.reservation !== undefined) {
					try {
						this.preparedStatementRegistry.abort(admission.reservation);
					} catch {
						// A local construction failure remains the observable failure.
					}
				}
				throw error;
			}
			try {
				const result = await submit(namedAttemptParameters, admission.name);
				if (admission.reservation !== undefined)
					this.preparedStatementRegistry.confirm(admission.reservation);
				return result;
			} catch (error) {
				if (admission.reservation !== undefined) {
					try {
						if (
							shouldAbortPreparedStatementReservation(
								error,
								executor,
								admission.name,
							)
						) {
							this.preparedStatementRegistry.abort(admission.reservation);
						} else
							this.preparedStatementRegistry.confirm(admission.reservation);
					} catch {
						// Classifier failure cannot replace the query error or retain a
						// reservation whose outcome we could not establish.
						try {
							this.preparedStatementRegistry.abort(admission.reservation);
						} catch {
							// The original query error remains the observable failure.
						}
					}
				}
				let retryUnnamed = false;
				try {
					if (isPoolClientLike(executor)) {
						const localNameCollision =
							isDriverLocalPreparedStatementNameCollision(
								error,
								admission.name,
							);
						if (
							localNameCollision ||
							shouldQuarantinePreparedStatementInfrastructureError(
								error,
								admission.name,
							)
						) {
							// A verified 26000 is treated as possible client-wide loss because
							// SQLSTATE cannot distinguish a full reset from targeted deallocation;
							// the other verified failures remain text-scoped.
							quarantinePreparedStatement(
								executor,
								sql,
								!localNameCollision &&
									isVerifiedClientWidePreparedStatementLoss(error),
							);
						}
						// A matching 26000/42P05 reports this named statement itself. 0A000
						// has no statement identity, so its replay requires the caller's
						// explicit effect-safety assertion. An aborted or open transaction
						// cannot safely absorb a replay, and an unknown status is treated
						// conservatively as open. The status check is only safe while dbsp
						// owns and serializes this physical client's command queue.
						retryUnnamed =
							canReplayPreparedStatementInfrastructureError(
								error,
								admission.name,
								this.replayInvalidatedPlans,
							) &&
							parameterSnapshot !== undefined &&
							poolClientTransactionOpen(executor) === false &&
							// Entry-time ownership authorizes only the snapshot. Re-read
							// it immediately before queueing an unnamed replay because
							// getPoolInstance() can expose this client mid-flight.
							this.ownsSerializedClientForPreparedStatementReplay(executor);
					}
				} catch {
					// Quarantine classification cannot replace the query error.
				}
				if (retryUnnamed) {
					try {
						return await submit(
							cloneReplayableParameterValues(parameterSnapshot!),
						);
					} catch (replayError) {
						throw new PgPreparedStatementReplayError(
							admission.reservation?.fingerprint ??
								derivePreparedStatementFingerprint(sql),
							error,
							replayError,
						);
					}
				}
				throw error;
			}
		}
		return submit(parameters === undefined ? undefined : [...parameters]);
	}

	private assertNoMultiCommandRawCall<T extends QueryResultRow>(
		executor: Pool | PoolClient,
		result: MaybeMultipleQueryResults<T>,
		allowedScopeToken: DbspScopeToken | undefined,
	): void {
		if (!Array.isArray(result) || !isPoolClientLike(executor)) return;
		const current = this.currentClientScope(executor);
		if (current === undefined || current.token !== allowedScopeToken) return;
		throw this.poisonClientScope(
			executor,
			allowedScopeToken,
			new Error(RAW_SQL_MULTI_COMMAND_MESSAGE, {
				cause: queryResultsMetadata(result),
			}),
		);
	}

	private async assertNoTransactionControlCommand<T extends QueryResultRow>(
		executor: Pool | PoolClient,
		result: MaybeMultipleQueryResults<T>,
		allowedScopeToken: DbspScopeToken | undefined,
	): Promise<void> {
		if (!isPoolClientLike(executor)) return;
		const current = this.currentClientScope(executor);
		if (current === undefined || current.token !== allowedScopeToken) return;
		const controlCause = Array.isArray(result)
			? queryResultsMetadata(result)
			: undefined;
		for (const queryResult of queryResults(result)) {
			if (isPrepareCommandTag(queryResult.command)) {
				await this.assertPrepareDidNotEndTransaction(
					executor,
					allowedScopeToken,
					queryResult,
					controlCause,
				);
				continue;
			}
			if (isTransactionControlCommandTag(queryResult.command)) {
				throw this.poisonClientScopeStack(
					executor,
					new PgRawSqlTransactionControlError(controlCause ?? queryResult),
				);
			}
		}
	}

	private async assertPrepareDidNotEndTransaction<T extends QueryResultRow>(
		client: PoolClient,
		allowedScopeToken: DbspScopeToken | undefined,
		queryResult: QueryResult<T>,
		cause: unknown = queryResult,
	): Promise<void> {
		const probeSavepointName = nextSavepointName();
		try {
			await this.executeConnectionStatement(
				client,
				`SAVEPOINT ${probeSavepointName}`,
				undefined,
				{
					...(allowedScopeToken !== undefined && { allowedScopeToken }),
					inspectTransactionControl: false,
					protectBorrowedClientTransaction: false,
				},
			);
		} catch (error) {
			if (isPgErrorWithCode(error, NO_ACTIVE_SQL_TRANSACTION)) {
				throw this.poisonClientScopeStack(
					client,
					new PgRawSqlTransactionControlError(cause),
				);
			}
			throw error;
		}
		await this.executeConnectionStatement(
			client,
			`RELEASE SAVEPOINT ${probeSavepointName}`,
			undefined,
			{
				...(allowedScopeToken !== undefined && { allowedScopeToken }),
				inspectTransactionControl: false,
				protectBorrowedClientTransaction: false,
			},
		);
	}

	/**
	 * Resolve the explicit schema for a catalog read: an explicit argument, else
	 * the adapter's configured schema, else `undefined` (resolve in-query). NOT a
	 * hard-coded 'public' — an unresolved schema is handled by the SQL, which
	 * finds the table's schema search_path-aware, in the SAME session, so a
	 * non-public search_path and a pooled connection both stay correct.
	 */
	private explicitSchema(schema?: string): string | undefined {
		return schema ?? this.schemaName;
	}

	/**
	 * DDL helpers are invoked by core with declared logical names.  Keep the
	 * model-to-physical boundary here: core deliberately does not know about the
	 * PostgreSQL physical model.  A configured model resolves the names; without one,
	 * the model of the ORM, which core passes, does.  Direct adapter calls without
	 * either remain catalog-level operations and therefore keep their supplied
	 * names.
	 */
	private helperDeclaredNames(schema?: string, callModel?: ModelIR) {
		const model = this.model ?? callModel;
		if (model === undefined) return undefined;
		return createDeclaredNameResolver(
			getCachedPgPhysicalModel(
				model,
				schema ?? this.schemaName ?? 'public',
				this._dbCasing,
			),
		);
	}

	/**
	 * Public compilation APIs receive logical model references.  Do the
	 * addressable inventory check at their boundary so forged/stale plans cannot
	 * fall through to a coincidentally named database object. Query-local names
	 * are deliberately not passed to this method.
	 */
	private assertDeclaredMutationReferences(
		table: string,
		columns: readonly string[],
		options: CompileOptions | undefined,
		model: ModelIR,
	): void {
		const names = this.buildCompileDeps(options, model).declaredNames;
		if (names === undefined) return;
		if (names.table(table) === undefined) {
			throw new Error(
				`Declared table '${table}' is missing from the physical inventory.`,
			);
		}
		for (const column of columns) {
			if (column === '*') continue;
			if (names.column(table, column) === undefined) {
				throw new Error(
					unknownColumnMessage({ kind: 'table', name: table }, column),
				);
			}
		}
	}

	private assertDeclaredPlanReferences(
		plan: PlanReport,
		options: CompileOptions | undefined,
		model: ModelIR,
	): void {
		// The root of a BatchValues plan is an unnest range variable, not a
		// model-backed relation. Its alias and output columns are query-local.
		if (plan.intent?.batchValuesSource !== undefined) return;
		// The check classifies identifiers from the report's intent; a report
		// without one carries no address to check.
		if (plan.intent === undefined) return;
		const names = this.buildCompileDeps(options, model).declaredNames;
		if (names === undefined) return;
		const rootTable = plan.intent?.from ?? plan.rootTable;
		if (names.table(rootTable) === undefined) {
			throw new Error(
				`Declared table '${rootTable}' is missing from the physical inventory.`,
			);
		}
		const select = plan.intent?.select;
		const selectedColumns =
			select?.type === 'fields'
				? select.fields
				: select?.type === 'aggregate'
					? (select.fields ?? [])
					: [];
		for (const column of selectedColumns) {
			if (column === '*') continue;
			if (names.column(rootTable, column) === undefined) {
				throw new Error(
					unknownColumnMessage({ kind: 'table', name: rootTable }, column),
				);
			}
		}
		for (const decision of plan.decisions) {
			const decisionRecord = decision as unknown as {
				type?: string;
				column?: string;
				table?: string;
			};
			if (decisionRecord.type !== 'select') continue;
			const column = decisionRecord.column;
			if (!column || column === '*') continue;
			const table = decisionRecord.table ?? rootTable;
			if (table !== rootTable) continue;
			if (names.column(rootTable, column) === undefined) {
				throw new Error(
					unknownColumnMessage({ kind: 'table', name: rootTable }, column),
				);
			}
		}
	}

	private helperTableName(
		table: string,
		schema?: string,
		model?: ModelIR,
	): string {
		const names = this.helperDeclaredNames(schema, model);
		if (names === undefined) return table;
		const physical = names.table(table);
		if (physical === undefined) {
			throw new Error(
				`Declared table "${table}" is missing from the physical inventory`,
			);
		}
		return physical;
	}

	private helperColumnName(
		table: string,
		column: string,
		schema?: string,
		model?: ModelIR,
	): string {
		const names = this.helperDeclaredNames(schema, model);
		if (names === undefined) return column;
		const physical = names.column(table, column);
		if (physical === undefined) {
			// The adapter has no model of its own: a column that the ORM does not
			// declare is a database name, as in a direct call.
			if (this.model === undefined) return column;
			throw new Error(
				unknownColumnMessage({ kind: 'table', name: table }, column),
			);
		}
		return physical;
	}

	/**
	 * List all indexes on a table by querying pg_indexes.
	 *
	 * @param table - Table name
	 * @param schema - Schema name (defaults to the search_path-resolved schema)
	 */
	async listIndexes(
		table: string,
		schema?: string,
		options?: { namePattern?: string },
		model?: ModelIR,
	): Promise<IndexInfo[]> {
		this.requireConnection('listIndexes');
		const physicalTable = this.helperTableName(table, schema, model);
		const params: unknown[] = [
			physicalTable,
			this.explicitSchema(schema) ?? null,
		];
		let sql =
			'SELECT indexname, indexdef, (SELECT i.oid::pg_catalog.text FROM pg_catalog.pg_class i ' +
			'JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace ' +
			'WHERE i.relname = indexname AND n.nspname = schemaname) AS id FROM pg_catalog.pg_indexes ' +
			`WHERE tablename = $1 AND schemaname = COALESCE($2, ${RESOLVE_TABLE_SCHEMA_SQL('$1')})`;
		if (options?.namePattern) {
			sql += ' AND indexname LIKE $3';
			params.push(options.namePattern);
		}
		sql += ' ORDER BY indexname';
		const result = await this.executeQueryProtectingOpenTransaction<{
			id: string;
			indexname: string;
			indexdef: string;
		}>(sql, params);
		return result.rows.map((row) => {
			const def = row.indexdef;
			const unique = /\bCREATE UNIQUE INDEX\b/i.test(def);
			const methodMatch = /\bUSING\s+(\w+)/i.exec(def);
			const method = methodMatch?.[1] ?? 'btree';
			return {
				id: row.id,
				name: row.indexname,
				definition: def,
				unique,
				method,
			};
		});
	}

	/**
	 * What a caller's index name can designate: the index of that exact name, and
	 * the one declared under it, on `table` or else anywhere in the model.
	 */
	private indexNameCandidates(
		name: string,
		schema: string | undefined,
		table: string | undefined,
		model: ModelIR | undefined,
	): {
		readonly exact: string;
		readonly declared?: { readonly name: string; readonly table: string };
	} {
		const names = this.helperDeclaredNames(schema, model);
		if (table === undefined) {
			const declared = names?.uniqueIndex(name);
			if (declared !== undefined) return { exact: name, declared };
		} else {
			const declared = names?.index(table, name);
			if (declared !== undefined)
				return {
					exact: name,
					declared: {
						name: declared,
						table: this.helperTableName(table, schema, model),
					},
				};
		}
		return { exact: identifierText(catalogName(name)) };
	}

	/**
	 * Check whether the table has an index that the name designates: the index of
	 * that exact name, or the one declared under it.
	 *
	 * @param name - Index name
	 * @param table - Table name
	 * @param schema - Schema name (defaults to the search_path-resolved schema)
	 */
	async indexExists(
		name: string,
		table: string,
		schema?: string,
		model?: ModelIR,
	): Promise<boolean> {
		this.requireConnection('indexExists');
		const { exact, declared } = this.indexNameCandidates(
			name,
			schema,
			table,
			model,
		);
		const physicalTable = this.helperTableName(table, schema, model);
		const result = await this.executeQueryProtectingOpenTransaction<{
			exists: boolean;
		}>(
			'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE indexname = ANY ($1::pg_catalog.text[]) AND tablename = $2 ' +
				`AND schemaname = COALESCE($3, ${RESOLVE_TABLE_SCHEMA_SQL('$2')})) AS exists`,
			[
				[...new Set([exact, declared?.name ?? exact])],
				physicalTable,
				this.explicitSchema(schema) ?? null,
			],
		);
		return result.rows[0]?.exists ?? false;
	}

	/**
	 * Drop the one live index that `target` designates.
	 * Implements TableDDLGeneratorAdapter.dropIndex.
	 */
	async dropIndex(
		target: string | IndexInfo,
		schemaName: string,
		options?: DropIndexOptions,
		table?: string,
		model?: ModelIR,
	): Promise<void> {
		this.requireConnection('dropIndex');
		const physicalTable =
			table === undefined
				? undefined
				: this.helperTableName(table, schemaName, model);
		// pg_temp is the session's alias of a schema with another name.
		const inSchema =
			"CASE WHEN $1::pg_catalog.text = 'pg_temp' THEN n.oid = pg_catalog.pg_my_temp_schema() ELSE n.nspname = $1::pg_catalog.text END";
		const readIndexes = (condition: string, designated: unknown) =>
			this.executeQueryProtectingOpenTransaction<{
				indexname: string;
				tablename: string;
				schemaname: string;
				inschema: boolean;
			}>(
				`SELECT i.relname AS indexname, t.relname AS tablename, n.nspname AS schemaname, ${inSchema} AS inschema ` +
					'FROM pg_catalog.pg_index x ' +
					'JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid ' +
					'JOIN pg_catalog.pg_class t ON t.oid = x.indrelid ' +
					'JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace ' +
					`WHERE ${condition} ORDER BY i.relname`,
				[schemaName, designated],
			);
		if (typeof target !== 'string') {
			const {
				rows: [listed],
			} = await readIndexes('i.oid = $2::pg_catalog.oid', target.id);
			if (listed === undefined) {
				if (options?.ifExists) return;
				throw new InvalidOperationError(
					'dropIndex',
					`the listed index "${target.name}" no longer exists. Nothing was removed.`,
				);
			}
			if (
				!listed.inschema ||
				(physicalTable !== undefined && listed.tablename !== physicalTable)
			)
				throw new InvalidOperationError(
					'dropIndex',
					`the listed index "${listed.indexname}" belongs to table "${listed.schemaname}"."${listed.tablename}", not to ${physicalTable === undefined ? `schema "${schemaName}"` : `table "${schemaName}"."${physicalTable}"`}. Nothing was removed.`,
				);
			await this.executeDDL(
				generateDropIndexSQL(listed.indexname, schemaName, options),
			);
			return;
		}
		const { exact, declared } = this.indexNameCandidates(
			target,
			schemaName,
			table,
			model,
		);
		const { rows } = await readIndexes(
			`${inSchema} AND i.relname = ANY ($2::pg_catalog.text[])`,
			[...new Set([exact, declared?.name ?? exact])],
		);
		const matches = rows.filter((row) =>
			physicalTable === undefined
				? row.indexname === exact || row.tablename === declared?.table
				: row.tablename === physicalTable,
		);
		const [match] = matches;
		if (match === undefined) {
			if (options?.ifExists) return;
			const other = declared !== undefined && declared.name !== exact;
			const missing =
				physicalTable === undefined
					? `schema "${schemaName}" has no index "${exact}"${other ? `, nor "${declared.name}" on table "${declared.table}"` : ''}.`
					: `table "${schemaName}"."${physicalTable}" has no index "${exact}"${other ? ` or "${declared.name}"` : ''}.`;
			const elsewhere = rows.map(
				(row) =>
					` Table "${schemaName}"."${row.tablename}" holds the index "${row.indexname}".`,
			);
			throw new InvalidOperationError(
				'dropIndex',
				`${missing}${elsewhere.join('')} Nothing was removed.`,
			);
		}
		if (matches.length > 1) {
			const on = (name: string | undefined) =>
				`"${name}" on table "${matches.find((row) => row.indexname === name)?.tablename}"`;
			throw new InvalidOperationError(
				'dropIndex',
				`"${exact}" designates two indexes of schema "${schemaName}": ${on(exact)}, which has that exact name, and ${on(declared?.name)}, which the schema declares under it. Nothing was removed. Pass the entry that indexes.list() returns to indexes.drop().`,
			);
		}
		await this.executeDDL(
			generateDropIndexSQL(match.indexname, schemaName, options),
		);
	}

	/**
	 * Return the total storage size of a table in bytes (includes indexes and TOAST).
	 *
	 * The table name is a SQL identifier — it is double-quoted, not parameterized,
	 * because PostgreSQL does not allow parameterized table names in FROM clauses.
	 * With no known schema the table is left unqualified so ::regclass resolves it
	 * through search_path (the same table an unqualified reference would hit).
	 *
	 * @param table - Table name
	 * @param schema - Schema name (defaults to the search_path-resolved schema)
	 */
	async storageSize(
		table: string,
		schema?: string,
		model?: ModelIR,
	): Promise<number> {
		this.requireConnection('storageSize');
		const schemaName = this.explicitSchema(schema);
		const physicalTable = this.helperTableName(table, schema, model);
		// Double any embedded double-quotes to prevent injection.
		const quotedTable = `"${physicalTable.replace(/"/g, '""')}"`;
		const identifier =
			schemaName !== undefined
				? `"${schemaName.replace(/"/g, '""')}".${quotedTable}`
				: quotedTable;
		const result = await this.executeQueryProtectingOpenTransaction<{
			size: string;
		}>(`SELECT pg_total_relation_size($1::regclass)::bigint AS size`, [
			identifier,
		]);
		return Number(result.rows[0]?.size ?? 0);
	}

	// =========================================================================
	// Table transfer
	// =========================================================================

	exportCsv(
		table: string,
		schemaName: string,
		format: CsvFormat,
		model: ModelIR,
	): CsvExport {
		const columns = this.declaredColumnNames(table, model);
		const sql = copyToSql(
			this.transferTarget(table, schemaName, columns, model),
			format,
		);
		this.assertTransferPlace('exportCsv');
		const adapter = this;
		let begun = false;
		let rowCount: number | undefined;

		async function* read(): AsyncGenerator<Uint8Array, void, undefined> {
			type Opened = { readonly copy: CopyOut; readonly transfer: OpenTransfer };
			let open!: (opened: Opened) => void;
			const opening = new Promise<Opened>((resolve) => {
				open = resolve;
			});
			let endReading!: () => void;
			const readingEnded = new Promise<void>((resolve) => {
				endReading = resolve;
			});
			const done = adapter.runTransfer(
				'exportCsv',
				true,
				async (held, transfer) => {
					const settings = await held.executeQueryProtectingOpenTransaction<
						unknown[]
					>(EXPORT_SETTINGS_SQL, undefined, { ...SERVER_TEXT, transfer });
					assertExportSettings(settings.rows[0] ?? []);
					const result = await held.executeQueryProtectingOpenTransaction(
						sql,
						undefined,
						{
							transfer,
							send: async (client) => {
								transfer.interruption.check();
								const copy = copyOut(client, sql, transfer.interruption);
								transfer.release = copy.discard;
								open({ copy, transfer });
								try {
									const count = await copy.confirmed;
									// PostgreSQL can be done long before the reader is.
									await transfer.interruption.until(readingEnded);
									return copyResult(count);
								} finally {
									transfer.release = undefined;
								}
							},
						},
					);
					return result.rowCount ?? 0;
				},
			);
			done.catch(() => undefined);
			const opened = await Promise.race([opening, done]);
			if (typeof opened === 'number')
				throw new Error('PostgreSQL ended an export before its first byte');
			const { copy, transfer } = opened;
			// Whether the reader has the hand: it can leave there, by an error too.
			let yielded = false;
			try {
				if (format.header) {
					yielded = true;
					yield csvHeaderRecord(columns, format);
					yielded = false;
				}
				for (;;) {
					const chunk = await copy.read();
					if (chunk === undefined) break;
					yielded = true;
					yield chunk;
					yielded = false;
				}
				endReading();
				rowCount = await done;
			} catch (error) {
				// The transaction ends first. Its error says more than that of a read.
				if (!yielded) await done;
				throw error;
			} finally {
				if (yielded) {
					if (adapter.client === undefined) {
						const left = new Error('The export was left before its end');
						transfer.stop(left);
						await done.catch((error) => {
							if (error !== left) throw error;
						});
					} else {
						copy.discard();
						endReading();
						await done;
					}
				}
			}
		}

		return {
			get rowCount() {
				return rowCount;
			},
			[Symbol.asyncIterator]() {
				if (begun)
					throw new InvalidOperationError(
						'exportCsv',
						'An export can be read once. Call exportCsv() again for another one.',
					);
				begun = true;
				return read();
			},
		};
	}

	importCsv(
		table: string,
		schemaName: string,
		source: CsvSource,
		format: CsvFormat,
		model: ModelIR,
	): Promise<number> {
		const imported = this.importRows(
			table,
			schemaName,
			source,
			format,
			model,
			// The scope that ended reports an import that nobody awaits.
			() => void imported.catch(() => undefined),
		).catch((error) => {
			throw error instanceof CsvSourceFailure ? error.reason : error;
		});
		return imported;
	}

	private async importRows(
		table: string,
		schemaName: string,
		source: CsvSource,
		format: CsvFormat,
		model: ModelIR,
		onStop: () => void,
	): Promise<number> {
		this.requireConnection('importCsv');
		this.assertTransferPlace('importCsv');
		const declared = this.declaredColumnNames(table, model);
		const prepare = async (
			reader: CsvSourceReader,
			interruption: Interruption,
		) => {
			const next = () => interruption.until(reader.next());
			const { columns, rest } = format.header
				? await readCsvHeader(next, format, declared)
				: { columns: declared, rest: undefined };
			const target = this.transferTarget(table, schemaName, columns, model);
			return { sql: copyFromSql(target, format), rest };
		};
		type Prepared = Awaited<ReturnType<typeof prepare>>;
		const send = async (
			held: PgAdapter<DB>,
			transfer: OpenTransfer,
			reader: CsvSourceReader,
			{ sql, rest }: Prepared,
		): Promise<number> => {
			const result = await held.executeQueryProtectingOpenTransaction(
				sql,
				undefined,
				{
					transfer,
					send: async (client) =>
						copyResult(await sendRows(client, sql, rest, reader, transfer)),
				},
			);
			return result.rowCount ?? 0;
		};
		if (this.client === undefined) {
			const reader = new CsvSourceReader(source);
			try {
				// A slow source holds no connection of the pool before its first row.
				const prepared = await prepare(reader, new Interruption());
				return await this.runTransfer('importCsv', false, (held, transfer) =>
					send(held, transfer, reader, prepared),
				);
			} finally {
				reader.close();
			}
		}
		return this.runTransfer(
			'importCsv',
			false,
			async (held, transfer) => {
				// The source runs code of the caller: the client is reserved around it.
				const reader = new CsvSourceReader(source);
				try {
					return await send(
						held,
						transfer,
						reader,
						await prepare(reader, transfer.interruption),
					);
				} finally {
					reader.close();
				}
			},
			onStop,
		);
	}

	private declaredColumnNames(table: string, model: ModelIR): string[] {
		return (model.getTable(table)?.columns ?? []).map(({ name }) => name);
	}

	private transferTarget(
		table: string,
		schemaName: string,
		columns: readonly string[],
		model: ModelIR,
	): CsvCopyTarget {
		// As a query of this ORM: a model of the adapter itself does not count.
		const names = createDeclaredNameResolver(
			getCachedPgPhysicalModel(model, schemaName, this._dbCasing),
		);
		return {
			schema: schemaName,
			table: declaredTableName(names, table),
			columns: columns.map((column) =>
				declaredColumnName(names, table, column),
			),
		};
	}

	/**
	 * Run a transfer on the connection of this adapter. On a pool, or for an export
	 * on a client without a transaction, it gets a transaction of its own.
	 */
	private async runTransfer<T>(
		operation: TransferOperation,
		needsTransaction: boolean,
		body: (adapter: PgAdapter<DB>, transfer: OpenTransfer) => Promise<T>,
		onStop?: () => void,
	): Promise<T> {
		this.requireConnection(operation);
		const { client } = this;
		const inTransaction = () =>
			this.transaction((tx) =>
				(tx as unknown as PgAdapter<DB>).runTransfer(
					operation,
					needsTransaction,
					body,
					onStop,
				),
			);
		if (client === undefined) return inTransaction();
		const { transfer, close } = this.openTransfer(client, operation, onStop);
		try {
			await this.runningStatement(client, transfer.interruption);
			if (
				!needsTransaction ||
				this.adapterManagedTransaction ||
				poolClientTransactionOpen(client) === true
			)
				return await body(this, transfer);
			if (!this.managedTransactions)
				throw new InvalidOperationError(
					operation,
					`${operation}() needs a transaction, and none is open on this client. Send BEGIN before it, or pass managedTransactions: true to let dbsp open one.`,
				);
		} finally {
			close();
		}
		// It takes the client before it waits, so nothing comes in between.
		return inTransaction();
	}

	/** Reserve the client at once: later operations are refused, and do not wait. */
	private openTransfer(
		client: PoolClient,
		operation: TransferOperation,
		onStop: (() => void) | undefined,
	): { readonly transfer: OpenTransfer; readonly close: () => void } {
		const refusal = this.openTransferRefusal();
		if (refusal !== undefined) throw refusal;
		const current = this.currentClientScope(client);
		if (
			this.scopeToken !== undefined ||
			current?.kind !== 'statement-savepoint'
		)
			this.assertCanUseClient(client);
		if ((openCursors.get(client)?.size ?? 0) > 0)
			throw new InvalidOperationError(
				operation,
				`${operation}() cannot start while a stream() is open on its connection. Read the stream to its end, or leave it, before.`,
			);
		this.assertTransferPlace(operation);

		const scopes = (activeClientScopes.get(client) ?? []).filter(
			({ kind }) => kind !== 'statement-savepoint',
		);
		const interruption = new Interruption();
		let closed = false;
		let settle!: () => void;
		const settled = new Promise<void>((resolve) => {
			settle = resolve;
		});
		const transfer: OpenTransfer = {
			interruption,
			onStop,
			scopes,
			release: undefined,
			closed: settled,
			stop: (reason, ending) => {
				if (closed) return;
				closed = true;
				// A pinned connection outlives a transaction opened from it.
				for (const scope of scopes)
					if (scope.kind !== 'pinned-connection' || scope === scopes.at(-1))
						this.poisonScopeState(scope.state, reason);
				if (
					(scopes[0]?.kind === 'pinned-connection' &&
						scopes[0].state !== ending) ||
					!closePgCheckout(client, reason)
				)
					transfer.release?.();
				onStop?.();
				interruption.fail(reason);
			},
		};
		const onEnd = () =>
			interruption.fail(
				lostPgCheckout(client) ??
					new Error(`The PostgreSQL connection ended during ${operation}()`),
			);
		client.on?.('end', onEnd);
		for (const { state } of scopes) state.transfer = transfer;
		openTransfers.set(client, transfer);
		return {
			transfer,
			close: () => {
				closed = true;
				client.removeListener?.('end', onEnd);
				for (const { state } of scopes) state.transfer = undefined;
				openTransfers.delete(client);
				settle();
			},
		};
	}

	/** Why this adapter cannot send: a transfer, other than its own, is open. */
	private openTransferRefusal(own?: OpenTransfer): Error | undefined {
		const open = this.client && openTransfers.get(this.client);
		return open === undefined || open === own
			? undefined
			: new Error(TRANSFER_OPEN_MESSAGE);
	}

	/** Wait for the statement that runs on the client, and those before it. */
	private async runningStatement(
		client: PoolClient,
		interruption: Interruption,
	): Promise<void> {
		if (this.scopeState !== undefined) {
			const running = this.scopeState.statementLock.tail;
			if (running !== undefined) await interruption.until(running);
			return;
		}
		const running = runningStatements.get(client);
		if (running?.size)
			await interruption.until(Promise.allSettled([...running]));
	}

	/** End a transfer that a callback left open, and wait until its client is free. */
	private async endOpenTransfer(): Promise<Error | undefined> {
		const transfer = this.client && openTransfers.get(this.client);
		if (transfer === undefined) return undefined;
		const notAwaited = new Error(TRANSFER_NOT_AWAITED_MESSAGE);
		transfer.stop(notAwaited);
		await transfer.closed;
		return notAwaited;
	}

	/** Without a transaction, a `COPY` can be confirmed while it is being stopped. */
	private assertTransferPlace(operation: TransferOperation): void {
		const { client } = this;
		if ((client as { pipeline?: unknown } | undefined)?.pipeline)
			throw new InvalidOperationError(
				operation,
				`${operation}() does not run on a client in pipeline mode: the driver would send other statements inside the COPY.`,
			);
		if (
			client !== undefined &&
			(this.adapterManagedPinnedConnection ||
				(pinnedCallbacks.get(client) ?? 0) > 0) &&
			poolClientTransactionOpen(client) !== true
		)
			throw new InvalidOperationError(
				operation,
				`${operation}() does not run on a pinned connection without a transaction. Call it in transaction(), which can be opened from the pinned connection.`,
			);
	}

	/**
	 * Generate SQL for TRUNCATE TABLE.
	 * Implements TableDDLGeneratorAdapter.generateTruncate.
	 */
	generateTruncate(
		table: string,
		schemaName: string,
		options?: TruncateOptions,
		model?: ModelIR,
	): string {
		return generateTruncateSQL(
			this.helperTableName(table, schemaName, model),
			schemaName ?? this.schemaName,
			options,
		);
	}

	/**
	 * Generate SQL for VACUUM.
	 * Implements TableDDLGeneratorAdapter.generateVacuum.
	 */
	generateVacuum(
		table: string,
		schemaName: string,
		options?: VacuumOptions,
		model?: ModelIR,
	): string {
		return generateVacuumSQL(
			this.helperTableName(table, schemaName, model),
			schemaName ?? this.schemaName,
			options,
		);
	}

	/**
	 * Generate SQL for ALTER TABLE ... ALTER COLUMN.
	 * Implements TableDDLGeneratorAdapter.generateAlterColumn.
	 */
	generateAlterColumn(
		table: string,
		schemaName: string,
		column: string,
		options: AlterColumnOptions,
		model?: ModelIR,
	): string {
		return generateAlterColumnSQL(
			this.helperTableName(table, schemaName, model),
			schemaName ?? this.schemaName,
			this.helperColumnName(table, column, schemaName, model),
			options,
		);
	}

	/**
	 * Generate SQL for CREATE INDEX.
	 * Implements TableDDLGeneratorAdapter.generateCreateIndex.
	 */
	generateCreateIndex(
		table: string,
		schemaName: string,
		input: CreateIndexOptions,
		purpose?: 'execute',
		model?: ModelIR,
	): string {
		const options = normalizeCreateIndexOptions(input);
		if (purpose === 'execute' && options.concurrently && this.inTransaction) {
			throw new InvalidOperationError(
				'createIndex',
				'CREATE INDEX CONCURRENTLY cannot run inside a transaction block',
			);
		}
		const names = this.helperDeclaredNames(schemaName, model);
		const physicalOptions =
			names === undefined
				? { ...options, name: identifierText(catalogName(options.name)) }
				: {
						...options,
						name:
							names.index(table, options.name) ??
							identifierText(catalogName(options.name)),
						columns: options.columns.map((column) =>
							typeof column === 'string'
								? this.helperColumnName(table, column, schemaName, model)
								: column,
						),
						...(options.include !== undefined && {
							include: options.include.map((column) =>
								this.helperColumnName(table, column, schemaName, model),
							),
						}),
						...(options.opclass !== undefined && {
							opclass: Object.fromEntries(
								Object.entries(options.opclass).map(([column, opclass]) => [
									this.helperColumnName(table, column, schemaName, model),
									opclass,
								]),
							),
						}),
					};
		return generateCreateIndexSQL(
			this.helperTableName(table, schemaName, model),
			schemaName ?? this.schemaName,
			physicalOptions,
			{
				caps: this.dialectCapabilities,
				targetVersion: getPostgresqlCapabilitiesTargetVersion(
					this.dialectCapabilities,
				),
			},
		);
	}

	// =========================================================================
	// Validation
	// =========================================================================

	/**
	 * Validate an identifier (table name, column name, schema name).
	 */
	validateIdentifier(value: string, type: string): void {
		// Cast to expected type union
		const identifierType = type as 'table' | 'column' | 'schema' | 'alias';
		validateIdentifier(value, identifierType);
	}
}

// ============================================================================
// Factory Function
// ============================================================================

const pgAdapterMethods = Object.entries(
	Object.getOwnPropertyDescriptors(PgAdapter.prototype),
);
const pgAdapterMethodNames = new Set(pgAdapterMethods.map(([name]) => name));
const pgAdapterFunctions: [string, unknown][] = [];
const pgAdapterAccessors: [string, unknown, unknown][] = [];
for (const [name, descriptor] of pgAdapterMethods) {
	if ('value' in descriptor) pgAdapterFunctions.push([name, descriptor.value]);
	else pgAdapterAccessors.push([name, descriptor.get, descriptor.set]);
}
const pgCompilerPrototype: object = Object.freeze(
	Object.create(
		null,
		Object.fromEntries(
			pgAdapterMethods.filter(
				([name]) =>
					name !== 'constructor' &&
					name !== 'dialectCapabilities' &&
					name !== 'dbCasing',
			),
		),
	),
);
const pgDialectCapabilityNames = Object.keys(POSTGRESQL_CAPABILITIES);
const pgCompileCapabilityNames = [
	'supportsReturning',
	'supportsSchemas',
	'supportsRecursiveCTE',
	'supportsWindowFunctions',
	'supportsArrayType',
	'supportsBatchDuplicateMatchCheck',
	'supportsInsertMatchInput',
	'supportsSetOperationTail',
] as const;

function ownData(object: object, key: string): { value: unknown } | undefined {
	const descriptor = Object.getOwnPropertyDescriptor(object, key);
	return descriptor && 'value' in descriptor
		? (descriptor as { value: unknown })
		: undefined;
}

let lastDialectCapture:
	| (DialectCapabilities & Readonly<Record<string, unknown>>)
	| undefined;

function captureDialectCapabilities(): DialectCapabilities | undefined {
	if (
		isProxy(POSTGRESQL_CAPABILITIES) ||
		Object.getPrototypeOf(POSTGRESQL_CAPABILITIES) !== Object.prototype
	)
		return;
	let changed: Record<string, unknown> | undefined;
	for (const name of pgDialectCapabilityNames) {
		const field = ownData(POSTGRESQL_CAPABILITIES, name);
		if (
			!field ||
			(typeof field.value === 'object' && field.value !== null) ||
			typeof field.value === 'function'
		)
			return;
		if (
			!lastDialectCapture ||
			!Object.is(lastDialectCapture[name], field.value)
		) {
			changed ??= Object.assign(
				Object.create(null) as Record<string, unknown>,
				lastDialectCapture,
			);
			changed[name] = field.value;
		}
	}
	if (changed)
		lastDialectCapture = Object.freeze(changed) as typeof lastDialectCapture;
	return lastDialectCapture;
}

function capturePgCompileCapabilities(
	source: unknown,
): CapturedCompiler['compileCapabilities'] | undefined {
	if (
		!source ||
		typeof source !== 'object' ||
		isProxy(source) ||
		Object.getPrototypeOf(source) !== Object.prototype
	)
		return;
	const captured = Object.create(null);
	for (const name of pgCompileCapabilityNames) {
		const field = ownData(source, name);
		if (typeof field?.value !== 'boolean') return;
		captured[name] = field.value;
	}
	return Object.freeze(captured);
}

/**
 * Create a PgAdapter from a pg Pool instance.
 *
 * @param pool - pg Pool instance
 * @param options - Optional configuration
 * @returns A new PgAdapter instance
 *
 * @example
 * ```typescript
 * import { Pool } from 'pg';
 * import { createPgAdapter } from '@dbsp/adapter-pgsql';
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * const adapter = createPgAdapter(pool);
 *
 * // With naming convention
 * const adapter = createPgAdapter(pool, { dbCasing: 'snake_case' });
 * ```
 */
export function createPgAdapter<DB = unknown>(
	pool: Pool,
	options?: PgPoolAdapterOptions,
): PgAdapter<DB>;
export function createPgAdapter<DB = unknown>(
	client: PoolClient,
	options: PgBorrowedClientAdapterOptions,
): PgAdapter<DB>;
export function createPgAdapter<DB = unknown>(
	connection: Pool | PoolClient,
	options?: PgPoolAdapterOptions | PgBorrowedClientAdapterOptions,
): PgAdapter<DB> {
	// Validate this descriptor-backed option before the ownership guard performs
	// any `in` checks on caller-owned options.
	readReplayInvalidatedPlansOption(options);
	if (isPoolClientLike(connection)) {
		if (!hasBorrowedClientOption(options)) {
			throw new Error(
				'createPgAdapter() received a pg PoolClient. Pass borrowedClient: true ' +
					'to declare that the caller owns this connection.',
			);
		}
	} else if (hasBorrowedClientOption(options)) {
		throw new Error(
			'createPgAdapter() received borrowedClient: true with a pg Pool. ' +
				'Pass a PoolClient when borrowing a caller-owned connection.',
		);
	}
	return createPgsqlAdapterFromConstructionOptions<DB>(
		connection,
		options ?? {},
	);
}

/**
 * Creates a connectionless PgAdapter for SQL generation without a database connection.
 *
 * All compilation methods (compile, compileInsert, etc.), createDump(), and generateDDL()
 * work normally; compilation needs a model, given here or in the compile options (the ORM
 * passes its schema's model). The adapter has the full PgAdapter surface; database
 * operations refuse at runtime until it is constructed with a connection via
 * createPgAdapter(pool).
 *
 * @example
 * ```typescript
 * import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
 * import { createOrm } from '@dbsp/core';
 *
 * const adapter = createPgCompileOnlyAdapter();
 * const orm = createOrm({ model, adapter });
 * const dump = await orm.select('users').dump();
 * console.log(dump.sql);
 * ```
 */
export function createPgCompileOnlyAdapter<DB = unknown>(
	options?: PgCompileOnlyAdapterOptions,
): PgAdapter<DB> {
	return new PgAdapter<DB>(undefined, options);
}
