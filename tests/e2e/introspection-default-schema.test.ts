/**
 * #283 — catalog reads default to the session's current_schema(), not literal
 * 'public'.
 *
 * On a connection whose search_path points at a non-public schema, the adapter's
 * catalog helpers (listIndexes / indexExists / storageSize) must inspect that
 * schema when no explicit/adapter schema is given — previously they hard-coded
 * 'public' and silently missed the objects (astix-io/astix#195).
 */

import { execFileSync } from 'node:child_process';
import { createPgAdapter, introspect } from '@dbsp/adapter-pgsql';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'default_schema_test';
// An empty schema placed FIRST on the search_path. current_schema() returns this
// (the first existing schema), but `widgets` only exists in SCHEMA — so a naive
// current_schema() resolution would miss it; search_path-aware resolution (via
// to_regclass / ::regclass) finds it. This is the multi-entry-search_path edge.
const EMPTY_FIRST = 'default_schema_test_empty';

// A dedicated pool whose connections start with search_path = EMPTY_FIRST, SCHEMA.
let scopedPool: Pool;

describe('#283 catalog reads resolve the table search_path-aware (real PG)', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await dropSchema(EMPTY_FIRST);
		await createSchema(SCHEMA);
		await createSchema(EMPTY_FIRST);
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${SCHEMA}.widgets (id integer PRIMARY KEY, label text)`,
		);
		await pool.query(
			`CREATE INDEX idx_widgets_label ON ${SCHEMA}.widgets (label)`,
		);

		const connectionString = process.env.DATABASE_URL;
		if (!connectionString) throw new Error('DATABASE_URL not set');
		scopedPool = new Pool({
			connectionString,
			options: `-c search_path=${EMPTY_FIRST},${SCHEMA}`,
		});
	});

	afterAll(async () => {
		await scopedPool?.end();
		await dropSchema(SCHEMA);
		await dropSchema(EMPTY_FIRST);
		await closeTestDb();
	});

	it('listIndexes finds indexes where the table resolves, not in the first (empty) search_path schema', async () => {
		// No schemaName on the adapter and no explicit schema arg → the table is
		// resolved search_path-aware (SCHEMA), even though current_schema() is
		// EMPTY_FIRST.
		const adapter = createPgAdapter(scopedPool);
		const indexes = await adapter.listIndexes('widgets');
		expect(indexes.map((i) => i.name)).toContain('idx_widgets_label');
	});

	it('indexExists resolves the table search_path-aware when no schema is given', async () => {
		const adapter = createPgAdapter(scopedPool);
		expect(await adapter.indexExists('idx_widgets_label', 'widgets')).toBe(
			true,
		);
	});

	it('storageSize resolves the table search_path-aware when no schema is given', async () => {
		const adapter = createPgAdapter(scopedPool);
		expect(await adapter.storageSize('widgets')).toBeGreaterThan(0);
	});

	it('inventories only the first effective schema, even when it is empty', async () => {
		expect([...(await introspect(scopedPool)).tables.keys()]).toEqual([]);
	});
});

describe('#289 PostgreSQL introspection schema selection', () => {
	const target = 'introspection_current_schema';
	const configured = 'introspection_configured_schema';
	const table = 'introspection_scope_witness';
	const options = { include: [table, 'parents'] };
	let ambientPool: Pool;

	function poolWithPath(searchPath: string) {
		return new Pool({
			connectionString: process.env.DATABASE_URL,
			options: `-c search_path=${searchPath}`,
			max: 1,
			connectionTimeoutMillis: 3000,
		});
	}

	beforeAll(async () => {
		await createSchema(target);
		await createSchema(configured);
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE public.${table} (public_value integer);
			CREATE TABLE ${configured}.${table} (configured_value integer);
			CREATE TABLE ${target}.parents (id integer PRIMARY KEY);
			CREATE TABLE ${configured}.parents (id integer PRIMARY KEY);
			CREATE TABLE ${target}.${table} (
				path_value integer,
				local_id integer REFERENCES ${target}.parents,
				remote_id integer REFERENCES ${configured}.parents
			);
		`);
		ambientPool = poolWithPath(`${target},public`);
	});

	afterAll(async () => {
		await ambientPool?.end();
		const pool = await getTestPool();
		await pool.query(`DROP TABLE IF EXISTS public.${table}`);
		await dropSchema(target);
		await dropSchema(configured);
		await closeTestDb();
	});

	it('selects the current schema, the configured schema and explicit overrides in order', async () => {
		let acquisitions = 0;
		ambientPool.on('acquire', () => {
			acquisitions++;
		});
		const unconfigured = createPgAdapter(ambientPool);
		for (const read of [
			() => introspect(ambientPool, options),
			() => unconfigured.introspect(options),
		]) {
			const before = acquisitions;
			const observed = (await read()).getTable(table);
			expect(observed?.columns.map(({ name }) => name)).toEqual([
				'path_value',
				'local_id',
				'remote_id',
			]);
			expect(observed?.foreignKeys).toEqual([
				{
					columns: ['local_id'],
					references: { table: 'parents', columns: ['id'] },
				},
				{
					columns: ['remote_id'],
					references: { schema: configured, table: 'parents', columns: ['id'] },
				},
			]);
			expect(acquisitions - before).toBe(1);
		}
		const adapter = createPgAdapter(ambientPool, { schemaName: configured });
		expect(
			(await adapter.introspect(options)).getTable(table)?.columns[0]?.name,
		).toBe('configured_value');
		expect(
			(await adapter.introspect({ ...options, schema: 'public' })).getTable(
				table,
			)?.columns[0]?.name,
		).toBe('public_value');
		expect(
			(
				await introspect(ambientPool, { ...options, schema: configured })
			).getTable(table)?.columns[0]?.name,
		).toBe('configured_value');
		const ordinaryPool = poolWithPath('public');
		try {
			expect(
				(await introspect(ordinaryPool, options)).getTable(table)?.columns[0]
					?.name,
			).toBe('public_value');
		} finally {
			await ordinaryPool.end();
		}
	});

	it('reuses the caller transaction and the existing adapter transaction', async () => {
		const pool = await getTestPool();
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await client.query(`SET LOCAL search_path TO ${target}, public`);
			await client.query(
				`CREATE TABLE ${target}.pending_catalogue (id integer)`,
			);
			const adapter = createPgAdapter(client, { borrowedClient: true });
			expect([
				...(
					await adapter.introspect({ include: ['pending_catalogue'] })
				).tables.keys(),
			]).toEqual(['pending_catalogue']);
			expect(
				(await client.query('SELECT pg_catalog.current_schema() AS schema'))
					.rows,
			).toEqual([{ schema: target }]);
			await client.query('ROLLBACK');
			expect(
				(
					await client.query(
						'SELECT pg_catalog.to_regclass($1) AS table_name',
						[`${target}.pending_catalogue`],
					)
				).rows,
			).toEqual([{ table_name: null }]);
		} finally {
			client.release(true);
		}

		await createPgAdapter(ambientPool).transaction(async (transaction) => {
			await transaction.executeRaw(
				`CREATE TABLE ${target}.transaction_catalogue (id integer)`,
			);
			expect([
				...(
					await transaction.introspect({ include: ['transaction_catalogue'] })
				).tables.keys(),
			]).toEqual(['transaction_catalogue']);
			expect(
				await transaction.executeRaw('SHOW transaction_read_only'),
			).toEqual([{ transaction_read_only: 'off' }]);
			await transaction.executeRaw(
				`DROP TABLE ${target}.transaction_catalogue`,
			);
		});
	});

	it('serializes ambient reads on an already pinned checkout', async () => {
		const adapter = createPgAdapter(ambientPool);
		await adapter.withPinnedConnection(async (pinned) => {
			const results = await Promise.all([
				pinned.introspect(options),
				pinned.introspect(options),
				pinned.introspect({ ...options, schema: 'public' }),
			]);
			expect(
				results.map((model) => model.getTable(table)?.columns[0]?.name),
			).toEqual(['path_value', 'path_value', 'public_value']);
			expect(await pinned.executeRaw('SHOW transaction_read_only')).toEqual([
				{ transaction_read_only: 'off' },
			]);
		});
	});

	it('retires a pinned backend when BEGIN expires before its acknowledgement', async () => {
		const pool = poolWithPath(`${target},public`);
		let backend = 0;
		pool.once('connect', (client) => {
			const monitored = client as unknown as {
				processID: number;
				query: (...args: unknown[]) => unknown;
				connection: { stream: { pause(): void; resume(): void } };
			};
			backend = monitored.processID;
			const query = monitored.query.bind(monitored);
			monitored.query = (input, ...args) => {
				if (typeof input !== 'string' || !input.startsWith('BEGIN'))
					return query(input, ...args);
				monitored.query = query;
				monitored.connection.stream.pause();
				setTimeout(() => monitored.connection.stream.resume(), 150);
				return query({ text: input, query_timeout: 30 });
			};
		});
		try {
			await expect(
				createPgAdapter(pool).withPinnedConnection((pinned) =>
					pinned.introspect(options),
				),
			).rejects.toThrow('Query read timeout');
			expect(backend).toBeGreaterThan(0);
			const observer = await getTestPool();
			await expect
				.poll(async () => {
					const result = await observer.query(
						'SELECT xact_start IS NOT NULL AS open FROM pg_catalog.pg_stat_activity WHERE pid = $1',
						[backend],
					);
					return result.rows.some(({ open }) => open);
				})
				.toBe(false);
			expect((await pool.query('SELECT 7 AS value')).rows).toEqual([
				{ value: 7 },
			]);
		} finally {
			await pool.end();
		}
	});

	it('preserves the first SQL failure when concurrent pinned introspections are awaited together', async () => {
		const pool = poolWithPath(`${target},public`);
		pool.once('connect', (client) => {
			const monitored = client as unknown as {
				query: (...args: unknown[]) => unknown;
			};
			const query = monitored.query.bind(monitored);
			monitored.query = (input, ...args) => {
				if (typeof input !== 'string' || !input.includes('current_schema()'))
					return query(input, ...args);
				monitored.query = query;
				return query('SELECT 1 / 0');
			};
		});
		try {
			await expect(
				createPgAdapter(pool).withPinnedConnection((pinned) =>
					Promise.all([pinned.introspect(options), pinned.introspect(options)]),
				),
			).rejects.toMatchObject({ code: '22012' });
			expect((await pool.query('SELECT 7 AS value')).rows).toEqual([
				{ value: 7 },
			]);
		} finally {
			await pool.end();
		}
	});

	it('refuses the pg_temp selector and accepts the owning connection’s concrete schema', async () => {
		const pool = await getTestPool();
		const client = await pool.connect();
		try {
			await client.query(
				'CREATE TEMP TABLE introspection_temp_witness (id integer)',
			);
			await client.query('SET search_path TO pg_temp');
			const concrete = (
				await client.query<{ schema: string }>(
					'SELECT pg_catalog.current_schema() AS schema',
				)
			).rows[0]?.schema;
			expect(concrete).toMatch(/^pg_temp_\d+$/);
			if (!concrete) throw new Error('Temporary catalog schema is required');
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const tempOptions = { include: ['introspection_temp_witness'] };
			await expect(
				introspect(pool, { ...tempOptions, schema: 'pg_temp' }),
			).rejects.toThrow(/pg_temp.*session alias/);
			await expect(
				adapter.introspect({ ...tempOptions, schema: 'pg_temp' }),
			).rejects.toThrow(/pg_temp.*session alias/);
			const configuredAlias = adapter.withSchema('pg_temp');
			await expect(configuredAlias.introspect(tempOptions)).rejects.toThrow(
				/pg_temp.*session alias/,
			);
			expect([
				...(
					await configuredAlias.introspect({ ...tempOptions, schema: concrete })
				).tables.keys(),
			]).toEqual(['introspection_temp_witness']);
			expect([
				...(await adapter.introspect(tempOptions)).tables.keys(),
			]).toEqual(['introspection_temp_witness']);
			expect([
				...(
					await introspect(pool, { ...tempOptions, schema: concrete })
				).tables.keys(),
			]).toEqual([]);
		} finally {
			client.release(true);
		}
	});

	it('refuses a missing effective schema and leaves no open pool transaction', async () => {
		const pool = poolWithPath('introspection_absent_schema');
		const observer = await getTestPool();
		let backend = 0;
		pool.on('acquire', (client) => {
			backend = (client as unknown as { processID: number }).processID;
		});
		try {
			for (const read of [
				() => introspect(pool),
				() => createPgAdapter(pool).introspect(),
			]) {
				await expect(read()).rejects.toThrow(/current schema.*schema option/i);
				const result = await observer.query(
					'SELECT xact_start IS NOT NULL AS open FROM pg_catalog.pg_stat_activity WHERE pid = $1',
					[backend],
				);
				expect(result.rows.some(({ open }) => open)).toBe(false);
				expect(
					(await introspect(pool, { ...options, schema: 'public' })).getTable(
						table,
					)?.columns[0]?.name,
				).toBe('public_value');
				expect(
					(
						await createPgAdapter(pool, { schemaName: configured }).introspect(
							options,
						)
					).getTable(table)?.columns[0]?.name,
				).toBe('configured_value');
			}
		} finally {
			await pool.end();
		}
	});

	it('leaves neither a failed pool transaction nor an aborted borrowed transaction after SQL errors', async () => {
		const owner = await getTestPool();
		const database = `introspection_errors_${process.pid}`;
		const role = `introspection_reader_${process.pid}`;
		const url = new URL(process.env.DATABASE_URL!);
		url.pathname = `/${database}`;
		await owner.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
		const fixture = new Pool({ connectionString: url.toString() });
		const restricted = new Pool({
			connectionString: url.toString(),
			options: `-c role=${role}`,
			max: 1,
			connectionTimeoutMillis: 3000,
		});
		try {
			await fixture.query(`CREATE ROLE "${role}"; CREATE SCHEMA dbsp_meta;`);
			for (const read of [
				() => introspect(restricted),
				() => createPgAdapter(restricted).introspect(),
			]) {
				await expect(read()).rejects.toMatchObject({ code: '42501' });
				const leaked = await fixture.query(
					'SELECT state FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND state LIKE $2',
					[database, 'idle in transaction%'],
				);
				expect(leaked.rows).toEqual([]);
				expect((await restricted.query('SELECT 7 AS value')).rows).toEqual([
					{ value: 7 },
				]);
			}

			const client = await fixture.connect();
			try {
				await client.query('BEGIN');
				await client.query(`
					GRANT USAGE ON SCHEMA dbsp_meta TO "${role}";
					REVOKE EXECUTE ON FUNCTION pg_catalog.current_schema() FROM PUBLIC;
					SET LOCAL ROLE "${role}";
				`);
				const borrowed = createPgAdapter(client, { borrowedClient: true });
				expect(
					(await borrowed.introspect({ schema: 'public' })).tables.size,
				).toBe(0);
				await expect(borrowed.introspect()).rejects.toMatchObject({
					code: '42501',
				});
				expect((await client.query('SELECT 7 AS value')).rows).toEqual([
					{ value: 7 },
				]);
			} finally {
				try {
					await client.query('ROLLBACK');
				} finally {
					client.release(true);
				}
			}
		} finally {
			await Promise.all([fixture.end(), restricted.end()]);
			await owner.query(`DROP DATABASE "${database}"`);
			await owner.query(`DROP ROLE IF EXISTS "${role}"`);
		}
	});

	it.each(['pool', 'pinned'])(
		'rejects socket loss during ambient introspection on a %s',
		(mode) => {
			const output = execFileSync(
				process.execPath,
				[
					'--input-type=module',
					'--eval',
					`
			import { Pool } from 'pg';
			import { createPgAdapter, introspect } from '@dbsp/adapter-pgsql';
			const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
			pool.once('acquire', (client) => {
				const query = client.query.bind(client);
				client.query = () => {
					client.query = query;
					const pending = query('SELECT pg_sleep(30)');
					setImmediate(() => client.connection.stream.destroy());
					return pending;
				};
			});
			try {
				await ${mode === 'pool' ? 'introspect(pool)' : 'createPgAdapter(pool).withPinnedConnection((pinned) => pinned.introspect())'};
				throw new Error('Socket loss unexpectedly resolved');
			} catch (error) {
				if (!(error instanceof Error) || !error.message.includes('Connection terminated unexpectedly')) {
					throw error;
				}
			}
			console.log((await pool.query('SELECT 7 AS value')).rows[0].value);
			await pool.end();
		`,
				],
				{ encoding: 'utf8', timeout: 10000 },
			);
			expect(output.trim()).toBe('7');
		},
	);
});
