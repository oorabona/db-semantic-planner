/**
 * PostgreSQL CHECK constraint and column-default canonicalisation.
 */
import { randomUUID } from 'node:crypto';
import { emitWarning, ModelIRImpl } from '@dbsp/core';
import {
	assertDeclaredEnumMapIdentity,
	requireServerBoolean,
} from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	DialectCapabilities,
	EnumIR,
	IndexIR,
	ModelIR,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import { getCheckConstraintDatabaseName } from './check-constraint-name.js';
import {
	isCheckConstraintNotValid,
	renderCheckConstraintClause,
	stripNotValidSuffix,
} from './check-expression.js';
import { columnDbTypesDiffer, emitsLiveBuiltInType } from './db-type.js';
import { generateColumnDef } from './ddl/ddl-generator.js';
import { generateEnumTypesPhase } from './ddl/phases/enum-types.js';
import { generateSequencesPhase } from './ddl/phases/sequences.js';
import { type PhaseContext, sup } from './ddl/phases/types.js';
import {
	formatSqlDefault,
	quoteCollation,
	quoteIdent,
} from './ddl/phases/utils.js';
import { indexComparisonKey, indexReplacementKey } from './ddl/schema-diff.js';
import { mapColumnType } from './ddl/type-mapping.js';
import {
	type ExpressionGroupHost,
	ExpressionGroups,
	type ExpressionScope,
	type ExpressionUnit,
	groupsAreOff,
	type RenderedTextRead,
} from './expression-groups.js';
import {
	type EngineCanonicalExpression,
	engineCanonicalSqlDefault,
	isEngineCanonicalCheck,
	markEngineCanonicalCheck,
	markEngineCanonicalIndex,
} from './expression-provenance.js';
import { pgGroupedTextSender } from './grouped-text.js';
import type { PgRollbackOnlyScope } from './pgsql-adapter.js';
import {
	defaultFactsOf,
	sameDefaultByFact,
	sequenceOfDefault,
	withDefaultFactsOf,
} from './schema-binding.js';
import {
	type PgScratchDdlRunner,
	type PgScratchFacts,
	pgScratchDdlRunner,
} from './transition/generated-ddl-settings.js';
import type { TransitionJournalQueryable } from './transition/journal.js';
import { escapeDiagnosticText, validateCheckExpression } from './validate.js';

export interface CheckConstraintCanonicalizationWarning {
	readonly table: string;
	readonly kind: 'check_constraint';
	readonly name: string;
	readonly constraint: string;
	readonly message: string;
	readonly cause: unknown;
}

export interface ColumnDefaultCanonicalizationWarning {
	readonly table: string;
	readonly kind: 'column_default';
	readonly name: string;
	readonly message: string;
	readonly cause: unknown;
	readonly outcome?: 'unavailable' | 'rejected' | 'refused';
	/** Whether this warning represents a raw fallback or absent counterpart. */
	readonly comparison: 'raw' | 'unpaired';
	/** Present when the default could not be paired with the opposite model side. */
	readonly side?: 'desired' | 'database';
}

export interface IndexPredicateCanonicalizationWarning {
	readonly table: string;
	readonly kind: 'index_predicate';
	readonly name: string;
	readonly message: string;
	readonly cause: unknown;
	readonly outcome: 'unavailable' | 'rejected' | 'refused';
	/** No canonical text is used for this predicate: its input text is compared, or the comparison is refused. */
	readonly comparison: 'raw';
	readonly side?: 'desired' | 'database';
}

export type ExpressionCanonicalizationWarning =
	| CheckConstraintCanonicalizationWarning
	| ColumnDefaultCanonicalizationWarning
	| IndexPredicateCanonicalizationWarning;

export interface CanonicalizeCheckConstraintsOptions {
	/** Database schema that owns the target tables and target-scoped enum types. */
	readonly schemaName?: string;
	/** Called when PostgreSQL CHECK canonicalisation fails and raw comparison is used. */
	readonly onWarning?: (
		warning: CheckConstraintCanonicalizationWarning,
	) => void;
	/** Throw instead of falling back to raw comparison when canonicalisation fails. */
	readonly requireCanonicalization?: boolean;
	/** Skip CHECK scratch work when the caller's dialect does not support CHECK DDL. */
	readonly canonicalizeCheckConstraints?: boolean;
	/** Capabilities used to generate the migration this scope is staging for. */
	readonly dialectCapabilities?: DialectCapabilities;
}

export interface CanonicalizeExpressionSurfacesOptions
	extends Omit<CanonicalizeCheckConstraintsOptions, 'onWarning'> {
	/** Called when a CHECK, a column default or an index predicate is not canonicalised. */
	readonly onWarning?: (warning: ExpressionCanonicalizationWarning) => void;
}

type CanonicalizationOptions =
	| CanonicalizeCheckConstraintsOptions
	| CanonicalizeExpressionSurfacesOptions;

interface CheckConstraintTarget {
	readonly modelKey: string;
	readonly modelTable: TableIR;
	readonly dbTable?: TableIR;
	readonly dbTableName: string;
	readonly checks: readonly CheckConstraintIR[];
	readonly dbCheckNames: readonly string[];
}

interface ColumnDefaultTarget {
	readonly modelKey: string;
	readonly modelTable: TableIR;
	readonly dbTable: TableIR;
	readonly dbTableName: string;
	readonly columns: readonly TableIR['columns'][number][];
}

interface DesiredIndexPredicateTarget {
	readonly modelKey: string;
	readonly modelTable: TableIR;
	readonly dbTable?: TableIR;
	readonly dbTableName: string;
	readonly index: IndexIR;
	readonly predicate: string;
}

interface DatabaseIndexPredicateTarget {
	readonly tableName: string;
	readonly index: IndexIR;
	readonly predicate: string;
}

const pgsqlCanonicalizationScopeBrand: unique symbol = Symbol(
	'dbsp.pgsql.canonicalization-scope',
);

const expressionIndexPredicateCanonicalizationUnavailable = new Error(
	'Partial-index predicates on expression-keyed indexes are not canonicalized.',
);

/**
 * The rollback-only PostgreSQL scope required by canonicalization scratch DDL.
 *
 * `SET LOCAL` and `ON COMMIT DROP` only have the required lifetime inside this
 * branded scope.  A plain auto-commit implementation cannot satisfy it.
 */
export type PgsqlCanonicalizationScope = ExpressionGroupHost & {
	transaction<T>(
		fn: (scope: PgsqlCanonicalizationScope) => Promise<T>,
	): Promise<T>;
	underCatalogPath<T>(
		fn: (scope: PgsqlCanonicalizationScope) => Promise<T>,
	): Promise<T>;
	/** Read, once per scratch transaction, what it found when it opened. */
	scratchFacts(): Promise<PgScratchFacts>;
	readonly [pgsqlCanonicalizationScopeBrand]: typeof pgsqlCanonicalizationScopeBrand;
};

/** The comparison result for one CHECK owned by an application assertion. */
export type OwnedCheckState =
	| 'healthy'
	| 'absent'
	| 'unrenderable'
	| 'definition-mismatch'
	| 'unvalidated';

export interface OwnedTableCheckRequest {
	readonly physicalName: string;
	readonly expression: string;
}

export interface RenderedOwnedTableCheck {
	readonly physicalName: string;
	readonly state: OwnedCheckState;
}

interface OwnedTableChecks {
	readonly physicalTable: string;
	readonly checks: readonly OwnedTableCheckRequest[];
}

/** Run owned-CHECK rendering inside an adapter-created rollback-only scope. */
export function renderOwnedTableChecksInScratchScope(
	adapter: PgRollbackOnlyScope,
	request: OwnedTableChecks & {
		readonly schema: string;
		readonly tempPrefix: string;
	},
): Promise<readonly RenderedOwnedTableCheck[]> {
	return renderOwnedTableChecks(canonicalizationScope(adapter), request);
}

/**
 * Render the owned CHECKs of several tables, one result per table. The
 * questions of all tables are sent together when PostgreSQL accepts them.
 */
export async function renderOwnedChecksInScratchScope(
	adapter: PgRollbackOnlyScope,
	schema: string,
	tables: readonly OwnedTableChecks[],
	tempPrefix: string,
): Promise<readonly (readonly RenderedOwnedTableCheck[])[]> {
	const scope = canonicalizationScope(adapter);
	const requests = tables.map((table, index) => ({
		...table,
		schema,
		tempPrefix: `${tempPrefix}_${index}`,
	}));
	const together = await askOwnedChecksTogether(scope, requests);
	const rendered: (readonly RenderedOwnedTableCheck[])[] = [];
	for (const [index, request] of requests.entries())
		rendered.push(
			await renderOwnedTableChecks(
				scope,
				request,
				together && {
					live: together.live[index]!,
					groups: together.groups,
				},
			),
		);
	return rendered;
}

/** Undefined when each table must ask PostgreSQL itself. */
async function askOwnedChecksTogether(
	scope: PgsqlCanonicalizationScope,
	requests: readonly OwnedTableChecksRequest[],
): Promise<
	| {
			readonly live: readonly LiveTableChecks[];
			readonly groups: ExpressionGroups;
	  }
	| undefined
> {
	if (scope.sendGroupedText === undefined || groupsAreOff()) return undefined;
	await scope.pinSettings();
	const facts = await scope.scratchFacts();
	if (!facts.mayCreateTemp) return undefined;
	let live: readonly LiveTableChecks[];
	try {
		live = await deparseOwnedTableChecks(scope, requests);
	} catch (error) {
		if (isExpressionGroupRefusal(error)) return undefined;
		throw error;
	}
	const groups = new ExpressionGroups(
		scope,
		facts,
		createCheckCanonicalizationNameScope().tempPrefix,
		isExpressionGroupRefusal,
	);
	await groups.prepare(
		requests.flatMap((request, index) => {
			const unit = ownedChecksUnit(request, live[index]!);
			return unit === undefined ? [] : [unit];
		}),
	);
	return { live, groups };
}

/** Mint canonicalization provenance from a rollback-only scope. */
export function canonicalizationScope(
	adapter: RawScratchScope,
): PgsqlCanonicalizationScope {
	return bindCanonicalizationScope(adapter, pgScratchDdlRunner());
}

/** The part of a rollback-only scope that canonicalization builds on. */
type RawScratchScope = {
	executeRaw<T = unknown>(
		sql: string,
		parameters?: readonly unknown[],
	): Promise<T[]>;
	transaction<T>(fn: (scope: RawScratchScope) => Promise<T>): Promise<T>;
};

function bindCanonicalizationScope(
	adapter: RawScratchScope,
	runScratchDdl: PgScratchDdlRunner,
	strings: { pinned?: 'on' } = {},
): PgsqlCanonicalizationScope {
	const scope: PgsqlCanonicalizationScope = {
		executeRaw: (sql, parameters) => adapter.executeRaw(sql, parameters),
		executeScratchDdl: (sql) =>
			runScratchDdl(rawExecutor(adapter), sql, strings.pinned),
		transaction: <T>(fn: (scope: PgsqlCanonicalizationScope) => Promise<T>) =>
			adapter.transaction((tx) =>
				fn(bindCanonicalizationScope(tx, runScratchDdl, strings)),
			),
		readRendered: ({ sql, parameters }) => adapter.executeRaw(sql, parameters),
		pinSettings: async () => {
			await adapter.executeRaw("SET LOCAL standard_conforming_strings TO 'on'");
			strings.pinned = 'on';
		},
		underCatalogPath: <T>(
			fn: (scope: PgsqlCanonicalizationScope) => Promise<T>,
		) => deparseWithCatalogSearchPath(scope, fn),
		readBackViewName: () =>
			`_dbsp_read_back_${randomUUID().replaceAll('-', '')}`,
		scratchCopyName: (own) => own,
		aside: (fn) => fn(scope),
		announce: async () => {},
		sendGroupedText: pgGroupedTextSender(adapter),
		scratchFacts: () => runScratchDdl.facts(rawExecutor(adapter)),
		[pgsqlCanonicalizationScopeBrand]: pgsqlCanonicalizationScopeBrand,
	};
	return scope;
}

function rawExecutor(adapter: RawScratchScope): TransitionJournalQueryable {
	return {
		query: async (sql: string, parameters?: readonly unknown[]) => ({
			rows: await (parameters === undefined
				? adapter.executeRaw<Record<string, unknown>>(sql)
				: adapter.executeRaw<Record<string, unknown>>(sql, parameters)),
		}),
	};
}

/** Only deparse readers below may mint this provenance brand. */
function engineCanonicalExpression(value: string): EngineCanonicalExpression {
	return value as EngineCanonicalExpression;
}

interface CheckCanonicalizationNameScope {
	readonly tempPrefix: string;
}

const TEMP_TABLE_UNAVAILABLE_SQLSTATE_CODES = new Set([
	'42501', // insufficient_privilege
	'0A000', // feature_not_supported, e.g. temporary tables during recovery
]);

const TRANSACTION_INTEGRITY_OR_CLEANUP_SQLSTATE_CODES = new Set([
	'25P01', // no_active_sql_transaction
	'25P02', // in_failed_sql_transaction
	'3B001', // invalid_savepoint_specification
	'25006', // read_only_sql_transaction
]);

type ExpressionStatement =
	| 'alter_column_set_default'
	| 'add_check_constraint'
	| 'create_partial_index'
	| 'read_back';

/**
 * Keep the source statement in a wrapper we own. PostgreSQL errors can be
 * frozen or non-extensible, and transaction cleanup may wrap them.
 */
class TaggedExpressionRejection extends Error {
	constructor(
		readonly statement: ExpressionStatement,
		override readonly cause: unknown,
	) {
		super(`PostgreSQL rejected expression while executing ${statement}`);
		this.name = 'TaggedExpressionRejection';
	}
}

/** Preserve statement context for a staging failure without misreporting it as an expression rejection. */
class StagedExpressionError extends Error {
	constructor(
		readonly statement: ExpressionStatement,
		override readonly cause: unknown,
	) {
		super(errorMessage(cause), { cause });
		this.name = 'StagedExpressionError';
	}
}

class IndexPredicateCanonicalizationUnavailableError extends Error {
	constructor(override readonly cause: unknown) {
		super(
			'PostgreSQL could not build the scratch relation for a partial-index predicate. ' +
				`Reason: ${errorMessage(cause)}`,
		);
		this.name = 'IndexPredicateCanonicalizationUnavailableError';
	}
}

/** A schema object needed by expression staging could not be created. */
export class PlannedSchemaStagingError extends Error {
	constructor(
		readonly statement: 'CREATE TYPE' | 'CREATE SEQUENCE',
		override readonly cause: unknown,
	) {
		super(
			`PostgreSQL could not stage ${statement} for expression canonicalization. ` +
				`Reason: ${errorMessage(cause)}`,
			{ cause },
		);
		this.name = 'PlannedSchemaStagingError';
	}
}

export class CheckConstraintCanonicalizationError extends Error {
	constructor(
		readonly table: string,
		readonly constraints: readonly string[],
		override readonly cause: unknown,
	) {
		super(
			`Could not canonicalize ${
				constraints.length === 0
					? `the CHECK constraints of table ${quotedInText(table)}`
					: constraints
							.map((name) => namedOnTable('CHECK constraint', name, table))
							.join(', ')
			} with PostgreSQL. Reason: ${errorMessage(cause)}`,
		);
		this.name = 'CheckConstraintCanonicalizationError';
	}
}

export class ColumnDefaultCanonicalizationError extends Error {
	constructor(
		readonly table: string,
		readonly column: string,
		override readonly cause: unknown,
	) {
		super(
			`Could not canonicalize ${namedOnTable('the default of column', column, table)} with PostgreSQL. Reason: ${errorMessage(cause)}`,
		);
		this.name = 'ColumnDefaultCanonicalizationError';
	}
}

export interface CanonicalizedExpressionModels {
	readonly desired: ModelIR;
	readonly database: ModelIR;
	/** The observed outcome for every column-default surface considered here. */
	readonly defaultOutcomes: readonly ColumnDefaultCanonicalizationOutcome[];
	/** The observed outcome for every partial-index predicate considered here. */
	readonly indexPredicateOutcomes: readonly IndexPredicateCanonicalizationOutcome[];
}

interface ColumnDefaultCanonicalizationOutcomeIdentity {
	/** The model side whose default could not be canonicalized. */
	readonly side: 'desired' | 'database';
	readonly table: string;
	readonly column: string;
}

type ColumnDefaultFallbackOutcome =
	ColumnDefaultCanonicalizationOutcomeIdentity & {
		/** Whether this fallback uses raw comparison or has no counterpart. */
		readonly status: 'unavailable' | 'rejected';
		readonly comparison: 'raw' | 'unpaired';
		readonly reason: unknown;
	};

type CanonicalizedColumnDefaultOutcome =
	ColumnDefaultCanonicalizationOutcomeIdentity & {
		readonly status: 'canonicalised';
	};

export type ColumnDefaultCanonicalizationOutcome =
	| CanonicalizedColumnDefaultOutcome
	| ColumnDefaultFallbackOutcome;

export type IndexPredicateCanonicalizationOutcome =
	| {
			readonly side: 'desired' | 'database';
			readonly table: string;
			readonly index: string;
			readonly status: 'canonicalised';
	  }
	| {
			readonly side: 'desired' | 'database';
			readonly table: string;
			readonly index: string;
			readonly status: 'unavailable' | 'rejected';
			readonly comparison: 'raw';
			readonly reason: unknown;
			/** Why an unavailable predicate was not canonicalized. */
			readonly unavailableCause?: 'infrastructure' | 'expression-keyed';
	  };

interface CanonicalizedTableChecks {
	readonly desired: readonly CheckConstraintIR[];
	/** Present only when the live database CHECKs were deparsed in this scope. */
	readonly database?: readonly CheckConstraintIR[];
}

/**
 * Returns true for the PostgreSQL failure class where CHECK canonicalisation
 * could not create or use its scratch temp table. These failures are expected in
 * restricted roles and should degrade to raw CHECK comparison in non-strict
 * live diffs.
 */
export function isCheckCanonicalizationTempTableUnavailableError(
	error: unknown,
): boolean {
	const chain = errorChain(error);
	// Fail closed: if the error chain also carries a genuine cleanup/rollback or
	// transaction-integrity failure, the caller transaction state is unknown —
	// raw-CHECK fallback is NOT a valid recovery, even when a temp-table denial is
	// also present. Surface it instead of masking it.
	if (chain.some(isTransactionIntegrityOrCleanupFailureItem)) return false;
	return chain.some(isTempTableUnavailableErrorItem);
}

/**
 * Classifies only failures while constructing a scratch relation. `42501` may
 * deny TEMP or a scratch dependency, while `42704` identifies an unavailable
 * scratch type or operator class. The same SQLSTATE from an expression
 * statement is not evidence that raw comparison is safe.
 */
function isScratchRelationSetupUnavailableError(error: unknown): boolean {
	const chain = errorChain(error);
	if (chain.some(isTransactionIntegrityOrCleanupFailureItem)) return false;
	return chain.some((item) => {
		const code = pgErrorCode(item);
		return (
			code === '42501' ||
			code === '42704' ||
			isTempTableUnavailableErrorItem(item)
		);
	});
}

function throwIndexPredicateScratchRelationSetupFailure(error: unknown): never {
	if (isScratchRelationSetupUnavailableError(error)) {
		throw new IndexPredicateCanonicalizationUnavailableError(error);
	}
	throw error;
}

/** True when the full live comparison can safely restart from both raw models. */
export function isExpressionCanonicalizationInfrastructureUnavailableError(
	error: unknown,
): boolean {
	return (
		error instanceof IndexPredicateCanonicalizationUnavailableError ||
		isCheckCanonicalizationTempTableUnavailableError(error)
	);
}

export function fallbackToRawCheckConstraintComparison(
	desired: ModelIR,
	dbModel: ModelIR,
	cause: unknown,
	options?: CanonicalizationOptions,
): ModelIR {
	const targets = collectCheckConstraintTargets(desired, dbModel);
	if (targets.length === 0) {
		return desired;
	}
	for (const target of targets) {
		reportCanonicalizationFailure(target, cause, options);
	}
	return cloneModelWithCanonicalChecks(desired, new Map());
}

export function fallbackToRawExpressionComparison(
	desired: ModelIR,
	dbModel: ModelIR,
	cause: unknown,
	options?: CanonicalizeExpressionSurfacesOptions,
): CanonicalizedExpressionModels {
	const desiredWithRawChecks =
		options?.canonicalizeCheckConstraints === false
			? desired
			: fallbackToRawCheckConstraintComparison(
					desired,
					dbModel,
					cause,
					options,
				);
	const defaultOutcomes = collectUnavailableColumnDefaultOutcomes(
		desired,
		dbModel,
	);
	const desiredPredicateTargets = collectDesiredIndexPredicateTargets(
		desired,
		dbModel,
	);
	const databasePredicateTargets =
		collectDatabaseIndexPredicateTargets(dbModel);
	const indexPredicateOutcomes = unavailableIndexPredicateOutcomes(
		desiredPredicateTargets,
		databasePredicateTargets,
		cause,
		options,
		'infrastructure',
	);
	const recordedDefaultOutcomes = new Set(
		defaultOutcomes.map(defaultOutcomeKey),
	);
	for (const outcome of defaultOutcomes) {
		reportUnavailableColumnDefault(outcome, options);
	}
	for (const target of collectColumnDefaultTargets(
		desired,
		dbModel,
		options?.requireCanonicalization === true,
	)) {
		for (const column of target.columns) {
			reportColumnDefaultCanonicalizationFailure(
				target,
				column,
				cause,
				options,
				'unavailable',
			);
			const outcome = fallbackColumnDefaultOutcome(
				'desired',
				target.dbTableName,
				column.name,
				'unavailable',
				'raw',
				cause,
			);
			if (!recordedDefaultOutcomes.has(defaultOutcomeKey(outcome))) {
				defaultOutcomes.push(outcome);
				recordedDefaultOutcomes.add(defaultOutcomeKey(outcome));
			}
			const databaseColumn = target.dbTable.columns.find(
				(candidate) => candidate.name === column.name,
			);
			if (
				databaseColumn?.default !== undefined &&
				databaseColumn.default !== null
			) {
				const databaseOutcome = fallbackColumnDefaultOutcome(
					'database',
					target.dbTableName,
					databaseColumn.name,
					'unavailable',
					'raw',
					cause,
				);
				if (!recordedDefaultOutcomes.has(defaultOutcomeKey(databaseOutcome))) {
					defaultOutcomes.push(databaseOutcome);
					recordedDefaultOutcomes.add(defaultOutcomeKey(databaseOutcome));
				}
			}
		}
	}
	return {
		desired: desiredWithRawChecks,
		database: dbModel,
		defaultOutcomes,
		indexPredicateOutcomes,
	};
}

/**
 * Canonicalise PostgreSQL CHECK constraint expressions in a desired model.
 */
export async function canonicalizeCheckConstraints(
	adapter: PgRollbackOnlyScope,
	desired: ModelIR,
	dbModel: ModelIR,
	options?: CanonicalizeCheckConstraintsOptions,
): Promise<ModelIR> {
	if (options?.canonicalizeCheckConstraints === false) return desired;
	return (
		await canonicalizeCheckConstraintModels(
			canonicalizationScope(adapter),
			desired,
			dbModel,
			options,
			false,
		)
	).desired;
}

/**
 * Canonicalize desired CHECKs and, when requested, matching live CHECKs.
 *
 * The public CHECK-only helper retains its historic desired-model return shape.
 * Live schema comparison uses the pair so every comparable CHECK expression is
 * rendered by PostgreSQL in the same pinned-search-path scratch session.
 */
async function canonicalizeCheckConstraintModels(
	adapter: PgsqlCanonicalizationScope,
	desired: ModelIR,
	dbModel: ModelIR,
	options: CanonicalizationOptions | undefined,
	canonicalizeDatabaseChecks: boolean,
	createEnumTypes = true,
	groups?: ExpressionGroups,
): Promise<CanonicalizedExpressionModels> {
	const targets = collectCheckConstraintTargets(desired, dbModel);
	if (targets.length === 0) {
		return {
			desired,
			database: dbModel,
			defaultOutcomes: [],
			indexPredicateOutcomes: [],
		};
	}

	const canonicalChecksByTable = new Map<
		string,
		readonly CheckConstraintIR[]
	>();
	const canonicalDatabaseChecksByTable = new Map<
		string,
		readonly CheckConstraintIR[]
	>();
	const names = createCheckCanonicalizationNameScope();
	let workError: unknown;

	try {
		if (createEnumTypes) {
			const enumCreationFailure = await createMissingDesiredEnumTypes(
				adapter,
				desired,
				dbModel,
				options,
			);
			if (enumCreationFailure !== undefined) {
				for (const target of targets) {
					reportCanonicalizationFailure(target, enumCreationFailure, options);
				}
				return {
					desired,
					database: dbModel,
					defaultOutcomes: [],
					indexPredicateOutcomes: [],
				};
			}
			const sequenceCreationFailure = await createMissingDesiredSequences(
				adapter,
				desired,
				dbModel,
				options,
			);
			if (sequenceCreationFailure !== undefined) {
				for (const target of targets) {
					reportCanonicalizationFailure(
						target,
						sequenceCreationFailure,
						options,
					);
				}
				return {
					desired,
					database: dbModel,
					defaultOutcomes: [],
					indexPredicateOutcomes: [],
				};
			}
		}
		for (let i = 0; i < targets.length; i++) {
			const target = targets[i]!;
			const canonicalChecks = await runExpressionUnit(
				adapter,
				groups,
				tableChecksUnit(target, i, options, canonicalizeDatabaseChecks),
				names,
			);
			if (canonicalChecks !== undefined) {
				canonicalChecksByTable.set(target.modelKey, canonicalChecks.desired);
				if (canonicalChecks.database !== undefined) {
					canonicalDatabaseChecksByTable.set(
						target.dbTableName,
						canonicalChecks.database,
					);
				}
			}
		}
	} catch (error) {
		workError = error;
	}

	if (workError !== undefined) {
		if (
			options?.requireCanonicalization ||
			!isCheckCanonicalizationTempTableUnavailableError(workError)
		) {
			throw workError;
		}
		for (const target of targets) {
			if (!canonicalChecksByTable.has(target.modelKey)) {
				reportCanonicalizationFailure(target, workError, options);
			}
		}
	}

	return {
		desired: cloneModelWithCanonicalChecks(desired, canonicalChecksByTable),
		database: cloneModelWithCanonicalChecks(
			dbModel,
			canonicalDatabaseChecksByTable,
		),
		defaultOutcomes: [],
		indexPredicateOutcomes: [],
	};
}

/**
 * Canonicalise CHECK constraints and column defaults through PostgreSQL.
 *
 * Both models returned here are clones. Expressions are resolved under the
 * planning lease's unmodified session path, then deparsed with only `pg_catalog` in
 * the path so target-scoped names are qualified in
 * text that later reaches emitted DDL. The introspection-time `{ sql }`
 * rendering is deliberately never parsed again. The migration may use a
 * different lease; #473 tracks binding its resolution path to this planning
 * lease.
 *
 * With `grouped`, the questions of all tables are sent together first. The
 * steps below stay the ones that decide, in the same order.
 */
export async function canonicalizeExpressionSurfaces(
	adapter: PgRollbackOnlyScope,
	desired: ModelIR,
	liveModel: ModelIR,
	options?: CanonicalizeExpressionSurfacesOptions,
	grouped = false,
): Promise<CanonicalizedExpressionModels> {
	const dbModel = withGeneratedDefaults(desired, liveModel);
	const defaultTargets = collectColumnDefaultTargets(
		desired,
		dbModel,
		options?.requireCanonicalization === true,
	);
	const desiredPredicateTargets = collectDesiredIndexPredicateTargets(
		desired,
		dbModel,
	);
	const databasePredicateTargets =
		collectDatabaseIndexPredicateTargets(dbModel);
	const expressionIndexPredicateOutcomes =
		unavailableExpressionIndexPredicateOutcomes(
			desiredPredicateTargets,
			databasePredicateTargets,
			options,
		);
	const canonicalDesiredPredicateTargets = desiredPredicateTargets.filter(
		(target) => !hasIndexExpressions(target.index),
	);
	const canonicalDatabasePredicateTargets = databasePredicateTargets.filter(
		(target) => !hasIndexExpressions(target.index),
	);
	const unavailableDefaultOutcomes = collectUnavailableColumnDefaultOutcomes(
		desired,
		dbModel,
	);
	const hasChecks =
		options?.canonicalizeCheckConstraints !== false &&
		collectCheckConstraintTargets(desired, dbModel).length > 0;
	if (
		!hasChecks &&
		defaultTargets.length === 0 &&
		canonicalDesiredPredicateTargets.length === 0 &&
		canonicalDatabasePredicateTargets.length === 0
	) {
		for (const outcome of unavailableDefaultOutcomes) {
			reportUnavailableColumnDefault(outcome, options);
		}
		return {
			desired,
			database: dbModel,
			defaultOutcomes: unavailableDefaultOutcomes,
			indexPredicateOutcomes: expressionIndexPredicateOutcomes,
		};
	}
	const scope = canonicalizationScope(adapter);
	const enumCreationFailure = await createMissingDesiredEnumTypes(
		scope,
		desired,
		dbModel,
		options,
	);
	if (enumCreationFailure !== undefined) {
		if (hasChecks) {
			for (const target of collectCheckConstraintTargets(desired, dbModel)) {
				reportCanonicalizationFailure(target, enumCreationFailure, options);
			}
		}
		const failedDefaults = unavailableDefaultOutcomesForEnumCreation(
			defaultTargets,
			enumCreationFailure,
			options,
		);
		const failedPredicates = unavailableIndexPredicateOutcomes(
			canonicalDesiredPredicateTargets,
			canonicalDatabasePredicateTargets,
			enumCreationFailure,
			options,
			'infrastructure',
		);
		for (const outcome of unavailableDefaultOutcomes) {
			reportUnavailableColumnDefault(outcome, options);
		}
		return {
			desired,
			database: dbModel,
			defaultOutcomes: [...unavailableDefaultOutcomes, ...failedDefaults],
			indexPredicateOutcomes: [
				...expressionIndexPredicateOutcomes,
				...failedPredicates,
			],
		};
	}
	const sequenceCreationFailure = await createMissingDesiredSequences(
		scope,
		desired,
		dbModel,
		options,
	);
	if (sequenceCreationFailure !== undefined) {
		if (hasChecks) {
			for (const target of collectCheckConstraintTargets(desired, dbModel)) {
				reportCanonicalizationFailure(target, sequenceCreationFailure, options);
			}
		}
		const failedDefaults = unavailableDefaultOutcomesForEnumCreation(
			defaultTargets,
			sequenceCreationFailure,
			options,
		);
		const failedPredicates = unavailableIndexPredicateOutcomes(
			canonicalDesiredPredicateTargets,
			canonicalDatabasePredicateTargets,
			sequenceCreationFailure,
			options,
			'infrastructure',
		);
		for (const outcome of unavailableDefaultOutcomes) {
			reportUnavailableColumnDefault(outcome, options);
		}
		return {
			desired,
			database: dbModel,
			defaultOutcomes: [...unavailableDefaultOutcomes, ...failedDefaults],
			indexPredicateOutcomes: [
				...expressionIndexPredicateOutcomes,
				...failedPredicates,
			],
		};
	}

	const groups = grouped
		? await askExpressionsTogether(
				scope,
				{
					checks: hasChecks
						? collectCheckConstraintTargets(desired, dbModel)
						: [],
					defaults: defaultTargets,
					desiredPredicates: canonicalDesiredPredicateTargets,
					databasePredicates: canonicalDatabasePredicateTargets,
				},
				options,
			)
		: undefined;
	const canonicalPredicates = await canonicalizeIndexPredicates(
		scope,
		desired,
		dbModel,
		canonicalDesiredPredicateTargets,
		canonicalDatabasePredicateTargets,
		options,
		groups,
	);
	let checkModels: CanonicalizedExpressionModels = {
		desired: canonicalPredicates.desired,
		database: canonicalPredicates.database,
		defaultOutcomes: [],
		indexPredicateOutcomes: [],
	};
	if (hasChecks) {
		checkModels = await canonicalizeCheckConstraintModels(
			scope,
			canonicalPredicates.desired,
			canonicalPredicates.database,
			options,
			true,
			false,
			groups,
		);
	} else if (defaultTargets.length > 0) {
		await scope.pinSettings();
	}
	const canonicalDefaults = await canonicalizeColumnDefaults(
		scope,
		checkModels.desired,
		checkModels.database,
		defaultTargets,
		options,
		groups,
	);
	for (const outcome of unavailableDefaultOutcomes) {
		reportUnavailableColumnDefault(outcome, options);
	}
	return {
		desired: canonicalDefaults.desired,
		database: canonicalDefaults.database,
		defaultOutcomes: [
			...unavailableDefaultOutcomes,
			...canonicalDefaults.defaultOutcomes,
		],
		indexPredicateOutcomes: [
			...expressionIndexPredicateOutcomes,
			...canonicalPredicates.indexPredicateOutcomes,
		],
	};
}

/** Run one step on the answers already given, or on PostgreSQL. */
function runExpressionUnit<T>(
	adapter: ExpressionScope,
	groups: ExpressionGroups | undefined,
	unit: ExpressionUnit<T>,
	names: CheckCanonicalizationNameScope,
): Promise<T> {
	const alone = () => unit.run(adapter, names.tempPrefix);
	return groups === undefined ? alone() : groups.decide(unit, alone);
}

/**
 * Send the questions of every step together. A role that may not create
 * temporary tables gets none: each step then meets PostgreSQL's refusal itself.
 */
async function askExpressionsTogether(
	scope: PgsqlCanonicalizationScope,
	targets: {
		readonly checks: readonly CheckConstraintTarget[];
		readonly defaults: readonly ColumnDefaultTarget[];
		readonly desiredPredicates: readonly DesiredIndexPredicateTarget[];
		readonly databasePredicates: readonly DatabaseIndexPredicateTarget[];
	},
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): Promise<ExpressionGroups | undefined> {
	if (scope.sendGroupedText === undefined) return undefined;
	const facts = await scope.scratchFacts();
	if (!facts.mayCreateTemp) return undefined;
	// Without a declared predicate, a live one is read under the session's own
	// `standard_conforming_strings`, which a grouped text would change first.
	if (
		!facts.standardConformingStrings &&
		targets.desiredPredicates.length === 0 &&
		targets.databasePredicates.length > 0
	)
		return undefined;
	const silent = { ...options, onWarning: () => {} };
	const desiredPredicates = targets.desiredPredicates.map((target, index) => ({
		target,
		unit: desiredPredicateUnit(target, index, silent),
	}));
	const databasePredicates = targets.databasePredicates.map((target) => ({
		target,
		unit: databasePredicateUnit(target, silent),
	}));
	const desiredByModelKey = groupBy(
		desiredPredicates,
		({ target }) => target.modelKey,
	);
	const databaseByTable = groupBy(
		databasePredicates,
		({ target }) => target.tableName,
	);
	const units: ExpressionUnit<unknown>[] = [
		...desiredPredicates.map(({ unit }) => unit),
		...databasePredicates.map(({ unit }) => unit),
		...predicateTablesToAlign(targets.desiredPredicates).map(
			(target, tableIndex): ExpressionUnit<unknown> => ({
				table: target.dbTableName,
				run: async (tx, tempPrefix) => {
					const desired = new Map<IndexIR, EngineCanonicalExpression>();
					for (const { target: own, unit } of desiredByModelKey.get(
						target.modelKey,
					) ?? [])
						desired.set(
							own.index,
							await tx.aside((scope) => unit.run(scope, tempPrefix)),
						);
					const live = new Map<IndexIR, EngineCanonicalExpression>();
					for (const { target: own, unit } of databaseByTable.get(
						target.dbTableName,
					) ?? []) {
						const text = await tx.aside((scope) => unit.run(scope, tempPrefix));
						if (text !== undefined) live.set(own.index, text);
					}
					if (live.size === 0) return;
					await alignPredicatesUnit(
						target,
						tableIndex,
						desired,
						live,
						silent,
					).run(tx, tempPrefix);
				},
			}),
		),
	];
	targets.checks.forEach((target, index) => {
		units.push(tableChecksUnit(target, index, silent, true));
		// Asked with the declared texts, which it would otherwise wait for.
		const live = liveCheckNames(target, target.dbCheckNames);
		if (live.length > 0)
			units.push({
				table: target.dbTableName,
				run: (tx) => readDatabaseChecks(tx, target, live, silent),
			});
	});
	targets.defaults.forEach((target, targetIndex) => {
		target.columns.forEach((column, columnIndex) => {
			units.push(
				columnDefaultUnit(target, targetIndex, column, columnIndex, silent),
			);
		});
	});
	const groups = new ExpressionGroups(
		scope,
		facts,
		createCheckCanonicalizationNameScope().tempPrefix,
		isExpressionGroupRefusal,
	);
	await groups.prepare(units);
	return groups;
}

function groupBy<T>(
	items: readonly T[],
	keyOf: (item: T) => string,
): ReadonlyMap<string, readonly T[]> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const own = groups.get(keyOf(item));
		if (own === undefined) groups.set(keyOf(item), [item]);
		else own.push(item);
	}
	return groups;
}

/** Whether the steps, sent one by one, can still tell what PostgreSQL refused. */
function isExpressionGroupRefusal(error: unknown): boolean {
	if (hasOnlyExpressionSqlStateErrors(error)) return true;
	// A failure of another class beside the refusal, such as a cancellation, stays one.
	return (
		isScratchRelationSetupUnavailableError(error) &&
		errorChain(error).every((item) => {
			const code = pgErrorCode(item);
			return code === undefined
				? nestedErrors(item).length > 0 || isTempTableUnavailableErrorItem(item)
				: code.startsWith('22') ||
						code.startsWith('42') ||
						isTempTableUnavailableErrorItem(item);
		})
	);
}

function unavailableExpressionIndexPredicateOutcomes(
	desiredTargets: readonly DesiredIndexPredicateTarget[],
	databaseTargets: readonly DatabaseIndexPredicateTarget[],
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): IndexPredicateCanonicalizationOutcome[] {
	return unavailableIndexPredicateOutcomes(
		desiredTargets.filter((target) => hasIndexExpressions(target.index)),
		databaseTargets.filter((target) => hasIndexExpressions(target.index)),
		expressionIndexPredicateCanonicalizationUnavailable,
		options,
		'expression-keyed',
	);
}

function unavailableIndexPredicateOutcomes(
	desiredTargets: readonly DesiredIndexPredicateTarget[],
	databaseTargets: readonly DatabaseIndexPredicateTarget[],
	cause: unknown,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
	unavailableCause: 'infrastructure' | 'expression-keyed',
): IndexPredicateCanonicalizationOutcome[] {
	const outcomes: IndexPredicateCanonicalizationOutcome[] = [];
	for (const target of desiredTargets) {
		const desiredOutcome: IndexPredicateCanonicalizationOutcome = {
			side: 'desired',
			table: target.dbTableName,
			index: indexPredicateName(target.index),
			status: 'unavailable',
			comparison: 'raw',
			reason: cause,
			unavailableCause,
		};
		outcomes.push(desiredOutcome);
		reportIndexPredicateCanonicalizationFailure(desiredOutcome, options);
	}
	for (const target of databaseTargets) {
		const databaseOutcome: IndexPredicateCanonicalizationOutcome = {
			side: 'database',
			table: target.tableName,
			index: indexPredicateName(target.index),
			status: 'unavailable',
			comparison: 'raw',
			reason: cause,
			unavailableCause,
		};
		outcomes.push(databaseOutcome);
		reportIndexPredicateCanonicalizationFailure(databaseOutcome, options);
	}
	return outcomes;
}

function unavailableDefaultOutcomesForEnumCreation(
	targets: readonly ColumnDefaultTarget[],
	cause: unknown,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): ColumnDefaultFallbackOutcome[] {
	const outcomes: ColumnDefaultFallbackOutcome[] = [];
	for (const target of targets) {
		for (const column of target.columns) {
			reportColumnDefaultCanonicalizationFailure(
				target,
				column,
				cause,
				options,
				'unavailable',
			);
			outcomes.push(
				fallbackColumnDefaultOutcome(
					'desired',
					target.dbTableName,
					column.name,
					'unavailable',
					'raw',
					cause,
				),
			);
		}
	}
	return outcomes;
}

function collectUnavailableColumnDefaultOutcomes(
	desired: ModelIR,
	dbModel: ModelIR,
): ColumnDefaultFallbackOutcome[] {
	const outcomes: ColumnDefaultFallbackOutcome[] = [];
	const desiredTablesByDatabaseName = new Map<string, TableIR>(
		[...desired.tables.values()].map((table) => [table.name, table]),
	);
	for (const table of desired.tables.values()) {
		const dbTableName = table.name;
		const dbTable = dbModel.tables.get(dbTableName);
		if (dbTable === undefined) continue;
		for (const column of table.columns) {
			if (column.default === undefined || column.default === null) continue;
			const columnName = column.name;
			if (!dbTable.columns.some((candidate) => candidate.name === columnName)) {
				outcomes.push(
					fallbackColumnDefaultOutcome(
						'desired',
						dbTableName,
						columnName,
						'unavailable',
						'unpaired',
						'the column is absent from the database',
					),
				);
			}
		}
	}
	for (const dbTable of dbModel.tables.values()) {
		const desiredTable = desiredTablesByDatabaseName.get(dbTable.name);
		for (const dbColumn of dbTable.columns) {
			if (dbColumn.default === undefined || dbColumn.default === null) continue;
			const desiredColumn = desiredTable?.columns.find(
				(column) => column.name === dbColumn.name,
			);
			if (
				desiredColumn?.default === undefined ||
				desiredColumn.default === null
			) {
				if (
					desiredColumn?.autoIncrement === true &&
					dbColumn.autoIncrement === true
				)
					continue;
				outcomes.push(
					fallbackColumnDefaultOutcome(
						'database',
						dbTable.name,
						dbColumn.name,
						'unavailable',
						'unpaired',
						'the default exists only in the database',
					),
				);
			}
		}
	}
	return outcomes;
}

function fallbackColumnDefaultOutcome(
	side: 'desired' | 'database',
	table: string,
	column: string,
	status: ColumnDefaultFallbackOutcome['status'],
	comparison: ColumnDefaultFallbackOutcome['comparison'],
	reason: unknown,
): ColumnDefaultFallbackOutcome {
	return { side, table, column, status, comparison, reason };
}

function defaultOutcomeKey(
	outcome: Pick<
		ColumnDefaultCanonicalizationOutcome,
		'side' | 'table' | 'column'
	>,
): string {
	return JSON.stringify([outcome.side, outcome.table, outcome.column]);
}

function collectColumnDefaultTargets(
	desired: ModelIR,
	dbModel: ModelIR,
	strict: boolean,
): ColumnDefaultTarget[] {
	const facts = defaultFactsOf(dbModel);
	const targets: ColumnDefaultTarget[] = [];
	for (const [modelKey, table] of desired.tables) {
		const dbTableName = table.name;
		const dbTable = dbModel.tables.get(dbTableName);
		if (dbTable === undefined) continue;
		const dbColumns = new Map(
			dbTable.columns.map((column) => [column.name, column]),
		);
		const columns = table.columns.filter((column) => {
			const dbColumn = dbColumns.get(column.name);
			return (
				column.default !== undefined &&
				column.default !== null &&
				dbColumn !== undefined &&
				// The migration can create the sequence later.
				sequenceOfDefault(column.default) === undefined &&
				(strict ||
					sameDefaultByFact(
						{ column, fact: undefined },
						{
							column: dbColumn,
							fact: facts?.get(dbTableName)?.get(column.name),
						},
					) === undefined)
			);
		});
		if (columns.length === 0) continue;
		targets.push({
			modelKey,
			modelTable: table,
			dbTable,
			dbTableName,
			columns,
		});
	}
	return targets;
}

function collectDesiredIndexPredicateTargets(
	desired: ModelIR,
	database: ModelIR,
): DesiredIndexPredicateTarget[] {
	const targets: DesiredIndexPredicateTarget[] = [];
	for (const [modelKey, modelTable] of desired.tables) {
		const dbTableName = modelTable.name;
		const dbTable = database.tables.get(dbTableName);
		for (const index of modelTable.indexes) {
			const predicate = index.where;
			if (predicate === undefined) continue;
			targets.push({
				modelKey,
				modelTable,
				...(dbTable === undefined ? {} : { dbTable }),
				dbTableName,
				index,
				predicate,
			});
		}
	}
	return targets;
}

function collectDatabaseIndexPredicateTargets(
	database: ModelIR,
): DatabaseIndexPredicateTarget[] {
	const targets: DatabaseIndexPredicateTarget[] = [];
	for (const table of database.tables.values()) {
		for (const index of table.indexes) {
			const predicate = index.where;
			if (predicate !== undefined) {
				targets.push({ tableName: table.name, index, predicate });
			}
		}
	}
	return targets;
}

function hasIndexExpressions(index: IndexIR): boolean {
	return (index.expressions?.length ?? 0) > 0;
}

function indexPredicateName(index: IndexIR): string {
	return index.name ?? `<unnamed:${index.columns.join(',')}>`;
}

function setCanonicalIndexPredicate(
	canonical: Map<string, Map<IndexIR, EngineCanonicalExpression>>,
	table: string,
	index: IndexIR,
	predicate: EngineCanonicalExpression,
): void {
	let tablePredicates = canonical.get(table);
	if (tablePredicates === undefined) {
		tablePredicates = new Map();
		canonical.set(table, tablePredicates);
	}
	tablePredicates.set(index, predicate);
}

async function canonicalizeColumnDefaults(
	adapter: PgsqlCanonicalizationScope,
	desired: ModelIR,
	dbModel: ModelIR,
	targets: readonly ColumnDefaultTarget[],
	options: CanonicalizeExpressionSurfacesOptions | undefined,
	groups?: ExpressionGroups,
): Promise<CanonicalizedExpressionModels> {
	const desiredDefaults = new Map<string, Map<string, unknown>>();
	const databaseDefaults = new Map<string, Map<string, unknown>>();
	const names = createCheckCanonicalizationNameScope();
	const defaultOutcomes: ColumnDefaultCanonicalizationOutcome[] = [];

	for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
		const target = targets[targetIndex]!;
		const targetDefaults = await canonicalizeTableDefaultsBestEffort(
			adapter,
			target,
			targetIndex,
			options,
			names,
			groups,
		);
		for (const result of targetDefaults) {
			if (result.status === 'canonicalised') {
				defaultOutcomes.push({
					side: result.side,
					table: target.dbTableName,
					column: result.databaseColumnName,
					status: 'canonicalised',
				});
				if (result.desired !== undefined) {
					let defaults = desiredDefaults.get(target.modelKey);
					if (defaults === undefined) {
						defaults = new Map();
						desiredDefaults.set(target.modelKey, defaults);
					}
					defaults.set(
						result.modelColumnName,
						engineCanonicalSqlDefault(result.desired),
					);
				}
				if (result.database !== undefined) {
					let defaults = databaseDefaults.get(target.dbTableName);
					if (defaults === undefined) {
						defaults = new Map();
						databaseDefaults.set(target.dbTableName, defaults);
					}
					defaults.set(
						result.databaseColumnName,
						engineCanonicalSqlDefault(result.database),
					);
				}
			} else {
				defaultOutcomes.push(
					fallbackColumnDefaultOutcome(
						result.side,
						target.dbTableName,
						result.databaseColumnName,
						result.status,
						result.comparison,
						result.reason,
					),
				);
			}
		}
	}

	return {
		desired: cloneModelWithDefaults(desired, desiredDefaults),
		database: cloneModelWithDefaults(dbModel, databaseDefaults),
		defaultOutcomes,
		indexPredicateOutcomes: [],
	};
}

function desiredPredicateUnit(
	target: DesiredIndexPredicateTarget,
	targetIndex: number,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): ExpressionUnit<EngineCanonicalExpression> {
	return {
		table: target.dbTableName,
		run: (scope, tempPrefix) =>
			scope.transaction((tx) =>
				canonicalizeIndexPredicate(tx, {
					table: target.dbTableName,
					predicate: target.predicate,
					columns: target.modelTable.columns,
					...(target.dbTable === undefined
						? {}
						: {
								desiredTable: target.modelTable,
								databaseTable: target.dbTable,
							}),
					tempPrefix: `${tempPrefix}_predicate_${targetIndex}`,
					...(options === undefined ? {} : { options }),
				}),
			),
	};
}

function databasePredicateUnit(
	target: DatabaseIndexPredicateTarget,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): ExpressionUnit<EngineCanonicalExpression | undefined> {
	return {
		table: target.tableName,
		run: (scope) =>
			scope.underCatalogPath((tx) =>
				deparseDatabaseIndexPredicate(
					tx,
					qualifiedRelationName(target.tableName, options),
					indexPredicateName(target.index),
				),
			),
	};
}

/** One target for each table that declares a predicate. */
function predicateTablesToAlign(
	targets: readonly DesiredIndexPredicateTarget[],
): DesiredIndexPredicateTarget[] {
	return [
		...new Map(targets.map((target) => [target.dbTableName, target])).values(),
	];
}

function alignPredicatesUnit(
	target: DesiredIndexPredicateTarget,
	tableIndex: number,
	desired: Map<IndexIR, EngineCanonicalExpression>,
	live: Map<IndexIR, EngineCanonicalExpression>,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): ExpressionUnit<void> {
	return {
		table: target.dbTableName,
		run: (scope, tempPrefix) =>
			alignTableIndexPredicates(
				scope,
				target,
				desired,
				live,
				`${tempPrefix}_read_back_${tableIndex}`,
				options,
			),
	};
}

/**
 * Canonicalise a partial-index predicate by letting PostgreSQL bind it against
 * a rollback-only scratch relation and then reading `pg_index.indpred`.  The
 * index key is a private btree marker: predicates may reference any table
 * column, so using the authored key would accidentally make expression-keyed
 * index support part of this column-keyed predicate-only boundary.
 */
async function canonicalizeIndexPredicates(
	adapter: PgsqlCanonicalizationScope,
	desired: ModelIR,
	database: ModelIR,
	desiredTargets: readonly DesiredIndexPredicateTarget[],
	databaseTargets: readonly DatabaseIndexPredicateTarget[],
	options: CanonicalizeExpressionSurfacesOptions | undefined,
	groups: ExpressionGroups | undefined,
): Promise<
	Pick<
		CanonicalizedExpressionModels,
		'desired' | 'database' | 'indexPredicateOutcomes'
	>
> {
	const desiredPredicates = new Map<
		string,
		Map<IndexIR, EngineCanonicalExpression>
	>();
	const databasePredicates = new Map<
		string,
		Map<IndexIR, EngineCanonicalExpression>
	>();
	const outcomes: IndexPredicateCanonicalizationOutcome[] = [];
	const names = createCheckCanonicalizationNameScope();
	for (
		let targetIndex = 0;
		targetIndex < desiredTargets.length;
		targetIndex++
	) {
		const target = desiredTargets[targetIndex]!;
		const indexName = indexPredicateName(target.index);
		try {
			const canonical = await runExpressionUnit(
				adapter,
				groups,
				desiredPredicateUnit(target, targetIndex, options),
				names,
			);
			setCanonicalIndexPredicate(
				desiredPredicates,
				target.modelKey,
				target.index,
				canonical,
			);
			outcomes.push({
				side: 'desired',
				table: target.dbTableName,
				index: indexName,
				status: 'canonicalised',
			});
		} catch (error) {
			if (error instanceof IndexPredicateCanonicalizationUnavailableError) {
				// A recognised scratch-setup failure invalidates every canonical
				// substitution, so the live helper restarts from both raw models.
				throw error;
			}
			if (!isSemanticExpressionRejection(error, 'create_partial_index'))
				throw error;
			const outcome: IndexPredicateCanonicalizationOutcome = {
				side: 'desired',
				table: target.dbTableName,
				index: indexName,
				status: 'rejected',
				comparison: 'raw',
				reason: error,
			};
			outcomes.push(outcome);
			reportIndexPredicateCanonicalizationFailure(outcome, options);
		}
	}

	if (outcomes.some((outcome) => outcome.status !== 'canonicalised')) {
		// Never compare a partially canonical model after a semantic rejection.
		// The database predicates are still considered: record that the desired
		// rejection made their paired raw comparison unavailable to canonicalize.
		const rejection = outcomes.find((outcome) => outcome.status === 'rejected');
		if (rejection !== undefined && 'reason' in rejection) {
			for (const target of databaseTargets) {
				const outcome: IndexPredicateCanonicalizationOutcome = {
					side: 'database',
					table: target.tableName,
					index: indexPredicateName(target.index),
					status: 'rejected',
					comparison: 'raw',
					reason: rejection.reason,
				};
				outcomes.push(outcome);
				reportIndexPredicateCanonicalizationFailure(
					outcome,
					options,
					rejection,
				);
			}
		}
		return { desired, database, indexPredicateOutcomes: outcomes };
	}

	for (const target of databaseTargets) {
		const canonical = await runExpressionUnit(
			adapter,
			groups,
			databasePredicateUnit(target, options),
			names,
		);
		if (canonical === undefined) {
			throw new Error('PostgreSQL did not return a canonical index predicate.');
		}
		setCanonicalIndexPredicate(
			databasePredicates,
			target.tableName,
			target.index,
			canonical,
		);
		outcomes.push({
			side: 'database',
			table: target.tableName,
			index: indexPredicateName(target.index),
			status: 'canonicalised',
		});
	}

	for (const [tableIndex, target] of predicateTablesToAlign(
		desiredTargets,
	).entries()) {
		const own = desiredPredicates.get(target.modelKey);
		const live = databasePredicates.get(target.dbTableName);
		if (own === undefined || live === undefined) continue;
		await runExpressionUnit(
			adapter,
			groups,
			alignPredicatesUnit(target, tableIndex, own, live, options),
			names,
		);
	}

	return {
		desired: cloneModelWithCanonicalIndexPredicates(desired, desiredPredicates),
		database: cloneModelWithCanonicalIndexPredicates(
			database,
			databasePredicates,
		),
		indexPredicateOutcomes: outcomes,
	};
}

/**
 * Give every predicate of a table that reads back as the same text one text,
 * the one a live index holds, so that the index comparison can pair them.
 */
async function alignTableIndexPredicates(
	adapter: ExpressionScope,
	target: DesiredIndexPredicateTarget,
	desired: Map<IndexIR, EngineCanonicalExpression>,
	live: Map<IndexIR, EngineCanonicalExpression>,
	desiredTable: string,
	options: CanonicalizationOptions | undefined,
): Promise<void> {
	if (
		target.dbTable === undefined ||
		everyPredicateIsLive(target.dbTableName, desired, live)
	)
		return;
	const liveRelation = qualifiedRelationName(target.dbTableName, options);
	const desiredCopy = await createProjectedScratchRelation(adapter, {
		ownName: desiredTable,
		desiredTable: target.modelTable,
		databaseTable: target.dbTable,
		liveRelation,
		options,
	});
	const liveCopy = await createLiveScratchRelation(
		adapter,
		`${desiredTable}_live`,
		liveRelation,
	);

	const texts = [
		[live, liveCopy],
		[desired, desiredCopy],
	] as const;
	await adapter.announce(
		texts.flatMap(([predicates, table]) =>
			[...new Set(predicates.values())].map(
				(text) => (tx: ExpressionScope) =>
					readExpressionBack(tx, { text, table }),
			),
		),
	);
	const liveTextByReadBack = new Map<string, EngineCanonicalExpression>();
	const alignedTexts: [
		Map<IndexIR, EngineCanonicalExpression>,
		Map<string, EngineCanonicalExpression>,
	][] = [];
	for (const [predicates, table] of texts) {
		const aligned = new Map<string, EngineCanonicalExpression>();
		for (const text of new Set(predicates.values())) {
			const readBack = await readExpressionBack(adapter, { text, table });
			if (readBack === undefined) continue;
			if (predicates === live && !liveTextByReadBack.has(readBack))
				liveTextByReadBack.set(readBack, text);
			const liveText = liveTextByReadBack.get(readBack);
			if (liveText !== undefined) aligned.set(text, liveText);
		}
		alignedTexts.push([predicates, aligned]);
	}
	// Written once every text is read, so that a table left halfway starts again
	// from the texts PostgreSQL rendered.
	for (const [predicates, aligned] of alignedTexts)
		for (const [index, text] of [...predicates])
			predicates.set(index, aligned.get(text) ?? text);
}

/**
 * Whether each desired predicate has a live index of its own, text for text.
 * The comparison pairs equal indexes by address first, so a live index at a
 * declared address with another text has to be read back before that.
 */
function everyPredicateIsLive(
	tableName: string,
	desired: ReadonlyMap<IndexIR, EngineCanonicalExpression>,
	live: ReadonlyMap<IndexIR, EngineCanonicalExpression>,
): boolean {
	const keyOf = (index: IndexIR, where: string) =>
		indexComparisonKey({ ...index, where });
	const liveKeys = new Map<string, string>();
	const available = new Map<string, number>();
	for (const [index, where] of live) {
		const key = keyOf(index, where);
		liveKeys.set(indexReplacementKey(tableName, index), key);
		available.set(key, (available.get(key) ?? 0) + 1);
	}
	for (const [index, where] of desired) {
		const key = keyOf(index, where);
		const atAddress = liveKeys.get(indexReplacementKey(tableName, index));
		if (atAddress !== undefined && atAddress !== key) return false;
		const count = available.get(key) ?? 0;
		if (count === 0) return false;
		available.set(key, count - 1);
	}
	return true;
}

/** A text PostgreSQL rendered under the canonical deparse path. */
export interface RenderedExpression {
	readonly text: string;
	/** The scratch table whose columns it names; a default names none. */
	readonly table?: string;
}

/**
 * Whether two texts PostgreSQL rendered stand for the same stored expression.
 *
 * PostgreSQL can render an expression as a text that it renders differently
 * once it has read that text back: a varchar compared with a list keeps one
 * array cast at the first reading and gets one cast per element at the next.
 * A database holds either text, depending on how its object was created. So
 * texts that differ still agree when both read back as the same text.
 */
export async function renderedExpressionsAgree(
	adapter: ExpressionScope,
	left: RenderedExpression,
	right: RenderedExpression,
): Promise<boolean> {
	if (left.text === right.text) return true;
	await adapter.announce([
		(tx) => readExpressionBack(tx, left),
		(tx) => readExpressionBack(tx, right),
	]);
	const readBack = await readExpressionBack(adapter, left);
	return (
		readBack !== undefined &&
		readBack === (await readExpressionBack(adapter, right))
	);
}

/** The same for two CHECK clauses, whose options must be equal. */
export async function renderedChecksAgree(
	adapter: ExpressionScope,
	left: RenderedExpression,
	right: RenderedExpression,
): Promise<boolean> {
	if (left.text === right.text) return true;
	const conditions = checkConditions(left.text, right.text);
	if (conditions === undefined) return false;
	return renderedExpressionsAgree(
		adapter,
		{ ...left, text: conditions[0] },
		{ ...right, text: conditions[1] },
	);
}

/** The conditions of two CHECK clauses; undefined when their options differ. */
function checkConditions(
	left: string,
	right: string,
): readonly [string, string] | undefined {
	const leftClause = CHECK_CLAUSE.exec(left);
	const rightClause = CHECK_CLAUSE.exec(right);
	return leftClause === null ||
		rightClause === null ||
		leftClause[2] !== rightClause[2]
		? undefined
		: [leftClause[1]!, rightClause[1]!];
}

const CHECK_CLAUSE = /^CHECK (\(.*\))( NO INHERIT)?$/su;

/**
 * Have PostgreSQL read one of its own texts and render it again; undefined
 * when it refuses the text.
 *
 * A view is parsed and never planned, so the functions the expression calls
 * are not run, as a CHECK or an index would run them; only the types of its
 * literals read their text. The text is read under the search path it was
 * rendered with, where its unqualified names mean what they meant then.
 */
function readExpressionBack(
	adapter: ExpressionScope,
	expression: RenderedExpression,
): Promise<string | undefined> {
	return adapter.aside((scope) => readBackThroughView(scope, expression));
}

async function readBackThroughView(
	adapter: ExpressionScope,
	{ text, table }: RenderedExpression,
): Promise<string | undefined> {
	const view = adapter.readBackViewName(text, table);
	const from =
		table === undefined
			? ''
			: ` FROM ${quoteIdent(table, 'table')} AS dbsp_row`;
	await adapter.pinSettings();
	try {
		await adapter.underCatalogPath(async (tx) => {
			try {
				await tx.executeScratchDdl(
					`CREATE TEMP VIEW ${quoteIdent(view, 'table')} AS SELECT (${text}) AS dbsp_expression${from}`,
				);
			} catch (error) {
				throw markExpressionRejection(error, 'read_back') ?? error;
			}
		});
	} catch (error) {
		if (isSemanticExpressionRejection(error, 'read_back')) return undefined;
		throw error;
	}
	const rows = await adapter.underCatalogPath((tx) =>
		tx.readRendered({
			sql: 'SELECT pg_catalog.pg_get_viewdef($1::pg_catalog.regclass, false) AS definition',
			parameters: [view],
			texts: [{ kind: 'view', relation: view, name: '' }],
			scratch: true,
			rows: ([definition]) => [{ definition: definition! }],
		}),
	);
	const definition = rows[0]?.definition;
	// The scratch tables of two texts have different names. Theirs is the last
	// FROM, since nothing after it comes from the expression.
	const end =
		table === undefined
			? definition?.length
			: definition?.lastIndexOf('\n   FROM ');
	if (definition === undefined || end === undefined || end < 0)
		throw new Error('PostgreSQL did not return the expression it read back.');
	return definition.slice(0, end);
}

/**
 * Copy the live relation's own columns, without the changes the migration
 * makes, and return the name of the copy.
 */
function createLiveScratchRelation(
	adapter: ExpressionScope,
	ownName: string,
	liveRelation: string,
): Promise<string> {
	return createScratchCopy(adapter, ownName, liveRelation, []);
}

/** Copy a live relation, then change the copy; steps may share the result. */
async function createScratchCopy(
	adapter: ExpressionScope,
	ownName: string,
	liveRelation: string,
	changes: readonly string[],
): Promise<string> {
	const name = adapter.scratchCopyName(ownName, [liveRelation, ...changes]);
	const table = quoteIdent(name, 'table');
	await adapter.executeScratchDdl(
		`CREATE TEMP TABLE ${table} (LIKE ${liveRelation}) ON COMMIT DROP`,
	);
	for (const change of changes)
		await adapter.executeScratchDdl(`ALTER TABLE ${table} ${change}`);
	return name;
}

/** Adapter-level predicate round trip shared by live comparison and evidence. */
export async function canonicalizeIndexPredicate(
	adapter: ExpressionScope,
	request: {
		readonly table: string;
		readonly predicate: string;
		readonly columns?: readonly TableIR['columns'][number][];
		/** Live columns used only to enrich incomplete desired column metadata. */
		readonly databaseColumns?: readonly TableIR['columns'][number][];
		/** Existing relation whose column context is faithful for evidence use. */
		readonly likeTable?: string;
		/** Desired and live tables used to project the migration's column changes. */
		readonly desiredTable?: TableIR;
		readonly databaseTable?: TableIR;
		readonly tempPrefix: string;
		readonly options?: CanonicalizationOptions;
	},
): Promise<EngineCanonicalExpression> {
	const requestedPredicate = request.predicate;
	if (requestedPredicate === undefined) {
		throw new Error(
			'Index predicate canonicalization requires a non-empty WHERE predicate.',
		);
	}
	validateCheckExpression(
		requestedPredicate,
		'canonicalized index WHERE predicate',
	);
	await adapter.pinSettings();
	let tempTableName = `${request.tempPrefix}_table`;
	const tempIndexName = `${request.tempPrefix}_index`;
	const tempTable = quoteIdent(tempTableName, 'table');
	if (
		request.desiredTable !== undefined &&
		request.databaseTable !== undefined
	) {
		try {
			tempTableName = await createProjectedScratchRelation(adapter, {
				ownName: tempTableName,
				desiredTable: request.desiredTable,
				databaseTable: request.databaseTable,
				liveRelation: qualifiedRelationName(request.table, request.options),
				options: request.options,
			});
		} catch (error) {
			throwIndexPredicateScratchRelationSetupFailure(error);
		}
	} else if (request.likeTable !== undefined) {
		try {
			await adapter.executeScratchDdl(
				`CREATE TEMP TABLE ${tempTable} (LIKE ${request.likeTable}) ON COMMIT DROP`,
			);
		} catch (error) {
			throwIndexPredicateScratchRelationSetupFailure(error);
		}
	} else {
		if (request.columns === undefined) {
			throw new Error(
				'Index predicate canonicalization requires columns or a live scratch relation.',
			);
		}
		const dbColumnsByName = new Map(
			(request.databaseColumns ?? []).map((column) => [column.name, column]),
		);
		const columns = request.columns.map((column) =>
			generateColumnDef(
				toScratchColumn(column, dbColumnsByName),
				request.options?.schemaName,
			),
		);
		try {
			await adapter.executeScratchDdl(
				`CREATE TEMP TABLE ${tempTable} (${columns.join(', ')}) ON COMMIT DROP`,
			);
		} catch (error) {
			throwIndexPredicateScratchRelationSetupFailure(error);
		}
	}
	try {
		await adapter.executeScratchDdl(
			`CREATE INDEX ${quoteIdent(tempIndexName, 'alias')} ON ${quoteIdent(tempTableName, 'table')} ` +
				`((1)) WHERE ${requestedPredicate}`,
		);
	} catch (error) {
		throw (
			markExpressionRejection(error, 'create_partial_index') ??
			new StagedExpressionError('create_partial_index', error)
		);
	}
	const rows = await adapter.underCatalogPath((tx) =>
		tx.readRendered({
			sql: `SELECT pg_catalog.pg_get_expr(ix.indpred, ix.indrelid, false) AS predicate
			   FROM pg_catalog.pg_index ix
			   JOIN pg_catalog.pg_class c ON c.oid = ix.indexrelid
			  WHERE ix.indrelid = $1::pg_catalog.regclass AND c.relname = $2`,
			parameters: [tempTableName, tempIndexName],
			texts: [{ kind: 'index', relation: tempTableName, name: tempIndexName }],
			scratch: true,
			rows: ([predicate]) => [{ predicate: predicate! }],
		}),
	);
	const predicate = rows[0]?.predicate;
	if (typeof predicate !== 'string') {
		throw new Error('PostgreSQL did not return a canonical index predicate.');
	}
	return engineCanonicalExpression(predicate);
}

/**
 * Render checks maintained by one application assertion against the live
 * relation.  This deliberately uses a LIKE scratch table rather than staging
 * the model: application CHECK owners run after generated DDL, and the live
 * relation is the authority for its columns and enum types.
 */
async function renderOwnedTableChecks(
	adapter: PgsqlCanonicalizationScope,
	request: OwnedTableChecksRequest,
	together?: {
		readonly live: LiveTableChecks;
		readonly groups: ExpressionGroups;
	},
): Promise<readonly RenderedOwnedTableCheck[]> {
	if (request.checks.length === 0) return [];
	// Asking for all tables together has pinned them for the whole scope.
	if (together === undefined) await adapter.pinSettings();

	const live =
		together?.live ?? (await deparseOwnedTableChecks(adapter, [request]))[0]!;
	const unit = ownedChecksUnit(request, live);
	if (unit === undefined)
		return request.checks.map((check) => ({
			physicalName: check.physicalName,
			state: 'absent',
		}));
	return runExpressionUnit(adapter, together?.groups, unit, request);
}

/** Undefined when the table has none of these CHECKs. */
function ownedChecksUnit(
	request: OwnedTableChecksRequest,
	live: LiveTableChecks,
): ExpressionUnit<readonly RenderedOwnedTableCheck[]> | undefined {
	return request.checks.some(({ physicalName }) =>
		live.checks.has(physicalName),
	)
		? {
				table: request.physicalTable,
				run: (scope, tempPrefix) =>
					compareOwnedTableChecks(scope, { ...request, tempPrefix }, live),
			}
		: undefined;
}

async function compareOwnedTableChecks(
	adapter: ExpressionScope,
	request: OwnedTableChecksRequest,
	live: LiveTableChecks,
): Promise<readonly RenderedOwnedTableCheck[]> {
	const presentChecks = request.checks.filter((check) =>
		live.checks.has(check.physicalName),
	);
	const liveRelation = `${quoteIdent(request.schema, 'schema')}.${quoteIdent(
		request.physicalTable,
		'table',
	)}`;
	const tempTableName = adapter.scratchCopyName(`${request.tempPrefix}_table`, [
		liveRelation,
	]);
	const tempTable = quoteIdent(tempTableName, 'table');
	await adapter.executeScratchDdl(
		`CREATE TEMP TABLE ${tempTable} (LIKE ${liveRelation}) ON COMMIT DROP`,
	);

	const declaredByPhysicalName = new Map<string, EngineCanonicalExpression>();
	const tempNamesByPhysicalName = new Map<string, string>();
	for (let i = 0; i < presentChecks.length; i++) {
		const check = presentChecks[i]!;
		validateCheckExpression(check.expression, 'owned CHECK constraint');
		const tempName = `${request.tempPrefix}_${i}`;
		try {
			await adapter.transaction((tx) =>
				tx.executeScratchDdl(
					`ALTER TABLE ${tempTable} ADD CONSTRAINT ${quoteIdent(tempName, 'alias')} ${renderCheckConstraintClause({ expression: check.expression })}`,
				),
			);
			tempNamesByPhysicalName.set(check.physicalName, tempName);
		} catch (error) {
			const rejection = markExpressionRejection(error, 'add_check_constraint');
			if (rejection === undefined) throw error;
		}
	}

	if (tempNamesByPhysicalName.size > 0) {
		const tempNames = [...tempNamesByPhysicalName.values()];
		const rows = await adapter.underCatalogPath((tx) =>
			tx.readRendered({
				sql: `SELECT conname AS name, pg_get_constraintdef(oid, false) AS expression
				   FROM pg_catalog.pg_constraint
				  WHERE conrelid = $1::pg_catalog.regclass
				    AND conname = ANY($2::pg_catalog.text[])`,
				parameters: [tempTableName, tempNames],
				...constraintTexts(tempTableName, tempNames),
				scratch: true,
			}),
		);
		const byTempName = new Map(
			rows.map((row) => [
				row.name,
				engineCanonicalExpression(stripNotValidSuffix(row.expression)),
			]),
		);
		for (const [physicalName, tempName] of tempNamesByPhysicalName) {
			const declared = byTempName.get(tempName);
			if (declared === undefined)
				throw new Error('PostgreSQL did not return a canonical owned CHECK.');
			declaredByPhysicalName.set(physicalName, declared);
		}
	}

	const agree = (scope: ExpressionScope, declared: string, stored: string) =>
		renderedChecksAgree(
			scope,
			{ text: declared, table: tempTableName },
			{ text: stored, table: tempTableName },
		);
	await adapter.announce(
		[...declaredByPhysicalName].map(
			([physicalName, declared]) =>
				(scope) =>
					agree(scope, declared, live.checks.get(physicalName)!.expression),
		),
	);
	const rendered: RenderedOwnedTableCheck[] = [];
	for (const { physicalName } of request.checks) {
		const liveCheck = live.checks.get(physicalName);
		const declared = declaredByPhysicalName.get(physicalName);
		let state: RenderedOwnedTableCheck['state'];
		if (liveCheck === undefined) state = 'absent';
		else if (declared === undefined) state = 'unrenderable';
		else if (!(await agree(adapter, declared, liveCheck.expression)))
			state = 'definition-mismatch';
		else state = liveCheck.validated ? 'healthy' : 'unvalidated';
		rendered.push({ physicalName, state });
	}
	return rendered;
}

interface OwnedTableChecksRequest extends OwnedTableChecks {
	readonly schema: string;
	readonly tempPrefix: string;
}

interface LiveTableChecks {
	/** The requested CHECKs that exist; none when the table does not. */
	readonly checks: ReadonlyMap<
		string,
		{ readonly expression: string; readonly validated: boolean }
	>;
}

/** The live CHECKs of each request, in the order of the requests. */
async function deparseOwnedTableChecks(
	adapter: PgsqlCanonicalizationScope,
	requests: readonly OwnedTableChecksRequest[],
): Promise<readonly LiveTableChecks[]> {
	const wanted = requests.flatMap(({ schema, physicalTable, checks }, place) =>
		checks.map(({ physicalName }) => ({
			place: String(place),
			relation: `${quoteIdent(schema, 'schema')}.${quoteIdent(physicalTable, 'table')}`,
			name: physicalName,
		})),
	);
	const rows = await adapter.underCatalogPath((tx) =>
		tx.executeRaw<{
			place: string;
			name: string;
			expression: string;
			validated: boolean;
		}>(
			`SELECT wanted.place,
			        c.conname AS name,
			        pg_catalog.pg_get_constraintdef(c.oid, false) AS expression,
			        c.convalidated AS validated
			   FROM ROWS FROM (
			          pg_catalog.unnest($1::pg_catalog.text[]),
			          pg_catalog.unnest($2::pg_catalog.text[]),
			          pg_catalog.unnest($3::pg_catalog.text[])
			        ) AS wanted(place, relation, name)
			   JOIN pg_catalog.pg_constraint c
			     ON c.conrelid = pg_catalog.to_regclass(wanted.relation)
			    AND c.conname = wanted.name
			  WHERE c.contype = 'c'`,
			[
				wanted.map(({ place }) => place),
				wanted.map(({ relation }) => relation),
				wanted.map(({ name }) => name),
			],
		),
	);
	const live = requests.map(
		() => new Map<string, { expression: string; validated: boolean }>(),
	);
	for (const row of rows)
		live[Number(row.place)]!.set(row.name, {
			expression: stripNotValidSuffix(row.expression),
			validated: requireServerBoolean(
				row.validated,
				'reading the table checks',
			),
		});
	return live.map((checks) => ({ checks }));
}

async function deparseDatabaseIndexPredicate(
	adapter: ExpressionScope,
	relationName: string,
	indexName: string,
): Promise<EngineCanonicalExpression | undefined> {
	const rows = await adapter.readRendered<{ predicate: string | null }>({
		sql: `SELECT pg_catalog.pg_get_expr(ix.indpred, ix.indrelid, false) AS predicate
		   FROM pg_catalog.pg_index ix
		   JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
		  WHERE ix.indrelid = $1::pg_catalog.regclass AND i.relname = $2`,
		parameters: [relationName, indexName],
		texts: [{ kind: 'index', relation: relationName, name: indexName }],
		scratch: false,
		rows: ([predicate]) => [{ predicate: predicate! }],
	});
	return typeof rows[0]?.predicate === 'string'
		? engineCanonicalExpression(rows[0].predicate)
		: undefined;
}

/** Read an existing partial-index predicate under the canonical deparse path. */
export async function deparseIndexPredicate(
	adapter: ExpressionScope,
	relationName: string,
	indexName: string,
	_options?: CanonicalizationOptions,
): Promise<EngineCanonicalExpression | undefined> {
	return adapter.underCatalogPath((tx) =>
		deparseDatabaseIndexPredicate(tx, relationName, indexName),
	);
}

type CanonicalColumnDefault =
	| {
			readonly side: 'desired' | 'database';
			readonly modelColumnName: string;
			readonly databaseColumnName: string;
			readonly desired?: EngineCanonicalExpression;
			readonly database?: EngineCanonicalExpression;
			readonly status: 'canonicalised';
	  }
	| {
			readonly side: 'desired' | 'database';
			readonly modelColumnName: string;
			readonly databaseColumnName: string;
			readonly status: 'unavailable' | 'rejected';
			readonly comparison: 'raw';
			readonly reason: unknown;
	  };

function columnDefaultUnit(
	target: ColumnDefaultTarget,
	targetIndex: number,
	column: TableIR['columns'][number],
	columnIndex: number,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): ExpressionUnit<CanonicalColumnDefault> {
	return {
		table: target.dbTableName,
		run: (scope, tempPrefix) =>
			scope.transaction((tx) =>
				canonicalizeColumnDefault(
					tx,
					target,
					targetIndex,
					column,
					columnIndex,
					options,
					{ tempPrefix },
				),
			),
	};
}

async function canonicalizeTableDefaultsBestEffort(
	adapter: PgsqlCanonicalizationScope,
	target: ColumnDefaultTarget,
	targetIndex: number,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
	names: CheckCanonicalizationNameScope,
	groups: ExpressionGroups | undefined,
): Promise<CanonicalColumnDefault[]> {
	const results: CanonicalColumnDefault[] = [];
	for (
		let columnIndex = 0;
		columnIndex < target.columns.length;
		columnIndex++
	) {
		const column = target.columns[columnIndex]!;
		const databaseColumnName = column.name;
		try {
			results.push(
				await runExpressionUnit(
					adapter,
					groups,
					columnDefaultUnit(target, targetIndex, column, columnIndex, options),
					names,
				),
			);
		} catch (error) {
			throw new ColumnDefaultCanonicalizationError(
				target.dbTableName,
				databaseColumnName,
				error,
			);
		}
	}
	return results;
}

async function canonicalizeColumnDefault(
	adapter: ExpressionScope,
	target: ColumnDefaultTarget,
	targetIndex: number,
	column: TableIR['columns'][number],
	columnIndex: number,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
	names: CheckCanonicalizationNameScope,
): Promise<CanonicalColumnDefault> {
	const databaseColumnName = column.name;
	const dbColumn = target.dbTable.columns.find(
		(candidate) => candidate.name === databaseColumnName,
	)!;
	let tempTableName: string;
	try {
		tempTableName = await adapter.transaction((tx) =>
			createProjectedScratchRelation(tx, {
				ownName: `${names.tempPrefix}_defaults_${targetIndex}_${columnIndex}`,
				desiredTable: target.modelTable,
				databaseTable: target.dbTable,
				liveRelation: qualifiedRelationName(target.dbTableName, options),
				options,
			}),
		);
	} catch (error) {
		if (
			!options?.requireCanonicalization &&
			isScratchRelationSetupUnavailableError(error)
		) {
			reportColumnDefaultCanonicalizationFailure(
				target,
				column,
				error,
				options,
				'unavailable',
			);
			return {
				side: 'desired',
				modelColumnName: column.name,
				databaseColumnName,
				status: 'unavailable',
				comparison: 'raw',
				reason: error,
			};
		}
		throw error;
	}
	// Validation is local author-input validation, not a PostgreSQL refusal.
	const formattedDefault = formatSqlDefault(
		column.default,
		'canonicalized column default',
		options?.schemaName,
	);
	try {
		await adapter.transaction((tx) =>
			tx.executeScratchDdl(
				`ALTER TABLE ${quoteIdent(tempTableName, 'table')} ALTER COLUMN ${quoteIdent(databaseColumnName, 'column')} SET DEFAULT ${formattedDefault}`,
			),
		);
	} catch (error) {
		// An authored default that PostgreSQL rejects cannot run in the migration.
		// Unlike scratch infrastructure, this is never safe to compare as raw text.
		throw markExpressionRejection(error, 'alter_column_set_default') ?? error;
	}

	const defaults = await adapter.underCatalogPath((tx) =>
		deparseColumnDefaults(
			tx,
			tempTableName,
			databaseColumnName,
			dbColumn.default === undefined || dbColumn.default === null
				? undefined
				: qualifiedRelationName(target.dbTableName, options),
		),
	);
	if (
		dbColumn.default !== undefined &&
		dbColumn.default !== null &&
		defaults.database === undefined
	) {
		const outcome = fallbackColumnDefaultOutcome(
			'database',
			target.dbTableName,
			databaseColumnName,
			'unavailable',
			'raw',
			'PostgreSQL default disappeared before paired deparse',
		);
		reportUnavailableColumnDefault(outcome, options);
		return {
			side: 'database',
			modelColumnName: column.name,
			databaseColumnName,
			status: 'unavailable',
			comparison: 'raw',
			reason: outcome.reason,
		};
	}
	let desired = defaults.desired;
	if (
		defaults.database !== undefined &&
		(await renderedExpressionsAgree(
			adapter,
			{ text: desired },
			{ text: defaults.database },
		))
	)
		desired = defaults.database;
	return {
		side: 'desired',
		modelColumnName: column.name,
		databaseColumnName,
		desired,
		...(defaults.database === undefined ? {} : { database: defaults.database }),
		status: 'canonicalised',
	};
}

async function deparseColumnDefaults(
	adapter: ExpressionScope,
	tempTableName: string,
	columnName: string,
	databaseRelationName: string | undefined,
): Promise<{
	readonly desired: EngineCanonicalExpression;
	readonly database?: EngineCanonicalExpression;
}> {
	const relations = [
		['desired', tempTableName],
		...(databaseRelationName === undefined
			? []
			: [['database', databaseRelationName]]),
	] as const;
	const rows = await adapter.readRendered<{
		source: string;
		expression: string;
	}>({
		sql: `SELECT source, pg_get_expr(d.adbin, d.adrelid, false) AS expression
		   FROM unnest($1::text[], $2::text[]) AS relation(source, name)
		   JOIN pg_attrdef d ON d.adrelid = relation.name::regclass
		   JOIN pg_attribute a
		     ON a.attrelid = d.adrelid
		    AND a.attnum = d.adnum
		  WHERE a.attname = $3`,
		parameters: [
			relations.map(([source]) => source),
			relations.map(([, relationName]) => relationName),
			columnName,
		],
		texts: relations.map(([, relation]) => ({
			kind: 'default',
			relation,
			name: columnName,
		})),
		scratch: true,
		rows: (texts) =>
			relations.map(([source], position) => ({
				source,
				expression: texts[position]!,
			})),
	});
	const defaults = new Map(
		rows.map((row) => [row.source, engineCanonicalExpression(row.expression)]),
	);
	const desired = defaults.get('desired');
	if (typeof desired !== 'string') {
		throw new Error('PostgreSQL did not return a canonical default.');
	}
	const database = defaults.get('database');
	return {
		desired,
		...(database === undefined ? {} : { database }),
	};
}

function collectCheckConstraintTargets(
	desired: ModelIR,
	dbModel: ModelIR,
): CheckConstraintTarget[] {
	const targets: CheckConstraintTarget[] = [];

	for (const [modelKey, table] of desired.tables) {
		const checks = table.checkConstraints ?? [];
		if (checks.length === 0) continue;

		const dbTableName = table.name;
		const dbTable = dbModel.tables.get(dbTableName);

		targets.push({
			modelKey,
			modelTable: table,
			...(dbTable !== undefined ? { dbTable } : {}),
			dbTableName,
			checks,
			dbCheckNames: checks.map((check) =>
				getCheckConstraintDatabaseName(check),
			),
		});
	}

	return targets;
}

function tableChecksUnit(
	target: CheckConstraintTarget,
	targetIndex: number,
	options: CanonicalizationOptions | undefined,
	canonicalizeDatabaseChecks: boolean,
): ExpressionUnit<CanonicalizedTableChecks | undefined> {
	return {
		table: target.dbTableName,
		run: (scope, tempPrefix) =>
			canonicalizeTableChecksBestEffort(
				scope,
				target,
				targetIndex,
				options,
				{ tempPrefix },
				canonicalizeDatabaseChecks,
			),
	};
}

/** The names among these that the live table has a CHECK under, in their order. */
function liveCheckNames(
	target: CheckConstraintTarget,
	names: readonly string[],
): string[] {
	const live = target.dbTable?.checkConstraints ?? [];
	return names.filter((name) => live.some((check) => check.name === name));
}

function readDatabaseChecks(
	adapter: ExpressionScope,
	target: CheckConstraintTarget,
	names: readonly string[],
	options: CanonicalizationOptions | undefined,
): Promise<Map<string, string>> {
	return adapter.underCatalogPath((tx) =>
		deparseDatabaseChecks(
			tx,
			qualifiedRelationName(target.dbTableName, options),
			names,
		),
	);
}

async function canonicalizeTableChecksBestEffort(
	adapter: ExpressionScope,
	target: CheckConstraintTarget,
	targetIndex: number,
	options: CanonicalizationOptions | undefined,
	names: CheckCanonicalizationNameScope,
	canonicalizeDatabaseChecks: boolean,
): Promise<CanonicalizedTableChecks | undefined> {
	try {
		return await adapter.transaction(async (tx) => {
			await tx.pinSettings();
			return canonicalizeTableChecks(
				tx,
				target,
				targetIndex,
				options,
				names,
				canonicalizeDatabaseChecks,
			);
		});
	} catch (error) {
		if (error instanceof CheckConstraintCanonicalizationError) {
			throw error;
		}
		if (
			options?.requireCanonicalization ||
			!isCheckCanonicalizationTempTableUnavailableError(error)
		) {
			throw new CheckConstraintCanonicalizationError(
				target.dbTableName,
				target.dbCheckNames,
				error,
			);
		}
		reportCanonicalizationFailure(target, error, options);
		return undefined;
	}
}

async function canonicalizeTableChecks(
	adapter: ExpressionScope,
	target: CheckConstraintTarget,
	targetIndex: number,
	options: CanonicalizationOptions | undefined,
	names: CheckCanonicalizationNameScope,
	canonicalizeDatabaseChecks: boolean,
): Promise<CanonicalizedTableChecks> {
	const ownTableName = `${names.tempPrefix}_${targetIndex}`;
	let tempTableName = ownTableName;
	const canonicalChecks = [...target.checks];

	try {
		if (target.dbTable === undefined) {
			await adapter.transaction((tx) =>
				createDesiredScratchRelation(
					tx,
					quoteIdent(ownTableName, 'table'),
					target.modelTable,
					options,
				),
			);
		} else {
			const databaseTable = target.dbTable;
			tempTableName = await adapter.transaction((tx) =>
				createProjectedScratchRelation(tx, {
					ownName: ownTableName,
					desiredTable: target.modelTable,
					databaseTable,
					liveRelation: qualifiedRelationName(target.dbTableName, options),
					options,
				}),
			);
		}
	} catch (error) {
		if (
			!options?.requireCanonicalization &&
			isScratchRelationSetupUnavailableError(error)
		) {
			reportCanonicalizationFailure(target, error, options);
			return { desired: canonicalChecks };
		}
		throw error;
	}

	const tempTable = quoteIdent(tempTableName, 'table');
	const tempConstraintNamesByIndex = new Map<number, string>();
	for (let i = 0; i < target.checks.length; i++) {
		const check = target.checks[i]!;
		const tempConstraintName = `${names.tempPrefix}_${targetIndex}_${i}`;
		const expression = renderCheckConstraintClause(check);
		if (!isEngineCanonicalCheck(check)) {
			validateCheckExpression(expression, 'canonicalized check constraint');
		}
		try {
			try {
				await adapter.transaction((tx) =>
					tx.executeScratchDdl(
						`ALTER TABLE ${tempTable} ADD CONSTRAINT ${quoteIdent(tempConstraintName, 'alias')} ${expression}`,
					),
				);
			} catch (error) {
				throw markExpressionRejection(error, 'add_check_constraint') ?? error;
			}
			tempConstraintNamesByIndex.set(i, tempConstraintName);
		} catch (error) {
			if (
				options?.requireCanonicalization ||
				!isSemanticExpressionRejection(error, 'add_check_constraint')
			) {
				throw new CheckConstraintCanonicalizationError(
					target.dbTableName,
					[target.dbCheckNames[i]!],
					error,
				);
			}
			reportConstraintCanonicalizationFailure(target, i, error, options);
		}
	}

	const tempConstraintNames = [...tempConstraintNamesByIndex.values()];
	if (tempConstraintNames.length === 0) {
		return { desired: canonicalChecks };
	}

	const rows = await adapter.underCatalogPath((tx) =>
		tx.readRendered({
			sql: `SELECT conname AS name,
		        pg_get_constraintdef(oid, false) AS expression
		   FROM pg_constraint
		  WHERE conrelid = $1::regclass
		    AND conname = ANY($2::text[])
		  ORDER BY array_position($2::text[], conname)`,
			parameters: [tempTableName, tempConstraintNames],
			...constraintTexts(tempTableName, tempConstraintNames),
			scratch: true,
		}),
	);

	const canonicalByTempName = new Map(
		rows.map((row) => [
			row.name,
			engineCanonicalExpression(stripNotValidSuffix(row.expression)),
		]),
	);

	for (const [i, tempConstraintName] of tempConstraintNamesByIndex) {
		const check = target.checks[i]!;
		const expression = canonicalByTempName.get(tempConstraintName);
		if (expression === undefined) {
			const error = new Error(
				'PostgreSQL did not return a canonical CHECK expression.',
			);
			throw new CheckConstraintCanonicalizationError(
				target.dbTableName,
				[target.dbCheckNames[i]!],
				error,
			);
		}
		const notValid = isCheckConstraintNotValid(check);
		canonicalChecks[i] = markEngineCanonicalCheck({
			...check,
			expression,
			...(notValid ? { notValid: true } : {}),
		});
	}

	if (!canonicalizeDatabaseChecks || target.dbTable === undefined) {
		return { desired: canonicalChecks };
	}

	const canonicalDatabaseChecks = [...(target.dbTable.checkConstraints ?? [])];
	const matchingDatabaseCheckNames = liveCheckNames(
		target,
		[...tempConstraintNamesByIndex.keys()].map(
			(index) => target.dbCheckNames[index]!,
		),
	);
	if (matchingDatabaseCheckNames.length > 0) {
		const databaseExpressions = await readDatabaseChecks(
			adapter,
			target,
			matchingDatabaseCheckNames,
			options,
		);
		for (let i = 0; i < canonicalDatabaseChecks.length; i++) {
			const databaseCheck = canonicalDatabaseChecks[i]!;
			const expression = databaseExpressions.get(databaseCheck.name);
			if (expression === undefined) continue;
			canonicalDatabaseChecks[i] = markEngineCanonicalCheck({
				...databaseCheck,
				expression: engineCanonicalExpression(stripNotValidSuffix(expression)),
			});
		}
	}

	const different = [...tempConstraintNamesByIndex.keys()].flatMap((i) => {
		const live = canonicalDatabaseChecks.find(
			(candidate) => candidate.name === target.dbCheckNames[i],
		);
		return live === undefined ||
			!isEngineCanonicalCheck(live) ||
			live.expression === canonicalChecks[i]!.expression ||
			checkConditions(canonicalChecks[i]!.expression, live.expression) ===
				undefined
			? []
			: [{ i, live: live.expression }];
	});
	if (different.length > 0) {
		const liveTableName = await createLiveScratchRelation(
			adapter,
			`${ownTableName}_live`,
			qualifiedRelationName(target.dbTableName, options),
		);
		const agree = (
			scope: ExpressionScope,
			{ i, live }: (typeof different)[number],
		) =>
			renderedChecksAgree(
				scope,
				{ text: canonicalChecks[i]!.expression, table: tempTableName },
				{ text: live, table: liveTableName },
			);
		await adapter.announce(different.map((pair) => (tx) => agree(tx, pair)));
		for (const pair of different)
			if (await agree(adapter, pair))
				canonicalChecks[pair.i] = markEngineCanonicalCheck({
					...canonicalChecks[pair.i]!,
					expression: pair.live,
				});
	}

	return { desired: canonicalChecks, database: canonicalDatabaseChecks };
}

function constraintTexts(
	relation: string,
	names: readonly string[],
): Pick<
	RenderedTextRead<{ name: string; expression: string }>,
	'texts' | 'rows'
> {
	return {
		texts: names.map((name) => ({ kind: 'constraint', relation, name })),
		rows: (texts) =>
			names.map((name, position) => ({ name, expression: texts[position]! })),
	};
}

async function deparseDatabaseChecks(
	adapter: ExpressionScope,
	relationName: string,
	constraintNames: readonly string[],
): Promise<Map<string, string>> {
	const rows = await adapter.readRendered<{ name: string; expression: string }>(
		{
			sql: `SELECT conname AS name,
		        pg_get_constraintdef(oid, false) AS expression
		   FROM pg_constraint
		  WHERE conrelid = $1::regclass
		    AND conname = ANY($2::text[])`,
			parameters: [relationName, constraintNames],
			...constraintTexts(relationName, constraintNames),
			scratch: false,
		},
	);
	const expressions = new Map<string, string>();
	for (const row of rows) {
		if (typeof row.name === 'string' && typeof row.expression === 'string') {
			expressions.set(row.name, row.expression);
		}
	}
	return expressions;
}

function toScratchColumn(
	column: TableIR['columns'][number],
	dbColumnsByName: ReadonlyMap<string, TableIR['columns'][number]>,
): TableIR['columns'][number] {
	const dbColumn = dbColumnsByName.get(column.name);
	const dbOriginalDbType = dbColumn?.originalDbType;
	let typeColumn = column;
	if (
		!column.originalDbType?.trim() &&
		dbOriginalDbType?.trim() &&
		dbColumn !== undefined &&
		column.type === dbColumn.type
	) {
		const {
			originalDbType: _originalDbType,
			originalDbTypeSchema: _originalDbTypeSchema,
			originalDbTypeSchemaScope: _originalDbTypeSchemaScope,
			...desiredColumn
		} = column;
		// The database supplies only the precise type spelling the desired model
		// lacks. The scratch relation must otherwise reproduce the shape the
		// migration will produce.
		typeColumn = {
			...desiredColumn,
			originalDbType: dbOriginalDbType,
			...(dbColumn.originalDbTypeSchema === undefined
				? {}
				: { originalDbTypeSchema: dbColumn.originalDbTypeSchema }),
			...(dbColumn.originalDbTypeSchemaScope === undefined
				? {}
				: {
						originalDbTypeSchemaScope: dbColumn.originalDbTypeSchemaScope,
					}),
		};
	}
	const {
		// Scratch relations must not allocate sequences.
		autoIncrement: _autoIncrement,
		// Scratch relations must not allocate identity sequences.
		identity: _identity,
		// Defaults can reference sequences or functions unavailable in scratch scope.
		default: _default,
		// A scratch-only index cannot change the meaning of an expression.
		unique: _unique,
		...scratchColumn
	} = typeColumn;
	return { ...scratchColumn, name: column.name };
}

/**
 * Construct the final column context for an existing relation without asking
 * PostgreSQL to re-resolve its untouched types.  `LIKE` keeps catalog type OIDs,
 * collations, and NOT NULL exactly as they are on the live relation; the small
 * projection below mirrors only column operations the migration will emit.
 * Defaults are intentionally not copied and are never projected here: only an
 * expression under proof is set as a default. Returns the name of the copy.
 */
async function createProjectedScratchRelation(
	adapter: ExpressionScope,
	request: {
		readonly ownName: string;
		readonly desiredTable: TableIR;
		readonly databaseTable: TableIR;
		readonly liveRelation: string;
		readonly options: CanonicalizationOptions | undefined;
	},
): Promise<string> {
	const changes: string[] = [];
	const desiredByDatabaseName = new Map(
		request.desiredTable.columns.map((column) => [column.name, column]),
	);
	const databaseByName = new Map(
		request.databaseTable.columns.map((column) => [column.name, column]),
	);

	for (const databaseColumn of request.databaseTable.columns) {
		if (desiredByDatabaseName.has(databaseColumn.name)) continue;
		changes.push(`DROP COLUMN ${quoteIdent(databaseColumn.name, 'column')}`);
	}

	for (const desiredColumn of request.desiredTable.columns) {
		const databaseName = desiredColumn.name;
		const databaseColumn = databaseByName.get(databaseName);
		if (databaseColumn === undefined) {
			changes.push(
				`ADD COLUMN ${generateColumnDef(
					toScratchColumn(desiredColumn, databaseByName),
					request.options?.schemaName,
				)}`,
			);
			continue;
		}

		const typeChanged = scratchColumnTypeChanged(desiredColumn, databaseColumn);
		const collationChanged =
			(desiredColumn.collation ?? null) !== (databaseColumn.collation ?? null);
		if (typeChanged || collationChanged) {
			const collation = desiredColumn.collation
				? ` COLLATE ${quoteCollation(desiredColumn.collation)}`
				: '';
			// `SERIAL` is no type for ALTER COLUMN. The copy has no rows: without
			// `USING`, PostgreSQL still refuses a type that it does not convert to
			// by itself.
			changes.push(
				`ALTER COLUMN ${quoteIdent(databaseName, 'column')} TYPE ${mapColumnType({ ...desiredColumn, autoIncrement: false }, request.options?.schemaName)}${collation} USING NULL`,
			);
		}
		if (desiredColumn.nullable !== databaseColumn.nullable) {
			changes.push(
				`ALTER COLUMN ${quoteIdent(databaseName, 'column')} ${desiredColumn.nullable ? 'DROP NOT NULL' : 'SET NOT NULL'}`,
			);
		}
	}
	return createScratchCopy(
		adapter,
		request.ownName,
		request.liveRelation,
		changes,
	);
}

/** Desired-shape construction remains necessary only when no live relation exists. */
async function createDesiredScratchRelation(
	adapter: ExpressionScope,
	tempTable: string,
	table: TableIR,
	options: CanonicalizationOptions | undefined,
): Promise<void> {
	const columns = table.columns.map((column) =>
		generateColumnDef(toScratchColumn(column, new Map()), options?.schemaName),
	);
	await adapter.executeScratchDdl(
		`CREATE TEMP TABLE ${tempTable} (${columns.join(', ')}) ON COMMIT DROP`,
	);
}

function scratchColumnTypeChanged(
	desired: TableIR['columns'][number],
	database: TableIR['columns'][number],
): boolean {
	if (
		desired.originalDbType !== undefined &&
		database.originalDbType !== undefined
	) {
		return columnDbTypesDiffer(
			{ ...desired, originalDbType: desired.originalDbType },
			{ ...database, originalDbType: database.originalDbType },
		);
	}
	return (
		!scratchTypesEquivalent(desired.type, database.type) &&
		!emitsLiveBuiltInType(desired, database)
	);
}

function scratchTypesEquivalent(desired: string, database: string): boolean {
	const normalize = (type: string): string =>
		type === 'timestamp' || type === 'datetime' ? 'timestamptz' : type;
	return normalize(desired) === normalize(database);
}

/**
 * Install enum types newly declared by the desired model in the rollback-only
 * scratch scope before any scratch table refers to them. A failed CREATE TYPE
 * makes those expression surfaces unavailable; it is never an expression
 * rejection and never escapes this classifier.
 */
async function createMissingDesiredEnumTypes(
	adapter: PgsqlCanonicalizationScope,
	desired: ModelIR,
	dbModel: ModelIR,
	options: CanonicalizationOptions | undefined,
): Promise<unknown | undefined> {
	if (
		!sup(
			options?.dialectCapabilities,
			options?.dialectCapabilities?.supportsDDLEnumTypes,
		)
	) {
		return undefined;
	}
	const missingEnums = missingDesiredEnums(desired, dbModel);
	if (missingEnums.size === 0) return undefined;
	const enumModel = new ModelIRImpl(new Map(), new Map(), missingEnums);
	const context: PhaseContext = {
		schema: enumModel,
		tables: [],
		schemaName: options?.schemaName,
		caps: options?.dialectCapabilities,
		fkAutoIndex: false,
		includeDropStatements: false,
	};
	for (const statement of generateEnumTypesPhase(context)) {
		try {
			await adapter.transaction((tx) => tx.executeScratchDdl(statement));
		} catch (error) {
			return new PlannedSchemaStagingError('CREATE TYPE', error);
		}
	}
	return undefined;
}

function missingDesiredEnums(
	desired: ModelIR,
	dbModel: ModelIR,
): Map<string, EnumIR> {
	assertDeclaredEnumMapIdentity(desired.enums);
	const missing = new Map<string, EnumIR>();
	for (const [name, enumDef] of desired.enums ?? []) {
		if (!dbModel.enums?.has(name)) missing.set(name, enumDef);
	}
	return missing;
}

/**
 * Install desired sequences that phase 5 of the migration will create before
 * phase-8 expressions are bound. This is rollback-only staging: extensions,
 * destructive operations, and enum-value additions are deliberately excluded.
 * The real qualified name is required for a qualified reference to resolve; it
 * takes a catalogue lock for this scope's duration, so concurrent planners may
 * time out while staging the same absent sequence.
 */
async function createMissingDesiredSequences(
	adapter: PgsqlCanonicalizationScope,
	desired: ModelIR,
	dbModel: ModelIR,
	options: CanonicalizationOptions | undefined,
): Promise<unknown | undefined> {
	const missingSequences = missingDesiredSequences(desired, dbModel);
	if (missingSequences.size === 0) return undefined;
	const sequenceModel = new ModelIRImpl(
		new Map(),
		new Map(),
		undefined,
		undefined,
		missingSequences,
	);
	const context: PhaseContext = {
		schema: sequenceModel,
		tables: [],
		schemaName: options?.schemaName,
		caps: options?.dialectCapabilities,
		fkAutoIndex: false,
		includeDropStatements: false,
	};
	for (const statement of generateSequencesPhase(context)) {
		try {
			await adapter.transaction((tx) => tx.executeScratchDdl(statement));
		} catch (error) {
			return new PlannedSchemaStagingError('CREATE SEQUENCE', error);
		}
	}
	return undefined;
}

function missingDesiredSequences(
	desired: ModelIR,
	dbModel: ModelIR,
): Map<string, SequenceIR> {
	const missing = new Map<string, SequenceIR>();
	for (const [name, sequence] of desired.sequences ?? []) {
		if (!dbModel.sequences?.has(name)) missing.set(name, sequence);
	}
	return missing;
}

/**
 * PostgreSQL's deparsers omit qualification for objects visible through the
 * current search path. Canonical expressions are later emitted by a different
 * session, so render them under `pg_catalog` only and restore the session's
 * exact setting before any further scratch DDL.
 *
 * Temporary relations remain addressable while this path is active: PostgreSQL
 * searches its temporary schema first for relation lookup even when `pg_temp`
 * is not listed explicitly.
 */
export async function deparseWithCatalogSearchPath<T>(
	adapter: PgsqlCanonicalizationScope,
	deparse: (adapter: PgsqlCanonicalizationScope) => Promise<T>,
): Promise<T> {
	const rows = await adapter.executeRaw<{ search_path: string }>(
		"SELECT pg_catalog.current_setting('search_path') AS search_path",
	);
	const searchPath = rows[0]?.search_path;
	if (typeof searchPath !== 'string') {
		throw new Error('PostgreSQL did not return the session search path.');
	}
	await adapter.executeRaw('SET LOCAL search_path TO pg_catalog');
	try {
		const result = await adapter.transaction(deparse);
		await restoreSearchPath(adapter, searchPath);
		return result;
	} catch (error) {
		try {
			await restoreSearchPath(adapter, searchPath);
		} catch (restoreError) {
			throw new AggregateError(
				[error, restoreError],
				'PostgreSQL expression deparse failed and search_path restoration also failed',
			);
		}
		throw error;
	}
}

async function restoreSearchPath(
	adapter: PgsqlCanonicalizationScope,
	searchPath: string,
): Promise<void> {
	await adapter.executeRaw(
		"SELECT pg_catalog.set_config('search_path', $1, true)",
		[searchPath],
	);
}

function qualifiedRelationName(
	tableName: string,
	options: CanonicalizationOptions | undefined,
): string {
	return `${quoteIdent(options?.schemaName ?? 'public', 'schema')}.${quoteIdent(tableName, 'table')}`;
}

function createCheckCanonicalizationNameScope(): CheckCanonicalizationNameScope {
	const callId = randomUUID().replace(/-/gu, '').slice(0, 12);
	return {
		tempPrefix: `_dbsp_check_canon_${callId}`,
	};
}

export function quotedInText(name: string): string {
	return `"${escapeDiagnosticText(name).replaceAll('"', '""')}"`;
}

/** Name one object for a reader who only gets the text of a warning or an error. */
export function namedOnTable(
	kind: string,
	name: string,
	table: string,
): string {
	return `${kind} ${quotedInText(name)} on table ${quotedInText(table)}`;
}

function reportCanonicalizationFailure(
	target: CheckConstraintTarget,
	cause: unknown,
	options: CanonicalizationOptions | undefined,
): void {
	for (let i = 0; i < target.checks.length; i++) {
		reportConstraintCanonicalizationFailure(target, i, cause, options);
	}
}

function reportConstraintCanonicalizationFailure(
	target: CheckConstraintTarget,
	checkIndex: number,
	cause: unknown,
	options: CanonicalizationOptions | undefined,
): void {
	const dbCheckName = target.dbCheckNames[checkIndex]!;
	const message =
		`Could not canonicalize ${namedOnTable('CHECK constraint', dbCheckName, target.dbTableName)} with PostgreSQL; falling back to best-effort raw string comparison. ` +
		`Reason: ${errorMessage(cause)}`;
	const warning: CheckConstraintCanonicalizationWarning = {
		table: target.dbTableName,
		kind: 'check_constraint',
		name: dbCheckName,
		constraint: dbCheckName,
		message,
		cause,
	};
	const onWarning = options?.onWarning as
		| ((warning: CheckConstraintCanonicalizationWarning) => void)
		| undefined;
	if (onWarning) {
		onWarning(warning);
	} else {
		emitWarning(`Warning: ${message}`);
	}
}

function reportColumnDefaultCanonicalizationFailure(
	target: ColumnDefaultTarget,
	column: TableIR['columns'][number],
	cause: unknown,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
	outcome: 'unavailable' | 'rejected',
): void {
	const columnName = column.name;
	const message =
		`Could not canonicalize ${namedOnTable('the default of column', columnName, target.dbTableName)} with PostgreSQL; falling back to verbatim raw comparison. ` +
		`Reason: ${errorMessage(cause)}`;
	const warning: ColumnDefaultCanonicalizationWarning = {
		table: target.dbTableName,
		kind: 'column_default',
		name: columnName,
		message,
		cause,
		outcome,
		comparison: 'raw',
	};
	if (options?.onWarning) {
		options.onWarning(warning);
	} else {
		emitWarning(`Warning: ${message}`);
	}
}

function reportUnavailableColumnDefault(
	outcome: ColumnDefaultFallbackOutcome,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
): void {
	const cause = outcome.reason;
	const refused = options?.requireCanonicalization === true;
	const comparisonMessage =
		outcome.comparison === 'unpaired'
			? refused
				? 'with PostgreSQL because it has no matching default on the opposite model side; strict canonicalization cannot compare this column. '
				: 'with PostgreSQL because it has no matching default on the opposite model side; comparison is unavailable for this column. '
			: refused
				? 'with PostgreSQL; strict canonicalization refused raw comparison for this column. '
				: 'with PostgreSQL; falling back to verbatim raw comparison for this column. ';
	const message =
		`Could not canonicalize ${namedOnTable('the default of column', outcome.column, outcome.table)} ` +
		comparisonMessage +
		`Reason: ${errorMessage(cause)}`;
	const warning: ColumnDefaultCanonicalizationWarning = {
		table: outcome.table,
		kind: 'column_default',
		name: outcome.column,
		message,
		cause,
		outcome: refused ? 'refused' : 'unavailable',
		comparison: outcome.comparison,
		side: outcome.side,
	};
	if (options?.onWarning) {
		options.onWarning(warning);
	} else {
		emitWarning(`Warning: ${message}`);
	}
}

function reportIndexPredicateCanonicalizationFailure(
	outcome: Extract<
		IndexPredicateCanonicalizationOutcome,
		{ readonly status: 'unavailable' | 'rejected' }
	>,
	options: CanonicalizeExpressionSurfacesOptions | undefined,
	/** The refused predicate that left this one unread. */
	refusedFirst?: { readonly index: string; readonly table: string },
): void {
	const refused = options?.requireCanonicalization === true;
	const predicate = namedOnTable(
		`the ${outcome.side === 'desired' ? 'declared' : 'live'} predicate of index`,
		outcome.index,
		outcome.table,
	);
	const message =
		(refusedFirst === undefined
			? `Could not canonicalize ${predicate} with PostgreSQL; `
			: `Did not canonicalize ${predicate} because PostgreSQL refused ${namedOnTable('the declared predicate of index', refusedFirst.index, refusedFirst.table)}; `) +
		(outcome.status === 'rejected'
			? 'the live migration is refused. '
			: refused
				? 'strict canonicalization refused raw comparison. '
				: outcome.unavailableCause === 'expression-keyed'
					? 'falling back to raw comparison for this predicate. '
					: 'the live comparison restarts from both raw models. ') +
		`Reason: ${errorMessage(outcome.reason)}`;
	const warning: IndexPredicateCanonicalizationWarning = {
		table: outcome.table,
		kind: 'index_predicate',
		name: outcome.index,
		message,
		cause: outcome.reason,
		outcome: refused ? 'refused' : outcome.status,
		comparison: outcome.comparison,
		side: outcome.side,
	};
	if (options?.onWarning) {
		options.onWarning(warning);
	} else {
		emitWarning(`Warning: ${message}`);
	}
}

/** The text of an error, without the wrappers that the canonicalizer adds. */
export function errorMessage(error: unknown): string {
	if (error instanceof TaggedExpressionRejection) {
		return errorMessage(error.cause);
	}
	if (error instanceof StagedExpressionError) {
		return errorMessage(error.cause);
	}
	if (error instanceof IndexPredicateCanonicalizationUnavailableError) {
		return errorMessage(error.cause);
	}
	if (error instanceof PlannedSchemaStagingError) {
		return errorMessage(error.cause);
	}
	return escapeDiagnosticText(
		error instanceof Error ? error.message : String(error),
	);
}

function isTempTableUnavailableErrorItem(error: unknown): boolean {
	const code = pgErrorCode(error);
	const message = errorMessage(error).toLowerCase();
	if (TEMP_TABLE_UNAVAILABLE_SQLSTATE_CODES.has(code ?? '')) {
		return mentionsTemporaryTable(message);
	}
	if (code === '42P07') {
		return (
			message.includes('_dbsp_check_canon_') &&
			message.includes('already exists')
		);
	}
	return (
		message.includes('permission denied to create temporary tables') ||
		message.includes('permission denied to create temp tables') ||
		message.includes('cannot create temporary table') ||
		message.includes('cannot create temporary tables') ||
		message.includes('cannot create temp table') ||
		message.includes('cannot create temp tables') ||
		message.includes('temporary tables cannot be created') ||
		message.includes('temp tables cannot be created')
	);
}

function mentionsTemporaryTable(message: string): boolean {
	return (
		(message.includes('temporary') || message.includes('temp')) &&
		message.includes('table')
	);
}

function isTransactionIntegrityOrCleanupFailureItem(error: unknown): boolean {
	if (
		TRANSACTION_INTEGRITY_OR_CLEANUP_SQLSTATE_CODES.has(
			pgErrorCode(error) ?? '',
		)
	) {
		return true;
	}
	if (typeof error !== 'object' || error === null) return false;
	if (Object.hasOwn(error, 'cleanupError')) return true;
	return (
		hasTrueProperty(error, 'dbspTransactionAborted') ||
		hasTrueProperty(error, 'dbspTransactionAbortedCommit') ||
		hasTrueProperty(error, 'dbspRawSqlTransactionControl')
	);
}

function markExpressionRejection(
	error: unknown,
	statement: ExpressionStatement,
): TaggedExpressionRejection | undefined {
	if (!hasOnlyExpressionSqlStateErrors(error)) return undefined;
	return new TaggedExpressionRejection(statement, error);
}

/**
 * Raw comparison is only safe after PostgreSQL positively classified an error
 * from the authored expression as semantic. Missing/unknown SQLSTATEs and
 * operational failures remain observable to the caller.
 */
function isSemanticExpressionRejection(
	error: unknown,
	statement: ExpressionStatement,
): boolean {
	if (!(error instanceof TaggedExpressionRejection)) return false;
	if (error.statement !== statement) return false;
	return true;
}

function hasOnlyExpressionSqlStateErrors(error: unknown): boolean {
	const chain = errorChain(error);
	if (chain.some(isTransactionIntegrityOrCleanupFailureItem)) return false;
	const leaves = chain.filter((item) => nestedErrors(item).length === 0);
	return (
		leaves.length > 0 &&
		leaves.every((item) => {
			const code = pgErrorCode(item);
			return code?.startsWith('22') === true || code?.startsWith('42') === true;
		})
	);
}

function hasTrueProperty(error: object, property: string): boolean {
	return (
		Object.hasOwn(error, property) &&
		(error as Record<string, unknown>)[property] === true
	);
}

function pgErrorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null || !('code' in error)) {
		return undefined;
	}
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === 'string' ? code : undefined;
}

function errorChain(error: unknown): unknown[] {
	const items: unknown[] = [];
	const seen = new Set<unknown>();
	const pending: unknown[] = [error];
	while (pending.length > 0) {
		const item = pending.shift();
		if (item === undefined || seen.has(item)) continue;
		seen.add(item);
		items.push(item);
		for (const nested of nestedErrors(item)) {
			pending.push(nested);
		}
	}
	return items;
}

function nestedErrors(error: unknown): unknown[] {
	if (typeof error !== 'object' || error === null) {
		return [];
	}
	const nested: unknown[] = [];
	const withCause = error as {
		readonly cause?: unknown;
		readonly cleanupError?: unknown;
		readonly originalError?: unknown;
	};
	if (withCause.cause !== undefined) nested.push(withCause.cause);
	if (withCause.originalError !== undefined)
		nested.push(withCause.originalError);
	if (withCause.cleanupError !== undefined) nested.push(withCause.cleanupError);
	if (error instanceof AggregateError) {
		nested.push(...error.errors);
	}
	return nested;
}

function cloneModelWithCanonicalChecks(
	model: ModelIR,
	canonicalChecksByTable: ReadonlyMap<string, readonly CheckConstraintIR[]>,
): ModelIR {
	const tables = new Map<string, TableIR>();
	for (const [key, table] of model.tables) {
		const checks = canonicalChecksByTable.get(key);
		tables.set(
			key,
			checks === undefined
				? table
				: {
						...table,
						checkConstraints: checks,
					},
		);
	}

	return withDefaultFactsOf(
		model,
		new ModelIRImpl(
			tables,
			new Map(model.relations),
			model.enums === undefined ? undefined : new Map(model.enums),
			model.extensions,
			model.sequences === undefined ? undefined : new Map(model.sequences),
			model.externalTables,
			model.boundTo,
		),
	);
}

/**
 * Give a live SERIAL column the default that its model leaves out, when the
 * declaration has one: PostgreSQL then writes both texts in the same way.
 */
function withGeneratedDefaults(desired: ModelIR, database: ModelIR): ModelIR {
	const facts = defaultFactsOf(database);
	const generated = new Map<string, Map<string, { readonly sql: string }>>();
	for (const table of desired.tables.values()) {
		const factsOfTable = facts?.get(table.name);
		if (factsOfTable === undefined) continue;
		const omitted = new Set(
			database.tables
				.get(table.name)
				?.columns.filter(
					(column) =>
						column.autoIncrement === true && column.default === undefined,
				)
				.map((column) => column.name),
		);
		for (const { name, default: value } of table.columns) {
			const fact = factsOfTable.get(name);
			if (fact === undefined || !omitted.has(name)) continue;
			if (typeof value !== 'object' || value === null || !('sql' in value))
				continue;
			const ofTable = generated.get(table.name) ?? new Map();
			generated.set(table.name, ofTable.set(name, { sql: fact.sql }));
		}
	}
	return generated.size === 0
		? database
		: cloneModelWithDefaults(database, generated);
}

function cloneModelWithDefaults(
	model: ModelIR,
	defaultsByTable: ReadonlyMap<string, ReadonlyMap<string, unknown>>,
): ModelIR {
	const tables = new Map<string, TableIR>();
	for (const [key, table] of model.tables) {
		const defaults = defaultsByTable.get(key);
		tables.set(
			key,
			defaults === undefined
				? table
				: {
						...table,
						columns: table.columns.map((column) => {
							const value = defaults.get(column.name);
							return value === undefined
								? column
								: { ...column, default: value };
						}),
					},
		);
	}

	return withDefaultFactsOf(
		model,
		new ModelIRImpl(
			tables,
			new Map(model.relations),
			model.enums === undefined ? undefined : new Map(model.enums),
			model.extensions,
			model.sequences === undefined ? undefined : new Map(model.sequences),
			model.externalTables,
			model.boundTo,
		),
	);
}

function cloneModelWithCanonicalIndexPredicates(
	model: ModelIR,
	canonicalPredicatesByTable: ReadonlyMap<
		string,
		ReadonlyMap<IndexIR, EngineCanonicalExpression>
	>,
): ModelIR {
	const tables = new Map<string, TableIR>();
	for (const [key, table] of model.tables) {
		const predicates = canonicalPredicatesByTable.get(key);
		tables.set(
			key,
			predicates === undefined
				? table
				: {
						...table,
						indexes: table.indexes.map((index) => {
							const predicate = predicates.get(index);
							return predicate === undefined
								? index
								: markEngineCanonicalIndex({ ...index, where: predicate });
						}),
					},
		);
	}
	return withDefaultFactsOf(
		model,
		new ModelIRImpl(
			tables,
			new Map(model.relations),
			model.enums === undefined ? undefined : new Map(model.enums),
			model.extensions,
			model.sequences === undefined ? undefined : new Map(model.sequences),
			model.externalTables,
			model.boundTo,
		),
	);
}
