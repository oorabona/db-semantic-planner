/**
 * Converge's per-name index definition proof.
 *
 * One catalogue statement reads the live index by its schema-qualified name:
 * its OID, its parent table OID and its whole projected definition. PostgreSQL
 * then builds a scratch index from the expected `IndexIR` on a temporary copy
 * of the table, and the two projections are compared. The comparison adds what
 * the generated postcondition verifier leaves out: the ordered collation and
 * operator-class OIDs and the per-column operator-class parameters. Constraint
 * ownership counts only primary-key, unique and exclusion constraints, so a
 * standalone unique index that a foreign key references proves equal to its
 * scratch copy.
 *
 * PostgreSQL can store one predicate in two texts, as after a dump and a
 * restore. Two predicates that differ are read back through views on the
 * scratch table and compared again.
 *
 * The caller holds the parent table lock it needs; this proof takes none.
 */
import type { IndexIR } from '@dbsp/types';
import { renamedIndex } from '../expression-provenance.js';
import { pgScratchDdlRunner } from '../transition/generated-ddl-settings.js';
import { generateCreateIndex } from './ddl-generator.js';
import { DEFAULT_DDL_LOCK_TIMEOUT_MS } from './lock-timeout.js';
import { quoteIdent } from './phases/utils.js';

type Queryable = {
	query(
		sql: string,
		params?: readonly unknown[],
	): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
};

/** The structural projection an index proof compares, with its identities. */
export interface PgIndexDefinitionProjection {
	readonly method: string;
	readonly unique: boolean;
	readonly valid: boolean;
	readonly ready: boolean;
	readonly live: boolean;
	readonly nullsNotDistinct: boolean;
	readonly primary: boolean;
	readonly exclusion: boolean;
	readonly immediate: boolean;
	readonly constraintOwned: boolean;
	readonly replicaIdentity: boolean;
	readonly keyColumns: readonly (string | null)[];
	readonly keyDefinitions: readonly string[];
	readonly includeColumns: readonly string[];
	readonly opclasses: readonly string[];
	readonly opclassOids: readonly string[];
	readonly collationOids: readonly string[];
	readonly opclassOptions: readonly (string | null)[];
	readonly keyOptions: readonly string[];
	readonly reloptions: readonly string[];
	readonly predicate: string | null;
}

export type PgIndexDefinitionField = Exclude<
	keyof PgIndexDefinitionProjection,
	'replicaIdentity'
>;

export interface PgIndexObservation {
	readonly oid: string;
	readonly relationOid: string;
	readonly projection: PgIndexDefinitionProjection;
}

export type PgIndexDefinitionProof =
	| ({ readonly kind: 'match' } & PgIndexObservation)
	| { readonly kind: 'absent' }
	| ({ readonly kind: 'invalid' } & PgIndexObservation)
	| ({
			readonly kind: 'differs';
			/**
			 * The projection fields whose values differ between the live index and
			 * the scratch one, `replicaIdentity` left out. Empty when the live index
			 * sits on another table than the expected one.
			 */
			readonly differingFields: readonly PgIndexDefinitionField[];
	  } & PgIndexObservation)
	| ({ readonly kind: 'no-longer-applies' } & PgIndexObservation);

/** SQLSTATEs that mean the expected definition no longer builds on the table. */
const NO_LONGER_APPLIES = new Set(['42703', '42704', '42883', '42601']);

const KEY_COUNT =
	"CASE WHEN index_meta_json.value ? 'indnkeyatts' THEN (index_meta_json.value ->> 'indnkeyatts')::integer ELSE index_meta.indnatts END";

const PROJECTION_SELECT = `SELECT relation.oid::text AS relation_oid, index_relation.oid::text AS object_oid, index_relation.relkind AS relation_kind, access_method.amname AS method_name, index_meta.indisunique AS is_unique, index_meta.indisvalid AS is_valid, index_meta.indisready AS is_ready, index_meta.indislive AS is_live, index_meta.indisprimary AS is_primary, index_meta.indisexclusion AS is_exclusion, index_meta.indimmediate AS is_immediate, index_meta.indisreplident AS is_replica_identity, EXISTS (SELECT 1 FROM pg_catalog.pg_constraint owner WHERE owner.conindid = index_meta.indexrelid AND owner.contype IN ('p', 'u', 'x')) AS is_constraint_owned, CASE WHEN index_meta_json.value ? 'indnullsnotdistinct' THEN (index_meta_json.value ->> 'indnullsnotdistinct')::boolean ELSE false END AS nulls_not_distinct, ARRAY(SELECT attribute.attname::text FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS key_column(attnum, position) LEFT JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = index_meta.indrelid AND attribute.attnum = key_column.attnum WHERE key_column.position <= ${KEY_COUNT} ORDER BY key_column.position) AS key_columns, ARRAY(SELECT pg_catalog.pg_get_indexdef(index_meta.indexrelid, key_position, false) FROM pg_catalog.generate_series(1, ${KEY_COUNT}) AS key_position ORDER BY key_position) AS key_definitions, ARRAY(SELECT attribute.attname::text FROM pg_catalog.unnest(index_meta.indkey) WITH ORDINALITY AS include_column(attnum, position) JOIN pg_catalog.pg_attribute attribute ON attribute.attrelid = index_meta.indrelid AND attribute.attnum = include_column.attnum WHERE include_column.position > ${KEY_COUNT} ORDER BY include_column.position) AS include_columns, ARRAY(SELECT opclass.opcname::text FROM pg_catalog.unnest(index_meta.indclass) WITH ORDINALITY AS index_opclass(opclass_oid, position) JOIN pg_catalog.pg_opclass opclass ON opclass.oid = index_opclass.opclass_oid WHERE index_opclass.position <= ${KEY_COUNT} ORDER BY index_opclass.position) AS opclasses, ARRAY(SELECT index_opclass.opclass_oid::text FROM pg_catalog.unnest(index_meta.indclass) WITH ORDINALITY AS index_opclass(opclass_oid, position) WHERE index_opclass.position <= ${KEY_COUNT} ORDER BY index_opclass.position) AS opclass_oids, ARRAY(SELECT index_collation.collation_oid::text FROM pg_catalog.unnest(index_meta.indcollation) WITH ORDINALITY AS index_collation(collation_oid, position) WHERE index_collation.position <= ${KEY_COUNT} ORDER BY index_collation.position) AS collation_oids, ARRAY(SELECT index_attribute.attoptions::text FROM pg_catalog.pg_attribute index_attribute WHERE index_attribute.attrelid = index_meta.indexrelid AND index_attribute.attnum > 0 AND index_attribute.attnum <= ${KEY_COUNT} ORDER BY index_attribute.attnum) AS opclass_options, ARRAY(SELECT index_option.option::text FROM pg_catalog.unnest(index_meta.indoption) WITH ORDINALITY AS index_option(option, position) WHERE index_option.position <= ${KEY_COUNT} ORDER BY index_option.position) AS key_options, COALESCE(index_relation.reloptions, ARRAY[]::text[]) AS reloptions, pg_catalog.pg_get_expr(index_meta.indpred, index_meta.indrelid, false) AS predicate_expression FROM pg_catalog.pg_index index_meta CROSS JOIN LATERAL (SELECT pg_catalog.to_jsonb(index_meta) AS value) index_meta_json JOIN pg_catalog.pg_class relation ON relation.oid = index_meta.indrelid JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace JOIN pg_catalog.pg_class index_relation ON index_relation.oid = index_meta.indexrelid JOIN pg_catalog.pg_am access_method ON access_method.oid = index_relation.relam`;

function strings(value: unknown): readonly string[] {
	return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function nullableStrings(value: unknown): readonly (string | null)[] {
	return Array.isArray(value)
		? value.map((item) => (item === null ? null : String(item)))
		: [];
}

function observation(row: Record<string, unknown>): PgIndexObservation {
	return {
		oid: String(row.object_oid),
		relationOid: String(row.relation_oid),
		projection: {
			method: String(row.method_name),
			unique: row.is_unique === true,
			valid: row.is_valid === true,
			ready: row.is_ready === true,
			live: row.is_live === true,
			nullsNotDistinct: row.nulls_not_distinct === true,
			primary: row.is_primary === true,
			exclusion: row.is_exclusion === true,
			immediate: row.is_immediate === true,
			constraintOwned: row.is_constraint_owned === true,
			replicaIdentity: row.is_replica_identity === true,
			keyColumns: nullableStrings(row.key_columns),
			keyDefinitions: strings(row.key_definitions),
			includeColumns: strings(row.include_columns),
			opclasses: strings(row.opclasses),
			opclassOids: strings(row.opclass_oids),
			collationOids: strings(row.collation_oids),
			opclassOptions: nullableStrings(row.opclass_options),
			keyOptions: strings(row.key_options),
			reloptions: [...strings(row.reloptions)].sort(),
			predicate:
				row.predicate_expression === null ||
				row.predicate_expression === undefined
					? null
					: String(row.predicate_expression),
		},
	};
}

/** Every structural field except the replica-identity flag, which a scratch index never has. */
/**
 * The definition part of a projection, as one comparable string: every field
 * but `replicaIdentity`, which is a table setting, not part of the definition.
 */
export function pgIndexDefinitionText(
	projection: PgIndexDefinitionProjection,
): string {
	const { replicaIdentity: _replicaIdentity, ...definition } = projection;
	return JSON.stringify(definition);
}

function differingDefinitionFields(
	live: PgIndexDefinitionProjection,
	scratch: PgIndexDefinitionProjection,
): readonly PgIndexDefinitionField[] {
	return (Object.keys(live) as (keyof PgIndexDefinitionProjection)[]).filter(
		(field): field is PgIndexDefinitionField =>
			field !== 'replicaIdentity' &&
			JSON.stringify(live[field]) !== JSON.stringify(scratch[field]),
	);
}

/** Read one live index of a table by its physical name, in one statement. */
export async function observePgIndex(
	executor: Queryable,
	input: {
		readonly schema: string;
		readonly table: string;
		readonly name: string;
	},
): Promise<PgIndexObservation | undefined> {
	const row = (
		await executor.query(
			`${PROJECTION_SELECT} WHERE namespace.nspname = $1 AND relation.relname = $2 AND index_relation.relname = $3`,
			[input.schema, input.table, input.name],
		)
	).rows[0];
	return row === undefined ? undefined : observation(row);
}

function errorCode(error: unknown): string | undefined {
	return error !== null &&
		typeof error === 'object' &&
		typeof (error as { code?: unknown }).code === 'string'
		? (error as { code: string }).code
		: undefined;
}

/**
 * Whether PostgreSQL renders two predicates alike once it has read their texts
 * back. The views are parsed and never planned, so the functions that a
 * predicate calls do not run; only the types of its literals read their text.
 * A text that PostgreSQL refuses proves nothing; the caller's savepoint undoes
 * that failure.
 */
async function rereadPredicatesAgree(
	executor: Queryable,
	runScratchDdl: ReturnType<typeof pgScratchDdlRunner>,
	scratchTable: string,
	suffix: string,
	predicates: readonly (string | null)[],
): Promise<boolean> {
	if (predicates.includes(null)) return false;
	const views = predicates.map(
		(_predicate, side) => `dbsp_index_proof_view_${side}_${suffix}`,
	);
	for (const [side, view] of views.entries())
		try {
			await runScratchDdl(
				executor,
				`CREATE TEMP VIEW ${quoteIdent(view, 'table')} AS SELECT (${predicates[side]}) AS dbsp_predicate FROM pg_temp.${quoteIdent(scratchTable, 'table')}`,
			);
		} catch (error) {
			if (/^(?:22|42)/.test(errorCode(error) ?? '')) return false;
			throw error;
		}
	const row = (
		await executor.query(
			'SELECT pg_catalog.pg_get_viewdef($1::pg_catalog.regclass, false) AS live, pg_catalog.pg_get_viewdef($2::pg_catalog.regclass, false) AS expected',
			views,
		)
	).rows[0];
	return typeof row?.live === 'string' && row.live === row.expected;
}

let scratchSequence = 0;

export interface PgIndexDefinitionProofInput {
	readonly schema: string;
	readonly table: string;
	readonly name: string;
	readonly expected: IndexIR;
	/** When set, the observed parent table must be this OID. */
	readonly relationOid?: string;
}

const VALIDITY_FIELDS: ReadonlySet<PgIndexDefinitionField> = new Set([
	'valid',
	'ready',
	'live',
]);

/**
 * Whether the live index named `name` on `schema.table` has the expected
 * definition, valid or not. The caller is inside a transaction or a savepoint
 * and rolls it back afterwards, whatever the answer: the scratch objects stay
 * there, and a definition that PostgreSQL refuses leaves the transaction failed.
 */
export async function pgIndexHasDefinitionInRolledBackScope(
	executor: Queryable,
	input: Omit<PgIndexDefinitionProofInput, 'relationOid'>,
): Promise<boolean> {
	const live = await observePgIndex(executor, input);
	if (!live) return false;
	// The copy has the name of the table: an expression can use it for a column.
	const proof = await compareWithScratchIndex(
		executor,
		input,
		live,
		input.table,
	);
	return (
		proof.kind === 'match' ||
		(proof.kind === 'differs' &&
			proof.differingFields.every((field) => VALIDITY_FIELDS.has(field)))
	);
}

/** Build the expected index on a temporary copy of the table and compare. */
async function compareWithScratchIndex(
	executor: Queryable,
	input: PgIndexDefinitionProofInput,
	live: PgIndexObservation,
	copyName?: string,
): Promise<PgIndexDefinitionProof> {
	scratchSequence += 1;
	const suffix = `${Date.now()}_${scratchSequence}`;
	const scratchTable = copyName ?? `dbsp_index_proof_table_${suffix}`;
	const scratchIndex = `dbsp_index_proof_index_${suffix}`;
	const scratchSql = generateCreateIndex(
		scratchTable,
		renamedIndex(input.expected, scratchIndex),
		'pg_temp',
	);
	const privilege = (
		await executor.query(
			"SELECT pg_catalog.has_database_privilege(pg_catalog.current_database(), 'TEMP') AS has_temp_privilege",
		)
	).rows[0];
	if (privilege?.has_temp_privilege === false)
		throw new Error(
			'converge index definition proof requires database TEMP privilege for its scratch table; grant TEMP and retry',
		);
	const runScratchDdl = pgScratchDdlRunner();
	await runScratchDdl(
		executor,
		`CREATE TEMP TABLE ${quoteIdent(scratchTable, 'table')} (LIKE ${quoteIdent(input.schema, 'schema')}.${quoteIdent(input.table, 'table')} INCLUDING DEFAULTS INCLUDING IDENTITY)`,
	);
	try {
		await runScratchDdl(executor, scratchSql);
	} catch (error) {
		const code = errorCode(error);
		if (code !== undefined && NO_LONGER_APPLIES.has(code))
			return { kind: 'no-longer-applies', ...live };
		throw error;
	}
	const row = (
		await executor.query(
			`${PROJECTION_SELECT} WHERE relation.oid = $1::pg_catalog.regclass AND index_relation.relname = $2`,
			[`pg_temp.${quoteIdent(scratchTable, 'table')}`, scratchIndex],
		)
	).rows[0];
	if (!row)
		throw new Error('converge index definition proof lost its scratch index');
	const scratch = observation(row).projection;
	let differingFields = differingDefinitionFields(live.projection, scratch);
	if (
		differingFields.includes('predicate') &&
		(await rereadPredicatesAgree(
			executor,
			runScratchDdl,
			scratchTable,
			suffix,
			[live.projection.predicate, scratch.predicate],
		))
	)
		differingFields = differingFields.filter((field) => field !== 'predicate');
	return differingFields.length === 0
		? { kind: 'match', ...live }
		: { kind: 'differs', differingFields, ...live };
}

/**
 * Prove that the live index named `name` on `schema.table` has the expected
 * definition. A definition PostgreSQL cannot build on the current table reports
 * `no-longer-applies`; any other scratch failure is thrown as it is.
 */
export async function provePgIndexDefinition(
	executor: Queryable,
	input: PgIndexDefinitionProofInput,
): Promise<PgIndexDefinitionProof> {
	const live = await observePgIndex(executor, input);
	if (!live) return { kind: 'absent' };
	if (input.relationOid !== undefined && live.relationOid !== input.relationOid)
		return { kind: 'differs', differingFields: [], ...live };
	if (!live.projection.valid || !live.projection.ready || !live.projection.live)
		return { kind: 'invalid', ...live };
	scratchSequence += 1;
	const savepoint = `dbsp_index_proof_${Date.now()}_${scratchSequence}`;
	let transactionStarted = false;
	try {
		await executor.query(`SAVEPOINT ${quoteIdent(savepoint, 'alias')}`);
	} catch (error) {
		if (errorCode(error) !== '25P01') throw error;
		await executor.query('BEGIN');
		transactionStarted = true;
		// A proof outside a caller's transaction bounds its own lock wait.
		await executor.query(
			`SET LOCAL lock_timeout = '${DEFAULT_DDL_LOCK_TIMEOUT_MS}ms'`,
		);
		await executor.query(`SAVEPOINT ${quoteIdent(savepoint, 'alias')}`);
	}
	let outcome: PgIndexDefinitionProof | undefined;
	let failure: unknown;
	try {
		outcome = await compareWithScratchIndex(executor, input, live);
	} catch (error) {
		failure = error;
	}
	const cleanupErrors: unknown[] = [];
	for (const sql of [
		`ROLLBACK TO SAVEPOINT ${quoteIdent(savepoint, 'alias')}`,
		`RELEASE SAVEPOINT ${quoteIdent(savepoint, 'alias')}`,
		...(transactionStarted ? ['ROLLBACK'] : []),
	])
		try {
			await executor.query(sql);
		} catch (error) {
			cleanupErrors.push(error);
		}
	if (failure !== undefined) {
		if (cleanupErrors.length > 0)
			throw new AggregateError(
				[failure, ...cleanupErrors],
				'converge index definition proof failed and its scratch cleanup failed',
			);
		throw failure;
	}
	if (cleanupErrors.length > 0)
		throw new AggregateError(
			cleanupErrors,
			'converge index definition proof scratch cleanup failed',
		);
	return outcome!;
}
