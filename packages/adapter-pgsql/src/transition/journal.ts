import {
	type TransitionRunPersister,
	transitionPlanDigest,
} from '@dbsp/core/internal';
import type {
	DurableIntentRecord,
	PhysicalOperation,
	ProvenPlanShape,
	StepJournal,
	TransactionalCompletionRecord,
	TransitionJournalEvent,
	TransitionRunJournal,
	TransitionRunMetadata,
} from '@dbsp/types';
import type {
	TransitionJournalEventName,
	TransitionRunAuthorization,
} from '@dbsp/types/internal';
import { validateIdentifier } from '../validate.js';
import {
	DBSP_META_SCHEMA,
	DBSP_TRANSITION_AUTHORIZATION_TABLE,
	DBSP_TRANSITION_JOURNAL_TABLE,
	DBSP_TRANSITION_RUN_PLAN_TABLE,
	DBSP_TRANSITION_RUN_TABLE,
} from './constants.js';
import { stableJson } from './stable-json.js';

type QueryResultLike = {
	readonly rows: readonly Record<string, unknown>[];
};

export type TransitionJournalQueryable = {
	query(sql: string, params?: readonly unknown[]): Promise<QueryResultLike>;
};

/** A persisted run checked on the executor that will append its intent. */
class PgTransitionJournalRun {
	declare private readonly brand: undefined;
}

export type { PgTransitionJournalRun };

type JournalRunSnapshot = {
	readonly executor: TransitionJournalQueryable;
	readonly run: TransitionRunMetadata;
	readonly startedAtEpoch: string;
};

const journalRunSnapshots = new WeakMap<
	PgTransitionJournalRun,
	JournalRunSnapshot
>();

/** A copied plan row is not authority for a differently named run. */
export class TransitionRunIdentityMismatchError extends Error {
	constructor() {
		super('dbsp transition run plan bound id does not match its run row');
		this.name = 'TransitionRunIdentityMismatchError';
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Compared as instants, not as text: `startedAt` comes back in whatever spelling
 * the configured node-postgres parser produces — a `Date` by default, raw
 * PostgreSQL text under a custom parser — so requiring one canonical form here
 * would reject a run against its own stored row.
 *
 * The bound this leaves: PostgreSQL keeps `timestamptz` to microseconds while
 * both the default `Date` conversion and `Date.parse` truncate to milliseconds,
 * so two runs whose start times differ only below a millisecond compare equal.
 * That is a property of the driver, not of this comparison, and narrowing it
 * here would only move the rejection to a legitimate retry.
 */
function sameInstant(left: string, right: string): boolean {
	const leftMs = Date.parse(left);
	const rightMs = Date.parse(right);
	return (
		Number.isFinite(leftMs) && Number.isFinite(rightMs) && leftMs === rightMs
	);
}

function quoteIdent(
	value: string,
	type: 'schema' | 'table' | 'column' | 'alias',
): string {
	validateIdentifier(value, type);
	return `"${value.replaceAll('"', '""')}"`;
}

function qualified(schema: string, table: string): string {
	return `${quoteIdent(schema, 'schema')}.${quoteIdent(table, 'table')}`;
}

function transitionRunTable(): string {
	return qualified(DBSP_META_SCHEMA, DBSP_TRANSITION_RUN_TABLE);
}

function transitionJournalTable(): string {
	return qualified(DBSP_META_SCHEMA, DBSP_TRANSITION_JOURNAL_TABLE);
}

function transitionRunPlanTable(): string {
	return qualified(DBSP_META_SCHEMA, DBSP_TRANSITION_RUN_PLAN_TABLE);
}

function transitionAuthorizationTable(): string {
	return qualified(DBSP_META_SCHEMA, DBSP_TRANSITION_AUTHORIZATION_TABLE);
}

export function renderCreateDbspMetaSchemaSql(): string {
	return `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(DBSP_META_SCHEMA, 'schema')}`;
}

export function renderCreateTransitionRunTableSql(exclusive = false): string {
	return (
		`CREATE TABLE${exclusive ? '' : ' IF NOT EXISTS'} ${transitionRunTable()} (` +
		'run_id text PRIMARY KEY, ' +
		'plan_digest text NOT NULL, ' +
		'target_context_digest text NOT NULL, ' +
		'database_id text NOT NULL, ' +
		'core_version text NOT NULL, ' +
		"replayability text NOT NULL DEFAULT 'replayable', " +
		'started_at timestamptz NOT NULL DEFAULT now()' +
		')'
	);
}

export function renderCreateTransitionJournalTableSql(
	exclusive = false,
): string {
	return (
		`CREATE TABLE${exclusive ? '' : ' IF NOT EXISTS'} ${transitionJournalTable()} (` +
		'run_id text NOT NULL, ' +
		'seq bigint NOT NULL, ' +
		'event text NOT NULL, ' +
		'step_id text NOT NULL, ' +
		'operation_ref text NOT NULL, ' +
		'operation_kind jsonb NOT NULL, ' +
		'recorded_at timestamptz NOT NULL DEFAULT now(), ' +
		'record jsonb NOT NULL, ' +
		`PRIMARY KEY (run_id, seq), ` +
		`FOREIGN KEY (run_id) REFERENCES ${transitionRunTable()} (run_id), ` +
		"CHECK (event IN ('intent', 'completion', 'observed'))" +
		')'
	);
}

export function renderCreateTransitionRunPlanTableSql(
	exclusive = false,
): string {
	return (
		`CREATE TABLE${exclusive ? '' : ' IF NOT EXISTS'} ${transitionRunPlanTable()} (` +
		'run_id text PRIMARY KEY, ' +
		'bound_run_id text NOT NULL, ' +
		'plan jsonb NOT NULL, ' +
		`FOREIGN KEY (run_id) REFERENCES ${transitionRunTable()} (run_id)` +
		')'
	);
}

export function renderCreateTransitionAuthorizationTableSql(
	exclusive = false,
): string {
	return (
		`CREATE TABLE${exclusive ? '' : ' IF NOT EXISTS'} ${transitionAuthorizationTable()} (` +
		'run_id text NOT NULL, seq bigint NOT NULL, policy jsonb NOT NULL, grants jsonb NOT NULL, digest text NOT NULL, actor text NOT NULL, authorized_at timestamptz NOT NULL DEFAULT now(), ' +
		`PRIMARY KEY (run_id, seq), FOREIGN KEY (run_id) REFERENCES ${transitionRunTable()} (run_id))`
	);
}

type JournalTableShapeRow = {
	readonly relkind: string | null;
	readonly columns: unknown;
	readonly primary_key: unknown;
	readonly foreign_keys: unknown;
	readonly checks: unknown;
};

function jsonRecord(value: unknown): Record<string, unknown> {
	if (isRecord(value)) {
		return value;
	}
	if (typeof value !== 'string') {
		return {};
	}
	try {
		const parsed = JSON.parse(value) as unknown;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

function jsonArray(value: unknown): readonly unknown[] {
	if (Array.isArray(value)) {
		return value;
	}
	if (typeof value !== 'string') {
		return [];
	}
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

/** Authorization lists are signed data: malformed is never equivalent to empty. */
function authorizationJsonArray(
	value: unknown,
	field: 'policy' | 'grants',
): readonly unknown[] {
	if (Array.isArray(value)) return value;
	if (typeof value === 'string') {
		try {
			const parsed = JSON.parse(value) as unknown;
			if (Array.isArray(parsed)) return parsed;
		} catch {
			// Fall through to the single malformed-row error below.
		}
	}
	throw new Error(`dbsp transition authorization row has an invalid ${field}`);
}

function jsonStringArray(value: unknown): readonly string[] {
	return jsonArray(value).filter(
		(item): item is string => typeof item === 'string',
	);
}

function columnShape(
	columns: Record<string, unknown>,
	name: string,
): Record<string, unknown> | undefined {
	const value = columns[name];
	return isRecord(value) ? value : undefined;
}

function columnMatches(
	columns: Record<string, unknown>,
	name: string,
	type: string,
): boolean {
	const shape = columnShape(columns, name);
	return shape?.type === type && shape.notNull === true;
}

function sameStringSet(
	left: readonly string[],
	right: readonly string[],
): boolean {
	return (
		left.length === right.length &&
		[...left].sort().every((value, index) => value === [...right].sort()[index])
	);
}

function columnsMatch(
	columns: Record<string, unknown>,
	expected: Readonly<Record<string, string>>,
): boolean {
	const names = Object.keys(expected);
	if (!sameStringSet(Object.keys(columns), names)) {
		return false;
	}
	return names.every((name) => columnMatches(columns, name, expected[name]!));
}

function foreignKeyMatches(
	value: unknown,
	expected: {
		readonly columns: readonly string[];
		readonly foreignSchema: string;
		readonly foreignTable: string;
		readonly foreignColumns: readonly string[];
	},
): boolean {
	if (!isRecord(value)) {
		return false;
	}
	return (
		value.foreignSchema === expected.foreignSchema &&
		value.foreignTable === expected.foreignTable &&
		JSON.stringify(jsonStringArray(value.columns)) ===
			JSON.stringify(expected.columns) &&
		JSON.stringify(jsonStringArray(value.foreignColumns)) ===
			JSON.stringify(expected.foreignColumns)
	);
}

function eventCheckMatches(value: string): boolean {
	const normalized = value.replace(/\s+/gu, '').toLowerCase();
	return new Set([
		"check(eventin('intent','completion','observed'))",
		"check((eventin('intent','completion','observed')))",
		'check(eventin(intent,completion,observed))',
		'check((eventin(intent,completion,observed)))',
		"check((event=any(array['intent'::text,'completion'::text,'observed'::text])))",
	]).has(normalized);
}

function assertRunTableShape(row: JournalTableShapeRow | undefined): void {
	if (row?.relkind !== 'r') {
		throw new Error('dbsp transition run journal table has invalid shape');
	}
	const columns = jsonRecord(row.columns);
	const legacyColumns = {
		run_id: 'text',
		plan_digest: 'text',
		target_context_digest: 'text',
		database_id: 'text',
		core_version: 'text',
		started_at: 'timestamp with time zone',
	};
	if (!columnsMatch(columns, { ...legacyColumns, replayability: 'text' })) {
		throw new Error('dbsp transition run journal table columns drifted');
	}
	if (JSON.stringify(jsonStringArray(row.primary_key)) !== '["run_id"]') {
		throw new Error('dbsp transition run journal table primary key drifted');
	}
	if (
		jsonArray(row.foreign_keys).length !== 0 ||
		jsonArray(row.checks).length !== 0
	) {
		throw new Error('dbsp transition run journal table constraints drifted');
	}
}

function assertJournalTableShape(row: JournalTableShapeRow | undefined): void {
	if (row?.relkind !== 'r') {
		throw new Error('dbsp transition event journal table has invalid shape');
	}
	const columns = jsonRecord(row.columns);
	if (
		!columnsMatch(columns, {
			run_id: 'text',
			seq: 'bigint',
			event: 'text',
			step_id: 'text',
			operation_ref: 'text',
			operation_kind: 'jsonb',
			recorded_at: 'timestamp with time zone',
			record: 'jsonb',
		})
	) {
		throw new Error('dbsp transition event journal table columns drifted');
	}
	if (JSON.stringify(jsonStringArray(row.primary_key)) !== '["run_id","seq"]') {
		throw new Error('dbsp transition event journal table primary key drifted');
	}
	const foreignKeys = jsonArray(row.foreign_keys);
	if (
		foreignKeys.length !== 1 ||
		!foreignKeyMatches(foreignKeys[0], {
			columns: ['run_id'],
			foreignSchema: DBSP_META_SCHEMA,
			foreignTable: DBSP_TRANSITION_RUN_TABLE,
			foreignColumns: ['run_id'],
		})
	) {
		throw new Error('dbsp transition event journal table foreign key drifted');
	}
	const checks = jsonStringArray(row.checks);
	if (checks.length !== 1 || !eventCheckMatches(checks[0]!)) {
		throw new Error('dbsp transition event journal table CHECK drifted');
	}
}

function assertRunPlanTableShape(row: JournalTableShapeRow | undefined): void {
	if (row?.relkind !== 'r') {
		throw new Error('dbsp transition run plan table has invalid shape');
	}
	const columns = jsonRecord(row.columns);
	if (
		!columnsMatch(columns, {
			run_id: 'text',
			bound_run_id: 'text',
			plan: 'jsonb',
		})
	) {
		throw new Error('dbsp transition run plan table columns drifted');
	}
	if (JSON.stringify(jsonStringArray(row.primary_key)) !== '["run_id"]') {
		throw new Error('dbsp transition run plan table primary key drifted');
	}
	const foreignKeys = jsonArray(row.foreign_keys);
	if (
		foreignKeys.length !== 1 ||
		!foreignKeyMatches(foreignKeys[0], {
			columns: ['run_id'],
			foreignSchema: DBSP_META_SCHEMA,
			foreignTable: DBSP_TRANSITION_RUN_TABLE,
			foreignColumns: ['run_id'],
		})
	) {
		throw new Error('dbsp transition run plan table foreign key drifted');
	}
	if (jsonArray(row.checks).length !== 0) {
		throw new Error('dbsp transition run plan table constraints drifted');
	}
}

function assertAuthorizationTableShape(
	row: JournalTableShapeRow | undefined,
): void {
	if (row?.relkind !== 'r') {
		throw new Error('dbsp transition authorization table has invalid shape');
	}
	const columns = jsonRecord(row.columns);
	if (
		!columnsMatch(columns, {
			run_id: 'text',
			seq: 'bigint',
			policy: 'jsonb',
			grants: 'jsonb',
			digest: 'text',
			actor: 'text',
			authorized_at: 'timestamp with time zone',
		})
	) {
		throw new Error('dbsp transition authorization table columns drifted');
	}
	if (JSON.stringify(jsonStringArray(row.primary_key)) !== '["run_id","seq"]') {
		throw new Error('dbsp transition authorization table primary key drifted');
	}
	const foreignKeys = jsonArray(row.foreign_keys);
	if (
		foreignKeys.length !== 1 ||
		!foreignKeyMatches(foreignKeys[0], {
			columns: ['run_id'],
			foreignSchema: DBSP_META_SCHEMA,
			foreignTable: DBSP_TRANSITION_RUN_TABLE,
			foreignColumns: ['run_id'],
		})
	) {
		throw new Error('dbsp transition authorization table foreign key drifted');
	}
	if (jsonArray(row.checks).length !== 0) {
		throw new Error('dbsp transition authorization table constraints drifted');
	}
}

async function readJournalTableShape(
	executor: TransitionJournalQueryable,
	table: string,
): Promise<JournalTableShapeRow | undefined> {
	const result = await executor.query(
		`/* dbsp_transition_journal_shape */ SELECT c.relkind AS relkind, ` +
			`COALESCE((` +
			`SELECT pg_catalog.jsonb_object_agg(a.attname, pg_catalog.jsonb_build_object(` +
			`'type', pg_catalog.format_type(a.atttypid, a.atttypmod), ` +
			`'notNull', a.attnotnull)) ` +
			`FROM pg_catalog.pg_attribute a ` +
			`WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped` +
			`), '{}'::jsonb) AS columns, ` +
			`COALESCE((` +
			`SELECT pg_catalog.jsonb_agg(a.attname ORDER BY key.ordinality) ` +
			`FROM pg_catalog.pg_constraint con ` +
			`JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS key(attnum, ordinality) ON true ` +
			`JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = key.attnum ` +
			`WHERE con.conrelid = c.oid AND con.contype = 'p'` +
			`), '[]'::jsonb) AS primary_key, ` +
			`COALESCE((` +
			`SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(` +
			`'columns', fk_cols.columns, ` +
			`'foreignSchema', fn.nspname, ` +
			`'foreignTable', fc.relname, ` +
			`'foreignColumns', ref_cols.columns) ORDER BY con.conname) ` +
			`FROM pg_catalog.pg_constraint con ` +
			`JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid ` +
			`JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace ` +
			`JOIN LATERAL (` +
			`SELECT pg_catalog.jsonb_agg(a.attname ORDER BY key.ordinality) AS columns ` +
			`FROM unnest(con.conkey) WITH ORDINALITY AS key(attnum, ordinality) ` +
			`JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = key.attnum` +
			`) fk_cols ON true ` +
			`JOIN LATERAL (` +
			`SELECT pg_catalog.jsonb_agg(a.attname ORDER BY key.ordinality) AS columns ` +
			`FROM unnest(con.confkey) WITH ORDINALITY AS key(attnum, ordinality) ` +
			`JOIN pg_catalog.pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = key.attnum` +
			`) ref_cols ON true ` +
			`WHERE con.conrelid = c.oid AND con.contype = 'f'` +
			`), '[]'::jsonb) AS foreign_keys, ` +
			`COALESCE((` +
			`SELECT pg_catalog.jsonb_agg(pg_catalog.pg_get_constraintdef(con.oid, false) ORDER BY con.conname) ` +
			`FROM pg_catalog.pg_constraint con ` +
			`WHERE con.conrelid = c.oid AND con.contype = 'c'` +
			`), '[]'::jsonb) AS checks ` +
			`FROM pg_catalog.pg_class c ` +
			`JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace ` +
			`WHERE n.nspname = $1 AND c.relname = $2`,
		[DBSP_META_SCHEMA, table],
	);
	return result.rows[0] as JournalTableShapeRow | undefined;
}

/**
 * Verifies the journal relations that recovery reads without modifying them.
 *
 * This deliberately does not compare foreign-key ON DELETE/UPDATE actions,
 * match mode, or deferrability. An actor able to pre-create relations in
 * dbsp_meta can therefore supply a different FK action that passes this
 * structural check; tightening that DDL-authority boundary is out of scope.
 */
export async function verifyTransitionJournalShape(
	executor: TransitionJournalQueryable,
): Promise<void> {
	assertRunTableShape(
		await readJournalTableShape(executor, DBSP_TRANSITION_RUN_TABLE),
	);
	assertJournalTableShape(
		await readJournalTableShape(executor, DBSP_TRANSITION_JOURNAL_TABLE),
	);
	assertRunPlanTableShape(
		await readJournalTableShape(executor, DBSP_TRANSITION_RUN_PLAN_TABLE),
	);
	assertAuthorizationTableShape(
		await readJournalTableShape(executor, DBSP_TRANSITION_AUTHORIZATION_TABLE),
	);
}

export async function ensureTransitionJournal(
	executor: TransitionJournalQueryable,
): Promise<void> {
	await executor.query(renderCreateDbspMetaSchemaSql());
	await executor.query(renderCreateTransitionRunTableSql());
	await executor.query(renderCreateTransitionRunPlanTableSql());
	await executor.query(renderCreateTransitionJournalTableSql());
	await executor.query(renderCreateTransitionAuthorizationTableSql());
	await verifyTransitionJournalShape(executor);
}

function requireRun(record: DurableIntentRecord): TransitionRunMetadata {
	if (!record.run) {
		throw new Error(
			'durable transition journal intent is missing run metadata',
		);
	}
	if (record.run.runId !== record.runId) {
		throw new Error('durable transition journal intent run id mismatch');
	}
	runIdFromRecord('intent', record);
	return record.run;
}

function runIdFromRecord(
	event: TransitionJournalEventName,
	record: DurableIntentRecord | TransactionalCompletionRecord | StepJournal,
): string {
	const runId =
		event === 'observed'
			? (record as StepJournal).intent.runId
			: (record as DurableIntentRecord | TransactionalCompletionRecord).runId;
	if (!runId) {
		throw new Error(
			`durable transition ${event} journal record is missing run id`,
		);
	}
	return runId;
}

async function ensureRun(
	executor: TransitionJournalQueryable,
	run: TransitionRunMetadata,
): Promise<void> {
	const existing = await executor.query(
		`SELECT run_id, plan_digest, target_context_digest, database_id, core_version, replayability, started_at ` +
			`FROM ${transitionRunTable()} WHERE run_id = $1`,
		[run.runId],
	);
	const row = existing.rows[0];
	if (!row) {
		throw new Error('dbsp transition run metadata was not persisted');
	}
	assertJournalRunMetadata(runMetadataFromRow(row), run);
	const plan = await executor.query(
		`SELECT run_id, bound_run_id FROM ${transitionRunPlanTable()} WHERE run_id = $1`,
		[run.runId],
	);
	if (!plan.rows[0]) {
		throw new Error(
			`dbsp transition run ${run.runId} has no persisted proven plan`,
		);
	}
	if (
		plan.rows[0].run_id !== run.runId ||
		plan.rows[0].bound_run_id !== run.runId
	) {
		throw new TransitionRunIdentityMismatchError();
	}
}

function assertJournalRunMetadata(
	current: TransitionRunMetadata,
	run: TransitionRunMetadata,
): void {
	if (
		current.planDigest !== run.planDigest ||
		current.targetContextDigest !== run.targetContextDigest ||
		current.databaseId !== run.databaseId ||
		current.coreVersion !== run.coreVersion ||
		current.replayability !==
			(run.replayability === 'non-replayable-generator-removal'
				? 'non-replayable-generator-removal'
				: 'replayable') ||
		!sameInstant(current.startedAt, run.startedAt)
	) {
		throw new Error(
			`dbsp transition run ${run.runId} already exists with different metadata`,
		);
	}
}

/** Holds while the locked row is the opened run, to the microsecond, and its plan is bound to it. */
function openedRunPredicate(first: number): string {
	return (
		` AND r.plan_digest = $${first} AND r.target_context_digest = $${first + 1}` +
		` AND r.database_id = $${first + 2} AND r.core_version = $${first + 3}` +
		` AND r.replayability = $${first + 4} AND EXTRACT(EPOCH FROM r.started_at) = $${first + 5}::numeric` +
		` AND EXISTS (SELECT 1 FROM ${transitionRunPlanTable()} p` +
		' WHERE p.run_id = r.run_id AND p.bound_run_id = r.run_id)'
	);
}

function openedRunParameters({
	run,
	startedAtEpoch,
}: JournalRunSnapshot): readonly unknown[] {
	return [
		run.planDigest,
		run.targetContextDigest,
		run.databaseId,
		run.coreVersion,
		run.replayability,
		startedAtEpoch,
	];
}

function openedRunChanged(runId: string): Error {
	return new Error(
		`dbsp transition run ${runId} no longer matches the opened journal run and bound plan`,
	);
}

async function appendJournalEvent(params: {
	readonly executor: TransitionJournalQueryable;
	readonly event: TransitionJournalEventName;
	readonly runId: string;
	readonly stepId: string;
	readonly operation: PhysicalOperation;
	readonly record:
		| DurableIntentRecord
		| TransactionalCompletionRecord
		| StepJournal;
	/** The opened run the write is for; absent when the caller gave only its ID. */
	readonly openedRun?: JournalRunSnapshot;
}): Promise<void> {
	const openedRun = params.openedRun;
	const runPredicate =
		openedRun === undefined
			? // Reads run_id only: callers may hold no other column of these tables.
				` AND EXISTS (SELECT 1 FROM ${transitionRunPlanTable()} p WHERE p.run_id = r.run_id)` +
				` AND EXISTS (SELECT 1 FROM ${transitionJournalTable()} e WHERE e.run_id = r.run_id)`
			: openedRunPredicate(7);
	// A constant receipt does not subject the inserted row to SELECT policies.
	const result = await params.executor.query(
		`WITH run_lock AS MATERIALIZED (` +
			`SELECT r.run_id FROM ${transitionRunTable()} r WHERE r.run_id = $1${runPredicate} FOR UPDATE` +
			`), next_seq AS (` +
			`SELECT COALESCE(max(j.seq), 0) + 1 AS seq ` +
			`FROM run_lock ` +
			`LEFT JOIN ${transitionJournalTable()} j ON j.run_id = $1` +
			`) INSERT INTO ${transitionJournalTable()} ` +
			'(run_id, seq, event, step_id, operation_ref, operation_kind, record) ' +
			'SELECT $1, next_seq.seq, $2, $3, $4, $5::jsonb, $6::jsonb ' +
			'FROM next_seq WHERE EXISTS (SELECT 1 FROM run_lock) RETURNING 1 AS inserted',
		[
			params.runId,
			params.event,
			params.stepId,
			params.operation.ref,
			JSON.stringify(params.operation.operationKind),
			JSON.stringify(params.record),
			...(openedRun === undefined ? [] : openedRunParameters(openedRun)),
		],
	);
	if (result.rows.length === 0)
		throw openedRun === undefined
			? new Error(
					`dbsp transition run ${params.runId} no longer has a run row, a proven plan and an earlier step event under this ID; pass the run metadata with the ${params.event} record`,
				)
			: openedRunChanged(params.runId);
}

/**
 * Reserve the run row for the current transaction before application locks are
 * acquired. `appendJournalEvent` takes this same row lock, so intent and later
 * journal appends reuse the reservation on this session rather than inverting
 * journal/application lock order.
 */
export async function reserveTransitionJournalRun(
	executor: TransitionJournalQueryable,
	runId: string,
): Promise<void> {
	const reserved = await executor.query(
		`SELECT run_id FROM ${transitionRunTable()} WHERE run_id = $1 FOR UPDATE`,
		[runId],
	);
	if (!reserved.rows[0]) {
		throw new Error(`dbsp transition run ${runId} was not persisted`);
	}
}

async function ensurePersistedRun(
	executor: TransitionJournalQueryable,
	runId: string,
): Promise<void> {
	const existing = await executor.query(
		`SELECT run_id FROM ${transitionRunTable()} WHERE run_id = $1`,
		[runId],
	);
	if (!existing.rows[0]) {
		throw new Error(`dbsp transition run ${runId} was not persisted`);
	}
	const plan = await executor.query(
		`SELECT run_id FROM ${transitionRunPlanTable()} WHERE run_id = $1`,
		[runId],
	);
	if (!plan.rows[0]) {
		throw new Error(
			`dbsp transition run ${runId} has no persisted proven plan`,
		);
	}
}

function serializedPlan(plan: unknown): string {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(plan);
	} catch (error) {
		throw new Error(
			`dbsp transition proven plan is not JSON serializable: ${error instanceof Error ? error.message : 'unknown error'}`,
		);
	}
	if (serialized === undefined) {
		throw new Error('dbsp transition proven plan is not JSON serializable');
	}
	try {
		const roundTripped = JSON.parse(serialized) as unknown;
		if (stableJson(roundTripped) !== stableJson(plan)) {
			throw new Error(
				'dbsp transition proven plan would lose information when stored as jsonb',
			);
		}
	} catch (error) {
		if (error instanceof Error) {
			throw error;
		}
		throw new Error('dbsp transition proven plan is not JSON serializable');
	}
	return serialized;
}

function isResumablePlanShape(value: unknown): value is ProvenPlanShape {
	if (!isRecord(value)) {
		return false;
	}
	return [
		'observations',
		'claims',
		'assumptions',
		'preconditions',
		'segments',
		'steps',
		'postconditions',
	].every((field) => Array.isArray(value[field]));
}

function planFromRow(row: Record<string, unknown>): ProvenPlanShape {
	const value = row.plan;
	if (isResumablePlanShape(value)) {
		return value;
	}
	if (typeof value === 'string') {
		try {
			const parsed = JSON.parse(value) as unknown;
			if (isResumablePlanShape(parsed)) {
				return parsed;
			}
		} catch {
			// The error below names the durable row as non-resumable.
		}
	}
	throw new Error('dbsp transition run plan row is invalid and non-resumable');
}

export function createPgTransitionRunPersister(
	executor: TransitionJournalQueryable,
): TransitionRunPersister {
	return {
		async persist(run, plan): Promise<void> {
			if (transitionPlanDigest(plan) !== run.planDigest) {
				throw new Error(
					'dbsp transition proven plan digest does not match run metadata',
				);
			}
			const serialized = serializedPlan(plan);
			const replayability =
				run.replayability === 'non-replayable-generator-removal'
					? 'non-replayable-generator-removal'
					: 'replayable';
			await ensureTransitionJournal(executor);
			await executor.query(
				`WITH ins_run AS (` +
					`INSERT INTO ${transitionRunTable()} ` +
					'(run_id, plan_digest, target_context_digest, database_id, core_version, replayability, started_at) ' +
					`VALUES ($1, $2, $3, $4, $5, '${replayability}', $6::timestamptz) ` +
					'ON CONFLICT (run_id) DO NOTHING ' +
					'RETURNING run_id' +
					`) INSERT INTO ${transitionRunPlanTable()} (run_id, bound_run_id, plan) ` +
					'SELECT run_id, $7, $8::jsonb FROM ins_run ' +
					'ON CONFLICT (run_id) DO NOTHING',
				[
					run.runId,
					run.planDigest,
					run.targetContextDigest,
					run.databaseId,
					run.coreVersion,
					run.startedAt,
					run.runId,
					serialized,
				],
			);
			await ensureRun(executor, run);
			const storedPlan = await executor.query(
				`SELECT run_id, bound_run_id, plan FROM ${transitionRunPlanTable()} WHERE run_id = $1`,
				[run.runId],
			);
			const row = storedPlan.rows[0];
			if (!row) {
				throw new Error(
					`dbsp transition run ${run.runId} proven plan was not persisted`,
				);
			}
			if (row.run_id !== run.runId || row.bound_run_id !== run.runId) {
				throw new TransitionRunIdentityMismatchError();
			}
			if (stableJson(planFromRow(row)) !== stableJson(plan)) {
				throw new Error(
					`dbsp transition run ${run.runId} already exists with a different proven plan`,
				);
			}
		},
	};
}

/** Open a persisted run on the executor that will append its intent before release. */
export async function openPgTransitionJournalRun(
	executor: TransitionJournalQueryable,
	runId: string,
): Promise<PgTransitionJournalRun> {
	const result = await executor.query(
		'SELECT r.run_id, r.plan_digest, r.target_context_digest, r.database_id, ' +
			'r.core_version, r.replayability, r.started_at, ' +
			'EXTRACT(EPOCH FROM r.started_at)::text AS started_at_epoch, ' +
			'p.run_id AS plan_run_id, p.bound_run_id ' +
			`FROM ${transitionRunTable()} r LEFT JOIN ${transitionRunPlanTable()} p ` +
			'ON p.run_id = r.run_id WHERE r.run_id = $1',
		[runId],
	);
	const row = result.rows[0];
	if (!row) throw new Error('dbsp transition run metadata was not persisted');
	if (row.plan_run_id == null)
		throw new Error(
			`dbsp transition run ${runId} has no persisted proven plan`,
		);
	if (row.bound_run_id !== runId)
		throw new TransitionRunIdentityMismatchError();
	const run = runMetadataFromRow(row);
	const startedAtEpoch = row.started_at_epoch;
	if (typeof startedAtEpoch !== 'string')
		throw new Error('dbsp transition run row has an invalid start timestamp');
	const handle = new PgTransitionJournalRun();
	Object.freeze(handle);
	journalRunSnapshots.set(handle, { executor, run, startedAtEpoch });
	return handle;
}

export async function appendIntentJournal(
	handle: PgTransitionJournalRun,
	record: DurableIntentRecord,
): Promise<void> {
	const run = requireRun(record);
	const snapshot = requireOpenedRun(handle, 'intent');
	if (run.runId !== snapshot.run.runId)
		throw new Error('durable transition journal intent run id mismatch');
	assertJournalRunMetadata(snapshot.run, run);
	await appendJournalEvent({
		executor: snapshot.executor,
		event: 'intent',
		runId: run.runId,
		stepId: record.stepId,
		operation: record.operation,
		record,
		openedRun: snapshot,
	});
}

/** Open the run a caller already holds, and refuse a stored run that is another one. */
export async function openSuppliedTransitionJournalRun(
	executor: TransitionJournalQueryable,
	run: TransitionRunMetadata,
): Promise<PgTransitionJournalRun> {
	const handle = await openPgTransitionJournalRun(executor, run.runId);
	assertJournalRunMetadata(requireOpenedRun(handle, 'run').run, run);
	return handle;
}

function requireOpenedRun(
	handle: PgTransitionJournalRun,
	write: string,
): JournalRunSnapshot {
	const opened = journalRunSnapshots.get(handle);
	if (opened === undefined)
		throw new Error(`dbsp transition journal ${write} requires an opened run`);
	return opened;
}

/** Write an intent from a PostgreSQL operation runtime's existing session. */
export async function writePgTransitionIntent(
	executor: TransitionJournalQueryable,
	record: DurableIntentRecord,
): Promise<void> {
	const handle = await openPgTransitionJournalRun(
		executor,
		requireRun(record).runId,
	);
	await appendIntentJournal(handle, record);
}

/**
 * Append a step completion.
 *
 * With `run`, the metadata of the run the step belongs to, the write is refused
 * when the stored metadata differ or the plan is no longer bound to the run. The
 * start time you give is compared to the millisecond, so a run stored again with
 * the same metadata is accepted.
 *
 * Without it, the run ID is all the write proves: it requires a run, a plan and
 * an earlier step event visible to the statement under that ID. When a
 * rolled-back run was replaced by another run with the same ID that already has
 * an event, the completion is written on the replacement. Pass `run` to refuse a
 * replacement whose metadata differ.
 */
export async function appendCompletionJournal(
	executor: TransitionJournalQueryable,
	operation: PhysicalOperation,
	record: TransactionalCompletionRecord,
	run?: TransitionRunMetadata,
): Promise<void> {
	const runId = runIdFromRecord('completion', record);
	if (run !== undefined && run.runId !== runId)
		throw new Error('durable transition journal completion run id mismatch');
	const openedRun = await openRunForWrite(executor, runId, run);
	await appendJournalEvent({
		executor,
		event: 'completion',
		runId,
		stepId: record.stepId,
		operation,
		record,
		...(openedRun && { openedRun }),
	});
}

/**
 * Append what was observed of a step.
 *
 * With `journal.intent.run`, the write is refused when the stored metadata
 * differ or the plan is no longer bound to the run. The start time you give is
 * compared to the millisecond, so a run stored again with the same metadata is
 * accepted.
 *
 * Without it, the run ID is all the write proves: it requires a run, a plan and
 * an earlier step event visible to the statement under that ID. When a
 * rolled-back run was replaced by another run with the same ID that already has
 * an event, the observation is written on the replacement. Set `intent.run` to
 * refuse a replacement whose metadata differ.
 */
export async function appendObservedJournal(
	executor: TransitionJournalQueryable,
	journal: StepJournal,
): Promise<void> {
	const { run } = journal.intent;
	if (
		run &&
		journal.intent.runId !== undefined &&
		run.runId !== journal.intent.runId
	)
		throw new Error(
			'durable transition observed journal intent run id mismatch',
		);
	const runId = runIdFromRecord('observed', journal);
	const openedRun = await openRunForWrite(executor, runId, run);
	await appendJournalEvent({
		executor,
		event: 'observed',
		runId,
		stepId: journal.intent.stepId,
		operation: journal.intent.operation,
		record: journal,
		...(openedRun && { openedRun }),
	});
}

async function openRunForWrite(
	executor: TransitionJournalQueryable,
	runId: string,
	run: TransitionRunMetadata | undefined,
): Promise<JournalRunSnapshot | undefined> {
	if (run)
		return requireOpenedRun(
			await openSuppliedTransitionJournalRun(executor, run),
			'run',
		);
	await ensurePersistedRun(executor, runId);
	return undefined;
}

/**
 * Append-only run approval, intentionally separate from step attempts.
 *
 * It approves the run `handle` opened, on the executor that opened it: open the
 * run, read what is to be approved, then append with that handle. The write is
 * refused when the stored metadata, start time included to the microsecond,
 * differ from those opened, when the plan is no longer bound to the run, or when
 * the writing statement sees a step event of the run. A run stored again with the
 * same metadata is accepted, and an event that the snapshot or a row policy hides
 * does not refuse the write.
 */
export async function appendTransitionAuthorization(
	handle: PgTransitionJournalRun,
	record: TransitionRunAuthorization,
): Promise<void> {
	const opened = requireOpenedRun(handle, 'authorization');
	if (record.runId !== opened.run.runId)
		throw new Error('dbsp transition authorization run id mismatch');
	const result = await opened.executor.query(
		`WITH run_lock AS MATERIALIZED (` +
			`SELECT r.run_id FROM ${transitionRunTable()} r WHERE r.run_id = $1${openedRunPredicate(7)} FOR UPDATE` +
			`), next_seq AS (SELECT COALESCE(max(seq), 0) + 1 AS seq FROM ${transitionAuthorizationTable()} WHERE run_id = $1` +
			`), stored AS (` +
			`INSERT INTO ${transitionAuthorizationTable()} (run_id, seq, policy, grants, digest, actor, authorized_at) ` +
			'SELECT run_id, (SELECT seq FROM next_seq), $2::jsonb, $3::jsonb, $4, $5, $6::timestamptz FROM run_lock ' +
			`WHERE NOT EXISTS (SELECT 1 FROM ${transitionJournalTable()} j WHERE j.run_id = $1) RETURNING 1` +
			`) SELECT CASE WHEN EXISTS (SELECT 1 FROM stored) THEN 'stored' ELSE 'attempted' END AS outcome FROM run_lock`,
		[
			record.runId,
			JSON.stringify(record.policy),
			JSON.stringify(record.grants),
			record.digest,
			record.actor,
			record.authorizedAt,
			...openedRunParameters(opened),
		],
	);
	const outcome = result.rows[0]?.outcome;
	if (outcome === undefined) throw openedRunChanged(record.runId);
	if (outcome !== 'stored')
		throw new Error(
			`dbsp transition run ${record.runId} already has step-attempt events and cannot be authorized`,
		);
}

function runMetadataFromRow(
	row: Record<string, unknown>,
): TransitionRunMetadata {
	const {
		run_id,
		plan_digest,
		target_context_digest,
		database_id,
		core_version,
		replayability,
		started_at,
	} = row;
	if (
		typeof run_id !== 'string' ||
		typeof plan_digest !== 'string' ||
		typeof target_context_digest !== 'string' ||
		typeof database_id !== 'string' ||
		typeof core_version !== 'string'
	) {
		throw new Error('dbsp transition run row has an invalid shape');
	}
	const startedAt =
		started_at instanceof Date
			? started_at.toISOString()
			: typeof started_at === 'string'
				? started_at
				: String(started_at);
	if (
		replayability !== 'replayable' &&
		replayability !== 'non-replayable-generator-removal'
	)
		throw new Error('dbsp transition run row has an invalid replayability');
	const normalizedReplayability = replayability;
	return {
		runId: run_id,
		planDigest: plan_digest,
		targetContextDigest: target_context_digest,
		databaseId: database_id,
		coreVersion: core_version,
		startedAt,
		replayability: normalizedReplayability,
	};
}

function eventFromRow(row: Record<string, unknown>): TransitionJournalEvent {
	const {
		run_id,
		seq,
		event,
		step_id,
		operation_ref,
		operation_kind,
		recorded_at,
		record,
	} = row;
	if (
		typeof run_id !== 'string' ||
		!(typeof seq === 'number' || typeof seq === 'string') ||
		(event !== 'intent' && event !== 'completion' && event !== 'observed') ||
		typeof step_id !== 'string' ||
		typeof operation_ref !== 'string' ||
		!isRecord(operation_kind) ||
		!isRecord(record)
	) {
		throw new Error('dbsp transition journal row has an invalid shape');
	}
	const recordedAt =
		recorded_at instanceof Date
			? recorded_at.toISOString()
			: typeof recorded_at === 'string'
				? recorded_at
				: String(recorded_at);
	return {
		runId: run_id,
		seq: Number(seq),
		event,
		stepId: step_id,
		operationRef: operation_ref,
		operationKind:
			operation_kind as unknown as PhysicalOperation['operationKind'],
		recordedAt,
		record: record as unknown as TransitionJournalEvent['record'],
	};
}

export async function readTransitionJournal(
	executor: TransitionJournalQueryable,
	runId: string,
	options: { readonly ensure?: boolean } = {},
): Promise<TransitionRunJournal & { readonly plan: ProvenPlanShape }> {
	// Apply/recover load an already-planned run with `ensure: false`: creation
	// remains exclusive to planning, while verification is mandatory everywhere.
	if (options.ensure !== false) await ensureTransitionJournal(executor);
	else await verifyTransitionJournalShape(executor);
	const run = await executor.query(
		`SELECT run_id, plan_digest, target_context_digest, database_id, core_version, replayability, started_at ` +
			`FROM ${transitionRunTable()} WHERE run_id = $1`,
		[runId],
	);
	const runRow = run.rows[0];
	if (!runRow) {
		throw new Error(`dbsp transition run ${runId} was not found`);
	}
	const plan = await executor.query(
		`SELECT run_id, bound_run_id, plan FROM ${transitionRunPlanTable()} WHERE run_id = $1`,
		[runId],
	);
	const planRow = plan.rows[0];
	if (!planRow) {
		throw new Error(
			`dbsp transition run ${runId} has no persisted proven plan and is non-resumable`,
		);
	}
	if (planRow.run_id !== runId || planRow.bound_run_id !== runId) {
		throw new TransitionRunIdentityMismatchError();
	}
	const events = await executor.query(
		`SELECT run_id, seq::text AS seq, event, step_id, operation_ref, operation_kind, recorded_at, record ` +
			`FROM ${transitionJournalTable()} WHERE run_id = $1 ORDER BY seq`,
		[runId],
	);
	const authorizations = await executor.query(
		`SELECT run_id, policy, grants, digest, actor, authorized_at FROM ${transitionAuthorizationTable()} WHERE run_id = $1 ORDER BY seq`,
		[runId],
	);
	return {
		run: runMetadataFromRow(runRow),
		plan: planFromRow(planRow),
		events: events.rows.map(eventFromRow),
		authorizations: authorizations.rows.map((row) => {
			const policy = authorizationJsonArray(
				row.policy,
				'policy',
			) as TransitionRunAuthorization['policy'];
			const grants = authorizationJsonArray(
				row.grants,
				'grants',
			) as TransitionRunAuthorization['grants'];
			if (typeof row.digest !== 'string' || typeof row.actor !== 'string') {
				throw new Error(
					'dbsp transition authorization row has an invalid shape',
				);
			}
			const authorizedAt =
				row.authorized_at instanceof Date
					? row.authorized_at.toISOString()
					: String(row.authorized_at);
			return {
				runId,
				policy,
				grants,
				digest: row.digest,
				actor: row.actor,
				authorizedAt,
			};
		}),
	};
}

/**
 * Maps execution ids from durable attempt records back to their runs without
 * creating or validating journal storage. An absent journal is simply unable
 * to attribute any execution id.
 */
export async function readTransitionRunIdsForExecutionIds(
	executor: TransitionJournalQueryable,
	executionIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
	const requested = [...new Set(executionIds)];
	if (requested.length === 0) return new Map();
	const exists = await executor.query(
		'SELECT to_regclass($1) AS journal, to_regclass($2) AS plan',
		[
			`${DBSP_META_SCHEMA}.${DBSP_TRANSITION_JOURNAL_TABLE}`,
			`${DBSP_META_SCHEMA}.${DBSP_TRANSITION_RUN_PLAN_TABLE}`,
		],
	);
	if (exists.rows[0]?.journal == null || exists.rows[0]?.plan == null)
		return new Map();
	const result = await executor.query(
		`WITH attempt_runs AS (SELECT DISTINCT run_id FROM ${transitionJournalTable()} WHERE event IN ('intent', 'observed')), execution_attempts AS (` +
			`SELECT record ->> 'executionId' AS execution_id, run_id FROM ${transitionJournalTable()} WHERE event = 'intent' ` +
			`UNION ALL SELECT record #>> '{intent,executionId}' AS execution_id, run_id FROM ${transitionJournalTable()} WHERE event = 'observed' ` +
			`UNION ALL SELECT run_id AS execution_id, run_id FROM attempt_runs ` +
			`UNION ALL SELECT 'dbsp.generator.execution.' || attempt.run_id AS execution_id, attempt.run_id FROM attempt_runs attempt JOIN ${transitionRunPlanTable()} plan ON plan.run_id = attempt.run_id WHERE plan.plan ? 'generator'` +
			`) SELECT DISTINCT execution_id, run_id FROM execution_attempts WHERE execution_id = ANY($1::text[]) ORDER BY execution_id, run_id`,
		[requested],
	);
	const mapped = new Map<string, string[]>();
	for (const row of result.rows) {
		if (typeof row.execution_id !== 'string' || typeof row.run_id !== 'string')
			continue;
		const runs = mapped.get(row.execution_id) ?? [];
		if (!runs.includes(row.run_id)) runs.push(row.run_id);
		mapped.set(row.execution_id, runs);
	}
	return mapped;
}
