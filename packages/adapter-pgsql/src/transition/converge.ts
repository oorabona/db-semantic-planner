import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
	canonicalJsonDigest,
	mintDurablyLoadedRun,
	projectLedgerChain,
	readForeignKeyName,
	recordForeignKeyName,
	validateDeclarationModel,
	validateNormalizedManagedStepManifest,
} from '@dbsp/core/internal';
import type {
	ColumnIR,
	DbCasing,
	ForeignKeyIR,
	IndexIR,
	LedgerAddress,
	LedgerChainMember,
	LedgerHome,
	ModelIR,
	NormalizedManagedStep,
	SequenceIR,
	TableIR,
	TransitionRunMetadata,
} from '@dbsp/types';
import type { Pool, PoolClient } from 'pg';
import { isDeclaredEnumType, spellingAdvice } from '../db-type.js';
import { hasDeclaredFkIndexAdmission } from '../ddl/fk-index-coverage.js';
import {
	createPgGeneratedManagedStep,
	type SchemaChange,
} from '../ddl/index.js';
import {
	canonicalColumnSet,
	isQualifyingUniqueIndex,
	sameColumnSet,
} from '../ddl/key-column-set.js';
import {
	comparePgDeclaredAdoptionSchema,
	modelForDeclaredAdoption,
	type PgAdoptionCatalogRead,
	pgsqlSurfaceKey,
	planPgDeclaredAdoptionSchema,
	resolvePgsqlDeclaredIndexName,
} from '../ddl/live-diff.js';
import {
	addressForChange,
	createPgDeclaredAdoptionStep,
	createPgDeclaredSequenceAdoptionStep,
	createPgIndexAdoptionStep,
} from '../ddl/managed-step-manifest.js';
import {
	generateMigrationSQL,
	getPhase,
	indexReplacementPairs,
} from '../ddl/migration-sql.js';
import {
	fkKey,
	isLocalReference,
	type LiveForeignKeyState,
	needsDataMigration,
	PgNamedForeignKeyPlanRefusal,
	type SchemaDiffMatches,
} from '../ddl/schema-diff.js';
import { mapColumnType } from '../ddl/type-mapping.js';
import { uniqueConstraintForChange } from '../ddl/unique-constraint.js';
import {
	createPgPhysicalModel,
	type PgPhysicalModel,
	PgPhysicalModelInputError,
} from '../physical-model/index.js';
import { declaredPgUniqueConstraints } from '../physical-model/observed-constraints.js';
import {
	connectPgCheckout,
	keepPgCheckoutExclusive,
	releasePgCheckout,
} from '../pool-checkout.js';
import { ROW_SECURITY_REFUSAL } from '../row-security.js';
import { declaredSequenceNamesFromInventory } from '../sequence-name.js';
import { escapeDiagnosticText } from '../validate.js';
import {
	PgApplicationStepError,
	type PgApplicationStepResolvedOwnedCheck,
	type PgMigrateApplicationStep,
	type PgMigrateAssertOwnership,
	planPgApplicationSteps,
	runPgApplicationSteps,
	validatePgMigrateApplicationSteps,
} from './application-step.js';
import {
	pgCatalogueIdentityRead,
	readPgCatalogueIdentity,
} from './catalogue-identity.js';
import {
	pgLedgerAddressChainRead,
	readPgLedgerAddressChain,
} from './chain-reader.js';
import {
	columnDropKey,
	createConvergeColumnDropManifest,
	executeConvergeColumnDrop,
	guardConvergeAdoptionControllers,
	PgColumnDropRefusal,
	planConvergeColumnDrops,
	readDropController,
	resolveAllowedEventTriggers,
	resolveColumnDropPermissions,
	sameDropController,
} from './converge-column-drop.js';
import {
	compareIndexEntries,
	convergeIndexOperations,
	planConvergeIndexWork,
	planDeclaredIndexAdoptions,
	readStaleIndexCandidates,
	recordedAdoptionIndexes,
	removalKey,
} from './converge-index-plan.js';
import { classifyPgDatabaseWritability } from './database-writability.js';
import { readPgGeneratedDdlSettings } from './generated-ddl-settings.js';
import { executeGeneratorPlan } from './generator-execution.js';
import {
	readTransitionRunIdsForExecutionIds,
	type TransitionJournalQueryable,
} from './journal.js';
import {
	acquirePgLedgerSessionLock,
	ensurePgLedgerStorageVersion,
	PgLedgerStorageUnsupportedError,
	readPgLedgerReservationsForHome,
	releasePgLedgerSessionLock,
} from './ledger.js';
import { advisoryKey } from './lessor.js';
import {
	lockPgJournalRun,
	PgCommitAcknowledgementAmbiguousError,
	type PgLockedRun,
	readPgOutcomeSessionCompromise,
} from './outcome-protocol.js';
import { pgPhaseReads } from './phase-reads.js';
import {
	type PgLedgerScopeCurrency,
	readPgLedgerScopeCurrency,
	runPgMigrateInitializationPreflight,
} from './reinitialize-preflight.js';
import { pgDeclaredSequenceAdoptionShapeMatches } from './sequence-adoption.js';

export type PgMigrateRefusal =
	| 'invalid-options'
	| 'unsupported-change'
	| 'unmanaged-object'
	| 'unmanaged-parent'
	| 'concurrent-drift'
	| 'ledger-absent'
	| 'incompatible-ledger'
	| 'unsupported-server'
	| 'busy'
	| 'recovery-required'
	| 'database-read-only'
	| 'execution-refused'
	| 'adoption-refused'
	| 'application-step-changed'
	| 'application-step-failed'
	| 'initialization-refused';

export interface PgMigrateInitializationFailure {
	readonly home: LedgerHome;
	readonly code: string;
	readonly step: string;
	readonly detail: string;
}

export type PgMigrateRefusalChange = Pick<
	SchemaChange,
	'kind' | 'table' | 'column' | 'details'
> & {
	/**
	 * Present for create_index and drop_index when the index has a name: always
	 * for a live index and for a logical-mode physical model, which names every
	 * index; a physical-mode snapshot passes its own names through as given.
	 */
	readonly index?: string;
};

/**
 * Unsupported-change, ledger and ownership refusals occur before converge commits
 * managed DDL. An execution refusal may follow a rolled-back transactional DDL
 * attempt, and comparison may use rollback-only scratch DDL.
 */
export class PgMigrateRefusalError extends Error {
	constructor(
		readonly refusal: PgMigrateRefusal,
		readonly changes: readonly PgMigrateRefusalChange[],
		readonly detail?: string,
		readonly runIds?: readonly string[],
		readonly executionIds?: readonly string[],
		readonly busyRunIds?: readonly string[],
		readonly initialization?: PgMigrateInitializationFailure,
		options?: ErrorOptions,
	) {
		super(detail ?? `converge refuses ${refusal}`, options);
		this.name = 'PgMigrateRefusalError';
	}
}

function isPgJournalLookupUnavailable(error: unknown): boolean {
	return (
		error !== null &&
		typeof error === 'object' &&
		'code' in error &&
		((error as { readonly code?: unknown }).code === '42501' ||
			(error as { readonly code?: unknown }).code === '42P01')
	);
}

function pgJournalLookupUnavailableCode(
	error: unknown,
): '42501' | '42P01' | undefined {
	if (!isPgJournalLookupUnavailable(error)) return undefined;
	return (error as { readonly code: '42501' | '42P01' }).code;
}

async function refuseForLiveReservations(
	client: PoolClient,
	schema: string,
	markSessionCompromised: () => void,
): Promise<void> {
	const reservations = await readPgLedgerReservationsForHome(
		client,
		schemaHome(schema),
	);
	if (reservations.length === 0) return;
	const executionIds = [...new Set(reservations.map((row) => row.executionId))];
	let mappings: ReadonlyMap<string, readonly string[]>;
	let unavailableJournalLookupCode: '42501' | '42P01' | undefined;
	try {
		mappings = await readTransitionRunIdsForExecutionIds(client, executionIds);
	} catch (error) {
		unavailableJournalLookupCode = pgJournalLookupUnavailableCode(error);
		if (!unavailableJournalLookupCode) {
			markSessionCompromised();
			throw error;
		}
		mappings = new Map();
	}
	const runIds = [...new Set([...mappings.values()].flat())];
	const unmappedExecutionIds = executionIds.filter(
		(executionId) =>
			unavailableJournalLookupCode !== '42501' && !mappings.has(executionId),
	);
	const unreadableJournalAttributionExecutionIds =
		unavailableJournalLookupCode === '42501' ? executionIds : [];
	const recoverableRunIds: string[] = [];
	const busyRunIds: string[] = [];
	for (const runId of runIds) {
		const key = advisoryKey(runId);
		const lock = await client
			.query('SELECT pg_catalog.pg_try_advisory_lock($1::bigint) AS locked', [
				key.toString(),
			])
			.catch((error: unknown) => {
				markSessionCompromised();
				throw error;
			});
		const acquired = lock.rows[0]?.locked;
		if (acquired !== true && acquired !== false) {
			markSessionCompromised();
			throw new Error('converge predecessor lock acquisition is indeterminate');
		}
		if (acquired === false) {
			busyRunIds.push(runId);
			continue;
		}
		const unlock = await client
			.query('SELECT pg_catalog.pg_advisory_unlock($1::bigint) AS unlocked', [
				key.toString(),
			])
			.catch((error: unknown) => {
				markSessionCompromised();
				throw error;
			});
		if (unlock.rows[0]?.unlocked !== true) {
			markSessionCompromised();
			throw new Error(
				'converge could not confirm predecessor run lock release',
			);
		}
		recoverableRunIds.push(runId);
	}
	const runList = (ids: readonly string[]) =>
		ids.map((id) => `run ${escapeDiagnosticText(id)}`).join(', ');
	const executionList = (ids: readonly string[]) =>
		ids.map((id) => `execution ${escapeDiagnosticText(id)}`).join(', ');
	const recoveryDetail = [
		...(busyRunIds.length === 0
			? []
			: [
					`${runList(busyRunIds)} ${busyRunIds.length === 1 ? 'is' : 'are'} still executing; retry the same migration after ${busyRunIds.length === 1 ? 'it finishes' : 'they finish'}`,
				]),
		...(recoverableRunIds.length === 0
			? []
			: [
					`reconcile ${runList(recoverableRunIds)}: call reconcilePgTransitionRun(pool, runId) or run \`dbsp reconcile --db <database> <run-id>\` once per run`,
				]),
		...(unmappedExecutionIds.length === 0
			? []
			: [
					`no journal run is recorded for ${executionList(unmappedExecutionIds)}; the ledger owner must resolve it`,
				]),
		...(unreadableJournalAttributionExecutionIds.length === 0
			? []
			: [
					`journal attribution for ${executionList(unreadableJournalAttributionExecutionIds)} could not be read (SQLSTATE 42501); the journal owner must resolve it`,
				]),
	].join('; ');
	throw new PgMigrateRefusalError(
		recoverableRunIds.length === 0 &&
			unmappedExecutionIds.length === 0 &&
			unreadableJournalAttributionExecutionIds.length === 0
			? 'busy'
			: 'recovery-required',
		[],
		`converge found live ledger reservations; ${recoveryDetail}`,
		recoverableRunIds,
		[...unmappedExecutionIds, ...unreadableJournalAttributionExecutionIds],
		busyRunIds,
	);
}

/**
 * Ledger upkeep an apply did beside its plan: indexes whose recorded identity
 * went stale (after `REINDEX … CONCURRENTLY`) and were re-recorded, and those
 * it did not re-record, with the reason. Present only when a list is non-empty.
 */
export interface PgMigrateLedgerMaintenance {
	readonly rerecordedIndexes: readonly {
		readonly table: string;
		readonly index: string;
	}[];
	readonly unprovedIndexes: readonly {
		readonly table: string;
		readonly index: string;
		readonly reason: string;
	}[];
}

/** The stale index records a check found; apply would try to re-record them. */
export interface PgMigrateCheckLedgerMaintenance {
	readonly staleIndexRecords: readonly {
		readonly table: string;
		readonly index: string;
	}[];
}

export type PgMigrateResult =
	| {
			readonly kind: 'no-drift';
			readonly applied: readonly string[];
			readonly ledgerMaintenance?: PgMigrateLedgerMaintenance;
	  }
	| {
			readonly kind: 'applied';
			readonly applied: readonly string[];
			readonly ledgerMaintenance?: PgMigrateLedgerMaintenance;
	  }
	| {
			readonly kind: 'partially-applied';
			readonly completedStepKeys: readonly string[];
			readonly notStartedStepKeys: readonly string[];
			readonly detail: string;
			readonly ledgerMaintenance?: PgMigrateLedgerMaintenance;
	  }
	| { readonly kind: 'transport-ambiguous'; readonly detail: string };

export type PgMigratePlannedStep =
	| {
			readonly stepKey: string;
			readonly order: number;
			readonly dependencyOrder: readonly string[];
			readonly address: NonNullable<NormalizedManagedStep['address']>;
			readonly kind: SchemaChange['kind'];
			readonly table: string;
			readonly column?: string;
			readonly details: string;
	  }
	| {
			readonly stepKey: string;
			readonly order: number;
			readonly dependencyOrder: readonly string[];
			readonly address: NonNullable<NormalizedManagedStep['address']>;
			readonly kind: 'adopt_table' | 'adopt_sequence';
	  }
	| {
			readonly stepKey: string;
			readonly order: number;
			readonly dependencyOrder: readonly string[];
			readonly address: NonNullable<NormalizedManagedStep['address']>;
			readonly kind: 'adopt_index';
			readonly table: string;
			readonly details: string;
	  }
	| {
			readonly kind: 'application-step';
			readonly id: string;
			readonly step: 'once';
			readonly inspected?: never;
			readonly stepKey?: never;
			readonly order?: never;
			readonly dependencyOrder?: never;
			readonly address?: never;
	  }
	| {
			readonly kind: 'application-step';
			readonly id: string;
			readonly step: 'assert';
			readonly inspected: boolean;
			readonly stepKey?: never;
			readonly order?: never;
			readonly dependencyOrder?: never;
			readonly address?: never;
	  };

export type PgMigrateCheckResult =
	| {
			readonly kind: 'no-drift';
			readonly ledgerMaintenance?: PgMigrateCheckLedgerMaintenance;
	  }
	| {
			readonly kind: 'would-apply';
			readonly planDigest: string;
			readonly steps: readonly PgMigratePlannedStep[];
			readonly ledgerMaintenance?: PgMigrateCheckLedgerMaintenance;
	  };

/** The physical target of a logical model. There is no default schema. */
export interface MigratePgInternalTarget {
	readonly schema: string;
}

export interface MigratePgInternalBaseOptions {
	readonly schema?: string;
	readonly dbCasing?: DbCasing;
	/** Internal physical-model rendering choice; public callers cannot override it. */
	readonly fkAutoIndex?: boolean;
	/** Internal physical-to-authored sequence provenance for legacy-name refusal. */
	readonly declaredSequenceNames?: ReadonlyMap<string, string>;
	/**
	 * In apply mode, create a ledger for an absent schema ledger. `pristine`
	 * refuses declared live tables or standalone sequences; `adopt-existing`
	 * also adopts matching declared relations on every converge call. The schema
	 * itself must already exist. Defaults to `never`.
	 */
	readonly initialize?: 'never' | 'pristine' | 'adopt-existing';
	/**
	 * Exact physical PostgreSQL index names that converge must leave alone on
	 * declared model tables. Each table name uses the model's naming, while the
	 * index name is used verbatim. Entries are validated before connecting: they
	 * must be distinct, name declared tables, and must not equal the name of an
	 * index listed in any declared table's `indexes`. Converge never drops a
	 * live index named here. It does not check these names against the other
	 * relations the model creates (tables, sequences, primary-key or UNIQUE
	 * constraint indexes); PostgreSQL rejects such a collision when the step
	 * runs, and converge reports it as that step's failure.
	 */
	readonly externalIndexes?: readonly {
		readonly table: string;
		readonly name: string;
	}[];
	/** Exact physical columns authorized for retirement after the application steps. */
	readonly allowDropColumns?: readonly {
		readonly table: string;
		readonly column: string;
	}[];
	/** Exact PostgreSQL event trigger names the caller accepts for opted-in column removals. */
	readonly allowEventTriggers?: readonly string[];
	/** Protect explicit table adoption with the initial session controller. */
	readonly requireAdoptionController?: true;
	/**
	 * Transactional application-owned schema work. Recorded runs append
	 * `application-step:<id>` to `applied`, after ordinary changes and before
	 * opted-in column removals.
	 * The transaction facade rejects leading transaction-control keywords; it is
	 * a correctness guard, not a security boundary for code in this process.
	 */
	readonly steps?: readonly PgMigrateApplicationStep[];
	/**
	 * Whether converge builds a declared index that is missing on a table that
	 * already exists. `refuse` (the default) refuses its `create_index`
	 * `unsupported-change`; an index already present is unaffected.
	 * `build-in-transaction` builds it with a plain `CREATE INDEX` in its own step, which holds `SHARE`
	 * on the table until the step commits: writes to that table wait for the
	 * whole build. An index on a partitioned table, an index on an expression,
	 * and an index the same call would build while it drops another index of
	 * that table stay refused. See
	 * {@link https://oorabona.github.io/db-semantic-planner/guide/migrate#indexes-and-foreign-keys-on-existing-tables | the migration guide}.
	 */
	readonly existingTableIndexes?: 'refuse' | 'build-in-transaction';
}

export interface MigratePgInternalOptions extends MigratePgInternalBaseOptions {
	readonly mode?: 'apply';
}

export interface MigratePgInternalCheckOptions
	extends MigratePgInternalBaseOptions {
	readonly mode: 'check';
}

type Queryable = Pick<PoolClient, 'query'>;

const lockedConvergeClients = new WeakSet<object>();

function schemaHome(schema: string): LedgerHome {
	return { scope: 'schema', schema };
}

function addressHome(address: LedgerAddress): LedgerHome {
	if (!address.schema)
		throw new Error(`converge address ${address.name} has no schema ledger`);
	return schemaHome(address.schema);
}

function refusal(
	kind: PgMigrateRefusal,
	changes: readonly SchemaChange[],
	detail: string,
	options?: ErrorOptions,
): PgMigrateRefusalError {
	return new PgMigrateRefusalError(
		kind,
		changes.map((change) => ({
			kind: change.kind,
			table: change.table,
			...(change.column === undefined ? {} : { column: change.column }),
			...((change.kind === 'create_index' || change.kind === 'drop_index') &&
			change.meta?.index !== undefined &&
			typeof change.meta.index === 'object' &&
			!Array.isArray(change.meta.index) &&
			typeof (change.meta.index as IndexIR).name === 'string'
				? { index: (change.meta.index as IndexIR).name }
				: {}),
			details: change.details,
		})),
		detail,
		undefined,
		undefined,
		undefined,
		undefined,
		options,
	);
}

function applicationStepFailure(error: PgApplicationStepError): {
	readonly detail: string;
	readonly cause: unknown;
} {
	const heading = `application step ${escapeDiagnosticText(error.stepId)}`;
	if (error.callbackFailure)
		return {
			detail: `${heading}: ${escapeDiagnosticText(error.message)}`,
			cause: error,
		};
	const originalCause = error.cause ?? error;
	const leafCause = originalApplicationStepCause(originalCause);
	const compositeCause = applicationStepCleanupCause(originalCause);
	const code = pgErrorCode(leafCause);
	const message =
		leafCause instanceof Error ? leafCause.message : String(leafCause);
	return {
		detail: `${heading}: ${code === undefined ? escapeDiagnosticText(message) : `${escapeDiagnosticText(code)} ${escapeDiagnosticText(message)}`}`,
		cause: compositeCause ?? leafCause,
	};
}

function applicationStepCleanupCause(error: unknown): unknown | undefined {
	const seen = new Set<unknown>();
	let current = error;
	while (
		typeof current === 'object' &&
		current !== null &&
		!seen.has(current)
	) {
		seen.add(current);
		if (Object.hasOwn(current, 'cleanupError')) return current;
		const cause = (current as { readonly cause?: unknown }).cause;
		if (cause === undefined) break;
		current = cause;
	}
	return undefined;
}

function originalApplicationStepCause(error: unknown): unknown {
	const seen = new Set<unknown>();
	let current = error;
	while (
		typeof current === 'object' &&
		current !== null &&
		!seen.has(current)
	) {
		seen.add(current);
		if (pgErrorCode(current) !== undefined) return current;
		const cause = (current as { readonly cause?: unknown }).cause;
		if (cause === undefined) break;
		current = cause;
	}
	return current;
}

function pgErrorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null) return undefined;
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === 'string' ? code : undefined;
}

function invalidOptions(detail: string): PgMigrateRefusalError {
	return new PgMigrateRefusalError('invalid-options', [], detail);
}

const APPLICATION_STEP_DOLLAR_USER_SCHEMA_MESSAGE =
	'converge application steps do not support schema $user';

function initializationFailure(
	home: LedgerHome,
	code: string,
	step: string,
	detail: string,
): PgMigrateRefusalError {
	return new PgMigrateRefusalError(
		'initialization-refused',
		[],
		`converge initialization refuses ${home.scope === 'database' ? 'database' : home.schema}: ${detail}`,
		undefined,
		undefined,
		undefined,
		{ home, code, step, detail },
	);
}

function reportInitializationFailure(
	report: Awaited<ReturnType<typeof runPgMigrateInitializationPreflight>>,
): PgMigrateRefusalError | undefined {
	const failed = report.scopes.find((scope) => scope.outcome === 'failed');
	if (failed) {
		const code = failed.refusal?.code ?? 'reinitialize-preflight-failed';
		const detail = failed.refusal?.detail ?? failed.reason.message;
		if (code === 'reinitialize-preflight-advisory-lock')
			return new PgMigrateRefusalError('busy', [], detail);
		return initializationFailure(
			failed.ledger,
			code,
			failed.reason.step,
			detail,
		);
	}
	const notAttempted = report.scopes.find(
		(scope) => scope.outcome === 'not-attempted',
	);
	if (!notAttempted) return undefined;
	return initializationFailure(
		notAttempted.ledger,
		'reinitialize-preflight-failed',
		'output',
		'reinitialize-preflight did not attempt this scope',
	);
}

type DeclaredRelationNames = Readonly<{
	tables: ReadonlySet<string>;
	sequences: ReadonlySet<string>;
}>;

async function declaredRelationNames(
	client: PoolClient,
	schema: string,
	names: readonly string[],
): Promise<DeclaredRelationNames> {
	if (names.length === 0) return { tables: new Set(), sequences: new Set() };
	const result = await client.query(
		`SELECT relation.relname AS name, relation.relkind AS kind FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) AND relation.relkind IN ('r', 'p', 'f', 'S')`,
		[schema, names],
	);
	const tables = new Set<string>();
	const sequences = new Set<string>();
	for (const row of result.rows) {
		if (typeof row.name !== 'string') continue;
		if (row.kind === 'r' || row.kind === 'p' || row.kind === 'f')
			tables.add(row.name);
		else if (row.kind === 'S') sequences.add(row.name);
	}
	return { tables, sequences };
}

function declaredIndexNames(model: ModelIR): ReadonlySet<string> {
	return new Set(
		[...model.tables.values()].flatMap((table) => {
			return table.indexes.map((index) =>
				resolvePgsqlDeclaredIndexName(table, index),
			);
		}),
	);
}

type ResolvedOwnershipMask = Readonly<{
	checks: ReadonlySet<string>;
	columnTypes: ReadonlySet<string>;
	indexes: ReadonlySet<string>;
}>;

type ResolvedApplicationOwnership = Readonly<{
	mask: ResolvedOwnershipMask;
	canonical: PgMigrateAssertOwnership;
	checks: readonly PgApplicationStepResolvedOwnedCheck[];
}>;

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function sortedOwnershipEntries(
	entries: readonly { readonly table: string; readonly name: string }[],
): readonly { readonly table: string; readonly name: string }[] {
	return [...entries].sort((left, right) =>
		compareCodeUnits(
			pgsqlSurfaceKey(left.table, left.name),
			pgsqlSurfaceKey(right.table, right.name),
		),
	);
}

function validateApplicationOwnership(
	model: ModelIR,
	steps: readonly PgMigrateApplicationStep[],
	schema: string,
): ReadonlyMap<string, ResolvedApplicationOwnership> {
	const resolved = new Map<string, ResolvedApplicationOwnership>();
	const claimed = {
		checks: new Set<string>(),
		columnTypes: new Set<string>(),
		indexes: new Set<string>(),
	};
	const executionRanks = new Map(
		steps.map((step, index) => [
			step.id,
			(step.phase === 'before-generated-ddl' ? 0 : steps.length) + index,
		]),
	);
	const earlierCheckOwners = new Map<string, { id: string; rank: number }>();
	const tables = new Map(
		[...model.tables.values()].map((table) => [table.name, table]),
	);
	const ownershipLookups = new Map<
		string,
		{
			readonly columns: ReadonlyMap<string, ColumnIR>;
			readonly checks: ReadonlyMap<
				string,
				NonNullable<TableIR['checkConstraints']>[number]
			>;
			readonly checkNameMultiplicity: ReadonlyMap<string, number>;
			readonly indexes: ReadonlyMap<string, readonly IndexIR[]>;
			readonly physicalTable: string;
		}
	>();
	const lookupFor = (table: TableIR) => {
		const existing = ownershipLookups.get(table.name);
		if (existing) return existing;
		const columns = new Map<string, ColumnIR>();
		for (const column of table.columns) {
			if (!columns.has(column.name)) columns.set(column.name, column);
		}
		const checks = new Map<
			string,
			NonNullable<TableIR['checkConstraints']>[number]
		>();
		const checkNameMultiplicity = new Map<string, number>();
		for (const check of table.checkConstraints ?? []) {
			if (!checks.has(check.name)) checks.set(check.name, check);
			checkNameMultiplicity.set(
				check.name,
				(checkNameMultiplicity.get(check.name) ?? 0) + 1,
			);
		}
		const indexes = new Map<string, IndexIR[]>();
		for (const index of table.indexes) {
			const physicalName = resolvePgsqlDeclaredIndexName(table, index);
			const matching = indexes.get(physicalName);
			if (matching) matching.push(index);
			else indexes.set(physicalName, [index]);
		}
		const lookup = {
			columns,
			checks,
			checkNameMultiplicity,
			indexes,
			physicalTable: table.name,
		};
		ownershipLookups.set(table.name, lookup);
		return lookup;
	};
	const foreignKeyReferencedKeys = new Set(
		[...model.tables.values()].flatMap((table) =>
			table.foreignKeys.flatMap((foreignKey) => {
				if (!isLocalReference(foreignKey.references, schema)) return [];
				const columns = canonicalColumnSet(foreignKey.references.columns);
				return columns === undefined
					? []
					: [pgsqlSurfaceKey(foreignKey.references.table, columns)];
			}),
		),
	);
	for (const step of steps) {
		if (step.kind !== 'assert' || step.owns === undefined) continue;
		const masks: {
			checks: Set<string>;
			columnTypes: Set<string>;
			indexes: Set<string>;
		} = {
			checks: new Set(),
			columnTypes: new Set(),
			indexes: new Set(),
		};
		const checks: { table: string; name: string }[] = [];
		const resolvedChecks: PgApplicationStepResolvedOwnedCheck[] = [];
		const columnTypes: { table: string; column: string }[] = [];
		const indexes: { table: string; name: string }[] = [];
		for (const entry of step.owns.columnTypes ?? []) {
			const table = tables.get(entry.table);
			if (!table)
				throw invalidOptions(
					`converge application step ${step.id} owns columnTypes on undeclared table ${entry.table}`,
				);
			const lookup = lookupFor(table);
			const column = lookup.columns.get(entry.column);
			if (!column)
				throw invalidOptions(
					`converge application step ${step.id} owns undeclared column ${entry.table}.${entry.column}`,
				);
			const physicalColumn = column.name;
			const key = pgsqlSurfaceKey(lookup.physicalTable, physicalColumn);
			if (claimed.columnTypes.has(key))
				throw invalidOptions(
					`converge application steps own column type twice: ${key}`,
				);
			claimed.columnTypes.add(key);
			masks.columnTypes.add(key);
			columnTypes.push({
				table: lookup.physicalTable,
				column: physicalColumn,
			});
		}
		for (const entry of step.owns.checks ?? []) {
			const table = tables.get(entry.table);
			if (!table)
				throw invalidOptions(
					`converge application step ${step.id} owns checks on undeclared table ${entry.table}`,
				);
			const lookup = lookupFor(table);
			const check = lookup.checks.get(entry.name);
			if (!check)
				throw invalidOptions(
					`converge application step ${step.id} owns undeclared CHECK ${entry.table}.${entry.name}`,
				);
			const physicalName = check.name;
			const multiplicity = lookup.checkNameMultiplicity.get(physicalName) ?? 0;
			if (multiplicity !== 1)
				throw invalidOptions(
					`converge application step ${step.id} owns ambiguous CHECK ${lookup.physicalTable}.${physicalName}`,
				);
			const key = pgsqlSurfaceKey(lookup.physicalTable, physicalName);
			if (claimed.checks.has(key))
				throw invalidOptions(
					`converge application steps own CHECK twice: ${key}`,
				);
			claimed.checks.add(key);
			masks.checks.add(key);
			checks.push({ table: lookup.physicalTable, name: physicalName });
			resolvedChecks.push({
				table: entry.table,
				name: entry.name,
				physicalTable: lookup.physicalTable,
				physicalName,
				expression: check.expression,
			});
		}
		for (const entry of step.owns.indexes ?? []) {
			const table = tables.get(entry.table);
			if (!table)
				throw invalidOptions(
					`converge application step ${step.id} owns indexes on undeclared table ${entry.table}`,
				);
			const lookup = lookupFor(table);
			const matching = lookup.indexes.get(entry.name) ?? [];
			if (matching.length === 0)
				throw invalidOptions(
					`converge application step ${step.id} owns undeclared index ${entry.table}.${entry.name}`,
				);
			if (matching.length !== 1)
				throw invalidOptions(
					`converge application step ${step.id} owns ambiguous index ${lookup.physicalTable}.${entry.name}`,
				);
			const physicalName = entry.name;
			const index = matching[0]!;
			if (
				index.unique === true &&
				foreignKeyReferencedKeys.has(
					pgsqlSurfaceKey(table.name, canonicalColumnSet(index.columns) ?? ''),
				)
			)
				throw invalidOptions(
					`converge application step ${step.id} owns unique index ${lookup.physicalTable}.${entry.name} required by a declared foreign key`,
				);
			const key = pgsqlSurfaceKey(lookup.physicalTable, physicalName);
			if (claimed.indexes.has(key))
				throw invalidOptions(
					`converge application steps own index twice: ${key}`,
				);
			claimed.indexes.add(key);
			masks.indexes.add(key);
			indexes.push({ table: lookup.physicalTable, name: physicalName });
		}
		if (
			(checks.length > 0 || indexes.length > 0) &&
			step.phase !== 'after-generated-ddl'
		)
			throw invalidOptions(
				`converge application step ${step.id} owns CHECKs or indexes but is not after-generated-ddl`,
			);
		const rank = executionRanks.get(step.id);
		if (rank === undefined)
			throw new Error(
				`converge application step ${step.id} has no execution rank`,
			);
		for (const columnType of columnTypes) {
			const earlierCheckOwner = earlierCheckOwners.get(columnType.table);
			if (
				earlierCheckOwner !== undefined &&
				earlierCheckOwner.id !== step.id &&
				earlierCheckOwner.rank < rank
			)
				throw invalidOptions(
					`converge application step ${earlierCheckOwner.id} owns CHECKs on ${columnType.table} before column type owner ${step.id}; CHECK owners must run after column type owners on the same table`,
				);
		}
		for (const check of resolvedChecks)
			if (!earlierCheckOwners.has(check.physicalTable))
				earlierCheckOwners.set(check.physicalTable, { id: step.id, rank });
		const canonical: PgMigrateAssertOwnership = {
			...(checks.length === 0
				? {}
				: { checks: sortedOwnershipEntries(checks) }),
			...(columnTypes.length === 0
				? {}
				: {
						columnTypes: [...columnTypes].sort((left, right) =>
							compareCodeUnits(
								pgsqlSurfaceKey(left.table, left.column),
								pgsqlSurfaceKey(right.table, right.column),
							),
						),
					}),
			...(indexes.length === 0
				? {}
				: { indexes: sortedOwnershipEntries(indexes) }),
		};
		resolved.set(step.id, { mask: masks, canonical, checks: resolvedChecks });
	}
	return resolved;
}

/** Validate logical option entries and produce physical keys for diff matching. */
function validateExternalIndexes(
	model: ModelIR,
	options: MigratePgInternalBaseOptions,
): ReadonlySet<string> {
	const supplied = options.externalIndexes;
	if (supplied === undefined) return new Set();
	if (!Array.isArray(supplied))
		throw invalidOptions('converge externalIndexes must be an array');

	const declaredTables = new Set(model.tables.keys());
	const declaredIndexes = declaredIndexNames(model);
	const seen = new Set<string>();
	const externalIndexKeys = new Set<string>();
	for (const [position, entry] of supplied.entries()) {
		const label = `externalIndexes[${position}]`;
		if (
			entry === null ||
			typeof entry !== 'object' ||
			Array.isArray(entry) ||
			typeof entry.table !== 'string' ||
			entry.table.length === 0 ||
			typeof entry.name !== 'string' ||
			entry.name.length === 0
		)
			throw invalidOptions(
				`converge ${label} must be an object with non-empty string table and name fields`,
			);

		if (seen.has(entry.name))
			throw invalidOptions(
				`converge ${label} duplicates external index ${entry.name}`,
			);
		seen.add(entry.name);

		if (!declaredTables.has(entry.table))
			throw invalidOptions(
				`converge ${label} names undeclared table ${entry.table}`,
			);
		if (declaredIndexes.has(entry.name))
			throw invalidOptions(
				`converge ${label} names declared index ${entry.name}`,
			);
		externalIndexKeys.add(pgsqlSurfaceKey(entry.table, entry.name));
	}
	return externalIndexKeys;
}

/**
 * Converge has one declaration-scoped, external-index-masked comparison.  The
 * same function is used before planning and again while the adoption claim is
 * open, preventing its admission check from drifting from the initial plan.
 */
async function compareConvergeMaskedSchema(input: {
	readonly executor: PoolClient;
	readonly physical: PgPhysicalModel;
	readonly model?: ModelIR;
	readonly externalIndexes: ReadonlySet<string>;
	readonly ownership?: ResolvedOwnershipMask;
	readonly declaredSequenceNames: ReadonlyMap<string, string>;
	readonly tolerateAdoptedLookups?: ReadonlySet<string>;
	readonly withdrawnIndexNames?: ReadonlySet<string>;
	readonly catalogRead?: PgAdoptionCatalogRead;
	/** Set for the plan of the whole model only: nothing else is grouped. */
	readonly planning?: true;
}) {
	const compare =
		input.planning === true
			? planPgDeclaredAdoptionSchema
			: comparePgDeclaredAdoptionSchema;
	try {
		return await compare({
			executor: input.executor,
			model: input.model ?? input.physical.model,
			schema: input.physical.schema,
			dbCasing: 'preserve',
			physical: input.physical,
			externalIndexMask: input.externalIndexes,
			...(input.ownership === undefined
				? {}
				: { ownershipMask: input.ownership }),
			declaredSequenceNames: input.declaredSequenceNames,
			...(input.tolerateAdoptedLookups === undefined
				? {}
				: { tolerateAdoptedLookups: input.tolerateAdoptedLookups }),
			...(input.withdrawnIndexNames === undefined
				? {}
				: { withdrawnIndexNames: input.withdrawnIndexNames }),
			...(input.catalogRead === undefined
				? {}
				: { catalogRead: input.catalogRead }),
		});
	} catch (error) {
		if (error instanceof PgNamedForeignKeyPlanRefusal)
			throw refusal('unsupported-change', error.changes, error.message, {
				cause: error,
			});
		throw error;
	}
}

/** Whether its details say what to write in the declaration, or to create. */
function saysWhatToWrite(change: SchemaChange): boolean {
	return (
		(change.kind === 'alter_column_auto_increment' &&
			change.meta?.transition === 'enable') ||
		(change.kind === 'alter_column_type' &&
			spellingAdvice(change.meta?.toType as string | undefined) !== '')
	);
}

function startupSafeAddColumn(change: SchemaChange): boolean {
	if (change.kind !== 'add_column' || !change.meta?.column) return false;
	const column = change.meta.column;
	if (typeof column !== 'object' || Array.isArray(column)) return false;
	const record = column as Record<string, unknown>;
	// This is intentionally a positive shape allowlist. New ColumnIR surface
	// cannot become startup DDL until this list is deliberately reconsidered.
	if (
		!Object.keys(record).every((key) =>
			[
				'name',
				'type',
				'nullable',
				'js',
				'originalDbType',
				'dbTypeInherited',
				'default',
				// An enum that the schema declares, by its name.
				...(isDeclaredEnumType(record) ? ['originalDbTypeSchemaScope'] : []),
			].includes(key),
		) ||
		[
			'logicalIdentity',
			'originalDbTypeSchema',
			'unique',
			'uniqueConstraintName',
			'autoIncrement',
			'collation',
			'comment',
			'identity',
		].some((field) => record[field] !== undefined) ||
		typeof record.name !== 'string' ||
		typeof record.type !== 'string' ||
		typeof record.nullable !== 'boolean' ||
		(record.js !== undefined &&
			(typeof record.js !== 'string' || record.js.length === 0)) ||
		(record.dbTypeInherited !== undefined && record.dbTypeInherited !== true) ||
		(record.originalDbType !== undefined &&
			(typeof record.originalDbType !== 'string' ||
				record.originalDbType.length === 0))
	)
		return false;

	const hasDefault = record.default !== undefined;
	const defaultIsLiteral =
		typeof record.default === 'boolean' ||
		(typeof record.default === 'number' && Number.isFinite(record.default)) ||
		(typeof record.default === 'string' && !record.default.endsWith('()'));
	return (
		(!hasDefault || defaultIsLiteral) &&
		((record.nullable === true && !hasDefault) ||
			(record.nullable === false && hasDefault))
	);
}

async function assertDefaultedColumnsUseBuiltInBaseTypesOrEnums(
	client: Queryable,
	changes: readonly SchemaChange[],
	schema: string,
): Promise<void> {
	for (const change of changes) {
		if (change.kind !== 'add_column' || !change.meta?.column) continue;
		const column = change.meta.column;
		if (typeof column !== 'object' || Array.isArray(column)) continue;
		const record = column as Record<string, unknown>;
		if (record.default === undefined) continue;

		const typeName = mapColumnType(column as ColumnIR, schema);
		const type = (
			await client.query<{
				readonly typtype: string;
				readonly is_pg_catalog: boolean;
			}>(
				"SELECT t.typtype, t.typnamespace = 'pg_catalog'::pg_catalog.regnamespace AS is_pg_catalog FROM pg_catalog.pg_type t WHERE t.oid = pg_catalog.to_regtype($1)",
				[typeName],
			)
		).rows[0];
		if (
			type === undefined ||
			(type.typtype !== 'e' && (type.typtype !== 'b' || !type.is_pg_catalog))
		)
			throw refusal(
				'unsupported-change',
				[change],
				`converge refuses defaulted column ${record.name} with ${type?.typtype ?? 'unresolvable'} type ${typeName}`,
			);
	}
}

function generatedAddress(
	change: SchemaChange,
	database: string,
	schema: string,
): LedgerAddress {
	return addressForChange({ change, database, schema });
}

function referencedTableAddress(
	change: SchemaChange,
	database: string,
	schema: string,
): LedgerAddress | undefined {
	const fk = change.meta?.fk;
	if (!fk || typeof fk !== 'object' || Array.isArray(fk)) return undefined;
	const references = (fk as Record<string, unknown>).references;
	if (
		!references ||
		typeof references !== 'object' ||
		Array.isArray(references)
	)
		return undefined;
	const record = references as Record<string, unknown>;
	if (typeof record.table !== 'string' || record.table.length === 0)
		return undefined;
	if (record.schema !== undefined && typeof record.schema !== 'string')
		return undefined;
	return {
		scope: 'schema',
		engine: 'postgresql',
		database,
		schema: record.schema ?? schema,
		kind: 'table',
		name: record.table,
	};
}

function additiveChange(
	change: SchemaChange,
	database: string,
	schema: string,
	createdTableAddresses: ReadonlySet<string>,
	existingTableIndexes: boolean,
): boolean {
	if (change.kind === 'create_table') return true;
	// A foreign-key validation is decided by assertExistingTableAdmissions; a CHECK one stays refused.
	if (change.kind === 'validate_constraint')
		return (
			foreignKeyForChange(change) !== undefined &&
			change.meta?.check === undefined
		);
	if (change.kind === 'add_column') return startupSafeAddColumn(change);
	if (change.kind === 'alter_column_nullable')
		return (
			change.column !== undefined &&
			change.meta?.oldNullable === false &&
			change.meta.nullable === true
		);
	if (change.kind === 'create_sequence') return true;
	// Index removals are decided by converge's own index planning (D1).
	if (change.kind === 'drop_index') return true;
	if (
		change.kind !== 'create_index' &&
		change.kind !== 'add_check_constraint' &&
		change.kind !== 'add_unique_constraint' &&
		change.kind !== 'add_foreign_key'
	)
		return false;
	if (isUnnamedExpressionOnlyIndex(change))
		throw refusal(
			'unsupported-change',
			[change],
			`converge refuses unnamed expression-only index on ${change.table}; name the index`,
		);
	const address = generatedAddress(change, database, schema);
	const parent = parentAddress(address);
	if (change.kind === 'create_index' && parent)
		return (
			existingTableIndexes ||
			createdTableAddresses.has(canonicalJsonDigest(parent))
		);
	if (
		(change.kind === 'add_check_constraint' ||
			change.kind === 'add_unique_constraint') &&
		parent
	)
		return createdTableAddresses.has(canonicalJsonDigest(parent));
	// Decided by assertExistingTableAdmissions.
	if (change.kind === 'add_foreign_key' && parent)
		return referencedTableAddress(change, database, schema) !== undefined;
	return false;
}

async function assertNullableColumnChanges(
	client: PoolClient,
	schema: string,
	changes: readonly SchemaChange[],
	ownedColumnTypes?: ReadonlySet<string>,
): Promise<void> {
	const relaxations = changes.filter(
		(change) => change.kind === 'alter_column_nullable',
	);
	if (relaxations.length === 0) return;
	const owned = relaxations.filter(
		({ table, column }) =>
			column !== undefined &&
			ownedColumnTypes?.has(pgsqlSurfaceKey(table, column)),
	);
	if (owned.length > 0)
		throw refusal(
			'unsupported-change',
			owned,
			'converge refuses change alter_column_nullable while an application step owns the column type',
		);

	// The live catalogue can protect a column even when the declaration does
	// not. A recursive ALTER would also edit tables outside this column step.
	const blocked = await client.query<{ position: number }>(
		`SELECT requested.position::pg_catalog.int4
		 FROM ROWS FROM (pg_catalog.unnest($2::pg_catalog.text[]), pg_catalog.unnest($3::pg_catalog.text[]))
		      WITH ORDINALITY AS requested(table_name, column_name, position)
		 JOIN pg_catalog.pg_namespace ns ON ns.nspname = $1
		 JOIN pg_catalog.pg_class rel ON rel.relnamespace = ns.oid AND rel.relname = requested.table_name
		 JOIN pg_catalog.pg_attribute col ON col.attrelid = rel.oid AND col.attname = requested.column_name
		 JOIN pg_catalog.pg_type column_type ON column_type.oid = col.atttypid
		 LEFT JOIN pg_catalog.pg_constraint not_null ON not_null.conrelid = rel.oid
		      AND not_null.contype = 'n' AND col.attnum = ANY(not_null.conkey)
		 WHERE col.attidentity <> ''
		    OR (column_type.typtype = 'd' AND EXISTS (
		        WITH RECURSIVE domain_chain(rejects_null, base_type) AS (
		            SELECT column_type.typnotnull, column_type.typbasetype
		            UNION ALL
		            SELECT parent_type.typnotnull, parent_type.typbasetype
		            FROM domain_chain domain
		            JOIN pg_catalog.pg_type parent_type ON parent_type.oid = domain.base_type
		            WHERE NOT domain.rejects_null
		        )
		        SELECT 1 FROM domain_chain WHERE rejects_null
		    ))
		    OR EXISTS (
		        SELECT 1 FROM pg_catalog.pg_index idx
		        WHERE idx.indrelid = rel.oid AND (idx.indisprimary OR idx.indisreplident)
		          AND col.attnum = ANY((idx.indkey::pg_catalog.int2[])[0:idx.indnkeyatts - 1])
		    )
		    OR (not_null.connoinherit IS DISTINCT FROM true AND EXISTS (
		        SELECT 1 FROM pg_catalog.pg_inherits child WHERE child.inhparent = rel.oid
		    ))
		    OR EXISTS (
		        SELECT 1 FROM pg_catalog.pg_inherits parent
		        JOIN pg_catalog.pg_attribute inherited ON inherited.attrelid = parent.inhparent
		        WHERE (rel.relispartition OR not_null.oid IS NULL) AND parent.inhrelid = rel.oid
		          AND inherited.attname = col.attname AND inherited.attnotnull
		    )
		    OR not_null.coninhcount > 0
		 ORDER BY requested.position`,
		[
			schema,
			relaxations.map(({ table }) => table),
			relaxations.map(({ column }) => column),
		],
	);
	if (blocked.rows.length > 0)
		throw refusal(
			'unsupported-change',
			blocked.rows.map(({ position }) => relaxations[position - 1]!),
			'converge refuses change alter_column_nullable on protected or inherited columns',
		);
}

function parentAddress(address: LedgerAddress): LedgerAddress | undefined {
	if (
		address.kind !== 'column' &&
		address.kind !== 'index' &&
		address.kind !== 'constraint'
	)
		return undefined;
	const parent = address.parent;
	if (!parent) return undefined;
	return {
		scope: address.scope,
		engine: parent.engine,
		database: parent.database,
		...(parent.schema === undefined ? {} : { schema: parent.schema }),
		...(parent.parent === undefined ? {} : { parent: parent.parent }),
		kind: parent.kind,
		name: parent.name,
	};
}

function mintPgMigrateLockedRun(
	client: PoolClient,
	run: TransitionRunMetadata,
): PgLockedRun {
	if (!lockedConvergeClients.has(client))
		throw new Error('converge witness requires the held schema ledger lock');
	return lockPgJournalRun(mintDurablyLoadedRun(run));
}

async function databaseId(client: Queryable): Promise<string> {
	const database = (
		await client.query('SELECT current_database() AS database_id')
	).rows[0]?.database_id;
	if (typeof database !== 'string' || database.length === 0)
		throw new Error('converge could not read PostgreSQL database identity');
	return database;
}

type ManagedCurrent = 'managed' | 'unmanaged' | 'absent';

type DeclaredAdoptionAdmission =
	| { readonly kind: 'managed' }
	| {
			readonly kind: 'unknown';
			readonly catalogueIdentity: NonNullable<
				LedgerAddress['catalogueIdentity']
			>;
	  }
	| { readonly kind: 'absent' }
	| { readonly kind: 'refused' };

/** Read one catalogue identity and classify its corresponding ledger terminal. */
async function isManagedCurrent(
	client: TransitionJournalQueryable,
	address: LedgerAddress,
): Promise<ManagedCurrent> {
	return (await readCurrentOwnership(client, address)).state;
}

async function readCurrentOwnership(
	client: TransitionJournalQueryable,
	address: LedgerAddress,
): Promise<{
	readonly state: ManagedCurrent;
	readonly terminal?: LedgerChainMember;
	readonly hasHistory?: boolean;
}> {
	const live = await readPgCatalogueIdentity(client, address);
	if (!live?.catalogueIdentity) return { state: 'absent' };
	const chain = await readPgLedgerAddressChain(
		client,
		addressHome(address),
		address,
	);
	const state = projectLedgerChain(chain);
	const managed =
		state.kind === 'projected-ledger-chain' &&
		state.stableState === 'managed' &&
		isDeepStrictEqual(
			chain.terminalMember?.catalogueIdentity,
			live.catalogueIdentity,
		);
	return {
		state: managed ? 'managed' : 'unmanaged',
		...(managed && chain.terminalMember
			? { terminal: chain.terminalMember }
			: {}),
		hasHistory: chain.events.length > 0,
	};
}

/**
 * Admission for a declared adoption is deliberately narrower than ordinary
 * ownership: adopt-intent opens only from a projected unknown ledger state.
 */
async function declaredAdoptionAdmission(
	client: TransitionJournalQueryable,
	address: LedgerAddress,
): Promise<DeclaredAdoptionAdmission> {
	const live = await readPgCatalogueIdentity(client, address);
	if (!live?.catalogueIdentity) return { kind: 'absent' };
	const chain = await readPgLedgerAddressChain(
		client,
		addressHome(address),
		address,
	);
	const state = projectLedgerChain(chain);
	if (state.kind !== 'projected-ledger-chain') return { kind: 'refused' };
	if (state.stableState === 'unknown')
		return { kind: 'unknown', catalogueIdentity: live.catalogueIdentity };
	if (
		state.stableState === 'managed' &&
		isDeepStrictEqual(
			chain.terminalMember?.catalogueIdentity,
			live.catalogueIdentity,
		)
	)
		return { kind: 'managed' };
	return { kind: 'refused' };
}

function declaredAdoptionTable(
	model: ModelIR,
	address: LedgerAddress,
): TableIR {
	const table = [...model.tables.values()].find(
		(candidate) => candidate.name === address.name,
	);
	if (!table)
		throw new Error(
			`converge adoption step for ${address.name} has no declared table`,
		);
	return table;
}

/** Whether an adoption accepts this difference: the call adds the part, as on a managed table. */
function adoptionAddition(
	change: SchemaChange,
	database: string,
	schema: string,
	existingTableIndexes: boolean,
): boolean {
	return (
		(change.kind === 'add_column' ||
			change.kind === 'create_index' ||
			change.kind === 'add_foreign_key') &&
		additiveChange(change, database, schema, new Set(), existingTableIndexes)
	);
}

/** One key per difference of a table, to compare the plan with what the claim reads. */
function adoptionDifferenceKeys(
	changes: readonly SchemaChange[],
	schema: string,
): readonly string[] {
	return changes
		.map((change) => {
			const foreignKey = foreignKeyForChange(change);
			return JSON.stringify([
				change.kind,
				change.column ?? null,
				indexForChange(change)?.name ?? null,
				foreignKey === undefined ? null : fkKey(foreignKey, schema),
				change.details,
			]);
		})
		.sort();
}

/** The declaration of a table without the parts that the call adds after its adoption. */
function declarationWithout(
	table: TableIR,
	additions: readonly SchemaChange[],
	schema: string,
): TableIR {
	if (additions.length === 0) return table;
	const columns = new Set(
		additions.flatMap(({ kind, column }) =>
			kind === 'add_column' && column !== undefined ? [column] : [],
		),
	);
	const indexes = additions.flatMap((change) => indexForChange(change) ?? []);
	const foreignKeys = new Set(
		additions.flatMap((change) => {
			const foreignKey = foreignKeyForChange(change);
			return foreignKey === undefined ? [] : [fkKey(foreignKey, schema)];
		}),
	);
	return {
		...table,
		columns: table.columns.filter(({ name }) => !columns.has(name)),
		indexes: table.indexes.filter(
			(index) =>
				!indexes.some((added) =>
					index.name === undefined && added.name === undefined
						? isDeepStrictEqual(index, added)
						: index.name === added.name,
				),
		),
		foreignKeys: table.foreignKeys.filter(
			(key) => !foreignKeys.has(fkKey(key, schema)),
		),
	};
}

async function assertOwnedChange(
	client: PoolClient,
	change: SchemaChange,
	step: NormalizedManagedStep,
	createdTableAddresses: ReadonlySet<string>,
	previouslyCreatedAddresses: ReadonlySet<string>,
	laterCreatedAddresses: ReadonlySet<string>,
): Promise<void> {
	const address = step.address;
	if (!address) throw new Error(`converge step ${step.stepKey} has no address`);
	const parent = parentAddress(address);
	const requiresCreatedParent =
		change.kind === 'add_check_constraint' ||
		change.kind === 'add_unique_constraint';
	let parentTerminal: LedgerChainMember | undefined;
	if (
		parent &&
		requiresCreatedParent &&
		!createdTableAddresses.has(canonicalJsonDigest(parent))
	)
		throw refusal(
			'unsupported-change',
			[change],
			`converge refuses ${change.kind} on a table not created by this run`,
		);
	if (
		parent &&
		!requiresCreatedParent &&
		!previouslyCreatedAddresses.has(canonicalJsonDigest(parent))
	) {
		if (laterCreatedAddresses.has(canonicalJsonDigest(parent)))
			throw refusal(
				'unmanaged-parent',
				[change],
				`converge refuses ${change.kind} because parent ${parent.name} is created later in the manifest`,
			);
		const ownership = await readCurrentOwnership(client, parent);
		if (ownership.state !== 'managed')
			throw refusal(
				'unmanaged-parent',
				[change],
				`converge refuses ${change.kind} on unmanaged parent ${parent.name}`,
			);
		parentTerminal = ownership.terminal;
	}
	const ownership = await readCurrentOwnership(client, address);
	if (ownership.state !== 'unmanaged') return;
	// An inline column has no separate claim. Its managed table's recorded
	// observation proves it existed at creation or adoption. A later column with an
	// independent claim must still pass the ordinary ownership check.
	if (
		change.kind === 'alter_column_nullable' &&
		parent &&
		ownership.hasHistory === false &&
		parentTerminal &&
		(await hasRecordedInlineNotNullColumn(
			client,
			parent,
			address,
			parentTerminal,
		))
	)
		return;
	throw refusal(
		'unmanaged-object',
		[change],
		`converge refuses unmanaged live ${address.kind} ${address.name}`,
	);
}

async function hasRecordedInlineNotNullColumn(
	client: PoolClient,
	table: LedgerAddress,
	column: LedgerAddress,
	terminal: LedgerChainMember,
): Promise<boolean> {
	const observed = terminal.observed?.value;
	if (
		observed === null ||
		typeof observed !== 'object' ||
		!('kind' in observed) ||
		observed.kind !== 'table'
	)
		return false;
	const adopted = terminal.eventKind === 'adopt';
	const shape = adopted && 'shape' in observed ? observed.shape : observed;
	if (
		shape === null ||
		typeof shape !== 'object' ||
		!('columns' in shape) ||
		!Array.isArray(shape.columns)
	)
		return false;
	const position = shape.columns.findIndex(
		(entry) => entry?.name === column.name && entry.nullable === false,
	);
	if (position === -1) return false;
	const positions =
		'columnPositions' in observed ? observed.columnPositions : undefined;
	if (positions !== undefined && !Array.isArray(positions)) return false;
	const currentPosition = Array.isArray(positions)
		? positions.find((entry) => entry?.name === column.name)?.position
		: undefined;
	if (Array.isArray(positions) && !Number.isInteger(currentPosition))
		return false;
	// Older adoption records keep only the column set. A replacement cannot
	// occupy a slot within the original column count.
	const legacyAdoption = adopted && !Array.isArray(positions);
	const expectedPosition = currentPosition ?? position + 1;
	const live = await client.query(
		`SELECT 1
		 FROM pg_catalog.pg_namespace ns
		 JOIN pg_catalog.pg_class rel ON rel.relnamespace = ns.oid
		 JOIN pg_catalog.pg_attribute col ON col.attrelid = rel.oid
		 WHERE ns.nspname = $1 AND rel.relname = $2 AND col.attname = $3
		   AND (col.attnum = $4 OR ($5 AND col.attnum BETWEEN 1 AND $6))
		   AND NOT col.attisdropped`,
		[
			table.schema,
			table.name,
			column.name,
			expectedPosition,
			legacyAdoption,
			shape.columns.length,
		],
	);
	return live.rows.length === 1;
}

async function assertExistingDeclaredTablesManaged(
	client: PoolClient,
	database: string,
	schema: string,
	model: ModelIR,
	createdTables: ReadonlySet<string>,
	adoptedTables: ReadonlySet<string>,
	check: boolean,
): Promise<void> {
	// An absent table has a create_table change and is admitted as fresh work;
	// an adoption step separately owns the sole unmanaged-table exception.
	const addresses = [...model.tables.values()]
		.filter(({ name }) => !createdTables.has(name) && !adoptedTables.has(name))
		.map(
			({ name }): LedgerAddress => ({
				scope: 'schema',
				engine: 'postgresql',
				database,
				schema,
				kind: 'table',
				name,
			}),
		);
	const together = pgPhaseReads(client, check);
	await together?.askOwnership(addresses, addressHome);
	for (const address of addresses) {
		const managed = await isManagedCurrent(together ?? client, address);
		if (managed === 'absent')
			throw refusal(
				'concurrent-drift',
				[],
				`converge observed declared table ${address.name} absent after comparison`,
			);
		if (managed === 'unmanaged')
			throw refusal(
				'unmanaged-object',
				[],
				`converge refuses unmanaged live table ${address.name}`,
			);
	}
}

async function assertExistingDeclaredSequencesManaged(
	client: PoolClient,
	database: string,
	schema: string,
	sequences: ReadonlyMap<string, SequenceIR>,
	createdSequenceAddresses: ReadonlySet<string>,
	adoptedSequenceAddresses: ReadonlySet<string>,
	check: boolean,
): Promise<void> {
	const addresses = [...sequences.values()]
		.map((sequence) =>
			generatedAddress(
				{
					kind: 'create_sequence',
					table: '',
					destructive: false,
					details: `Create sequence ${sequence.name}`,
					meta: { sequence },
				},
				database,
				schema,
			),
		)
		.filter(
			(address) =>
				!createdSequenceAddresses.has(canonicalJsonDigest(address)) &&
				!adoptedSequenceAddresses.has(canonicalJsonDigest(address)),
		);
	const together = pgPhaseReads(client, check);
	await together?.askOwnership(addresses, addressHome);
	for (const address of addresses) {
		const managed = await isManagedCurrent(together ?? client, address);
		if (managed === 'absent')
			throw refusal(
				'concurrent-drift',
				[],
				`converge observed declared sequence ${address.name} absent after comparison`,
			);
		if (managed === 'unmanaged')
			throw refusal(
				'unmanaged-object',
				[],
				`converge refuses unmanaged live sequence ${address.name}`,
			);
	}
}

function assertDeclaredSequenceNamesPreserved(
	model: ModelIR,
): Map<string, SequenceIR> {
	return new Map(model.sequences);
}

function referencedUniqueKey(
	table: LedgerAddress,
	columns: readonly string[],
): string | undefined {
	const columnSet = canonicalColumnSet(columns);
	return columnSet === undefined
		? undefined
		: JSON.stringify([canonicalJsonDigest(table), columnSet]);
}

function foreignKeyForChange(change: SchemaChange): ForeignKeyIR | undefined {
	const foreignKey = change.meta?.fk;
	if (
		!foreignKey ||
		typeof foreignKey !== 'object' ||
		Array.isArray(foreignKey)
	)
		return undefined;
	return foreignKey as ForeignKeyIR;
}

function indexForChange(change: SchemaChange): IndexIR | undefined {
	const index = change.meta?.index;
	if (!index || typeof index !== 'object' || Array.isArray(index))
		return undefined;
	return index as IndexIR;
}

function tableForChange(change: SchemaChange): TableIR | undefined {
	const table = change.meta?.table;
	if (!table || typeof table !== 'object' || Array.isArray(table))
		return undefined;
	return table as TableIR;
}

function tableHasInlineUniqueKey(
	table: TableIR | undefined,
	columns: readonly string[],
): boolean {
	if (!table) return false;
	const primaryKey = table.primaryKey;
	if (
		primaryKey !== undefined &&
		sameColumnSet(
			typeof primaryKey === 'string' ? [primaryKey] : primaryKey,
			columns,
		)
	)
		return true;
	return (
		columns.length === 1 &&
		table.columns.some(
			(column) => column.name === columns[0] && column.unique === true,
		)
	);
}

function isUnnamedExpressionOnlyIndex(change: SchemaChange): boolean {
	if (change.kind !== 'create_index') return false;
	const index = indexForChange(change);
	return (
		index !== undefined &&
		(typeof index.name !== 'string' || index.name.length === 0) &&
		index.columns.length === 0
	);
}

/**
 * PostgreSQL only accepts a fresh FK to an inline PK, an inline single-column
 * UNIQUE, a declared non-deferrable UNIQUE constraint, or a declared
 * non-partial, column-only unique index. The result maps a foreign key to the
 * change that creates its key, when the call creates it apart from the table.
 */
function assertFreshForeignKeysReferenceUniqueKeys(
	changes: readonly SchemaChange[],
	database: string,
	schema: string,
	model: ModelIR,
): ReadonlyMap<SchemaChange, SchemaChange> {
	const createdTables = new Map<string, SchemaChange>();
	const keyChangesByReferencedKey = new Map<string, SchemaChange>();
	const addedConstraints = new Set<string>();
	for (const change of changes) {
		if (change.kind === 'create_table') {
			const address = generatedAddress(change, database, schema);
			createdTables.set(canonicalJsonDigest(address), change);
			continue;
		}
		let columns: readonly string[];
		if (change.kind === 'add_unique_constraint') {
			const constraint = uniqueConstraintForChange(change);
			if (!constraint) continue;
			addedConstraints.add(`${change.table}\u0000${constraint.name}`);
			if (constraint.deferrable) continue;
			columns = constraint.columns;
		} else {
			if (change.kind !== 'create_index') continue;
			const index = indexForChange(change);
			if (
				index?.unique !== true ||
				index.where !== undefined ||
				(index.expressions !== undefined && index.expressions.length > 0)
			)
				continue;
			columns = index.columns;
		}
		const parent = parentAddress(generatedAddress(change, database, schema));
		if (!parent) continue;
		const key = referencedUniqueKey(parent, columns);
		if (key !== undefined) keyChangesByReferencedKey.set(key, change);
	}
	const builtIndexes = new Set(
		changes.flatMap((change) =>
			change.kind === 'create_index'
				? [`${change.table}\u0000${indexForChange(change)?.name ?? ''}`]
				: [],
		),
	);
	const keyChanges = new Map<SchemaChange, SchemaChange>();
	for (const change of changes) {
		if (change.kind !== 'add_foreign_key') continue;
		const foreignKey = foreignKeyForChange(change);
		const referenced = referencedTableAddress(change, database, schema);
		if (!foreignKey || !referenced)
			throw new Error(
				'converge admitted add_foreign_key without a typed referenced table',
			);
		const referencedTable = createdTables.get(canonicalJsonDigest(referenced));
		const referencedShape = referencedTable
			? tableForChange(referencedTable)
			: [...model.tables.values()].find(
					(table) => table.name === referenced.name,
				);
		if (!referencedShape)
			throw new Error(
				'converge admitted add_foreign_key without a declared referenced table',
			);
		if (tableHasInlineUniqueKey(referencedShape, foreignKey.references.columns))
			continue;
		// An existing declared qualifying key needs no index step (K3).
		if (
			!referencedTable &&
			referencedShape.indexes.some(
				(index) =>
					!builtIndexes.has(`${referenced.name}\u0000${index.name ?? ''}`) &&
					isQualifyingUniqueIndex(index, foreignKey.references.columns),
			)
		)
			continue;
		if (
			!referencedTable &&
			declaredPgUniqueConstraints(referencedShape).some(
				(constraint) =>
					!constraint.deferrable &&
					!addedConstraints.has(`${referenced.name}\u0000${constraint.name}`) &&
					sameColumnSet(constraint.columns, foreignKey.references.columns),
			)
		)
			continue;
		const referencedKey = referencedUniqueKey(
			referenced,
			foreignKey.references.columns,
		);
		const keyChange =
			referencedKey === undefined
				? undefined
				: keyChangesByReferencedKey.get(referencedKey);
		if (keyChange) {
			keyChanges.set(change, keyChange);
			continue;
		}
		const fkName =
			foreignKey.name ?? generatedAddress(change, database, schema).name;
		throw refusal(
			'unsupported-change',
			[change],
			`converge refuses fresh foreign key ${fkName}: referenced columns ${referenced.name}(${foreignKey.references.columns.join(', ')}) have no declared qualifying unique key`,
		);
	}
	return keyChanges;
}

type RelationFacts = Readonly<{ relkind: string; relispartition: boolean }>;

function relationKey(schema: string, name: string): string {
	return `${schema}\u0000${name}`;
}

/** The kind and partition state of each named relation, keyed by relationKey. */
async function readRelationFacts(
	client: Queryable,
	relations: readonly { readonly schema: string; readonly name: string }[],
): Promise<ReadonlyMap<string, RelationFacts>> {
	if (relations.length === 0) return new Map();
	const rows = (
		await client.query<{
			nspname: string;
			relname: string;
			relkind: string;
			relispartition: boolean;
		}>(
			`SELECT n.nspname, c.relname, c.relkind::text AS relkind, c.relispartition
			   FROM pg_catalog.pg_class c
			   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
			   JOIN unnest($1::text[], $2::text[]) AS wanted(schema_name, relation_name)
			     ON wanted.schema_name = n.nspname AND wanted.relation_name = c.relname
			  WHERE c.relkind IN ('r', 'p')`,
			[
				relations.map((relation) => relation.schema),
				relations.map((relation) => relation.name),
			],
		)
	).rows;
	return new Map(
		rows.map((row) => [
			relationKey(row.nspname, row.relname),
			{ relkind: row.relkind, relispartition: row.relispartition },
		]),
	);
}

/** Whether a relation of this name exists in the schema (relation names are unique per schema). */
async function relationNameHeld(
	client: Queryable,
	schema: string,
	name: string,
): Promise<boolean> {
	return (
		(
			await client.query(
				`SELECT 1 FROM pg_catalog.pg_class c
				   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
				  WHERE n.nspname = $1 AND c.relname = $2`,
				[schema, name],
			)
		).rows.length > 0
	);
}

/** Whether the table already has a constraint of this name. */
async function constraintNameHeld(
	client: Queryable,
	schema: string,
	table: string,
	name: string,
): Promise<boolean> {
	return (
		(
			await client.query(
				`SELECT 1 FROM pg_catalog.pg_constraint con
				   JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
				   JOIN pg_catalog.pg_namespace n ON n.oid = rel.relnamespace
				  WHERE n.nspname = $1 AND rel.relname = $2 AND con.conname = $3`,
				[schema, table, name],
			)
		).rows.length > 0
	);
}

function quoted(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/** K5: refuse a declared index the comparison paired with a live index that is not valid or not ready. */
async function assertPairedIndexesValid(input: {
	readonly client: PoolClient;
	readonly diff: { readonly matches?: SchemaDiffMatches };
	readonly database: string;
	readonly schema: string;
	readonly adoptedTables: ReadonlySet<string>;
}): Promise<void> {
	const { client, diff, database, schema, adoptedTables } = input;
	const candidates = (diff.matches?.indexes ?? []).filter(
		(match) =>
			(match.live.valid === false || match.live.ready === false) &&
			!adoptedTables.has(match.table),
	);
	const refused: { table: string; index: string; expression: boolean }[] = [];
	const managedTables = new Map<string, boolean>();
	for (const match of candidates) {
		const name = match.live.name;
		if (name === undefined) continue;
		const tableAddress: LedgerAddress = {
			scope: 'schema',
			engine: 'postgresql',
			database,
			schema,
			kind: 'table',
			name: match.table,
		};
		let tableManaged = managedTables.get(match.table);
		if (tableManaged === undefined) {
			tableManaged =
				(await isManagedCurrent(client, tableAddress)) === 'managed';
			managedTables.set(match.table, tableManaged);
		}
		if (!tableManaged) continue;
		refused.push({
			table: match.table,
			index: name,
			expression: (match.declared.expressions?.length ?? 0) > 0,
		});
	}
	if (refused.length === 0) return;
	refused.sort((left, right) =>
		left.table !== right.table
			? compareCodeUnits(left.table, right.table)
			: compareCodeUnits(left.index, right.index),
	);
	const facts = new Map(
		(
			await client.query<{
				relname: string;
				relkind: string;
				schema: string;
				table_name: string;
				valid: boolean;
				ready: boolean;
				parent: string | null;
				parent_schema: string | null;
			}>(
				`SELECT c.relname, c.relkind::text AS relkind, n.nspname AS schema,
				        t.relname AS table_name,
				        x.indisvalid AS valid, x.indisready AS ready,
				        pc.relname AS parent, pn.nspname AS parent_schema
				   FROM pg_catalog.pg_class c
				   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
				   JOIN pg_catalog.pg_index x ON x.indexrelid = c.oid
				   JOIN pg_catalog.pg_class t ON t.oid = x.indrelid
				   LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid
				   LEFT JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent
				   LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
				  WHERE n.nspname = $1 AND c.relname = ANY($2::text[])`,
				[schema, refused.map((entry) => entry.index)],
			)
		).rows.map((row) => [row.relname, row]),
	);
	const entries = refused.map(({ table, index, expression }) => {
		const head = `converge refuses invalid index ${quoted(index)} on ${quoted(table)}: `;
		const fact = facts.get(index);
		if (!fact || fact.table_name !== table || (fact.valid && fact.ready))
			return `${head}it was not valid when compared and is gone or replaced now; call migratePg again before any repair`;
		const self = `${quoted(fact.schema)}.${quoted(index)}`;
		if (fact.relkind === 'I')
			return `${head}it is not valid; every partition, at every level, needs a valid attached index: attach one with ALTER INDEX ${self} ATTACH PARTITION "<partition schema>"."<partition index>", rebuild an attached one that is not valid with REINDEX INDEX, and repair a partitioned one below the same way first; converge does not build an index on an existing partitioned table`;
		if (fact.parent !== null && fact.parent_schema !== null)
			return `${head}it is not valid and is attached to partitioned index ${quoted(fact.parent)}; fix what made its build fail, run REINDEX INDEX ${self}, then ALTER INDEX ${quoted(fact.parent_schema)}.${quoted(fact.parent)} ATTACH PARTITION ${self}`;
		const situation = `${head}it is not valid (indisvalid, indisready or indislive is false); when no CREATE INDEX, REINDEX or DROP INDEX CONCURRENTLY of it is in progress (pg_stat_progress_create_index shows builds and reindexes; a concurrent drop shows as a session waiting in pg_stat_activity, visible in full only to a role allowed to see other sessions, otherwise ask the operator who runs maintenance), fix what made its build fail (duplicate keys for a unique index), `;
		// Converge cannot rebuild an index on an expression on an existing table (K1).
		return expression
			? `${situation}run REINDEX INDEX ${self} (it blocks writes to the table, and new queries can wait for it, while it runs), then call migratePg again; converge does not rebuild an index on an expression on an existing table`
			: `${situation}run DROP INDEX ${self} (it takes ACCESS EXCLUSIVE on the table), then run migratePg with mode: 'apply' and program.existingTableIndexes set to 'build-in-transaction' when the declared index must be rebuilt`;
	});
	throw refusal('unsupported-change', [], entries.join('; '));
}

/** K1, K3, K4 admissions on existing tables, checked at planning before any step. */
async function assertExistingTableAdmissions(input: {
	readonly client: PoolClient;
	readonly changes: readonly SchemaChange[];
	readonly model: ModelIR;
	readonly database: string;
	readonly schema: string;
	readonly createdTableAddresses: ReadonlySet<string>;
}): Promise<void> {
	const { client, changes, model, database, schema, createdTableAddresses } =
		input;
	const isCreated = (name: string) =>
		createdTableAddresses.has(
			canonicalJsonDigest({
				scope: 'schema',
				engine: 'postgresql',
				database,
				schema,
				kind: 'table',
				name,
			}),
		);
	const createdShapes = new Map(
		changes.flatMap((change) =>
			change.kind === 'create_table'
				? [[change.table, tableForChange(change)] as const]
				: [],
		),
	);
	const facts = await readRelationFacts(
		client,
		changes.flatMap((change) => {
			if (
				change.kind !== 'create_index' &&
				change.kind !== 'add_foreign_key' &&
				change.kind !== 'validate_constraint'
			)
				return [];
			const referenced = referencedTableAddress(change, database, schema);
			return [
				{ schema, name: change.table },
				...(referenced
					? [{ schema: referenced.schema ?? schema, name: referenced.name }]
					: []),
			];
		}),
	);
	const declaredTables = new Set(
		[...model.tables.values()].map((table) => table.name),
	);
	const droppedIndexes = new Map(
		changes.flatMap((change) =>
			change.kind === 'drop_index' ? [[change.table, change] as const] : [],
		),
	);
	// A partitioned table, read from the model when the call creates it.
	const partitioned = (name: string, relationSchema = schema) =>
		relationSchema === schema && isCreated(name)
			? createdShapes.get(name)?.partition !== undefined
			: facts.get(relationKey(relationSchema, name))?.relkind === 'p';
	// A partition of a partitioned table; only a source may not be one.
	const partition = (name: string) =>
		!isCreated(name) &&
		facts.get(relationKey(schema, name))?.relispartition === true;
	for (const change of changes) {
		if (change.kind === 'create_index') {
			const index = indexForChange(change);
			const name = index?.name ?? '';
			const existingTable = !isCreated(change.table);
			if (
				existingTable &&
				facts.get(relationKey(schema, change.table))?.relkind === 'p'
			)
				throw refusal(
					'unsupported-change',
					[change],
					`converge refuses create_index ${name} on partitioned table ${change.table}`,
				);
			if (existingTable && (index?.expressions?.length ?? 0) > 0)
				throw refusal(
					'unsupported-change',
					[change],
					`converge refuses create_index ${name} on ${change.table}: an index on an expression cannot be added to an existing table`,
				);
			// Vacancy: the executor treats a managed object at a creation's address as
			// applied and skips its DDL, and relation names are unique per schema.
			if (
				(existingTable || index?.where !== undefined) &&
				(await relationNameHeld(client, schema, name))
			)
				throw refusal(
					'unsupported-change',
					[change],
					index?.where === undefined
						? `converge refuses create_index ${name} on ${change.table}: a relation of that name already exists; drop it or rename the declaration first`
						: `converge refuses create_index ${name} on ${change.table}: a relation of that name already exists; give the new partial index a distinct name`,
				);
			const dropped = existingTable
				? droppedIndexes.get(change.table)
				: undefined;
			if (dropped)
				throw refusal(
					'unsupported-change',
					[change, dropped],
					`converge refuses create_index ${name} on ${change.table}: the same call drops index ${indexForChange(dropped)?.name ?? ''}; declare the new index under its own name while keeping the old one, and remove the old one in a later call once the new one is built`,
				);
		}
		if (change.kind === 'add_foreign_key') {
			const fk = foreignKeyForChange(change);
			const referenced = referencedTableAddress(change, database, schema);
			if (!fk || !referenced) continue;
			if (
				isCreated(change.table) &&
				createdTableAddresses.has(canonicalJsonDigest(referenced))
			)
				continue;
			const name = fk.name ?? generatedAddress(change, database, schema).name;
			const head = `converge refuses add_foreign_key ${name} on ${change.table}`;
			if (referenced.schema !== schema)
				throw refusal(
					'unsupported-change',
					[change],
					`${head}: it references a table in another schema`,
				);
			if (!declaredTables.has(referenced.name))
				throw refusal(
					'unsupported-change',
					[change],
					'converge refuses change add_foreign_key',
				);
			if (
				partitioned(change.table) ||
				partition(change.table) ||
				partitioned(referenced.name)
			)
				throw refusal(
					'unsupported-change',
					[change],
					`${head}: a partitioned table or a partition is involved`,
				);
			if (
				!isCreated(change.table) &&
				(await constraintNameHeld(client, schema, change.table, name))
			)
				throw refusal(
					'unsupported-change',
					[change],
					`${head}: a constraint of that name already exists; drop it or rename the declaration first`,
				);
		}
		if (change.kind === 'validate_constraint') {
			const fk = foreignKeyForChange(change);
			if (!fk) continue;
			const referenced = referencedTableAddress(change, database, schema);
			const { name } = generatedAddress(change, database, schema);
			if (
				partitioned(change.table) ||
				partition(change.table) ||
				(referenced !== undefined &&
					partitioned(referenced.name, referenced.schema ?? schema))
			)
				throw refusal(
					'unsupported-change',
					[change],
					`converge refuses validate_constraint ${name} on ${change.table}: a partitioned table or a partition is involved`,
				);
			if (
				(await isManagedCurrent(
					client,
					generatedAddress(change, database, schema),
				)) !== 'managed'
			)
				throw refusal(
					'unmanaged-object',
					[change],
					`converge refuses validate_constraint ${name} on ${change.table}: dbsp does not manage a constraint of that name`,
				);
		}
	}
}

function uncoveredExistingFkColumns(
	changes: readonly SchemaChange[],
	model: ModelIR,
	isCreated: (table: string) => boolean,
): readonly {
	readonly change: SchemaChange;
	readonly table: string;
	readonly column: string;
}[] {
	const tables = new Map(
		[...model.tables.values()].map((table) => [table.name, table]),
	);
	return changes.flatMap((change) => {
		if (change.kind !== 'add_foreign_key' || isCreated(change.table)) return [];
		const table = tables.get(change.table);
		const fk = foreignKeyForChange(change);
		const column = fk?.columns[0];
		return table !== undefined &&
			fk !== undefined &&
			fk.columns.length === 1 &&
			column !== undefined &&
			!hasDeclaredFkIndexAdmission(table, column)
			? [{ change, table: change.table, column }]
			: [];
	});
}

function uncoveredFreshFkColumns(
	changes: readonly SchemaChange[],
	model: ModelIR,
): readonly { readonly table: string; readonly column: string }[] {
	const automatic = new Set(
		changes.flatMap((change) => {
			if (
				change.kind !== 'create_index' ||
				change.meta?.automaticForeignKeyIndex !== true
			)
				return [];
			const index = change.meta.index as IndexIR;
			return [pgsqlSurfaceKey(change.table, index.columns[0]!)];
		}),
	);
	return changes.flatMap((change) => {
		if (change.kind !== 'create_table') return [];
		const table = [...model.tables.values()].find(
			(candidate) => candidate.name === change.table,
		);
		if (table === undefined)
			throw new Error(
				`converge create_table ${change.table} has no declared physical table`,
			);
		return table.foreignKeys.flatMap((foreignKey) => {
			const column = foreignKey.columns[0];
			return foreignKey.columns.length === 1 &&
				column !== undefined &&
				!automatic.has(pgsqlSurfaceKey(table.name, column)) &&
				!hasDeclaredFkIndexAdmission(table, column)
				? [{ table: change.table, column }]
				: [];
		});
	});
}

function projectCheckedPlan(
	steps: readonly NormalizedManagedStep[],
	changesByStepKey: ReadonlyMap<string, SchemaChange>,
): readonly PgMigratePlannedStep[] {
	return steps.map((step) => {
		if (step.address === undefined)
			throw new Error(
				`converge checked manifest step ${step.stepKey} has no root address`,
			);
		const common = {
			stepKey: step.stepKey,
			order: step.order,
			dependencyOrder: step.dependencyOrder,
			address: step.address,
		};
		const change = changesByStepKey.get(step.stepKey);
		if (change)
			return {
				...common,
				kind: change.kind,
				table: change.table,
				...(change.column === undefined ? {} : { column: change.column }),
				details: change.details,
			};
		if (step.lifecycle?.kind === 'adoption')
			return { ...common, kind: 'adopt_table' };
		if (step.lifecycle?.kind === 'sequence-adoption')
			return { ...common, kind: 'adopt_sequence' };
		if (
			step.lifecycle?.kind === 'index-adoption' &&
			step.address.parent?.kind === 'table'
		)
			return {
				...common,
				kind: 'adopt_index',
				table: step.address.parent.name,
				details: `Adopt index ${escapeDiagnosticText(step.address.name)}`,
			};
		throw new Error(
			`converge checked manifest step ${step.stepKey} has no paired change or adoption lifecycle`,
		);
	});
}

type ValidatedConvergeOptions = Readonly<{
	check: boolean;
	initialization: 'never' | 'pristine' | 'adopt-existing';
	applicationSteps: readonly PgMigrateApplicationStep[];
	existingTableIndexes: boolean;
}>;

function validateConvergeOptions(
	options: MigratePgInternalOptions | MigratePgInternalCheckOptions,
): ValidatedConvergeOptions {
	const mode: unknown = options.mode;
	if (mode !== undefined && mode !== 'apply' && mode !== 'check')
		throw invalidOptions('converge mode must be apply or check');
	const initialize: unknown = options.initialize;
	if (
		initialize !== undefined &&
		initialize !== 'never' &&
		initialize !== 'pristine' &&
		initialize !== 'adopt-existing'
	)
		throw invalidOptions(
			'converge initialize must be never, pristine, or adopt-existing',
		);
	const existingTableIndexes: unknown = options.existingTableIndexes;
	if (
		existingTableIndexes !== undefined &&
		existingTableIndexes !== 'refuse' &&
		existingTableIndexes !== 'build-in-transaction'
	)
		throw invalidOptions(
			'converge existingTableIndexes must be refuse or build-in-transaction',
		);
	let applicationSteps: readonly PgMigrateApplicationStep[];
	try {
		applicationSteps = validatePgMigrateApplicationSteps(options.steps);
	} catch (error) {
		throw invalidOptions(
			error instanceof PgApplicationStepError
				? error.message
				: 'converge steps are invalid',
		);
	}
	if (applicationSteps.length > 0 && options.schema === '$user')
		throw invalidOptions(APPLICATION_STEP_DOLLAR_USER_SCHEMA_MESSAGE);
	return {
		check: mode === 'check',
		initialization:
			initialize === 'pristine'
				? 'pristine'
				: initialize === 'adopt-existing'
					? 'adopt-existing'
					: 'never',
		applicationSteps,
		existingTableIndexes: existingTableIndexes === 'build-in-transaction',
	};
}

function rejectApplicationStepsOnDollarUserSchema(
	options: (MigratePgInternalOptions | MigratePgInternalCheckOptions) &
		MigratePgInternalTarget,
): void {
	if (options.schema !== '$user') return;
	let applicationSteps: readonly PgMigrateApplicationStep[];
	try {
		applicationSteps = validatePgMigrateApplicationSteps(options.steps);
	} catch (error) {
		throw invalidOptions(
			error instanceof PgApplicationStepError
				? error.message
				: 'converge steps are invalid',
		);
	}
	if (applicationSteps.length > 0)
		throw invalidOptions(APPLICATION_STEP_DOLLAR_USER_SCHEMA_MESSAGE);
}

function physicalTable(physical: PgPhysicalModel, table: string): string {
	return physical.inventory.get({
		kind: 'table',
		schema: physical.schema,
		name: table,
	});
}

function validateLogicalOwnership(
	physical: PgPhysicalModel,
	steps: readonly PgMigrateApplicationStep[],
): void {
	const tables = new Set(
		physical.inventory.entries.flatMap((entry) =>
			entry.logical.kind === 'table' && entry.logical.schema === physical.schema
				? [entry.logical.name]
				: [],
		),
	);
	for (const step of steps) {
		if (step.kind !== 'assert' || step.owns === undefined) continue;
		for (const entry of step.owns.columnTypes ?? []) {
			if (!tables.has(entry.table))
				throw invalidOptions(
					`converge application step ${step.id} owns columnTypes on undeclared table ${entry.table}`,
				);
			if (
				!physical.inventory.has({
					kind: 'column',
					schema: physical.schema,
					table: entry.table,
					name: entry.column,
				})
			)
				throw invalidOptions(
					`converge application step ${step.id} owns undeclared column ${entry.table}.${entry.column}`,
				);
		}
		for (const entry of step.owns.checks ?? []) {
			if (!tables.has(entry.table))
				throw invalidOptions(
					`converge application step ${step.id} owns checks on undeclared table ${entry.table}`,
				);
			if (
				!physical.inventory.has({
					kind: 'constraint',
					schema: physical.schema,
					table: entry.table,
					name: entry.name,
				})
			)
				throw invalidOptions(
					`converge application step ${step.id} owns undeclared CHECK ${entry.table}.${entry.name}`,
				);
		}
		for (const entry of step.owns.indexes ?? []) {
			if (!tables.has(entry.table))
				throw invalidOptions(
					`converge owns names undeclared table ${entry.table}`,
				);
		}
	}
}

function resolveLogicalExternalIndexes(
	physical: PgPhysicalModel,
	externalIndexes: MigratePgInternalBaseOptions['externalIndexes'],
): MigratePgInternalBaseOptions['externalIndexes'] {
	if (externalIndexes === undefined) return;
	if (!Array.isArray(externalIndexes))
		throw invalidOptions('converge externalIndexes must be an array');
	const declaredTables = new Set(
		physical.inventory.entries.flatMap((entry) =>
			entry.logical.kind === 'table' && entry.logical.schema === physical.schema
				? [entry.logical.name]
				: [],
		),
	);
	const resolved: { table: string; name: string }[] = [];
	for (const [position, entry] of externalIndexes.entries()) {
		const label = `externalIndexes[${position}]`;
		if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
			throw invalidOptions(
				`converge ${label} must be an object with non-empty string table and name fields`,
			);
		const { table, name } = entry;
		if (
			typeof table !== 'string' ||
			table.length === 0 ||
			typeof name !== 'string' ||
			name.length === 0
		)
			throw invalidOptions(
				`converge ${label} must be an object with non-empty string table and name fields`,
			);
		if (!declaredTables.has(table))
			throw invalidOptions(`converge ${label} names undeclared table ${table}`);
		resolved.push({ table: physicalTable(physical, table), name });
	}
	return resolved;
}

/**
 * Validates options in the caller's logical vocabulary, then resolves their
 * table, column, and CHECK references exactly once through the snapshot.
 */
export function physicalConvergeOptions(
	physical: PgPhysicalModel,
	options: MigratePgInternalOptions | MigratePgInternalCheckOptions,
): MigratePgInternalOptions | MigratePgInternalCheckOptions {
	const {
		mode,
		initialize,
		existingTableIndexes,
		allowDropColumns,
		allowEventTriggers,
		requireAdoptionController,
		externalIndexes: declaredExternalIndexes,
		steps: declaredSteps,
		...optionValues
	} = options;
	const externalIndexes = resolveLogicalExternalIndexes(
		physical,
		declaredExternalIndexes,
	);
	let validatedSteps: readonly PgMigrateApplicationStep[];
	try {
		validatedSteps = validatePgMigrateApplicationSteps(declaredSteps);
	} catch (error) {
		throw invalidOptions(
			error instanceof PgApplicationStepError
				? error.message
				: 'converge steps are invalid',
		);
	}
	if (validatedSteps.length > 0 && physical.schema === '$user')
		throw invalidOptions(APPLICATION_STEP_DOLLAR_USER_SCHEMA_MESSAGE);
	validateLogicalOwnership(physical, validatedSteps);
	const steps = validatedSteps.map((step) => {
		if (step.kind !== 'assert' || step.owns === undefined) return step;
		const owns = step.owns;
		return {
			...step,
			owns: {
				...owns,
				...(owns.columnTypes === undefined
					? {}
					: {
							columnTypes: owns.columnTypes.map((entry) => ({
								table: physicalTable(physical, entry.table),
								column: physical.inventory.get({
									kind: 'column',
									schema: physical.schema,
									table: entry.table,
									name: entry.column,
								}),
							})),
						}),
				...(owns.checks === undefined
					? {}
					: {
							checks: owns.checks.map((entry) => ({
								table: physicalTable(physical, entry.table),
								name: physical.inventory.get({
									kind: 'constraint',
									schema: physical.schema,
									table: entry.table,
									name: entry.name,
								}),
							})),
						}),
				...(owns.indexes === undefined
					? {}
					: {
							indexes: owns.indexes.map((entry) => ({
								...entry,
								table: physicalTable(physical, entry.table),
							})),
						}),
			},
		};
	});
	const converted = {
		...optionValues,
		...(initialize === undefined ? {} : { initialize }),
		...(existingTableIndexes === undefined ? {} : { existingTableIndexes }),
		...(allowDropColumns === undefined ? {} : { allowDropColumns }),
		...(allowEventTriggers === undefined ? {} : { allowEventTriggers }),
		...(requireAdoptionController === undefined
			? {}
			: { requireAdoptionController }),
		...(externalIndexes === undefined ? {} : { externalIndexes }),
		...(steps === undefined ? {} : { steps }),
		schema: physical.schema,
		dbCasing: 'preserve' as const,
		fkAutoIndex: physical.fkAutoIndex,
		declaredSequenceNames: declaredSequenceNamesFromInventory(
			physical.inventory,
		),
	};
	return mode === 'check'
		? { ...converted, mode }
		: {
				...converted,
				...(mode === undefined ? {} : { mode }),
			};
}

/**
 * Converges startup-safe PostgreSQL changes. It creates tables and
 * sequences, adds nullable columns without defaults and NOT NULL columns with
 * boolean, finite-number, or non-function-like string literal defaults of a
 * PostgreSQL built-in base type or an enum to managed tables, and creates
 * CHECK constraints when their table is created by this same run. It creates
 * an index on a created table, and on an existing managed table only under
 * `existingTableIndexes: 'build-in-transaction'`. It adds a foreign key on a
 * created table, and on an existing managed table as a `NOT VALID` addition
 * followed by its validation (the addition alone for a foreign key declared
 * `notValid: true` or `notEnforced: true`), when the referenced table is declared, in the
 * target schema, created or managed, and not adopted by the call, its table
 * is neither partitioned nor a partition, and the referenced table is not
 * partitioned (a foreign key between two tables the call creates keeps its
 * rule, partitioned or not); it validates a `NOT VALID`
 * foreign key it manages once the model declares it valid. A declared index whose live index is not valid, on
 * a managed table, refuses the call with its repair. See the converge guide.
 * Other defaulted original database types are refused.
 *
 * Converge records each declared index of a table it manages at the index's
 * own ledger address (`adopt_index`): when it adopts the table, and once as a
 * backfill for an index with no ledger event of its own (a table adopted
 * before index records existed, for example). It records an
 * index only when the live index matches its declaration (method, keys,
 * collations, operator classes and their parameters, predicate, validity);
 * the recorded identity is the index OID at that moment, so an index dropped
 * and recreated identically before its backfill is recorded under its new OID.
 * A concurrent rename is not prevented: during the record's transaction it
 * makes the record refuse and roll back; after it, the record keeps the old
 * name, and a later removal at the new name refuses.
 * It drops an index it manages once the model stops declaring it
 * (`drop_index`), in one transaction holding the ledger locks and ACCESS
 * EXCLUSIVE on the table, under the same lock_timeout. An index named in its
 * table's recorded adoption declaration and still matching it is recorded,
 * then dropped, in the same call. A removal of an index converge cannot prove
 * it manages refuses `unmanaged-object`; a removal blocked by a constraint
 * dependent, the replica identity, a partitioned or attached index, or a
 * declared structural twin without a matching index of its own refuses
 * `unsupported-change`. Run converge once after
 * upgrading so tables adopted earlier get their index records.
 *
 * Adding a column still takes an ACCESS EXCLUSIVE lock on its table, bounded by
 * the executor's five-second lock_timeout and held through read-back and the
 * ledger terminal. A no-rewrite default is therefore not non-blocking.
 *
 * Converge admits declared additions and supported relaxations of NOT NULL
 * whose target and existing parent pass managed admission. It compares the declared tables, sequences, and enums'
 * structural shape; it does not audit the provenance of an exact-matching child
 * already present on a managed table.
 * An assert may own declared CHECKs, column types, and named indexes; those
 * surfaces are excluded from comparison and generated DDL. Its read-only
 * `inspect` receives canonical owned-CHECK state, while its callback is
 * responsible for maintaining them. `externalIndexes` accepts exact physical
 * index names on logical model tables;
 * entries are validated before the ledger lock or any query, and converge
 * never drops a matching live index. A name that collides with another
 * relation the model creates fails when that step runs.
 * Before comparison, converge refuses while its target ledger home has a live
 * reservation: wait for a run that is still executing, reconcile a run whose
 * lock is free with reconcilePgTransitionRun or `dbsp reconcile --db
 * <database> <run-id>`, have the ledger owner resolve an unmapped reservation
 * and the journal owner one whose journal attribution cannot be read, then call
 * converge again.
 * Application steps run on the converge session: session-level effects such as
 * `SET` without `LOCAL`, `SET ROLE`, `LISTEN`, `PREPARE`, temporary tables and
 * session advisory locks are not part of a step and can affect the rest of the
 * call. Steps should use `SET LOCAL`.
 * A declared table with `adopt: true` is taken into management when it exists,
 * the ledger projects its address as unknown (the only state a table adoption
 * claim opens from), and it matches the declaration exactly after `externalIndexes`
 * and application ownership masking. A mismatch found while planning refuses
 * `adoption-refused` before any adoption is written; a ledger that the call
 * initialized stays. A table that changes while
 * its adoption runs is refused under its claim and the ledger records that
 * refused adoption; tables adopted earlier in the same call stay adopted.
 * Tables a run creates and every change on those tables commit together or not
 * at all. A sequence created by the same run commits on its own and can remain
 * after a failure. After a transport-ambiguous outcome, the next call observes
 * whichever state PostgreSQL holds. Converge runs are not journaled. Check mode
 * returns a point-in-time plan without executing it; it is not a guarantee that
 * a later apply will succeed, because other sessions can change the database
 * and execution-time ledger physical-shape integrity, claim-time adoption
 * re-verification, vacancy, and lock-timeout checks are not reproduced.
 * `initialize` defaults to `never`. `pristine` creates an absent ledger only
 * when declared tables and standalone sequences are absent, while
 * `adopt-existing` creates an absent ledger and adopts matching declared
 * relations on every call. The target schema must already exist. Application
 * steps run with `search_path` set to the target schema, `pg_temp`, then the
 * connection's entries, so `current_schema()` is the target. Lookup goes through
 * `pg_catalog` first unless those entries name it explicitly, then the target,
 * `pg_temp` and those entries.
 * Index records that went stale after `REINDEX … CONCURRENTLY` are reported in
 * `ledgerMaintenance`; the rule is in the converge guide, "Concurrent reindex".
 */
export function migratePgInternal(
	pool: Pool,
	model: ModelIR,
	options: MigratePgInternalOptions & MigratePgInternalTarget,
): Promise<PgMigrateResult>;
export function migratePgInternal(
	pool: Pool,
	model: ModelIR,
	options: MigratePgInternalCheckOptions & MigratePgInternalTarget,
): Promise<PgMigrateCheckResult>;
export async function migratePgInternal(
	pool: Pool,
	model: ModelIR,
	options: (MigratePgInternalOptions | MigratePgInternalCheckOptions) &
		MigratePgInternalTarget,
): Promise<PgMigrateResult | PgMigrateCheckResult> {
	if (typeof options?.schema !== 'string' || options.schema.length === 0)
		throw new PgPhysicalModelInputError('schema');
	rejectApplicationStepsOnDollarUserSchema(options);
	const physical = createPgPhysicalModel({
		mode: 'logical',
		model,
		schema: options.schema,
		dbCasing: options.dbCasing ?? 'preserve',
		fkAutoIndex: options.fkAutoIndex ?? true,
	});
	return convergePgPhysical(
		pool,
		physical,
		physicalConvergeOptions(physical, options),
	);
}

/**
 * Executes converge from an already-created physical-name snapshot, with the
 * contract of {@link migratePgInternal}, including its index records and removals.
 * A declared index's physical name is its `name` in the snapshot.
 */
export function convergePgPhysical(
	pool: Pool,
	physical: PgPhysicalModel,
	options?: MigratePgInternalOptions,
): Promise<PgMigrateResult>;
export function convergePgPhysical(
	pool: Pool,
	physical: PgPhysicalModel,
	options: MigratePgInternalCheckOptions,
): Promise<PgMigrateCheckResult>;
export function convergePgPhysical(
	pool: Pool,
	physical: PgPhysicalModel,
	options: MigratePgInternalOptions | MigratePgInternalCheckOptions,
): Promise<PgMigrateResult | PgMigrateCheckResult>;
export async function convergePgPhysical(
	pool: Pool,
	physical: PgPhysicalModel,
	options: MigratePgInternalOptions | MigratePgInternalCheckOptions = {},
): Promise<PgMigrateResult | PgMigrateCheckResult> {
	const resolved = validateConvergeOptions(options);
	const { check, initialization, applicationSteps, existingTableIndexes } =
		resolved;
	const schema = physical.schema;
	const model = physical.model;
	validateDeclarationModel(physical.model);
	const requireAdoptionController = options.requireAdoptionController;
	if (
		requireAdoptionController !== undefined &&
		(requireAdoptionController !== true || initialization !== 'never')
	)
		throw invalidOptions(
			"converge requireAdoptionController must be true and requires initialize: 'never'",
		);
	let dropPermissions: ReturnType<typeof resolveColumnDropPermissions>;
	let allowedEventTriggers: ReturnType<typeof resolveAllowedEventTriggers>;
	try {
		dropPermissions = resolveColumnDropPermissions(
			options.allowDropColumns,
			model,
		);
		allowedEventTriggers = resolveAllowedEventTriggers(
			options.allowEventTriggers,
		);
	} catch (error) {
		if (error instanceof PgColumnDropRefusal)
			throw refusal(error.code, [], error.message);
		throw error;
	}
	const externalIndexes = validateExternalIndexes(model, options);
	const applicationOwnership = validateApplicationOwnership(
		model,
		applicationSteps,
		schema,
	);
	const applicationOwnedChecks = new Map(
		[...applicationOwnership].map(([id, ownership]) => [id, ownership.checks]),
	);
	const ownershipMask: ResolvedOwnershipMask | undefined =
		applicationOwnership.size === 0
			? undefined
			: {
					checks: new Set(
						[...applicationOwnership.values()].flatMap((ownership) => [
							...ownership.mask.checks,
						]),
					),
					columnTypes: new Set(
						[...applicationOwnership.values()].flatMap((ownership) => [
							...ownership.mask.columnTypes,
						]),
					),
					indexes: new Set(
						[...applicationOwnership.values()].flatMap((ownership) => [
							...ownership.mask.indexes,
						]),
					),
				};
	const casing: DbCasing = 'preserve';
	const declaredSequenceNames =
		options.declaredSequenceNames ??
		declaredSequenceNamesFromInventory(physical.inventory);
	const declaredSequences = assertDeclaredSequenceNamesPreserved(model);
	if (!check && initialization !== 'never') {
		const initializationClient = await connectPgCheckout(pool);
		let initializationCurrency: PgLedgerScopeCurrency | undefined;
		let initializationError: unknown;
		try {
			initializationCurrency = await readPgLedgerScopeCurrency(
				initializationClient,
				schemaHome(schema),
			);
		} catch (error) {
			initializationError = error;
			throw error;
		} finally {
			releasePgCheckout(
				initializationClient,
				initializationError instanceof Error
					? initializationError
					: new Error('converge discarded its initialization client'),
			);
		}
		if (initializationCurrency?.kind === 'absent') {
			const report = await runPgMigrateInitializationPreflight({
				pool,
				schema,
				...(initialization === 'pristine'
					? {
							pristineRelationNames: [
								...model.tables.values(),
								...declaredSequences.keys(),
							].map((value) =>
								typeof value === 'string' ? value : value.name,
							),
						}
					: {}),
			});
			const preflightFailure = reportInitializationFailure(report);
			if (preflightFailure) throw preflightFailure;
		}
	}
	const client = await connectPgCheckout(pool);
	keepPgCheckoutExclusive(client);
	let destroyReason:
		| 'converge could not determine ledger lock acquisition'
		| 'converge could not confirm ledger lock release'
		| 'converge could not confirm predecessor run lock release'
		| 'converge received a transport-ambiguous outcome'
		| 'converge application step callback may have changed session state'
		| undefined;
	let applicationStepCallbackRan = false;
	let locked = false;
	try {
		destroyReason = 'converge could not determine ledger lock acquisition';
		const lock = await acquirePgLedgerSessionLock(client, schemaHome(schema));
		destroyReason = undefined;
		if (lock.kind === 'busy')
			throw new PgMigrateRefusalError(
				'busy',
				[],
				'converge schema ledger lock is busy',
			);
		locked = true;
		lockedConvergeClients.add(client);
		// Read before this client sends any DDL: an event trigger can change them.
		const generatedDdlSettings = await readPgGeneratedDdlSettings(client);
		try {
			await ensurePgLedgerStorageVersion(client);
		} catch (error) {
			if (error instanceof PgLedgerStorageUnsupportedError)
				throw new PgMigrateRefusalError(
					'unsupported-server',
					[],
					`converge refuses unsupported PostgreSQL server version: ${error.message}`,
				);
			throw error;
		}
		const currency = await readPgLedgerScopeCurrency(
			client,
			schemaHome(schema),
		);
		if (currency.kind === 'absent')
			throw new PgMigrateRefusalError(
				'ledger-absent',
				[],
				`converge requires a current schema ledger for ${schema}; pass initialize: 'pristine' or 'adopt-existing' in apply mode, or run runPgReinitializePreflight`,
			);
		if (currency.kind === 'not-current')
			throw new PgMigrateRefusalError(
				'incompatible-ledger',
				[],
				`converge requires a current schema ledger for ${schema}; ledger currency failed ${currency.reason}`,
			);
		await refuseForLiveReservations(client, schema, () => {
			destroyReason = 'converge could not confirm predecessor run lock release';
		});
		const writability = await classifyPgDatabaseWritability(client);
		if (writability.kind === 'database-read-only')
			throw new PgMigrateRefusalError(
				'database-read-only',
				[],
				writability.detail,
			);
		if (writability.kind === 'unavailable') throw new Error(writability.detail);
		for (const table of model.tables.values()) {
			const directive =
				table.replace === true
					? 'replace'
					: table.readdress === undefined
						? undefined
						: 'readdress';
			if (directive)
				throw refusal(
					'unsupported-change',
					[],
					`converge refuses declared ${directive} for ${table.name}`,
				);
		}
		const database = await databaseId(client);
		const guardedTables = requireAdoptionController
			? [...model.tables.values()]
					.filter((table) => table.adopt === true)
					.map((table) => table.name)
			: [];
		const adoptionController =
			guardedTables.length === 0
				? undefined
				: await guardConvergeAdoptionControllers(
						client,
						database,
						schema,
						guardedTables,
						check,
					);
		const standingAdoptionRelations =
			initialization === 'adopt-existing'
				? await declaredRelationNames(
						client,
						schema,
						[...model.tables.values(), ...declaredSequences.keys()].map(
							(value) => (typeof value === 'string' ? value : value.name),
						),
					)
				: undefined;
		const toleratedLookups = new Set(standingAdoptionRelations?.tables ?? []);
		const withdrawnIndexes = new Set<string>();
		const addressOf = <Kind extends 'table' | 'sequence'>(
			kind: Kind,
			name: string,
		) => ({
			scope: 'schema' as const,
			engine: 'postgresql',
			database,
			schema,
			kind,
			name,
		});

		const hasSingleColumnKey = (table: TableIR) =>
			table.foreignKeys.some((fk) => fk.columns.length === 1);
		const keyed = [...model.tables.values()]
			.filter(hasSingleColumnKey)
			.map(({ name }) => addressOf('table', name));
		const recordedReads = pgPhaseReads(client, check);
		await recordedReads?.ask(
			keyed.map((address) =>
				pgLedgerAddressChainRead(schemaHome(schema), address),
			),
		);
		await recordedReads?.ask(keyed.map(pgCatalogueIdentityRead));
		for (const table of model.tables.values()) {
			if (table.adopt === true) toleratedLookups.add(table.name);
			if (!hasSingleColumnKey(table)) continue;
			const recorded = await recordedAdoptionIndexes(
				recordedReads ?? client,
				schema,
				addressOf('table', table.name),
			);
			if (recorded === undefined) continue;
			toleratedLookups.add(table.name);
			for (const index of recorded.flat())
				if (index.name)
					withdrawnIndexes.add(pgsqlSurfaceKey(table.name, index.name));
		}
		const plannedCatalogRead: PgAdoptionCatalogRead = {};
		const compared = await compareConvergeMaskedSchema({
			executor: client,
			physical,
			externalIndexes,
			declaredSequenceNames,
			tolerateAdoptedLookups: toleratedLookups,
			withdrawnIndexNames: withdrawnIndexes,
			catalogRead: plannedCatalogRead,
			planning: true,
			...(ownershipMask === undefined ? {} : { ownership: ownershipMask }),
		});
		const diff = compared;
		const implicitRemoval = diff.changes.find(
			(change) => typeof change.meta?.lookupDependentColumnRemoval === 'string',
		);
		if (implicitRemoval)
			throw refusal(
				'unsupported-change',
				[implicitRemoval],
				'converge refuses a column removal while replacing an index that depends on the column',
			);
		const adoptionSteps: NormalizedManagedStep[] = [];
		const plannedDifferences = new Map<string, string>();
		// The plan of the whole model adds an inherited column on the parent only, so a
		// partition that also lacks it shows no difference there.
		const liveTables = (await plannedCatalogRead.introspected)?.tables;
		const widenedTables = new Set(
			diff.changes.flatMap(({ kind, table }) =>
				kind === 'add_column' ? [table] : [],
			),
		);
		const inheritsAddedColumn = (name: string) =>
			liveTables
				?.get(name)
				?.catalog?.ancestors.some(
					(ancestor) =>
						ancestor.schema === schema && widenedTables.has(ancestor.name),
				) === true;
		const adoptableTables = [...model.tables.values()].filter((table) =>
			standingAdoptionRelations === undefined
				? table.adopt === true
				: standingAdoptionRelations.tables.has(table.name),
		);
		const adoptableTableReads = pgPhaseReads(client, check);
		await adoptableTableReads?.askOwnership(
			adoptableTables.map(({ name }) => addressOf('table', name)),
			addressHome,
		);
		for (const table of adoptableTables) {
			const physicalName = table.name;
			const address = addressOf('table', physicalName);
			const admission = await declaredAdoptionAdmission(
				adoptableTableReads ?? client,
				address,
			);
			if (admission.kind === 'managed') continue;
			if (admission.kind !== 'unknown')
				throw refusal(
					'adoption-refused',
					[],
					`declared adoption for ${physicalName} refuses ledger admission`,
				);
			// The adoption compares the table alone, so a partition declared without its
			// primary key cannot rely there on the declaration of its parent. The parts
			// that a table lacks are also read alone, as the claim reads them.
			const ownChanges = diff.changes.filter(
				(change) => change.table === physicalName,
			);
			const differences =
				ownChanges.length > 0 ||
				inheritsAddedColumn(physicalName) ||
				table.primaryKey === undefined ||
				table.primaryKey.length === 0
					? (
							await compareConvergeMaskedSchema({
								executor: client,
								catalogRead: plannedCatalogRead,
								physical,
								model: modelForDeclaredAdoption(table),
								externalIndexes,
								declaredSequenceNames,
								...(ownershipMask === undefined
									? {}
									: { ownership: ownershipMask }),
							})
						).changes.filter((change) => change.table === physicalName)
					: ownChanges;
			const differenceKeys = adoptionDifferenceKeys(differences, schema);
			// A difference that only the whole plan shows is not one the claim can prove.
			const unproven = ownChanges.filter(
				(change) =>
					!differenceKeys.includes(
						adoptionDifferenceKeys([change], schema)[0]!,
					),
			);
			if (
				unproven.length > 0 ||
				!differences.every((change) =>
					adoptionAddition(change, database, schema, existingTableIndexes),
				)
			) {
				const refused = [...differences, ...unproven];
				throw refusal(
					'adoption-refused',
					refused,
					[
						`declared adoption for ${physicalName} refuses live shape mismatch`,
						...refused
							.filter(
								(change) =>
									change.kind === 'policy_roles_undeclared' ||
									saysWhatToWrite(change),
							)
							.map(({ details }) => details),
					].join('; '),
				);
			}
			plannedDifferences.set(physicalName, JSON.stringify(differenceKeys));
			adoptionSteps.push(
				createPgDeclaredAdoptionStep({
					address,
					table: declarationWithout(table, differences, schema),
					stepKey: `converge:${adoptionSteps.length}:adoption`,
					order: adoptionSteps.length,
					catalogueIdentity: admission.catalogueIdentity,
				}),
			);
		}

		const adoptableSequences = [...declaredSequences].filter(
			([physicalName, sequence]) =>
				standingAdoptionRelations === undefined
					? sequence.adopt === true
					: standingAdoptionRelations.sequences.has(physicalName),
		);
		const adoptableSequenceReads = pgPhaseReads(client, check);
		await adoptableSequenceReads?.askOwnership(
			adoptableSequences.map(([name]) => addressOf('sequence', name)),
			addressHome,
		);
		for (const [physicalName, sequence] of adoptableSequences) {
			if (sequence.schema !== undefined && sequence.schema !== schema)
				throw refusal(
					'adoption-refused',
					[],
					`declared sequence adoption for ${physicalName} refuses declared schema ${sequence.schema}; converge target schema is ${schema}`,
				);
			const address = addressOf('sequence', physicalName);
			const admission = await declaredAdoptionAdmission(
				adoptableSequenceReads ?? client,
				address,
			);
			if (admission.kind === 'managed') continue;
			if (admission.kind !== 'unknown')
				throw refusal(
					'adoption-refused',
					[],
					`declared sequence adoption for ${physicalName} refuses ledger admission`,
				);
			const sequenceChanges = diff.changes.filter((change) => {
				if (
					change.kind !== 'create_sequence' &&
					change.kind !== 'alter_sequence'
				)
					return false;
				const declared = change.meta?.sequence as SequenceIR | undefined;
				return declared?.name === physicalName;
			});
			if (sequenceChanges.length > 0)
				throw refusal(
					'adoption-refused',
					sequenceChanges,
					`declared sequence adoption for ${physicalName} refuses ${sequenceChanges.map((change) => change.kind).join(', ')}`,
				);
			if (
				!(await pgDeclaredSequenceAdoptionShapeMatches(
					client,
					schema,
					physicalName,
					sequence,
				))
			)
				throw refusal(
					'adoption-refused',
					[],
					`declared sequence adoption for ${physicalName} refuses live shape mismatch`,
				);
			adoptionSteps.push(
				createPgDeclaredSequenceAdoptionStep({
					address,
					sequence,
					stepKey: `converge:${adoptionSteps.length}:sequence-adoption`,
					order: adoptionSteps.length,
					catalogueIdentity: admission.catalogueIdentity,
				}),
			);
		}
		const createdTableAddresses = new Set(
			diff.changes.flatMap((change) => {
				if (change.kind !== 'create_table') return [];
				const address = generatedAddress(change, database, schema);
				return [canonicalJsonDigest(address)];
			}),
		);
		const createdSequenceAddresses = new Set(
			diff.changes.flatMap((change) => {
				if (change.kind !== 'create_sequence') return [];
				const address = generatedAddress(change, database, schema);
				return [canonicalJsonDigest(address)];
			}),
		);
		await assertExistingDeclaredSequencesManaged(
			client,
			database,
			schema,
			declaredSequences,
			createdSequenceAddresses,
			new Set(
				adoptionSteps.flatMap((step) =>
					step.lifecycle?.kind === 'sequence-adoption' && step.address
						? [canonicalJsonDigest(step.address)]
						: [],
				),
			),
			check,
		);
		const adoptedTableNames = new Set(
			adoptionSteps
				.filter((step) => step.address?.kind === 'table')
				.map((step) => step.address!.name),
		);
		await assertPairedIndexesValid({
			client,
			diff,
			database,
			schema,
			adoptedTables: adoptedTableNames,
		});
		const rejected = diff.changes.filter(
			(change) =>
				!(
					change.kind === 'drop_column' &&
					change.column !== undefined &&
					dropPermissions.has(columnDropKey(change.table, change.column))
				) &&
				!additiveChange(
					change,
					database,
					schema,
					createdTableAddresses,
					existingTableIndexes,
				),
		);
		if (rejected.length > 0) {
			// These print their own details, before the other refused kinds.
			const isDiagnostic = (change: SchemaChange) =>
				change.kind === 'alter_foreign_key' ||
				change.kind === 'foreign_key_not_enforced' ||
				change.kind === 'foreign_key_name_taken' ||
				change.kind === 'foreign_key_ambiguous' ||
				change.kind === 'extension_schema_mismatch' ||
				change.kind === 'unique_constraint_mismatch' ||
				change.kind === 'policy_roles_undeclared' ||
				change.kind === 'drop_unique_constraint' ||
				needsDataMigration(change);
			const liveName = (change: SchemaChange) =>
				String(
					change.meta?.liveName ??
						(change.meta?.live as LiveForeignKeyState | undefined)?.name,
				);
			const sortKey = (change: SchemaChange) =>
				`${change.table}\u0000${change.meta?.extension === undefined ? liveName(change) : String(change.meta.extension)}`;
			const diagnostics = rejected
				.filter(isDiagnostic)
				.sort((left, right) =>
					sortKey(left) < sortKey(right)
						? -1
						: sortKey(left) > sortKey(right)
							? 1
							: 0,
				);
			const others = rejected.filter((change) => !isDiagnostic(change));
			const details = [
				...diagnostics.map((change) =>
					change.kind === 'alter_foreign_key'
						? `converge refuses ${change.details} (foreign key ${liveName(change)} on ${change.table})`
						: `converge refuses ${change.details}`,
				),
				...(others.length === 0
					? []
					: [
							`converge refuses change ${others.map((change) => change.kind).join(', ')}${
								others.some(({ kind }) => /_(?:rls|policy)$/.test(kind))
									? `: ${ROW_SECURITY_REFUSAL}`
									: ''
							}`,
						]),
				...others
					.filter(saysWhatToWrite)
					.map(({ table, details }) => `${table}: ${details}`),
			];
			throw refusal('unsupported-change', rejected, details.join('; '));
		}
		const columnDrops = await planConvergeColumnDrops({
			client,
			database,
			schema,
			model,
			permissions: dropPermissions,
			allowedEventTriggers,
			changes: diff.changes,
		});
		await assertNullableColumnChanges(
			client,
			schema,
			diff.changes,
			ownershipMask?.columnTypes,
		);
		// A10: the stale index records of the model's tables, in one statement.
		const staleIndexes = new Map(
			(
				await readStaleIndexCandidates(
					client,
					database,
					schema,
					[...model.tables.values()].map((table) => table.name),
				)
			).map((candidate) => [
				removalKey(candidate.table, candidate.name),
				candidate,
			]),
		);
		const removalPlan = await planConvergeIndexWork({
			client,
			database,
			schema,
			model,
			diff,
			staleIndexes: new Set(staleIndexes.keys()),
			ownedIndexKeys: ownershipMask?.indexes ?? new Set(),
			adoptedTables: new Set(
				adoptionSteps
					.filter((step) => step.address?.kind === 'table')
					.map((step) => step.address!.name),
			),
			refuse: (kind, changes, detail) => refusal(kind, changes, detail),
		});
		await assertExistingTableAdmissions({
			client,
			changes: diff.changes,
			model,
			database,
			schema,
			createdTableAddresses,
		});
		await assertDefaultedColumnsUseBuiltInBaseTypesOrEnums(
			client,
			diff.changes,
			schema,
		);
		const fkKeyChanges = new Map(
			assertFreshForeignKeysReferenceUniqueKeys(
				diff.changes,
				database,
				schema,
				model,
			),
		);
		const uncoveredFkColumns = uncoveredFreshFkColumns(diff.changes, model);
		if (uncoveredFkColumns.length > 0) {
			const tables = new Set(uncoveredFkColumns.map(({ table }) => table));
			throw refusal(
				'unsupported-change',
				diff.changes.filter(
					(change) =>
						change.kind === 'create_table' && tables.has(change.table),
				),
				`converge refuses fresh foreign keys without a declared foreign key index: ${uncoveredFkColumns.map(({ table, column }) => `${table}.${column}`).join(', ')}; declare a single-column index on each listed column, or a primary key or btree index (without expressions, non-partial or, for a key of a built-in type, WHERE <column> IS NOT NULL) whose first column is that column`,
			);
		}
		const createdTableNames = new Set(
			diff.changes
				.filter((change) => change.kind === 'create_table')
				.map((change) => change.table),
		);
		const uncoveredExisting = uncoveredExistingFkColumns(
			diff.changes,
			model,
			(table) => createdTableNames.has(table),
		);
		if (uncoveredExisting.length > 0) {
			throw refusal(
				'unsupported-change',
				uncoveredExisting.map(({ change }) => change),
				`converge refuses fresh foreign keys without a declared foreign key index: ${uncoveredExisting.map(({ table, column }) => `${table}.${column}`).join(', ')}; declare a single-column index on each listed column, or a primary key or btree index (without expressions, non-partial or, for a key of a built-in type, WHERE <column> IS NOT NULL) whose first column is that column`,
			);
		}
		await assertExistingDeclaredTablesManaged(
			client,
			database,
			schema,
			model,
			new Set(
				diff.changes
					.filter((change) => change.kind === 'create_table')
					.map((change) => change.table),
			),
			new Set(
				adoptionSteps
					.filter((step) => step.address?.kind === 'table')
					.map((step) => step.address?.name)
					.filter((name): name is string => name !== undefined),
			),
			check,
		);
		const declaredIndexWork = await planDeclaredIndexAdoptions({
			client,
			database,
			schema,
			model,
			ownedIndexKeys: ownershipMask?.indexes ?? new Set(),
			adoptedTables: new Set(
				adoptionSteps
					.filter((step) => step.address?.kind === 'table')
					.map((step) => step.address!.name),
			),
			createdTables: new Set(
				diff.changes
					.filter((change) => change.kind === 'create_table')
					.map((change) => change.table),
			),
			dropAdoptions: removalPlan.adoptions,
			staleIndexes,
			check,
			refuse: (kind, changes, detail) => refusal(kind, changes, detail),
		});
		const indexPlan = {
			removals: removalPlan.removals,
			adoptions: declaredIndexWork.adoptions,
			reRecords: declaredIndexWork.reRecords,
		};
		const checkMaintenance =
			declaredIndexWork.stale.length === 0
				? {}
				: {
						ledgerMaintenance: {
							staleIndexRecords: declaredIndexWork.stale,
						},
					};
		const maintenanceOf = (
			rerecorded: readonly { readonly table: string; readonly index: string }[],
		) =>
			rerecorded.length === 0 && declaredIndexWork.unproved.length === 0
				? {}
				: {
						ledgerMaintenance: {
							rerecordedIndexes: rerecorded,
							unprovedIndexes: declaredIndexWork.unproved,
						},
					};
		let plannedApplicationSteps: Awaited<
			ReturnType<typeof planPgApplicationSteps>
		>;
		try {
			plannedApplicationSteps = await planPgApplicationSteps({
				client,
				database,
				schema,
				steps: applicationSteps,
				ownedChecks: applicationOwnedChecks,
				hasPendingGeneratedWork:
					diff.changes.length > 0 ||
					adoptionSteps.length > 0 ||
					indexPlan.adoptions.length > 0,
				check,
				onApplicationStepCallback: () => {
					applicationStepCallbackRan = true;
				},
			});
		} catch (error) {
			if (error instanceof PgApplicationStepError) {
				const failure = applicationStepFailure(error);
				throw refusal(error.refusal, [], failure.detail, {
					cause: failure.cause,
				});
			}
			throw error;
		}
		if (
			diff.changes.length === 0 &&
			adoptionSteps.length === 0 &&
			indexPlan.adoptions.length === 0 &&
			plannedApplicationSteps.length === 0 &&
			(check || indexPlan.reRecords.length === 0)
		)
			return check
				? { kind: 'no-drift', ...checkMaintenance }
				: { kind: 'no-drift', applied: [], ...maintenanceOf([]) };
		// A foreign key on an existing table is added NOT VALID, then validated in its own step.
		const additionOf = new Map<SchemaChange, SchemaChange>();
		const automaticCreations = new Map<string, SchemaChange[]>();
		const splitChanges = diff.changes.flatMap((change): SchemaChange[] => {
			if (change.kind === 'drop_column') return [];
			if (
				change.kind === 'create_index' &&
				change.meta?.automaticForeignKeyIndex === true
			) {
				const indexes = automaticCreations.get(change.table) ?? [];
				indexes.push(change);
				automaticCreations.set(change.table, indexes);
				return [];
			}
			if (
				change.kind !== 'add_foreign_key' ||
				createdTableNames.has(change.table)
			)
				return [change];
			const fk = foreignKeyForChange(change);
			// PostgreSQL never validates a key it does not enforce.
			if (!fk || fk.notValid === true || fk.notEnforced === true)
				return [change];
			const addition: SchemaChange = {
				...change,
				meta: {
					...change.meta,
					fk: recordForeignKeyName(
						{ ...fk, notValid: true },
						readForeignKeyName(fk),
					),
				},
			};
			const validation: SchemaChange = {
				kind: 'validate_constraint',
				table: change.table,
				destructive: false,
				details: `Validate FK constraint on (${fk.columns.join(', ')})`,
				meta: { fk },
			};
			additionOf.set(validation, addition);
			const keyChange = fkKeyChanges.get(change);
			if (keyChange) fkKeyChanges.set(addition, keyChange);
			return [addition, validation];
		});
		const replacementOf = new Map(
			[...indexReplacementPairs(splitChanges)].flatMap(([creation, drops]) =>
				drops.map((drop) => [drop, creation] as const),
			),
		);
		const phase = (change: SchemaChange) =>
			replacementOf.has(change)
				? getPhase('create_index') + 0.5
				: getPhase(change.kind);
		const phaseOrderedChanges = splitChanges
			.filter(
				(change) =>
					change.meta?.lookupReplacement === undefined ||
					replacementOf.has(change),
			)
			.sort((left, right) => phase(left) - phase(right));
		const atomicCreationChanges = new Set(
			phaseOrderedChanges.filter((change) => {
				if (change.kind === 'create_table') return true;
				const parent = parentAddress(
					generatedAddress(change, database, schema),
				);
				return (
					parent !== undefined &&
					createdTableAddresses.has(canonicalJsonDigest(parent))
				);
			}),
		);
		const firstCreationTable = phaseOrderedChanges.findIndex(
			(change) => change.kind === 'create_table',
		);
		const unmovedChanges =
			firstCreationTable === -1
				? phaseOrderedChanges
				: [
						...phaseOrderedChanges
							.slice(0, firstCreationTable)
							.filter((change) => !atomicCreationChanges.has(change)),
						...phaseOrderedChanges.filter((change) =>
							atomicCreationChanges.has(change),
						),
						...phaseOrderedChanges
							.slice(firstCreationTable)
							.filter((change) => !atomicCreationChanges.has(change)),
					];
		// The steps outside the group that a group step depends on, with the column
		// additions their index needs, move just before the group.
		const moved = new Set<SchemaChange>();
		for (const change of unmovedChanges) {
			if (!atomicCreationChanges.has(change)) continue;
			const indexChange = fkKeyChanges.get(change);
			if (!indexChange || atomicCreationChanges.has(indexChange)) continue;
			moved.add(indexChange);
			const index = indexForChange(indexChange);
			const needed = new Set([
				...(index?.columns ?? []),
				...(index?.include ?? []),
			]);
			for (const candidate of unmovedChanges)
				if (
					candidate.kind === 'add_column' &&
					candidate.table === indexChange.table &&
					needed.has(
						String((candidate.meta?.column as { name?: unknown })?.name),
					)
				)
					moved.add(candidate);
		}
		const firstGroupPosition = unmovedChanges.findIndex((change) =>
			atomicCreationChanges.has(change),
		);
		const orderedChanges =
			moved.size === 0
				? unmovedChanges
				: [
						...unmovedChanges
							.slice(0, firstGroupPosition)
							.filter((change) => !moved.has(change)),
						...unmovedChanges.filter((change) => moved.has(change)),
						...unmovedChanges
							.slice(firstGroupPosition)
							.filter((change) => !moved.has(change)),
					];
		const tableAdoptionStepKeys = new Map(
			adoptionSteps
				.filter((step) => step.address?.kind === 'table')
				.map((step) => [step.address!.name, step.stepKey] as const),
		);
		const indexAdoptionSteps: NormalizedManagedStep[] = [];
		const indexAdoptionStepKeys = new Map<string, string>();
		for (const [position, adoption] of indexPlan.adoptions.entries()) {
			const order = adoptionSteps.length + position;
			const stepKey = `converge:${order}:index-adoption`;
			const tableStep = tableAdoptionStepKeys.get(adoption.table);
			indexAdoptionSteps.push(
				createPgIndexAdoptionStep({
					address: adoption.address as never,
					index: adoption.index,
					stepKey,
					order,
					dependencyOrder: tableStep === undefined ? [] : [tableStep],
				}),
			);
			indexAdoptionStepKeys.set(
				removalKey(adoption.table, adoption.address.name),
				stepKey,
			);
		}
		const generatedOffset = adoptionSteps.length + indexAdoptionSteps.length;
		const createTableStepKeys = new Map<string, string>();
		const keyStepKeys = new Map<SchemaChange, string>();
		const additionStepKeys = new Map<SchemaChange, string>();
		for (const [order, change] of orderedChanges.entries()) {
			const stepOrder = generatedOffset + order;
			if (change.kind === 'create_table') {
				const address = generatedAddress(change, database, schema);
				createTableStepKeys.set(
					canonicalJsonDigest(address),
					`converge:${stepOrder}`,
				);
			}
			if (
				change.kind === 'create_index' ||
				change.kind === 'add_unique_constraint'
			)
				keyStepKeys.set(change, `converge:${stepOrder}`);
			if (change.kind === 'add_foreign_key')
				additionStepKeys.set(change, `converge:${stepOrder}`);
		}
		const assembled: {
			readonly change: SchemaChange;
			readonly step: NormalizedManagedStep;
		}[] = [];
		for (const [order, change] of orderedChanges.entries()) {
			const stepOrder = generatedOffset + order;
			const address = generatedAddress(change, database, schema);
			const parent = parentAddress(address);
			const dependencies = new Set<string>();
			if (
				parent &&
				(change.kind === 'create_index' ||
					change.kind === 'add_check_constraint' ||
					change.kind === 'add_unique_constraint' ||
					change.kind === 'add_foreign_key' ||
					change.kind === 'add_column')
			) {
				const dependency = createTableStepKeys.get(canonicalJsonDigest(parent));
				if (dependency) dependencies.add(dependency);
				else if (
					change.kind !== 'add_column' &&
					change.kind !== 'create_index' &&
					change.kind !== 'add_foreign_key'
				)
					throw new Error(
						`converge admitted ${change.kind} without a creating table step`,
					);
			}
			if (change.kind === 'add_foreign_key') {
				const referenced = referencedTableAddress(change, database, schema);
				const dependency =
					referenced &&
					createTableStepKeys.get(canonicalJsonDigest(referenced));
				if (dependency) dependencies.add(dependency);
				const keyChange = fkKeyChanges.get(change);
				if (keyChange) {
					const keyDependency = keyStepKeys.get(keyChange);
					if (!keyDependency)
						throw new Error(
							'converge admitted add_foreign_key without the step of its unique key',
						);
					dependencies.add(keyDependency);
				}
			}
			const addition = additionOf.get(change);
			if (addition) {
				const additionKey = additionStepKeys.get(addition);
				if (!additionKey)
					throw new Error('converge planned a validation without its addition');
				dependencies.add(additionKey);
			}
			const removal = indexPlan.removals.get(change);
			const replacement = replacementOf.get(change);
			if (replacement !== undefined) {
				const key = keyStepKeys.get(replacement);
				if (key === undefined)
					throw new Error(
						'converge planned a lookup removal without its replacement',
					);
				dependencies.add(key);
			}
			if (removal?.adoption !== undefined) {
				const adoptionKey = indexAdoptionStepKeys.get(
					removalKey(removal.table, removal.name),
				);
				if (!adoptionKey)
					throw new Error(
						`converge planned drop_index ${removal.name} without its index adoption step`,
					);
				dependencies.add(adoptionKey);
			}
			// D1/D3 decided this removal by OID, so the comparison's conservative
			// referenced-key annotation is not carried into its SQL.
			const renderedChange =
				change.kind === 'drop_index'
					? (() => {
							const { referencedBy: _referencedBy, ...meta } =
								change.meta ?? {};
							return { ...change, meta };
						})()
					: change;
			const statements = generateMigrationSQL(
				{
					...diff,
					changes: [
						renderedChange,
						...(change.kind === 'create_table'
							? (automaticCreations.get(change.table) ?? [])
							: []),
					],
				},
				{
					includeDestructive: change.kind === 'drop_index',
					schemaName: schema,
					fkAutoIndex: physical.fkAutoIndex,
					managedStep: true,
				},
			);
			const step = createPgGeneratedManagedStep({
				change,
				database,
				schema,
				stepKey: `converge:${stepOrder}`,
				order: stepOrder,
				dependencyOrder: [...dependencies],
				statements,
			});
			assembled.push({ change, step });
		}
		const manifest = validateNormalizedManagedStepManifest([
			...adoptionSteps,
			...indexAdoptionSteps,
			...assembled.map(({ step }) => step),
		]);
		if (!manifest.ok)
			throw new Error(`converge manifest is invalid: ${manifest.detail}`);
		const late = createConvergeColumnDropManifest(
			columnDrops,
			manifest.manifest.steps.length,
		);
		const atomicCreationGroup = assembled
			.filter(({ change }) => atomicCreationChanges.has(change))
			.map(({ step }) => step.stepKey);
		// Every adoption precedes the generated steps, so an adopted table is managed there.
		const previouslyCreatedAddresses = new Set(
			adoptionSteps.flatMap(({ address }) =>
				address?.kind === 'table' ? [canonicalJsonDigest(address)] : [],
			),
		);
		const laterCreatedAddresses = new Set(createdTableAddresses);
		for (const { change, step } of assembled) {
			if (change.kind === 'create_table' && step.address)
				laterCreatedAddresses.delete(canonicalJsonDigest(step.address));
			// D1.3 replaces the own-address test for a removal: a planned index
			// adoption at the same address counts as managed for planning.
			if (change.kind === 'drop_index') continue;
			await assertOwnedChange(
				client,
				change,
				step,
				createdTableAddresses,
				previouslyCreatedAddresses,
				laterCreatedAddresses,
			);
			if (change.kind === 'create_table' && step.address)
				previouslyCreatedAddresses.add(canonicalJsonDigest(step.address));
		}
		const planDigest = canonicalJsonDigest({
			kind: 'postgresql-additive-converge-v1',
			database,
			schema,
			steps: manifest.manifest.steps,
			...(late.entries.length === 0
				? {}
				: {
						columnDrops: late.entries.map(({ drop, record, step }) => ({
							evidence: drop.evidence,
							record,
							step,
						})),
					}),
			applicationSteps: applicationSteps.map((step) => ({
				kind: step.kind,
				id: step.id,
				digest: step.digest,
				scope: step.scope ?? 'schema',
				phase: step.phase,
				...(step.lockTimeoutMs === undefined
					? {}
					: { lockTimeoutMs: step.lockTimeoutMs }),
				...(step.statementTimeoutMs === undefined
					? {}
					: { statementTimeoutMs: step.statementTimeoutMs }),
				...(step.kind !== 'assert' || !applicationOwnership.has(step.id)
					? {}
					: { owns: applicationOwnership.get(step.id)!.canonical }),
			})),
		});
		if (check) {
			const phaseByApplicationStepId = new Map(
				applicationSteps.map((step) => [step.id, step.phase]),
			);
			return {
				kind: 'would-apply',
				planDigest,
				steps: [
					...plannedApplicationSteps.filter(
						(step) =>
							phaseByApplicationStepId.get(step.id) === 'before-generated-ddl',
					),
					...projectCheckedPlan(
						manifest.manifest.steps,
						new Map(
							assembled.map(({ change, step }) => [step.stepKey, change]),
						),
					),
					...plannedApplicationSteps.filter(
						(step) =>
							phaseByApplicationStepId.get(step.id) === 'after-generated-ddl',
					),
					...projectCheckedPlan(
						late.entries.map(({ step }, index) => ({
							...step,
							order: manifest.manifest.steps.length + index,
							dependencyOrder: [],
						})),
						new Map(
							late.entries.map(({ drop, step }) => [step.stepKey, drop.change]),
						),
					),
				],
				...checkMaintenance,
			};
		}
		// Re-records share the index-record order below and run before the
		// generated steps. They are ledger upkeep, not plan steps: their keys are
		// their own, every other key and the digest stay those of the plan without
		// them.
		const reRecordCount = indexPlan.reRecords.length;
		const reRecordOffset = adoptionSteps.length + indexAdoptionSteps.length;
		const reRecordSteps = indexPlan.reRecords.map((reRecord, position) =>
			createPgIndexAdoptionStep({
				address: reRecord.address as never,
				index: reRecord.index,
				stepKey: `converge:rerecord:${position}`,
				order: reRecordOffset + position,
				expectedDeclaration: reRecord.declaration,
			}),
		);
		const reRecordKeys = new Set(reRecordSteps.map((step) => step.stepKey));
		const executable =
			reRecordCount === 0
				? manifest
				: validateNormalizedManagedStepManifest([
						...adoptionSteps,
						// One comparator orders backfills, drop-case adoptions and
						// re-records together, by table then index name.
						...[
							...indexPlan.adoptions.map((adoption, position) => ({
								table: adoption.table,
								name: adoption.address.name,
								step: indexAdoptionSteps[position]!,
							})),
							...indexPlan.reRecords.map((reRecord, position) => ({
								table: reRecord.table,
								name: reRecord.address.name,
								step: reRecordSteps[position]!,
							})),
						]
							.sort(compareIndexEntries)
							.map(({ step }, position) => ({
								...step,
								order: adoptionSteps.length + position,
								segmentId: `generator-segment-${adoptionSteps.length + position}`,
							})),
						...assembled.map(({ step }) => ({
							...step,
							order: step.order + reRecordCount,
							segmentId: `generator-segment-${step.order + reRecordCount}`,
						})),
					]);
		if (!executable.ok)
			throw new Error(`converge manifest is invalid: ${executable.detail}`);
		const rerecordedBy = (completed: ReadonlySet<string>) =>
			indexPlan.reRecords
				.filter((_, position) => completed.has(`converge:rerecord:${position}`))
				.map((reRecord) => ({
					table: reRecord.table,
					index: reRecord.address.name,
				}));
		let appliedApplicationSteps: readonly string[];
		try {
			appliedApplicationSteps = await runPgApplicationSteps({
				client,
				database,
				schema,
				phase: 'before-generated-ddl',
				steps: applicationSteps,
				ownedChecks: applicationOwnedChecks,
				onApplicationStepCallback: () => {
					applicationStepCallbackRan = true;
				},
			});
		} catch (error) {
			if (error instanceof PgCommitAcknowledgementAmbiguousError) {
				destroyReason = 'converge received a transport-ambiguous outcome';
				return { kind: 'transport-ambiguous', detail: error.message };
			}
			if (error instanceof PgApplicationStepError) {
				const failure = applicationStepFailure(error);
				throw refusal(error.refusal, [], failure.detail, {
					cause: failure.cause,
				});
			}
			throw error;
		}
		// A before-generated-DDL step can add an undeclared descendant of
		// a managed table. Recheck before any generated statement can reach it.
		if (appliedApplicationSteps.length > 0)
			await assertNullableColumnChanges(client, schema, diff.changes);
		if (
			adoptionController &&
			!sameDropController(
				adoptionController,
				await readDropController(client, 'adoption-refused'),
			)
		)
			throw refusal(
				'adoption-refused',
				[],
				'converge refuses adoption because the calling controller changed',
			);
		const run: TransitionRunMetadata = {
			runId: `dbsp-converge-${randomUUID()}`,
			planDigest,
			targetContextDigest: canonicalJsonDigest({ database, schema, casing }),
			databaseId: database,
			coreVersion: 'postgresql-additive-converge-v1',
			startedAt: new Date().toISOString(),
			replayability: 'replayable',
		};
		const lockedRun = mintPgMigrateLockedRun(client, run);
		const outcome = await executeGeneratorPlan({
			pool: client,
			manifest: executable.manifest,
			planDigest,
			schema,
			run: lockedRun,
			runId: run.runId,
			adoptionPositionProof: adoptionController ? 'required' : 'if-complete',
			...(adoptionController
				? {
						verifyAdoptionController: async (executor) =>
							sameDropController(
								adoptionController,
								await readDropController(executor, 'adoption-refused'),
							),
					}
				: {}),
			generatedDdlSettings,
			...(late.entries.length > 0 ? { reportAdoptionPartial: true } : {}),
			recordAttempt: async () => undefined,
			// D4: a plan holding index removals accepts its own destructive steps.
			...(indexPlan.removals.size === 0
				? {}
				: {
						approval: {
							approvals: [{ class: `destructive-plan-accepted:${planDigest}` }],
						},
					}),
			indexOperations: convergeIndexOperations({
				schema,
				removals: new Map(
					[...indexPlan.removals.values()].map((removal) => [
						removalKey(removal.table, removal.name),
						removal,
					]),
				),
				reRecords: new Map(
					indexPlan.reRecords.map((reRecord, position) => [
						`converge:rerecord:${position}`,
						reRecord,
					]),
				),
			}),
			verifyDeclaredAdoptionShape: async (executor, step, catalogRead) => {
				if (executor !== client)
					throw new Error(
						'converge adoption verifier received an unexpected executor',
					);
				const address = step.address;
				if (address?.kind === 'sequence') {
					const sequence = declaredSequences.get(address.name);
					return (
						sequence !== undefined &&
						pgDeclaredSequenceAdoptionShapeMatches(
							executor,
							schema,
							address.name,
							sequence,
						)
					);
				}
				if (address?.kind !== 'table') return false;
				const compared = await compareConvergeMaskedSchema({
					executor: client,
					physical,
					model: modelForDeclaredAdoption(
						declaredAdoptionTable(model, address),
					),
					externalIndexes,
					declaredSequenceNames,
					...(ownershipMask === undefined ? {} : { ownership: ownershipMask }),
					...(catalogRead === undefined ? {} : { catalogRead }),
				});
				// Exactly the parts that the plan adds: one that appeared since is refused.
				return (
					plannedDifferences.get(address.name) ===
					JSON.stringify(
						adoptionDifferenceKeys(
							compared.changes.filter(
								(change) => change.table === address.name,
							),
							schema,
						),
					)
				);
			},
			...(atomicCreationGroup.length === 0 ? {} : { atomicCreationGroup }),
		});
		if (outcome.outcome === 'completed')
			try {
				appliedApplicationSteps = [
					...appliedApplicationSteps,
					...(await runPgApplicationSteps({
						client,
						database,
						schema,
						phase: 'after-generated-ddl',
						steps: applicationSteps,
						ownedChecks: applicationOwnedChecks,
						onApplicationStepCallback: () => {
							applicationStepCallbackRan = true;
						},
					})),
				];
			} catch (error) {
				if (error instanceof PgCommitAcknowledgementAmbiguousError) {
					destroyReason = 'converge received a transport-ambiguous outcome';
					return { kind: 'transport-ambiguous', detail: error.message };
				}
				if (error instanceof PgApplicationStepError) {
					const failure = applicationStepFailure(error);
					throw refusal(error.refusal, [], failure.detail, {
						cause: failure.cause,
					});
				}
				throw error;
			}
		if (outcome.outcome === 'completed') {
			const completedDrops: string[] = [];
			for (const [index, entry] of late.entries.entries()) {
				try {
					await executeConvergeColumnDrop({
						client,
						run: lockedRun,
						manifest: late.manifest,
						planDigest,
						allowedEventTriggers,
						entry,
					});
					completedDrops.push(entry.step.stepKey);
				} catch (error) {
					if (error instanceof PgCommitAcknowledgementAmbiguousError) {
						destroyReason = 'converge received a transport-ambiguous outcome';
						return { kind: 'transport-ambiguous', detail: error.message };
					}
					const detail = `drop_column ${escapeDiagnosticText(entry.drop.table)}.${escapeDiagnosticText(entry.drop.column)}: ${error instanceof Error ? error.message : String(error)}`;
					const completedStepKeys = [
						...manifest.manifest.steps.map((step) => step.stepKey),
						...completedDrops,
					];
					if (completedStepKeys.length === 0)
						throw refusal('execution-refused', [entry.drop.change], detail, {
							cause: error,
						});
					return {
						kind: 'partially-applied',
						completedStepKeys,
						notStartedStepKeys: late.entries
							.slice(index)
							.map(({ step }) => step.stepKey),
						detail,
						...maintenanceOf(rerecordedBy(reRecordKeys)),
					};
				}
			}
			const applied = [
				...adoptionSteps.map((step) =>
					step.lifecycle?.kind === 'sequence-adoption'
						? 'adopt_sequence'
						: 'adopt_table',
				),
				...indexAdoptionSteps.map(() => 'adopt_index'),
				...orderedChanges.map((change) => change.kind),
				...appliedApplicationSteps,
				...completedDrops.map(() => 'drop_column'),
			];
			const maintenance = maintenanceOf(rerecordedBy(reRecordKeys));
			// A call whose only work was re-records changed no schema.
			return applied.length === 0 && reRecordCount > 0
				? { kind: 'no-drift', applied, ...maintenance }
				: { kind: 'applied', applied, ...maintenance };
		}
		if (outcome.outcome === 'partially-applied')
			return {
				kind: 'partially-applied',
				completedStepKeys: outcome.completedStepKeys.filter(
					(key) => !reRecordKeys.has(key),
				),
				notStartedStepKeys: [
					...outcome.notStartedStepKeys.filter((key) => !reRecordKeys.has(key)),
					...late.entries.map(({ step }) => step.stepKey),
				],
				detail: outcome.detail,
				...maintenanceOf(rerecordedBy(new Set(outcome.completedStepKeys))),
			};
		if (outcome.outcome === 'transport-ambiguous') {
			destroyReason = 'converge received a transport-ambiguous outcome';
			return { kind: 'transport-ambiguous', detail: outcome.detail };
		}
		throw refusal(
			outcome.outcome === 'adoption-refused'
				? 'adoption-refused'
				: 'execution-refused',
			diff.changes,
			outcome.detail,
		);
	} catch (error) {
		if (error instanceof PgColumnDropRefusal)
			throw refusal(
				error.code,
				error.change ? [error.change] : [],
				error.message,
			);
		throw error;
	} finally {
		const compromised = readPgOutcomeSessionCompromise(client);
		lockedConvergeClients.delete(client);
		if (locked && !compromised) {
			try {
				if (!(await releasePgLedgerSessionLock(client, schemaHome(schema))))
					destroyReason = 'converge could not confirm ledger lock release';
			} catch {
				destroyReason = 'converge could not confirm ledger lock release';
			}
		}
		if (applicationStepCallbackRan && destroyReason === undefined)
			destroyReason =
				'converge application step callback may have changed session state';
		releasePgCheckout(
			client,
			compromised ??
				new Error(destroyReason ?? 'converge discarded its migration client'),
		);
	}
}
