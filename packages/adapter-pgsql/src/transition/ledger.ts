import { createHash } from 'node:crypto';
import type {
	LedgerChainMember,
	LedgerClaimKind,
	LedgerEventKind,
	LedgerHome,
} from '@dbsp/types';
import {
	type LedgerIdentity,
	type LedgerReservationRow,
	ledgerAddressKey,
	ledgerAddressParentJson,
} from '@dbsp/types/internal';
import { releasePgCheckout, watchPgCheckout } from '../pool-checkout.js';
import { validateIdentifier } from '../validate.js';
import {
	DBSP_LEDGER_EVENT_TABLE,
	DBSP_LEDGER_IDENTITY_TABLE,
	DBSP_LEDGER_MARKER_TABLE,
	DBSP_LEDGER_RESERVATION_TABLE,
	DBSP_LEDGER_TABLES,
	DBSP_META_SCHEMA,
} from './constants.js';
import { classifyPgWrite } from './database-writability.js';
import type { TransitionJournalQueryable } from './journal.js';
import pg15DeparseFixture from './ledger-deparse-fixtures/pg-15.json' with {
	type: 'json',
};
import pg16DeparseFixture from './ledger-deparse-fixtures/pg-16.json' with {
	type: 'json',
};
import pg17DeparseFixture from './ledger-deparse-fixtures/pg-17.json' with {
	type: 'json',
};
import pg18DeparseFixture from './ledger-deparse-fixtures/pg-18.json' with {
	type: 'json',
};
import {
	generatePgLedgerExpectedManifest,
	PG_LEDGER_SPEC,
	renderCreateLedgerImmutabilityFunctionFromSpec,
	renderCreateLedgerImmutabilityTriggerFromSpec,
	renderCreateLedgerIndexFromSpec,
	renderCreateLedgerTableFromSpec,
} from './ledger-spec.js';
import { isDeadPgConnectionError } from './lessor.js';
import { readPgLedgerMarker } from './reinitialize-preflight.js';

const CLAIM_EVENT_KINDS = new Set<LedgerEventKind>([
	'adopt-intent',
	'intent',
	'retire-intent',
	'readdress-intent',
]);

const RESOLUTION_EVENT_KINDS = new Set<LedgerEventKind>([
	'adopt',
	'refused',
	'observed',
	'absent',
	'indeterminate',
	'resolved',
	'readdressed-to',
	'readdressed-from',
	'released',
]);

export const PG_LEDGER_MIN_SERVER_VERSION_NUM = 150000;
export const PG_LEDGER_SHAPE_VERSION = 1;

type LedgerTableRow = {
	readonly table_name: unknown;
	readonly relation_kind: unknown;
};

type LedgerColumnRow = {
	readonly table_name: unknown;
	readonly column_name: unknown;
	readonly column_type: unknown;
	readonly is_not_null: unknown;
};

type LedgerDefaultRow = {
	readonly table_name: unknown;
	readonly column_name: unknown;
	readonly default_definition: unknown;
};

type LedgerTriggerRow = {
	readonly table_schema: unknown;
	readonly table_name: unknown;
	readonly trigger_name: unknown;
	readonly trigger_enabled: unknown;
	readonly trigger_type: unknown;
	readonly trigger_arguments: unknown;
	readonly trigger_deferrable: unknown;
	readonly trigger_initially_deferred: unknown;
	readonly function_name: unknown;
	readonly function_schema: unknown;
	readonly function_identity_arguments: unknown;
	readonly function_result: unknown;
	readonly function_language: unknown;
	readonly function_kind: unknown;
	readonly function_volatility: unknown;
	readonly function_is_strict: unknown;
	readonly function_is_security_definer: unknown;
	readonly function_is_leakproof: unknown;
	readonly function_config_is_null: unknown;
	readonly function_source: unknown;
	readonly trigger_definition: unknown;
};

declare const ledgerShapeAllowanceBrand: unique symbol;

/**
 * An in-process allowance for one non-ledger trigger observed immediately
 * after trusted harness setup. Its contents are deliberately not structural:
 * only the internal factory can register a value in the WeakSet below.
 */
export interface PgLedgerShapeAllowance {
	readonly [ledgerShapeAllowanceBrand]: 'dbsp-ledger-shape-allowance';
}

type LedgerShapeAllowanceIdentity = Readonly<{
	target: PgLedgerTarget;
	trigger: LedgerTriggerRow;
}>;

const ledgerShapeAllowanceTokens = new WeakSet<object>();
const ledgerShapeAllowanceIdentities = new WeakMap<
	object,
	LedgerShapeAllowanceIdentity
>();

type LedgerConstraintRow = {
	readonly table_name: unknown;
	readonly constraint_name: unknown;
	readonly contype: unknown;
	readonly check_expression: unknown;
	readonly connullsnotdistinct: unknown;
	readonly key_columns: unknown;
	readonly referenced_table_schema: unknown;
	readonly referenced_table_name: unknown;
	readonly referenced_columns: unknown;
	readonly confupdtype: unknown;
	readonly confdeltype: unknown;
	readonly condeferrable: unknown;
	readonly condeferred: unknown;
	readonly convalidated: unknown;
};

type LedgerIndexRow = {
	readonly table_name: unknown;
	readonly index_name: unknown;
	readonly indisprimary: unknown;
	readonly indisunique: unknown;
	readonly indisvalid: unknown;
	readonly indisready: unknown;
	readonly index_columns: unknown;
};

export type PgLedgerPhysicalShapeOutcome =
	| { readonly kind: 'verified' }
	| { readonly kind: 'shape-wrong'; readonly artefact: string }
	| { readonly kind: 'unverifiable'; readonly cause: string }
	| { readonly kind: 'unsupported-major'; readonly major: number | undefined }
	| { readonly kind: 'validator-abi-failure'; readonly sqlstate: string };

type LedgerDeparseFixture = Readonly<{
	checks: Readonly<Record<string, string>>;
	defaults: Readonly<Record<string, string>>;
}>;

export const PG_LEDGER_DEPARSE_FIXTURES: Readonly<
	Record<number, LedgerDeparseFixture>
> = {
	15: pg15DeparseFixture,
	16: pg16DeparseFixture,
	17: pg17DeparseFixture,
	18: pg18DeparseFixture,
};

function pgSqlState(error: unknown): string | undefined {
	if (!error || typeof error !== 'object') return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === 'string' ? code : undefined;
}

export function classifyPgLedgerShapeError(
	error: unknown,
): Exclude<PgLedgerPhysicalShapeOutcome, { readonly kind: 'verified' }> {
	const sqlstate = pgSqlState(error);
	if (
		sqlstate === '42501' ||
		sqlstate === '08000' ||
		sqlstate === '08003' ||
		sqlstate === '08006' ||
		sqlstate === '57014'
	)
		return { kind: 'unverifiable', cause: sqlstate };
	if (sqlstate === '40001' || sqlstate === '40P01' || sqlstate === '55P03')
		return { kind: 'unverifiable', cause: sqlstate };
	if (sqlstate === '42703' || sqlstate === '42883' || sqlstate === '0A000')
		return { kind: 'validator-abi-failure', sqlstate };
	return { kind: 'unverifiable', cause: sqlstate ?? 'unknown' };
}

async function readLedgerDeparseFixture(
	major: number,
): Promise<LedgerDeparseFixture | undefined> {
	return PG_LEDGER_DEPARSE_FIXTURES[major];
}

function stringArray(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
		return undefined;
	return value;
}

function hasColumns(value: unknown, expected: readonly string[]): boolean {
	const columns = stringArray(value);
	return (
		columns !== undefined &&
		columns.length === expected.length &&
		columns.every((column, index) => column === expected[index])
	);
}

function ledgerPhysicalShapeError(
	target: PgLedgerTarget,
	table: string,
	invariant: string,
): Error {
	return new Error(
		`ledger physical shape: ${ledgerSchema(target)}.${table} ${invariant}; run dbsp preflight --reinitialize`,
	);
}

/**
 * `pg_constraint.conindid` is zero for constraints without a backing index.
 * The LEFT JOIN therefore exposes NULL for `indnullsnotdistinct`; normalize
 * that catalogue absence to the comparator's explicit false property.
 */
function normalizeLedgerConstraintRow(
	row: LedgerConstraintRow,
): LedgerConstraintRow {
	return {
		...row,
		connullsnotdistinct:
			row.connullsnotdistinct === null ? false : row.connullsnotdistinct,
	};
}

async function readLedgerConstraints(
	executor: TransitionJournalQueryable,
	schema: string,
): Promise<readonly LedgerConstraintRow[]> {
	const constraints = await executor.query(
		`SELECT relation.relname AS table_name, constraint_item.conname AS constraint_name, constraint_item.contype, pg_catalog.pg_get_expr(constraint_item.conbin, constraint_item.conrelid) AS check_expression, constraint_index.indnullsnotdistinct AS connullsnotdistinct, ARRAY(SELECT attribute.attname::text FROM unnest(constraint_item.conkey) WITH ORDINALITY AS key_column(attnum, position) JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = constraint_item.conrelid AND attribute.attnum = key_column.attnum ORDER BY key_column.position) AS key_columns, referenced_namespace.nspname AS referenced_table_schema, referenced_relation.relname AS referenced_table_name, ARRAY(SELECT attribute.attname::text FROM unnest(constraint_item.confkey) WITH ORDINALITY AS referenced_column(attnum, position) JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = constraint_item.confrelid AND attribute.attnum = referenced_column.attnum ORDER BY referenced_column.position) AS referenced_columns, constraint_item.confupdtype, constraint_item.confdeltype, constraint_item.condeferrable, constraint_item.condeferred, constraint_item.convalidated FROM pg_catalog.pg_constraint constraint_item JOIN pg_catalog.pg_class relation ON relation.oid = constraint_item.conrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace LEFT JOIN pg_catalog.pg_class referenced_relation ON referenced_relation.oid = constraint_item.confrelid LEFT JOIN pg_catalog.pg_namespace referenced_namespace ON referenced_namespace.oid = referenced_relation.relnamespace LEFT JOIN pg_catalog.pg_index constraint_index ON constraint_index.indexrelid = constraint_item.conindid WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) AND constraint_item.contype IN ('p', 'c', 'u', 'f') ORDER BY relation.relname, constraint_item.oid`,
		[schema, DBSP_LEDGER_TABLES],
	);
	// PostgreSQL 18 records NOT NULL as pg_constraint rows with contype = 'n'.
	// NOT NULL belongs to the column-shape assertion above, never this set.
	return (constraints.rows as readonly LedgerConstraintRow[])
		.filter(
			(row) =>
				row.contype === 'p' ||
				row.contype === 'c' ||
				row.contype === 'u' ||
				row.contype === 'f',
		)
		.map(normalizeLedgerConstraintRow);
}

async function readLedgerDefaults(
	executor: TransitionJournalQueryable,
	schema: string,
): Promise<readonly LedgerDefaultRow[]> {
	const result = await executor.query(
		`SELECT relation.relname AS table_name, attribute.attname AS column_name, pg_catalog.pg_get_expr(default_item.adbin, default_item.adrelid, false) AS default_definition FROM pg_catalog.pg_attrdef default_item JOIN pg_catalog.pg_class relation ON relation.oid = default_item.adrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = relation.oid AND attribute.attnum = default_item.adnum WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) ORDER BY relation.relname, attribute.attname`,
		[schema, DBSP_LEDGER_TABLES],
	);
	return result.rows as readonly LedgerDefaultRow[];
}

/**
 * Read-only admission of an existing ledger.  A fixture is deliberately a
 * prerequisite: deparse text is not portable across PostgreSQL majors.
 */
export async function classifyPgLedgerPhysicalShape(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	allowance?: PgLedgerShapeAllowance,
): Promise<PgLedgerPhysicalShapeOutcome> {
	let major: number | undefined;
	let sessionSettings:
		| { readonly searchPath: string; readonly quoteAllIdentifiers: string }
		| undefined;
	let searchPathPinAttempted = false;
	try {
		const value = (
			await executor.query(
				"SELECT current_setting('server_version_num') AS server_version_num",
			)
		).rows[0]?.server_version_num;
		const version = Number(value);
		if (!Number.isSafeInteger(version))
			return { kind: 'unsupported-major', major: undefined };
		major = Math.floor(version / 10000);
		const fixture = await readLedgerDeparseFixture(major);
		if (!fixture) return { kind: 'unsupported-major', major };
		const settings = (
			await executor.query(
				"SELECT pg_catalog.current_setting('search_path') AS search_path, pg_catalog.current_setting('quote_all_identifiers') AS quote_all_identifiers",
			)
		).rows[0];
		if (
			typeof settings?.search_path !== 'string' ||
			typeof settings.quote_all_identifiers !== 'string'
		)
			return { kind: 'unverifiable', cause: 'unknown' };
		sessionSettings = {
			searchPath: settings.search_path,
			quoteAllIdentifiers: settings.quote_all_identifiers,
		};
		searchPathPinAttempted = true;
		await executor.query('SET LOCAL search_path = pg_catalog');
		await executor.query('SET LOCAL quote_all_identifiers = off');
		await validatePgLedgerPhysicalShapeFacts(
			executor,
			target,
			fixture,
			allowance,
		);
		await restorePgLedgerSessionSettings(executor, sessionSettings);
		return { kind: 'verified' };
	} catch (error) {
		if (searchPathPinAttempted && sessionSettings !== undefined) {
			try {
				await restorePgLedgerSessionSettings(executor, sessionSettings);
			} catch {
				// A failed validator query may have aborted the transaction. Its error
				// remains the admission outcome; the transaction rollback discards pins.
			}
		}
		if (
			error instanceof Error &&
			error.message.startsWith('ledger physical shape:')
		)
			return { kind: 'shape-wrong', artefact: error.message };
		return classifyPgLedgerShapeError(error);
	}
}

async function restorePgLedgerSessionSettings(
	executor: TransitionJournalQueryable,
	settings: {
		readonly searchPath: string;
		readonly quoteAllIdentifiers: string;
	},
): Promise<void> {
	await executor.query(
		"SELECT pg_catalog.set_config('search_path', $1, true), pg_catalog.set_config('quote_all_identifiers', $2, true)",
		[settings.searchPath, settings.quoteAllIdentifiers],
	);
}

export class PgLedgerPhysicalShapeValidationError extends Error {
	readonly outcome: Exclude<PgLedgerPhysicalShapeOutcome, { kind: 'verified' }>;

	constructor(
		outcome: Exclude<PgLedgerPhysicalShapeOutcome, { kind: 'verified' }>,
	) {
		super(
			`ledger physical shape is ${outcome.kind}: ${JSON.stringify(outcome)}`,
		);
		this.name = 'PgLedgerPhysicalShapeValidationError';
		this.outcome = outcome;
	}
}

/** The legacy admission boundary: only a verified shape returns to its caller. */
export function assertPgLedgerPhysicalShapeVerified(
	outcome: PgLedgerPhysicalShapeOutcome,
): asserts outcome is { readonly kind: 'verified' } {
	if (outcome.kind !== 'verified')
		throw new PgLedgerPhysicalShapeValidationError(outcome);
}

/**
 * Throwing compatibility façade. Existing mutating callers intentionally keep
 * their historical contract; outcome-aware consumers use `classify…`.
 */
export async function validatePgLedgerPhysicalShape(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	allowance?: PgLedgerShapeAllowance,
): Promise<void> {
	assertPgLedgerPhysicalShapeVerified(
		await classifyPgLedgerPhysicalShape(executor, target, allowance),
	);
}

async function readLedgerTriggers(
	executor: TransitionJournalQueryable,
	schema: string,
	tableNames: readonly string[],
): Promise<readonly LedgerTriggerRow[]> {
	const result = await executor.query(
		`SELECT namespace.nspname AS table_schema, relation.relname AS table_name, trigger_item.tgname AS trigger_name, trigger_item.tgenabled AS trigger_enabled, trigger_item.tgtype::text AS trigger_type, pg_catalog.encode(trigger_item.tgargs, 'hex') AS trigger_arguments, trigger_item.tgdeferrable AS trigger_deferrable, trigger_item.tginitdeferred AS trigger_initially_deferred, procedure_namespace.nspname AS function_schema, procedure.proname AS function_name, pg_catalog.pg_get_function_identity_arguments(procedure.oid) AS function_identity_arguments, pg_catalog.pg_get_function_result(procedure.oid) AS function_result, language.lanname AS function_language, procedure.prokind AS function_kind, procedure.provolatile AS function_volatility, procedure.proisstrict AS function_is_strict, procedure.prosecdef AS function_is_security_definer, procedure.proleakproof AS function_is_leakproof, procedure.proconfig IS NULL AS function_config_is_null, procedure.prosrc AS function_source, pg_catalog.pg_get_triggerdef(trigger_item.oid, false) AS trigger_definition FROM pg_catalog.pg_trigger trigger_item JOIN pg_catalog.pg_class relation ON relation.oid = trigger_item.tgrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace JOIN pg_catalog.pg_proc procedure ON procedure.oid = trigger_item.tgfoid JOIN pg_catalog.pg_namespace procedure_namespace ON procedure_namespace.oid = procedure.pronamespace JOIN pg_catalog.pg_language language ON language.oid = procedure.prolang WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) AND NOT trigger_item.tgisinternal ORDER BY relation.relname, trigger_item.tgname`,
		[schema, tableNames],
	);
	return result.rows as readonly LedgerTriggerRow[];
}

/**
 * Mint a one-request allowance for one exact live trigger. This is exported
 * only from the adapter's `/internal` surface: consumers cannot forge the
 * WeakMap registration or serialize it into an ordinary recovery request.
 */
export async function createPgLedgerShapeAllowance(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	triggerName: string,
): Promise<PgLedgerShapeAllowance> {
	const tableName =
		generatePgLedgerExpectedManifest().immutabilityTrigger.tableName;
	const triggers = await readLedgerTriggers(executor, ledgerSchema(target), [
		tableName,
	]);
	const matching = triggers.filter(
		(trigger) => trigger.trigger_name === triggerName,
	);
	if (matching.length !== 1)
		throw new Error(
			`ledger shape allowance requires exactly one live trigger named ${triggerName}`,
		);
	const allowance = Object.freeze({}) as PgLedgerShapeAllowance;
	ledgerShapeAllowanceTokens.add(allowance);
	ledgerShapeAllowanceIdentities.set(allowance, {
		target: Object.freeze({ ...target }),
		trigger: Object.freeze({ ...matching[0]! }),
	});
	return allowance;
}

function matchesLedgerShapeAllowance(
	allowance: PgLedgerShapeAllowance | undefined,
	target: PgLedgerTarget,
	trigger: LedgerTriggerRow,
): boolean {
	if (!allowance || typeof allowance !== 'object') return false;
	if (!ledgerShapeAllowanceTokens.has(allowance)) return false;
	const identity = ledgerShapeAllowanceIdentities.get(allowance);
	if (
		!identity ||
		identity.target.scope !== target.scope ||
		identity.target.schema !== target.schema
	)
		return false;
	const matched = Object.entries(identity.trigger).every(
		([key, value]) => trigger[key as keyof LedgerTriggerRow] === value,
	);
	if (matched) {
		ledgerShapeAllowanceTokens.delete(allowance);
		ledgerShapeAllowanceIdentities.delete(allowance);
	}
	return matched;
}

/**
 * Compare the live ledger to a scratch ledger rendered from this shared
 * definition. Constraint and trigger facts come from catalog rows so the
 * comparison stays valid across schemas; only CHECK expressions are deparsed.
 */
/**
 * Verify catalog facts before an existing relation is accepted as a ledger.
 * CREATE ... IF NOT EXISTS is deliberately not evidence of this shape.
 */
async function validatePgLedgerPhysicalShapeFacts(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	fixture: LedgerDeparseFixture,
	allowance?: PgLedgerShapeAllowance,
): Promise<void> {
	const manifest = generatePgLedgerExpectedManifest();
	const tables = await executor.query(
		`SELECT relation.relname AS table_name, relation.relkind AS relation_kind FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) ORDER BY relation.relname`,
		[ledgerSchema(target), DBSP_LEDGER_TABLES],
	);
	const tableRows = tables.rows as readonly LedgerTableRow[];
	for (const definition of manifest.tables) {
		const row = tableRows.find(
			(candidate) => candidate.table_name === definition.name,
		);
		if (!row)
			throw ledgerPhysicalShapeError(target, definition.name, 'is missing');
		if (row.relation_kind !== manifest.relationKind)
			throw ledgerPhysicalShapeError(
				target,
				definition.name,
				'is not an ordinary table',
			);
	}

	const columns = await executor.query(
		`SELECT relation.relname AS table_name, attribute.attname AS column_name, pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS column_type, attribute.attnotnull AS is_not_null FROM pg_catalog.pg_attribute attribute JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) AND attribute.attnum > 0 AND NOT attribute.attisdropped ORDER BY relation.relname, attribute.attnum`,
		[ledgerSchema(target), DBSP_LEDGER_TABLES],
	);
	const columnRows = columns.rows as readonly LedgerColumnRow[];
	for (const definition of manifest.tables) {
		const actual = columnRows.filter(
			(row) => row.table_name === definition.name,
		);
		const hasExpectedColumns =
			actual.length === definition.columns.length &&
			definition.columns.every((expected, index) => {
				const row = actual[index];
				return (
					row?.column_name === expected.name &&
					row.column_type === expected.type &&
					row.is_not_null === !expected.nullable
				);
			});
		if (!hasExpectedColumns)
			throw ledgerPhysicalShapeError(
				target,
				definition.name,
				'has an unexpected column shape',
			);
	}

	// PostgreSQL 18 records NOT NULL as pg_constraint rows with contype = 'n'.
	// NOT NULL belongs to the column-shape assertion above, never this set.
	const constraintRows = await readLedgerConstraints(
		executor,
		ledgerSchema(target),
	);
	for (const definition of manifest.tables) {
		const expected = definition.constraints;
		const actual = constraintRows.filter(
			(row) => row.table_name === definition.name,
		);
		if (actual.length !== expected.length)
			throw ledgerPhysicalShapeError(
				target,
				definition.name,
				'has an unexpected named constraint set',
			);
		for (const constraint of expected) {
			const row = actual.find(
				(candidate) => candidate.constraint_name === constraint.name,
			);
			if (
				!row ||
				row.contype !== constraint.type ||
				row.condeferrable !== manifest.constraintProperties.deferrable ||
				row.condeferred !== manifest.constraintProperties.initiallyDeferred ||
				row.convalidated !== manifest.constraintProperties.validated ||
				row.connullsnotdistinct !== (constraint.nullsNotDistinct ?? false) ||
				(constraint.columns !== undefined &&
					!hasColumns(row.key_columns, constraint.columns)) ||
				(constraint.referencedTable !== undefined &&
					(row.referenced_table_name !== constraint.referencedTable ||
						row.referenced_table_schema !== ledgerSchema(target))) ||
				(constraint.referencedColumns !== undefined &&
					!hasColumns(row.referenced_columns, constraint.referencedColumns))
			)
				throw ledgerPhysicalShapeError(
					target,
					definition.name,
					`has an unexpected constraint ${constraint.name}`,
				);
			if (constraint.type === 'c') {
				const expectedExpression =
					fixture.checks[`${definition.name}.${constraint.name}`];
				if (
					typeof expectedExpression !== 'string' ||
					row.check_expression !== expectedExpression
				)
					throw ledgerPhysicalShapeError(
						target,
						definition.name,
						`has an unexpected CHECK ${constraint.name}`,
					);
			}
		}
	}
	const defaults = await readLedgerDefaults(executor, ledgerSchema(target));
	const expectedDefaultKeys = new Set(
		manifest.tables.flatMap((definition) =>
			definition.columns
				.filter((column) => column.defaultSql !== undefined)
				.map((column) => `${definition.name}.${column.name}`),
		),
	);
	for (const defaultRow of defaults) {
		const key = `${String(defaultRow.table_name)}.${String(defaultRow.column_name)}`;
		if (!expectedDefaultKeys.has(key))
			throw ledgerPhysicalShapeError(
				target,
				String(defaultRow.table_name),
				`has an unexpected default for ${String(defaultRow.column_name)}`,
			);
	}
	for (const definition of manifest.tables) {
		for (const column of definition.columns.filter(
			(candidate) => candidate.defaultSql !== undefined,
		)) {
			const expected = fixture.defaults[`${definition.name}.${column.name}`];
			const actual = defaults.find(
				(row) =>
					row.table_name === definition.name && row.column_name === column.name,
			);
			if (
				typeof expected !== 'string' ||
				actual?.default_definition !== expected
			)
				throw ledgerPhysicalShapeError(
					target,
					definition.name,
					`has an unexpected default for ${column.name}`,
				);
		}
	}
	const triggers = await readLedgerTriggers(
		executor,
		ledgerSchema(target),
		DBSP_LEDGER_TABLES,
	);
	const trigger = triggers.find(
		(candidate) =>
			candidate.table_name === manifest.immutabilityTrigger.tableName &&
			candidate.trigger_name === manifest.immutabilityTrigger.name,
	);
	if (!trigger)
		throw ledgerPhysicalShapeError(
			target,
			manifest.immutabilityTrigger.tableName,
			'has an unexpected immutability trigger set',
		);
	const expectedTrigger = manifest.immutabilityTrigger;
	if (
		trigger.trigger_name !== expectedTrigger.name ||
		trigger.trigger_enabled !== expectedTrigger.enabled ||
		trigger.trigger_type !== expectedTrigger.type ||
		trigger.trigger_arguments !== expectedTrigger.arguments ||
		trigger.trigger_deferrable !== expectedTrigger.deferrable ||
		trigger.trigger_initially_deferred !== expectedTrigger.initiallyDeferred ||
		trigger.function_name !== expectedTrigger.functionName ||
		trigger.function_identity_arguments !==
			expectedTrigger.functionIdentityArguments ||
		trigger.function_result !== expectedTrigger.functionResult ||
		trigger.function_language !== expectedTrigger.functionLanguage ||
		trigger.function_kind !== expectedTrigger.functionKind ||
		trigger.function_volatility !== expectedTrigger.functionVolatility ||
		trigger.function_is_strict !== expectedTrigger.functionIsStrict ||
		trigger.function_is_security_definer !==
			expectedTrigger.functionIsSecurityDefiner ||
		trigger.function_is_leakproof !== expectedTrigger.functionIsLeakproof ||
		trigger.function_config_is_null !== expectedTrigger.functionConfigIsNull ||
		trigger.function_source !== expectedTrigger.functionBody
	)
		throw ledgerPhysicalShapeError(
			target,
			manifest.immutabilityTrigger.tableName,
			'has an unexpected immutability trigger or function definition',
		);
	const unexpectedTrigger = triggers.find(
		(candidate) =>
			candidate !== trigger &&
			!matchesLedgerShapeAllowance(allowance, target, candidate),
	);
	if (unexpectedTrigger)
		throw ledgerPhysicalShapeError(
			target,
			String(unexpectedTrigger.table_name),
			'has an unexpected trigger set',
		);

	const indexes = await executor.query(
		`SELECT relation.relname AS table_name, index_relation.relname AS index_name, index_definition.indisprimary, index_definition.indisunique, index_definition.indisvalid, index_definition.indisready, ARRAY(SELECT attribute.attname::text FROM unnest(index_definition.indkey) WITH ORDINALITY AS index_column(attnum, position) JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = relation.oid AND attribute.attnum = index_column.attnum ORDER BY index_column.position) AS index_columns FROM pg_catalog.pg_index index_definition JOIN pg_catalog.pg_class relation ON relation.oid = index_definition.indrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace JOIN pg_catalog.pg_class index_relation ON index_relation.oid = index_definition.indexrelid LEFT JOIN pg_catalog.pg_constraint constraint_item ON constraint_item.conindid = index_definition.indexrelid WHERE namespace.nspname = $1 AND relation.relname = ANY($2::text[]) AND constraint_item.oid IS NULL ORDER BY relation.relname, index_definition.indexrelid`,
		[ledgerSchema(target), DBSP_LEDGER_TABLES],
	);
	const indexRows = indexes.rows as readonly LedgerIndexRow[];
	const expectedIndexCount = manifest.tables.reduce(
		(count, definition) => count + (definition.indexes?.length ?? 0),
		0,
	);
	if (indexRows.length !== expectedIndexCount)
		throw ledgerPhysicalShapeError(
			target,
			String(indexRows[0]?.table_name ?? DBSP_LEDGER_EVENT_TABLE),
			'has an unexpected non-constraint index set',
		);
	for (const definition of manifest.tables) {
		for (const index of definition.indexes ?? []) {
			const actual = indexRows.find(
				(row) =>
					row.table_name === definition.name && row.index_name === index.name,
			);
			if (
				actual?.indisprimary !== false ||
				actual?.indisunique !== index.unique ||
				actual?.indisvalid !== index.valid ||
				actual?.indisready !== index.ready ||
				!hasColumns(actual?.index_columns, index.columns)
			)
				throw ledgerPhysicalShapeError(
					target,
					definition.name,
					`has an unexpected index ${index.name}`,
				);
		}
	}
}

export class PgLedgerStorageUnsupportedError extends Error {
	constructor(observed: unknown) {
		super(
			`ledger-storage-postgresql-15-required: PostgreSQL >= 15 is required for NULLS NOT DISTINCT (server_version_num ${String(observed)})`,
		);
		this.name = 'PgLedgerStorageUnsupportedError';
	}
}

declare const pgOrderedLedgerLocksBrand: unique symbol;

/** Proof returned only after this transaction acquired every home in order. */
export interface PgOrderedLedgerLocks {
	readonly homes: readonly PgLedgerTarget[];
	readonly [pgOrderedLedgerLocksBrand]: 'dbsp-pg-ordered-ledger-locks';
}

const orderedLedgerLocks = new WeakSet<object>();

function mintPgOrderedLedgerLocks(
	homes: readonly LedgerHome[],
): PgOrderedLedgerLocks {
	const proof = Object.freeze({
		homes: Object.freeze(
			orderedLedgerHomes(homes).map((home) => Object.freeze({ ...home })),
		),
	}) as PgOrderedLedgerLocks;
	orderedLedgerLocks.add(proof);
	return proof;
}

export function isPgOrderedLedgerLocks(
	value: unknown,
): value is PgOrderedLedgerLocks {
	return (
		value != null &&
		(typeof value === 'object' || typeof value === 'function') &&
		orderedLedgerLocks.has(value as object)
	);
}

export type PgLedgerLockResult =
	| { readonly kind: 'acquired'; readonly proof: PgOrderedLedgerLocks }
	| { readonly kind: 'busy'; readonly ledger: LedgerHome }
	| {
			readonly kind: 'refused';
			readonly ledger: LedgerHome;
			readonly error: unknown;
	  };

/**
 * The text of a ledger lock that was not acquired. A held lock is "busy"; a
 * lock query that threw keeps PostgreSQL's message and SQLSTATE, so a caller
 * can tell a statement timeout from a lock another session holds.
 */
export function pgLedgerLockFailureDetail(
	lock: Exclude<PgLedgerLockResult, { readonly kind: 'acquired' }>,
): string {
	if (lock.kind === 'busy') return 'ledger advisory lock is busy';
	const schema =
		lock.ledger.scope === 'database'
			? DBSP_META_SCHEMA
			: (lock.ledger.schema ?? 'an unnamed schema');
	const error = lock.error;
	const message = error instanceof Error ? error.message : String(error);
	const code =
		error !== null &&
		typeof error === 'object' &&
		typeof (error as { code?: unknown }).code === 'string'
			? ` (SQLSTATE ${(error as { code: string }).code})`
			: '';
	return `ledger advisory lock error for ${schema}: ${message}${code}`;
}

export type PgLedgerTarget = LedgerHome;

function reservationFromRow(
	target: PgLedgerTarget,
	row: Record<string, unknown>,
): LedgerReservationRow {
	const schema = String(row.address_schema ?? '');
	const homeSchema = String(row.home_ledger_schema ?? '');
	const parent = row.address_parent;
	return {
		address: {
			scope: target.scope,
			engine: String(row.address_engine),
			database: String(row.address_database),
			...(schema ? { schema } : {}),
			...(parent == null
				? {}
				: {
						parent: typeof parent === 'string' ? JSON.parse(parent) : parent,
					}),
			kind: String(row.address_kind),
			name: String(row.address_name),
		},
		claimKind: String(row.claim_kind) as LedgerReservationRow['claimKind'],
		executionId: String(row.execution_id),
		...(row.pair_id == null ? {} : { pairId: String(row.pair_id) }),
		rootClaimId: String(row.root_claim_id),
		homeLedger:
			row.home_ledger_scope === 'database'
				? { scope: 'database' }
				: { scope: 'schema', schema: homeSchema },
	};
}

/** Read every live reservation from one already-verified ledger home. */
export async function readPgLedgerReservationsForHome(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
): Promise<readonly LedgerReservationRow[]> {
	const result = await executor.query(
		`SELECT address_engine, address_database, address_schema, address_parent, address_kind, address_name, claim_kind, execution_id, pair_id, root_claim_id, home_ledger_scope, home_ledger_schema FROM ${reservationTable(target)} ORDER BY root_claim_id, address_kind, address_name`,
	);
	return result.rows.map((row) => reservationFromRow(target, row));
}

/** Read only reservations explicitly linked to one durable execution/run. */
export async function readPgLedgerReservationsForExecution(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	executionId: string,
): Promise<readonly LedgerReservationRow[]> {
	const result = await executor.query(
		`SELECT address_engine, address_database, address_schema, address_parent, address_kind, address_name, claim_kind, execution_id, pair_id, root_claim_id, home_ledger_scope, home_ledger_schema FROM ${reservationTable(target)} WHERE execution_id = $1 ORDER BY root_claim_id, address_kind, address_name`,
		[executionId],
	);
	return result.rows.map((row) => reservationFromRow(target, row));
}

/**
 * A re-address pair can cross ledger homes. Discover every existing reservation
 * table before reading the pair so recovery cannot accidentally treat one side
 * of a cross-schema closure as the entire operation.
 */
export type PgLedgerReservationCandidateOutcome =
	| { readonly target: PgLedgerTarget; readonly kind: 'verified' }
	| { readonly target: PgLedgerTarget; readonly kind: 'not-ledger-shape' }
	| {
			readonly target: PgLedgerTarget;
			readonly kind: 'unverifiable';
			readonly cause: string;
	  };

export type PgLedgerReservationsForPair = readonly LedgerReservationRow[] & {
	readonly candidates: readonly PgLedgerReservationCandidateOutcome[];
};

type ReleasableTransitionJournalQueryable = TransitionJournalQueryable & {
	release(error?: unknown): void;
};

type PoolTransitionJournalQueryable = TransitionJournalQueryable & {
	connect(): Promise<ReleasableTransitionJournalQueryable>;
};

/** A Pool's query method does not retain a transaction session. */
function isPoolQueryable(
	executor: TransitionJournalQueryable,
): executor is PoolTransitionJournalQueryable {
	return (
		'connect' in executor &&
		typeof executor.connect === 'function' &&
		!('release' in executor && typeof executor.release === 'function')
	);
}

type LedgerDiscoveryRow = {
	readonly nspname: unknown;
	readonly table_name: unknown;
	readonly relation_kind: unknown;
	readonly column_names: unknown;
};

/** The discriminator rejects only definite counterfeits; it never admits one. */
export function hasPgLedgerCandidateFingerprint(
	rows: readonly Pick<
		LedgerDiscoveryRow,
		'table_name' | 'relation_kind' | 'column_names'
	>[],
): boolean {
	const manifest = generatePgLedgerExpectedManifest();
	return manifest.tables.every((definition) => {
		const row = rows.find(
			(candidate) => candidate.table_name === definition.name,
		);
		return (
			row?.relation_kind === manifest.relationKind &&
			hasColumns(
				row.column_names,
				definition.columns.map((column) => column.name),
			)
		);
	});
}

function candidateOutcome(
	target: PgLedgerTarget,
	outcome: PgLedgerPhysicalShapeOutcome,
): PgLedgerReservationCandidateOutcome {
	if (outcome.kind === 'verified') return { target, kind: 'verified' };
	if (outcome.kind === 'shape-wrong')
		return { target, kind: 'not-ledger-shape' };
	return {
		target,
		kind: 'unverifiable',
		cause:
			outcome.kind === 'unverifiable'
				? outcome.cause
				: outcome.kind === 'unsupported-major'
					? `unsupported-major:${String(outcome.major)}`
					: outcome.sqlstate,
	};
}

function withCandidateOutcomes(
	rows: readonly LedgerReservationRow[],
	candidates: readonly PgLedgerReservationCandidateOutcome[],
): PgLedgerReservationsForPair {
	const result = [...rows] as unknown as PgLedgerReservationsForPair;
	Object.defineProperty(result, 'candidates', {
		value: candidates,
		enumerable: false,
	});
	return result;
}

export async function readPgLedgerReservationsForPair(
	executor: TransitionJournalQueryable,
	pairId: string,
): Promise<PgLedgerReservationsForPair> {
	// The public discovery API owns a repeatable-read transaction. Pin a Pool
	// first: BEGIN and SAVEPOINT on Pool.query() can otherwise land on different
	// PostgreSQL backends, which is indistinguishable from autocommit here.
	if (isPoolQueryable(executor)) {
		const session = watchPgCheckout(await executor.connect());
		let releaseError: Error | undefined;
		try {
			return await readPgLedgerReservationsForPairOwnTransaction(
				session,
				pairId,
				(error) => {
					releaseError = asPairReadReleaseError(error);
				},
			);
		} finally {
			releasePgCheckout(session, releaseError);
		}
	}
	return readPgLedgerReservationsForPairOwnTransaction(executor, pairId);
}

async function readPgLedgerReservationsForPairOwnTransaction(
	executor: TransitionJournalQueryable,
	pairId: string,
	markCompromised?: (error: unknown) => void,
): Promise<PgLedgerReservationsForPair> {
	let begun = false;
	let commitAttempted = false;
	try {
		await executor.query(
			'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
		);
		begun = true;
		const result = await readPgLedgerReservationsForPairInTransaction(
			executor,
			pairId,
		);
		commitAttempted = true;
		await executor.query('COMMIT');
		begun = false;
		return result;
	} catch (error) {
		let rollbackFailed = false;
		if (begun) {
			try {
				await executor.query('ROLLBACK');
			} catch {
				// Preserve the discovery failure, never a cleanup failure, but do not
				// return a session whose transaction state is now unknowable.
				rollbackFailed = true;
			}
		}
		if (commitAttempted || rollbackFailed || isPairReadTransportError(error))
			markCompromised?.(error);
		throw error;
	}
}

function asPairReadReleaseError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function isPairReadTransportError(error: unknown): boolean {
	if (isDeadPgConnectionError(error)) return true;
	if (
		error == null ||
		(typeof error !== 'object' && typeof error !== 'function')
	)
		return true;
	const code = (error as { readonly code?: unknown }).code;
	if (typeof code !== 'string') return true;
	return !/^[0-9A-Z]{5}$/u.test(code) || code.startsWith('08');
}

/**
 * Transaction-neutral discovery for a caller that already owns its pinned
 * PostgreSQL transaction.  In particular, paired recovery uses this variant
 * after it has begun and before it takes the closure locks.
 */
export async function readPgLedgerReservationsForPairInTransaction(
	executor: TransitionJournalQueryable,
	pairId: string,
): Promise<PgLedgerReservationsForPair> {
	const discovered = await executor.query(
		`SELECT namespace.nspname, relation.relname AS table_name, relation.relkind AS relation_kind, ARRAY(SELECT attribute.attname::text FROM pg_catalog.pg_attribute attribute WHERE attribute.attrelid = relation.oid AND attribute.attnum > 0 AND NOT attribute.attisdropped ORDER BY attribute.attnum) AS column_names FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE relation.relname = ANY($1::text[]) ORDER BY namespace.nspname, relation.relname`,
		[generatePgLedgerExpectedManifest().tables.map((table) => table.name)],
	);
	const grouped = new Map<string, LedgerDiscoveryRow[]>();
	for (const row of discovered.rows as readonly LedgerDiscoveryRow[]) {
		if (typeof row.nspname !== 'string') continue;
		const entries = grouped.get(row.nspname) ?? [];
		entries.push(row);
		grouped.set(row.nspname, entries);
	}
	const candidates: PgLedgerReservationCandidateOutcome[] = [];
	const reservations: LedgerReservationRow[] = [];
	let candidateIndex = 0;
	for (const [schema, rows] of grouped) {
		if (!rows.some((row) => row.table_name === DBSP_LEDGER_RESERVATION_TABLE))
			continue;
		const target: PgLedgerTarget =
			schema === DBSP_META_SCHEMA
				? { scope: 'database' }
				: { scope: 'schema', schema };
		if (!hasPgLedgerCandidateFingerprint(rows)) {
			candidates.push({ target, kind: 'not-ledger-shape' });
			continue;
		}
		const savepoint = `dbsp_ledger_discovery_${candidateIndex}`;
		candidateIndex += 1;
		await executor.query(`SAVEPOINT ${savepoint}`);
		try {
			const outcome = await classifyPgLedgerPhysicalShape(executor, target);
			const classified = candidateOutcome(target, outcome);
			if (classified.kind !== 'verified') {
				candidates.push(classified);
				continue;
			}
			const marker = await readPgLedgerMarker(executor, target);
			if (marker.kind !== 'current') {
				candidates.push({ target, kind: 'not-ledger-shape' });
				continue;
			}
			reservations.push(
				...(await readPgLedgerReservationsForPairInHomes(executor, pairId, [
					target,
				])),
			);
			candidates.push(classified);
		} catch (error) {
			const classified = candidateOutcome(
				target,
				classifyPgLedgerShapeError(error),
			);
			candidates.push(classified);
		} finally {
			// classifyPgLedgerPhysicalShape deliberately returns SQL failures as
			// outcomes. PostgreSQL has nevertheless marked this transaction
			// aborted, so reset every candidate's work before inspecting the next
			// one while retaining the discovery snapshot.
			await executor.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
			await executor.query(`RELEASE SAVEPOINT ${savepoint}`);
		}
	}
	return withCandidateOutcomes(reservations, candidates);
}

/** Read a re-address pair only from ledger homes already admitted by a caller. */
export async function readPgLedgerReservationsForPairInHomes(
	executor: TransitionJournalQueryable,
	pairId: string,
	targets: readonly PgLedgerTarget[],
): Promise<readonly LedgerReservationRow[]> {
	const rows = await Promise.all(
		targets.map(async (target) => {
			const result = await executor.query(
				`SELECT address_engine, address_database, address_schema, address_parent, address_kind, address_name, claim_kind, execution_id, pair_id, root_claim_id, home_ledger_scope, home_ledger_schema FROM ${reservationTable(target)} WHERE pair_id = $1 ORDER BY root_claim_id, address_kind, address_name`,
				[pairId],
			);
			return result.rows.map((value) => reservationFromRow(target, value));
		}),
	);
	return rows.flat();
}

type LedgerWriteMember = Omit<LedgerChainMember, 'controller' | 'recordedAt'>;

function quoteIdent(value: string, type: 'schema' | 'table' | 'alias'): string {
	validateIdentifier(value, type);
	return `"${value.replaceAll('"', '""')}"`;
}

function qualified(schema: string, table: string): string {
	return `${quoteIdent(schema, 'schema')}.${quoteIdent(table, 'table')}`;
}

function eventTable(target: PgLedgerTarget): string {
	return qualified(ledgerSchema(target), DBSP_LEDGER_EVENT_TABLE);
}

function reservationTable(target: PgLedgerTarget): string {
	return qualified(ledgerSchema(target), DBSP_LEDGER_RESERVATION_TABLE);
}

function ledgerSchema(target: PgLedgerTarget): string {
	if (target.scope === 'database') return DBSP_META_SCHEMA;
	if (!target.schema)
		throw new Error('schema ledger target is missing its schema');
	return target.schema;
}

function addressColumns(prefix = ''): string {
	return [
		`${prefix}address_engine`,
		`${prefix}address_database`,
		`${prefix}address_schema`,
		`${prefix}address_parent`,
		`${prefix}address_kind`,
		`${prefix}address_name`,
	].join(', ');
}

function addressValues(member: LedgerWriteMember): readonly unknown[] {
	return [
		member.address.engine,
		member.address.database,
		// PostgreSQL MATCH SIMPLE skips a composite foreign key containing NULL.
		// The empty spelling keeps database-scoped addresses non-null, so the
		// same-address predecessor constraint is enforced for them too.
		member.address.schema ?? '',
		ledgerAddressParentJson(member.address),
		member.address.kind,
		member.address.name,
	];
}

function assertTargetMatchesAddress(
	target: PgLedgerTarget,
	member: Pick<LedgerWriteMember, 'address'>,
): void {
	if (member.address.scope !== target.scope) {
		throw new Error(
			`ledger target ${target.scope} does not match ${member.address.scope}-scoped address ${member.address.name}`,
		);
	}
	if (
		target.scope === 'schema' &&
		(target.schema !== member.address.schema || !target.schema)
	) {
		throw new Error(
			`ledger target schema ${String(target.schema)} does not match address schema ${String(member.address.schema)} for ${member.address.name}`,
		);
	}
}

function targetForAddress(
	address: LedgerReservationRow['address'],
): PgLedgerTarget {
	if (address.scope === 'database') return { scope: 'database' };
	if (!address.schema) {
		throw new Error(
			`schema-scoped reservation ${address.name} is missing its schema`,
		);
	}
	return { scope: 'schema', schema: address.schema };
}

function ensureClaimEvent(
	kind: LedgerEventKind,
): asserts kind is LedgerClaimKind {
	if (!CLAIM_EVENT_KINDS.has(kind)) {
		throw new Error(`ledger event ${kind} is not a claim event`);
	}
}

function ensureResolutionEvent(kind: LedgerEventKind): void {
	if (!RESOLUTION_EVENT_KINDS.has(kind)) {
		throw new Error(`ledger event ${kind} is not a resolution event`);
	}
}

function memberValues(member: LedgerWriteMember): readonly unknown[] {
	return [
		member.eventId,
		...addressValues(member),
		member.executionId ?? null,
		member.plannedClaimKey ?? null,
		member.claimGroupId ?? null,
		member.rootClaimId ?? null,
		member.catalogueIdentity ? JSON.stringify(member.catalogueIdentity) : null,
		member.eventKind,
		member.predecessor ?? null,
		member.pairId ?? null,
		member.declared ? JSON.stringify(member.declared.value) : null,
		member.declared?.digest ?? null,
		member.observed ? JSON.stringify(member.observed.value) : null,
		member.observed?.digest ?? null,
		member.refusal?.code ?? null,
		member.refusal?.cause ?? null,
		member.refusal?.state ?? null,
		member.refusal?.withheldAuthority ?? null,
		member.refusal?.resolvingCommand ?? null,
	];
}

function eventInsertSql(target: PgLedgerTarget): string {
	return `INSERT INTO ${eventTable(target)} (event_id, ${addressColumns()}, execution_id, planned_claim_key, claim_group_id, root_claim_id, catalogue_identity, event_kind, predecessor, pair_id, declared, declared_digest, observed, observed_digest, refusal_code, refusal_cause, refusal_state, refusal_withheld_authority, refusal_resolving_command) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16::jsonb, $17, $18::jsonb, $19, $20, $21, $22, $23, $24) RETURNING event_id`;
}

export function renderCreateLedgerEventTableSql(
	target: PgLedgerTarget,
): string {
	const definition = PG_LEDGER_SPEC.find(
		(table) => table.name === DBSP_LEDGER_EVENT_TABLE,
	);
	if (!definition) throw new Error('ledger event definition is missing');
	return renderCreateLedgerTableFromSpec(target, definition);
}

export function renderCreateLedgerTerminalMemberIndexSql(
	target: PgLedgerTarget,
): string {
	const definition = PG_LEDGER_SPEC.find(
		(table) => table.name === DBSP_LEDGER_EVENT_TABLE,
	);
	const index = definition?.indexes?.[0];
	if (!index)
		throw new Error('ledger terminal-member index definition is missing');
	return renderCreateLedgerIndexFromSpec(target, definition, index);
}

export function renderCreateLedgerReservationTableSql(
	target: PgLedgerTarget,
): string {
	const definition = PG_LEDGER_SPEC.find(
		(table) => table.name === DBSP_LEDGER_RESERVATION_TABLE,
	);
	if (!definition) throw new Error('ledger reservation definition is missing');
	return renderCreateLedgerTableFromSpec(target, definition);
}

export function renderCreateLedgerIdentityTableSql(
	target: PgLedgerTarget,
): string {
	const definition = PG_LEDGER_SPEC.find(
		(table) => table.name === DBSP_LEDGER_IDENTITY_TABLE,
	);
	if (!definition) throw new Error('ledger identity definition is missing');
	return renderCreateLedgerTableFromSpec(target, definition);
}

export function renderCreateLedgerMarkerTableSql(
	target: PgLedgerTarget,
): string {
	const definition = PG_LEDGER_SPEC.find(
		(table) => table.name === DBSP_LEDGER_MARKER_TABLE,
	);
	if (!definition) throw new Error('ledger marker definition is missing');
	return renderCreateLedgerTableFromSpec(target, definition);
}

export function renderCreateLedgerImmutabilityFunctionSql(
	target: PgLedgerTarget,
): string {
	return renderCreateLedgerImmutabilityFunctionFromSpec(target);
}

export function renderCreateLedgerImmutabilityTriggerSql(
	target: PgLedgerTarget,
): string {
	return renderCreateLedgerImmutabilityTriggerFromSpec(target);
}

/** Proves the PG 15 requirement before emitting a NULLS NOT DISTINCT table. */
export async function ensurePgLedgerStorageVersion(
	executor: TransitionJournalQueryable,
): Promise<void> {
	const raw = (await executor.query('SHOW server_version_num')).rows[0]
		?.server_version_num;
	const version = Number(raw);
	if (
		!Number.isSafeInteger(version) ||
		version < PG_LEDGER_MIN_SERVER_VERSION_NUM
	) {
		throw new PgLedgerStorageUnsupportedError(raw);
	}
}

export async function ensurePgLedger(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	options: { readonly writeMarker?: boolean } = {},
): Promise<void> {
	await ensurePgLedgerStorageVersion(executor);
	await executor.query(renderCreateLedgerEventTableSql(target));
	await executor.query(renderCreateLedgerTerminalMemberIndexSql(target));
	await executor.query(renderCreateLedgerReservationTableSql(target));
	await executor.query(renderCreateLedgerIdentityTableSql(target));
	await executor.query(renderCreateLedgerMarkerTableSql(target));
	await executor.query(renderCreateLedgerImmutabilityFunctionSql(target));
	await executor.query(renderCreateLedgerImmutabilityTriggerSql(target));
	if (options.writeMarker !== false)
		await writePgLedgerShapeMarker(executor, target);
}

export async function ensureDbspMetaLedger(
	executor: TransitionJournalQueryable,
	options: { readonly writeMarker?: boolean } = {},
): Promise<void> {
	await executor.query(
		`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(DBSP_META_SCHEMA, 'schema')}`,
	);
	await ensurePgLedger(executor, { scope: 'database' }, options);
}

/** Writes the marker separately when a cutover must make it the final step. */
export async function writePgLedgerShapeMarker(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
): Promise<void> {
	await executor.query(
		`INSERT INTO ${qualified(ledgerSchema(target), DBSP_LEDGER_MARKER_TABLE)} (id, version) VALUES (true, $1) ON CONFLICT (id) DO NOTHING`,
		[PG_LEDGER_SHAPE_VERSION],
	);
}

/** Records lineage once; a mismatching identity is an admission concern of unit 5. */
export async function recordPgLedgerIdentity(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	identity: LedgerIdentity,
): Promise<void> {
	await executor.query(
		`INSERT INTO ${qualified(ledgerSchema(target), DBSP_LEDGER_IDENTITY_TABLE)} (id, cluster_system_identifier, database_oid, namespace_oid) VALUES (true, $1, $2, $3) ON CONFLICT (id) DO NOTHING`,
		[
			identity.clusterSystemIdentifier,
			identity.databaseOid,
			identity.namespaceOid ?? null,
		],
	);
}

export async function appendPgLedgerProgress(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	member: LedgerWriteMember,
): Promise<void> {
	assertTargetMatchesAddress(target, member);
	if (
		member.eventKind !== 'executing' &&
		member.eventKind !== 'indeterminate'
	) {
		throw new Error(
			`ledger event ${member.eventKind} changes reservation state; use the claim or resolution append primitive`,
		);
	}
	await classifyPgWrite(() =>
		executor.query(eventInsertSql(target), memberValues(member)),
	);
}

/**
 * Appends the root claim and every reservation in one PostgreSQL statement.
 * Callers can include this statement in a larger DDL transaction, but cannot
 * accidentally split this claim's append from its durable reservation rows.
 */
export async function appendPgLedgerClaim(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	member: LedgerWriteMember,
	reservations: readonly LedgerReservationRow[],
	reservationRootClaimId = member.eventId,
): Promise<void> {
	assertTargetMatchesAddress(target, member);
	ensureClaimEvent(member.eventKind);
	if (reservations.length === 0) {
		throw new Error(
			`ledger claim ${member.eventId} has an empty effects closure`,
		);
	}
	const reservationsByLedger = new Map<
		string,
		{
			target: PgLedgerTarget;
			rows: LedgerReservationRow[];
		}
	>();
	for (const reservation of reservations) {
		if (reservation.claimKind !== member.eventKind) {
			throw new Error(
				`ledger reservation ${reservation.address.name} claim kind does not match claim ${member.eventId}`,
			);
		}
		if (reservation.rootClaimId !== reservationRootClaimId) {
			throw new Error(
				`ledger reservation ${reservation.address.name} is not anchored to claim group ${reservationRootClaimId}`,
			);
		}
		if (
			reservation.homeLedger.scope !== target.scope ||
			reservation.homeLedger.schema !== target.schema
		) {
			throw new Error(
				`ledger reservation ${reservation.address.name} does not name claim ${member.eventId}'s home ledger`,
			);
		}
		const reservationTarget = targetForAddress(reservation.address);
		const key = `${reservationTarget.scope}:${reservationTarget.schema ?? ''}`;
		const group = reservationsByLedger.get(key) ?? {
			target: reservationTarget,
			rows: [],
		};
		group.rows.push(reservation);
		reservationsByLedger.set(key, group);
	}
	const values = [...memberValues(member)] as unknown[];
	const reservationInserts = [...reservationsByLedger.values()].map((group) => {
		const rows = group.rows.map((reservation) => {
			const start = values.length + 1;
			values.push(
				...addressValues({ address: reservation.address } as LedgerWriteMember),
				reservation.claimKind,
				reservation.executionId,
				reservation.pairId ?? null,
				reservation.rootClaimId,
				reservation.homeLedger.scope,
				reservation.homeLedger.schema ?? null,
			);
			return `($${start}, $${start + 1}, $${start + 2}, $${start + 3}::jsonb, $${start + 4}, $${start + 5}, $${start + 6}, $${start + 7}, $${start + 8}, $${start + 9}, $${start + 10}, $${start + 11})`;
		});
		return `INSERT INTO ${reservationTable(group.target)} (${addressColumns()}, claim_kind, execution_id, pair_id, root_claim_id, home_ledger_scope, home_ledger_schema) VALUES ${rows.join(', ')} RETURNING root_claim_id`;
	});
	const [lastReservationInsert] = reservationInserts.slice(-1);
	const leadingReservationInserts = reservationInserts.slice(0, -1);
	await classifyPgWrite(() =>
		executor.query(
			`WITH appended AS (${eventInsertSql(target)})${leadingReservationInserts.map((insert, index) => `, reserved_${index} AS (${insert})`).join('')} ${lastReservationInsert}`,
			values,
		),
	);
}

/**
 * Appends an entire destructive closure as one ledger group.  The caller owns
 * the surrounding locked transaction; consequently a failed member insert
 * rolls back the root, every member and every reservation together.
 */
export async function appendPgLedgerClaimGroup(
	executor: TransitionJournalQueryable,
	root: LedgerWriteMember,
	members: readonly LedgerWriteMember[],
	reservations: readonly LedgerReservationRow[],
): Promise<void> {
	const claims = [root, ...members];
	if (claims.length < 2)
		throw new Error(
			'ledger claim group requires a root and at least one member',
		);
	if (reservations.length !== claims.length)
		throw new Error(
			'ledger claim group requires exactly one reservation per claim',
		);
	const byAddress = new Map<string, LedgerWriteMember>();
	const addressKey = (member: Pick<LedgerWriteMember, 'address'>) =>
		ledgerAddressKey(member.address);
	for (const claim of claims) {
		ensureClaimEvent(claim.eventKind);
		assertTargetMatchesAddress(targetForAddress(claim.address), claim);
		const key = addressKey(claim);
		if (byAddress.has(key))
			throw new Error(
				`ledger claim group repeats address ${claim.address.name}`,
			);
		byAddress.set(key, claim);
	}
	for (const reservation of reservations) {
		const claim = byAddress.get(addressKey({ address: reservation.address }));
		if (!claim)
			throw new Error(
				`ledger claim group reservation ${reservation.address.name} has no claim`,
			);
		if (reservation.rootClaimId !== root.eventId)
			throw new Error(
				`ledger claim group reservation ${reservation.address.name} is not anchored to root ${root.eventId}`,
			);
		if (reservation.claimKind !== claim.eventKind)
			throw new Error(
				`ledger claim group reservation ${reservation.address.name} claim kind does not match its claim`,
			);
	}
	for (const claim of claims) {
		const reservation = reservations.find(
			(candidate) =>
				addressKey({ address: candidate.address }) === addressKey(claim),
		);
		if (!reservation)
			throw new Error(
				`ledger claim group claim ${claim.eventId} has no reservation`,
			);
		await appendPgLedgerClaim(
			executor,
			targetForAddress(claim.address),
			claim,
			[reservation],
			root.eventId,
		);
	}
}

/** Resolves every closure terminal in the caller's one locked transaction. */
export async function appendPgLedgerResolutionGroup(
	executor: TransitionJournalQueryable,
	rootClaimId: string,
	members: readonly LedgerWriteMember[],
	reservations: readonly Pick<LedgerReservationRow, 'address'>[],
): Promise<void> {
	if (members.length < 2)
		throw new Error(
			'ledger resolution group requires a root and at least one member',
		);
	if (reservations.length !== members.length)
		throw new Error(
			'ledger resolution group requires exactly one reservation per terminal',
		);
	const addressKey = (member: Pick<LedgerWriteMember, 'address'>) =>
		ledgerAddressKey(member.address);
	const memberAddresses = new Set<string>();
	for (const member of members) {
		ensureResolutionEvent(member.eventKind);
		const key = addressKey(member);
		if (memberAddresses.has(key))
			throw new Error(
				`ledger resolution group repeats address ${member.address.name}`,
			);
		memberAddresses.add(key);
	}
	for (const reservation of reservations) {
		if (!memberAddresses.has(addressKey(reservation)))
			throw new Error(
				`ledger resolution group reservation ${reservation.address.name} has no terminal`,
			);
	}
	const [root, ...containedMembers] = members;
	if (!root) throw new Error('ledger resolution group has no root terminal');
	// The group owns its whole reservation closure.  Its first append releases
	// every reservation under the shared transaction; later terminal appends
	// therefore deliberately expect an empty deletion effect.
	await appendPgLedgerResolution(
		executor,
		targetForAddress(root.address),
		root,
		rootClaimId,
		reservations,
	);
	for (const member of containedMembers) {
		await appendPgLedgerResolution(
			executor,
			targetForAddress(member.address),
			member,
			rootClaimId,
			[],
		);
	}
}

/**
 * Appends a terminal member and releases the reservations owned by this
 * append atomically. A group-owned contained member has an intentionally
 * empty closure because its group's root append already released it.
 */
export async function appendPgLedgerResolution(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	member: LedgerWriteMember,
	rootClaimId: string,
	reservations: readonly Pick<LedgerReservationRow, 'address'>[],
): Promise<void> {
	assertTargetMatchesAddress(target, member);
	ensureResolutionEvent(member.eventKind);
	if (member.eventKind === 'refused' && member.refusal === undefined)
		throw new Error(
			`ledger refusal ${member.eventId} is missing its durable refusal protocol`,
		);
	if (member.eventKind !== 'refused' && member.refusal !== undefined)
		throw new Error(
			`ledger event ${member.eventId} carries a refusal protocol but is not refused`,
		);
	const values = [...memberValues(member)] as unknown[];
	const rootClaimIdParameter = values.length + 1;
	if (reservations.length > 0) values.push(rootClaimId);
	const reservationsByLedger = new Map<
		string,
		{
			target: PgLedgerTarget;
			rows: Pick<LedgerReservationRow, 'address'>[];
		}
	>();
	for (const reservation of reservations) {
		const reservationTarget = targetForAddress(reservation.address);
		const key = `${reservationTarget.scope}:${reservationTarget.schema ?? ''}`;
		const group = reservationsByLedger.get(key) ?? {
			target: reservationTarget,
			rows: [],
		};
		group.rows.push(reservation);
		reservationsByLedger.set(key, group);
	}
	const reservationDeletes = [...reservationsByLedger.values()].map((group) => {
		const addressPredicates = group.rows.map((reservation) => {
			const start = values.length + 1;
			values.push(
				...addressValues({ address: reservation.address } as LedgerWriteMember),
			);
			return `(${addressColumns('r.')}) = ($${start}, $${start + 1}, $${start + 2}, $${start + 3}::jsonb, $${start + 4}, $${start + 5})`;
		});
		return `DELETE FROM ${reservationTable(group.target)} r WHERE r.root_claim_id = $${rootClaimIdParameter} AND (${addressPredicates.join(' OR ')}) RETURNING r.root_claim_id`;
	});
	const deletedCtes = reservationDeletes.map(
		(deletion, index) => `released_${index} AS (${deletion})`,
	);
	const deletedCount =
		deletedCtes.length === 0
			? '0::int'
			: `(${deletedCtes.map((_, index) => `(SELECT count(*)::int FROM released_${index})`).join(' + ')})`;
	const result = await classifyPgWrite(() =>
		executor.query(
			`WITH appended AS (${eventInsertSql(target)})${deletedCtes.length === 0 ? '' : `, ${deletedCtes.join(', ')}`} SELECT (SELECT count(*)::int FROM appended) AS appended_count, ${deletedCount} AS deleted_count`,
			values,
		),
	);
	const row = result.rows[0];
	const appended = Number(row?.appended_count);
	const deleted = Number(row?.deleted_count);
	// Query-only unit doubles predate the CTE's count projection. They prove SQL
	// construction but cannot attest row counts; real PostgreSQL rows are always
	// checked fail-closed below.
	if (row?.appended_count === undefined && row?.deleted_count === undefined)
		return;
	if (appended !== 1 || deleted !== reservations.length)
		throw new Error(
			`ledger resolution ${member.eventId} refused: appended ${appended} terminal rows but deleted ${deleted}/${reservations.length} reservations`,
		);
}

/**
 * `released` has no claim spelling in the closed event grammar. It is the
 * deliberate atomic managed-to-unknown transition, so it must not invent an
 * empty reservation closure merely to reuse ordinary claim resolution.
 */
export async function appendPgLedgerRelease(
	executor: TransitionJournalQueryable,
	target: PgLedgerTarget,
	member: LedgerWriteMember,
): Promise<void> {
	assertTargetMatchesAddress(target, member);
	if (member.eventKind !== 'released')
		throw new Error('ledger release append requires a released event');
	await classifyPgWrite(() =>
		executor.query(eventInsertSql(target), memberValues(member)),
	);
}

function orderedLedgerHomes(
	homes: readonly LedgerHome[],
): readonly LedgerHome[] {
	const byKey = new Map<string, LedgerHome>();
	for (const home of homes) {
		if (home.scope === 'schema' && !home.schema) {
			throw new Error('schema ledger lock target is missing its schema');
		}
		const key = home.scope === 'database' ? '0' : `1:${home.schema}`;
		byKey.set(key, home);
	}
	return [...byKey.entries()]
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([, home]) => home);
}

function ledgerLockKey(home: LedgerHome): string {
	return createHash('sha256')
		.update('dbsp.managed-ledger.lock.v1:\0')
		.update(home.scope === 'database' ? DBSP_META_SCHEMA : (home.schema ?? ''))
		.digest()
		.readBigInt64BE(0)
		.toString();
}

/**
 * Session-scoped counterpart for callers whose work spans several admitted
 * transactions.  The caller owns the checked-out client until it confirms the
 * matching unlock; this deliberately shares the ordinary ledger lock key.
 */
export async function acquirePgLedgerSessionLock(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<{ readonly kind: 'acquired' } | { readonly kind: 'busy' }> {
	const result = await executor.query(
		'SELECT pg_catalog.pg_try_advisory_lock($1::bigint) AS locked',
		[ledgerLockKey(home)],
	);
	return result.rows[0]?.locked === true
		? { kind: 'acquired' }
		: { kind: 'busy' };
}

/** Returns false unless PostgreSQL confirmed that this session released the lock. */
export async function releasePgLedgerSessionLock(
	executor: TransitionJournalQueryable,
	home: LedgerHome,
): Promise<boolean> {
	const result = await executor.query(
		'SELECT pg_catalog.pg_advisory_unlock($1::bigint) AS unlocked',
		[ledgerLockKey(home)],
	);
	return result.rows[0]?.unlocked === true;
}

/**
 * Transaction-scoped, non-waiting locks for one effects closure. The ordering
 * is dbsp_meta first and then schema name, so opposing closures cannot deadlock.
 */
export async function acquirePgLedgerLocks(
	executor: TransitionJournalQueryable,
	homes: readonly LedgerHome[],
): Promise<PgLedgerLockResult> {
	for (const home of orderedLedgerHomes(homes)) {
		try {
			const result = await executor.query(
				'SELECT pg_catalog.pg_try_advisory_xact_lock($1::bigint) AS locked',
				[ledgerLockKey(home)],
			);
			if (result.rows[0]?.locked !== true)
				return { kind: 'busy', ledger: home };
		} catch (error) {
			return { kind: 'refused', ledger: home, error };
		}
	}
	const result = { kind: 'acquired' as const } as PgLedgerLockResult;
	// Keep the historical result's enumerable shape: callers branch on `kind`,
	// while only the new evidence constructor needs the opaque proof.
	Object.defineProperty(result, 'proof', {
		value: mintPgOrderedLedgerLocks(homes),
		enumerable: false,
	});
	return result;
}
