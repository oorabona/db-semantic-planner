import {
	comparePgDatabaseSchema,
	createPgAdapter,
	createPgPhysicalModel,
	generateDDL,
	generatedPostconditionForChange,
	generateMigrationSQL,
	type SchemaChange,
	verifyGeneratedCheckPostcondition,
	verifyGeneratedIndexPostcondition,
	verifyGeneratedTablePostcondition,
	withGeneratedPostconditionSession,
} from '@dbsp/adapter-pgsql';
import {
	schema as defineSchema,
	getSchemaFromDb,
	ModelIRImpl,
} from '@dbsp/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	COMPOSITE_FOREIGN_KEY_CASES,
	createForeignKeySource,
	readForeignKeys,
	SINGLE_COLUMN_FOREIGN_KEY_CASES,
} from '../e2e/testkit/foreign-key-attributes.js';
import { requireCatalogueColumnCapability } from './catalogue-matrix-capability.js';
import {
	matrixDatabaseConfig,
	requireMatrixDatabaseUrl,
} from './catalogue-matrix-config.js';
import { sessionWithPresentNull } from './catalogue-matrix-fault-session.js';
import {
	createOwnedMatrixSchema,
	dropOwnedMatrixSchema,
	newMatrixSchemaName,
	type OwnedMatrixSchema,
} from './catalogue-matrix-schema.js';
import { destroyMatrixClientOnAbort } from './catalogue-matrix-timeout.js';

const matrixConfig = matrixDatabaseConfig(process.env);
requireMatrixDatabaseUrl(matrixConfig);
const { databaseUrl: matrixDatabaseUrl } = matrixConfig;
const expectedPgMajor = process.env.MATRIX_EXPECTED_PG_MAJOR;
const matrixDescribe =
	matrixDatabaseUrl === undefined ? describe.skip : describe;
const matrixSuiteName = matrixConfig.suiteName;
const schema = newMatrixSchemaName();
const table = 'catalogue_cases';
const index = 'catalogue_cases_positive_quantity_idx';
const check = 'catalogue_cases_quantity_check';
const connectionTimeoutMillis = 5_000;
const statementTimeoutMillis = 10_000;
const hookTimeoutMillis = 60_000;
const testTimeoutMillis = 160_000;

let matrixDatabaseName: string | undefined;

function matrixAddresses() {
	if (matrixDatabaseName === undefined)
		throw new Error('catalogue matrix database name is not ready');
	const tableAddress = {
		scope: 'schema' as const,
		engine: 'postgresql' as const,
		database: matrixDatabaseName,
		schema,
		kind: 'table' as const,
		name: table,
	};
	return {
		tableAddress,
		indexAddress: {
			...tableAddress,
			kind: 'index' as const,
			name: index,
			parent: tableAddress,
		},
		checkAddress: {
			...tableAddress,
			kind: 'constraint' as const,
			name: check,
			parent: tableAddress,
		},
	};
}

// The longest postcondition proof has 14 bounded statements (feature probe plus
// the 13 statement single-scope index proof) and two 5 s checkouts:
// 14 * 10 s + 2 * 5 s = 150 s < 160 s. The proofs that introspect send more
// statements: for them, 160 s is only the limit after which Vitest fails the test.
// beforeAll has 4 statements and 3 checkouts: 4 * 10 s + 3 * 5 s = 55 s < 60 s.

if (matrixDatabaseUrl === undefined)
	console.warn(
		'[catalogue-matrix] skipped: set a non-blank MATRIX_DATABASE_URL to run against PostgreSQL.',
	);

const tableShape = {
	name: table,
	columns: [
		{ name: 'id', type: 'integer', nullable: false },
		{ name: 'quantity', type: 'integer', nullable: false, default: 42 },
		{
			name: 'created_at',
			type: 'timestamptz',
			originalDbType: 'timestamp with time zone',
			nullable: false,
			default: { sql: 'now()' },
		},
		// #566: add a text default once its current canonicalization behavior lands.
	],
	foreignKeys: [],
	indexes: [],
};

const tableChange = {
	kind: 'create_table',
	table,
	destructive: false,
	details: 'catalogue matrix table',
	meta: { table: tableShape },
} satisfies SchemaChange;

const driftedTableChange = {
	kind: 'create_table',
	table,
	destructive: false,
	details: 'catalogue matrix drifted table expectation',
	meta: {
		table: {
			...tableShape,
			columns: [
				{ name: 'id', type: 'integer', nullable: false },
				{ name: 'quantity', type: 'integer', nullable: false, default: 7 },
				{
					name: 'created_at',
					type: 'timestamptz',
					originalDbType: 'timestamp with time zone',
					nullable: false,
					default: { sql: 'now()' },
				},
			],
		},
	},
} satisfies SchemaChange;

const indexChange = {
	kind: 'create_index',
	table,
	destructive: false,
	details: 'catalogue matrix partial index',
	meta: {
		index: {
			name: index,
			columns: ['quantity'],
			where: 'quantity > 0',
		},
	},
} satisfies SchemaChange;

const driftedIndexChange = {
	...indexChange,
	details: 'catalogue matrix drifted partial index expectation',
	meta: {
		index: {
			name: index,
			columns: ['id'],
			where: 'quantity > 0',
		},
	},
} satisfies SchemaChange;

const checkChange = {
	kind: 'add_check_constraint',
	table,
	destructive: false,
	details: 'catalogue matrix check constraint',
	meta: {
		check: { name: check, expression: 'CHECK (quantity >= 0)' },
	},
} satisfies SchemaChange;

const driftedCheckChange = {
	kind: 'add_check_constraint',
	table,
	destructive: false,
	details: 'catalogue matrix drifted check expectation',
	meta: {
		check: { name: check, expression: 'CHECK (quantity > 0)' },
	},
} satisfies SchemaChange;

function producedPostcondition(change: SchemaChange): unknown {
	const produced = generatedPostconditionForChange({ change, schema });
	if (produced === undefined)
		throw new Error(`matrix fixture has no postcondition for ${change.kind}`);
	return produced.value;
}

const tablePostcondition = producedPostcondition(tableChange);
const driftedTablePostcondition = producedPostcondition(driftedTableChange);
const indexPostcondition = producedPostcondition(indexChange);
const driftedIndexPostcondition = producedPostcondition(driftedIndexChange);
const checkPostcondition = producedPostcondition(checkChange);
const driftedCheckPostcondition = producedPostcondition(driftedCheckChange);

let pool: pg.Pool | undefined;
let ownedSchema: OwnedMatrixSchema | undefined;

function livePool(): pg.Pool {
	if (pool === undefined) throw new Error('catalogue matrix pool is not ready');
	return pool;
}

async function matrixPhase<T>(
	name: string,
	work: () => Promise<T>,
): Promise<T> {
	try {
		return await work();
	} catch (error) {
		throw new Error(`[catalogue-matrix] ${name} phase failed`, {
			cause: error,
		});
	}
}

async function catalogueColumnExistsWith(
	executor: Pick<pg.PoolClient, 'query'>,
	relation: 'pg_index' | 'pg_constraint',
	column: string,
): Promise<boolean> {
	const result = await executor.query<{ exists: unknown }>(
		`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = $1::pg_catalog.regclass AND attname = $2) AS exists`,
		[`pg_catalog.${relation}`, column],
	);
	return requireCatalogueColumnCapability(result.rows);
}

async function withMatrixClient<T>(
	signal: AbortSignal | undefined,
	work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
	const executor =
		signal === undefined
			? livePool()
			: destroyMatrixClientOnAbort(livePool(), signal);
	const client = (await executor.connect()) as pg.PoolClient;
	let failure: unknown;
	try {
		return await work(client);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		if (failure === undefined) client.release();
		else
			client.release(
				failure instanceof Error
					? failure
					: new Error('catalogue matrix client work failed', {
							cause: failure,
						}),
			);
	}
}

function matrixProof(
	name: string,
	work: (signal: AbortSignal, skip: (reason: string) => void) => Promise<void>,
): void {
	it(name, async ({ signal, skip }) => work(signal, skip), testTimeoutMillis);
}

matrixDescribe(matrixSuiteName, () => {
	beforeAll(async () => {
		if (matrixDatabaseUrl === undefined)
			throw new Error('MATRIX_DATABASE_URL is required for this suite');
		pool = new pg.Pool({
			connectionString: matrixDatabaseUrl,
			connectionTimeoutMillis,
			query_timeout: statementTimeoutMillis,
			options: `-c statement_timeout=${statementTimeoutMillis}`,
		});
		await matrixPhase('connect', async () => {
			const client = await livePool().connect();
			try {
				const result = await client.query<{
					database_name: unknown;
					server_major: unknown;
				}>(
					`SELECT pg_catalog.current_database() AS database_name,
						(pg_catalog.current_setting('server_version_num')::integer / 10000)::text AS server_major`,
				);
				const database = result.rows[0];
				const databaseName = database?.database_name;
				if (typeof databaseName !== 'string' || databaseName.length === 0)
					throw new Error('current_database() did not return a database name');
				if (expectedPgMajor !== undefined) {
					const serverMajor = database?.server_major;
					if (
						typeof serverMajor !== 'string' ||
						!/^[1-9]\d*$/.test(serverMajor)
					)
						throw new Error('PostgreSQL did not return a valid server major');
					if (serverMajor !== expectedPgMajor)
						throw new Error(
							`Expected PostgreSQL major ${JSON.stringify(expectedPgMajor)}, connected to PostgreSQL ${serverMajor}`,
						);
				}
				matrixDatabaseName = databaseName;
			} finally {
				client.release();
			}
		});
		ownedSchema = await matrixPhase('create schema', () =>
			createOwnedMatrixSchema(livePool(), schema),
		);
		await matrixPhase('fixtures', async () => {
			await withMatrixClient(undefined, async (client) => {
				await client.query(
					`CREATE TABLE ${schema}.${table} (id integer NOT NULL, quantity integer NOT NULL DEFAULT 42, created_at timestamptz NOT NULL DEFAULT now())`,
				);
				await client.query(
					`CREATE INDEX ${index} ON ${schema}.${table} (quantity) WHERE quantity > 0`,
				);
				await client.query(
					`ALTER TABLE ${schema}.${table} ADD CONSTRAINT ${check} CHECK (quantity >= 0)`,
				);
			});
		});
	}, hookTimeoutMillis);

	afterAll(async () => {
		if (pool === undefined) return;
		try {
			if (ownedSchema !== undefined)
				await matrixPhase('cleanup schema', () =>
					dropOwnedMatrixSchema(ownedSchema as OwnedMatrixSchema),
				);
		} finally {
			await pool.end();
			pool = undefined;
			ownedSchema = undefined;
		}
	}, hookTimeoutMillis);

	matrixProof(
		'reads the columns that information_schema shows, for each role',
		async (signal, skip) => {
			await withMatrixClient(signal, async (client) => {
				const target = `${schema}_columns`;
				const other = `${schema}_types`;
				const role = (name: string) => `${schema}_${name}`;
				await client.query('BEGIN');
				try {
					const { rows: server } = await client.query<{
						virtual: boolean;
						superuser: boolean;
					}>(
						`SELECT current_setting('server_version_num')::int >= 180000 AS virtual,
							current_setting('is_superuser') = 'on' AS superuser`,
					);
					const virtual = server[0]?.virtual === true;
					// CREATE FOREIGN DATA WRAPPER needs a superuser, which CI always has.
					if (server[0]?.superuser !== true && expectedPgMajor === undefined) {
						skip('the role of MATRIX_DATABASE_URL is not a superuser');
					}
					await client.query(`
						CREATE ROLE ${role('owner')};
						CREATE ROLE ${role('member')} INHERIT IN ROLE ${role('owner')};
						CREATE ROLE ${role('outsider')} NOINHERIT IN ROLE ${role('owner')};
						CREATE ROLE ${role('reader')};
						CREATE SCHEMA ${target};
						CREATE SCHEMA ${other};
						SET LOCAL search_path = ${target};
						CREATE TYPE mood AS ENUM ('calm');
						CREATE TYPE ${other}.pair AS (a int, b text);
						CREATE COLLATION "default" FROM "C";
						CREATE DOMAIN amount AS int NOT NULL;
						CREATE DOMAIN amount_again AS amount;
						CREATE DOMAIN labels AS text[];
						CREATE DOMAIN chosen_mood AS mood;
						CREATE DOMAIN chosen_pair AS ${other}.pair;
						CREATE DOMAIN code AS varchar(9) COLLATE "C";
						CREATE TABLE orders (
							id serial PRIMARY KEY, big bigserial, small smallserial,
							always_id int GENERATED ALWAYS AS IDENTITY,
							default_id bigint GENERATED BY DEFAULT AS IDENTITY,
							dropped int,
							mood mood, moods mood[], pair ${other}.pair,
							amount amount, amount_again amount_again, labels labels,
							chosen_mood chosen_mood, chosen_pair chosen_pair, code code,
							price numeric(10,2) DEFAULT 1.5,
							sorted text COLLATE "C" NOT NULL,
							own_sorted text COLLATE ${target}."default",
							total int GENERATED ALWAYS AS (1 + 1) STORED,
							doubled int ${virtual ? 'GENERATED ALWAYS AS (2 + 2) VIRTUAL' : ''},
							seen timestamptz(3) DEFAULT now(),
							fixed name, position point, vector oidvector,
							short varchar(3)[], span interval HOUR TO MINUTE
						);
						ALTER TABLE orders DROP COLUMN dropped;
						CREATE TABLE borrowed (order_id int DEFAULT nextval('orders_id_seq'));
						CREATE TABLE parts (n serial, own int) PARTITION BY RANGE (n);
						CREATE TABLE parts_1 PARTITION OF parts FOR VALUES FROM (1) TO (2);
						CREATE SEQUENCE own_seq AS int OWNED BY parts_1.own;
						ALTER TABLE parts_1 ALTER own SET DEFAULT nextval('own_seq');
						CREATE FOREIGN DATA WRAPPER ${role('wrapper')};
						CREATE SERVER ${role('server')} FOREIGN DATA WRAPPER ${role('wrapper')};
						CREATE FOREIGN TABLE remote (n serial) SERVER ${role('server')};
						CREATE VIEW seen_orders AS SELECT id, mood, amount FROM orders;
						ALTER VIEW seen_orders ALTER amount SET DEFAULT 7;
						CREATE MATERIALIZED VIEW counted AS SELECT 1 AS a;
						CREATE TABLE no_columns ();
						ALTER TABLE orders OWNER TO ${role('owner')};
						REVOKE ALL ON orders FROM ${role('owner')};
						GRANT USAGE ON SCHEMA ${target}, ${other} TO PUBLIC;
						GRANT SELECT (id), INSERT (big), UPDATE (sorted), REFERENCES (price)
							ON orders TO ${role('reader')};
						GRANT SELECT ON seen_orders TO ${role('reader')};
						DO $$ BEGIN
							IF to_regnamespace('dbsp_meta') IS NOT NULL THEN
								GRANT USAGE ON SCHEMA dbsp_meta TO PUBLIC;
								GRANT SELECT ON ALL TABLES IN SCHEMA dbsp_meta TO PUBLIC;
							END IF;
						END $$`);
					const shownNames = `table_name, column_name, data_type, udt_name, udt_schema,
						domain_name, domain_schema, is_nullable, column_default, collation_name,
						is_identity, identity_generation`;
					const sequences = [
						['is_generated_sequence_default', 16],
						['regenerable_sequence_name', 19],
						['unqualified_sequence_name_matches', 16],
					] as const;
					const serial = {
						orders: [
							// Another table also uses the sequence of `id`.
							['orders', 'id', null, true],
							['orders', 'big', 'orders_big_seq', true],
							['orders', 'small', 'orders_small_seq', true],
						],
						// The default of the partition uses the sequence of its parent.
						others: [
							['parts', 'n', null, true],
							['parts_1', 'own', 'own_seq', true],
							['remote', 'n', 'remote_n_seq', true],
						],
					};
					const every = (
						rows: readonly { table_name: string; column_name: string | null }[],
					) =>
						rows
							.filter(({ column_name }) => column_name !== null)
							.map(
								({ table_name, column_name }) => `${table_name}.${column_name}`,
							);
					// The owner revoked its own privileges: it sees every column of
					// `orders` and may select none. The reader holds one privilege on
					// each of four columns and may select one of them.
					const readerSelects = [
						'orders.id',
						'seen_orders.id',
						'seen_orders.mood',
						'seen_orders.amount',
					];
					// The columns of `orders` as its owner is shown them: the reader's
					// read has every one of them, as the commands describe the table.
					let ordersColumns: string[] = [];
					for (const [as, path, count, owned, empty, chosen] of [
						[
							undefined,
							target,
							34,
							[...serial.orders, ...serial.others],
							true,
							undefined,
						],
						[
							undefined,
							'pg_catalog',
							34,
							[...serial.orders, ...serial.others],
							true,
							undefined,
						],
						['owner', target, 25, serial.orders, false, []],
						['member', target, 25, serial.orders, false, []],
						['outsider', target, 0, [], false, []],
						['reader', target, 7, serial.orders, false, readerSelects],
					] as const) {
						const label = `${as ?? 'creator'} with ${path}`;
						await client.query(
							as === undefined ? 'RESET ROLE' : `SET LOCAL ROLE ${role(as)}`,
						);
						await client.query(`SET LOCAL search_path = ${path}`);
						const shown = await client.query(
							`SELECT ${shownNames} FROM information_schema.columns
							 WHERE table_schema = $1 ORDER BY table_name, ordinal_position`,
							[target],
						);
						expect(shown.rows, label).toHaveLength(count);
						const selectable = chosen ?? every(shown.rows);
						if (as === 'owner') ordersColumns = every(shown.rows);
						const answers: pg.QueryResult[] = [];
						const watched = new Proxy(client, {
							get(of, key) {
								const value = Reflect.get(of, key);
								if (key !== 'query')
									return typeof value === 'function' ? value.bind(of) : value;
								return async (...args: unknown[]) => {
									const answer: pg.QueryResult = await Reflect.apply(
										value,
										of,
										args,
									);
									answers.push(answer);
									return answer;
								};
							},
						});
						await createPgAdapter(watched, {
							borrowedClient: true,
						}).introspect({ schema: target });
						const [read, ...more] = answers.filter((answer) =>
							answer.fields?.some(({ name }) => name === sequences[0][0]),
						);
						expect(more).toEqual([]);
						if (read === undefined) throw new Error('no column read');
						const wire = (fields: pg.FieldDef[]) =>
							fields.map((field) => [
								field.name,
								field.dataTypeID,
								field.dataTypeModifier,
							]);
						expect(wire(read.fields), label).toEqual([
							...wire(shown.fields),
							...sequences.map(([name, type]) => [name, type, -1]),
							['selectable', 16, -1],
							['visible', 16, -1],
							['conforming_strings', 25, -1],
						]);
						const withoutSequence = {
							is_generated_sequence_default: false,
							regenerable_sequence_name: null,
							unqualified_sequence_name_matches: null,
						};
						const expected = shown.rows.map((row) => {
							const found = owned.find(
								([table, column]) =>
									table === row.table_name && column === row.column_name,
							);
							return {
								...row,
								...(found === undefined
									? withoutSequence
									: {
											is_generated_sequence_default: true,
											regenerable_sequence_name: found[2],
											unqualified_sequence_name_matches: found[3],
										}),
							};
						});
						// The view does not show a table without columns: it comes after `borrowed`.
						if (empty)
							expected.splice(1, 0, {
								...Object.fromEntries(
									shown.fields.map(({ name }) => [name, null]),
								),
								table_name: 'no_columns',
								...withoutSequence,
							});
						// The read has every column of a table the role may use; the
						// rows it marks visible are the ones the view shows.
						const flagged = read.rows.map(
							({ selectable, visible, conforming_strings, ...row }) => ({
								row,
								selectable,
								visible,
								conforming_strings,
							}),
						);
						for (const { conforming_strings } of flagged)
							expect(conforming_strings, label).toBe('on');
						expect(every(read.rows), label).toEqual(
							as === 'reader'
								? [...ordersColumns, ...readerSelects.slice(1)]
								: every(shown.rows),
						);
						for (const { row, selectable, visible } of flagged)
							if (row.column_name !== null)
								expect([typeof selectable, typeof visible], label).toEqual([
									'boolean',
									'boolean',
								]);
						expect(
							flagged
								.filter(({ visible }) => visible !== false)
								.map(({ row }) => row),
							label,
						).toEqual(expected);
						expect(
							flagged
								.filter(({ selectable }) => selectable === true)
								.map(({ row }) => `${row.table_name}.${row.column_name}`),
							label,
						).toEqual(selectable);
					}
				} finally {
					await client.query('ROLLBACK');
				}
			});
		},
	);

	matrixProof(
		'fails a schema collision without deleting the schema created first',
		async () => {
			const collisionName = newMatrixSchemaName();
			const collision = await createOwnedMatrixSchema(
				livePool(),
				collisionName,
			);
			try {
				await expect(
					createOwnedMatrixSchema(livePool(), collisionName),
				).rejects.toThrow('already exists');
				expect(
					await livePool().query<{ exists: boolean }>(
						`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS exists`,
						[collisionName],
					),
				).toMatchObject({ rows: [{ exists: true }] });
			} finally {
				await dropOwnedMatrixSchema(collision);
			}
		},
	);

	matrixProof(
		'proves the generated table expectation through one checked-out live session',
		async (signal) => {
			// PostgreSQL 10: pg_index has no indnkeyatts, so the indnatts fallback is live.
			// PostgreSQL 11+: pg_index has indnkeyatts, so the key-column path is live.
			// PostgreSQL 10-14: pg_index lacks indnullsnotdistinct; absence defaults false.
			// PostgreSQL 15+: pg_index has indnullsnotdistinct; PostgreSQL 18 exercises it.
			// PostgreSQL 10-17: pg_constraint lacks conenforced; absence defaults true.
			// PostgreSQL 18+: pg_constraint has conenforced, exercised by this matrix.
			const verified = await withGeneratedPostconditionSession(
				destroyMatrixClientOnAbort(livePool(), signal),
				async (session) =>
					verifyGeneratedTablePostcondition({
						session,
						postcondition: tablePostcondition,
						address: matrixAddresses().tableAddress,
					}),
			);

			expect(verified.kind).toBe('table');
		},
	);

	matrixProof(
		'proves the generated index expectation through one checked-out live session',
		async (signal) => {
			const verified = await withGeneratedPostconditionSession(
				destroyMatrixClientOnAbort(livePool(), signal),
				(session) =>
					verifyGeneratedIndexPostcondition({
						session,
						postcondition: indexPostcondition,
						address: matrixAddresses().indexAddress,
					}),
			);
			expect(verified.kind).toBe('index');
		},
	);

	matrixProof(
		'proves the generated CHECK expectation through one checked-out live session',
		async (signal) => {
			const verified = await withGeneratedPostconditionSession(
				destroyMatrixClientOnAbort(livePool(), signal),
				(session) =>
					verifyGeneratedCheckPostcondition({
						session,
						postcondition: checkPostcondition,
						address: matrixAddresses().checkAddress,
					}),
			);
			expect(verified.kind).toBe('constraint');
		},
	);

	matrixProof(
		'refuses the producer-generated drifted table expectation live',
		async (signal) => {
			await expect(
				withGeneratedPostconditionSession(
					destroyMatrixClientOnAbort(livePool(), signal),
					(session) =>
						verifyGeneratedTablePostcondition({
							session,
							postcondition: driftedTablePostcondition,
							address: matrixAddresses().tableAddress,
						}),
				),
			).rejects.toThrow('postcondition differs');
		},
	);

	matrixProof(
		'refuses the producer-generated drifted index expectation live',
		async (signal) => {
			await expect(
				withGeneratedPostconditionSession(
					destroyMatrixClientOnAbort(livePool(), signal),
					(session) =>
						verifyGeneratedIndexPostcondition({
							session,
							postcondition: driftedIndexPostcondition,
							address: matrixAddresses().indexAddress,
						}),
				),
			).rejects.toThrow('postcondition differs');
		},
	);

	matrixProof(
		'refuses the producer-generated drifted CHECK expectation live',
		async (signal) => {
			await expect(
				withGeneratedPostconditionSession(
					destroyMatrixClientOnAbort(livePool(), signal),
					(session) =>
						verifyGeneratedCheckPostcondition({
							session,
							postcondition: driftedCheckPostcondition,
							address: matrixAddresses().checkAddress,
						}),
				),
			).rejects.toThrow('postcondition differs');
		},
	);

	matrixProof(
		'defaults an absent index feature and refuses a present NULL',
		async (signal) => {
			const indexLiveProjection = (sql: string) =>
				sql.includes(
					'WHERE namespace.nspname = $1 AND index_relation.relname = $2',
				) && sql.includes('index_meta.indisunique');
			const exists = await withMatrixClient(signal, (client) =>
				catalogueColumnExistsWith(client, 'pg_index', 'indnullsnotdistinct'),
			);
			if (!exists) {
				expect(exists).toBe(false);
				return;
			}
			const fault = sessionWithPresentNull(
				destroyMatrixClientOnAbort(livePool(), signal),
				'nulls_not_distinct',
				indexLiveProjection,
			);
			await expect(
				withGeneratedPostconditionSession(fault, (session) =>
					verifyGeneratedIndexPostcondition({
						session,
						postcondition: indexPostcondition,
						address: matrixAddresses().indexAddress,
					}),
				),
			).rejects.toThrow('could not read a complete projection');
			fault.assertFiredOnce();
		},
	);

	matrixProof(
		'defaults an absent index key-count feature and refuses a present NULL',
		async (signal) => {
			const indexLiveProjection = (sql: string) =>
				sql.includes(
					'WHERE namespace.nspname = $1 AND index_relation.relname = $2',
				) && sql.includes('index_meta.indisunique');
			const exists = await withMatrixClient(signal, (client) =>
				catalogueColumnExistsWith(client, 'pg_index', 'indnkeyatts'),
			);
			if (!exists) {
				expect(exists).toBe(false);
				return;
			}
			const fault = sessionWithPresentNull(
				destroyMatrixClientOnAbort(livePool(), signal),
				'key_count',
				indexLiveProjection,
			);
			await expect(
				withGeneratedPostconditionSession(fault, (session) =>
					verifyGeneratedIndexPostcondition({
						session,
						postcondition: indexPostcondition,
						address: matrixAddresses().indexAddress,
					}),
				),
			).rejects.toThrow('could not read a complete projection');
			fault.assertFiredOnce();
		},
	);

	matrixProof(
		'defaults an absent CHECK enforcement feature and refuses a present NULL',
		async (signal) => {
			const checkLiveProjection = (sql: string) =>
				sql.includes('constraint_item.conrelid = $1::pg_catalog.oid') &&
				sql.includes('constraint_item.oid = $2::pg_catalog.oid');
			const enforcedExists = await withMatrixClient(signal, (client) =>
				catalogueColumnExistsWith(client, 'pg_constraint', 'conenforced'),
			);
			if (!enforcedExists) {
				expect(enforcedExists).toBe(false);
				return;
			}
			const fault = sessionWithPresentNull(
				destroyMatrixClientOnAbort(livePool(), signal),
				'enforced',
				checkLiveProjection,
			);
			await expect(
				withGeneratedPostconditionSession(fault, (session) =>
					verifyGeneratedCheckPostcondition({
						session,
						postcondition: checkPostcondition,
						address: matrixAddresses().checkAddress,
					}),
				),
			).rejects.toThrow('could not read a complete projection');
			fault.assertFiredOnce();
		},
	);
	matrixProof(
		'recreates a multi-column UNIQUE constraint from a snapshot',
		async () => {
			await withMatrixClient(undefined, async (client) => {
				await client.query(
					`CREATE TABLE ${schema}.unique_pair (area integer, code integer, CONSTRAINT unique_pair_key UNIQUE (code, area))`,
				);
			});
			const model = await createPgAdapter(livePool()).introspect({ schema });
			const statements = generateDDL(
				createPgPhysicalModel({ mode: 'physical', model, schema }),
			);
			expect(
				statements.filter((statement) => statement.includes('unique_pair_key')),
			).toEqual([
				`ALTER TABLE "${schema}"."unique_pair" ADD CONSTRAINT "unique_pair_key" UNIQUE ("code", "area");`,
			]);
		},
	);
	for (const [owner, constraint, dropped] of [
		['primary key', 'PRIMARY KEY', []],
		['UNIQUE constraint', 'UNIQUE', ['drop_primary_key']],
	] as const)
		matrixProof(
			`compares the own key of a partition attached to a ${owner}`,
			async () => {
				const root = `attached_${constraint.slice(0, 1).toLowerCase()}`;
				const leaf = `${root}_leaf`;
				await withMatrixClient(undefined, async (client) => {
					await client.query(
						`CREATE TABLE ${schema}.${root} (year integer NOT NULL, ${constraint} (year)) PARTITION BY RANGE (year);
						 CREATE TABLE ${schema}.${leaf} (year integer NOT NULL, CONSTRAINT "own ${root}" PRIMARY KEY (year));
						 ALTER TABLE ${schema}.${root} ATTACH PARTITION ${schema}.${leaf} FOR VALUES FROM (2024) TO (2025);`,
					);
				});
				const adapter = createPgAdapter(livePool());
				const live = await adapter.introspect({ schema });
				expect(live.getTable(leaf)?.catalog?.primaryKeyOwner).toEqual(
					constraint === 'PRIMARY KEY' ? { schema, name: root } : undefined,
				);
				const tables = new Map(
					[...live.tables].filter(([name]) => name === root || name === leaf),
				);
				const { primaryKey: _key, ...keyless } = tables.get(leaf)!;
				tables.set(leaf, keyless);
				const diff = await comparePgDatabaseSchema(
					adapter,
					createPgPhysicalModel({
						mode: 'physical',
						schema,
						model: new ModelIRImpl(tables, new Map()),
					}),
				);
				expect(
					diff.changes
						.filter(
							({ kind, table }) =>
								kind === 'drop_primary_key' && table === leaf,
						)
						.map(({ kind }) => kind),
				).toEqual(dropped);
			},
		);
	matrixProof(
		'adds a declared multi-column UNIQUE constraint and finds it again',
		async () => {
			await withMatrixClient(undefined, async (client) => {
				await client.query(
					`CREATE TABLE ${schema}.unique_declared (id integer PRIMARY KEY, area integer, code integer, note text)`,
				);
			});
			const nullable = (type: 'integer' | 'text') => ({ type, nullable: true });
			const physical = createPgPhysicalModel({
				mode: 'logical',
				schema,
				model: defineSchema(
					{
						unique_declared: {
							id: { type: 'integer', primaryKey: true },
							area: nullable('integer'),
							code: nullable('integer'),
							note: nullable('text'),
						},
					},
					{
						unique_declared: {
							uniqueConstraints: [
								{
									name: 'Declared Pair',
									columns: ['code', 'area'],
									include: ['note'],
									nullsNotDistinct: true,
									initiallyDeferred: true,
								},
							],
						},
					},
				).model,
			});
			const compare = async () => {
				const diff = await comparePgDatabaseSchema(
					createPgAdapter(livePool()),
					physical,
				);
				return {
					...diff,
					changes: diff.changes.filter(
						(change) => change.table === 'unique_declared',
					),
				};
			};
			const before = await compare();
			expect(before.changes.map(({ kind }) => kind)).toEqual([
				'add_unique_constraint',
			]);
			const statements = generateMigrationSQL(before);
			expect(statements).toEqual([
				`ALTER TABLE "${schema}"."unique_declared" ADD CONSTRAINT "Declared Pair" UNIQUE NULLS NOT DISTINCT ("code", "area") INCLUDE ("note") DEFERRABLE INITIALLY DEFERRED;`,
			]);
			await withMatrixClient(undefined, async (client) => {
				for (const statement of statements) await client.query(statement);
				expect(
					(
						await client.query(
							`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = '${schema}.unique_declared'::regclass AND contype = 'u'`,
						)
					).rows,
				).toEqual([
					{
						conname: 'Declared Pair',
						definition:
							'UNIQUE NULLS NOT DISTINCT (code, area) INCLUDE (note) DEFERRABLE INITIALLY DEFERRED',
					},
				]);
			});
			expect((await compare()).changes).toEqual([]);
		},
	);
	matrixProof(
		'copies the foreign-key attributes this version has',
		async () => {
			const pool = livePool();
			const { rows } = await pool.query<{ version: number }>(
				"SELECT current_setting('server_version_num')::integer AS version",
			);
			const cases = [
				...COMPOSITE_FOREIGN_KEY_CASES,
				...SINGLE_COLUMN_FOREIGN_KEY_CASES,
			].filter(
				({ clauses }) =>
					rows[0]!.version >= 180_000 || !clauses.includes('NOT ENFORCED'),
			);
			expect(cases).toHaveLength(rows[0]!.version >= 180_000 ? 12 : 10);
			for (const key of cases) {
				const source = newMatrixSchemaName();
				const target = newMatrixSchemaName();
				const owned: OwnedMatrixSchema[] = [];
				try {
					for (const name of [source, target])
						owned.push(await createOwnedMatrixSchema(pool, name));
					await createForeignKeySource(pool, source, key);
					const statements = generateDDL(
						createPgPhysicalModel({
							mode: 'logical',
							model: await createPgAdapter(pool).introspect({ schema: source }),
							schema: target,
						}),
					);
					for (const statement of statements) await pool.query(statement);
					expect(await readForeignKeys(pool, target), key.title).toEqual([
						{
							table: 'child',
							name: 'k',
							definition: key.definition,
							references: target,
						},
					]);
				} finally {
					for (const schemaToken of owned)
						await dropOwnedMatrixSchema(schemaToken);
				}
			}
		},
	);
	matrixProof(
		'introspects foreign-key facts beside the attributes of the model',
		async () => {
			await withMatrixClient(undefined, async (client) => {
				await client.query(
					`CREATE TABLE ${schema}.fk_facts_parent (id integer PRIMARY KEY); CREATE TABLE ${schema}.fk_facts_child (id integer PRIMARY KEY, parent_id integer); ALTER TABLE ${schema}.fk_facts_child ADD CONSTRAINT fk_facts_not_valid FOREIGN KEY (parent_id) REFERENCES ${schema}.fk_facts_parent (id) NOT VALID`,
				);
			});
			const model = await createPgAdapter(livePool()).introspect({ schema });
			expect(model.getTable('fk_facts_child')?.foreignKeys).toEqual([
				{
					columns: ['parent_id'],
					references: { table: 'fk_facts_parent', columns: ['id'] },
					notValid: true,
				},
			]);
			expect(model.foreignKeyFacts).toEqual([
				{
					table: 'fk_facts_child',
					name: 'fk_facts_not_valid',
					columns: ['parent_id'],
					references: { table: 'fk_facts_parent', columns: ['id'] },
					notValid: true,
					notEnforced: false,
					period: false,
					deferrable: false,
					initiallyDeferred: false,
					matchFull: false,
					deleteColumnList: false,
				},
			]);
		},
	);
	matrixProof(
		'declares the types, enums and CHECK constraints it reads',
		async () => {
			const source = newMatrixSchemaName();
			const owned = await createOwnedMatrixSchema(livePool(), source);
			try {
				await livePool().query(`
				CREATE TYPE ${source}.mood AS ENUM ('sad', 'ok');
				CREATE SEQUENCE ${source}.numbers;
				CREATE FUNCTION ${source}.f() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
				CREATE TABLE ${source}.notes (id smallint PRIMARY KEY, mood ${source}.mood NOT NULL DEFAULT 'ok',
					num bigint NOT NULL DEFAULT nextval('${source}.numbers'), called integer NOT NULL DEFAULT ${source}.f(),
					CONSTRAINT notes_f CHECK (called >= ${source}.f()),
					CONSTRAINT notes_id CHECK (id > 0),
					CONSTRAINT notes_alone CHECK (id < 9) NO INHERIT);
				CREATE INDEX notes_ok ON ${source}.notes (id) WHERE mood = 'ok';
				ALTER TABLE ${source}.notes ADD CONSTRAINT notes_later CHECK (id <> 7) NOT VALID`);
				const read = await getSchemaFromDb(createPgAdapter(livePool()), {
					schema: source,
				});
				expect(read.definition).toEqual({
					notes: {
						id: { type: 'integer', dbType: 'int2', primaryKey: true },
						mood: { type: 'string', dbType: { enum: 'mood' }, default: 'ok' },
						num: { type: 'bigint', default: { sequence: 'numbers' } },
						called: { type: 'integer', default: { sql: `${source}.f()` } },
					},
				});
				expect(read.constraints).toEqual({
					notes: {
						primaryKey: { name: 'notes_pkey' },
						checkConstraints: [
							{ name: 'notes_f', expression: `(called >= ${source}.f())` },
							{ name: 'notes_id', expression: '(id > 0)' },
							{ name: 'notes_later', expression: '(id <> 7)' },
						],
						indexes: [
							{
								name: 'notes_ok',
								columns: ['id'],
								where: `(mood = 'ok'::${source}.mood)`,
							},
						],
					},
				});
				expect(read.extras?.enums).toEqual({ mood: ['sad', 'ok'] });
				expect(Object.keys(read.extras?.sequences ?? {})).toEqual(['numbers']);
				expect(read.extras?.boundTo).toEqual({
					schema: source,
					uses: [
						{
							table: 'notes',
							check: 'notes_f',
							objects: [`function ${source}.f()`],
						},
						{
							table: 'notes',
							default: 'called',
							objects: [`function ${source}.f()`],
						},
						{
							table: 'notes',
							index: 'notes_ok',
							objects: [`type ${source}.mood`],
						},
					],
				});
				expect(read.warnings).toEqual([
					'CHECK constraint "notes_alone" on table "notes" is left out of the schema: it is NO INHERIT, which a schema cannot declare. A comparison with this schema proposes to remove it.',
					'CHECK constraint "notes_later" on table "notes" is NOT VALID in the database, which a schema cannot declare. A comparison with this schema proposes to validate it.',
				]);
			} finally {
				await dropOwnedMatrixSchema(owned);
			}
		},
	);
	matrixProof(
		'gives a copy the primary keys that were read, on each version',
		async () => {
			const pool = livePool();
			const source = newMatrixSchemaName();
			const target = newMatrixSchemaName();
			const owned = await createOwnedMatrixSchema(pool, source);
			const copy = await createOwnedMatrixSchema(pool, target);
			const directTarget = newMatrixSchemaName();
			const direct = await createOwnedMatrixSchema(pool, directTarget);
			const keysOf = async (name: string) =>
				(
					await pool.query(
						`SELECT conrelid::regclass::text AS table, conname::text AS name,
						        pg_get_constraintdef(oid) AS definition
						   FROM pg_constraint
						  WHERE contype = 'p' AND connamespace = $1::regnamespace
						  ORDER BY conname`,
						[name],
					)
				).rows.map((row) => ({
					...row,
					table: row.table.replace(`${name}.`, ''),
				}));
			try {
				await pool.query(`
					CREATE TABLE ${source}.dept (id integer PRIMARY KEY);
					CREATE TABLE ${source}.badge (dept_id integer REFERENCES ${source}.dept (id));
					CREATE TABLE ${source}.assignments (employee_id integer, starts_on date,
						CONSTRAINT who_when PRIMARY KEY (starts_on, employee_id));
					CREATE TABLE ${source}.measures (id integer);`);
				const read = await getSchemaFromDb(createPgAdapter(pool), {
					schema: source,
				});
				const rebuilt = defineSchema(
					read.definition,
					read.constraints,
					undefined,
					read.extras,
				);
				for (const [model, schemaName] of [
					[rebuilt.model, target],
					[read.model, directTarget],
				] as const)
					await pool.query(
						generateDDL(
							createPgPhysicalModel({
								mode: 'logical',
								model,
								schema: schemaName,
								dbCasing: 'snake_case',
							}),
						).join('\n'),
					);
				for (const name of [target, directTarget])
					expect(
						(
							await pool.query(
								'SELECT tablename::text AS name FROM pg_tables WHERE schemaname = $1 ORDER BY 1',
								[name],
							)
						).rows.map((row) => row.name),
					).toEqual(['assignments', 'badge', 'dept', 'measures']);
				const keys = [
					{
						table: 'dept',
						name: 'dept_pkey',
						definition: 'PRIMARY KEY (id)',
					},
					{
						table: 'assignments',
						name: 'who_when',
						definition: 'PRIMARY KEY (starts_on, employee_id)',
					},
				];
				expect(await keysOf(source)).toEqual(keys);
				expect(await keysOf(target)).toEqual(keys);
				expect(await keysOf(directTarget)).toEqual(keys);
			} finally {
				await dropOwnedMatrixSchema(copy);
				await dropOwnedMatrixSchema(direct);
				await dropOwnedMatrixSchema(owned);
			}
		},
	);
	matrixProof(
		'names what a declaration cannot say, on each version',
		async () => {
			const pool = livePool();
			const source = newMatrixSchemaName();
			const owned = await createOwnedMatrixSchema(pool, source);
			try {
				await pool.query(`
					CREATE FUNCTION ${source}.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
					CREATE TABLE ${source}.items (
						id integer PRIMARY KEY DEFERRABLE,
						n integer CONSTRAINT items_n UNIQUE NULLS NOT DISTINCT,
						twice integer GENERATED ALWAYS AS (id * 2) STORED,
						during int4range,
						CONSTRAINT items_during EXCLUDE USING gist (during WITH &&)
					);
					CREATE INDEX items_order ON ${source}.items (n DESC);
					CREATE TRIGGER items_trigger AFTER INSERT ON ${source}.items
						FOR EACH ROW EXECUTE FUNCTION ${source}.noop();`);
				const read = await getSchemaFromDb(
					createPgAdapter(pool, { schemaName: source }),
					{ schema: source },
				);
				expect(read.warnings).toEqual([
					'Table "items" has the trigger "items_trigger". A copy does not have it.',
					'Table "items" has the EXCLUDE constraint "items_during". A copy does not have it.',
					'Table "items" has options on the constraints "items_n" (NULLS NOT DISTINCT), "items_pkey" (DEFERRABLE). A copy does not have these options.',
					'Table "items" has the generated column "twice". A copy has an ordinary column.',
					'Table "items" has the index "items_order" with an order or a collation of its own. An index that the declaration creates has the default order and the collation of its column.',
				]);
			} finally {
				await dropOwnedMatrixSchema(owned);
			}
		},
	);
});
