import { randomBytes } from 'node:crypto';
import type { DeclarationSet, LedgerAddress, LedgerHome } from '@dbsp/types';
import type {
	LedgerIdentity,
	LedgerMarkerState,
	ReinitializePreflightAdoptionCandidate,
	ReinitializePreflightFailureStep,
	ReinitializePreflightRefusalCode,
	ReinitializePreflightReport,
	ReinitializePreflightScopeReport,
} from '@dbsp/types/internal';
import { endPgCheckout, watchPgCheckout } from '../pool-checkout.js';
import { validateIdentifier } from '../validate.js';
import {
	DBSP_LEDGER_EVENT_TABLE,
	DBSP_LEDGER_IDENTITY_TABLE,
	DBSP_LEDGER_MARKER_TABLE,
	DBSP_LEDGER_TABLES,
	DBSP_META_SCHEMA,
	DBSP_TRANSITION_AUTHORIZATION_TABLE,
	DBSP_TRANSITION_JOURNAL_TABLE,
	DBSP_TRANSITION_RUN_PLAN_TABLE,
	DBSP_TRANSITION_RUN_TABLE,
	isDbspLedgerInfrastructureTable,
} from './constants.js';
import {
	assertPgDatabaseWritable,
	isPgDatabaseReadOnlyError,
} from './database-writability.js';
import {
	renderCreateTransitionAuthorizationTableSql,
	renderCreateTransitionJournalTableSql,
	renderCreateTransitionRunPlanTableSql,
	renderCreateTransitionRunTableSql,
	type TransitionJournalQueryable,
	verifyTransitionJournalShape,
} from './journal.js';
import {
	acquirePgLedgerLocks,
	ensureDbspMetaLedger,
	ensurePgLedger,
	PG_LEDGER_SHAPE_VERSION,
	readPgLedgerReservationsForPairInHomes,
	recordPgLedgerIdentity,
	validatePgLedgerPhysicalShape,
	writePgLedgerShapeMarker,
} from './ledger.js';
import { isDeadPgConnectionError } from './lessor.js';

export type ReinitializePreflightCheckpoint =
	| 'archive'
	| 'create'
	| 'grants'
	| 'journal-create'
	| 'marker'
	| 'output';

/** Test-only callers can observe real engine progress without changing production flow. */
export type ReinitializePreflightObserver = (
	checkpoint: ReinitializePreflightCheckpoint,
	ledger?: LedgerHome,
) => Promise<void>;

export interface PgReinitializePreflightClient
	extends TransitionJournalQueryable {
	release?(error?: unknown): void;
}

export interface PgReinitializePreflightPool {
	connect(): Promise<PgReinitializePreflightClient>;
}

function isConfirmedPgServerError(error: unknown): boolean {
	if (
		error == null ||
		(typeof error !== 'object' && typeof error !== 'function')
	)
		return false;
	const code = (error as { readonly code?: unknown }).code;
	return (
		typeof code === 'string' &&
		/^[0-9A-Z]{5}$/u.test(code) &&
		!isDeadPgConnectionError(error)
	);
}

function releasePreflightClient(
	client: PgReinitializePreflightClient,
	failed: boolean,
	failure: unknown,
	rollbackFailed: boolean,
	discardClient = false,
): void {
	const lost = endPgCheckout(client);
	client.release?.(
		!failed ||
			(!rollbackFailed &&
				(isConfirmedPgServerError(failure) ||
					isPgDatabaseReadOnlyError(failure)))
			? discardClient
				? new Error('converge discarded its initialization preflight client')
				: lost
			: failure instanceof Error
				? failure
				: new Error(String(failure)),
	);
}

export interface PgReinitializePreflightOptions {
	readonly pool: PgReinitializePreflightPool;
	/** Schema names only. `dbsp_meta` is always added as the database ledger. */
	readonly schemas: readonly string[];
	readonly declarations: DeclarationSet;
	readonly writeAdoptionFile: (
		report: ReinitializePreflightReport,
	) => Promise<void>;
	readonly observer?: ReinitializePreflightObserver;
}

/** Internal converge entry: it retains preflight's database effects but has no output side effect. */
export interface PgMigrateInitializationPreflightOptions {
	readonly pool: PgReinitializePreflightPool;
	readonly schema: string;
	readonly pristineRelationNames?: readonly string[];
}

type ReinitializePreflightScopeOptions = Pick<
	PgReinitializePreflightOptions,
	'pool' | 'schemas' | 'observer'
>;

type ReinitializePreflightOutput = Pick<
	PgReinitializePreflightOptions,
	'declarations' | 'writeAdoptionFile'
>;

type ConvergeInitializationRefusalCode =
	| ReinitializePreflightRefusalCode
	| 'pristine-live-relations';

type ConvergeInitializationScopeReport =
	| ReinitializePreflightScopeReport
	| {
			readonly ledger: LedgerHome;
			readonly outcome: 'failed';
			readonly marker: LedgerMarkerState;
			readonly refusal: {
				readonly code: ConvergeInitializationRefusalCode;
				readonly detail: string;
			};
			readonly reason: {
				readonly step: ReinitializePreflightFailureStep;
				readonly message: string;
			};
	  };

interface ConvergeInitializationScopeOnlyReport {
	readonly scopes: readonly ConvergeInitializationScopeReport[];
}

interface ConvergeInitializationAdmissionRefusal {
	readonly code: 'pristine-live-relations';
	readonly detail: string;
}

type LineageMismatchPolicy = 'archive' | 'refuse';

type BeforeFirstWrite = (
	client: PgReinitializePreflightClient,
	home: LedgerHome,
) => Promise<ConvergeInitializationAdmissionRefusal | undefined>;

const LEDGER_TABLES = DBSP_LEDGER_TABLES;
const TRANSITION_JOURNAL_TABLES = [
	DBSP_TRANSITION_RUN_TABLE,
	DBSP_TRANSITION_RUN_PLAN_TABLE,
	DBSP_TRANSITION_JOURNAL_TABLE,
	DBSP_TRANSITION_AUTHORIZATION_TABLE,
] as const;

/** Bound every PostgreSQL object-lock wait made by one preflight scope. */
export const REINITIALIZE_PREFLIGHT_LOCK_TIMEOUT_SQL =
	"SET LOCAL lock_timeout = '5s'";

function quoteIdent(value: string, type: 'schema' | 'table'): string {
	validateIdentifier(value, type);
	return `"${value.replaceAll('"', '""')}"`;
}

function schemaFor(home: LedgerHome): string {
	if (home.scope === 'database') return DBSP_META_SCHEMA;
	if (!home.schema)
		throw new Error('schema ledger target is missing its schema');
	return home.schema;
}

function qualified(home: LedgerHome, table: string): string {
	return `${quoteIdent(schemaFor(home), 'schema')}.${quoteIdent(table, 'table')}`;
}

/**
 * Creation-time ownership and ACLs. Existing current ledgers are only
 * validated, never silently repaired, so a widened grant remains a refusal.
 */
export function renderReinitializePreflightCreationGrantSql(
	home: LedgerHome,
): readonly string[] {
	return [
		...(home.scope === 'database'
			? [
					`ALTER SCHEMA ${quoteIdent(DBSP_META_SCHEMA, 'schema')} OWNER TO CURRENT_USER`,
					`REVOKE ALL ON SCHEMA ${quoteIdent(DBSP_META_SCHEMA, 'schema')} FROM PUBLIC`,
				]
			: []),
		...LEDGER_TABLES.flatMap((table) => [
			`ALTER TABLE ${qualified(home, table)} OWNER TO CURRENT_USER`,
			`REVOKE ALL ON TABLE ${qualified(home, table)} FROM PUBLIC`,
		]),
	];
}

function renderTransitionJournalCreationGrantSql(): readonly string[] {
	return TRANSITION_JOURNAL_TABLES.flatMap((table) => [
		`ALTER TABLE ${qualified({ scope: 'database' }, table)} OWNER TO CURRENT_USER`,
		`REVOKE ALL ON TABLE ${qualified({ scope: 'database' }, table)} FROM PUBLIC`,
	]);
}

function homesFor(schemas: readonly string[]): readonly LedgerHome[] {
	const names = [...new Set(schemas)].sort();
	for (const name of names) validateIdentifier(name, 'schema');
	return [
		{ scope: 'database' },
		...names.map((schema) => ({ scope: 'schema' as const, schema })),
	];
}

function errorDetail(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * These SQLSTATEs mean that this deployment role cannot inspect the requested
 * scope. They are not evidence that an existing marker is malformed.
 */
const SCOPE_ACCESS_DENIED_SQLSTATES = new Set([
	'42501', // insufficient_privilege
	'3F000', // invalid_schema_name
]);

function pgErrorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null || !('code' in error))
		return undefined;
	const code = error.code;
	return typeof code === 'string' ? code : undefined;
}

/** Classifies server errors only by SQLSTATE, never by their message text. */
export function isPgReinitializeScopeAccessDenied(error: unknown): boolean {
	return SCOPE_ACCESS_DENIED_SQLSTATES.has(pgErrorCode(error) ?? '');
}

function markerRefusal(marker: LedgerMarkerState): string {
	switch (marker.kind) {
		case 'older':
			return `reinitialize-preflight refuses older marker version ${marker.version}`;
		case 'future':
			return `reinitialize-preflight refuses future marker version ${marker.version}`;
		case 'mixed':
			return `reinitialize-preflight refuses mixed marker versions ${marker.versions.join(', ')}`;
		case 'unreadable':
			return `reinitialize-preflight refuses unreadable marker: ${marker.reason}`;
		default:
			return 'reinitialize-preflight marker refusal';
	}
}

export function classifyPgLedgerMarker(
	versions: readonly number[] | undefined,
	readError?: unknown,
): LedgerMarkerState {
	if (readError !== undefined)
		return { kind: 'unreadable', reason: errorDetail(readError) };
	if (versions === undefined) return { kind: 'absent' };
	const distinct = [...new Set(versions)].sort((left, right) => left - right);
	if (distinct.length !== 1) return { kind: 'mixed', versions: distinct };
	const version = distinct[0];
	if (version === undefined) return { kind: 'mixed', versions: distinct };
	if (version === PG_LEDGER_SHAPE_VERSION) return { kind: 'current' };
	return version < PG_LEDGER_SHAPE_VERSION
		? { kind: 'older', version }
		: { kind: 'future', version };
}

/**
 * Read exactly one ledger shape marker without creating or repairing anything.
 * Ordinary command surfaces use this to refuse a non-current mutating scope;
 * inspect deliberately reports the returned value instead.
 */
export async function readPgLedgerMarker(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<LedgerMarkerState> {
	const marker = await executor.query('SELECT to_regclass($1) AS relation', [
		qualified(home, DBSP_LEDGER_MARKER_TABLE),
	]);
	if (
		marker.rows[0]?.relation !== null &&
		marker.rows[0]?.relation !== undefined
	) {
		const rows = await executor.query(
			`SELECT version FROM ${qualified(home, DBSP_LEDGER_MARKER_TABLE)} ORDER BY version`,
		);
		const versions = rows.rows.map((row) => Number(row.version));
		if (versions.some((version) => !Number.isInteger(version))) {
			return {
				kind: 'unreadable',
				reason: 'marker version is not an integer',
			};
		}
		return classifyPgLedgerMarker(versions);
	}
	return classifyPgLedgerMarker(undefined);
}

export interface ReinitializePreflightScopeInspection {
	readonly home: LedgerHome;
	readonly marker: LedgerMarkerState;
	readonly identity?: LedgerIdentity;
	/** An inspection-time SQLSTATE access denial for this scope only. */
	readonly accessFailure?: string;
}

/**
 * Ordinary mutating commands consume this read-only admission result.  It
 * intentionally delegates equality to the preflight's recorded-vs-live
 * comparison, keeping that pair as the only ledger lineage comparison.
 */
export type PgLedgerScopeCurrency =
	| { readonly kind: 'absent'; readonly marker: LedgerMarkerState }
	| { readonly kind: 'current'; readonly marker: LedgerMarkerState }
	| {
			readonly kind: 'not-current';
			readonly marker: LedgerMarkerState;
			readonly reason: 'marker' | 'lineage';
	  };

async function readIdentity(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<LedgerIdentity> {
	const result = await executor.query(
		`SELECT cluster_system_identifier, database_oid, namespace_oid FROM ${qualified(home, DBSP_LEDGER_IDENTITY_TABLE)} WHERE id = true`,
	);
	if (result.rows.length !== 1)
		throw new Error('ledger identity is missing or ambiguous');
	const row = result.rows[0] ?? {};
	if (
		typeof row.cluster_system_identifier !== 'string' ||
		typeof row.database_oid !== 'string' ||
		(row.namespace_oid !== null && typeof row.namespace_oid !== 'string')
	)
		throw new Error('ledger identity is unreadable');
	return {
		clusterSystemIdentifier: row.cluster_system_identifier,
		databaseOid: row.database_oid,
		...(row.namespace_oid === null ? {} : { namespaceOid: row.namespace_oid }),
	};
}

async function readLiveIdentity(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<LedgerIdentity> {
	const result = await executor.query(
		`SELECT (pg_catalog.pg_control_system()).system_identifier::text AS cluster_system_identifier, d.oid::text AS database_oid, n.oid::text AS namespace_oid FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_namespace n WHERE d.datname = pg_catalog.current_database() AND n.nspname = $1`,
		[schemaFor(home)],
	);
	const row = result.rows[0] ?? {};
	if (
		typeof row.cluster_system_identifier !== 'string' ||
		typeof row.database_oid !== 'string' ||
		typeof row.namespace_oid !== 'string'
	)
		throw new Error(
			`live identity for scope ${schemaFor(home)} could not be read`,
		);
	return {
		clusterSystemIdentifier: row.cluster_system_identifier,
		databaseOid: row.database_oid,
		namespaceOid: row.namespace_oid,
	};
}

function sameIdentity(left: LedgerIdentity, right: LedgerIdentity): boolean {
	return (
		left.clusterSystemIdentifier === right.clusterSystemIdentifier &&
		left.databaseOid === right.databaseOid &&
		left.namespaceOid === right.namespaceOid
	);
}

export async function readPgLedgerScopeCurrency(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<PgLedgerScopeCurrency> {
	const marker = await readPgLedgerMarker(executor, home);
	if (marker.kind === 'absent') return { kind: 'absent', marker };
	if (marker.kind !== 'current')
		return { kind: 'not-current', marker, reason: 'marker' };
	const recorded = await readIdentity(executor, home);
	const live = await readLiveIdentity(executor, home);
	return sameIdentity(recorded, live)
		? { kind: 'current', marker }
		: { kind: 'not-current', marker, reason: 'lineage' };
}

/**
 * Pair recovery reads only homes already selected by the durable run.  A
 * same-named user table in another schema is never discovery evidence for a
 * pair; callers must first establish the finite candidate homes from reviewed
 * material and then each home is admitted here.
 */
export async function readVerifiedPgLedgerReservationsForPair(
	executor: TransitionJournalQueryable,
	pairId: string,
	homes: readonly LedgerHome[],
) {
	for (const home of homes) {
		const currency = await readPgLedgerScopeCurrency(executor, home);
		if (currency.kind !== 'current')
			throw new Error(
				`reservation table in ${schemaFor(home)} is not a current ledger`,
			);
		await validatePgLedgerPhysicalShape(executor, home);
	}
	return readPgLedgerReservationsForPairInHomes(executor, pairId, homes);
}

async function inspectScope(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<ReinitializePreflightScopeInspection> {
	try {
		const marker = await readPgLedgerMarker(executor, home);
		if (marker.kind !== 'current') return { home, marker };
		return { home, marker, identity: await readIdentity(executor, home) };
	} catch (error) {
		if (isPgReinitializeScopeAccessDenied(error)) {
			return {
				home,
				// No marker fact was observed. `absent` is the non-refusal marker
				// state; accessFailure retains the actual inspection result.
				marker: { kind: 'absent' },
				accessFailure: errorDetail(error),
			};
		}
		return {
			home,
			marker: { kind: 'unreadable', reason: errorDetail(error) },
		};
	}
}

/**
 * A relation bearing a ledger table name is not proof of a ledger. Capture
 * that fact before CREATE ... IF NOT EXISTS so a pre-existing foreign or
 * partial ledger cannot be silently completed and admitted as ours.
 */
async function hasPreexistingLedgerRelations(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<boolean> {
	const result = await executor.query(
		`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[])) AS present`,
		[schemaFor(home), DBSP_LEDGER_TABLES],
	);
	return result.rows[0]?.present === true;
}

function inspectionAccessFailure(
	inspection: ReinitializePreflightScopeInspection,
): ReinitializePreflightScopeReport | undefined {
	if (inspection.accessFailure === undefined) return undefined;
	return refusal(
		inspection.home,
		inspection.marker,
		'reinitialize-preflight-failed',
		inspection.accessFailure,
		'marker',
	);
}

async function validateOwnershipAndGrants(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<void> {
	const currentUser = await executor.query('SELECT current_user AS role');
	const role = currentUser.rows[0]?.role;
	if (typeof role !== 'string')
		throw new Error('current_user could not be read');
	const objects = await executor.query(
		`SELECT c.relname, pg_catalog.pg_get_userbyid(c.relowner) AS owner, EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl WHERE acl.grantee = 0 OR acl.grantee <> c.relowner) AS widened FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
		[schemaFor(home), LEDGER_TABLES],
	);
	if (objects.rows.length !== LEDGER_TABLES.length)
		throw new Error(
			'ledger ownership could not be validated because a ledger table is missing',
		);
	for (const object of objects.rows) {
		if (object.owner !== role)
			throw new Error(
				`ledger ${String(object.relname)} is owned by ${String(object.owner)}, not deployment role ${role}`,
			);
		if (object.widened === true)
			throw new Error(`ledger ${String(object.relname)} has widened grants`);
	}
	if (home.scope === 'database')
		await validateDbspMetaSchemaOwnershipAndGrants(executor, role, true);
}

/** Validates a pre-existing dbsp_meta before any CREATE ... IF NOT EXISTS. */
async function validateDbspMetaSchemaOwnershipAndGrants(
	executor: TransitionJournalQueryable,
	role?: string,
	required = false,
): Promise<void> {
	const meta = await executor.query(
		`SELECT pg_catalog.pg_get_userbyid(n.nspowner) AS owner, EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) acl WHERE acl.grantee = 0 OR acl.grantee <> n.nspowner) AS widened FROM pg_catalog.pg_namespace n WHERE n.nspname = $1`,
		[DBSP_META_SCHEMA],
	);
	const row = meta.rows[0];
	if (!row) {
		if (required)
			throw new Error(
				'dbsp_meta ownership could not be validated because the schema is missing',
			);
		return;
	}
	const currentRole =
		role ?? (await executor.query('SELECT current_user AS role')).rows[0]?.role;
	if (typeof currentRole !== 'string')
		throw new Error('current_user could not be read');
	if (row.owner !== currentRole)
		throw new Error(
			`dbsp_meta is owned by ${String(row.owner)}, not deployment role ${currentRole}`,
		);
	if (row.widened === true) throw new Error('dbsp_meta has widened grants');
}

/**
 * The transition journal is database-global, unlike schema-scoped ledgers.
 * Keep its ownership list separate from the ledger's fixed four-table list.
 */
async function validateTransitionJournalOwnershipAndGrants(
	executor: TransitionJournalQueryable,
	checkGrants = true,
): Promise<void> {
	const currentUser = await executor.query('SELECT current_user AS role');
	const role = currentUser.rows[0]?.role;
	if (typeof role !== 'string')
		throw new Error('current_user could not be read');
	const grantChecks = checkGrants
		? `, EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) acl WHERE acl.grantee = 0 OR acl.grantee <> c.relowner) AS widened, EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND (acl.grantee = 0 OR acl.grantee <> c.relowner)) AS column_widened`
		: '';
	const objects = await executor.query(
		`SELECT c.relname, pg_catalog.pg_get_userbyid(c.relowner) AS owner${grantChecks} FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) ORDER BY c.relname`,
		[DBSP_META_SCHEMA, TRANSITION_JOURNAL_TABLES],
	);
	if (objects.rows.length !== TRANSITION_JOURNAL_TABLES.length) {
		const found = new Set(
			objects.rows
				.map((object) => object.relname)
				.filter((name): name is string => typeof name === 'string'),
		);
		const missing = TRANSITION_JOURNAL_TABLES.find(
			(table) => !found.has(table),
		);
		throw new Error(
			`transition journal table ${missing ?? 'unknown'} ownership could not be validated because it is missing`,
		);
	}
	for (const object of objects.rows) {
		if (object.owner !== role)
			throw new Error(
				`transition journal table ${String(object.relname)} is owned by ${String(object.owner)}, not deployment role ${role}`,
			);
		if (object.column_widened === true)
			throw new Error(
				`transition journal table ${String(object.relname)} has widened grants on a column`,
			);
		if (object.widened === true)
			throw new Error(
				`transition journal table ${String(object.relname)} has widened grants`,
			);
	}
}

/**
 * Refuses partial or drifted existing journals before the ledger path can make
 * a change. A false return means all four relations were absent.
 */
async function validatePreexistingTransitionJournal(
	executor: TransitionJournalQueryable,
): Promise<boolean> {
	const relations = await executor.query(
		`SELECT c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) ORDER BY c.relname`,
		[DBSP_META_SCHEMA, TRANSITION_JOURNAL_TABLES],
	);
	if (relations.rows.length === 0) return false;
	const found = new Set(
		relations.rows
			.map((relation) => relation.relname)
			.filter((name): name is string => typeof name === 'string'),
	);
	const missing = TRANSITION_JOURNAL_TABLES.find((table) => !found.has(table));
	if (missing)
		throw new Error(
			`transition journal table ${missing} is missing from a partial journal family`,
		);
	await verifyTransitionJournalShape(executor);
	return true;
}

/**
 * Creates an absent family exclusively, then revalidates its owner, shape, and
 * ACL. The exclusive CREATEs refuse a raced-in partial family; revalidation
 * verifies the family that this transaction created before and after grants.
 */
async function createAndValidateTransitionJournal(
	executor: TransitionJournalQueryable,
	observer: ReinitializePreflightObserver | undefined,
	home: LedgerHome,
	setFailureStep: (step: ReinitializePreflightFailureStep) => void,
): Promise<void> {
	setFailureStep('create');
	await checkpoint(observer, 'journal-create', home);
	await executor.query(renderCreateTransitionRunTableSql(true));
	await executor.query(renderCreateTransitionRunPlanTableSql(true));
	await executor.query(renderCreateTransitionJournalTableSql(true));
	await executor.query(renderCreateTransitionAuthorizationTableSql(true));
	// Revalidate the family that this transaction exclusively created before
	// ALTER/REVOKE. ACLs are deliberately deferred: CREATE inherits default
	// privileges, which the following REVOKE is responsible for removing.
	if (!(await validatePreexistingTransitionJournal(executor)))
		throw new Error(
			'transition journal creation did not create its table family',
		);
	await validateTransitionJournalOwnershipAndGrants(executor, false);
	setFailureStep('creation-grants');
	for (const sql of renderTransitionJournalCreationGrantSql())
		await executor.query(sql);
	setFailureStep('ownership-grants');
	if (!(await validatePreexistingTransitionJournal(executor)))
		throw new Error(
			'transition journal creation did not create its table family',
		);
	await validateTransitionJournalOwnershipAndGrants(executor);
}

async function establishCreationOwnershipAndGrants(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<void> {
	for (const sql of renderReinitializePreflightCreationGrantSql(home))
		await executor.query(sql);
}

function archivedObjectName(name: string, suffix: string): string {
	const postfix = `_archive_${suffix}`;
	return `${name.slice(0, 63 - postfix.length)}${postfix}`;
}

async function archiveTableIndexes(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
	table: string,
	suffix: string,
): Promise<void> {
	const indexes = await executor.query(
		`SELECT index_class.relname AS name FROM pg_catalog.pg_index index_definition JOIN pg_catalog.pg_class table_class ON table_class.oid = index_definition.indrelid JOIN pg_catalog.pg_class index_class ON index_class.oid = index_definition.indexrelid WHERE table_class.oid = pg_catalog.to_regclass($1) ORDER BY index_class.relname`,
		[qualified(home, table)],
	);
	for (const row of indexes.rows) {
		if (typeof row.name !== 'string')
			throw new Error(`archived ledger index name is unreadable for ${table}`);
		await executor.query(
			`ALTER INDEX ${qualified(home, row.name)} RENAME TO ${quoteIdent(archivedObjectName(row.name, suffix), 'table')}`,
		);
	}
}

async function archiveMismatchedLedger(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<void> {
	const suffix = randomBytes(6).toString('hex');
	const archived: string[] = [];
	for (const table of LEDGER_TABLES) {
		const archive = `${table}_archive_${suffix}`;
		await executor.query(
			`ALTER TABLE ${qualified(home, table)} RENAME TO ${quoteIdent(archive, 'table')}`,
		);
		// PostgreSQL preserves an index name when its table is renamed. The fresh
		// ledger uses deterministic primary/unique/index names, so keep every
		// archived backing index as provenance under a distinct name as well.
		await archiveTableIndexes(executor, home, archive, suffix);
		archived.push(archive);
	}
	const schema = quoteIdent(schemaFor(home), 'schema');
	await executor.query(
		`CREATE OR REPLACE FUNCTION ${schema}."dbsp_ledger_reject_archive_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'dbsp archived ledger is read-only'; END; $$`,
	);
	for (const table of archived) {
		await revokeArchivedTablePrivileges(executor, home, table);
		await executor.query(
			`CREATE TRIGGER "dbsp_ledger_archive_immutable_rows" BEFORE INSERT OR UPDATE OR DELETE ON ${qualified(home, table)} FOR EACH ROW EXECUTE FUNCTION ${schema}."dbsp_ledger_reject_archive_mutation"()`,
		);
		await executor.query(
			`CREATE TRIGGER "dbsp_ledger_archive_immutable_truncate" BEFORE TRUNCATE ON ${qualified(home, table)} FOR EACH STATEMENT EXECUTE FUNCTION ${schema}."dbsp_ledger_reject_archive_mutation"()`,
		);
	}
}

function quoteRole(role: string): string {
	return `"${role.replaceAll('"', '""')}"`;
}

/** Remove PUBLIC and every explicit grantee before archived provenance remains. */
async function revokeArchivedTablePrivileges(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
	table: string,
): Promise<void> {
	const grantees = await executor.query(
		`SELECT DISTINCT role.rolname AS role FROM pg_catalog.pg_class relation CROSS JOIN LATERAL pg_catalog.aclexplode(relation.relacl) acl JOIN pg_catalog.pg_roles role ON role.oid = acl.grantee WHERE relation.oid = pg_catalog.to_regclass($1) AND acl.grantee <> 0 ORDER BY role`,
		[qualified(home, table)],
	);
	await executor.query(
		`REVOKE ALL ON TABLE ${qualified(home, table)} FROM PUBLIC`,
	);
	for (const grant of grantees.rows) {
		if (typeof grant.role !== 'string')
			throw new Error(`archived ledger grantee is unreadable for ${table}`);
		await executor.query(
			`REVOKE ALL ON TABLE ${qualified(home, table)} FROM ${quoteRole(grant.role)}`,
		);
	}
}

function refusal(
	home: LedgerHome,
	marker: LedgerMarkerState,
	code: ReinitializePreflightRefusalCode,
	detail: string,
	step: ReinitializePreflightFailureStep,
): ReinitializePreflightScopeReport {
	return {
		ledger: home,
		outcome: 'failed',
		marker,
		refusal: { code, detail },
		reason: { step, message: detail },
	};
}

function convergeInitializationRefusal(
	home: LedgerHome,
	marker: LedgerMarkerState,
	refusal: ConvergeInitializationAdmissionRefusal,
	step: ReinitializePreflightFailureStep,
): ConvergeInitializationScopeReport {
	return {
		ledger: home,
		outcome: 'failed',
		marker,
		refusal,
		reason: { step, message: refusal.detail },
	};
}

function publicScopeReport(
	report: ConvergeInitializationScopeReport,
): ReinitializePreflightScopeReport {
	if (report.outcome !== 'failed') return report;
	const { refusal: scopeRefusal } = report;
	if (!scopeRefusal)
		return {
			ledger: report.ledger,
			outcome: 'failed',
			marker: report.marker,
			reason: report.reason,
		};
	if (scopeRefusal.code !== 'pristine-live-relations')
		return {
			...report,
			refusal: {
				code: scopeRefusal.code,
				detail: scopeRefusal.detail,
			},
		};
	return {
		...report,
		refusal: {
			code: 'reinitialize-preflight-failed',
			detail: scopeRefusal.detail,
		},
	};
}

async function processInternalPreflightScopes(
	inspections: readonly ReinitializePreflightScopeInspection[],
	process: (
		inspection: ReinitializePreflightScopeInspection,
	) => Promise<ConvergeInitializationScopeReport>,
): Promise<readonly ConvergeInitializationScopeReport[]> {
	return processReinitializePreflightScopes(inspections, async (inspection) =>
		publicScopeReport(await process(inspection)),
	);
}

function failureCode(detail: string): ReinitializePreflightRefusalCode {
	if (detail.includes('widened grants')) return 'reinitialize-preflight-grants';
	if (detail.includes('owned by') || detail.includes('ownership'))
		return 'reinitialize-preflight-ownership';
	return 'reinitialize-preflight-failed';
}

async function checkpoint(
	observer: ReinitializePreflightObserver | undefined,
	point: ReinitializePreflightCheckpoint,
	home?: LedgerHome,
): Promise<void> {
	if (observer) await observer(point, home);
}

async function processScope(
	pool: PgReinitializePreflightPool,
	inspection: ReinitializePreflightScopeInspection,
	observer: ReinitializePreflightObserver | undefined,
	beforeFirstWrite?: BeforeFirstWrite,
	lineageMismatchPolicy: LineageMismatchPolicy = 'archive',
	discardClient = false,
): Promise<ConvergeInitializationScopeReport> {
	const client = watchPgCheckout(await pool.connect());
	let begun = false;
	let failed = false;
	let releaseFailure: unknown;
	let rollbackFailed = false;
	let failureStep: ReinitializePreflightFailureStep = 'advisory-lock';
	try {
		await client.query('BEGIN');
		begun = true;
		await assertPgDatabaseWritable(client);
		await client.query(REINITIALIZE_PREFLIGHT_LOCK_TIMEOUT_SQL);
		const lock = await acquirePgLedgerLocks(client, [inspection.home]);
		if (lock.kind !== 'acquired') {
			await client.query('ROLLBACK');
			begun = false;
			return refusal(
				inspection.home,
				inspection.marker,
				'reinitialize-preflight-advisory-lock',
				lock.kind === 'busy'
					? `reinitialize-preflight could not acquire advisory lock for ${schemaFor(lock.ledger)}`
					: `reinitialize-preflight advisory lock error for ${schemaFor(lock.ledger)}: ${errorDetail(lock.error)}`,
				'advisory-lock',
			);
		}
		failureStep = 'identity';
		const current = await inspectScope(client, inspection.home);
		if (
			current.marker.kind === 'older' ||
			current.marker.kind === 'future' ||
			current.marker.kind === 'mixed' ||
			current.marker.kind === 'unreadable'
		) {
			await client.query('ROLLBACK');
			begun = false;
			return refusal(
				current.home,
				current.marker,
				'reinitialize-preflight-marker-not-current',
				markerRefusal(current.marker),
				'marker',
			);
		}
		if (beforeFirstWrite && current.marker.kind === 'absent') {
			failureStep = 'create';
			const admissionRefusal = await beforeFirstWrite(client, current.home);
			if (admissionRefusal) {
				await client.query('ROLLBACK');
				begun = false;
				return convergeInitializationRefusal(
					current.home,
					current.marker,
					admissionRefusal,
					failureStep,
				);
			}
		}
		const preexistingLedger =
			current.marker.kind !== 'current' &&
			(await hasPreexistingLedgerRelations(client, current.home));
		// Journal history is database-scoped. Admit any pre-existing family before
		// ledger creation so a partial, foreign-owned, or drifted family cannot be
		// silently completed. Schema-scoped homes never touch these relations.
		failureStep = 'ownership-grants';
		if (current.home.scope === 'database')
			await validateDbspMetaSchemaOwnershipAndGrants(client);
		failureStep = 'create';
		const preexistingTransitionJournal =
			current.home.scope === 'database'
				? await validatePreexistingTransitionJournal(client)
				: false;
		if (preexistingTransitionJournal) {
			failureStep = 'ownership-grants';
			await validateTransitionJournalOwnershipAndGrants(client);
		}
		let initializedTransitionJournal = false;
		// A fresh database ledger has no dbsp_meta namespace yet, so bootstrap it
		// before reading that namespace's live OID. The marker remains deferred.
		let initializedDatabaseLedger = false;
		if (
			current.home.scope === 'database' &&
			current.marker.kind !== 'current' &&
			!preexistingLedger
		) {
			failureStep = 'create';
			await ensureDbspMetaLedger(client, { writeMarker: false });
			initializedDatabaseLedger = true;
		}
		const live = await readLiveIdentity(client, current.home);
		if (current.marker.kind === 'current') {
			if (current.identity && sameIdentity(current.identity, live)) {
				failureStep = 'create';
				await validatePgLedgerPhysicalShape(client, current.home);
				failureStep = 'ownership-grants';
				await validateOwnershipAndGrants(client, current.home);
				if (
					current.home.scope === 'database' &&
					!preexistingTransitionJournal
				) {
					failureStep = 'create';
					await createAndValidateTransitionJournal(
						client,
						observer,
						current.home,
						(step) => {
							failureStep = step;
						},
					);
					initializedTransitionJournal = true;
				}
				await client.query('COMMIT');
				begun = false;
				return {
					ledger: current.home,
					outcome: initializedTransitionJournal ? 'current' : 'unchanged',
					marker: current.marker,
				};
			}
			if (lineageMismatchPolicy === 'refuse') {
				await client.query('ROLLBACK');
				begun = false;
				return refusal(
					current.home,
					current.marker,
					'reinitialize-preflight-lineage',
					`reinitialize-preflight refuses ledger lineage mismatch for ${schemaFor(current.home)}`,
					'identity',
				);
			}
			// A lineage mismatch remains a current ledger only after the same
			// physical-shape and ownership admission checks as the unchanged path.
			// Otherwise a counterfeit would be renamed into the archive.
			failureStep = 'create';
			await validatePgLedgerPhysicalShape(client, current.home);
			failureStep = 'ownership-grants';
			await validateOwnershipAndGrants(client, current.home);
			failureStep = 'archive';
			await archiveMismatchedLedger(client, current.home);
			await checkpoint(observer, 'archive', current.home);
		}
		if (preexistingLedger) {
			// The tables existed before this preflight. Their catalog shape and
			// lineage must be proved before CREATE ... IF NOT EXISTS can touch
			// them. A ledger created above in this transaction is intentionally
			// not subject to this admission path: this preflight writes its
			// identity as part of initialization below.
			failureStep = 'create';
			await validatePgLedgerPhysicalShape(client, current.home);
			failureStep = 'identity';
			const recorded = await readIdentity(client, current.home);
			if (!sameIdentity(recorded, live))
				throw new Error(
					`pre-existing ledger identity does not match ${schemaFor(current.home)}`,
				);
		}
		failureStep = 'create';
		if (!initializedDatabaseLedger && current.home.scope === 'database')
			await ensureDbspMetaLedger(client, { writeMarker: false });
		else if (!initializedDatabaseLedger)
			await ensurePgLedger(client, current.home, { writeMarker: false });
		if (current.home.scope === 'database' && !preexistingTransitionJournal) {
			await createAndValidateTransitionJournal(
				client,
				observer,
				current.home,
				(step) => {
					failureStep = step;
				},
			);
		}
		failureStep = 'record-identity';
		await recordPgLedgerIdentity(client, current.home, live);
		await checkpoint(observer, 'create', current.home);
		failureStep = 'creation-grants';
		await establishCreationOwnershipAndGrants(client, current.home);
		failureStep = 'ownership-grants';
		await validateOwnershipAndGrants(client, current.home);
		await checkpoint(observer, 'grants', current.home);
		failureStep = 'write-marker';
		await writePgLedgerShapeMarker(client, current.home);
		await checkpoint(observer, 'marker', current.home);
		await client.query('COMMIT');
		begun = false;
		return { ledger: current.home, outcome: 'current', marker: current.marker };
	} catch (error) {
		failed = true;
		releaseFailure = error;
		if (begun) {
			try {
				await client.query('ROLLBACK');
			} catch (rollbackError) {
				rollbackFailed = true;
				releaseFailure = rollbackError;
				// The original PostgreSQL denial remains the useful report detail.
			}
		}
		return refusal(
			inspection.home,
			inspection.marker,
			isPgDatabaseReadOnlyError(error)
				? 'database-read-only'
				: failureCode(errorDetail(error)),
			errorDetail(error),
			failureStep,
		);
	} finally {
		releasePreflightClient(
			client,
			failed,
			releaseFailure,
			rollbackFailed,
			discardClient,
		);
	}
}

async function refuseNonPristineRelations(
	client: PgReinitializePreflightClient,
	home: LedgerHome,
	names: readonly string[],
): Promise<ConvergeInitializationAdmissionRefusal | undefined> {
	if (home.scope !== 'schema' || names.length === 0) return undefined;
	const relations = await client.query(
		`SELECT relation.relname AS name FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) AND relation.relkind IN ('r', 'p', 'f', 'S') ORDER BY relation.relname`,
		[home.schema, names],
	);
	const found = relations.rows
		.map((row) => row.name)
		.filter((name): name is string => typeof name === 'string');
	if (found.length > 0)
		return {
			code: 'pristine-live-relations',
			detail: `converge pristine initialization refuses declared live relation${found.length === 1 ? '' : 's'} ${found.join(', ')}`,
		};
	return undefined;
}

function runPgReinitializePreflightInternal(
	options: ReinitializePreflightScopeOptions,
	output: ReinitializePreflightOutput,
): Promise<ReinitializePreflightReport>;
function runPgReinitializePreflightInternal(
	options: ReinitializePreflightScopeOptions,
	output: undefined,
	beforeFirstWrite?: BeforeFirstWrite,
	lineageMismatchPolicy?: LineageMismatchPolicy,
	processScopes?: (
		inspections: readonly ReinitializePreflightScopeInspection[],
		process: (
			inspection: ReinitializePreflightScopeInspection,
		) => Promise<ConvergeInitializationScopeReport>,
	) => Promise<readonly ConvergeInitializationScopeReport[]>,
): Promise<ConvergeInitializationScopeOnlyReport>;
async function runPgReinitializePreflightInternal(
	options: ReinitializePreflightScopeOptions,
	output: ReinitializePreflightOutput | undefined,
	beforeFirstWrite?: BeforeFirstWrite,
	lineageMismatchPolicy: LineageMismatchPolicy = 'archive',
	processScopes: (
		inspections: readonly ReinitializePreflightScopeInspection[],
		process: (
			inspection: ReinitializePreflightScopeInspection,
		) => Promise<ConvergeInitializationScopeReport>,
	) => Promise<
		readonly ConvergeInitializationScopeReport[]
	> = processInternalPreflightScopes,
): Promise<
	ReinitializePreflightReport | ConvergeInitializationScopeOnlyReport
> {
	const homes = homesFor(options.schemas);
	// Initialization for migratePg owns these checkouts until disposal.
	const discardClients = output === undefined;
	const inspectionClient = watchPgCheckout(await options.pool.connect());
	let inspections: readonly ReinitializePreflightScopeInspection[];
	let inspectionBegun = false;
	let failed = false;
	let releaseFailure: unknown;
	let rollbackFailed = false;
	try {
		await inspectionClient.query('BEGIN');
		inspectionBegun = true;
		await inspectionClient.query(REINITIALIZE_PREFLIGHT_LOCK_TIMEOUT_SQL);
		inspections = [];
		for (const home of homes) {
			await inspectionClient.query(
				'SAVEPOINT reinitialize_preflight_inspection',
			);
			inspections = [
				...inspections,
				await inspectScope(inspectionClient, home),
			];
			await inspectionClient.query(
				'ROLLBACK TO SAVEPOINT reinitialize_preflight_inspection',
			);
			await inspectionClient.query(
				'RELEASE SAVEPOINT reinitialize_preflight_inspection',
			);
		}
		await inspectionClient.query('COMMIT');
		inspectionBegun = false;
	} catch (error) {
		failed = true;
		releaseFailure = error;
		if (inspectionBegun) {
			try {
				await inspectionClient.query('ROLLBACK');
			} catch (rollbackError) {
				rollbackFailed = true;
				releaseFailure = rollbackError;
			}
		}
		throw error;
	} finally {
		releasePreflightClient(
			inspectionClient,
			failed,
			releaseFailure,
			rollbackFailed,
			discardClients,
		);
	}
	const markerFailure = inspections.find(
		({ marker }) =>
			marker.kind === 'older' ||
			marker.kind === 'future' ||
			marker.kind === 'mixed' ||
			marker.kind === 'unreadable',
	);
	if (markerFailure) {
		const scopes = inspections.map((inspection) =>
			inspection === markerFailure
				? refusal(
						inspection.home,
						inspection.marker,
						'reinitialize-preflight-marker-not-current',
						markerRefusal(inspection.marker),
						'marker',
					)
				: {
						ledger: inspection.home,
						outcome: 'not-attempted' as const,
						marker: inspection.marker,
					},
		);
		return output ? { scopes, adoptionCandidates: [] } : { scopes };
	}
	const process = (inspection: ReinitializePreflightScopeInspection) =>
		processScope(
			options.pool,
			inspection,
			options.observer,
			beforeFirstWrite,
			lineageMismatchPolicy,
			discardClients,
		);
	const scopes = await processScopes(inspections, process);
	if (scopes.some((scope) => scope.outcome === 'failed'))
		return output
			? { scopes: scopes.map(publicScopeReport), adoptionCandidates: [] }
			: { scopes };
	if (!output) return { scopes };
	try {
		const chains = await readChainAddresses(options.pool, homes);
		const adoptionCandidates = selectReinitializeAdoptionCandidates(
			output.declarations,
			chains,
		);
		const report = {
			scopes: scopes.map(publicScopeReport),
			adoptionCandidates,
		};
		await checkpoint(options.observer, 'output');
		await output.writeAdoptionFile(report);
		return report;
	} catch (error) {
		return {
			scopes: scopes.map((scope) =>
				scope.outcome === 'current' || scope.outcome === 'unchanged'
					? {
							...scope,
							outcome: 'failed' as const,
							refusal: {
								code: 'reinitialize-preflight-failed' as const,
								detail: errorDetail(error),
							},
							reason: {
								step: 'output' as const,
								message: errorDetail(error),
							},
						}
					: scope,
			),
			adoptionCandidates: [],
		};
	}
}

export function runPgMigrateInitializationPreflight(
	options: PgMigrateInitializationPreflightOptions,
): Promise<ConvergeInitializationScopeOnlyReport> {
	return runPgReinitializePreflightInternal(
		{
			pool: options.pool,
			schemas: [options.schema],
		},
		undefined,
		options.pristineRelationNames === undefined
			? undefined
			: (client, home) =>
					refuseNonPristineRelations(
						client,
						home,
						options.pristineRelationNames ?? [],
					),
		'refuse',
		processConvergeInitializationScopes,
	);
}

async function processConvergeInitializationScopes(
	inspections: readonly ReinitializePreflightScopeInspection[],
	process: (
		inspection: ReinitializePreflightScopeInspection,
	) => Promise<ConvergeInitializationScopeReport>,
): Promise<readonly ConvergeInitializationScopeReport[]> {
	const [databaseInspection, ...schemaInspections] = inspections;
	if (!databaseInspection) throw new Error('missing database ledger home');
	const databaseScope = await processConvergeInitializationScope(
		databaseInspection,
		process,
	);
	if (
		databaseScope.outcome === 'current' ||
		databaseScope.outcome === 'unchanged'
	)
		return [
			databaseScope,
			...(await processConvergeInitializationScopeList(
				schemaInspections,
				process,
			)),
		];
	return [
		databaseScope,
		...schemaInspections.map((inspection) => ({
			ledger: inspection.home,
			outcome: 'not-attempted' as const,
			marker: inspection.marker,
		})),
	];
}

async function processConvergeInitializationScopeList(
	inspections: readonly ReinitializePreflightScopeInspection[],
	process: (
		inspection: ReinitializePreflightScopeInspection,
	) => Promise<ConvergeInitializationScopeReport>,
): Promise<readonly ConvergeInitializationScopeReport[]> {
	const scopes: ConvergeInitializationScopeReport[] = [];
	for (const inspection of inspections)
		scopes.push(await processConvergeInitializationScope(inspection, process));
	return scopes;
}

async function processConvergeInitializationScope(
	inspection: ReinitializePreflightScopeInspection,
	process: (
		inspection: ReinitializePreflightScopeInspection,
	) => Promise<ConvergeInitializationScopeReport>,
): Promise<ConvergeInitializationScopeReport> {
	const accessFailure = inspectionAccessFailure(inspection);
	if (accessFailure) return accessFailure;
	try {
		return await process(inspection);
	} catch (error) {
		return refusal(
			inspection.home,
			inspection.marker,
			failureCode(errorDetail(error)),
			errorDetail(error),
			'advisory-lock',
		);
	}
}

/**
 * Processes every already-admitted scope independently.  A scope report is a
 * normal result, including `failed`; it must never prevent a later scope from
 * starting its own transaction.  The catch also makes an unexpected per-scope
 * processing rejection reportable without widening it into a run refusal.
 */
export async function processReinitializePreflightScopes(
	inspections: readonly ReinitializePreflightScopeInspection[],
	process: (
		inspection: ReinitializePreflightScopeInspection,
	) => Promise<ReinitializePreflightScopeReport>,
): Promise<readonly ReinitializePreflightScopeReport[]> {
	const scopes: ReinitializePreflightScopeReport[] = [];
	for (const inspection of inspections) {
		const accessFailure = inspectionAccessFailure(inspection);
		if (accessFailure) {
			scopes.push(accessFailure);
			continue;
		}
		try {
			scopes.push(await process(inspection));
		} catch (error) {
			scopes.push(
				refusal(
					inspection.home,
					inspection.marker,
					failureCode(errorDetail(error)),
					errorDetail(error),
					'advisory-lock',
				),
			);
		}
	}
	return scopes;
}

function addressKey(address: LedgerAddress): string {
	return JSON.stringify([
		address.engine,
		address.database,
		address.schema ?? null,
		address.parent ?? null,
		address.kind,
		address.name,
	]);
}

/** Select exactly declarations whose home has no existing chain address. */
export function selectReinitializeAdoptionCandidates(
	declarations: DeclarationSet,
	chainAddresses: ReadonlySet<string>,
): readonly ReinitializePreflightAdoptionCandidate[] {
	return declarations.declarations
		.map((declaration) => ({
			address: {
				...declaration.address,
				scope: declaration.address.kind === 'extension' ? 'database' : 'schema',
			} as LedgerAddress,
			declaration: { value: declaration.fragment, digest: declaration.digest },
		}))
		.filter(
			(candidate) =>
				(candidate.address.kind !== 'table' ||
					!isDbspLedgerInfrastructureTable(candidate.address.name)) &&
				!chainAddresses.has(addressKey(candidate.address)),
		);
}

/** Completes a report without inventing an outcome outside the closed set. */
export function assembleReinitializePreflightScopeReports(
	homes: readonly LedgerHome[],
	completed: ReadonlyMap<string, ReinitializePreflightScopeReport>,
	markers: ReadonlyMap<string, LedgerMarkerState>,
): readonly ReinitializePreflightScopeReport[] {
	return homes.map((ledger) => {
		const key =
			ledger.scope === 'database' ? 'database' : `schema:${ledger.schema}`;
		return (
			completed.get(key) ?? {
				ledger,
				outcome: 'not-attempted' as const,
				marker: markers.get(key) ?? {
					kind: 'unreadable' as const,
					reason: 'scope was not inspected',
				},
			}
		);
	});
}

async function readChainAddresses(
	pool: PgReinitializePreflightPool,
	homes: readonly LedgerHome[],
): Promise<ReadonlySet<string>> {
	const client = watchPgCheckout(await pool.connect());
	let begun = false;
	let failed = false;
	let releaseFailure: unknown;
	let rollbackFailed = false;
	try {
		await client.query('BEGIN');
		begun = true;
		await client.query(REINITIALIZE_PREFLIGHT_LOCK_TIMEOUT_SQL);
		const addresses = new Set<string>();
		for (const home of homes) {
			const marker = await readPgLedgerMarker(client, home);
			if (marker.kind !== 'current') continue;
			const rows = await client.query(
				`SELECT DISTINCT address_engine, address_database, address_schema, address_parent, address_kind, address_name FROM ${qualified(home, DBSP_LEDGER_EVENT_TABLE)}`,
			);
			for (const row of rows.rows) {
				if (
					typeof row.address_engine !== 'string' ||
					typeof row.address_database !== 'string' ||
					typeof row.address_schema !== 'string' ||
					typeof row.address_kind !== 'string' ||
					typeof row.address_name !== 'string'
				)
					throw new Error(
						`ledger chain address is unreadable in ${schemaFor(home)}`,
					);
				addresses.add(
					addressKey({
						scope: home.scope,
						engine: row.address_engine,
						database: row.address_database,
						...(row.address_schema === ''
							? {}
							: { schema: row.address_schema }),
						...(row.address_parent === null
							? {}
							: { parent: row.address_parent as LedgerAddress }),
						kind: row.address_kind as LedgerAddress['kind'],
						name: row.address_name,
					}),
				);
			}
		}
		await client.query('COMMIT');
		begun = false;
		return addresses;
	} catch (error) {
		failed = true;
		releaseFailure = error;
		if (begun) {
			try {
				await client.query('ROLLBACK');
			} catch (rollbackError) {
				rollbackFailed = true;
				releaseFailure = rollbackError;
				// Preserve the original PostgreSQL timeout or denial.
			}
		}
		throw error;
	} finally {
		releasePreflightClient(client, failed, releaseFailure, rollbackFailed);
	}
}

/**
 * Runs the separately privileged reinitialize-preflight. It never invokes a
 * ledger append primitive: the only durable writes are additive structure,
 * archived structure, identity, grants, marker, and the caller-owned output.
 */
export async function runPgReinitializePreflight(
	options: PgReinitializePreflightOptions,
): Promise<ReinitializePreflightReport> {
	return runPgReinitializePreflightInternal(options, {
		declarations: options.declarations,
		writeAdoptionFile: options.writeAdoptionFile,
	});
}
