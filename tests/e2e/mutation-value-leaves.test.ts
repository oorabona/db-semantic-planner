/**
 * ADR 0011 delivery 4 on real PostgreSQL: mutation values store the same rows
 * whether an INSERT takes VALUES (2 rows) or the unnest strategy (51 rows,
 * above the default batchThreshold of 50), and expression values compile.
 */

import { createSecretKey, webcrypto } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { types as nodeTypes } from 'node:util';
import { runInNewContext } from 'node:vm';
import {
	and,
	any,
	array,
	batchValues,
	caseWhen,
	cast,
	createHookManager,
	createOrm,
	ExpressionRef,
	eq,
	existsSubquery,
	exprRef,
	fn,
	gt,
	InvalidOperationError,
	inArray,
	inSubquery,
	like,
	literal,
	ModelIRImpl,
	type MutationHookContext,
	neq,
	not,
	nqlRaw,
	op,
	outerRef,
	POSTGRESQL_CAPABILITIES,
	param,
	plan as planQuery,
	planRecursive,
	rangeContainedBy,
	rangeContains,
	rangeOverlaps,
	raw,
	sql as rawSql,
	ref,
	SubqueryExpression,
	schema,
	some,
	subquery,
} from '@dbsp/core';
import {
	compile as compileNql,
	NqlCompiler,
	parse as parseNql,
} from '@dbsp/nql';
import type {
	CompiledNqlQuery,
	ModelIR,
	QueryIntent,
	WhereIntent,
} from '@dbsp/types';
import { rebuildCompiledQuery } from '@dbsp/types/adapter-sdk';
import { Client, type Connection, Pool, type PoolClient, types } from 'pg';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
	PgAdapter,
	PgTransactionAbortedError,
} from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';
import { sql } from './testkit/sql.js';

const SCHEMA = 'mutation_value_leaves_e2e';

const p08Model = schema({
	p08_read: {
		id: { type: 'integer', primaryKey: true },
		tags: { type: 'text', array: true },
	},
	p08_written: {
		id: { type: 'integer', primaryKey: true },
		tags: { type: 'text', array: true },
	},
	p08_interval: {
		k: { type: 'text', dbType: 'interval day', primaryKey: true },
		value: { type: 'text' },
	},
	p08_match: {
		k: { type: 'text', primaryKey: true },
		value: { type: 'text' },
	},
	p08_shadow: {
		id: { type: 'integer', primaryKey: true },
		label: { type: 'text', nullable: true },
	},
});

function p08Orm(client: PoolClient) {
	return createOrm({
		schema: p08Model,
		adapter: createPgAdapter(client, { borrowedClient: true }),
	});
}

async function p08Transaction(run: (client: PoolClient) => Promise<void>) {
	const client = await (await getTestPool()).connect();
	try {
		await client.query('BEGIN');
		await run(client);
	} finally {
		try {
			await client.query('ROLLBACK');
		} finally {
			client.release(true);
		}
	}
}

async function p08ArraySource(client: PoolClient) {
	await client.query(`CREATE TEMP TABLE p08_read (id int4 PRIMARY KEY, tags text[]);
		INSERT INTO p08_read VALUES (1, ARRAY['blue']);
		CREATE TEMP TABLE p08_written (id int4 PRIMARY KEY, tags text[])`);
	return p08Orm(client);
}

async function p08RefusesNull(
	client: PoolClient,
	run: () => Promise<unknown>,
	name: string,
) {
	await client.query('SAVEPOINT p08_null');
	try {
		await expect(run()).rejects.toMatchObject({
			code: '22P02',
			message: expect.stringContaining(`${name}: SQL NULL`),
		});
	} finally {
		await client.query('ROLLBACK TO SAVEPOINT p08_null; RELEASE p08_null');
	}
}

describe('array transport identity and bound cells', () => {
	it('distinguishes an enum label from a SQL null even with a JSON cast', async () => {
		await p08Transaction(async (client) => {
			await client.query(`
				CREATE SCHEMA p08_enum_input;
				CREATE TYPE p08_enum_input.label AS ENUM ('blue', 'fallback', 'NULL');
				CREATE FUNCTION p08_enum_input.label_json(p08_enum_input.label) RETURNS json
					LANGUAGE sql IMMUTABLE AS 'SELECT ''null''::json';
				CREATE CAST (p08_enum_input.label AS json) WITH FUNCTION p08_enum_input.label_json(p08_enum_input.label);
				CREATE TEMP TABLE p08_enum_source (tags p08_enum_input.label[]);
				INSERT INTO p08_enum_source VALUES (ARRAY['blue'::p08_enum_input.label]);
				SET LOCAL array_nulls=off`);
			const orm = createOrm({
				schema: schema({
					p08_enum_source: {
						tags: { type: 'text', dbType: 'p08_enum_input.label[]' },
					},
				}),
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			const read = (cells: (string | null)[]) =>
				orm
					.select('p08_enum_source')
					.columns([
						cast(fn('array_cat', exprRef('tags'), param(cells)), 'text').as(
							'v',
						),
					])
					.all();
			await expect(read(['fallback', 'NULL'])).resolves.toEqual([
				{ v: '{blue,fallback,"NULL"}' },
			]);
			await p08RefusesNull(client, () => read(['fallback', null]), 'array_cat');
			await client.query('SET LOCAL array_nulls=on');
			await expect(read(['NULL', null])).resolves.toEqual([
				{ v: '{blue,"NULL",NULL}' },
			]);
		});
	});

	it('keeps json[] elements valid outside the JSONB numeric range', async () => {
		await p08Transaction(async (client) => {
			await client.query('SET LOCAL array_nulls=on');
			const orm = p08Orm(client);
			await expect(
				orm
					.selectExpression(
						cast(
							fn(
								'array_cat',
								cast(literal('{false}'), 'json[]'),
								param(['1e1000000', null]),
							),
							'text',
						).as('v'),
					)
					.execute(),
			).resolves.toEqual([{ v: '{false,1e1000000,NULL}' }]);
		});
	});

	it('keeps a CTE filter visible to PostgreSQL when checking an array bind', async () => {
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			await client.query(
				"SET LOCAL array_nulls=on; INSERT INTO p08_read VALUES (2, ARRAY['second'])",
			);
			const source = orm
				.select('p08_read')
				.columns([
					'id',
					fn('array_cat', exprRef('tags'), param(['fallback', null])).as(
						'cells',
					),
					op('/', literal(10), op('-', exprRef('id'), literal(2))).as('ratio'),
				]);
			const read = orm
				.withCte('projected')
				.as(source)
				.query((q) =>
					q
						.select('projected')
						.where(eq('id', 1))
						.columns(['id', 'cells', 'ratio']),
				);
			await expect(read.all()).resolves.toEqual([
				{ id: 1, cells: ['blue', 'fallback', null], ratio: -10 },
			]);
			await client.query('SET LOCAL array_nulls=off');
			await p08RefusesNull(client, () => read.all(), 'array_cat');
		});
	});

	it('does not validate an unused projection under LIMIT 0', async () => {
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			await client.query('SET LOCAL array_nulls=off');
			const read = (limit: number) =>
				orm
					.select('p08_read')
					.columns([
						fn('array_cat', exprRef('tags'), param(['fallback', null])).as('v'),
					])
					.limit(limit);
			await expect(read(0).all()).resolves.toEqual([]);
			await p08RefusesNull(client, () => read(1).all(), 'array_cat');
		});
	});

	it('describes and checks candidate arguments while ordinary reads retain one query exchange', async () => {
		const offline = createOrm({
			schema: p08Model,
			adapter: createPgCompileOnlyAdapter({ model: p08Model.model }),
		});
		const readArray = (
			orm: Pick<typeof offline, 'select'>,
			cells: (string | null)[] = ['fallback', null],
		) =>
			orm
				.select('p08_read')
				.columns([fn('array_cat', exprRef('tags'), param(cells)).as('v')]);
		expect(readArray(offline).dump()).toMatchObject({
			sql: 'SELECT array_cat(tags, $1) AS v FROM p08_read\n/* PostgreSQL validates native array binds with null-like cells at execution. */',
			params: [['fallback', null]],
			meta: { runtimeArrayInputCheck: true },
		});
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			await client.query('SET LOCAL array_nulls=on');
			const connection = (client as PoolClient & { connection: Connection })
				.connection;
			const describe = vi.spyOn(connection, 'describe');
			const flush = vi.spyOn(connection, 'flush');
			const bind = vi.spyOn(connection, 'bind');
			try {
				const ordinary = orm
					.select('p08_read')
					.columns(['id'])
					.where(eq('id', 1));
				await expect(ordinary.all()).resolves.toEqual([{ id: 1 }]);
				expect(describe.mock.calls.map(([message]) => message.type)).toEqual([
					'P',
				]);
				expect(flush).toHaveBeenCalledTimes(0);

				describe.mockClear();
				await expect(
					readArray(orm, ['fallback', 'NULL']).all(),
				).resolves.toEqual([{ v: ['blue', 'fallback', 'NULL'] }]);
				expect(describe.mock.calls.map(([message]) => message.type)).toEqual([
					'P',
				]);
				expect(flush).toHaveBeenCalledTimes(0);

				describe.mockClear();
				bind.mockClear();
				const checked = readArray(orm);
				expect(checked.dump().meta).toMatchObject({
					runtimeArrayInputCheck: true,
				});
				await expect(checked.all()).resolves.toEqual([
					{ v: ['blue', 'fallback', null] },
				]);
				expect(describe.mock.calls.map(([message]) => message.type)).toEqual([
					'S',
					'P',
					'P',
				]);
				expect(flush).toHaveBeenCalledTimes(1);
				expect(bind.mock.calls.map(([request]) => request?.values)).toEqual([
					[],
					[['fallback', null]],
				]);
			} finally {
				describe.mockRestore();
				flush.mockRestore();
				bind.mockRestore();
			}
		});
	});

	it('shows runtime validation in composed dumps on a compile-only adapter', () => {
		const orm = createOrm({
			schema: p08Model,
			adapter: createPgCompileOnlyAdapter({ model: p08Model.model }),
		});
		const source = orm
			.select('p08_read')
			.columns([
				'id',
				fn('array_cat', exprRef('tags'), param(['fallback', null])).as('tags'),
			]);
		const withSource = orm.withCte('p08_input').as(source);
		const read = withSource.query((q) =>
			q.select('p08_input').columns(['id', 'tags']),
		);
		const write = withSource.query((q) =>
			q.insert('p08_written').from('p08_input', { columns: ['id', 'tags'] }),
		);
		const union = source.unionAll(
			orm.select('p08_read').columns(['id', 'tags']),
		);
		for (const { sql } of [read.dump(), write.dump(), union.dump()]) {
			expect(sql).toContain(
				'/* PostgreSQL validates native array binds with null-like cells at execution. */',
			);
		}
	});

	it('refuses corrupt array binds before a recursive predicate can choose a root (#1588)', async () => {
		await p08Transaction(async (client) => {
			const definition = schema({
				p08_tree: {
					id: 'integer',
					parent_id: 'integer',
					tags: { type: 'text', dbType: 'text[]' },
				},
			});
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				model: definition.model,
			});
			const orm = createOrm({ schema: definition, adapter });
			await client.query(
				"CREATE TEMP TABLE p08_tree (id int4, parent_id int4, tags text[]); INSERT INTO p08_tree VALUES (1,NULL,ARRAY['blue']); SET LOCAL array_nulls=on",
			);
			const source = orm
				.select('p08_tree')
				.columns(['id'])
				.where(
					fn('array_cat', exprRef('tags'), param(['fallback', null])).eq(
						cast(literal('{blue,fallback,"NULL"}'), 'text[]'),
					),
				);
			const queries = [inSubquery('id', source), exprRef('id').eq(source)].map(
				(where) =>
					adapter.compileRecursive(
						planRecursive(
							{
								type: 'recursive',
								cteName: 'tree',
								start: {
									from: 'p08_tree',
									nodeIdExpr: { kind: 'column', name: 'id' },
									where,
								},
								traversal: {
									kind: 'adjacency',
									nodeTable: 'p08_tree',
									nodeId: 'id',
									parentId: 'parent_id',
									direction: 'descendants',
								},
								maxDepth: 1,
							},
							definition.model,
						),
						definition.model,
					),
			);
			for (const query of queries)
				await expect(adapter.execute(query)).resolves.toEqual([]);
			await client.query('SET LOCAL array_nulls=off');
			for (const query of queries) {
				await p08RefusesNull(client, () => adapter.execute(query), 'array_cat');
			}
		});
	});

	it('checks array arguments during cursor execution on a pinned connection', async () => {
		const orm = createOrm({
			schema: p08Model,
			adapter: createPgAdapter(await getTestPool()),
		});
		await orm.withPinnedConnection((pinned) =>
			pinned.transaction(async (tx) => {
				await tx.sql('SET LOCAL array_nulls=on').execute();
				await tx
					.sql(
						'CREATE TEMP TABLE p08_read (id int4, tags text[]) ON COMMIT DROP',
					)
					.execute();
				await tx
					.sql("INSERT INTO p08_read VALUES (1, ARRAY['blue'])")
					.execute();
				const read = async (database: Pick<typeof tx, 'select'>) => {
					const rows: unknown[] = [];
					const query = database
						.select('p08_read')
						.columns([
							fn('array_cat', exprRef('tags'), param(['fallback', null])).as(
								'v',
							),
						]);
					for await (const row of query.stream({ chunkSize: 1 }))
						rows.push(row);
					return rows;
				};
				expect(await read(tx)).toEqual([{ v: ['blue', 'fallback', null] }]);
				await tx.sql('SET LOCAL array_nulls=off').execute();
				await expect(tx.transaction(read)).rejects.toMatchObject({
					code: '22P02',
					message: expect.stringContaining('array_cat: SQL NULL'),
				});
				expect(await tx.select('p08_read').columns(['id']).all()).toEqual([
					{ id: 1 },
				]);
			}),
		);
	});

	it('keeps type discovery and the one business Bind inside one implicit transaction', async () => {
		const pool = new Pool({ ...(await getTestPool()).options, max: 1 });
		const client = await pool.connect();
		const connection = (client as PoolClient & { connection: Connection })
			.connection;
		const bind = vi.spyOn(connection, 'bind');
		const flush = vi.spyOn(connection, 'flush');
		const execute = vi.spyOn(connection, 'execute');
		const sync = vi.spyOn(connection, 'sync');
		client.release();
		try {
			const orm = createOrm({
				schema: p08Model,
				adapter: createPgAdapter(pool),
			});
			const read = orm.selectExpression(
				fn(
					'array_cat',
					cast(literal('{blue}'), 'text[]'),
					param(['fallback', null]),
				).as('v'),
			);
			expect(await read.execute()).toEqual([{ v: ['blue', 'fallback', null] }]);
			expect(bind.mock.calls.map(([request]) => request?.values)).toEqual([
				[],
				[['fallback', null]],
			]);
			expect(execute).toHaveBeenCalledTimes(2);
			expect(flush).toHaveBeenCalledTimes(1);
			expect(sync).toHaveBeenCalledTimes(1);
			expect(flush.mock.invocationCallOrder[0]).toBeLessThan(
				bind.mock.invocationCallOrder[1]!,
			);
			expect(execute.mock.invocationCallOrder[1]).toBeLessThan(
				sync.mock.invocationCallOrder[0]!,
			);
		} finally {
			sync.mockRestore();
			execute.mockRestore();
			flush.mockRestore();
			bind.mockRestore();
			await pool.end();
		}
	});

	it('keeps results ordered when a pipelined client submits another query during discovery', async () => {
		const options = {
			...(await getTestPool()).options,
			max: 1,
			pipeline: true,
		};
		const pool = new Pool(options);
		const client = await pool.connect();
		const connection = (client as PoolClient & { connection: Connection })
			.connection;
		const orm = createOrm({
			schema: p08Model,
			adapter: createPgAdapter(client, { borrowedClient: true }),
		});
		const read = (text: string) =>
			orm
				.selectExpression(
					fn(
						'array_cat',
						cast(literal('{blue}'), 'text[]'),
						param([text, null]),
					).as('cells'),
				)
				.execute();
		let enteringDiscovery!: () => void;
		const started = new Promise<void>((resolve) => {
			enteringDiscovery = resolve;
		});
		const originalFlush = connection.flush.bind(connection);
		const flush = vi.spyOn(connection, 'flush').mockImplementation(() => {
			originalFlush();
			enteringDiscovery();
		});
		try {
			const checked = read('first');
			await started;
			const ordinary = client.query('SELECT 42 AS id');
			const following = read('second');
			const [first, middle, last] = await Promise.all([
				checked,
				ordinary,
				following,
			]);
			expect(first).toEqual([{ cells: ['blue', 'first', null] }]);
			expect(middle.rows).toEqual([{ id: 42 }]);
			expect(last).toEqual([{ cells: ['blue', 'second', null] }]);
		} finally {
			flush.mockRestore();
			client.release(true);
			await pool.end();
		}
	});

	it('does not send a Sync if a guarded query times out while queued', async () => {
		const pool = new Pool({
			...(await getTestPool()).options,
			max: 1,
			query_timeout: 100,
		});
		const client = await pool.connect();
		const connection = (client as PoolClient & { connection: Connection })
			.connection;
		const sync = vi.spyOn(connection, 'sync');
		client.release();
		try {
			const orm = createOrm({
				schema: p08Model,
				adapter: createPgAdapter(pool),
			});
			const slowQuery = {
				text: 'SELECT 42 AS id FROM pg_catalog.pg_sleep(0.3)',
				query_timeout: 5000,
			};
			let precedingRows: unknown;
			await expect(
				orm.withPinnedConnection(async (pinned) => {
					const slow = client.query(slowQuery);
					const checked = pinned.selectExpression(
						fn(
							'array_cat',
							cast(literal('{blue}'), 'text[]'),
							param(['fallback', null]),
						).as('v'),
					);
					try {
						await checked.execute();
					} finally {
						precedingRows = (await slow).rows;
					}
				}),
			).rejects.toThrow('Query read timeout');
			expect(precedingRows).toEqual([{ id: 42 }]);
			expect(sync).toHaveBeenCalledTimes(0);
		} finally {
			sync.mockRestore();
			await pool.end();
		}
	});

	it('uses the same captured bind cells when executing a reconstructed query', async () => {
		await p08Transaction(async (client) => {
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				model: p08Model.model,
			});
			const read = fn(
				'array_cat',
				cast(literal('{blue}'), 'text[]'),
				param(['fallback', 'input']),
			).as('v');
			const compiled = adapter.compileSelectExpression(read.intent);
			let reads = 0;
			const input = ['fallback', ''];
			Object.defineProperty(input, 1, {
				enumerable: true,
				get: () => (++reads === 1 ? 'captured' : null),
			});
			const rebuilt = rebuildCompiledQuery(compiled, {
				sql: compiled.sql,
				parameters: [input],
			});
			await client.query('SET LOCAL array_nulls=off');
			expect(await adapter.execute(rebuilt)).toEqual([
				{ v: ['blue', 'fallback', 'captured'] },
			]);
			expect(reads).toBe(1);
		});
	});

	it('keeps application equality when PostgreSQL supplies a key type without an equality operator', async () => {
		await p08Transaction(async (client) => {
			await client.query(`
				CREATE SCHEMA p08_xml_input;
				CREATE FUNCTION p08_xml_input.xml_eq(pg_catalog.xml, pg_catalog.xml) RETURNS boolean
					LANGUAGE sql AS 'SELECT pg_catalog.lower($1::pg_catalog.text) OPERATOR(pg_catalog.=) pg_catalog.lower($2::pg_catalog.text)';
				CREATE OPERATOR p08_xml_input.= (LEFTARG=pg_catalog.xml, RIGHTARG=pg_catalog.xml, FUNCTION=p08_xml_input.xml_eq);
				CREATE TEMP TABLE p08_xml_records (k pg_catalog.xml, note text);
				INSERT INTO p08_xml_records VALUES ('<a/>','original'),('<b/>','original');
				SET LOCAL search_path=p08_xml_input,pg_catalog`);
			const orm = createOrm({
				schema: schema({
					p08_xml_records: {
						k: { type: 'text', dbType: 'pg_catalog.xml' },
						note: 'text',
					},
				}),
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			const rows = async () =>
				(
					await client.query(
						'SELECT k::text, note FROM p08_xml_records ORDER BY k::text',
					)
				).rows;
			const prefix =
				'UPDATE p08_xml_records SET note = t.note FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.xml[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS note) AS t WHERE p08_xml_records.k = t.k';
			const checked =
				"RETURNING COALESCE(t.k, p08_xml_records.k) AS dbsp_k0) SELECT FROM dbsp_batch WHERE (SELECT CAST(('batchSet on p08_xml_records: ' OPERATOR(pg_catalog.||) pg_catalog.count(*)) OPERATOR(pg_catalog.||) ' updated rows match more than one batch row' AS pg_catalog.int4) FROM (SELECT 1 FROM (SELECT dbsp_k0, pg_catalog.row_number() OVER () AS dbsp_rn FROM dbsp_batch) AS r JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.xml[])) AS k) AS s ON r.dbsp_k0 = s.k GROUP BY r.dbsp_rn HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS d HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 0) IS NULL";
			for (const [note, duplicateMatchCheck, sql] of [
				['updated', false, prefix],
				['checked', true, `WITH dbsp_batch AS (${prefix} ${checked}`],
			] as const) {
				const write = orm.update('p08_xml_records').batchSet(
					'k',
					[
						{ k: '<A/>', note },
						{ k: '<C/>', note: 'unmatched' },
					],
					{ duplicateMatchCheck },
				);
				expect([write.dump().sql, write.dump().params]).toEqual([
					sql,
					[
						['<A/>', '<C/>'],
						[note, 'unmatched'],
					],
				]);
				await write.execute();
				expect(await rows()).toEqual([
					{ k: '<a/>', note },
					{ k: '<b/>', note: 'original' },
				]);
			}
			await client.query('SAVEPOINT p08_xml_duplicate');
			try {
				await expect(
					orm
						.update('p08_xml_records')
						.batchSet(
							'k',
							[
								{ k: '<A/>', note: 'first' },
								{ k: '<a/>', note: 'second' },
							],
							{ duplicateMatchCheck: true },
						)
						.execute(),
				).rejects.toMatchObject({
					code: '22P02',
					message: expect.stringContaining(
						'updated rows match more than one batch row',
					),
				});
			} finally {
				await client.query(
					'ROLLBACK TO p08_xml_duplicate; RELEASE p08_xml_duplicate',
				);
			}
			expect(await rows()).toEqual([
				{ k: '<a/>', note: 'checked' },
				{ k: '<b/>', note: 'original' },
			]);
		});
	});

	it('keeps the complete interval match key in both batch sources (#1407)', async () => {
		await p08Transaction(async (client) => {
			await client.query(`CREATE TEMP TABLE p08_interval (k interval day PRIMARY KEY, value text);
				INSERT INTO p08_interval VALUES ('1 day', 'original')`);
			const orm = p08Orm(client);
			const batch = orm
				.update('p08_interval')
				.batchSet('k', [{ k: '1 day 01:00', value: 'wrong' }]);
			const rows = async () =>
				(await client.query('SELECT k::text, value FROM p08_interval')).rows;
			await batch.execute();
			expect(await rows()).toEqual([{ k: '1 day', value: 'original' }]);
			expect([batch.dump().sql, batch.dump().params]).toEqual([
				'UPDATE p08_interval SET value = t.value FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.interval[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS value) AS t WHERE p08_interval.k OPERATOR(pg_catalog.=) t.k',
				[['1 day 01:00'], ['wrong']],
			]);
			await orm
				.update('p08_interval')
				.batchSet(
					'k',
					[
						{ k: '1 day 01:00', value: 'wrong' },
						{ k: '1 day', value: 'exact' },
					],
					{ duplicateMatchCheck: true },
				)
				.execute();
			expect(await rows()).toEqual([{ k: '1 day', value: 'exact' }]);
		});
	});

	it('casts introspected catalog fields through the catalog for all ordinary batches (#1295)', async () => {
		await p08Transaction(async (client) => {
			await client.query(`CREATE SCHEMA p08_catalog;
				CREATE TABLE p08_catalog.entries (id int4 PRIMARY KEY, note pg_catalog.text);
				CREATE DOMAIN p08_catalog.text AS pg_catalog.text CHECK (VALUE = 'only');
				CREATE TABLE p08_catalog.custom_entries (id int4 PRIMARY KEY, note p08_catalog.text)`);
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const model = await adapter.introspect({ schema: 'p08_catalog' });
			const orm = createOrm({ model, adapter }).withSchema('p08_catalog');
			await client.query('SET LOCAL search_path = p08_catalog, pg_catalog');
			const records = Array.from({ length: 60 }, (_, i) => ({
				id: i + 1,
				note: 'stored',
			}));
			const insert = orm.insert('entries').values(records);
			const nothing = orm
				.upsert('entries')
				.values(records)
				.onConflict(['id'])
				.doNothing();
			const update = orm
				.upsert('entries')
				.values(records)
				.onConflict(['id'])
				.doUpdate();
			await insert.execute();
			await nothing.execute();
			await update.execute();
			expect(
				(
					await client.query(
						'SELECT id, note FROM p08_catalog.entries ORDER BY id',
					)
				).rows,
			).toEqual(records);
			const sql =
				'INSERT INTO p08_catalog.entries (id, note) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS note';
			for (const [write, suffix] of [
				[insert, ''],
				[nothing, ' ON CONFLICT (id) DO NOTHING'],
				[update, ' ON CONFLICT (id) DO UPDATE SET note = excluded.note'],
			] as const) {
				expect([write.dump().sql, write.dump().params]).toEqual([
					sql + suffix,
					[
						Array.from({ length: 60 }, (_, i) => i + 1),
						Array(60).fill('stored'),
					],
				]);
			}
			const customRows = records.map(({ id }) => ({ id, note: 'only' }));
			const custom = orm.insert('custom_entries').values(customRows);
			expect(custom.dump().sql).toBe(
				'INSERT INTO p08_catalog.custom_entries (id, note) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS "p08_catalog".text[])) AS note',
			);
			await custom.execute();
			expect(
				(
					await client.query(
						'SELECT id, note FROM p08_catalog.custom_entries ORDER BY id',
					)
				).rows,
			).toEqual(customRows);
			await client.query('SAVEPOINT p08_domain');
			try {
				await expect(
					orm
						.upsert('custom_entries')
						.values(records)
						.onConflict(['id'])
						.doUpdate()
						.execute(),
				).rejects.toMatchObject({ code: '23514' });
			} finally {
				await client.query('ROLLBACK TO p08_domain; RELEASE p08_domain');
			}
		});
	});

	it('validates actual array_cat input in direct and compiled SELECTs (#1512)', async () => {
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			const read = (cells: (string | null | undefined)[]) =>
				orm
					.select('p08_read')
					.columns([fn('array_cat', exprRef('tags'), param(cells)).as('v')]);
			const sparsely = ['fallback'];
			sparsely.length = 2;
			const alternatives = [
				['fallback', null],
				['fallback', undefined],
				sparsely,
				Object.assign(['fallback', null], {
					toPostgres() {
						throw new Error('Array serializer called');
					},
				}),
			];
			for (const cells of alternatives) {
				await expect(read(cells).all()).resolves.toEqual([
					{ v: ['blue', 'fallback', null] },
				]);
			}
			const multi = orm.selectExpression(
				fn(
					'array_cat',
					param([['fallback', null]]),
					cast(literal('{{blue,last}}'), 'text[]'),
				),
			);
			await expect(multi.execute()).resolves.toEqual([
				{
					array_cat: [
						['fallback', null],
						['blue', 'last'],
					],
				},
			]);
			const numbers = orm.selectExpression(
				fn(
					'array_cat',
					cast(literal('{2}'), 'int4[]'),
					param([65536, null]),
				).as('cells'),
			);
			const described = await client.query(numbers.sql, [
				...numbers.parameters,
			]);
			expect(described.rows).toEqual([{ cells: [2, 65536, null] }]);
			expect(described.fields[0]?.dataTypeID).toBe(1007);
			await expect(
				orm
					.selectExpression(
						fn(
							'array_cat',
							fn('regexp_matches', literal('a a'), literal('a'), literal('g')),
							param(['fallback', null]),
						),
					)
					.execute(),
			).resolves.toEqual([
				{ array_cat: ['a', 'fallback', null] },
				{ array_cat: ['a', 'fallback', null] },
			]);
			await client.query('SET LOCAL array_nulls=off');
			await expect(read(['fallback', 'NULL']).all()).resolves.toEqual([
				{ v: ['blue', 'fallback', 'NULL'] },
			]);
			const connection = (client as PoolClient & { connection: Connection })
				.connection;
			const parse = vi.spyOn(connection, 'parse');
			let checkedSql: string;
			try {
				await p08RefusesNull(
					client,
					() => read(['fallback', null]).all(),
					'array_cat',
				);
				const parsed = parse.mock.lastCall?.[0];
				expect(parsed?.types).toEqual([1009]);
				checkedSql = parsed!.text;
			} finally {
				parse.mockRestore();
			}
			await client.query(
				`PREPARE p08_cat_native_control(text[]) AS ${checkedSql}`,
			);
			try {
				await expect(
					client.query(
						"EXECUTE p08_cat_native_control(ARRAY['fallback',NULL]::text[])",
					),
				).resolves.toMatchObject({ rows: [{ v: ['blue', 'fallback', null] }] });
			} finally {
				await client.query('DEALLOCATE p08_cat_native_control');
			}
			for (const cells of alternatives) {
				await p08RefusesNull(client, () => read(cells).all(), 'array_cat');
			}
			await p08RefusesNull(client, () => multi.execute(), 'array_cat');
			await p08RefusesNull(
				client,
				() => read(['fallback', null, 'NULL', null]).all(),
				'array_cat',
			);
			await p08RefusesNull(
				client,
				() =>
					orm
						.withCte('relay')
						.as(orm.select('p08_read').columns(['tags']))
						.query((q) =>
							q
								.select('relay')
								.columns([
									fn('array_cat', exprRef('tags'), param(['fallback', null])),
								]),
						)
						.all(),
				'array_cat',
			);
			await p08RefusesNull(
				client,
				() =>
					orm
						.selectExpression(
							fn(
								'pg_catalog.array_cat',
								cast(literal('{blue}'), 'text[]'),
								param(['fallback', null]),
							).as('v'),
						)
						.execute(),
				'array_cat',
			);
			await p08RefusesNull(
				client,
				() =>
					orm
						.select('p08_read')
						.columns(['id'])
						.where(
							fn(
								'pg_catalog.array_cat',
								exprRef('tags'),
								param(['fallback', null]),
							).eq(cast(literal('{blue,fallback,"NULL"}'), 'text[]')),
						)
						.all(),
				'array_cat',
			);
			await client.query(`CREATE SCHEMA p08_call;
				CREATE FUNCTION p08_call.array_cat(pg_catalog.text[], pg_catalog.text) RETURNS pg_catalog.text LANGUAGE sql AS 'SELECT $2';
				SET LOCAL search_path = p08_call, pg_catalog`);
			await expect(read(['fallback', null]).all()).resolves.toEqual([
				{ v: '{"fallback",NULL}' },
			]);
		});
	});

	it('calls catalog unnest only for generated transport (#1568)', async () => {
		await p08Transaction(async (client) => {
			await client.query(`SET LOCAL search_path TO DEFAULT;
				CREATE FUNCTION public.unnest(pg_catalog.text[]) RETURNS SETOF pg_catalog.text
				LANGUAGE sql AS $$ SELECT $1[1] || '-rewritten' $$;
				CREATE TEMP TABLE p08_shadow (id int4 PRIMARY KEY, label text)`);
			const orm = p08Orm(client);
			const rows = Array.from({ length: 60 }, (_, i) => ({
				id: i + 1,
				label: 'original',
			}));
			const write = orm.insert('p08_shadow').values(rows);
			await write.execute();
			expect(
				(await client.query('SELECT id, label FROM p08_shadow ORDER BY id'))
					.rows,
			).toEqual(rows);
			expect([write.dump().sql, write.dump().params]).toEqual([
				'INSERT INTO p08_shadow (id, label) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS label',
				[
					Array.from({ length: 60 }, (_, i) => i + 1),
					Array(60).fill('original'),
				],
			]);
			await expect(
				orm
					.select('p08_shadow')
					.where(eq('id', 1))
					.columns([
						fn('unnest', cast(param(['original']), 'text[]')).as('label'),
					])
					.all(),
			).resolves.toEqual([{ label: 'original-rewritten' }]);
		});
	});

	it('validates the native array argument to append and prepend (#1569)', async () => {
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			const blue = cast(literal('blue'), 'text');
			const append = orm.selectExpression(
				fn('array_append', param(['fallback', null]), blue).as('v'),
			);
			const prepend = orm.selectExpression(
				fn('array_prepend', blue, param(['fallback', null])).as('v'),
			);
			await expect(append.execute()).resolves.toEqual([
				{ v: ['fallback', null, 'blue'] },
			]);
			await expect(prepend.execute()).resolves.toEqual([
				{ v: ['blue', 'fallback', null] },
			]);
			await client.query('SET LOCAL array_nulls=off');
			const tags = cast(literal('{blue}'), 'text[]');
			const scalar = param(['fallback', null]);
			await expect(
				orm
					.selectExpression(fn('array_append', tags, scalar).as('v'))
					.execute(),
			).resolves.toEqual([{ v: ['blue', '{"fallback",NULL}'] }]);
			await expect(
				orm
					.selectExpression(fn('array_prepend', scalar, tags).as('v'))
					.execute(),
			).resolves.toEqual([{ v: ['{"fallback",NULL}', 'blue'] }]);
			await p08RefusesNull(client, () => append.execute(), 'array_append');
			await p08RefusesNull(client, () => prepend.execute(), 'array_prepend');
		});
	});

	it('validates the array argument in the CTE feeding an insert (#1570)', async () => {
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			const source = orm
				.select('p08_read')
				.columns([
					'id',
					fn('array_cat', exprRef('tags'), param(['fallback', null])).as(
						'tags',
					),
				]);
			const write = orm
				.withCte('from_tags')
				.as(source)
				.query((q) =>
					q
						.insert('p08_written')
						.from('from_tags', { columns: ['id', 'tags'] }),
				);
			await client.query('SET LOCAL array_nulls=off');
			await p08RefusesNull(client, () => write.execute(), 'array_cat');
			expect(
				(await client.query('SELECT id, tags FROM p08_written')).rows,
			).toEqual([]);
			await client.query('SET LOCAL array_nulls=on');
			await write.execute();
			expect(
				(await client.query('SELECT id, tags FROM p08_written')).rows,
			).toEqual([{ id: 1, tags: ['blue', 'fallback', null] }]);
		});
	});

	it('uses the same catalog equality for the update and its duplicate check (#1571)', async () => {
		await p08Transaction(async (client) => {
			await client.query(`CREATE SCHEMA p08_cmp;
				CREATE FUNCTION p08_cmp.match_all(pg_catalog.text, pg_catalog.text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
				CREATE OPERATOR p08_cmp.= (LEFTARG=pg_catalog.text, RIGHTARG=pg_catalog.text, FUNCTION=p08_cmp.match_all);
				CREATE TEMP TABLE p08_match (k pg_catalog.text PRIMARY KEY, value pg_catalog.text);
				INSERT INTO p08_match VALUES ('a','original'), ('b','original');
				SET LOCAL search_path = p08_cmp, pg_catalog`);
			const orm = p08Orm(client);
			const exact = orm
				.update('p08_match')
				.batchSet('k', [{ k: 'a', value: 'changed' }]);
			await exact.execute();
			const rows = async () =>
				(await client.query('SELECT * FROM p08_match ORDER BY k')).rows;
			expect(await rows()).toEqual([
				{ k: 'a', value: 'changed' },
				{ k: 'b', value: 'original' },
			]);
			await orm
				.update('p08_match')
				.batchSet(
					'k',
					[
						{ k: 'a', value: 'checked' },
						{ k: 'c', value: 'unmatched' },
					],
					{ duplicateMatchCheck: true },
				)
				.execute();
			expect(await rows()).toEqual([
				{ k: 'a', value: 'checked' },
				{ k: 'b', value: 'original' },
			]);
			await client.query(`CREATE TYPE p08_cmp.token AS (n integer);
				CREATE FUNCTION p08_cmp.token_match(p08_cmp.token,p08_cmp.token) RETURNS boolean LANGUAGE sql AS 'SELECT true';
				CREATE OPERATOR p08_cmp.= (LEFTARG=p08_cmp.token, RIGHTARG=p08_cmp.token, FUNCTION=p08_cmp.token_match);
				CREATE TEMP TABLE p08_custom (k p08_cmp.token PRIMARY KEY, value pg_catalog.text);
				INSERT INTO p08_custom VALUES ('(1)', 'original'), ('(2)', 'original')`);
			const custom = createOrm({
				schema: schema({
					p08_custom: {
						k: { type: 'text', dbType: 'p08_cmp.token', primaryKey: true },
						value: { type: 'text' },
					},
				}),
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			await custom
				.update('p08_custom')
				.batchSet('k', [{ k: '(1)', value: 'changed' }])
				.execute();
			expect(
				(
					await client.query(
						'SELECT k::pg_catalog.text AS k, value FROM p08_custom ORDER BY k',
					)
				).rows,
			).toEqual([
				{ k: '(1)', value: 'changed' },
				{ k: '(2)', value: 'changed' },
			]);
		});
	});

	it('only refuses a corrupted array in the selected CASE branch (P08 CASE)', async () => {
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			const read = (id: number) =>
				orm.select('p08_read').columns([
					caseWhen(eq('id', id), exprRef('tags'))
						.else(fn('array_cat', exprRef('tags'), param(['fallback', null])))
						.as('v'),
				]);
			await client.query('SET LOCAL array_nulls=off');
			await expect(read(1).all()).resolves.toEqual([{ v: ['blue'] }]);
			await p08RefusesNull(client, () => read(2).all(), 'array_cat');
			await client.query(
				`SET LOCAL array_nulls=on; INSERT INTO p08_read VALUES (2, ARRAY['second']); CREATE TEMP SEQUENCE p08_scope_counts`,
			);
			const scoped = orm.select('p08_read').columns([
				caseWhen(
					fn('count', literal(1)).eq(literal(2)),
					fn(
						'array_cat',
						fn(
							'array_agg',
							cast(fn('nextval', literal('p08_scope_counts')), 'text'),
						),
						param(['fallback', null]),
					),
				)
					.else(cast(literal('{other}'), 'text[]'))
					.as('v'),
			]);
			await expect(scoped.all()).resolves.toEqual([
				{ v: ['1', '2', 'fallback', null] },
			]);
			expect(
				(await client.query('SELECT last_value::int4 FROM p08_scope_counts'))
					.rows,
			).toEqual([{ last_value: 2 }]);

			await client.query('SET LOCAL array_nulls=off');
			const aggregated = orm.select('p08_read').columns([
				caseWhen(
					fn('count', literal(1)).eq(literal(3)),
					fn(
						'count',
						fn('array_cat', exprRef('tags'), param(['fallback', null])),
					),
				)
					.else(literal(0))
					.as('v'),
			]);
			await p08RefusesNull(client, () => aggregated.all(), 'array_cat');
		});
	});

	it('checks each native array bind when several sites share a statement', async () => {
		await p08Transaction(async (client) => {
			const orm = await p08ArraySource(client);
			const read = (choice: number) =>
				orm.select('p08_read').columns([
					caseWhen(
						eq('id', choice),
						fn('array_cat', exprRef('tags'), param(['first', null])),
					)
						.else(fn('array_cat', exprRef('tags'), param(['second', null])))
						.as('v'),
				]);
			await client.query('SET LOCAL array_nulls=on');
			await expect(read(1).all()).resolves.toEqual([
				{ v: ['blue', 'first', null] },
			]);
			await expect(read(2).all()).resolves.toEqual([
				{ v: ['blue', 'second', null] },
			]);
			await client.query('SET LOCAL array_nulls=off');
			await p08RefusesNull(client, () => read(1).all(), 'array_cat');
			await p08RefusesNull(client, () => read(2).all(), 'array_cat');
		});
	});
});

function submittedSql(statement: unknown): string | undefined {
	if (typeof statement === 'string') return statement;
	if (
		statement &&
		typeof statement === 'object' &&
		'text' in statement &&
		typeof statement.text === 'string'
	)
		return statement.text;
	return undefined;
}

// These receipts compare the statement, binds and prepared name. The
// prepared-statements suite also checks the actual driver row mode.
function statementCalls(calls: readonly (readonly unknown[])[]): unknown[][] {
	return calls.map((call) => {
		const [statement, ...rest] = call;
		if (!statement || typeof statement !== 'object' || !('text' in statement))
			return [...call];
		const { text, values, name } = statement as {
			text: string;
			values?: unknown;
			name?: string;
		};
		const trailing = rest.slice(rest[0] === undefined ? 1 : 0);
		return name === undefined
			? [text, values, ...trailing]
			: [{ text, values, name }, ...trailing];
	});
}

function submittedWrites(
	calls: readonly (readonly unknown[])[],
	prefix: string,
) {
	return calls.flatMap(([statement, parameters]) => {
		const config = statement as { text: string; values: unknown[] } | undefined;
		const sql = typeof statement === 'string' ? statement : config?.text;
		if (!sql?.startsWith(prefix)) return [];
		const values = typeof statement === 'string' ? parameters : config?.values;
		return [
			{
				sql,
				parameters: JSON.parse(JSON.stringify(values ?? [])),
			},
		];
	});
}

const db = schema({
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: { type: 'text', nullable: true },
		score: { type: 'integer', nullable: true },
		meta: { type: 'jsonb', nullable: true },
		created: { type: 'timestamp', nullable: true },
		data: { type: 'text', dbType: 'bytea', nullable: true },
		tags: { type: 'text', dbType: 'integer[]', nullable: true },
	},
	jd: {
		id: { type: 'integer', primaryKey: true },
		dom: {
			type: 'jsonb',
			dbType: 'mutation_value_leaves_e2e.jd_payload',
			nullable: true,
		},
		arr: { type: 'text', dbType: 'jsonb[]', nullable: true },
		arr2: { type: 'text', dbType: 'json[]', nullable: true },
	},
	ev2: {
		id: { type: 'integer', primaryKey: true },
		ts: { type: 'timestamp', dbType: 'timestamp', nullable: true },
		j: { type: 'json', dbType: 'json', nullable: true },
		j2: { type: 'json', dbType: 'json', nullable: true },
	},
	nt: {
		id: { type: 'integer', primaryKey: true },
		n: { type: 'number', nullable: true },
	},
	bx: {
		id: { type: 'integer', primaryKey: true },
		b: { type: 'text', dbType: 'box', nullable: true },
	},
	src3: {
		id: { type: 'integer', primaryKey: true },
		title: { type: 'text', nullable: true },
		score: { type: 'integer', nullable: true },
	},
	archive3: {
		id: { type: 'integer', primaryKey: true },
		title: { type: 'text', nullable: true },
		score: { type: 'integer', nullable: true },
	},
});

describe('PostgreSQL parameter type authority (#1401)', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const amount = { type: 'decimal', dbType: 'pg_catalog.numeric' } as const;
	const definition = schema({
		probe_items: {
			id,
			amount,
			tags: { type: 'text', dbType: 'pg_catalog.text[]' },
			span: 'int4range',
			real_value: { type: 'decimal', dbType: 'real' },
			wide_value: amount,
			status: { type: 'text', dbType: 'pg_temp.probe_status' },
			opaque_span: 'numrange',
			opaque_multi: { type: 'text', dbType: 'pg_temp.probe_multi' },
		},
		probe_destination: { id, amount },
		probe_domains: {
			id,
			amount: { type: 'decimal', dbType: 'pg_temp.amount_2' },
		},
		probe_compounds: {
			id,
			pair: {
				type: 'text',
				dbType: 'pg_temp.pre_pair',
				dbTypeKind: 'composite',
			},
		},
		probe_catalog: { id, pair: { type: 'text', dbType: 'pg_catalog.pg_enum' } },
		probe_serial: {
			id: {
				type: 'bigint',
				dbType: '"bigserial"',
				js: 'number',
				primaryKey: true,
			},
			small: { type: 'integer', dbType: 'serial2' },
		},
		probe_text_destination: { id, value: 'text' },
		probe_json_destination: { id, value: 'json' },
		probe_short_destination: {
			id,
			value: { type: 'text', dbType: 'varchar(3)' },
		},
	});
	const fixtureOrm = (client: PoolClient, preparedStatements = false) =>
		createOrm({
			schema: definition,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements,
			}),
		});

	function preparedSubmission(
		calls: readonly (readonly unknown[])[],
		sql: string,
	) {
		return calls
			.map(([request]) => request)
			.find(
				(request): request is { name: string; values: unknown } =>
					typeof request === 'object' &&
					request !== null &&
					'text' in request &&
					request.text === sql &&
					'name' in request &&
					typeof request.name === 'string' &&
					'values' in request,
			);
	}

	async function withFixture(
		run: (
			orm: ReturnType<typeof fixtureOrm>,
			client: PoolClient,
		) => Promise<void>,
	) {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE probe_items (
					id int4 PRIMARY KEY, amount numeric, tags text[], span int4range,
					real_value real, wide_value numeric
				);
				INSERT INTO probe_items VALUES
					(1, 0.1, ARRAY['exact'], '[1,8)', 0.1, 3000000000),
					(2, 0.10000000000000000001, ARRAY['NULL'], '[9,11)', 0.10000001, 3000000000.1);
				CREATE TYPE pg_temp.probe_status AS ENUM ('exact', 'NULL');
				CREATE DOMAIN pg_temp.positive_int AS int4 CHECK (VALUE > 0);
				CREATE TYPE pg_temp.probe_span AS RANGE
					(subtype = pg_temp.positive_int, multirange_type_name = pg_temp.probe_multi);
				ALTER TABLE probe_items ADD COLUMN status pg_temp.probe_status,
					ADD COLUMN opaque_span pg_temp.probe_span, ADD COLUMN opaque_multi pg_temp.probe_multi;
				UPDATE probe_items SET status = CASE id WHEN 1 THEN 'exact' ELSE 'NULL' END::pg_temp.probe_status,
					opaque_span = span::text::pg_temp.probe_span,
					opaque_multi = pg_temp.probe_multi(span::text::pg_temp.probe_span);
				CREATE TEMP TABLE probe_destination (id int4 PRIMARY KEY, amount numeric);
				CREATE TEMP TABLE probe_serial (id bigserial PRIMARY KEY, small serial2);
				CREATE TEMP TABLE probe_text_destination (id int4 PRIMARY KEY, value text);
				CREATE TEMP TABLE probe_json_destination (id int4 PRIMARY KEY, value json);
				CREATE TEMP TABLE probe_short_destination (id int4 PRIMARY KEY, value varchar(3));
			`);
			await run(fixtureOrm(client), client);
		} finally {
			client.release(true);
		}
	}

	it('writes only the exact numeric row through NQL and fluent CTE insert-from', async () => {
		await withFixture(async (orm, client) => {
			const nql = orm.nql`probe_items | select id, amount | bind picked
insert into probe_destination from picked where amount = ANY(${[0.1]}) | select id`;
			const fluent = orm
				.withCte('picked')
				.as(orm.select('probe_items').columns(['id', 'amount']))
				.query((db) =>
					db
						.insert('probe_destination')
						.from('picked', { columns: ['id', 'amount'] })
						.where(any('amount', [0.1]))
						.returning(['id']),
				);
			const nqlDump = nql.dump();
			expect.soft(nqlDump).toMatchObject({
				sql: 'WITH __dbsp_write_source_1 AS (SELECT probe_items.id, probe_items.amount FROM probe_items) INSERT INTO probe_destination (id, amount) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.amount AS amount FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.amount = ANY ($1) RETURNING probe_destination.id AS id',
				params: [[0.1]],
			});
			const fluentDump = fluent.dump();
			expect
				.soft([fluentDump.sql, fluentDump.params])
				.toStrictEqual([
					'INSERT INTO probe_destination (id, amount) WITH picked AS (SELECT probe_items.id, probe_items.amount FROM probe_items) SELECT picked.id, picked.amount FROM picked WHERE picked.amount = ANY ($1) RETURNING probe_destination.id AS id',
					[[0.1]],
				]);
			for (const execute of [() => nql.all(), () => fluent.execute()]) {
				await client.query('TRUNCATE probe_destination');
				await expect.soft(execute()).resolves.toStrictEqual([{ id: 1 }]);
				expect
					.soft(
						(
							await client.query(
								'SELECT id, amount::text FROM probe_destination ORDER BY id',
							)
						).rows,
					)
					.toStrictEqual([{ id: 1, amount: '0.1' }]);
			}
		});
	});

	it('does not round a numeric domain operand before reading or writing from a CTE', async () => {
		await withFixture(async (_, client) => {
			await client.query(`
				CREATE DOMAIN pg_temp.amount_2 AS numeric(5,2);
				CREATE TEMP TABLE probe_domains (id int4, amount pg_temp.amount_2);
				INSERT INTO probe_domains VALUES (1, 0.10), (2, 0.11);
			`);
			const orm = fixtureOrm(client, true);
			const source = orm
				.withCte('cells')
				.as(orm.select('probe_domains').columns(['id', 'amount']));
			const where = any('amount', [0.104]);
			const read = source.query((db) =>
				db.select('cells').columns(['id']).where(where),
			);
			const write = source.query((db) =>
				db
					.insert('probe_destination')
					.from('cells', { columns: ['id', 'amount'] })
					.where(where)
					.returning(['id']),
			);
			const scalar = source.query((db) =>
				db.select('cells').columns(['id']).where(eq('amount', 0.104)),
			);
			const cte =
				'WITH cells AS (SELECT probe_domains.id, probe_domains.amount FROM probe_domains)';
			const predicate =
				'cells.amount = ANY (CASE WHEN false THEN ARRAY[CASE WHEN false THEN cells.amount ELSE NULL END] ELSE $1 END)';
			expect
				.soft([read.dump().sql, read.dump().params])
				.toStrictEqual([
					`${cte} SELECT cells.id FROM cells WHERE ${predicate}`,
					[[0.104]],
				]);
			expect
				.soft([write.dump().sql, write.dump().params])
				.toStrictEqual([
					`INSERT INTO probe_destination (id, amount) ${cte} SELECT cells.id, cells.amount FROM cells WHERE ${predicate} RETURNING probe_destination.id AS id`,
					[[0.104]],
				]);
			expect
				.soft([scalar.dump().sql, scalar.dump().params])
				.toStrictEqual([
					`${cte} SELECT cells.id FROM cells WHERE cells.amount = CASE WHEN false THEN cells.amount ELSE $1 END`,
					[0.104],
				]);
			await expect.soft(read.all()).resolves.toStrictEqual([]);
			await expect.soft(scalar.all()).resolves.toStrictEqual([]);
			const send = vi.spyOn(client, 'query');
			await expect.soft(write.execute()).resolves.toStrictEqual([]);
			expect
				.soft(
					(await client.query('SELECT id, amount::text FROM probe_destination'))
						.rows,
				)
				.toStrictEqual([]);
			await client.query('TRUNCATE probe_destination');
			await expect.soft(write.execute()).resolves.toStrictEqual([]);
			const named = preparedSubmission(send.mock.calls, write.dump().sql);
			expect
				.soft(named)
				.toMatchObject({ name: expect.any(String), values: [[0.104]] });
			expect(
				(
					await client.query(
						'SELECT parameter_types::text AS types FROM pg_prepared_statements WHERE name = $1',
						[named?.name],
					)
				).rows,
			).toStrictEqual([{ types: '{numeric[]}' }]);
			expect(
				(await client.query('SELECT id, amount::text FROM probe_destination'))
					.rows,
			).toStrictEqual([]);
		});
	});

	it('keeps array and scalar containment distinct through NQL and fluent ORM', async () => {
		await withFixture(async (orm, client) => {
			const queries = [
				orm.nql`probe_items | where tags contains ${['exact']} | select id`,
				orm
					.select('probe_items')
					.where(rangeContains('tags', param(['exact'])))
					.columns(['id']),
				orm
					.select('probe_items')
					.where({
						kind: 'range',
						field: 'tags',
						operator: 'contains',
						value: param(['exact']) as never,
					})
					.columns(['id']),
				orm.nql`probe_items | where span contains ${4} | select id`,
				orm
					.select('probe_items')
					.where(rangeContains('span', 4))
					.columns(['id']),
				orm.nql`probe_items | where span contains (1,5] | select id`,
				orm
					.select('probe_items')
					.where(rangeContains('opaque_span', 4))
					.columns(['id']),
				orm
					.select('probe_items')
					.where(rangeContains('opaque_multi', 4))
					.columns(['id']),
			];
			for (const query of queries)
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
			await client.query("UPDATE probe_items SET span = '[2,5)' WHERE id = 2");
			const closedLower = orm.nql`probe_items | where span contains [1,5) | select id | order by id`;
			const openLower = orm.nql`probe_items | where span contains (1,5) | select id | order by id`;
			expect.soft(closedLower.dump()).toMatchObject({ params: ['[1,5)'] });
			expect.soft(openLower.dump()).toMatchObject({ params: ['(1,5)'] });
			await expect.soft(closedLower.all()).resolves.toStrictEqual([{ id: 1 }]);
			await expect
				.soft(openLower.all())
				.resolves.toStrictEqual([{ id: 1 }, { id: 2 }]);
			const constructed = orm
				.select('probe_items')
				.where(rangeContains('span', [1, 5], 'int4range'))
				.columns(['id']);
			const authoredCast = orm
				.select('probe_items')
				.where(rangeContains('span', cast(param('[1,5)'), 'int4range')))
				.columns(['id']);
			const structured = orm
				.select('probe_items')
				.columns(['id'])
				.orderBy('id');
			const lowerClosed = structured.where(
				rangeContains('span', { lower: 1, upper: 5, bounds: '[)' }),
			);
			const lowerOpen = structured.where(
				rangeContains('span', { lower: 1, upper: 5, bounds: '()' }),
			);
			expect
				.soft([lowerClosed.dump().sql, lowerClosed.dump().params])
				.toStrictEqual([
					"SELECT probe_items.id FROM probe_items WHERE probe_items.span @> int4range($1, $2, '[)') ORDER BY probe_items.id ASC",
					[1, 5],
				]);
			expect
				.soft([lowerOpen.dump().sql, lowerOpen.dump().params])
				.toStrictEqual([
					"SELECT probe_items.id FROM probe_items WHERE probe_items.span @> int4range($1, $2, '()') ORDER BY probe_items.id ASC",
					[1, 5],
				]);
			for (const query of [constructed, authoredCast, lowerClosed])
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
			await expect
				.soft(lowerOpen.all())
				.resolves.toStrictEqual([{ id: 1 }, { id: 2 }]);
			const renamed = orm
				.withCte('spans')
				.as(
					orm
						.select('probe_items')
						.columns(['id', exprRef('opaque_span').as('span')]),
				)
				.query((db) =>
					db.select('spans').columns(['id']).where(rangeContains('span', 4)),
				);
			await expect.soft(renamed.all()).resolves.toStrictEqual([{ id: 1 }]);
			const computed = orm
				.withCte('computed')
				.as(
					orm
						.select('probe_items')
						.columns(['id', array(ref('id')).as('tags')]),
				)
				.query((db) =>
					db
						.select('computed')
						.columns(['id'])
						.where(rangeContains('tags', param(['1']))),
				);
			expect
				.soft([computed.dump().sql, computed.dump().params])
				.toStrictEqual([
					'WITH computed AS (SELECT probe_items.id, ARRAY[id] AS tags FROM probe_items) SELECT computed.id FROM computed WHERE computed.tags @> $1',
					[['1']],
				]);
			await expect.soft(computed.all()).resolves.toStrictEqual([{ id: 1 }]);
			const guarded = orm
				.withCte('computed')
				.as(
					orm
						.select('probe_items')
						.columns([cast(param(['NULL']), 'text[]').as('tags')])
						.where(eq('id', 1)),
				)
				.query((db) =>
					db.select('computed').where(rangeContains('tags', param([null]))),
				);
			await expect.soft(guarded.all()).resolves.toStrictEqual([]);
			await client.query('SET array_nulls = off');
			try {
				await expect.soft(guarded.all()).rejects.toMatchObject({
					code: '22P02',
					message: expect.stringContaining('array_nulls must be on'),
				});
			} finally {
				await client.query('RESET array_nulls');
			}
			await expect
				.soft(
					orm.nql`probe_items | where span contains ${'[1,5)'} | select id`.all(),
				)
				.rejects.toMatchObject({ code: '22P02' });
			await expect
				.soft(
					orm
						.select('probe_items')
						.where(rangeContains('span', param(null)))
						.all(),
				)
				.resolves.toStrictEqual([]);
		});
	});

	it('keeps an indexed scalar comparison on range and multirange subtypes', async () => {
		await withFixture(async (orm, client) => {
			await client.query(`
				INSERT INTO probe_items (id, opaque_span, opaque_multi)
				SELECT n, span, pg_temp.probe_multi(span)
				FROM (
					SELECT n, int4range(n * 5, n * 5 + 2)::text::pg_temp.probe_span AS span
					FROM generate_series(3, 4096) AS n
				) AS spans;
				CREATE INDEX probe_opaque_span_gist ON probe_items USING gist (opaque_span);
				CREATE INDEX probe_opaque_multi_gist ON probe_items USING gist (opaque_multi);
				ANALYZE probe_items;
			`);
			for (const [column, index, condition] of [
				[
					'opaque_span',
					'probe_opaque_span_gist',
					"(opaque_span @> '4'::positive_int)",
				],
				[
					'opaque_multi',
					'probe_opaque_multi_gist',
					"(opaque_multi @> '4'::positive_int)",
				],
			] as const) {
				const query = orm
					.select('probe_items')
					.columns(['id'])
					.where(rangeContains(column, 4));
				const dump = query.dump();
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
				const explain = await client.query(
					`EXPLAIN (FORMAT JSON) ${dump.sql}`,
					[...dump.params],
				);
				expect(explain.rows).toHaveLength(1);
				const [{ Plan: plan }] = explain.rows[0]!['QUERY PLAN'];
				expect([plan, ...(plan.Plans ?? [])]).toContainEqual(
					expect.objectContaining({
						'Index Name': index,
						'Index Cond': condition,
					}),
				);
			}
		});
	});

	it('lets unknown projection inputs resolve to text and respects an authored cast', async () => {
		await withFixture(async (orm) => {
			const projection = orm
				.select('probe_items')
				.columns([
					'id',
					param(7).as('bare'),
					caseWhen(eq('id', 1), param(7)).else(param(8)).as('choice'),
					cast(param(7), 'int4').as('typed'),
				])
				.orderBy('id');
			expect(await projection.all()).toStrictEqual([
				{ id: 1, bare: '7', choice: '7', typed: 7 },
				{ id: 2, bare: '7', choice: '8', typed: 7 },
			]);
			const coalesce = orm.nql`probe_items | where id = 1 | select coalesce(${null}, ${8}) as fallback`;
			await expect(coalesce.all()).resolves.toStrictEqual([{ fallback: '8' }]);
		});
	});

	it('keeps HAVING and both empty list polarities in PostgreSQL', async () => {
		await withFixture(async (orm, client) => {
			await client.query(`
				INSERT INTO probe_items (id, amount) VALUES (3, 0.1);
			`);
			const grouped = orm
				.select('probe_items')
				.columns(['amount'])
				.groupBy(['amount'])
				.count('id', 'n')
				.having(gt('n', 1));
			expect
				.soft([grouped.dump().sql, grouped.dump().params])
				.toStrictEqual([
					'SELECT probe_items.amount, count(probe_items.id) AS n FROM probe_items GROUP BY probe_items.amount HAVING count(probe_items.id) > $1',
					[1],
				]);
			await expect
				.soft(grouped.all())
				.resolves.toStrictEqual([{ amount: '0.1', n: 2n }]);
			const ids = orm.select('probe_items').columns(['id']).orderBy('id');
			await expect
				.soft(ids.where(inArray('id', [])).all())
				.resolves.toStrictEqual([]);
			await expect(
				ids.where(not(inArray('id', []))).all(),
			).resolves.toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		});
	});

	it('refuses zero-column fromUnnest sources before any driver call (#1401 gap)', async () => {
		await withFixture(async (_, client) => {
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const orm = createOrm({ schema: definition, adapter });
			const execute = vi.spyOn(adapter, 'execute');
			const send = vi.spyOn(client, 'query');
			const empty = () => orm.withCte('cells').fromUnnest({}, {});
			for (const source of [empty(), empty().withIndex('pos')]) {
				const read = source.query((db) => db.select('cells'));
				await expect.soft(read.all()).rejects.toMatchObject({
					name: 'InvalidOperationError',
					message: expect.stringContaining("CTE 'cells' has no columns"),
				});
			}
			const duplicateIndex = orm
				.withCte('cells')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.withIndex('id')
				.query((db) => db.select('cells'));
			await expect.soft(duplicateIndex.all()).rejects.toThrow(/duplicate.*id/i);
			const write = empty()
				.withCte('valid')
				.fromUnnest(
					{ id: [1], value: ['valid'] },
					{ id: 'int4', value: 'text' },
				)
				.query((db) =>
					db
						.insert('probe_text_destination')
						.from('valid', { columns: ['id', 'value'] }),
				);
			await expect.soft(write.execute()).rejects.toMatchObject({
				name: 'InvalidOperationError',
				message: expect.stringContaining("CTE 'cells' has no columns"),
			});
			expect.soft(execute).not.toHaveBeenCalled();
			expect.soft(send).not.toHaveBeenCalled();

			const zeroRows = orm
				.withCte('cells')
				.fromUnnest({ id: [] }, { id: 'int4' })
				.withIndex('pos')
				.query((db) => db.select('cells'));
			await expect(zeroRows.all()).resolves.toStrictEqual([]);
			expect(execute).toHaveBeenCalledTimes(1);
		});
	});

	it('binds the declared composite in native lists and scalar equality (#1401 gap)', async () => {
		await withFixture(async (orm, client) => {
			await client.query(`
				CREATE TYPE pg_temp.pre_pair AS (n int4, label text);
				CREATE TEMP TABLE probe_compounds (id int4 PRIMARY KEY, pair pg_temp.pre_pair);
				INSERT INTO probe_compounds VALUES (1, '(7,blue)'), (2, '(7,red)');
			`);
			const arrayBind = [['(7,blue)']];
			const where = any('pair', ['(7,blue)']);
			const fields = ['id'] as const;
			const left = 'SELECT probe_compounds.id FROM probe_compounds WHERE ';
			const anySql =
				'probe_compounds.pair = ANY (CAST($1 AS pg_temp.pre_pair[]))';
			const selectIds = () =>
				orm.select('probe_compounds').columns([...fields]);
			const onCte = (
				source: ReturnType<typeof orm.withCte>,
				predicate: WhereIntent = where,
			) =>
				source.query((db) =>
					db.select('cells').columns(['id']).where(predicate),
				);
			const rows = [{ id: 1 }];
			const arrayCases = [
				[selectIds().where(where), left + anySql, rows],
				[selectIds().where(inArray('pair', ['(7,blue)'])), left + anySql, rows],
				[
					selectIds().where(not(inArray('pair', ['(7,blue)']))),
					`${left}NOT (${anySql})`,
					[{ id: 2 }],
				],
				[
					onCte(
						orm
							.withCte('cells')
							.as(orm.select('probe_compounds').columns(['id', 'pair'])),
					),
					'WITH cells AS (SELECT probe_compounds.id, probe_compounds.pair FROM probe_compounds) SELECT cells.id FROM cells WHERE cells.pair = ANY (CAST($1 AS pg_temp.pre_pair[]))',
					rows,
				],
			] as const;
			for (const [query, sql, expected] of arrayCases) {
				const dump = query.dump();
				expect.soft([dump.sql, dump.params]).toStrictEqual([sql, arrayBind]);
				await expect.soft(query.all()).resolves.toStrictEqual(expected);
			}
			const data = { id: [1, 2], pair: ['(7,blue)', '(7,red)'] };
			const cte = orm
				.withCte('cells')
				.fromUnnest(data, { id: 'int4', pair: 'pg_temp.pre_pair' });
			const standalone = orm
				.from(
					batchValues(
						[data.id, data.pair],
						['id', 'pair'],
						['int4', 'pg_temp.pre_pair'],
					),
				)
				.columns(['id']);
			const unnest =
				'SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_temp.pre_pair[])) AS pair';
			for (const [source, select, filter] of [
				[
					'cells',
					`WITH cells AS (SELECT t.id AS id, t.pair AS pair FROM (${unnest}) AS t) SELECT cells.id FROM cells WHERE `,
					(predicate: WhereIntent) => onCte(cte, predicate),
				],
				[
					'batch',
					`SELECT batch.id FROM (${unnest}) AS batch WHERE `,
					(predicate: WhereIntent) => standalone.where(predicate),
				],
			] as const) {
				const nativeList = `${source}.pair = ANY (CASE WHEN false THEN ARRAY[CASE WHEN false THEN ${source}.pair ELSE NULL END] ELSE $3 END)`;
				for (const [predicate, sql, bind, expected] of [
					[where, nativeList, ['(7,blue)'], rows],
					[inArray('pair', ['(7,blue)']), nativeList, ['(7,blue)'], rows],
					[
						not(inArray('pair', ['(7,blue)'])),
						`NOT (${nativeList})`,
						['(7,blue)'],
						[{ id: 2 }],
					],
					[
						eq('pair', '(7,blue)'),
						`${source}.pair = CASE WHEN false THEN ${source}.pair ELSE $3 END`,
						'(7,blue)',
						rows,
					],
				] as const) {
					const query = filter(predicate);
					expect
						.soft([query.dump().sql, query.dump().params])
						.toStrictEqual([
							select + sql,
							[[1, 2], ['(7,blue)', '(7,red)'], bind],
						]);
					await expect.soft(query.all()).resolves.toStrictEqual(expected);
				}
			}
			const homonym = orm
				.withCte('cells')
				.as(
					orm
						.select('probe_compounds')
						.columns([
							'id',
							exprRef('pair').as('compound'),
							cast('id', 'text').as('pair'),
						]),
				)
				.query((db) =>
					db
						.select('cells')
						.columns(['id'])
						.where(any('pair', ['1'])),
				);
			expect
				.soft([homonym.dump().sql, homonym.dump().params])
				.toStrictEqual([
					'WITH cells AS (SELECT probe_compounds.id, pair AS compound, CAST(id AS text) AS pair FROM probe_compounds) SELECT cells.id FROM cells WHERE cells.pair = ANY ($1)',
					[['1']],
				]);
			await expect.soft(homonym.all()).resolves.toStrictEqual(rows);
			// A VALUES alias can have the same spelling as a declared table.
			const joined = orm
				.select('probe_items')
				.join(
					batchValues(
						[
							[1, 2],
							['blue', 'red'],
						],
						['id', 'pair'],
						['int4', 'text'],
						{ alias: 'probe_compounds' },
					),
					{ on: eq('probe_items.id', exprRef('probe_compounds.id')) },
				)
				.columns(['id'])
				.where(any('probe_compounds.pair', ['blue']));
			expect
				.soft([joined.dump().sql, joined.dump().params])
				.toStrictEqual([
					'SELECT probe_items.id FROM probe_items JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id, pg_catalog.unnest(CAST($3 AS text[])) AS pair) AS probe_compounds ON probe_items.id = probe_compounds.id WHERE probe_compounds.pair = ANY ($1)',
					[['blue'], [1, 2], ['blue', 'red']],
				]);
			await expect.soft(joined.all()).resolves.toStrictEqual(rows);
			const joinedComposite = orm
				.select('probe_items')
				.join(
					batchValues(
						[data.id, data.pair],
						['id', 'pair'],
						['int4', 'pg_temp.pre_pair'],
					),
					{ on: eq('probe_items.id', exprRef('batch.id')) },
				)
				.columns(['id'])
				.where(any('batch.pair', ['(7,blue)']));
			expect
				.soft([joinedComposite.dump().sql, joinedComposite.dump().params])
				.toStrictEqual([
					'SELECT probe_items.id FROM probe_items JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_temp.pre_pair[])) AS pair) AS batch ON probe_items.id = batch.id WHERE batch.pair = ANY (CASE WHEN false THEN ARRAY[CASE WHEN false THEN batch.pair ELSE NULL END] ELSE $1 END)',
					[['(7,blue)'], [1, 2], ['(7,blue)', '(7,red)']],
				]);
			await expect.soft(joinedComposite.all()).resolves.toStrictEqual(rows);
			const scalar = selectIds().where(eq('pair', '(7,blue)'));
			expect
				.soft([scalar.dump().sql, scalar.dump().params])
				.toStrictEqual([
					`${left}probe_compounds.pair = CAST($1 AS pg_temp.pre_pair)`,
					['(7,blue)'],
				]);
			await expect.soft(scalar.all()).resolves.toStrictEqual(rows);
			const different = selectIds().where(neq('pair', '(7,blue)'));
			expect
				.soft([different.dump().sql, different.dump().params])
				.toStrictEqual([
					`${left}probe_compounds.pair <> CAST($1 AS pg_temp.pre_pair)`,
					['(7,blue)'],
				]);
			await expect.soft(different.all()).resolves.toStrictEqual([{ id: 2 }]);
			const numeric = orm
				.select('probe_items')
				.columns(['id'])
				.where(eq('amount', 0.1));
			expect
				.soft([numeric.dump().sql, numeric.dump().params])
				.toStrictEqual([
					'SELECT probe_items.id FROM probe_items WHERE probe_items.amount = $1',
					[0.1],
				]);
			await expect(numeric.all()).resolves.toStrictEqual(rows);
		});
	});

	it('keeps a visible CTE separate from a local batch join alias', async () => {
		await withFixture(async (orm) => {
			const values = batchValues([[1]], ['id'], ['int4']);
			const source = orm
				.withCte('batch')
				.as(orm.select('probe_items').columns(['id']).where(eq('id', 2)));
			const join = () =>
				orm
					.select('probe_items')
					.join(values, { on: eq('probe_items.id', exprRef('batch.id')) })
					.columns(['id']);
			const cte =
				'WITH batch AS (SELECT probe_items.id FROM probe_items WHERE probe_items.id = $1)';
			const select =
				'SELECT probe_items.id FROM probe_items JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS batch ON probe_items.id = batch.id';
			for (const [query, sql] of [
				[source.query(join), `${cte} ${select}`],
				[
					source
						.withCte('joined')
						.as(join())
						.query((db) => db.select('joined').columns(['id'])),
					`${cte}, joined AS (${select}) SELECT joined.id FROM joined`,
				],
			] as const) {
				expect
					.soft([query.dump().sql, query.dump().params])
					.toStrictEqual([sql, [2, [1]]]);
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
			}
			const fromCte = source.query((db) => db.select('batch').columns(['id']));
			expect
				.soft([fromCte.dump().sql, fromCte.dump().params])
				.toStrictEqual([`${cte} SELECT batch.id FROM batch`, [2]]);
			await expect(fromCte.all()).resolves.toStrictEqual([{ id: 2 }]);
		});
	});

	it('lets PostgreSQL infer an enum that the model declares', async () => {
		await withFixture(async (_, client) => {
			const model = new ModelIRImpl(
				new Map(definition.model.tables),
				new Map(definition.model.relations),
				new Map([
					[
						'probe_status',
						{
							name: 'probe_status',
							schema: 'pg_temp',
							values: ['exact', 'NULL'],
						},
					],
				]),
			);
			const orm = createOrm({
				model,
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			const query = orm
				.select('probe_items')
				.columns(['id'])
				.where(any('status', ['exact']));
			expect
				.soft([query.dump().sql, query.dump().params])
				.toStrictEqual([
					'SELECT probe_items.id FROM probe_items WHERE probe_items.status = ANY ($1)',
					[['exact']],
				]);
			await expect(query.all()).resolves.toStrictEqual([{ id: 1 }]);
		});
	});

	it('infers an unmarked PostgreSQL catalog row type', async () => {
		await withFixture(async (orm, client) => {
			await client.query(`
				CREATE TEMP TABLE probe_catalog (id int4, pair pg_catalog.pg_enum);
				INSERT INTO probe_catalog VALUES (1, '(1,2,1,blue)'), (2, '(1,2,1,red)');
			`);
			const selected = orm.select('probe_catalog').columns(['id']);
			for (const [predicate, sql, params] of [
				[
					any('pair', ['(1,2,1,blue)']),
					'probe_catalog.pair = ANY (CASE WHEN false THEN ARRAY[CASE WHEN false THEN probe_catalog.pair ELSE NULL END] ELSE $1 END)',
					[['(1,2,1,blue)']],
				],
				[
					eq('pair', '(1,2,1,blue)'),
					'probe_catalog.pair = CASE WHEN false THEN probe_catalog.pair ELSE $1 END',
					['(1,2,1,blue)'],
				],
			] as const) {
				const query = selected.where(predicate);
				expect
					.soft([query.dump().sql, query.dump().params])
					.toStrictEqual([
						`SELECT probe_catalog.id FROM probe_catalog WHERE ${sql}`,
						params,
					]);
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
			}
		});
	});

	it.each(['force_custom_plan', 'force_generic_plan'] as const)(
		'uses the concrete inferred composite array with a nullable bind under %s',
		async (planMode) => {
			await withFixture(async (_, client) => {
				await client.query(`
					CREATE TEMP TABLE probe_catalog (id int4, pair pg_catalog.pg_enum);
					INSERT INTO probe_catalog VALUES (1, '(1,2,1,blue)'), (2, '(1,2,1,red)');
					SET plan_cache_mode = ${planMode};
					SET array_nulls = on;
				`);
				const query = fixtureOrm(client, true)
					.select('probe_catalog')
					.columns(['id'])
					.where(any('pair', ['(1,2,1,blue)', null]));
				const { sql, params } = query.dump();
				const array =
					'CASE WHEN false THEN ARRAY[CASE WHEN false THEN probe_catalog.pair ELSE NULL END] ELSE $1 END';
				expect
					.soft([sql, params])
					.toStrictEqual([
						`SELECT probe_catalog.id FROM probe_catalog WHERE probe_catalog.pair = ANY (COALESCE((SELECT ${array} WHERE CASE WHEN NOT ((${array})[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('any: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(${array})) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))`,
						[['(1,2,1,blue)', null]],
					]);
				const send = vi.spyOn(client, 'query');
				for (const _ of [1, 2])
					await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
				const named = preparedSubmission(send.mock.calls, sql);
				expect.soft(named).toMatchObject({ name: expect.any(String) });
				expect
					.soft(
						(
							await client.query(
								'SELECT parameter_types::text AS types FROM pg_prepared_statements WHERE name = $1',
								[named?.name],
							)
						).rows,
					)
					.toStrictEqual([{ types: '{pg_enum[]}' }]);
				await client.query('SET array_nulls = off');
				await expect(query.all()).rejects.toMatchObject({
					code: '22P02',
					message: 'malformed record literal: "NULL"',
				});
			});
		},
	);

	it('refuses incomplete or incompatible composite assertions before execution', async () => {
		await withFixture(async (_, client) => {
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const execute = vi.spyOn(adapter, 'execute');
			for (const dbType of [
				undefined,
				'pg_enum',
				'pg_catalog.pg_enum[]',
				'pg_catalog.int4',
				'pg_catalog.pg_enum(4)',
				'pg_catalog.pg_enum.extra',
			]) {
				const declared = schema({
					probe_items: {
						id,
						tags: {
							type: 'text',
							...(dbType !== undefined && { dbType }),
							dbTypeKind: 'composite',
						},
					},
				});
				const selected = createOrm({ schema: declared, adapter })
					.select('probe_items')
					.columns(['id']);
				for (const where of [
					any('tags', ['exact']),
					any('tags', []),
					inArray('tags', ['exact']),
					eq('tags', param(['exact'])),
				]) {
					await expect.soft(selected.where(where).all()).rejects.toMatchObject({
						name: 'InvalidOperationError',
						operation: 'comparison',
					});
				}
			}
			expect(execute).not.toHaveBeenCalled();
		});
	});

	it('uses the actual catalog kind and drops the composite proof on schema retarget', async () => {
		await withFixture(async (_, client) => {
			await client.query(`
				CREATE TYPE pg_temp.pre_pair AS (n int4, label text);
				CREATE DOMAIN pg_temp.pair_domain AS pg_temp.pre_pair;
				CREATE TEMP TABLE probe_kinds (
					id int4 PRIMARY KEY, pair pg_temp.pre_pair,
					catalog pg_catalog.pg_enum, wrapped pg_temp.pair_domain
				);
				INSERT INTO probe_kinds VALUES
					(1, '(7,blue)', '(1,2,1,blue)', '(7,blue)'),
					(2, '(7,red)', '(1,2,1,red)', '(7,red)');
				CREATE SCHEMA dbsp_probe_retarget_1401;
				CREATE DOMAIN dbsp_probe_retarget_1401.pre_pair AS numeric(5,2);
				CREATE TABLE dbsp_probe_retarget_1401.probe_kinds (
					id int4 PRIMARY KEY, pair dbsp_probe_retarget_1401.pre_pair,
					catalog pg_catalog.pg_enum
				);
				INSERT INTO dbsp_probe_retarget_1401.probe_kinds VALUES
					(1, 0.10, '(1,2,1,blue)'), (2, 0.11, '(1,2,1,red)');
			`);
			try {
				const adapter = createPgAdapter(client, { borrowedClient: true });
				const [{ schema_name: temporary }] = (
					await client.query(
						'SELECT nspname AS schema_name FROM pg_namespace WHERE oid = pg_my_temp_schema()',
					)
				).rows;
				const model = await adapter.introspect({ schema: temporary });
				const columns = model.getTable('probe_kinds')?.columns;
				expect
					.soft(columns?.find((col) => col.name === 'pair')?.originalDbTypeKind)
					.toBe('composite');
				expect
					.soft(
						columns?.find((col) => col.name === 'catalog')?.originalDbTypeKind,
					)
					.toBe('composite');
				expect
					.soft(
						columns?.find((col) => col.name === 'wrapped')?.originalDbTypeKind,
					)
					.toBeUndefined();
				const orm = createOrm({ model, adapter });
				const table = orm
					.withSchema(temporary)
					.select('probe_kinds')
					.columns(['id']);
				const from = `SELECT probe_kinds.id FROM ${temporary}.probe_kinds WHERE `;
				for (const [field, bind, operand] of [
					['pair', '(7,blue)', `CAST($1 AS "${temporary}".pre_pair[])`],
					['catalog', '(1,2,1,blue)', 'CAST($1 AS pg_catalog.pg_enum[])'],
					[
						'wrapped',
						'(7,blue)',
						'CASE WHEN false THEN ARRAY[CASE WHEN false THEN probe_kinds.wrapped ELSE NULL END] ELSE $1 END',
					],
				] as const) {
					const query = table.where(any(field, [bind]));
					expect
						.soft([query.dump().sql, query.dump().params])
						.toStrictEqual([
							`${from}probe_kinds.${field} = ANY (${operand})`,
							[[bind]],
						]);
					await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
				}
				const retargeted = orm
					.withSchema('dbsp_probe_retarget_1401')
					.select('probe_kinds')
					.columns(['id'])
					.where(any('pair', [0.104]));
				expect
					.soft([retargeted.dump().sql, retargeted.dump().params])
					.toStrictEqual([
						'SELECT probe_kinds.id FROM dbsp_probe_retarget_1401.probe_kinds WHERE probe_kinds.pair = ANY (CASE WHEN false THEN ARRAY[CASE WHEN false THEN probe_kinds.pair ELSE NULL END] ELSE $1 END)',
						[[0.104]],
					]);
				await expect(retargeted.all()).resolves.toStrictEqual([]);
				const fixed = createOrm({
					schema: schema({
						probe_kinds: {
							id,
							catalog: {
								type: 'text',
								dbType: 'pg_catalog.pg_enum',
								dbTypeKind: 'composite',
							},
						},
					}),
					adapter,
				})
					.withSchema('dbsp_probe_retarget_1401')
					.select('probe_kinds')
					.columns(['id'])
					.where(any('catalog', ['(1,2,1,blue)']));
				expect
					.soft([fixed.dump().sql, fixed.dump().params])
					.toStrictEqual([
						'SELECT probe_kinds.id FROM dbsp_probe_retarget_1401.probe_kinds WHERE probe_kinds.catalog = ANY (CAST($1 AS pg_catalog.pg_enum[]))',
						[['(1,2,1,blue)']],
					]);
				await expect(fixed.all()).resolves.toStrictEqual([{ id: 1 }]);
			} finally {
				await client.query('DROP SCHEMA dbsp_probe_retarget_1401 CASCADE');
			}
		});
	});

	it('preserves exact numeric cells through a public NQL runtime binding', async () => {
		await withFixture(async (_, client) => {
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					managedTransactions: true,
				}),
			});
			const send = vi.spyOn(client, 'query');
			const copy = orm.nql`probe_items | where id = 2 | select id, amount | bind snapshot
update probe_items set amount = ${9} where id = 2 | select id | bind updated
insert into probe_destination from snapshot | select id`;
			await expect.soft(copy.all()).resolves.toStrictEqual([{ id: 2 }]);
			expect
				.soft(statementCalls(send.mock.calls))
				.toContainEqual([
					'WITH __dbsp_write_source_1(id, amount) AS (SELECT NULL::integer AS id, NULL::pg_catalog.numeric AS amount WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer, c1 pg_catalog.numeric)) INSERT INTO probe_destination (id, amount) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.amount AS amount FROM __dbsp_write_source_1 RETURNING probe_destination.id AS id',
					['[{"c0":"2","c1":"0.10000000000000000001"}]'],
				]);
			expect(
				(await client.query('SELECT id, amount::text FROM probe_destination'))
					.rows,
			).toStrictEqual([{ id: 2, amount: '0.10000000000000000001' }]);
		});
	});

	it.each(['force_custom_plan', 'force_generic_plan'] as const)(
		'guards the inferred enum array with %s',
		async (planMode) => {
			await withFixture(async (_, client) => {
				await client.query(`SET plan_cache_mode = ${planMode}`);
				const orm = fixtureOrm(client, true);
				const query = orm
					.withCte('statuses')
					.as(
						orm
							.select('probe_items')
							.columns([
								'id',
								caseWhen(eq('id', 1), exprRef('status'))
									.else(exprRef('status'))
									.as('status'),
							]),
					)
					.query((db) =>
						db
							.select('statuses')
							.where(any('status', ['exact', null]))
							.columns(['id'])
							.orderBy('id'),
					);
				const dump = query.dump();
				expect.soft(dump.sql).toContain('statuses.status = ANY ($2)');
				const send = vi.spyOn(client, 'query');
				await client.query('SET array_nulls = on');
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
				const sent = preparedSubmission(send.mock.calls, dump.sql);
				expect(sent).toMatchObject({ name: expect.any(String) });
				expect
					.soft(
						(
							await client.query(
								'SELECT parameter_types::text AS types FROM pg_prepared_statements WHERE name = $1',
								[sent?.name],
							)
						).rows,
					)
					.toStrictEqual([{ types: '{integer,probe_status[]}' }]);
				await client.query('SET array_nulls = off');
				await expect(query.all()).rejects.toMatchObject({
					code: '22P02',
					message: expect.stringContaining('array_nulls must be on'),
				});
			});
		},
	);

	it('captures a CTE’s declared type and outer cells before composition and hooks', async () => {
		await withFixture(async (_, client) => {
			const receipts: unknown[] = [];
			const hooks = createHookManager().beforeMutation((ctx) => {
				const cells =
					ctx.intent.type === 'insert_select'
						? ctx.intent.ctes?.[0]
						: undefined;
				if (cells?.kind !== 'unnestCte' || !cells.types || !cells.columns.value)
					throw new Error('Expected the issued typed CTE');
				const value = cells.columns.value[0];
				if (Array.isArray(value)) {
					receipts.push(['nested', Reflect.set(value, 0, 'hook content')]);
					return ctx;
				}
				receipts.push([
					cells.types.value,
					value,
					Reflect.set(cells.types, 'value', 'text'),
					Reflect.set(cells.columns.value, 0, 'hook replacement'),
				]);
				return ctx;
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(client, { borrowedClient: true }),
				hooks,
			});
			const columns = { id: [4], value: ['original'] };
			const types = { id: 'int4', value: 'varchar(3)' };
			const source = orm.withCte('cells').fromUnnest(columns, types);
			columns.value[0] = 'replacement';
			types.value = 'text';
			Reflect.set(columns, 'added', ['new column']);

			const read = source.query((db) => db.select('cells'));
			const write = source.query((db) =>
				db
					.insert('probe_text_destination')
					.from('cells', { columns: ['id', 'value'] }),
			);
			await expect
				.soft(read.all())
				.resolves.toStrictEqual([{ id: 4, value: 'ori' }]);
			Reflect.deleteProperty(columns, 'added');
			source.fromUnnest(columns, types);
			await write.execute();
			expect
				.soft(receipts)
				.toStrictEqual([['varchar(3)', 'original', false, false]]);
			expect
				.soft(
					(await client.query('SELECT id, value FROM probe_text_destination'))
						.rows,
				)
				.toStrictEqual([{ id: 4, value: 'ori' }]);

			await expect
				.soft(source.query((db) => db.select('cells')).all())
				.resolves.toStrictEqual([{ id: 4, value: 'replacement' }]);
			await expect(read.all()).resolves.toStrictEqual([
				{ id: 4, value: 'ori' },
			]);

			await orm
				.withCte('cells')
				.fromUnnest(
					{ id: [5], value: [['original']] },
					{ id: 'int4', value: 'json' },
				)
				.query((db) =>
					db
						.insert('probe_json_destination')
						.from('cells', { columns: ['id', 'value'] }),
				)
				.execute();
			expect(receipts).toStrictEqual([
				['varchar(3)', 'original', false, false],
				['nested', true],
			]);
			expect(
				(await client.query('SELECT id, value FROM probe_json_destination'))
					.rows,
			).toStrictEqual([{ id: 5, value: ['hook content'] }]);
		});
	});

	it('uses the PostgreSQL real and numeric types through an untyped CTE projection', async () => {
		await withFixture(async (orm) => {
			const cte = orm
				.withCte('projected')
				.as(
					orm.select('probe_items').columns(['id', 'real_value', 'wide_value']),
				);
			for (const [field, value] of [
				['real_value', 0.1],
				['wide_value', 3000000000],
			] as const) {
				const query = cte.query((db) =>
					db
						.select('projected')
						.where(any(field, [value]))
						.columns(['id']),
				);
				const dump = query.dump();
				expect
					.soft([dump.sql, dump.params])
					.toStrictEqual([
						`WITH projected AS (SELECT probe_items.id, probe_items.real_value, probe_items.wide_value FROM probe_items) SELECT projected.id FROM projected WHERE projected.${field} = ANY ($1)`,
						[[value]],
					]);
				await expect.soft(query.all()).resolves.toStrictEqual([{ id: 1 }]);
			}
		});
	});

	it('keeps a data column named ordinality separate from the zero-based public index', async () => {
		await withFixture(async (orm) => {
			const rows = await orm
				.withCte('cells')
				.fromUnnest(
					{ ordinality: [17, 19], dbsp_ordinal_1: ['x', 'y'] },
					{ ordinality: 'int4', dbsp_ordinal_1: 'text' },
				)
				.withIndex('idx')
				.query((db) =>
					db
						.select('cells')
						.columns([
							'ordinality',
							'dbsp_ordinal_1',
							cast('idx', 'int4').as('idx'),
						])
						.orderBy('idx'),
				)
				.all();
			expect(rows).toStrictEqual([
				{ ordinality: 17, dbsp_ordinal_1: 'x', idx: 0 },
				{ ordinality: 19, dbsp_ordinal_1: 'y', idx: 1 },
			]);
		});
	});

	it('keeps typed JSON and a composite as single CTE cells', async () => {
		await withFixture(async (orm, client) => {
			await client.query('CREATE TYPE pg_temp.probe_pair AS (a int4, b int4)');
			const rows = await orm
				.withCte('cells')
				.fromUnnest(
					{ id: [11, 12], cell: [[1, 2], []], pair: ['(7,8)', '(9,10)'] },
					{
						id: 'integer',
						cell: '  pg_catalog.json []  ',
						pair: 'pg_temp.probe_pair',
					},
				)
				.withIndex('idx')
				.query((db) =>
					db
						.select('cells')
						.columns([
							'id',
							'cell',
							cast('pair', 'text').as('pair'),
							cast(fn('pg_typeof', ref('cell')), 'text').as('type'),
							cast('idx', 'int4').as('idx'),
						])
						.orderBy('id'),
				)
				.all();
			expect(rows).toStrictEqual([
				{ id: 11, cell: [1, 2], pair: '(7,8)', type: 'json', idx: 0 },
				{ id: 12, cell: [], pair: '(9,10)', type: 'json', idx: 1 },
			]);
		});
	});

	it('reads serial declarations using their PostgreSQL integer storage widths', async () => {
		await withFixture(async (orm) => {
			const data = { id: [1], small: [31000], large: [3000000000] };
			const batch = batchValues(
				[data.id, data.small, data.large],
				['id', 'small', 'large'],
				['serial', 'smallserial', 'bigserial'],
			);
			const projection =
				'SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int2[])) AS small, pg_catalog.unnest(CAST($3 AS pg_catalog.int8[])) AS large';
			const params = [[1], [31000], [3000000000]];
			const rows = [{ id: 1, small: 31000, large: 3000000000n }];
			for (const [query, sql, expected] of [
				[
					orm
						.withCte('cells')
						.fromUnnest(data, {
							id: 'serial',
							small: 'smallserial',
							large: 'bigserial',
						})
						.query((db) =>
							db.select('cells').columns(['id', 'small', 'large']),
						),
					`WITH cells AS (SELECT t.id AS id, t.small AS small, t.large AS large FROM (${projection}) AS t) SELECT cells.id, cells.small, cells.large FROM cells`,
					rows,
				],
				[
					orm.from(batch).columns(['id', 'small', 'large']),
					`SELECT batch.id, batch.small, batch.large FROM (${projection}) AS batch`,
					rows,
				],
				[
					orm
						.select('probe_items')
						.join(batch, { on: eq('probe_items.id', exprRef('batch.id')) })
						.columns(['id']),
					`SELECT probe_items.id FROM probe_items JOIN (${projection}) AS batch ON probe_items.id = batch.id`,
					[{ id: 1 }],
				],
			] as const) {
				expect
					.soft([query.dump().sql, query.dump().params])
					.toStrictEqual([sql, params]);
				await expect.soft(query.all()).resolves.toStrictEqual(expected);
			}
		});
	});

	it('refuses missing or nontransportable CTE declarations before writing', async () => {
		await withFixture(async (_, client) => {
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const orm = createOrm({ schema: definition, adapter });
			const execute = vi.spyOn(adapter, 'execute');
			const untyped = orm
				.withCte('cells')
				.fromUnnest({ id: [1], value: ['x'] })
				.query((db) =>
					db
						.insert('probe_text_destination')
						.from('cells', { columns: ['id', 'value'] }),
				);
			await expect.soft(untyped.execute()).rejects.toMatchObject({
				name: 'MissingParameterTypeError',
				operation: 'fromUnnest cells',
				column: 'id',
			});
			for (const types of [{ id: 'int4' }, { id: 'int4', value: '  ' }]) {
				const missing = orm
					.withCte('cells')
					.fromUnnest({ id: [1], value: ['x'] }, types)
					.query((db) =>
						db
							.insert('probe_text_destination')
							.from('cells', { columns: ['id', 'value'] }),
					);
				await expect.soft(missing.execute()).rejects.toMatchObject({
					name: 'MissingParameterTypeError',
					operation: 'fromUnnest cells',
					column: 'value',
				});
			}
			const nested = orm
				.withCte('cells')
				.fromUnnest(
					{
						id: [1, 2],
						value: [
							['x', 'y'],
							['z', 'w'],
						],
					},
					{ id: 'int4', value: 'text' },
				)
				.query((db) =>
					db
						.insert('probe_text_destination')
						.from('cells', { columns: ['id', 'value'] }),
				);
			await expect
				.soft(nested.execute())
				.rejects.toThrow("column 'value' has an array cell");
			const box = orm
				.withCte('cells')
				.fromUnnest({ value: ['(1,1),(0,0)', '(3,3),(2,2)'] }, { value: 'box' })
				.query((db) => db.select('cells'));
			await expect
				.soft(box.all())
				.rejects.toThrow(
					"fromUnnest cells: column 'value' uses a non-comma array delimiter. Use a typed SQL source with individual cells.",
				);
			expect(execute).not.toHaveBeenCalled();
			expect(
				(await client.query('SELECT * FROM probe_text_destination')).rows,
			).toStrictEqual([]);
		});
	});

	it('requires the declaration in both batch read positions and applies an authored modifier', async () => {
		await withFixture(async (_, client) => {
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const orm = createOrm({ schema: definition, adapter });
			const batch = batchValues(
				[[1], ['longer']],
				['id', 'value'],
				['int4', 'varchar(3)'],
			);
			expect(() => batchValues([[1]], ['id'], [])).toThrow(
				'must have the same length',
			);
			await expect
				.soft(orm.from(batch).all())
				.resolves.toStrictEqual([{ id: 1, value: 'lon' }]);
			const execute = vi.spyOn(adapter, 'execute');

			const absent = { ...batch };
			Reflect.deleteProperty(absent, 'types');
			for (const [source, column] of [
				[absent, 'id'],
				[{ ...batch, types: ['int4'] }, 'value'],
				[{ ...batch, types: ['int4', '   '] }, 'value'],
			] as const) {
				for (const query of [
					orm.from(source),
					orm
						.select('probe_items')
						.join(source, { on: eq('probe_items.id', exprRef('batch.id')) }),
				]) {
					await expect.soft(query.all()).rejects.toMatchObject({
						name: 'MissingParameterTypeError',
						operation: 'batchValues',
						column,
					});
				}
			}
			await expect
				.soft(orm.insert('probe_short_destination').from(batch).execute())
				.rejects.toThrow('whose length would shorten');
			expect(execute).not.toHaveBeenCalled();
			expect(
				(await client.query('SELECT id, value FROM probe_short_destination'))
					.rows,
			).toStrictEqual([]);
		});
	});

	it('uses the physical numeric type for a decimal model without a database type', async () => {
		await withFixture(async (_, client) => {
			const orm = createOrm({
				schema: schema({ probe_items: { id, amount: 'decimal' } }),
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			const selectIds = () =>
				orm.select('probe_items').columns(['id']).orderBy('id');
			await expect
				.soft(selectIds().where(eq('amount', 0.1)).all())
				.resolves.toStrictEqual([{ id: 1 }]);
			await expect
				.soft(
					selectIds()
						.where(any('amount', [0.1]))
						.all(),
				)
				.resolves.toStrictEqual([{ id: 1 }]);
			await expect(
				selectIds()
					.where(inArray('amount', [0.1]))
					.all(),
			).resolves.toStrictEqual([{ id: 1 }]);
		});
	});

	it('matches padded character keys with PostgreSQL character equality', async () => {
		await withFixture(async (_, client) => {
			await client.query(`
				CREATE TEMP TABLE probe_quantity (code char(4) PRIMARY KEY, qty integer);
				INSERT INTO probe_quantity VALUES ('A', 1);
			`);
			const orm = createOrm({
				schema: schema({
					probe_quantity: {
						code: { type: 'text', dbType: 'char(4)', primaryKey: true },
						qty: 'integer',
					},
				}),
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			const update = orm.update('probe_quantity');
			const read = () =>
				orm
					.select('probe_quantity')
					.columns([cast('code', 'text').as('code'), 'qty'])
					.all();
			const single = update.set({ qty: 11 }).where(eq('code', 'A '));
			expect
				.soft([single.dump().sql, single.dump().params])
				.toStrictEqual([
					'UPDATE probe_quantity SET qty = $1 WHERE probe_quantity.code = $2',
					[11, 'A '],
				]);
			await single.execute();
			await expect
				.soft(read())
				.resolves.toStrictEqual([{ code: 'A', qty: 11 }]);
			const batch = update.batchSet('code', [{ code: 'A ', qty: 22 }]);
			expect
				.soft([batch.dump().sql, batch.dump().params])
				.toStrictEqual([
					'UPDATE probe_quantity SET qty = t.qty FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.bpchar[])) AS code, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS qty) AS t WHERE probe_quantity.code OPERATOR(pg_catalog.=) t.code',
					[['A '], [22]],
				]);
			await batch.execute();
			await expect(read()).resolves.toStrictEqual([{ code: 'A', qty: 22 }]);
		});
	});

	it('uses the bigint storage width for a bigserial column in ordinary batch inserts', async () => {
		await withFixture(async (orm, client) => {
			const rows = Array.from({ length: 51 }, (_, index) => ({
				id: 3_000_000_000 + index,
				small: 31_000 + index,
			}));
			const write = orm.insert('probe_serial').values(rows);
			expect
				.soft(write.dump().sql)
				.toBe(
					'INSERT INTO probe_serial (id, small) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int8[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int2[])) AS small',
				);
			await write.execute();
			expect(
				(
					await client.query(
						'SELECT count(*)::int AS count, min(id)::text AS first, max(id)::text AS last, min(small) AS small_first, max(small) AS small_last FROM probe_serial',
					)
				).rows,
			).toStrictEqual([
				{
					count: 51,
					first: '3000000000',
					last: '3000000050',
					small_first: 31000,
					small_last: 31050,
				},
			]);
		});
	});

	it('uses a runtime binding materialization cast over stale read metadata (#1513)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			const model = schema({ origin: { v: { type: 'bigint', js: 'bigint' } } });
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const declaredOutputs = [
				{
					outputKey: 'v',
					source: {
						kind: 'modelColumn',
						table: 'origin',
						column: 'v',
						js: 'bigint',
					},
					shape: { kind: 'scalar', cardinality: 'one' },
				},
			];
			const read = (type: 'text' | 'bigint', value: string) =>
				adapter.compile(
					{
						runtimeBindings: new Map([
							[
								'b',
								{
									columns: ['v'],
									rows: [{ v: value }],
									columnTypes: {
										v: { kind: 'column', type, originalDbType: type },
									},
									declaredOutputs,
								},
							],
						]),
						query: {
							type: 'select',
							from: 'b',
							select: { type: 'fields', fields: ['v'] },
						},
					} as never,
					{ model: model.model },
				);
			const text = read('text', 'warm');
			expect({ sql: text.sql, parameters: text.parameters }).toStrictEqual({
				sql: 'WITH b(v) AS (SELECT NULL::text AS v WHERE false UNION ALL VALUES (CAST($1 AS text))) SELECT b.v FROM b',
				parameters: ['warm'],
			});
			await expect(adapter.execute(text)).resolves.toStrictEqual([
				{ v: 'warm' },
			]);
			const bigint = read('bigint', '9007199254740993');
			await expect(adapter.execute(bigint)).resolves.toStrictEqual([
				{ v: 9007199254740993n },
			]);
		} finally {
			client.release();
		}
	});

	it('retains the declared bigint conversion through an int8 materialization (#1541)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			const int8Model = schema({
				origin: { v: { type: 'bigint', dbType: 'int8', js: 'bigint' } },
			});
			const declaredOutputs = [
				{
					outputKey: 'v',
					source: {
						kind: 'modelColumn',
						table: 'origin',
						column: 'v',
						js: 'bigint',
					},
					shape: { kind: 'scalar', cardinality: 'one' },
				},
			];
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const int8 = adapter.compile(
				{
					runtimeBindings: new Map([
						[
							'b',
							{
								columns: ['v'],
								rows: [{ v: '9007199254740993' }],
								columnTypes: {
									v: {
										kind: 'column',
										type: 'bigint',
										originalDbType: 'int8',
									},
								},
								declaredOutputs,
							},
						],
					]),
					query: {
						type: 'select',
						from: 'b',
						select: { type: 'fields', fields: ['v'] },
					},
				} as never,
				{ model: int8Model.model },
			);
			expect([int8.sql, int8.parameters]).toStrictEqual([
				'WITH b(v) AS (SELECT NULL::int8 AS v WHERE false UNION ALL VALUES (CAST($1 AS int8))) SELECT b.v FROM b',
				['9007199254740993'],
			]);
			expect(await adapter.execute(int8)).toStrictEqual([
				{ v: 9007199254740993n },
			]);
			const defaultModel = schema({
				origin: { v: { type: 'bigint', js: 'bigint' } },
			});
			for (const [cast, expectedCast] of [
				['int8', 'int8'],
				['BIGINT', 'BIGINT'],
			] as const) {
				const compiled = adapter.compile(
					{
						runtimeBindings: new Map([
							[
								'b',
								{
									columns: ['v'],
									rows: [{ v: '9007199254740993' }],
									columnTypes: {
										v: { kind: 'column', type: 'bigint', originalDbType: cast },
									},
									declaredOutputs,
								},
							],
						]),
						query: {
							type: 'select',
							from: 'b',
							select: { type: 'fields', fields: ['v'] },
						},
					} as never,
					{ model: defaultModel.model },
				);
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH b(v) AS (SELECT NULL::${expectedCast} AS v WHERE false UNION ALL VALUES (CAST($1 AS ${expectedCast}))) SELECT b.v FROM b`,
					['9007199254740993'],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ v: 9007199254740993n },
				]);
			}
		} finally {
			client.release();
		}
	});

	it('uses the issued source type for ordinary insert-from and upsert-from predicates (#1507)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			const uuid = '11111111-1111-4111-8111-111111111111';
			await client.query(`
				CREATE TEMP TABLE p03_text_source (id int4 PRIMARY KEY, title text);
				CREATE TEMP TABLE p03_text_sink (id int4 PRIMARY KEY, title text);
				CREATE TEMP TABLE p03_uuid_source (id int4 PRIMARY KEY, title uuid);
				CREATE TEMP TABLE p03_uuid_sink (id int4 PRIMARY KEY, title uuid);
				INSERT INTO p03_text_source VALUES (1, 'warm');
				INSERT INTO p03_uuid_source VALUES (2, '${uuid}');
			`);
			const id = { type: 'integer', primaryKey: true } as const;
			const text = { id, title: 'text' } as const;
			const uuidColumn = {
				id,
				title: { type: 'uuid', dbType: 'pg_catalog.uuid' },
			} as const;
			const sourceModel = schema({
				p03_text_source: text,
				p03_uuid_source: uuidColumn,
			});
			const consumerModel = schema({
				p03_text_source: uuidColumn,
				p03_text_sink: text,
				p03_uuid_source: text,
				p03_uuid_sink: uuidColumn,
			});
			const issuer = createOrm({
				schema: sourceModel,
				adapter: createPgCompileOnlyAdapter(),
			});
			const adapter = createPgAdapter(client, { borrowedClient: true });
			for (const operation of ['insert', 'upsert'] as const) {
				for (const kind of ['text', 'uuid'] as const) {
					const source =
						kind === 'text' ? 'p03_text_source' : 'p03_uuid_source';
					const sink = kind === 'text' ? 'p03_text_sink' : 'p03_uuid_sink';
					const value = kind === 'text' ? 'warm' : uuid;
					if (operation === 'upsert') {
						const stale =
							kind === 'text' ? 'old' : '22222222-2222-4222-8222-222222222222';
						await client.query(`UPDATE ${sink} SET title = $1`, [stale]);
						expect(
							(await client.query(`SELECT title FROM ${sink}`)).rows,
						).toEqual([{ title: stale }]);
					}
					const read = issuer
						.select(source)
						.columns(['id', 'title'])
						.asExpr('read').intent;
					if (read.kind !== 'subquery')
						throw new Error('Expected an issued read');
					const intent = {
						type: operation === 'insert' ? 'insert_from' : 'upsert_from',
						table: sink,
						source: 'p03_bridge',
						sourceQuery: read.query,
						columns: ['id', 'title'],
						where: any('title', [value]),
						...(operation === 'upsert' && { conflictColumns: ['id'] }),
					};
					const compiled =
						operation === 'insert'
							? adapter.compileInsertFrom(intent as never, {
									model: consumerModel.model,
								})
							: adapter.compileUpsertFrom(intent as never, {
									model: consumerModel.model,
								});
					const caseKey = `${operation}:${kind}` as const;
					const expected = {
						'insert:text': {
							sql: 'WITH __dbsp_write_source_1 AS (SELECT p03_text_source.id, p03_text_source.title FROM p03_text_source) INSERT INTO p03_text_sink (id, title) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.title AS title FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.title = ANY ($1)',
							parameters: [['warm']],
							rows: [{ id: 1, title: 'warm' }],
						},
						'upsert:text': {
							sql: 'WITH __dbsp_write_source_1 AS (SELECT p03_text_source.id, p03_text_source.title FROM p03_text_source) INSERT INTO p03_text_sink (id, title) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.title AS title FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.title = ANY ($1) ON CONFLICT (id) DO UPDATE SET title = excluded.title',
							parameters: [['warm']],
							rows: [{ id: 1, title: 'warm' }],
						},
						'insert:uuid': {
							sql: 'WITH __dbsp_write_source_1 AS (SELECT p03_uuid_source.id, p03_uuid_source.title FROM p03_uuid_source) INSERT INTO p03_uuid_sink (id, title) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.title AS title FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.title = ANY (CAST($1 AS pg_catalog.uuid[]))',
							parameters: [['11111111-1111-4111-8111-111111111111']],
							rows: [{ id: 2, title: '11111111-1111-4111-8111-111111111111' }],
						},
						'upsert:uuid': {
							sql: 'WITH __dbsp_write_source_1 AS (SELECT p03_uuid_source.id, p03_uuid_source.title FROM p03_uuid_source) INSERT INTO p03_uuid_sink (id, title) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.title AS title FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.title = ANY (CAST($1 AS pg_catalog.uuid[])) ON CONFLICT (id) DO UPDATE SET title = excluded.title',
							parameters: [['11111111-1111-4111-8111-111111111111']],
							rows: [{ id: 2, title: '11111111-1111-4111-8111-111111111111' }],
						},
					}[caseKey];
					expect({
						sql: compiled.sql,
						parameters: compiled.parameters,
					}).toStrictEqual({
						sql: expected.sql,
						parameters: expected.parameters,
					});
					await adapter.execute(compiled);
					expect(
						(await client.query(`SELECT id, title FROM ${sink}`)).rows,
					).toEqual(expected.rows);
				}
			}
		} finally {
			client.release();
		}
	});

	it('uses the final producer type in deferred insert-from and upsert-from (#1463)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE seed (id int4, token text);
				CREATE TEMP TABLE audit (id int4 PRIMARY KEY, token text);
				INSERT INTO seed VALUES (1, 'warm'), (2, 'cool');
			`);
			const id = { type: 'integer', primaryKey: true } as const;
			const text = { id, token: { type: 'text', dbType: 'text' } } as const;
			const uuid = {
				id,
				token: { type: 'uuid', dbType: 'pg_catalog.uuid' },
			} as const;
			const issuer = createOrm({
				schema: schema({ seed: text }),
				adapter: createPgCompileOnlyAdapter(),
			});
			const consumerModel = schema({
				seed: uuid,
				audit: text,
			});
			const readIds = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id'] },
			});
			const source = issuer
				.select('seed')
				.columns([exprRef('id').as('id'), exprRef('token').as('token')])
				.asExpr('read').intent;
			if (source.kind !== 'subquery')
				throw new Error('Expected an issued read');
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const cases = [
				{
					type: 'insert_from',
					layout: 'binding',
					sql: 'WITH RECURSIVE written AS (INSERT INTO audit (id, token) SELECT later.id AS id, later.token AS token FROM later WHERE later.token = ANY ($1) RETURNING audit.id AS id), later AS (SELECT id AS id, token AS token FROM seed), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT written.id FROM written',
				},
				{
					type: 'insert_from',
					layout: 'cte',
					sql: 'WITH RECURSIVE written AS (INSERT INTO audit (id, token) SELECT later.id AS id, later.token AS token FROM later WHERE later.token = ANY ($1) RETURNING audit.id AS id), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk), later AS (SELECT id AS id, token AS token FROM seed) SELECT written.id FROM written',
				},
				{
					type: 'upsert_from',
					layout: 'binding',
					sql: 'WITH RECURSIVE written AS (INSERT INTO audit (id, token) SELECT later.id AS id, later.token AS token FROM later WHERE later.token = ANY ($1) ON CONFLICT (id) DO UPDATE SET token = excluded.token RETURNING audit.id AS id), later AS (SELECT id AS id, token AS token FROM seed), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT written.id FROM written',
				},
				{
					type: 'upsert_from',
					layout: 'cte',
					sql: 'WITH RECURSIVE written AS (INSERT INTO audit (id, token) SELECT later.id AS id, later.token AS token FROM later WHERE later.token = ANY ($1) ON CONFLICT (id) DO UPDATE SET token = excluded.token RETURNING audit.id AS id), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk), later AS (SELECT id AS id, token AS token FROM seed) SELECT written.id FROM written',
				},
			] as const;
			for (const entry of cases) {
				await client.query('TRUNCATE audit');
				if (entry.type === 'upsert_from')
					await client.query("INSERT INTO audit VALUES (1, 'old')");
				const ctes = [
					{
						kind: 'rawCte',
						name: 'walk',
						base: readIds('seed'),
						step: readIds('walk'),
						unionAll: false,
					},
					...(entry.layout === 'cte'
						? [{ kind: 'simpleCte', name: 'later', query: source.query }]
						: []),
				];
				const bundle = {
					bindings: new Map([
						['written', readIds('audit')],
						...(entry.layout === 'binding'
							? [['later', source.query] as const]
							: []),
					]),
					mutationBindings: new Map([
						[
							'written',
							{
								type: entry.type,
								table: 'audit',
								source: 'later',
								...(entry.type === 'insert_from' || entry.layout === 'binding'
									? { columns: ['id', 'token'] }
									: {}),
								conflictColumns: ['id'],
								returning: ['id'],
								where: any('token', ['warm']),
							},
						],
					]),
					cteQuery: { kind: 'cteQuery', ctes, query: readIds('written') },
				};
				const compiled = adapter.compile(bundle as never, {
					model: consumerModel.model,
				});
				expect({
					sql: compiled.sql,
					parameters: compiled.parameters,
				}).toStrictEqual({
					sql: entry.sql,
					parameters: [['warm']],
				});
				await expect(adapter.execute(compiled)).resolves.toEqual([{ id: 1 }]);
				expect(
					(await client.query('SELECT id, token FROM audit')).rows,
				).toEqual([{ id: 1, token: 'warm' }]);
			}
		} finally {
			await client.query('DROP TABLE IF EXISTS pg_temp.audit, pg_temp.seed');
			client.release();
		}
	});

	it('uses the final producer composite for a deferred scalar comparison (#1508)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TYPE pg_temp.pm_blue AS (a int4, b numeric);
				CREATE TYPE pg_temp.pm_red AS (a int4, b numeric(3,0));
				CREATE TEMP TABLE seed (id int4, pair pg_temp.pm_blue);
				CREATE TEMP TABLE red_seed (id int4, pair pg_temp.pm_red);
				CREATE TEMP TABLE audit (id int4 PRIMARY KEY, pair pg_temp.pm_blue);
				CREATE TEMP TABLE audit_red (id int4 PRIMARY KEY, pair pg_temp.pm_red);
				INSERT INTO seed VALUES (1, ROW(7, 1.4)::pg_temp.pm_blue);
				INSERT INTO red_seed VALUES (2, ROW(7, 1)::pg_temp.pm_red);
			`);
			const id = { type: 'integer', primaryKey: true } as const;
			const bluePair = {
				type: 'text',
				dbType: 'pg_temp.pm_blue',
				dbTypeKind: 'composite',
			} as const;
			const redPair = {
				type: 'text',
				dbType: 'pg_temp.pm_red',
				dbTypeKind: 'composite',
			} as const;
			const blue = createOrm({
				schema: schema({ seed: { id, pair: bluePair } }),
				adapter: createPgCompileOnlyAdapter(),
			});
			const red = createOrm({
				schema: schema({ red_seed: { id, pair: redPair } }),
				adapter: createPgCompileOnlyAdapter(),
			});
			const consumerModel = schema({
				seed: { id, pair: redPair },
				red_seed: { id, pair: redPair },
				audit: { id, pair: bluePair },
				audit_red: { id, pair: redPair },
			});
			const source = blue
				.select('seed')
				.columns([exprRef('id').as('id'), exprRef('pair').as('pair')])
				.asExpr('read').intent;
			const redSource = red
				.select('red_seed')
				.columns([exprRef('id').as('id'), exprRef('pair').as('pair')])
				.asExpr('read').intent;
			if (source.kind !== 'subquery' || redSource.kind !== 'subquery')
				throw new Error('Expected issued reads');
			const readIds = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id'] },
			});
			const cases = [
				{
					target: 'audit',
					producer: source.query,
					expectedId: 1,
					sql: 'WITH RECURSIVE written AS (INSERT INTO audit (id, pair) SELECT later.id AS id, later.pair AS pair FROM later WHERE later.pair = CAST($1 AS pg_temp.pm_blue) RETURNING audit.id AS id), later AS (SELECT id AS id, pair AS pair FROM seed), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT written.id FROM written',
					stored: [{ id: 1, pair: '(7,1.4)' }],
				},
				{
					target: 'audit_red',
					producer: redSource.query,
					expectedId: 2,
					sql: 'WITH RECURSIVE written AS (INSERT INTO audit_red (id, pair) SELECT later.id AS id, later.pair AS pair FROM later WHERE later.pair = CAST($1 AS pg_temp.pm_red) RETURNING audit_red.id AS id), later AS (SELECT id AS id, pair AS pair FROM red_seed), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT written.id FROM written',
					stored: [{ id: 2, pair: '(7,1)' }],
				},
			] as const;
			const adapter = createPgAdapter(client, { borrowedClient: true });
			for (const entry of cases) {
				const bundle = {
					bindings: new Map([
						['written', readIds(entry.target)],
						['later', entry.producer],
					]),
					mutationBindings: new Map([
						[
							'written',
							{
								type: 'insert_from',
								table: entry.target,
								source: 'later',
								columns: ['id', 'pair'],
								returning: ['id'],
								where: eq('pair', '(7,1.4)'),
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'walk',
								base: readIds('seed'),
								step: readIds('walk'),
								unionAll: false,
							},
						],
						query: readIds('written'),
					},
				};
				const compiled = adapter.compile(bundle as never, {
					model: consumerModel.model,
				});
				expect({
					sql: compiled.sql,
					parameters: compiled.parameters,
				}).toStrictEqual({
					sql: entry.sql,
					parameters: ['(7,1.4)'],
				});
				await expect(adapter.execute(compiled)).resolves.toEqual([
					{ id: entry.expectedId },
				]);
				expect(
					(
						await client.query(
							`SELECT id, pair::text AS pair FROM ${entry.target}`,
						)
					).rows,
				).toEqual(entry.stored);
			}
			await client.query('TRUNCATE audit');
			const walkRelay = createOrm({
				schema: schema({ walk: { id, pair: redPair } }),
				adapter: createPgCompileOnlyAdapter(),
			})
				.select('walk')
				.columns([exprRef('id').as('id'), exprRef('pair').as('pair')])
				.asExpr('read').intent;
			if (walkRelay.kind !== 'subquery')
				throw new Error('Expected issued walk read');
			const walkRead = walkRelay.query;
			const recursiveBundle = {
				bindings: new Map([
					['written', readIds('audit')],
					['later', walkRead],
				]),
				mutationBindings: new Map([
					[
						'written',
						{
							type: 'insert_from',
							table: 'audit',
							source: 'later',
							columns: ['id', 'pair'],
							returning: ['id'],
							where: eq('pair', '(7,1.4)'),
						},
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'walk',
							base: source.query,
							step: source.query,
							unionAll: false,
						},
					],
					query: readIds('written'),
				},
			};
			const recursiveModel = schema({
				seed: { id, pair: bluePair },
				red_seed: { id, pair: redPair },
				walk: { id, pair: redPair },
				audit: { id, pair: bluePair },
			});
			const recursive = adapter.compile(recursiveBundle as never, {
				model: recursiveModel.model,
			});
			expect({
				sql: recursive.sql,
				parameters: recursive.parameters,
			}).toStrictEqual({
				sql: 'WITH RECURSIVE written AS (INSERT INTO audit (id, pair) SELECT later.id AS id, later.pair AS pair FROM later WHERE later.pair = CAST($1 AS pg_temp.pm_blue) RETURNING audit.id AS id), later AS (SELECT id AS id, pair AS pair FROM walk), walk AS (SELECT id AS id, pair AS pair FROM seed UNION SELECT id AS id, pair AS pair FROM seed) SELECT written.id FROM written',
				parameters: ['(7,1.4)'],
			});
			await expect(adapter.execute(recursive)).resolves.toEqual([{ id: 1 }]);
			expect(
				(await client.query('SELECT id, pair::text AS pair FROM audit')).rows,
			).toEqual([{ id: 1, pair: '(7,1.4)' }]);
		} finally {
			await client.query(
				'DROP TABLE IF EXISTS pg_temp.audit_red, pg_temp.audit, pg_temp.red_seed, pg_temp.seed; DROP TYPE IF EXISTS pg_temp.pm_blue, pg_temp.pm_red',
			);
			client.release();
		}
	});

	it('refuses an inferred write with an unnamed source position before inserting (#1525)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE users (id int4 PRIMARY KEY, name text);
				CREATE TEMP TABLE sink (id int4 PRIMARY KEY, lower text);
				INSERT INTO users VALUES (1, 'ADA');
			`);
			const model = schema({
				users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
				sink: { id: { type: 'integer', primaryKey: true }, lower: 'text' },
			}).model;
			const adapter = createPgAdapter(client, { borrowedClient: true });
			let refusal: unknown;
			try {
				const compiled = adapter.compileInsertFrom(
					{
						type: 'insert_from',
						table: 'sink',
						source: 'b',
						sourceQuery: {
							type: 'select',
							from: 'users',
							select: {
								type: 'expressions',
								columns: [
									{ kind: 'column', column: 'id' },
									{ kind: 'function', name: 'lower', args: ['name'] },
								],
							},
						},
					} as never,
					{ model },
				);
				await adapter.execute(compiled);
			} catch (error) {
				refusal = error;
			}
			expect((await client.query('SELECT id, lower FROM sink')).rows).toEqual(
				[],
			);
			expect(String(refusal)).toMatch(/unnamed.*alias/i);
		} finally {
			await client.query('DROP TABLE IF EXISTS pg_temp.sink, pg_temp.users');
			client.release();
		}
	});

	it('refuses inferred write columns from an open physical star (#1525)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE users (id int4 PRIMARY KEY, name text, extra text);
				CREATE TEMP TABLE sink (id int4 PRIMARY KEY, name text, extra text);
				INSERT INTO users VALUES (1, 'ADA', 'server-extra');
			`);
			const model = schema({
				users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
				sink: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			}).model;
			const adapter = createPgAdapter(client, { borrowedClient: true });
			let refusal: unknown;
			try {
				const compiled = adapter.compileInsertFrom(
					{
						type: 'insert_from',
						table: 'sink',
						source: 'b',
						sourceQuery: {
							type: 'select',
							from: 'users',
							select: { type: 'all' },
						},
					} as never,
					{ model },
				);
				await adapter.execute(compiled);
			} catch (error) {
				refusal = error;
			}
			expect(
				(await client.query('SELECT id, name, extra FROM sink')).rows,
			).toEqual([]);
			expect(String(refusal)).toMatch(
				/open.*star|star.*open|complete.*source/i,
			);
		} finally {
			await client.query('DROP TABLE IF EXISTS pg_temp.sink, pg_temp.users');
			client.release();
		}
	});

	it('guards array null cells through a merged local array family (#1458)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_ta (id int4, tags text[], reserve text[]);
				CREATE TEMP TABLE p03_tb (id int4, tags text[], reserve text[]);
				INSERT INTO p03_ta VALUES (1, ARRAY['blue', NULL], NULL);
				INSERT INTO p03_tb VALUES (2, NULL, NULL);
			`);
			const cols = {
				id,
				tags: { type: 'text', dbType: 'TEXT[]' },
				reserve: { type: 'text', dbType: 'text[]' },
			} as const;
			const definition = schema({ p03_ta: cols, p03_tb: cols, merged: cols });
			const issuer = createOrm({
				schema: definition,
				adapter: createPgCompileOnlyAdapter(),
			});
			const read = (table: 'p03_ta' | 'p03_tb') => {
				const issued = issuer
					.select(table)
					.columns(['id', 'tags', 'reserve'])
					.asExpr('read').intent;
				if (issued.kind !== 'subquery') throw new Error('Expected a subquery');
				return issued.query;
			};
			const parsed = compileNql(
				'merged | select id, coalesce(tags, reserve, :fallback) as v | order by id',
				definition.model,
				undefined,
				{ params: { fallback: ['fallback', null] } },
			);
			if (!parsed.success || parsed.ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const compiled = adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'merged',
								base: read('p03_ta'),
								step: read('p03_tb'),
								unionAll: true,
							},
						],
						query: parsed.ast.query,
					},
				},
				{ model: definition.model },
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				"WITH RECURSIVE merged AS (SELECT p03_ta.id, p03_ta.tags, p03_ta.reserve FROM p03_ta UNION ALL SELECT p03_tb.id, p03_tb.tags, p03_tb.reserve FROM p03_tb) SELECT merged.id, (SELECT __dbsp_array_result.value FROM (SELECT COALESCE(merged.tags, merged.reserve, $1) AS value) AS __dbsp_array_result WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS v FROM merged ORDER BY merged.id ASC",
				[['fallback', null]],
			]);
			await client.query('SET array_nulls=on');
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ id: 1, v: ['blue', null] },
				{ id: 2, v: ['fallback', null] },
			]);
			await client.query('DELETE FROM p03_tb; SET array_nulls=off');
			await expect(adapter.execute(compiled)).rejects.toMatchObject({
				code: '22P02',
			});
			const predicate = compileNql(
				'merged | where tags = :expected | select id',
				definition.model,
				undefined,
				{ params: { expected: ['blue', null] } },
			);
			if (!predicate.success || predicate.ast?.query === undefined)
				throw new Error(JSON.stringify(predicate.errors));
			const conditioned = adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'merged',
								base: read('p03_ta'),
								step: read('p03_tb'),
								unionAll: true,
							},
						],
						query: predicate.ast.query,
					},
				},
				{ model: definition.model },
			);
			expect([conditioned.sql, conditioned.parameters]).toStrictEqual([
				"WITH RECURSIVE merged AS (SELECT p03_ta.id, p03_ta.tags, p03_ta.reserve FROM p03_ta UNION ALL SELECT p03_tb.id, p03_tb.tags, p03_tb.reserve FROM p03_tb) SELECT merged.id FROM merged WHERE CASE WHEN COALESCE(merged.tags, $1) IS NULL OR CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN merged.tags = $1 ELSE NULL END",
				[['blue', null]],
			]);
			await expect(adapter.execute(conditioned)).rejects.toMatchObject({
				code: '22P02',
			});
			await client.query('SET array_nulls=on');
			await expect(adapter.execute(conditioned)).resolves.toStrictEqual([
				{ id: 1 },
			]);
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});

	async function setupCaseArrayMerge(client: PoolClient) {
		await client.query(`
				CREATE TEMP TABLE p03_case_a (id int4, tags text[]);
				CREATE TEMP TABLE p03_case_b (id int4, tags text[]);
				INSERT INTO p03_case_a VALUES (1, NULL);
			`);
		const first = { id, tags: { type: 'text', dbType: 'TEXT[]' } } as const;
		const second = { id, tags: { type: 'text', dbType: 'text[]' } } as const;
		const definition = schema({
			p03_case_a: first,
			p03_case_b: second,
			merged: first,
		});
		const issuer = createOrm({
			schema: definition,
			adapter: createPgCompileOnlyAdapter(),
		});
		const read = (table: 'p03_case_a' | 'p03_case_b') => {
			const issued = issuer
				.select(table)
				.columns(['id', 'tags'])
				.asExpr('read').intent;
			if (issued.kind !== 'subquery') throw new Error('Expected a subquery');
			return issued.query;
		};
		const adapter = createPgAdapter(client, { borrowedClient: true });
		const compile = (source: string) => {
			const parsed = compileNql(source, definition.model, undefined, {
				params: { fallback: ['fallback', null] },
			});
			if (!parsed.success || parsed.ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			return adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'merged',
								base: read('p03_case_a'),
								step: read('p03_case_b'),
								unionAll: true,
							},
						],
						query: parsed.ast.query,
					},
				},
				{ model: definition.model },
			);
		};
		const unionSql =
			'WITH RECURSIVE merged AS (SELECT p03_case_a.id, p03_case_a.tags FROM p03_case_a UNION ALL SELECT p03_case_b.id, p03_case_b.tags FROM p03_case_b)';
		return { adapter, compile, unionSql };
	}

	it('guards CASE and window defaults after a local array merge (#1537, #1551)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			const { adapter, compile, unionSql } = await setupCaseArrayMerge(client);
			for (const [source, parameters, sql] of [
				[
					'merged | select case when id = 0 then tags else :fallback end as v',
					[0, ['fallback', null]],
					`${unionSql} SELECT (SELECT __dbsp_array_result.value FROM (SELECT CASE WHEN merged.id = $1 THEN merged.tags ELSE $2 END AS value) AS __dbsp_array_result WHERE CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('case: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS v FROM merged`,
				],
				[
					'merged | select lag(tags, 1, :fallback) over (order by id) as v',
					[1, ['fallback', null]],
					`${unionSql} SELECT CASE WHEN COALESCE(merged.tags, $2) IS NULL OR CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('lag: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN lag(merged.tags, $1, $2) OVER (ORDER BY merged.id ASC) ELSE NULL END AS v FROM merged`,
				],
				[
					'merged | select lead(tags, 1, :fallback) over (order by id) as v',
					[1, ['fallback', null]],
					`${unionSql} SELECT CASE WHEN COALESCE(merged.tags, $2) IS NULL OR CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('lead: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN lead(merged.tags, $1, $2) OVER (ORDER BY merged.id ASC) ELSE NULL END AS v FROM merged`,
				],
			] as const) {
				const compiled = compile(source);
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					sql,
					parameters,
				]);
				await client.query('SET array_nulls=on');
				await expect(adapter.execute(compiled)).resolves.toStrictEqual([
					{ v: ['fallback', null] },
				]);
				await client.query('SET array_nulls=off');
				await expect(adapter.execute(compiled)).rejects.toMatchObject({
					code: '22P02',
				});
			}
			const nested = compile(
				'merged | select coalesce(case when id = 0 then tags else :fallback end, tags) as v',
			);
			expect([nested.sql, nested.parameters]).toStrictEqual([
				"WITH RECURSIVE merged AS (SELECT p03_case_a.id, p03_case_a.tags FROM p03_case_a UNION ALL SELECT p03_case_b.id, p03_case_b.tags FROM p03_case_b) SELECT COALESCE(CASE WHEN merged.id = $1 THEN merged.tags ELSE CASE WHEN COALESCE(merged.tags, $2) IS NULL OR CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('case: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $2 ELSE NULL END END, merged.tags) AS v FROM merged",
				[0, ['fallback', null]],
			]);
			await client.query('SET array_nulls=on');
			await expect(adapter.execute(nested)).resolves.toStrictEqual([
				{ v: ['fallback', null] },
			]);
			await client.query('SET array_nulls=off');
			await expect(adapter.execute(nested)).rejects.toMatchObject({
				code: '22P02',
			});
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});

	it('keeps an unused local CASE array fallback lazy (#1557)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			const { adapter, compile } = await setupCaseArrayMerge(client);
			await client.query("INSERT INTO p03_case_a VALUES (2, ARRAY['blue'])");
			const unused = compile(
				'merged | where id = 2 | select coalesce(case when id = 2 then tags else :fallback end, tags) as v',
			);
			expect([unused.sql, unused.parameters]).toStrictEqual([
				"WITH RECURSIVE merged AS (SELECT p03_case_a.id, p03_case_a.tags FROM p03_case_a UNION ALL SELECT p03_case_b.id, p03_case_b.tags FROM p03_case_b) SELECT COALESCE(CASE WHEN merged.id = $1 THEN merged.tags ELSE CASE WHEN COALESCE(merged.tags, $2) IS NULL OR CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('case: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $2 ELSE NULL END END, merged.tags) AS v FROM merged WHERE merged.id = $3",
				[2, ['fallback', null], 2],
			]);
			await client.query('SET array_nulls=off');
			await expect(adapter.execute(unused)).resolves.toStrictEqual([
				{ v: ['blue'] },
			]);
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});

	it('leaves mixed CASE array target types to PostgreSQL (#1556)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_mixed_case (id int4, v int4[], w numeric[]);
				INSERT INTO p03_mixed_case VALUES (2, ARRAY[1], ARRAY[2147483648::numeric]);
			`);
			const definition = schema({
				p03_mixed_case: {
					id: { type: 'integer', primaryKey: true },
					v: { type: 'integer', dbType: 'int4[]' },
					w: { type: 'decimal', dbType: 'numeric[]' },
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			const expression = caseWhen(eq('id', 1), cast(exprRef('v'), 'int4[]'))
				.else(cast(exprRef('w'), 'numeric[]'))
				.as('a_tags');
			const read = orm
				.withCte('selected')
				.as(
					orm
						.select('p03_mixed_case')
						.columns([expression, fn('cardinality', exprRef('v'))]),
				)
				.query((query) =>
					query
						.select('selected')
						.columns(['a_tags'])
						.where(eq('a_tags', param(['2147483648', null]))),
				);
			expect([read.dump().sql, read.dump().params]).toStrictEqual([
				"WITH selected AS (SELECT CASE WHEN p03_mixed_case.id = $1 THEN CAST(v AS int4[]) ELSE CAST(w AS numeric[]) END AS a_tags, cardinality(v) FROM p03_mixed_case) SELECT selected.a_tags FROM selected WHERE CASE WHEN COALESCE(selected.a_tags, $2) IS NULL OR CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN selected.a_tags = $2 ELSE NULL END",
				[1, ['2147483648', null]],
			]);
			await expect(read.all()).resolves.toStrictEqual([]);
		} finally {
			client.release(true);
		}
	});

	it('keeps an unused fallback lazy for an exact local array type', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(
				"CREATE TEMP TABLE p03_exact_array (id int4, tags text[]); INSERT INTO p03_exact_array VALUES (1, ARRAY['blue'])",
			);
			const definition = schema({
				p03_exact_array: { id, tags: { type: 'text', dbType: 'text[]' } },
				selected: { id, tags: { type: 'text', dbType: 'text[]' } },
			});
			const issuer = createOrm({
				schema: definition,
				adapter: createPgCompileOnlyAdapter(),
			});
			const source = issuer
				.select('p03_exact_array')
				.columns(['id', 'tags'])
				.asExpr('read').intent;
			if (source.kind !== 'subquery') throw new Error('Expected a subquery');
			const parsed = compileNql(
				'selected | select coalesce(tags, :fallback) as v',
				definition.model,
				undefined,
				{ params: { fallback: ['fallback', null] } },
			);
			if (!parsed.success || parsed.ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const compiled = adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{ kind: 'simpleCte', name: 'selected', query: source.query },
						],
						query: parsed.ast.query,
					},
				},
				{ model: definition.model },
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				"WITH selected AS (SELECT p03_exact_array.id, p03_exact_array.tags FROM p03_exact_array) SELECT COALESCE(selected.tags, CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) AS v FROM selected",
				[['fallback', null]],
			]);
			await client.query('SET array_nulls=off');
			expect(await adapter.execute(compiled)).toStrictEqual([{ v: ['blue'] }]);
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});

	it('preserves array-family provenance through a direct local relay (#1544)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_relay_a (id int4, tags text[]);
				CREATE TEMP TABLE p03_relay_b (id int4, tags text[]);
				INSERT INTO p03_relay_a VALUES (1, NULL);
			`);
			const upper = { id, tags: { type: 'text', dbType: 'TEXT[]' } } as const;
			const lower = { id, tags: { type: 'text', dbType: 'text[]' } } as const;
			const definition = schema({
				p03_relay_a: upper,
				p03_relay_b: lower,
				merged: upper,
				relayed: upper,
			});
			const issuer = createOrm({
				schema: definition,
				adapter: createPgCompileOnlyAdapter(),
			});
			const read = (table: 'p03_relay_a' | 'p03_relay_b') => {
				const issued = issuer
					.select(table)
					.columns(['id', 'tags'])
					.asExpr('read').intent;
				if (issued.kind !== 'subquery') throw new Error('Expected a subquery');
				return issued.query;
			};
			const parsed = compileNql(
				'relayed | select id, coalesce(tags, :fallback) as v',
				definition.model,
				undefined,
				{ params: { fallback: ['fallback', null] } },
			);
			if (!parsed.success || parsed.ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const compiled = adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'merged',
								base: read('p03_relay_a'),
								step: read('p03_relay_b'),
								unionAll: true,
							},
							{
								kind: 'simpleCte',
								name: 'relayed',
								query: {
									type: 'select',
									from: 'merged',
									select: { type: 'fields', fields: ['id', 'tags'] },
								},
							},
						],
						query: parsed.ast.query,
					},
				},
				{ model: definition.model },
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				"WITH RECURSIVE merged AS (SELECT p03_relay_a.id, p03_relay_a.tags FROM p03_relay_a UNION ALL SELECT p03_relay_b.id, p03_relay_b.tags FROM p03_relay_b), relayed AS (SELECT merged.id, merged.tags FROM merged) SELECT relayed.id, (SELECT __dbsp_array_result.value FROM (SELECT COALESCE(relayed.tags, $1) AS value) AS __dbsp_array_result WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS v FROM relayed",
				[['fallback', null]],
			]);
			await client.query('SET array_nulls=on');
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ id: 1, v: ['fallback', null] },
			]);
			await client.query('SET array_nulls=off');
			await expect(adapter.execute(compiled)).rejects.toMatchObject({
				code: '22P02',
			});
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});

	it('lets the complete COALESCE expression widen a local array parameter (#1539)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_narrow (id int4, reserve int2[], tags int2[]);
				CREATE TEMP TABLE p03_wide (id int4, reserve int2[], tags int4[]);
				INSERT INTO p03_narrow VALUES (1, NULL, NULL);
			`);
			const narrow = {
				id,
				reserve: { type: 'integer', dbType: 'int2[]' },
				tags: { type: 'integer', dbType: 'int2[]' },
			} as const;
			const wide = {
				id,
				reserve: { type: 'integer', dbType: 'int2[]' },
				tags: { type: 'integer', dbType: 'int4[]' },
			} as const;
			const definition = schema({
				p03_narrow: narrow,
				p03_wide: wide,
				merged: narrow,
			});
			const issuer = createOrm({
				schema: definition,
				adapter: createPgCompileOnlyAdapter(),
			});
			const read = (table: 'p03_narrow' | 'p03_wide') => {
				const issued = issuer
					.select(table)
					.columns(['id', 'reserve', 'tags'])
					.asExpr('read').intent;
				if (issued.kind !== 'subquery') throw new Error('Expected a subquery');
				return issued.query;
			};
			const parsed = compileNql(
				'merged | select id, coalesce(reserve, tags, :fallback) as v',
				definition.model,
				undefined,
				{ params: { fallback: [65536, null] } },
			);
			if (!parsed.success || parsed.ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const compiled = adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'merged',
								base: read('p03_narrow'),
								step: read('p03_wide'),
								unionAll: true,
							},
						],
						query: parsed.ast.query,
					},
				},
				{ model: definition.model },
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				"WITH RECURSIVE merged AS (SELECT p03_narrow.id, p03_narrow.reserve, p03_narrow.tags FROM p03_narrow UNION ALL SELECT p03_wide.id, p03_wide.reserve, p03_wide.tags FROM p03_wide) SELECT merged.id, (SELECT __dbsp_array_result.value FROM (SELECT COALESCE(merged.reserve, merged.tags, $1) AS value) AS __dbsp_array_result WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS v FROM merged",
				[[65536, null]],
			]);
			await client.query('SET array_nulls=on');
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ id: 1, v: [65536, null] },
			]);
			await client.query('SET array_nulls=off');
			await expect(adapter.execute(compiled)).rejects.toMatchObject({
				code: '22P02',
			});
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});

	it('carries a typed runtime array binding to its consumer (#1460)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			const definition = schema({
				merged: { id, tags: { type: 'text', dbType: 'text[]' } },
			});
			const parsed = compileNql(
				'merged | select id, coalesce(tags, :fallback) as v',
				definition.model,
				undefined,
				{ params: { fallback: ['fallback', null] } },
			);
			if (!parsed.success || parsed.ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const compiled = adapter.compile(
				{
					runtimeBindings: new Map([
						[
							'merged',
							{
								columns: ['id', 'tags'],
								rows: [{ id: 1, tags: null }],
								columnTypes: {
									id: {
										kind: 'column',
										type: 'integer',
										originalDbType: 'integer',
									},
									tags: {
										kind: 'column',
										type: 'text',
										originalDbType: 'text[]',
									},
								},
							},
						],
					]),
					query: parsed.ast.query,
				},
				{ model: definition.model },
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				"WITH merged(id, tags) AS (SELECT NULL::integer AS id, NULL::text[] AS tags WHERE false UNION ALL VALUES (CAST($1 AS integer), CAST($2 AS text[]))) SELECT merged.id, (SELECT __dbsp_array_result.value FROM (SELECT COALESCE(merged.tags, $3) AS value) AS __dbsp_array_result WHERE CASE WHEN NOT (($3)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($3)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS v FROM merged",
				[1, null, ['fallback', null]],
			]);
			await client.query('SET array_nulls=on');
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ id: 1, v: ['fallback', null] },
			]);
			await client.query('SET array_nulls=off');
			await expect(adapter.execute(compiled)).rejects.toMatchObject({
				code: '22P02',
			});
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});

	it('leaves positional array widening to PostgreSQL (#1462)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_small_arm (id int4, tags int2[]);
				CREATE TEMP TABLE p03_wide_arm (id int4, tags int4[]);
				INSERT INTO p03_small_arm VALUES (1, ARRAY[1, NULL]::int2[]), (2, NULL);
				INSERT INTO p03_wide_arm VALUES (3, ARRAY[65536]);
			`);
			const definition = schema({
				p03_small_arm: { id, tags: { type: 'integer', dbType: 'int2[]' } },
				p03_wide_arm: { id, tags: { type: 'integer', dbType: 'int4[]' } },
				merged: { id, tags: { type: 'integer', dbType: 'int2[]' } },
			});
			const issuer = createOrm({
				schema: definition,
				adapter: createPgCompileOnlyAdapter(),
			});
			const base = issuer
				.select('p03_small_arm')
				.columns(['id', 'tags'])
				.asExpr('read').intent;
			const step = issuer
				.select('p03_wide_arm')
				.columns(['id', fn('array_append', exprRef('tags'), 100).as('tags')])
				.asExpr('read').intent;
			if (base.kind !== 'subquery' || step.kind !== 'subquery')
				throw new Error('Expected subqueries');
			const parsed = compileNql(
				'merged | select id, coalesce(tags, :fallback) as v | order by id',
				definition.model,
				undefined,
				{ params: { fallback: [65536, null] } },
			);
			if (!parsed.success || parsed.ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const compiled = adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'merged',
								base: base.query,
								step: step.query,
								unionAll: true,
							},
						],
						query: parsed.ast.query,
					},
				},
				{ model: definition.model },
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH RECURSIVE merged AS (SELECT p03_small_arm.id, p03_small_arm.tags FROM p03_small_arm UNION ALL SELECT p03_wide_arm.id, array_append(tags, 100) AS tags FROM p03_wide_arm) SELECT merged.id, COALESCE(merged.tags, $1) AS v FROM merged ORDER BY merged.id ASC',
				[[65536, null]],
			]);
			await client.query('SET array_nulls=on');
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ id: 1, v: [1, null] },
				{ id: 2, v: [65536, null] },
				{ id: 3, v: [65536, 100] },
			]);
			await client.query('SET array_nulls=off');
			await expect(adapter.execute(compiled)).rejects.toMatchObject({
				code: '22P02',
			});
		} finally {
			await client.query('RESET array_nulls');
			client.release(true);
		}
	});
});

describe('known native array parameters (#1338)', () => {
	// The public row type remains scalar; these tests exercise explicit database array types.
	const nativeArray = (value: unknown[]): string => value as unknown as string;
	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'discards an abandoned guard observation after a failed compile with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`SET plan_cache_mode = ${plan}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
					model: arraySchema.model,
				});
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					const source = ['a', null] as (string | null)[];
					const first = {
						kind: 'cast' as const,
						typeName: 'text[]',
						expr: { kind: 'param' as const, value: source },
					};
					expect(() =>
						adapter.compileSelectExpression({
							kind: 'array',
							elements: [
								first,
								{
									kind: 'cast',
									typeName: 123,
									expr: { kind: 'param', value: 1 },
								},
							],
						} as never),
					).toThrow('cast(): typeName must be a plain string, got number.');
					source[1] = 'b';
					const compiled = adapter.compileSelectExpression(first);
					expect([compiled.sql, compiled.parameters]).toStrictEqual([
						'SELECT CAST($1 AS text[])',
						[['a', 'b']],
					]);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ text: ['a', 'b'] },
					]);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ text: ['a', 'b'] },
					]);
				}
			} finally {
				await client.query('RESET array_nulls; RESET plan_cache_mode');
				client.release();
			}
		},
	);
	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps scalar expression comparisons outside the array guard with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					`CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags text[]); INSERT INTO array_parameter_1338 VALUES (1, '{"a",NULL}', ARRAY['old','saved'])`,
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: schema({
						array_parameter_1338: {
							id: { type: 'integer', primaryKey: true },
							label: { type: 'text', dbType: 'text' },
							tags: { type: 'text', dbType: 'text[]' },
						},
					}),
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const read = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(exprRef('label').eq(param(['a', null])));
				expect([read.dump().sql, read.dump().params]).toStrictEqual([
					'SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.label = $1',
					[['a', null]],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					expect(await read.all()).toStrictEqual([{ id: 1 }]);
					expect(await read.all()).toStrictEqual([{ id: 1 }]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);
	it('keeps the NQL ARRAY constructor syntax bound tracked in #1398', () => {
		const result = compileNql(
			'array_parameter_1338 | select ARRAY[tags,tags] as nested',
			arraySchema.model,
		);
		expect(result.success).toBe(false);
		expect(result.ast).toBeUndefined();
		expect(result.errors).toMatchObject([
			{ code: 'ERR-PARSE-001' },
			{ code: 'ERR-PARSE-001' },
			{ code: 'ERR-PARSE-001' },
		]);
	});
	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps physical text array authority under a shadowing search path with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			const physical = 'array_guard_1338_builtin_target';
			const shadow = 'array_guard_1338_builtin_shadow';
			try {
				await client.query(
					`CREATE SCHEMA ${physical}; CREATE SCHEMA ${shadow}; CREATE TYPE ${shadow}.text AS ENUM ('wrong'); CREATE TABLE ${physical}.records (id integer PRIMARY KEY, tags pg_catalog.text[]); INSERT INTO ${physical}.records VALUES (1, ARRAY['old','keep']); SET search_path TO ${shadow}, pg_catalog`,
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					records: {
						id: { type: 'integer', primaryKey: true },
						tags: { type: 'text', dbType: 'text[]' },
					},
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						model: model.model,
						schemaName: physical,
						preparedStatements: true,
					}),
				}).withSchema(physical);
				const stored = () =>
					client.query(
						`SELECT tags::pg_catalog.text AS text, tags[2] IS NULL AS is_null FROM ${physical}.records WHERE id = 1`,
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					const write = db
						.update('records')
						.where(eq('id', 1))
						.set({ tags: nativeArray(['a', null]) });
					expect([write.dump().sql, write.dump().params]).toStrictEqual([
						`UPDATE ${physical}.records SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::${physical}.records).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE records.id = $2`,
						[['a', null], 1],
					]);
					if (setting === 'off') {
						await expect(write.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						expect((await stored()).rows).toStrictEqual([
							{ text: '{old,keep}', is_null: false },
						]);
					} else {
						await write.execute();
						expect((await stored()).rows).toStrictEqual([
							{ text: '{a,NULL}', is_null: true },
						]);
					}
				}
			} finally {
				await client.query(
					`RESET array_nulls; RESET plan_cache_mode; RESET search_path; DROP SCHEMA IF EXISTS ${physical} CASCADE; DROP SCHEMA IF EXISTS ${shadow} CASCADE`,
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps unqualified assignment behavior when a row type is shadowed with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			const suffix = plan === 'force_generic_plan' ? 'generic' : 'custom';
			const typeSchema = `array_guard_1338_type_${suffix}`;
			const tableSchema = `array_guard_1338_table_${suffix}`;
			try {
				await client.query(
					`CREATE SCHEMA ${typeSchema}; CREATE SCHEMA ${tableSchema}; CREATE DOMAIN ${typeSchema}.items AS text; CREATE TABLE ${tableSchema}.items (id integer PRIMARY KEY, tags text[]); INSERT INTO ${tableSchema}.items VALUES (1, ARRAY['old','keep']); SET search_path TO ${typeSchema}, ${tableSchema}, pg_catalog`,
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					items: {
						id: { type: 'integer', primaryKey: true },
						tags: { type: 'text', dbType: 'text[]' },
					},
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						model: model.model,
						preparedStatements: true,
					}),
				});
				const stored = () =>
					client.query(
						`SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM ${tableSchema}.items WHERE id = 1`,
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					const write = db
						.update('items')
						.where(eq('id', 1))
						.set({ tags: nativeArray(['a', null]) });
					expect([write.dump().sql, write.dump().params]).toStrictEqual([
						'UPDATE items SET tags = $1 WHERE items.id = $2',
						[['a', null], 1],
					]);
					await write.execute();
					expect((await stored()).rows).toStrictEqual([
						setting === 'off'
							? { text: '{a,"NULL"}', is_null: false }
							: { text: '{a,NULL}', is_null: true },
					]);
				}
			} finally {
				await client.query(
					`RESET array_nulls; RESET plan_cache_mode; RESET search_path; DROP SCHEMA IF EXISTS ${typeSchema} CASCADE; DROP SCHEMA IF EXISTS ${tableSchema} CASCADE`,
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps introspected public array identity under a shadowing search path with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			const suffix = plan === 'force_generic_plan' ? 'generic' : 'custom';
			const type = `array_guard_1338_color_${suffix}`;
			const table = `array_guard_1338_public_${suffix}`;
			const shadow = `array_guard_1338_public_shadow_${suffix}`;
			try {
				await client.query(
					`CREATE SCHEMA ${shadow}; CREATE TYPE public.${type} AS ENUM ('red','blue'); CREATE TYPE ${shadow}.${type} AS ENUM ('wrong'); CREATE TABLE public.${table} (id integer PRIMARY KEY, tags public.${type}[]); INSERT INTO public.${table} VALUES (1, ARRAY['red','blue']::public.${type}[]); SET search_path TO ${shadow}, pg_catalog`,
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const model = await adapter.introspect({
					schema: 'public',
					include: [table],
				});
				const db = createOrm({ model, adapter }).withSchema('public');
				const stored = () =>
					client.query(
						`SELECT tags::pg_catalog.text AS text, tags[2] IS NULL AS is_null FROM public.${table} WHERE id = 1`,
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					const write = db
						.update(table as never)
						.where(eq('id', 1))
						.set({ tags: nativeArray(['red', null]) } as never);
					expect([write.dump().sql, write.dump().params]).toStrictEqual([
						`UPDATE public.${table} SET tags = CASE WHEN CASE WHEN NOT ((CAST($1 AS "public".${type}[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS "public".${type}[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS "public".${type}[]) ELSE NULL END WHERE ${table}.id = $2`,
						[['red', null], 1],
					]);
					if (setting === 'off') {
						await expect(write.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						expect((await stored()).rows).toStrictEqual([
							{ text: '{red,blue}', is_null: false },
						]);
					} else {
						await write.execute();
						expect((await stored()).rows).toStrictEqual([
							{ text: '{red,NULL}', is_null: true },
						]);
					}
				}
			} finally {
				await client.query(
					`RESET array_nulls; RESET plan_cache_mode; RESET search_path; DROP TABLE IF EXISTS public.${table}; DROP TYPE IF EXISTS public.${type}; DROP SCHEMA IF EXISTS ${shadow} CASCADE`,
				);
				client.release();
			}
		},
	);
	it('uses the physical array type when search_path shadows a shape-only enum', async () => {
		const client = await (await getTestPool()).connect();
		const physical = 'array_guard_1338_physical';
		const shadow = 'array_guard_1338_shadow';
		const writer = 'array_guard_1338_writer';
		try {
			await client.query(
				`CREATE SCHEMA ${physical}; CREATE SCHEMA ${shadow}; CREATE TYPE ${physical}.color AS ENUM ('red','blue'); CREATE TYPE ${shadow}.color AS ENUM ('wrong'); CREATE TYPE ${shadow}.text AS ENUM ('wrong'); CREATE TABLE ${physical}.records (id integer PRIMARY KEY, tags ${physical}.color[], native pg_catalog.text[]); INSERT INTO ${physical}.records VALUES (1, ARRAY['red','blue']::${physical}.color[], ARRAY['red','blue']); SET search_path TO ${shadow}, pg_catalog`,
			);
			const model = schema({
				records: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: 'color[]' },
					native: { type: 'text', dbType: 'pg_catalog.text[]' },
				},
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					model: model.model,
					schemaName: physical,
				}),
			}).withSchema(physical);
			const stored = () =>
				client.query(
					`SELECT array_to_json(tags)::pg_catalog.text AS text, tags[2] IS NULL AS is_null, native::pg_catalog.text AS native, native[2] IS NULL AS native_null FROM ${physical}.records WHERE id = 1`,
				);
			const namesake = db.nql`records | select id, id as tags | bind records
update records set tags = ${nativeArray(['red', null])} where id = 1 | select id, tags`;
			const namesakeDump = namesake.dump();
			expect([namesakeDump.sql, namesakeDump.params]).toStrictEqual([
				`WITH records AS (SELECT records.id, records.id AS tags FROM ${physical}.records) UPDATE ${physical}.records SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::${physical}.records).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE records.id = $2 RETURNING records.id AS id, records.tags AS tags`,
				[['red', null], 1],
			]);
			for (const setting of ['on', 'off'] as const) {
				await client.query(`SET array_nulls = ${setting}`);
				if (setting === 'off') {
					await expect(namesake.all()).rejects.toMatchObject({ code: '22P02' });
					expect((await stored()).rows[0]).toMatchObject({
						text: '["red","blue"]',
						is_null: false,
					});
				} else {
					await namesake.all();
					expect((await stored()).rows[0]).toMatchObject({
						text: '["red",null]',
						is_null: true,
					});
					await client.query(
						`UPDATE ${physical}.records SET tags = ARRAY['red','blue']::${physical}.color[] WHERE id = 1`,
					);
				}
				const update = db
					.update('records')
					.where(eq('id', 1))
					.set({ tags: nativeArray(['red', null]) });
				const nativeUpdate = db
					.update('records')
					.where(eq('id', 1))
					.set({ native: nativeArray(['red', null]) });
				expect([update.dump().sql, update.dump().params]).toStrictEqual([
					`UPDATE ${physical}.records SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::${physical}.records).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE records.id = $2`,
					[['red', null], 1],
				]);
				expect([
					nativeUpdate.dump().sql,
					nativeUpdate.dump().params,
				]).toStrictEqual([
					`UPDATE ${physical}.records SET native = CASE WHEN CASE WHEN NOT ((CAST($1 AS pg_catalog.text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS pg_catalog.text[]) ELSE NULL END WHERE records.id = $2`,
					[['red', null], 1],
				]);
				if (setting === 'off') {
					await expect(update.execute()).rejects.toMatchObject({
						code: '22P02',
					});
					await expect(nativeUpdate.execute()).rejects.toMatchObject({
						code: '22P02',
					});
					expect((await stored()).rows).toStrictEqual([
						{
							text: '["red","blue"]',
							is_null: false,
							native: '{red,blue}',
							native_null: false,
						},
					]);
				} else {
					await update.execute();
					await nativeUpdate.execute();
					expect((await stored()).rows).toStrictEqual([
						{
							text: '["red",null]',
							is_null: true,
							native: '{red,NULL}',
							native_null: true,
						},
					]);
					await client.query(
						`UPDATE ${physical}.records SET tags = ARRAY['red','blue']::${physical}.color[] WHERE id = 1`,
					);
					await client.query(
						`UPDATE ${physical}.records SET native = ARRAY['red','blue'] WHERE id = 1`,
					);
				}
			}
			await client.query(
				`CREATE ROLE ${writer}; GRANT USAGE ON SCHEMA ${physical} TO ${writer}; GRANT UPDATE(tags), SELECT(id) ON ${physical}.records TO ${writer}; SET ROLE ${writer}; SET array_nulls = on`,
			);
			await db
				.update('records')
				.where(eq('id', 1))
				.set({ tags: nativeArray(['red', null]) })
				.execute();
			await client.query('RESET ROLE');
			expect((await stored()).rows).toStrictEqual([
				{
					text: '["red",null]',
					is_null: true,
					native: '{red,blue}',
					native_null: false,
				},
			]);
		} finally {
			await client.query(
				`RESET ROLE; RESET array_nulls; RESET search_path; DROP SCHEMA IF EXISTS ${physical} CASCADE; DROP SCHEMA IF EXISTS ${shadow} CASCADE; DROP ROLE IF EXISTS ${writer}`,
			);
			client.release();
		}
	});

	const arraySchema = schema({
		array_parameter_1338: {
			id: { type: 'integer', primaryKey: true },
			label: 'text',
			tags: { type: 'text', dbType: 'text[]' },
		},
	});
	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps physical fixed-character array comparison typing with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					"CREATE TEMP TABLE array_parameter_1338_fixed (id integer PRIMARY KEY, fixed character(3)[]); INSERT INTO array_parameter_1338_fixed VALUES (1, ARRAY['a',NULL]::character(3)[]) ",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					array_parameter_1338_fixed: {
						id: { type: 'integer', primaryKey: true },
						fixed: { type: 'text', dbType: 'character(3)[]' },
					},
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const query = db
					.select('array_parameter_1338_fixed')
					.columns(['id'])
					.where(eq('fixed', param(['a', null])));
				expect([query.dump().sql, query.dump().params]).toStrictEqual([
					"SELECT array_parameter_1338_fixed.id FROM array_parameter_1338_fixed WHERE array_parameter_1338_fixed.fixed = CASE WHEN CASE WHEN NOT ((CAST($1 AS pg_catalog.bpchar[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.bpchar[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END",
					[['a', null]],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off')
						await expect(query.all()).rejects.toMatchObject({ code: '22P02' });
					else expect(await query.all()).toStrictEqual([{ id: 1 }]);
					expect(
						(
							await client.query(
								'SELECT fixed::text AS text, fixed[2] IS NULL AS is_null FROM array_parameter_1338_fixed',
							)
						).rows,
					).toStrictEqual([{ text: '{"a  ",NULL}', is_null: true }]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338_fixed',
				);
				client.release();
			}
		},
	);
	const anySql =
		"SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.label = ANY (COALESCE((WITH bound_array_type AS (SELECT array_parameter_1338.label = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('any: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))";
	const cteSql =
		"WITH src AS (SELECT t.label AS label FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS label WHERE CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest src: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t) SELECT src.* FROM src";
	const setSql =
		"UPDATE pg_temp.array_parameter_1338 SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE array_parameter_1338.id = $2";
	const inSql =
		"SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.label = ANY (COALESCE((WITH bound_array_type AS (SELECT array_parameter_1338.label = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('inArray: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL)) ORDER BY array_parameter_1338.id ASC";
	const notInSql =
		"SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE NOT (array_parameter_1338.label = ANY (COALESCE((WITH bound_array_type AS (SELECT array_parameter_1338.label = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('inArray: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))) ORDER BY array_parameter_1338.id ASC";

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards typed NQL IN and NOT IN arrays with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					"CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags text[]); INSERT INTO array_parameter_1338 VALUES (1,'a',ARRAY['old','saved']),(2,'NULL',ARRAY['old','saved'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const compile = (negated: boolean) => {
					const source = `array_parameter_1338 | where label ${negated ? 'not in' : 'in'} (:p) | select id`;
					const parsed = compileNql(source, arraySchema.model, undefined, {
						params: { p: ['a', null] },
					});
					if (!parsed.success || !parsed.ast)
						throw new Error(JSON.stringify(parsed.errors));
					return adapter.compile(parsed.ast, { model: arraySchema.model });
				};
				const included = compile(false);
				const excluded = compile(true);
				expect([included.sql, included.parameters]).toStrictEqual([
					"SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.label = ANY (COALESCE((WITH bound_array_type AS (SELECT array_parameter_1338.label = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('inArray: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))",
					[['a', null]],
				]);
				expect([excluded.sql, excluded.parameters]).toStrictEqual([
					"SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE NOT (array_parameter_1338.label = ANY (COALESCE((WITH bound_array_type AS (SELECT array_parameter_1338.label = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('inArray: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL)))",
					[['a', null]],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(adapter.execute(included)).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(adapter.execute(excluded)).rejects.toMatchObject({
							code: '22P02',
						});
					} else {
						expect(await adapter.execute(included)).toStrictEqual([{ id: 1 }]);
						expect(await adapter.execute(excluded)).toStrictEqual([]);
					}
				}
				expect(
					(
						await client.query(
							'SELECT id, label FROM array_parameter_1338 ORDER BY id',
						)
					).rows,
				).toStrictEqual([
					{ id: 1, label: 'a' },
					{ id: 2, label: 'NULL' },
				]);
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps implicit collection parameter types under %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			const scope =
				plan === 'force_generic_plan'
					? 'array_guard_1338_inferred_generic'
					: 'array_guard_1338_inferred_custom';
			try {
				await client.query(
					`CREATE SCHEMA ${scope}; CREATE TYPE ${scope}.label_enum AS ENUM ('a','NULL'); CREATE TABLE ${scope}.records (id integer PRIMARY KEY, label ${scope}.label_enum); INSERT INTO ${scope}.records VALUES (1,'a'),(2,'NULL')`,
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					records: {
						id: { type: 'integer', primaryKey: true },
						label: 'text',
					},
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				}).withSchema(scope);
				const query = db
					.select('records')
					.columns(['id'])
					.where(inArray('label', ['a', null]));
				const nested = db
					.select('records')
					.columns(['id'])
					.where(and(eq('id', 1), inArray('label', ['a', null])));
				expect([query.dump().sql, query.dump().params]).toStrictEqual([
					`SELECT records.id FROM ${scope}.records WHERE records.label = ANY (COALESCE((WITH bound_array_type AS (SELECT records.label = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('inArray: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))`,
					[['a', null]],
				]);
				expect([nested.dump().sql, nested.dump().params]).toStrictEqual([
					`SELECT records.id FROM ${scope}.records WHERE records.id = $1 AND records.label = ANY (COALESCE((WITH bound_array_type AS (SELECT records.label = ANY ($2)) SELECT $2 WHERE CASE WHEN NOT (($2)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('inArray: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($2)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))`,
					[1, ['a', null]],
				]);
				await client.query({
					name: `array_guard_1338_baseline_${plan}`,
					text: `SELECT id FROM ${scope}.records WHERE label = ANY ($1)`,
					values: [['a', null]],
				});
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(query.all()).rejects.toMatchObject({ code: '22P02' });
						await expect(query.all()).rejects.toMatchObject({ code: '22P02' });
						await expect(nested.all()).rejects.toMatchObject({ code: '22P02' });
					} else {
						expect(await query.all()).toStrictEqual([{ id: 1 }]);
						expect(await query.all()).toStrictEqual([{ id: 1 }]);
						expect(await nested.all()).toStrictEqual([{ id: 1 }]);
						const explained = await client.query({
							text: `EXPLAIN (ANALYZE, FORMAT JSON) ${query.dump().sql}`,
							values: [['a', null]],
						});
						const plan = JSON.stringify(explained.rows);
						expect(plan).not.toContain('bound_array_type');
						expect(plan).toContain('InitPlan');
						expect(plan).not.toContain('SubPlan');
					}
				}
				const prepared = await client.query(
					'SELECT name, parameter_types::text AS types FROM pg_prepared_statements WHERE statement = $1 OR name = $2 ORDER BY name',
					[query.dump().sql, `array_guard_1338_baseline_${plan}`],
				);
				expect(prepared.rows).toStrictEqual([
					{
						name: `array_guard_1338_baseline_${plan}`,
						types: `{${scope}.label_enum[]}`,
					},
					{
						name: expect.stringMatching(/^dbsp_ps_[0-9a-f]{32}$/),
						types: `{${scope}.label_enum[]}`,
					},
				]);
			} finally {
				await client.query(
					`RESET array_nulls; RESET plan_cache_mode; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps scalar-domain array parameters inferred by a comparison with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			const scope =
				plan === 'force_generic_plan'
					? 'array_guard_1338_domain_generic'
					: 'array_guard_1338_domain_custom';
			try {
				await client.query(
					`CREATE SCHEMA ${scope}; CREATE DOMAIN ${scope}.label_domain AS text CHECK (VALUE <> 'bad'); CREATE TABLE ${scope}.records (id integer PRIMARY KEY, label ${scope}.label_domain); INSERT INTO ${scope}.records VALUES (1,'a')`,
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					records: { id: { type: 'integer', primaryKey: true }, label: 'text' },
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				}).withSchema(scope);
				const accepted = db
					.select('records')
					.columns(['id'])
					.where(inArray('label', ['a', null]));
				const forbidden = db
					.select('records')
					.columns(['id'])
					.where(inArray('label', ['bad', null]));
				const expectedSql = `SELECT records.id FROM ${scope}.records WHERE records.label = ANY (COALESCE((WITH bound_array_type AS (SELECT records.label = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('inArray: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))`;
				expect([accepted.dump().sql, accepted.dump().params]).toStrictEqual([
					expectedSql,
					[['a', null]],
				]);
				expect([forbidden.dump().sql, forbidden.dump().params]).toStrictEqual([
					expectedSql,
					[['bad', null]],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off')
						await expect(accepted.all()).rejects.toMatchObject({
							code: '22P02',
						});
					else {
						expect(await accepted.all()).toStrictEqual([{ id: 1 }]);
						expect(await forbidden.all()).toStrictEqual([]);
					}
					expect(
						(
							await client.query(
								`SELECT label::text AS label FROM ${scope}.records`,
							)
						).rows,
					).toStrictEqual([{ label: 'a' }]);
				}
				const prepared = await client.query(
					'SELECT parameter_types::text AS types FROM pg_prepared_statements WHERE statement = $1',
					[expectedSql],
				);
				expect(prepared.rows).toStrictEqual([{ types: '{text[]}' }]);
			} finally {
				await client.query(
					`RESET array_nulls; RESET plan_cache_mode; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'sends named ANY, CTE, and SET statements under both array settings with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			let sends: ReturnType<typeof vi.spyOn> | undefined;
			try {
				await client.query(
					"CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags text[]); INSERT INTO array_parameter_1338 VALUES (1,'a',ARRAY['old','saved'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: arraySchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const membership = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(any('label', ['a', null]));
				const source = db
					.withCte('src')
					.fromUnnest({ label: ['a', null] }, { label: 'text' })
					.query((scope) => scope.select('src'));
				const update = db
					.withSchema('pg_temp')
					.update('array_parameter_1338')
					.where(eq('id', 1))
					.set({ tags: nativeArray(['a', null]) });
				expect([membership.dump().sql, membership.dump().params]).toStrictEqual(
					[anySql, [['a', null]]],
				);
				expect([source.dump().sql, source.dump().params]).toStrictEqual([
					cteSql,
					[['a', null]],
				]);
				expect([update.dump().sql, update.dump().params]).toStrictEqual([
					setSql,
					[['a', null], 1],
				]);
				sends = vi.spyOn(client, 'query');
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					for (const [sql, run] of [
						[anySql, () => membership.all()],
						[source.dump().sql, () => source.all()],
						[setSql, () => update.execute()],
					] as const) {
						const start = statementCalls(sends.mock.calls).length;
						for (let repeat = 0; repeat < 2; repeat++) {
							if (sql === setSql)
								await client.query(
									"UPDATE array_parameter_1338 SET tags = ARRAY['old','saved'] WHERE id = 1",
								);
							if (setting === 'off')
								await expect(run()).rejects.toMatchObject({ code: '22P02' });
							else {
								const result = await run();
								if (sql === anySql) expect(result).toStrictEqual([{ id: 1 }]);
								if (sql === cteSql)
									expect(result).toStrictEqual([
										{ label: 'a' },
										{ label: null },
									]);
							}
							if (sql === setSql)
								expect(
									(
										await client.query(
											'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
										)
									).rows,
								).toStrictEqual([
									setting === 'on'
										? { text: '{a,NULL}', is_null: true }
										: { text: '{old,saved}', is_null: false },
								]);
						}
						const sent = statementCalls(sends.mock.calls)
							.slice(start)
							.filter((call: unknown[]) => {
								const first = call[0];
								return (
									typeof first === 'object' &&
									(first as { text?: string } | null)?.text === sql
								);
							});
						expect(sent.length).toBeGreaterThanOrEqual(1);
						expect(sent.at(-1)?.[0]).toMatchObject({
							name: expect.stringMatching(/^dbsp_ps_[0-9a-f]{32}$/),
							text: sql,
						});
					}
					expect(
						(
							await client.query(
								'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
							)
						).rows,
					).toStrictEqual([
						setting === 'on'
							? { text: '{a,NULL}', is_null: true }
							: { text: '{old,saved}', is_null: false },
					]);
				}
			} finally {
				sends?.mockRestore();
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'checks a compiled accessor array from the captured observation with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`SET plan_cache_mode = ${plan}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
					model: arraySchema.model,
				});
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					let reads = 0;
					const source = ['a', 'b'];
					Object.defineProperty(source, 1, {
						configurable: true,
						enumerable: true,
						get() {
							reads++;
							return reads === 1 ? 'b' : null;
						},
					});
					const compiled = adapter.compileSelectExpression(
						cast(param(source), 'text[]').intent,
					);
					expect(compiled.sql).toBe('SELECT CAST($1 AS text[])');
					expect(compiled.parameters[0]).toStrictEqual(['a', 'b']);
					expect(Object.is(compiled.parameters[0], source)).toBe(false);
					expect(reads).toBe(1);
					(compiled.parameters[0] as unknown[])[0] = 'changed';
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ text: ['a', 'b'] },
					]);
					expect(reads).toBe(1);
				}
			} finally {
				await client.query('RESET array_nulls; RESET plan_cache_mode');
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'preserves custom conversion while detaching compiled arrays with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`SET plan_cache_mode = ${plan}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
					model: arraySchema.model,
				});
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					const converterState = new WeakMap<object, string>();
					const converterCalls: object[] = [];
					const custom = {
						toPostgres() {
							converterCalls.push(this);
							return converterState.get(this) ?? 'wrong';
						},
					};
					converterState.set(custom, 'good');
					const native = [custom, 'keep'];
					const textQuery = adapter.compileSelectExpression(
						cast(param(native), 'text[]').intent,
					);
					expect([textQuery.sql, textQuery.parameters]).toStrictEqual([
						'SELECT CAST($1 AS text[])',
						[native],
					]);
					(textQuery.parameters[0] as unknown[])[1] = 'changed';
					expect(await adapter.execute(textQuery)).toStrictEqual([
						{ text: ['good', 'keep'] },
					]);
					expect(converterCalls).toStrictEqual([custom]);

					const documentState = new WeakMap<object, string>();
					let documentCalls = 0;
					const document = {
						toJSON() {
							documentCalls++;
							return { value: documentState.get(this) ?? 'wrong' };
						},
					};
					documentState.set(document, 'good');
					const json = [document, { value: 'keep' }];
					const jsonQuery = adapter.compileSelectExpression(
						cast(param(json), 'jsonb[]').intent,
					);
					expect(jsonQuery.sql).toBe('SELECT CAST($1 AS jsonb[])');
					expect(jsonQuery.parameters).toHaveLength(1);
					const publishedJson = jsonQuery.parameters[0] as unknown[];
					expect(Object.is(publishedJson, json)).toBe(false);
					expect(Object.is(publishedJson[0], document)).toBe(false);
					expect(
						Object.is(
							(publishedJson[0] as typeof document).toJSON,
							document.toJSON,
						),
					).toBe(true);
					expect(publishedJson[1]).toStrictEqual({ value: 'keep' });
					expect(documentCalls).toBe(1);
					documentState.set(document, 'changed after compilation');
					(jsonQuery.parameters[0] as { value?: string }[])[1]!.value =
						'changed';
					expect(await adapter.execute(jsonQuery)).toStrictEqual([
						{ jsonb: [{ value: 'good' }, { value: 'keep' }] },
					]);
					expect(documentCalls).toBe(1);
					documentState.set(document, 'good');
					const nested = { inner: document, other: 'keep' };
					const nestedQuery = adapter.compileSelectExpression(
						cast(param(nested), 'jsonb').intent,
					);
					nested.other = 'changed';
					expect(await adapter.execute(nestedQuery)).toStrictEqual([
						{ jsonb: { inner: { value: 'good' }, other: 'keep' } },
					]);
					expect(documentCalls).toBe(2);
					const primitive = { toJSON: () => 'good' };
					const primitiveQuery = adapter.compileSelectExpression(
						cast(param(primitive), 'jsonb').intent,
					);
					expect(await adapter.execute(primitiveQuery)).toStrictEqual([
						{ jsonb: 'good' },
					]);
					const keyed = [
						{
							child: {
								toJSON(key: string) {
									return key;
								},
							},
						},
						null,
					];
					const keyedQuery = adapter.compileSelectExpression(
						cast(param(keyed), 'jsonb[]').intent,
					);
					expect(keyedQuery.sql).toBe(
						"SELECT CAST(CASE WHEN CASE WHEN NOT ((CAST($1 AS jsonb[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS jsonb[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS jsonb[]) ELSE NULL END AS jsonb[])",
					);
					expect(keyedQuery.parameters).toHaveLength(1);
					const publishedKeyed = keyedQuery.parameters[0] as typeof keyed;
					expect(Object.is(publishedKeyed, keyed)).toBe(false);
					expect(Object.is(publishedKeyed[0], keyed[0])).toBe(false);
					expect(Object.is(publishedKeyed[0]!.child, keyed[0]!.child)).toBe(
						false,
					);
					expect(publishedKeyed[1]).toBeNull();
					if (setting === 'off')
						await expect(adapter.execute(keyedQuery)).rejects.toMatchObject({
							code: '22P02',
						});
					else
						expect(await adapter.execute(keyedQuery)).toStrictEqual([
							{ jsonb: [{ child: 'child' }, null] },
						]);
					const syntax = adapter.compileSelectExpression(
						cast(param('{a,NULL}'), 'text[]').intent,
					);
					const printer = { toPostgres: () => '{a,NULL}' };
					const printed = adapter.compileSelectExpression(
						cast(param(printer), 'text[]').intent,
					);
					expect([syntax.sql, syntax.parameters]).toStrictEqual([
						'SELECT CAST($1 AS text[])',
						['{a,NULL}'],
					]);
					expect([printed.sql, printed.parameters]).toStrictEqual([
						'SELECT CAST($1 AS text[])',
						[printer],
					]);
					const expected = [
						{ text: setting === 'on' ? ['a', null] : ['a', 'NULL'] },
					];
					expect(await adapter.execute(syntax)).toStrictEqual(expected);
					expect(await adapter.execute(printed)).toStrictEqual(expected);
				}
			} finally {
				await client.query('RESET array_nulls; RESET plan_cache_mode');
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards comparisons to model and cast CTE array outputs with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					"CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, tags text[]); INSERT INTO array_parameter_1338 VALUES (1, ARRAY['a',NULL]), (2, ARRAY['a','NULL'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: arraySchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const modeled = db
					.withCte('selected')
					.as(db.select('array_parameter_1338').columns(['id', 'tags']))
					.query(
						db
							.select('selected' as never)
							.columns(['id'])
							.where(eq('tags', param(['a', null]))),
					);
				const explicitlyCast = db
					.withCte('selected')
					.as(
						db
							.select('array_parameter_1338')
							.columns(['id', cast(exprRef('tags'), 'text[]').as('tags')]),
					)
					.query(
						db
							.select('selected' as never)
							.columns(['id'])
							.where(eq('tags', param(['a', null]))),
					);
				const projectedAgain = db
					.withCte('selected')
					.as(
						db
							.select('array_parameter_1338')
							.columns(['id', cast(exprRef('tags'), 'text[]').as('tags')]),
					)
					.withCte('second')
					.as((q) => q.select('selected').columns(['id', 'tags']))
					.query((q) =>
						q
							.select('second')
							.columns(['id'])
							.where(eq('tags', param(['a', null]))),
					);
				const castBesideUnnamed = db
					.withCte('selected')
					.as(
						db
							.select('array_parameter_1338')
							.columns([
								cast(exprRef('tags'), 'text[]').as('a_tags'),
								fn('cardinality', exprRef('tags')),
							]),
					)
					.query((q) =>
						q
							.select('selected')
							.columns(['a_tags'])
							.where(eq('a_tags', param(['a', null]))),
					);
				expect([modeled.dump().sql, modeled.dump().params]).toStrictEqual([
					"WITH selected AS (SELECT array_parameter_1338.id, array_parameter_1338.tags FROM array_parameter_1338) SELECT selected.id FROM selected WHERE selected.tags = CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END",
					[['a', null]],
				]);
				expect([
					explicitlyCast.dump().sql,
					explicitlyCast.dump().params,
				]).toStrictEqual([
					"WITH selected AS (SELECT array_parameter_1338.id, CAST(tags AS text[]) AS tags FROM array_parameter_1338) SELECT selected.id FROM selected WHERE selected.tags = CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END",
					[['a', null]],
				]);
				expect([
					projectedAgain.dump().sql,
					projectedAgain.dump().params,
				]).toStrictEqual([
					"WITH selected AS (SELECT array_parameter_1338.id, CAST(tags AS text[]) AS tags FROM array_parameter_1338), second AS (SELECT selected.id, selected.tags FROM selected) SELECT second.id FROM second WHERE second.tags = CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END",
					[['a', null]],
				]);
				expect([
					castBesideUnnamed.dump().sql,
					castBesideUnnamed.dump().params,
				]).toStrictEqual([
					"WITH selected AS (SELECT CAST(tags AS text[]) AS a_tags, cardinality(tags) FROM array_parameter_1338) SELECT selected.a_tags FROM selected WHERE selected.a_tags = CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('comparison: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END",
					[['a', null]],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					for (const query of [modeled, explicitlyCast, projectedAgain]) {
						if (setting === 'off') {
							await expect(query.all()).rejects.toMatchObject({
								code: '22P02',
							});
						} else {
							expect(await query.all()).toStrictEqual([{ id: 1 }]);
						}
					}
					if (setting === 'off') {
						await expect(castBesideUnnamed.all()).rejects.toMatchObject({
							code: '22P02',
						});
					} else {
						expect(await castBesideUnnamed.all()).toStrictEqual([
							{ a_tags: ['a', null] },
						]);
					}
					expect(
						(
							await client.query(
								'SELECT id, tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 ORDER BY id',
							)
						).rows,
					).toStrictEqual([
						{ id: 1, text: '{a,NULL}', is_null: true },
						{ id: 2, text: '{a,"NULL"}', is_null: false },
					]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it('retries an invalidated named read with the private array capture', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		let sends: ReturnType<typeof vi.spyOn> | undefined;
		try {
			await pool.query(
				"CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags text[]); INSERT INTO array_parameter_1338 VALUES (1,'one',ARRAY['a','b']),(2,'two',ARRAY['c','d']); SET array_nulls = off",
			);
			const adapter = createPgAdapter(pool, {
				model: arraySchema.model,
				preparedStatements: true,
				replayInvalidatedPlans: true,
			});
			const intent = {
				type: 'select',
				from: 'array_parameter_1338',
				select: { type: 'all' },
				where: any('id', [1, 2]),
			} as QueryIntent;
			const read = adapter.compile(planQuery(intent, arraySchema.model), {
				model: arraySchema.model,
			});
			expect([read.sql, read.parameters]).toStrictEqual([
				'SELECT array_parameter_1338.* FROM array_parameter_1338 WHERE array_parameter_1338.id = ANY ($1)',
				[[1, 2]],
			]);
			const client = await pool.connect();
			sends = vi.spyOn(client, 'query');
			client.release();
			await adapter.withPinnedConnection(async (pinned) => {
				const pgPinned = pinned as PgAdapter;
				await pgPinned.execute(read);
				await pgPinned.execute(read);
				await pgPinned.executeDDL(
					'ALTER TABLE array_parameter_1338 ADD COLUMN added text',
				);
				(read.parameters[0] as unknown[])[1] = null;
				expect(await pgPinned.execute(read)).toStrictEqual([
					{ id: 1, label: 'one', tags: ['a', 'b'], added: null },
					{ id: 2, label: 'two', tags: ['c', 'd'], added: null },
				]);
			});
			expect(
				statementCalls(sends.mock.calls).filter(([argument]: unknown[]) =>
					typeof argument === 'string'
						? argument === read.sql
						: typeof argument === 'object' &&
							argument !== null &&
							'text' in argument &&
							argument.text === read.sql,
				),
			).toStrictEqual([
				[read.sql, [[1, 2]]],
				[
					{
						name: 'dbsp_ps_35fc41428c778c2ad2ffc1d4a1ee9c4b',
						text: read.sql,
						values: [[1, 2]],
					},
				],
				[
					{
						name: 'dbsp_ps_35fc41428c778c2ad2ffc1d4a1ee9c4b',
						text: read.sql,
						values: [[1, 2]],
					},
				],
				[read.sql, [[1, 2]]],
			]);
		} finally {
			sends?.mockRestore();
			await pool.end();
		}
	});

	it('keeps guarded array SQL private across prepared-statement saturation', async () => {
		const connection = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const client = await connection.connect();
		const sends = vi.spyOn(client, 'query');
		try {
			await client.query('SET array_nulls = off');
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: { maxStatements: 1 },
				model: arraySchema.model,
			});
			const first = adapter.compileSelectExpression(
				cast(param([null, 'secret_first']), 'text[]').intent,
			);
			const second = adapter.compileSelectExpression(
				cast(param(['secret_second', null]), 'text[]').intent,
			);
			const firstSql =
				"SELECT CAST(CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END AS text[])";
			const secondSql =
				"SELECT CAST(CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END AS text[])";
			expect([first.sql, first.parameters]).toStrictEqual([
				firstSql,
				[[null, 'secret_first']],
			]);
			expect([second.sql, second.parameters]).toStrictEqual([
				secondSql,
				[['secret_second', null]],
			]);
			for (const compiled of [first, first, second, second]) {
				try {
					await adapter.execute(compiled);
					throw new Error('expected 22P02');
				} catch (error) {
					expect(error).toMatchObject({
						code: '22P02',
						detail: undefined,
						hint: undefined,
					});
					expect(String(error)).not.toMatch(/secret_first|secret_second/);
				}
				expect(compiled.sql).not.toMatch(/secret_first|secret_second/);
			}
			expect(
				statementCalls(sends.mock.calls).filter(
					(call) =>
						typeof call[0] === 'object' ||
						(typeof call[0] === 'string' && call[0].startsWith('SELECT')),
				),
			).toStrictEqual([
				[firstSql, [[null, 'secret_first']]],
				[
					{
						name: expect.stringMatching(/^dbsp_ps_[0-9a-f]{32}$/),
						text: firstSql,
						values: [[null, 'secret_first']],
					},
				],
				[secondSql, [['secret_second', null]]],
				[secondSql, [['secret_second', null]]],
			]);
		} finally {
			sends.mockRestore();
			await client.query('RESET array_nulls');
			client.release();
			await connection.end();
		}
	});

	it('keeps a stream bind private when onStart edits the published dump', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(
				"CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text); INSERT INTO array_parameter_1338 VALUES (1,'a'),(2,'b'),(3,'NULL'); SET array_nulls = off",
			);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				managedTransactions: true,
			});
			const db = createOrm({ schema: arraySchema, adapter });
			const receipts: unknown[] = [];
			const events: string[] = [];
			const query = db
				.select('array_parameter_1338')
				.columns(['id'])
				.where(any('label', ['a', 'b']))
				.orderBy('id');
			expect([query.dump().sql, query.dump().params]).toStrictEqual([
				'SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.label = ANY ($1) ORDER BY array_parameter_1338.id ASC',
				[['a', 'b']],
			]);
			const rows: unknown[] = [];
			for await (const row of query.stream({
				onStart(dump) {
					events.push('start');
					receipts.push([...((dump.params[0] as unknown[]) ?? [])]);
					(dump.params[0] as unknown[])[1] = null;
				},
			})) {
				events.push(`row:${row.id}`);
				rows.push(row);
			}
			expect(receipts).toStrictEqual([['a', 'b']]);
			expect(events).toStrictEqual(['start', 'row:1', 'row:2']);
			expect(rows).toStrictEqual([{ id: 1 }, { id: 2 }]);
		} finally {
			await client.query(
				'RESET array_nulls; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
			);
			client.release();
		}
	});

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps character and bit array widths in assignment under %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					"CREATE TEMP TABLE array_width_1338 (id integer PRIMARY KEY, chars character(3)[], bits bit(3)[]); INSERT INTO array_width_1338 VALUES (1, ARRAY['old','sav'], ARRAY[B'000',B'111'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					array_width_1338: {
						id: { type: 'integer', primaryKey: true },
						chars: { type: 'text', dbType: 'character(3)[]' },
						bits: { type: 'text', dbType: 'bit(3)[]' },
					},
				});
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const db = createOrm({
					schema: model,
					adapter,
				}).withSchema('pg_temp');
				const stored = () =>
					client.query(
						'SELECT chars::text AS chars, chars[2] IS NULL AS chars_null, bits::text AS bits, bits[2] IS NULL AS bits_null FROM array_width_1338 WHERE id = 1',
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					const chars = db
						.update('array_width_1338')
						.where(eq('id', 1))
						.set({ chars: nativeArray(['foo', null, 'bar']) });
					const bits = db
						.update('array_width_1338')
						.where(eq('id', 1))
						.set({ bits: nativeArray(['101', null, '010']) });
					expect([chars.dump().sql, chars.dump().params]).toStrictEqual([
						"UPDATE pg_temp.array_width_1338 SET chars = CASE WHEN CASE WHEN NOT ((CAST($1 AS pg_catalog.bpchar[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.bpchar[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS pg_catalog.bpchar[]) ELSE NULL END WHERE array_width_1338.id = $2",
						[['foo', null, 'bar'], 1],
					]);
					expect([bits.dump().sql, bits.dump().params]).toStrictEqual([
						"UPDATE pg_temp.array_width_1338 SET bits = CASE WHEN CASE WHEN NOT ((CAST($1 AS pg_catalog.bit[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.bit[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS pg_catalog.bit[]) ELSE NULL END WHERE array_width_1338.id = $2",
						[['101', null, '010'], 1],
					]);
					if (setting === 'off') {
						await expect(chars.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(bits.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						expect((await stored()).rows).toStrictEqual([
							{
								chars: '{old,sav}',
								chars_null: false,
								bits: '{000,111}',
								bits_null: false,
							},
						]);
					} else {
						await chars.execute();
						await bits.execute();
						expect((await stored()).rows).toStrictEqual([
							{
								chars: '{foo,NULL,bar}',
								chars_null: true,
								bits: '{101,NULL,010}',
								bits_null: true,
							},
						]);
						const tooLong = db
							.update('array_width_1338')
							.where(eq('id', 1))
							.set({ chars: nativeArray(['four', 'ok']) });
						await expect(tooLong.execute()).rejects.toMatchObject({
							code: '22001',
						});
						await expect(
							db
								.update('array_width_1338')
								.where(eq('id', 1))
								.set({ bits: nativeArray(['1010', '111']) })
								.execute(),
						).rejects.toMatchObject({ code: '22026' });
						expect((await stored()).rows).toStrictEqual([
							{
								chars: '{foo,NULL,bar}',
								chars_null: true,
								bits: '{101,NULL,010}',
								bits_null: true,
							},
						]);
					}
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_width_1338',
				);
				client.release();
			}
		},
	);

	it('uses known catalog and domain-element arrays while leaving scalar _text types alone', async () => {
		const client = await (await getTestPool()).connect();
		const scope = 'array_guard_1338_type_names';
		try {
			await client.query(
				`CREATE SCHEMA ${scope}; CREATE DOMAIN ${scope}._text AS text; CREATE DOMAIN ${scope}.element_domain AS text; CREATE TABLE ${scope}.records (id integer PRIMARY KEY, native pg_catalog._text, element ${scope}.element_domain[], scalar ${scope}._text, shadow ${scope}._text); INSERT INTO ${scope}.records VALUES (1, ARRAY['old','saved'], ARRAY['old','saved'], 'old', 'old'); SET search_path TO ${scope}, pg_catalog`,
			);
			const model = schema({
				records: {
					id: { type: 'integer', primaryKey: true },
					native: { type: 'text', dbType: 'pg_catalog._text' },
					element: { type: 'text', dbType: `${scope}.element_domain[]` },
					scalar: { type: 'text', dbType: `${scope}._text` },
					shadow: { type: 'text', dbType: '_text' },
				},
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(client, { borrowedClient: true }),
			}).withSchema(scope);
			const stored = () =>
				client.query(
					`SELECT native::text AS native, native[2] IS NULL AS native_null, element::text AS element, element[2] IS NULL AS element_null, scalar::text AS scalar, shadow::text AS shadow FROM ${scope}.records WHERE id = 1`,
				);
			for (const setting of ['off', 'on'] as const) {
				await client.query(`SET array_nulls = ${setting}`);
				await db
					.update('records')
					.where(eq('id', 1))
					.set({
						scalar: nativeArray(['a', null]),
						shadow: nativeArray(['a', null]),
					})
					.execute();
				for (const column of ['native', 'element'] as const) {
					const value = nativeArray(['a', null, 'NULL']);
					const payload =
						column === 'native' ? { native: value } : { element: value };
					const update = db.update('records').where(eq('id', 1)).set(payload);
					const type =
						column === 'native'
							? 'pg_catalog._text'
							: `${scope}.element_domain[]`;
					expect([update.dump().sql, update.dump().params]).toStrictEqual([
						`UPDATE ${scope}.records SET ${column} = CASE WHEN CASE WHEN NOT ((CAST($1 AS ${type}))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS ${type}))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS ${type}) ELSE NULL END WHERE records.id = $2`,
						[['a', null, 'NULL'], 1],
					]);
					if (setting === 'off')
						await expect(update.execute()).rejects.toMatchObject({
							code: '22P02',
						});
					else await update.execute();
				}
				expect((await stored()).rows).toStrictEqual([
					{
						native: setting === 'off' ? '{old,saved}' : '{a,NULL,"NULL"}',
						native_null: setting === 'on',
						element: setting === 'off' ? '{old,saved}' : '{a,NULL,"NULL"}',
						element_null: setting === 'on',
						scalar: '{"a",NULL}',
						shadow: '{"a",NULL}',
					},
				]);
			}
		} finally {
			await client.query(
				`RESET array_nulls; RESET search_path; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
			);
			client.release();
		}
	});

	it('checks the array value submitted by a beforeMutation handler', async () => {
		const client = await (await getTestPool()).connect();
		const sends = vi.spyOn(client, 'query');
		try {
			await client.query(
				'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags text[])',
			);
			const receipts: string[] = [];
			const hooks = createHookManager().beforeMutation(
				<T>(ctx: MutationHookContext<T>) => {
					receipts.push(ctx.operation);
					return {
						...ctx,
						data: [{ id: 1, label: 'hooked', tags: ['a', null] }] as T[],
					};
				},
			);
			const db = createOrm({
				schema: arraySchema,
				adapter: createPgAdapter(client, { borrowedClient: true }),
				hooks,
			}).withSchema('pg_temp');
			const insert = () =>
				db
					.insert('array_parameter_1338')
					.values({ id: 1, label: 'input', tags: nativeArray(['a', 'b']) });
			for (const setting of ['off', 'on'] as const) {
				await client.query(`SET array_nulls = ${setting}`);
				if (setting === 'off') {
					await expect(insert().execute()).rejects.toMatchObject({
						code: '22P02',
					});
					expect(
						(
							await client.query(
								'SELECT count(*)::int AS n FROM array_parameter_1338',
							)
						).rows,
					).toStrictEqual([{ n: 0 }]);
				} else {
					await insert().execute();
					expect(
						(
							await client.query(
								'SELECT label, tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338',
							)
						).rows,
					).toStrictEqual([
						{ label: 'hooked', text: '{a,NULL}', is_null: true },
					]);
				}
			}
			expect(receipts).toStrictEqual(['insert', 'insert']);
			const guardedInsert =
				"INSERT INTO pg_temp.array_parameter_1338 (id, label, tags) VALUES ($1, $2, (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $3)) SELECT CASE WHEN CASE WHEN NOT (($3)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($3)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $3 ELSE NULL END))";
			expect(
				statementCalls(sends.mock.calls).filter(
					(call) =>
						typeof call[0] === 'string' && call[0].startsWith('INSERT INTO'),
				),
			).toStrictEqual([
				[guardedInsert, [1, 'hooked', ['a', null]]],
				[guardedInsert, [1, 'hooked', ['a', null]]],
			]);
		} finally {
			sends.mockRestore();
			await client.query(
				'RESET array_nulls; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
			);
			client.release();
		}
	});

	it('captures a scalar write before a delayed pool acquisition', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const scope = 'array_guard_1338_delayed';
		let held: PoolClient | undefined;
		let sends: ReturnType<typeof vi.spyOn> | undefined;
		try {
			await pool.query(
				`CREATE SCHEMA ${scope}; CREATE TABLE ${scope}.records (id integer PRIMARY KEY, tags text[]); INSERT INTO ${scope}.records VALUES (1, ARRAY['old','saved']); SET array_nulls = off`,
			);
			const model = schema({
				records: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: 'text[]' },
				},
			});
			const db = createOrm({
				schema: model,
				adapter: createPgAdapter(pool, {
					model: model.model,
					schemaName: scope,
				}),
			}).withSchema(scope);
			held = await pool.connect();
			sends = vi.spyOn(held, 'query');
			const input = ['a', 'b'];
			const update = db
				.update('records')
				.where(eq('id', 1))
				.set({ tags: nativeArray(input) });
			const compiledBeforeMutation = update.dump();
			expect([
				compiledBeforeMutation.sql,
				compiledBeforeMutation.params,
			]).toStrictEqual([
				`UPDATE ${scope}.records SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::${scope}.records).tags, $1)) SELECT $1) WHERE records.id = $2`,
				[['a', 'b'], 1],
			]);
			const pending = update.execute();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(pool.waitingCount).toBe(1);
			input[1] = null as never;
			held.release();
			held = undefined;
			await pending;
			expect(statementCalls(sends.mock.calls)).toHaveLength(1);
			expect(statementCalls(sends.mock.calls)[0]?.slice(0, 2)).toStrictEqual([
				compiledBeforeMutation.sql,
				[['a', 'b'], 1],
			]);
			expect(
				(
					await pool.query(
						`SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM ${scope}.records WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ text: '{a,b}', is_null: false }]);
			sends.mockClear();
			const refused = db
				.update('records')
				.where(eq('id', 1))
				.set({ tags: nativeArray(['c', null]) });
			const refusedSql = `UPDATE ${scope}.records SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::${scope}.records).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE records.id = $2`;
			expect([refused.dump().sql, refused.dump().params]).toStrictEqual([
				refusedSql,
				[['c', null], 1],
			]);
			await expect(refused.execute()).rejects.toMatchObject({ code: '22P02' });
			expect(statementCalls(sends.mock.calls)).toHaveLength(1);
			expect(statementCalls(sends.mock.calls)[0]?.slice(0, 2)).toStrictEqual([
				refusedSql,
				[['c', null], 1],
			]);
			expect(
				(
					await pool.query(
						`SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM ${scope}.records WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ text: '{a,b}', is_null: false }]);
		} finally {
			sends?.mockRestore();
			held?.release();
			await pool.query(
				`RESET array_nulls; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
			);
			await pool.end();
		}
	});

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards native array domains while preserving scalar domains with %s (#1389)',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			const scope =
				plan === 'force_generic_plan'
					? 'array_guard_1338_generic'
					: 'array_guard_1338_custom';
			try {
				await client.query(
					`CREATE SCHEMA ${scope}; CREATE DOMAIN ${scope}.tags_domain AS text[]; CREATE DOMAIN ${scope}.scalar_domain AS text; CREATE TABLE ${scope}.records (id integer PRIMARY KEY, tags ${scope}.tags_domain, scalar ${scope}.scalar_domain, native text[]); INSERT INTO ${scope}.records VALUES (1, ARRAY['old','saved'], 'old', ARRAY['old','saved'])`,
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const declared = createOrm({
					schema: schema({
						records: {
							id: { type: 'integer', primaryKey: true },
							tags: { type: 'text', dbType: `${scope}.tags_domain` },
							scalar: { type: 'text', dbType: `${scope}.scalar_domain` },
							native: { type: 'text', dbType: 'text[]' },
						},
					}),
					adapter,
				}).withSchema(scope);
				const introspected = createOrm({
					model: await adapter.introspect({
						schema: scope,
						include: ['records'],
					}),
					adapter,
				}).withSchema(scope);
				const stored = () =>
					client.query(
						`SELECT tags::text AS text, tags[2] IS NULL AS is_null, scalar::text AS scalar, native::text AS native, native[2] IS NULL AS native_null FROM ${scope}.records WHERE id = 1`,
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					for (const db of [
						declared,
						introspected as unknown as typeof declared,
					]) {
						await client.query(
							`UPDATE ${scope}.records SET tags = ARRAY['old','saved'], scalar = 'old', native = ARRAY['old','saved'] WHERE id = 1`,
						);
						await db
							.update('records')
							.where(eq('id', 1))
							.set({ scalar: nativeArray(['a', null, 'NULL']) })
							.execute();
						const domainWrite = db
							.update('records')
							.where(eq('id', 1))
							.set({ tags: nativeArray(['a', null, 'NULL']) });
						if (setting === 'off') {
							await expect(domainWrite.execute()).rejects.toMatchObject({
								code: '22P02',
								message: expect.stringContaining(
									'SQL NULL cells were bound as text',
								),
							});
						} else await domainWrite.execute();
						const nativeWrite = db
							.update('records')
							.where(eq('id', 1))
							.set({ native: nativeArray(['a', null]) });
						if (setting === 'off')
							await expect(nativeWrite.execute()).rejects.toMatchObject({
								code: '22P02',
							});
						else await nativeWrite.execute();
						expect((await stored()).rows).toStrictEqual([
							{
								text: setting === 'off' ? '{old,saved}' : '{a,NULL,"NULL"}',
								is_null: setting === 'on',
								scalar: '{"a",NULL,"NULL"}',
								native: setting === 'off' ? '{old,saved}' : '{a,NULL}',
								native_null: setting === 'on',
							},
						]);
					}
				}
			} finally {
				await client.query(
					`RESET array_nulls; RESET plan_cache_mode; DROP SCHEMA IF EXISTS ${scope} CASCADE`,
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards INSERT and UPSERT values with %s named plans',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags text[])',
				);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1,'old',ARRAY['saved',NULL])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: arraySchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				}).withSchema('pg_temp');
				const insert = db
					.insert('array_parameter_1338')
					.values({ id: 2, label: 'new', tags: nativeArray(['a', null]) });
				const upsert = db
					.upsert('array_parameter_1338')
					.values({ id: 1, label: 'changed', tags: nativeArray(['a', null]) })
					.onConflict(['id'])
					.doUpdate();
				const upsertMissing = db
					.upsert('array_parameter_1338')
					.values({ id: 3, label: 'missing', tags: nativeArray(['b', null]) })
					.onConflict(['id'])
					.doUpdate();
				const guardedTags =
					"(WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $3)) SELECT CASE WHEN CASE WHEN NOT (($3)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($3)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $3 ELSE NULL END)";
				expect([insert.dump().sql, insert.dump().params]).toStrictEqual([
					`INSERT INTO pg_temp.array_parameter_1338 (id, label, tags) VALUES ($1, $2, ${guardedTags})`,
					[2, 'new', ['a', null]],
				]);
				expect([upsert.dump().sql, upsert.dump().params]).toStrictEqual([
					`INSERT INTO pg_temp.array_parameter_1338 (id, label, tags) VALUES ($1, $2, ${guardedTags}) ON CONFLICT (id) DO UPDATE SET label = excluded.label, tags = excluded.tags`,
					[1, 'changed', ['a', null]],
				]);
				expect([
					upsertMissing.dump().sql,
					upsertMissing.dump().params,
				]).toStrictEqual([
					`INSERT INTO pg_temp.array_parameter_1338 (id, label, tags) VALUES ($1, $2, ${guardedTags}) ON CONFLICT (id) DO UPDATE SET label = excluded.label, tags = excluded.tags`,
					[3, 'missing', ['b', null]],
				]);
				const saved = () =>
					client.query(
						'SELECT id, label, tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 ORDER BY id',
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(insert.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(upsert.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(upsertMissing.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						expect((await saved()).rows).toStrictEqual([
							{ id: 1, label: 'old', text: '{saved,NULL}', is_null: true },
						]);
					} else {
						await insert.execute();
						await upsert.execute();
						await upsertMissing.execute();
						expect((await saved()).rows).toStrictEqual([
							{ id: 1, label: 'changed', text: '{a,NULL}', is_null: true },
							{ id: 2, label: 'new', text: '{a,NULL}', is_null: true },
							{ id: 3, label: 'missing', text: '{b,NULL}', is_null: true },
						]);
					}
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards authored conflict SET and preserves array assignment coercion with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags varchar(3)[])',
				);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1,'old',ARRAY['old','sav'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					array_parameter_1338: {
						id: { type: 'integer', primaryKey: true },
						label: 'text',
						tags: { type: 'text', dbType: 'varchar(3)[]' },
					},
				});
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const db = createOrm({
					schema: model,
					adapter,
				}).withSchema('pg_temp');
				const guarded = db
					.upsert('array_parameter_1338')
					.values({
						id: 1,
						label: 'candidate',
						tags: nativeArray(['new', 'old']),
					})
					.onConflict(['id'])
					.doUpdate({ tags: nativeArray(['foo', null]) });
				const guardedWrapped = db
					.upsert('array_parameter_1338')
					.values({
						id: 1,
						label: 'candidate',
						tags: nativeArray(['new', 'old']),
					})
					.onConflict(['id'])
					.doUpdate({ tags: param(['bar', null]) as never });
				const skipped = db
					.upsert('array_parameter_1338')
					.values({
						id: 1,
						label: 'candidate',
						tags: nativeArray(['new', 'old']),
					})
					.onConflict(['id'])
					.doUpdate(
						{ tags: nativeArray(['foo', null]) },
						eq('label', 'nobody'),
					);
				const tooLong = db
					.update('array_parameter_1338')
					.where(eq('id', 1))
					.set({ tags: nativeArray(['four', 'ok']) });
				const mixed = db
					.update('array_parameter_1338')
					.where(eq('id', 1))
					.set({ tags: nativeArray(['four', null]) });
				const projection = adapter.compileSelectExpression(
					{
						kind: 'cast',
						typeName: 'varchar(3)[]',
						expr: { kind: 'param', value: ['four', null] },
					},
					{ model: model.model },
				);
				const guardedSet =
					"CASE WHEN CASE WHEN NOT ((CAST($4 AS pg_catalog.varchar[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($4 AS pg_catalog.varchar[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($4 AS pg_catalog.varchar[]) ELSE NULL END";
				expect([guarded.dump().sql, guarded.dump().params]).toStrictEqual([
					`INSERT INTO pg_temp.array_parameter_1338 (id, label, tags) VALUES ($1, $2, CAST($3 AS pg_catalog.varchar[])) ON CONFLICT (id) DO UPDATE SET tags = ${guardedSet}`,
					[1, 'candidate', ['new', 'old'], ['foo', null]],
				]);
				expect([
					guardedWrapped.dump().sql,
					guardedWrapped.dump().params,
				]).toStrictEqual([
					`INSERT INTO pg_temp.array_parameter_1338 (id, label, tags) VALUES ($1, $2, CAST($3 AS pg_catalog.varchar[])) ON CONFLICT (id) DO UPDATE SET tags = ${guardedSet}`,
					[1, 'candidate', ['new', 'old'], ['bar', null]],
				]);
				expect([skipped.dump().sql, skipped.dump().params]).toStrictEqual([
					`INSERT INTO pg_temp.array_parameter_1338 (id, label, tags) VALUES ($1, $2, CAST($3 AS pg_catalog.varchar[])) ON CONFLICT (id) DO UPDATE SET tags = ${guardedSet} WHERE array_parameter_1338.label = $5`,
					[1, 'candidate', ['new', 'old'], ['foo', null], 'nobody'],
				]);
				expect([tooLong.dump().sql, tooLong.dump().params]).toStrictEqual([
					'UPDATE pg_temp.array_parameter_1338 SET tags = CAST($1 AS pg_catalog.varchar[]) WHERE array_parameter_1338.id = $2',
					[['four', 'ok'], 1],
				]);
				expect([mixed.dump().sql, mixed.dump().params]).toStrictEqual([
					"UPDATE pg_temp.array_parameter_1338 SET tags = CASE WHEN CASE WHEN NOT ((CAST($1 AS pg_catalog.varchar[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.varchar[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS pg_catalog.varchar[]) ELSE NULL END WHERE array_parameter_1338.id = $2",
					[['four', null], 1],
				]);
				expect([projection.sql, projection.parameters]).toStrictEqual([
					"SELECT CAST(CASE WHEN CASE WHEN NOT ((CAST($1 AS pg_catalog.varchar[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.varchar[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS varchar(3)[]) ELSE NULL END AS varchar(3)[])",
					[['four', null]],
				]);
				const stored = () =>
					client.query(
						'SELECT label, tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await skipped.execute();
						expect((await stored()).rows).toStrictEqual([
							{ label: 'old', text: '{old,sav}', is_null: false },
						]);
						await expect(guarded.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(guardedWrapped.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(mixed.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(adapter.execute(projection)).rejects.toMatchObject({
							code: '22P02',
						});
						expect((await stored()).rows).toStrictEqual([
							{ label: 'old', text: '{old,sav}', is_null: false },
						]);
					} else {
						await guarded.execute();
						expect((await stored()).rows).toStrictEqual([
							{ label: 'old', text: '{foo,NULL}', is_null: true },
						]);
						await guardedWrapped.execute();
						expect(await adapter.execute(projection)).toStrictEqual([
							{ varchar: ['fou', null] },
						]);
						expect((await stored()).rows).toStrictEqual([
							{ label: 'old', text: '{bar,NULL}', is_null: true },
						]);
						await expect(tooLong.execute()).rejects.toMatchObject({
							code: '22001',
						});
						await expect(mixed.execute()).rejects.toMatchObject({
							code: '22001',
						});
						expect((await stored()).rows).toStrictEqual([
							{ label: 'old', text: '{bar,NULL}', is_null: true },
						]);
					}
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'applies numeric array precision only at the destination with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338_numeric (id integer PRIMARY KEY, amounts pg_catalog.numeric(5,2)[]); INSERT INTO array_parameter_1338_numeric VALUES (1, ARRAY[1.00,2.00])',
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					array_parameter_1338_numeric: {
						id: { type: 'integer', primaryKey: true },
						amounts: { type: 'text', dbType: 'pg_catalog.numeric(5,2)[]' },
					},
				});
				const db = createOrm({
					schema: model,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const write = db
					.update('array_parameter_1338_numeric')
					.where(eq('id', 1))
					.set({ amounts: nativeArray(['1.235', null]) });
				expect([write.dump().sql, write.dump().params]).toStrictEqual([
					"UPDATE array_parameter_1338_numeric SET amounts = CASE WHEN CASE WHEN NOT ((CAST($1 AS pg_catalog.numeric[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.numeric[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS pg_catalog.numeric[]) ELSE NULL END WHERE array_parameter_1338_numeric.id = $2",
					[['1.235', null], 1],
				]);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off')
						await expect(write.execute()).rejects.toMatchObject({
							code: '22P02',
						});
					else await write.execute();
					expect(
						(
							await client.query(
								'SELECT amounts::text AS text, amounts[2] IS NULL AS is_null FROM array_parameter_1338_numeric',
							)
						).rows,
					).toStrictEqual([
						setting === 'off'
							? { text: '{1.00,2.00}', is_null: false }
							: { text: '{1.24,NULL}', is_null: true },
					]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338_numeric',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards scalar arrays in batch UPDATE and upsert SELECT with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					"CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, label text, tags text[]); INSERT INTO array_parameter_1338 VALUES (1,'old',ARRAY['old','saved'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: arraySchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				}).withSchema('pg_temp');
				const batch = db
					.update('array_parameter_1338')
					.batchSet('id', [{ id: 1, label: 'batch' }] as never)
					.set({ tags: nativeArray(['a', null]) });
				const source = db.batchValues(
					[[1], ['source']],
					['id', 'label'],
					['int4', 'text'],
				);
				const conflict = db
					.upsert('array_parameter_1338')
					.from(source)
					.onConflict(['id'])
					.doUpdate({ tags: nativeArray(['b', null]) });
				expect([batch.dump().sql, batch.dump().params]).toStrictEqual([
					"UPDATE pg_temp.array_parameter_1338 SET label = t.label,tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $3)) SELECT CASE WHEN CASE WHEN NOT (($3)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($3)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $3 ELSE NULL END) FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS label) AS t WHERE array_parameter_1338.id OPERATOR(pg_catalog.=) t.id",
					[[1], ['batch'], ['a', null]],
				]);
				expect([conflict.dump().sql, conflict.dump().params]).toStrictEqual([
					"INSERT INTO pg_temp.array_parameter_1338 (id, label) SELECT batch.id, batch.label FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS label) AS batch ON CONFLICT (id) DO UPDATE SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $3)) SELECT CASE WHEN CASE WHEN NOT (($3)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($3)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $3 ELSE NULL END)",
					[[1], ['source'], ['b', null]],
				]);
				const stored = () =>
					client.query(
						'SELECT label, tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
					);
				for (const setting of ['off', 'on'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(batch.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(conflict.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						expect((await stored()).rows).toStrictEqual([
							{ label: 'old', text: '{old,saved}', is_null: false },
						]);
					} else {
						await batch.execute();
						expect((await stored()).rows).toStrictEqual([
							{ label: 'batch', text: '{a,NULL}', is_null: true },
						]);
						await conflict.execute();
						expect((await stored()).rows).toStrictEqual([
							{ label: 'batch', text: '{b,NULL}', is_null: true },
						]);
					}
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps JSON cell nulls separate from native CTE nulls with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`SET plan_cache_mode = ${plan}`);
				const scoped = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const make = (second: string | null) =>
					scoped
						.withCte('cells')
						.fromUnnest(
							{
								title: ['a', second],
								meta: [{ nested: null }, { nested: 'ok' }],
							},
							{ title: 'text', meta: 'jsonb' },
						)
						.query((scope) => scope.select('cells'));
				const guarded = make(null);
				const jsonOnly = make('b');
				expect([guarded.dump().sql, guarded.dump().params]).toStrictEqual([
					"WITH cells AS (SELECT t.title AS title, t.meta AS meta FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS title, pg_catalog.unnest(CAST($2 AS jsonb[])) AS meta WHERE CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest cells: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t) SELECT cells.* FROM cells",
					[
						['a', null],
						[{ nested: null }, { nested: 'ok' }],
					],
				]);
				expect([jsonOnly.dump().sql, jsonOnly.dump().params]).toStrictEqual([
					'WITH cells AS (SELECT t.title AS title, t.meta AS meta FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS title, pg_catalog.unnest(CAST($2 AS jsonb[])) AS meta) AS t) SELECT cells.* FROM cells',
					[
						['a', 'b'],
						[{ nested: null }, { nested: 'ok' }],
					],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(guarded.all()).rejects.toMatchObject({
							code: '22P02',
						});
					} else {
						expect(await guarded.all()).toStrictEqual([
							{ title: 'a', meta: { nested: null } },
							{ title: null, meta: { nested: 'ok' } },
						]);
					}
					expect(await jsonOnly.all()).toStrictEqual([
						{ title: 'a', meta: { nested: null } },
						{ title: 'b', meta: { nested: 'ok' } },
					]);
				}
			} finally {
				await client.query('RESET array_nulls; RESET plan_cache_mode');
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards the second vector in a multi-column CTE with ordinality under %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY)',
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: arraySchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const query = db
					.withCte('src')
					.fromUnnest(
						{ id: [1, 2, 3], label: ['a', null, 'NULL'] },
						{ id: 'int4', label: 'text' },
					)
					.withIndex('ordinal')
					.query((scope) => scope.select('src'));
				const prefixed = db
					.withCte('chosen')
					.as(
						db
							.select('array_parameter_1338')
							.columns(['id'])
							.where(eq('id', 1)),
					)
					.withCte('src')
					.fromUnnest(
						{ id: [1, 2, 3], label: ['a', null, 'NULL'] },
						{ id: 'int4', label: 'text' },
					)
					.withIndex('ordinal')
					.query((scope) => scope.select('src'));
				expect([query.dump().sql, query.dump().params]).toStrictEqual([
					"WITH src AS (SELECT t.id AS id, t.label AS label, t.ordinality - 1 AS ordinal FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS label, pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS int4[])), pg_catalog.cardinality(CAST($2 AS text[])))) AS ordinality WHERE CASE WHEN NOT ((CAST($2 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest src: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t) SELECT src.* FROM src",
					[
						[1, 2, 3],
						['a', null, 'NULL'],
					],
				]);
				expect([prefixed.dump().sql, prefixed.dump().params]).toStrictEqual([
					"WITH chosen AS (SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.id = $1), src AS (SELECT t.id AS id, t.label AS label, t.ordinality - 1 AS ordinal FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id, pg_catalog.unnest(CAST($3 AS text[])) AS label, pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($2 AS int4[])), pg_catalog.cardinality(CAST($3 AS text[])))) AS ordinality WHERE CASE WHEN NOT ((CAST($3 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest src: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($3 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t) SELECT src.* FROM src",
					[1, [1, 2, 3], ['a', null, 'NULL']],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(query.all()).rejects.toMatchObject({ code: '22P02' });
						await expect(prefixed.all()).rejects.toMatchObject({
							code: '22P02',
						});
					} else {
						expect(await query.all()).toStrictEqual([
							{ id: 1, label: 'a', ordinal: 0n },
							{ id: 2, label: null, ordinal: 1n },
							{ id: 3, label: 'NULL', ordinal: 2n },
						]);
						expect(await prefixed.all()).toStrictEqual([
							{ id: 1, label: 'a', ordinal: 0n },
							{ id: 2, label: null, ordinal: 1n },
							{ id: 3, label: 'NULL', ordinal: 2n },
						]);
					}
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'keeps null elements and atomic writes with %s named plans',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`CREATE TEMP TABLE array_parameter_1338 (
					id integer PRIMARY KEY, label text, tags text[]
				)`);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1, 'a', ARRAY['initial','second']), (2, 'NULL', ARRAY['initial','second'])",
				);
				await client.query(
					'CREATE INDEX array_parameter_1338_label_idx ON array_parameter_1338(label)',
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: arraySchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const membership = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(any('label', ['a', null]));
				const pruned = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(any('label', ['a', null]))
					.limit(0);
				const inclusion = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(inArray('label', ['a', null]))
					.orderBy('id');
				const exclusion = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(not(inArray('label', ['a', null])))
					.orderBy('id');
				const source = db
					.withCte('src')
					.fromUnnest({ label: ['a', null, 'NULL'] }, { label: 'text' })
					.query((query) => query.select('src'));
				const unusedSource = db
					.withCte('src')
					.fromUnnest({ label: ['a', null, 'NULL'] }, { label: 'text' })
					.query((query) =>
						query
							.select('array_parameter_1338')
							.columns(['id'])
							.where(eq('id', 1)),
					);
				const update = db
					.withSchema('pg_temp')
					.update('array_parameter_1338')
					.where(eq('id', 1))
					.set({ tags: nativeArray(['a', null]) });
				const castedUpdate = db
					.withSchema('pg_temp')
					.update('array_parameter_1338')
					.where(eq('id', 1))
					.set({ tags: cast(param(['casted', null]), 'text[]') as never });
				expect(membership.dump()).toMatchObject({
					sql: anySql,
					params: [['a', null]],
				});
				expect([pruned.dump().sql, pruned.dump().params]).toStrictEqual([
					`${anySql} LIMIT 0`,
					[['a', null]],
				]);
				expect(inclusion.dump()).toMatchObject({
					sql: inSql,
					params: [['a', null]],
				});
				expect(exclusion.dump()).toMatchObject({
					sql: notInSql,
					params: [['a', null]],
				});
				expect(source.dump()).toMatchObject({
					sql: cteSql,
					params: [['a', null, 'NULL']],
				});
				expect([
					unusedSource.dump().sql,
					unusedSource.dump().params,
				]).toStrictEqual([
					"WITH src AS (SELECT t.label AS label FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS label WHERE CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('fromUnnest src: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS t) SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.id = $2",
					[['a', null, 'NULL'], 1],
				]);
				expect(update.dump()).toMatchObject({
					sql: setSql,
					params: [['a', null], 1],
				});
				expect([
					castedUpdate.dump().sql,
					castedUpdate.dump().params,
				]).toStrictEqual([
					"UPDATE pg_temp.array_parameter_1338 SET tags = CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END WHERE array_parameter_1338.id = $2",
					[['casted', null], 1],
				]);
				await client.query('SET enable_seqscan = off');
				const indexedPlan = await client.query({
					text: `EXPLAIN ${anySql}`,
					values: [['a', null]],
				});
				expect(
					indexedPlan.rows.map((row) => row['QUERY PLAN']).join('\n'),
				).toMatch(/Index Cond: \(label = ANY/);
				await client.query('RESET enable_seqscan');
				const stored = () =>
					client.query(
						'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
					);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					expect(await pruned.all()).toStrictEqual([]);
					expect(await unusedSource.all()).toStrictEqual([{ id: 1 }]);
					if (setting === 'off') {
						await expect(membership.all()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(inclusion.all()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(exclusion.all()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(source.all()).rejects.toMatchObject({ code: '22P02' });
						await expect(update.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(castedUpdate.execute()).rejects.toMatchObject({
							code: '22P02',
						});
						expect((await stored()).rows).toStrictEqual([
							{ text: '{casted,NULL}', is_null: true },
						]);
					} else {
						expect(await membership.all()).toStrictEqual([{ id: 1 }]);
						expect(await inclusion.all()).toStrictEqual([{ id: 1 }]);
						expect(await exclusion.all()).toStrictEqual([]);
						expect(await source.all()).toStrictEqual([
							{ label: 'a' },
							{ label: null },
							{ label: 'NULL' },
						]);
						await update.execute();
						expect((await stored()).rows).toStrictEqual([
							{ text: '{a,NULL}', is_null: true },
						]);
						await castedUpdate.execute();
						expect((await stored()).rows).toStrictEqual([
							{ text: '{casted,NULL}', is_null: true },
						]);
					}
					expect((await client.query('SHOW array_nulls')).rows).toStrictEqual([
						{ array_nulls: setting },
					]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; RESET enable_seqscan; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'checks inferred NQL expression arrays with %s named plans',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, tags text[])',
				);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1,NULL),(2,ARRAY['saved',NULL])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const model = schema({
					array_parameter_1338: {
						id: { type: 'integer', primaryKey: true },
						tags: { type: 'text', dbType: 'text[]', nullable: true },
					},
				});
				const compile = (source: string) => {
					const parsed = compileNql(source, model.model, undefined, {
						params: { fallback: ['a', null, 'NULL'] },
					});
					if (!parsed.success || !parsed.ast)
						throw new Error(JSON.stringify(parsed.errors));
					return adapter.compile(parsed.ast, { model: model.model });
				};
				const check = (param: number, label: string) =>
					`CASE WHEN CASE WHEN NOT ((CAST($${param} AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($${param} AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $${param} ELSE NULL END`;
				const coalesced = compile(
					'array_parameter_1338 | select id, coalesce(tags, :fallback) as v | order by id',
				);
				const cased = compile(
					'array_parameter_1338 | select id, case when id = 1 then :fallback else tags end as v | order by id',
				);
				const casedElse = compile(
					'array_parameter_1338 | select id, case when id = 2 then tags else :fallback end as v | order by id',
				);
				const casedElseUnused = compile(
					'array_parameter_1338 | where id = 2 | select id, case when id = 2 then tags else :fallback end as v',
				);
				const lagged = compile(
					'array_parameter_1338 | select id, lag(tags, 1, :fallback) over (order by id) as v | order by id',
				);
				const led = compile(
					'array_parameter_1338 | select id, lead(tags, 1, :fallback) over (order by id) as v | order by id',
				);
				const db = createOrm({ schema: model, adapter });
				const constructed = db
					.select('array_parameter_1338')
					.columns([
						array(cast(param(['a', 'b']), 'text[]'), param(['c', null])).as(
							'v',
						),
					]);
				const constructedInner = db
					.select('array_parameter_1338')
					.columns([
						array(cast(param(['a', null]), 'text[]'), param(['c', 'd'])).as(
							'v',
						),
					]);
				const scalarConstructed = db
					.select('array_parameter_1338')
					.columns([array(param('a'), param(null)).as('v')]);
				const nestedFunction = db.selectExpression(
					fn('cardinality', cast(param(['a', null]), 'text[]')),
				);
				const table = 'array_parameter_1338';
				expect([coalesced.sql, coalesced.parameters]).toStrictEqual([
					`SELECT ${table}.id, COALESCE(${table}.tags, ${check(1, 'coalesce')}) AS v FROM ${table} ORDER BY ${table}.id ASC`,
					[['a', null, 'NULL']],
				]);
				expect([cased.sql, cased.parameters]).toStrictEqual([
					`SELECT ${table}.id, CASE WHEN ${table}.id = $1 THEN ${check(2, 'case')} ELSE ${table}.tags END AS v FROM ${table} ORDER BY ${table}.id ASC`,
					[1, ['a', null, 'NULL']],
				]);
				expect([casedElse.sql, casedElse.parameters]).toStrictEqual([
					`SELECT ${table}.id, CASE WHEN ${table}.id = $1 THEN ${table}.tags ELSE ${check(2, 'case')} END AS v FROM ${table} ORDER BY ${table}.id ASC`,
					[2, ['a', null, 'NULL']],
				]);
				expect([casedElseUnused.sql, casedElseUnused.parameters]).toStrictEqual(
					[
						`SELECT ${table}.id, CASE WHEN ${table}.id = $1 THEN ${table}.tags ELSE ${check(2, 'case')} END AS v FROM ${table} WHERE ${table}.id = $3`,
						[2, ['a', null, 'NULL'], 2],
					],
				);
				for (const [compiled, label] of [
					[lagged, 'lag'],
					[led, 'lead'],
				] as const)
					expect([compiled.sql, compiled.parameters]).toStrictEqual([
						`SELECT ${table}.id, ${label}(${table}.tags, $1, ${check(2, label)}) OVER (ORDER BY ${table}.id ASC) AS v FROM ${table} ORDER BY ${table}.id ASC`,
						[1, ['a', null, 'NULL']],
					]);
				expect([
					constructed.dump().sql,
					constructed.dump().params,
				]).toStrictEqual([
					`SELECT ARRAY[CAST($1 AS text[]), ${check(2, 'array constructor')}] AS v FROM ${table}`,
					[
						['a', 'b'],
						['c', null],
					],
				]);
				expect([
					constructedInner.dump().sql,
					constructedInner.dump().params,
				]).toStrictEqual([
					`SELECT ARRAY[CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END, $2] AS v FROM ${table}`,
					[
						['a', null],
						['c', 'd'],
					],
				]);
				expect([
					scalarConstructed.dump().sql,
					scalarConstructed.dump().params,
				]).toStrictEqual([
					`SELECT ARRAY[$1, $2] AS v FROM ${table}`,
					['a', null],
				]);
				expect([nestedFunction.sql, nestedFunction.parameters]).toStrictEqual([
					"SELECT cardinality(CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END)",
					[['a', null]],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					expect(await scalarConstructed.all()).toStrictEqual([
						{ v: ['a', null] },
						{ v: ['a', null] },
					]);
					expect(await adapter.execute(casedElseUnused)).toStrictEqual([
						{ id: 2, v: ['saved', null] },
					]);
					if (setting === 'off') {
						for (const compiled of [coalesced, cased, casedElse, lagged, led])
							await expect(adapter.execute(compiled)).rejects.toMatchObject({
								code: '22P02',
							});
						await expect(constructed.all()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(constructedInner.all()).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(nestedFunction.execute()).rejects.toMatchObject({
							code: '22P02',
						});
					} else {
						expect(await adapter.execute(coalesced)).toStrictEqual([
							{ id: 1, v: ['a', null, 'NULL'] },
							{ id: 2, v: ['saved', null] },
						]);
						expect(await adapter.execute(cased)).toStrictEqual([
							{ id: 1, v: ['a', null, 'NULL'] },
							{ id: 2, v: ['saved', null] },
						]);
						expect(await adapter.execute(casedElse)).toStrictEqual([
							{ id: 1, v: ['a', null, 'NULL'] },
							{ id: 2, v: ['saved', null] },
						]);
						expect(await adapter.execute(lagged)).toStrictEqual([
							{ id: 1, v: ['a', null, 'NULL'] },
							{ id: 2, v: null },
						]);
						expect(await adapter.execute(led)).toStrictEqual([
							{ id: 1, v: ['saved', null] },
							{ id: 2, v: ['a', null, 'NULL'] },
						]);
						expect(await constructed.all()).toStrictEqual([
							{
								v: [
									['a', 'b'],
									['c', null],
								],
							},
							{
								v: [
									['a', 'b'],
									['c', null],
								],
							},
						]);
						expect(await constructedInner.all()).toStrictEqual([
							{
								v: [
									['a', null],
									['c', 'd'],
								],
							},
							{
								v: [
									['a', null],
									['c', 'd'],
								],
							},
						]);
						expect(await nestedFunction.execute()).toStrictEqual([
							{ cardinality: 2 },
						]);
					}
					expect(
						await adapter.execute(
							compile(
								'array_parameter_1338 | where id = 2 | select coalesce(tags, :fallback) as v',
							),
						),
					).toStrictEqual([{ v: ['saved', null] }]);
					expect(
						await adapter.execute(
							compile(
								'array_parameter_1338 | where id = 2 | select case when id = 1 then :fallback else tags end as v',
							),
						),
					).toStrictEqual([{ v: ['saved', null] }]);
					expect(
						await adapter.execute(
							compile(
								'array_parameter_1338 | select lag(tags, 0, :fallback) over (order by id) as v | order by id',
							),
						),
					).toStrictEqual([{ v: null }, { v: ['saved', null] }]);
					expect(
						await adapter.execute(
							compile(
								'array_parameter_1338 | select lead(tags, 0, :fallback) over (order by id) as v | order by id',
							),
						),
					).toStrictEqual([{ v: null }, { v: ['saved', null] }]);
					expect(
						(
							await client.query(
								'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 2',
							)
						).rows,
					).toStrictEqual([{ text: '{saved,NULL}', is_null: true }]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'leaves mixed array expression parameters untyped with %s named plans',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_mixed_1338 (id integer PRIMARY KEY, smalls smallint[], ints integer[])',
				);
				await client.query(
					'INSERT INTO array_mixed_1338 VALUES (1, ARRAY[1,2]::smallint[], NULL), (2, NULL, ARRAY[3,4]::integer[])',
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const model = schema({
					array_mixed_1338: {
						id: { type: 'integer', primaryKey: true },
						smalls: { type: 'text', dbType: 'smallint[]', nullable: true },
						ints: { type: 'text', dbType: 'integer[]', nullable: true },
					},
				});
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const compile = (source: string) => {
					const parsed = compileNql(source, model.model, undefined, {
						params: { fallback: [40000, null] },
					});
					if (!parsed.success || !parsed.ast)
						throw new Error(JSON.stringify(parsed.errors));
					return adapter.compile(parsed.ast, { model: model.model });
				};
				const coalesced = compile(
					'array_mixed_1338 | select id, coalesce(smalls, ints, :fallback) as v | order by id',
				);
				const cased = compile(
					'array_mixed_1338 | select id, case when id = 1 then smalls when id = 2 then ints else :fallback end as v | order by id',
				);
				const constructed = createOrm({
					schema: model,
					adapter,
				}).selectExpression(
					array(
						cast(param([1, 2]), 'smallint[]'),
						cast(param([3, 4]), 'integer[]'),
						param([40000, null]),
					).as('v'),
				);
				expect([coalesced.sql, coalesced.parameters]).toStrictEqual([
					'SELECT array_mixed_1338.id, COALESCE(array_mixed_1338.smalls, array_mixed_1338.ints, $1) AS v FROM array_mixed_1338 ORDER BY array_mixed_1338.id ASC',
					[[40000, null]],
				]);
				expect([cased.sql, cased.parameters]).toStrictEqual([
					'SELECT array_mixed_1338.id, CASE WHEN array_mixed_1338.id = $1 THEN array_mixed_1338.smalls WHEN array_mixed_1338.id = $2 THEN array_mixed_1338.ints ELSE $3 END AS v FROM array_mixed_1338 ORDER BY array_mixed_1338.id ASC',
					[1, 2, [40000, null]],
				]);
				expect([constructed.sql, constructed.parameters]).toStrictEqual([
					'SELECT ARRAY[CAST($1 AS smallint[]), CAST($2 AS integer[]), $3] AS v',
					[
						[1, 2],
						[3, 4],
						[40000, null],
					],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(adapter.execute(coalesced)).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(adapter.execute(cased)).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(constructed.execute()).rejects.toMatchObject({
							code: '22P02',
						});
					} else {
						expect(await adapter.execute(coalesced)).toStrictEqual([
							{ id: 1, v: [1, 2] },
							{ id: 2, v: [3, 4] },
						]);
						expect(await adapter.execute(cased)).toStrictEqual([
							{ id: 1, v: [1, 2] },
							{ id: 2, v: [3, 4] },
						]);
						expect(await constructed.execute()).toStrictEqual([
							{
								v: [
									[1, 2],
									[3, 4],
									[40000, null],
								],
							},
						]);
					}
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_mixed_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'checks rectangular native array ranks with %s named plans',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, tags text[])',
				);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1,ARRAY['initial','second'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				const db = createOrm({
					schema: arraySchema,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				}).withSchema('pg_temp');
				const coordinates = [
					{ rank: 2, subscript: '[1][2]', text: '{{a,NULL}}' },
					{ rank: 3, subscript: '[1][1][2]', text: '{{{a,NULL}}}' },
					{ rank: 4, subscript: '[1][1][1][2]', text: '{{{{a,NULL}}}}' },
					{ rank: 5, subscript: '[1][1][1][1][2]', text: '{{{{{a,NULL}}}}}' },
					{
						rank: 6,
						subscript: '[1][1][1][1][1][2]',
						text: '{{{{{{a,NULL}}}}}}',
					},
				] as const;
				for (const { rank, subscript, text } of coordinates) {
					let values: unknown = ['a', null];
					for (let depth = 1; depth < rank; depth++) values = [values];
					const update = db
						.update('array_parameter_1338')
						.where(eq('id', 1))
						.set({ tags: nativeArray(values as unknown[]) });
					const expectedSql = `UPDATE pg_temp.array_parameter_1338 SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (($1)${subscript} IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE array_parameter_1338.id = $2`;
					expect([update.dump().sql, update.dump().params]).toStrictEqual([
						expectedSql,
						[values, 1],
					]);
					for (const setting of ['on', 'off'] as const) {
						await client.query(`SET array_nulls = ${setting}`);
						if (setting === 'off') {
							await expect(update.execute()).rejects.toMatchObject({
								code: '22P02',
							});
						} else {
							await update.execute();
						}
						expect(
							(
								await client.query(
									`SELECT tags::text AS text, tags${subscript} IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1`,
								)
							).rows,
						).toStrictEqual([{ text, is_null: true }]);
					}
				}
				const dense = [
					['a', null],
					['b', null],
				];
				const denseUpdate = db
					.update('array_parameter_1338')
					.where(eq('id', 1))
					.set({ tags: nativeArray(dense) });
				expect([
					denseUpdate.dump().sql,
					denseUpdate.dump().params,
				]).toStrictEqual([
					"UPDATE pg_temp.array_parameter_1338 SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest($1) AS value, pg_catalog.generate_series(1, pg_catalog.cardinality($1)) AS position) AS bound_cells WHERE pg_catalog.get_bit('x5'::pg_catalog.varbit, CAST(position AS pg_catalog.int4) OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE array_parameter_1338.id = $2",
					[dense, 1],
				]);
				await client.query('SET array_nulls = on');
				await denseUpdate.execute();
				expect(
					(
						await client.query(
							'SELECT tags::text AS text, tags[2][2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
						)
					).rows,
				).toStrictEqual([{ text: '{{a,NULL},{b,NULL}}', is_null: true }]);
				await client.query('SET array_nulls = off');
				await expect(denseUpdate.execute()).rejects.toMatchObject({
					code: '22P02',
				});
				expect(
					(
						await client.query(
							'SELECT tags::text AS text, tags[2][2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
						)
					).rows,
				).toStrictEqual([{ text: '{{a,NULL},{b,NULL}}', is_null: true }]);
				const later = [
					['NULL', 'b'],
					['c', null],
				];
				const laterUpdate = db
					.update('array_parameter_1338')
					.where(eq('id', 1))
					.set({ tags: nativeArray(later) });
				expect([
					laterUpdate.dump().sql,
					laterUpdate.dump().params,
				]).toStrictEqual([
					"UPDATE pg_temp.array_parameter_1338 SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $1)) SELECT CASE WHEN CASE WHEN NOT (($1)[2][2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array assignment: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $1 ELSE NULL END) WHERE array_parameter_1338.id = $2",
					[later, 1],
				]);
				await client.query('SET array_nulls = on');
				await laterUpdate.execute();
				expect(
					(
						await client.query(
							'SELECT tags::text AS text, tags[2][2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
						)
					).rows,
				).toStrictEqual([{ text: '{{"NULL",b},{c,NULL}}', is_null: true }]);
				await client.query('SET array_nulls = off');
				await expect(laterUpdate.execute()).rejects.toMatchObject({
					code: '22P02',
				});
				expect(
					(
						await client.query(
							'SELECT tags::text AS text, tags[2][2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
						)
					).rows,
				).toStrictEqual([{ text: '{{"NULL",b},{c,NULL}}', is_null: true }]);
				const missing = new Array<string | null>(2);
				missing[0] = 'a';
				for (const values of [['a', undefined], missing]) {
					const update = db
						.update('array_parameter_1338')
						.where(eq('id', 1))
						.set({ tags: nativeArray(values) });
					expect(update.dump().sql).toBe(setSql);
					await client.query('SET array_nulls = on');
					await update.execute();
					expect(
						(
							await client.query(
								'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
							)
						).rows,
					).toStrictEqual([{ text: '{a,NULL}', is_null: true }]);
					await client.query('SET array_nulls = off');
					await expect(update.execute()).rejects.toMatchObject({
						code: '22P02',
					});
					expect(
						(
							await client.query(
								'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
							)
						).rows,
					).toStrictEqual([{ text: '{a,NULL}', is_null: true }]);
				}
				let rankSeven: unknown = ['a', null];
				for (let depth = 1; depth < 7; depth++) rankSeven = [rankSeven];
				for (const [values, code] of [
					[rankSeven, '54000'],
					[[['a', null], ['b']], '22P02'],
				] as const) {
					const invalid = db
						.update('array_parameter_1338')
						.where(eq('id', 1))
						.set({ tags: nativeArray(values as unknown[]) });
					const pruned =
						code === '22P02'
							? db
									.update('array_parameter_1338')
									.where(eq('id', 999))
									.set({ tags: nativeArray(values as unknown as unknown[]) })
							: undefined;
					expect([invalid.dump().sql, invalid.dump().params]).toStrictEqual([
						'UPDATE pg_temp.array_parameter_1338 SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $1)) SELECT $1) WHERE array_parameter_1338.id = $2',
						[values, 1],
					]);
					for (const setting of ['on', 'off'] as const) {
						await client.query(`SET array_nulls = ${setting}`);
						if (pruned) {
							expect([pruned.dump().sql, pruned.dump().params]).toStrictEqual([
								'UPDATE pg_temp.array_parameter_1338 SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $1)) SELECT $1) WHERE array_parameter_1338.id = $2',
								[values, 999],
							]);
							await expect(pruned.execute()).rejects.toMatchObject({
								code: '22P02',
								message: 'malformed array literal: "{{"a",NULL},{"b"}}"',
							});
						}
						await expect(invalid.execute()).rejects.toMatchObject(
							code === '22P02'
								? {
										code,
										message: 'malformed array literal: "{{"a",NULL},{"b"}}"',
									}
								: { code },
						);
						expect(
							(
								await client.query(
									'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
								)
							).rows,
						).toStrictEqual([{ text: '{a,NULL}', is_null: true }]);
					}
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'checks later corrupt native cells after array_nulls returns to on with %s',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					`SET plan_cache_mode = ${plan}; SET array_nulls = on`,
				);
				await client.query(`DROP DOMAIN IF EXISTS pg_temp.toggled_text_1338; CREATE OR REPLACE FUNCTION pg_temp.array_toggle_1338(value text) RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  IF value = 'flip' THEN PERFORM pg_catalog.set_config('array_nulls', 'off', true); END IF;
  IF value = 'restore' THEN PERFORM pg_catalog.set_config('array_nulls', 'on', true); END IF;
  RETURN true;
END $$; CREATE DOMAIN pg_temp.toggled_text_1338 AS text CHECK (pg_temp.array_toggle_1338(VALUE))`);
				const values = [['start', null, 'flip', null, 'restore']];
				expect(
					(
						await client.query(
							"SELECT CAST($1 AS pg_temp.toggled_text_1338[])::text AS bound, current_setting('array_nulls') AS setting",
							[values],
						)
					).rows,
				).toStrictEqual([
					{ bound: '{{start,NULL,flip,"NULL",restore}}', setting: 'on' },
				]);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
					model: arraySchema.model,
				});
				const query = adapter.compileSelectExpression({
					kind: 'cast',
					typeName: 'pg_temp.toggled_text_1338[]',
					expr: { kind: 'param', value: values },
				});
				expect([query.sql, query.parameters]).toStrictEqual([
					"SELECT CAST(CASE WHEN CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_temp.toggled_text_1338[])) AS value, pg_catalog.generate_series(1, pg_catalog.cardinality(CAST($1 AS pg_temp.toggled_text_1338[]))) AS position) AS bound_cells WHERE pg_catalog.get_bit('x50'::pg_catalog.varbit, CAST(position AS pg_catalog.int4) OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_temp.toggled_text_1338[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS pg_temp.toggled_text_1338[]) ELSE NULL END AS pg_temp.toggled_text_1338[])",
					[values],
				]);
				await expect(adapter.execute(query)).rejects.toMatchObject({
					code: '22P02',
				});
				expect((await client.query('SHOW array_nulls')).rows).toStrictEqual([
					{ array_nulls: 'on' },
				]);
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP DOMAIN IF EXISTS pg_temp.toggled_text_1338; DROP FUNCTION IF EXISTS pg_temp.array_toggle_1338(text)',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'executes privately captured public compiled arrays with %s named plans',
		async (plan) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, tags text[])',
				);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1,ARRAY['initial','second'])",
				);
				await client.query(`SET plan_cache_mode = ${plan}`);
				await client.query('SET array_nulls = off');
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
					managedTransactions: true,
				});
				const db = createOrm({ schema: arraySchema, adapter });
				const original = ['a', 'b'];
				const update = adapter.compileUpdate(
					{
						type: 'update',
						table: 'array_parameter_1338',
						set: { tags: original },
						where: eq('id', 1),
					},
					{ model: arraySchema.model, schemaName: 'pg_temp' },
				);
				expect([update.sql, update.parameters]).toStrictEqual([
					'UPDATE pg_temp.array_parameter_1338 SET tags = (WITH bound_array_type AS (SELECT COALESCE((NULL::pg_temp.array_parameter_1338).tags, $1)) SELECT $1) WHERE array_parameter_1338.id = $2',
					[['a', 'b'], 1],
				]);
				expect(Object.isFrozen(update.parameters)).toBe(true);
				(update.parameters[0] as (string | null)[])[1] = null;
				original[0] = 'changed';
				await adapter.execute(update);
				const stored = () =>
					client.query(
						'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
					);
				expect((await stored()).rows).toStrictEqual([
					{ text: '{a,b}', is_null: false },
				]);
				const nullable = ['c', null];
				const guarded = adapter.compileUpdate(
					{
						type: 'update',
						table: 'array_parameter_1338',
						set: { tags: nullable },
						where: eq('id', 1),
					},
					{ model: arraySchema.model, schemaName: 'pg_temp' },
				);
				expect([guarded.sql, guarded.parameters]).toStrictEqual([
					setSql,
					[['c', null], 1],
				]);
				(guarded.parameters[0] as unknown[])[1] = 'visible';
				nullable[0] = 'changed';
				await expect(adapter.execute(guarded)).rejects.toMatchObject({
					code: '22P02',
				});
				expect((await stored()).rows).toStrictEqual([
					{ text: '{a,b}', is_null: false },
				]);
				const selected = ['x', 'y'];
				const direct = adapter.compileSelectExpression(
					cast(param(selected), 'text[]').intent,
					{ model: arraySchema.model },
				);
				expect([direct.sql, direct.parameters]).toStrictEqual([
					'SELECT CAST($1 AS text[])',
					[['x', 'y']],
				]);
				(direct.parameters[0] as unknown[])[1] = null;
				selected[0] = 'changed';
				expect(await adapter.execute(direct)).toStrictEqual([
					{ text: ['x', 'y'] },
				]);
				const fromOrm = db.selectExpression(cast(param(['m', 'n']), 'text[]'));
				(fromOrm.parameters[0] as unknown[])[1] = null;
				expect(await fromOrm.execute()).toStrictEqual([{ text: ['m', 'n'] }]);
				const nullableExpression = ['m', null];
				const withNull = db.selectExpression(
					cast(param(nullableExpression), 'text[]'),
				);
				expect([withNull.sql, withNull.parameters]).toStrictEqual([
					"SELECT CAST(CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END AS text[])",
					[['m', null]],
				]);
				(withNull.parameters[0] as unknown[])[1] = 'published';
				nullableExpression[0] = 'changed';
				await expect(withNull.execute()).rejects.toMatchObject({
					code: '22P02',
				});
				const directNullableSource = ['q', null];
				const directNullable = adapter.compileSelectExpression(
					cast(param(directNullableSource), 'text[]').intent,
					{ model: arraySchema.model },
				);
				expect([directNullable.sql, directNullable.parameters]).toStrictEqual([
					"SELECT CAST(CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END AS text[])",
					[['q', null]],
				]);
				(directNullable.parameters[0] as unknown[])[1] = 'published';
				directNullableSource[0] = 'changed';
				await expect(adapter.execute(directNullable)).rejects.toMatchObject({
					code: '22P02',
				});
				await expect(
					(async () => {
						for await (const _row of adapter.stream(directNullable)) {
						}
					})(),
				).rejects.toMatchObject({ code: '22P02' });
				await client.query('SET array_nulls = on');
				expect(await withNull.execute()).toStrictEqual([{ text: ['m', null] }]);
				expect(await adapter.execute(directNullable)).toStrictEqual([
					{ text: ['q', null] },
				]);
				await client.query('SET array_nulls = off');
				const ordinary = adapter.compile(
					planQuery(
						{
							type: 'select',
							from: 'array_parameter_1338',
							select: { type: 'fields', fields: ['id'] },
							where: eq('tags', param(['a', 'b'])),
						},
						arraySchema.model,
					),
					{ model: arraySchema.model },
				);
				expect([ordinary.sql, ordinary.parameters]).toStrictEqual([
					'SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags = $1',
					[['a', 'b']],
				]);
				(ordinary.parameters[0] as unknown[])[1] = null;
				expect(await adapter.execute(ordinary)).toStrictEqual([{ id: 1 }]);
				const streamed: unknown[] = [];
				for await (const row of adapter.stream(direct)) streamed.push(row);
				expect(streamed).toStrictEqual([{ text: ['x', 'y'] }]);
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards portable array IN operands with %s named plans',
		async (mode) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, tags text[])',
				);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1,ARRAY['c',NULL]),(2,ARRAY['a','b'])",
				);
				await client.query(`SET plan_cache_mode = ${mode}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const capabilities = {
					...POSTGRESQL_CAPABILITIES,
					supportsArrayType: false,
				};
				const values = [
					['a', 'b'],
					['c', null],
				];
				const compile = (
					negated: boolean,
					items: (string | null)[][] = values,
					direct = false,
				) => {
					const condition = inArray('tags', items);
					const intent: QueryIntent = {
						type: 'select',
						from: 'array_parameter_1338',
						select: { type: 'fields', fields: ['id'] },
						where: direct
							? { kind: 'in', field: 'tags', values: items, not: negated }
							: negated
								? not(condition)
								: condition,
					};
					return adapter.compile(
						planQuery(intent, arraySchema.model, {
							dialectCapabilities: capabilities,
						}),
						{ model: arraySchema.model, dialectCapabilities: capabilities },
					);
				};
				const positive = compile(false);
				const negative = compile(true);
				const firstNull = [values[1]!, values[0]!];
				const positiveFirst = compile(false, firstNull);
				const negativeDirect = compile(true, firstNull, true);
				const negativeDirectSecond = compile(true, values, true);
				const check = (number: number) =>
					`CASE WHEN CASE WHEN NOT ((CAST($${number} AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('in list: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($${number} AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $${number} ELSE NULL END`;
				expect([positive.sql, positive.parameters]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags IN ($1, ${check(2)})`,
					values,
				]);
				expect([negative.sql, negative.parameters]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE NOT (array_parameter_1338.tags IN ($1, ${check(2)}))`,
					values,
				]);
				expect([positiveFirst.sql, positiveFirst.parameters]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags IN (${check(1)}, $2)`,
					firstNull,
				]);
				expect([negativeDirect.sql, negativeDirect.parameters]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags NOT IN (${check(1)}, $2)`,
					firstNull,
				]);
				expect([
					negativeDirectSecond.sql,
					negativeDirectSecond.parameters,
				]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags NOT IN ($1, ${check(2)})`,
					values,
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						await expect(adapter.execute(positive)).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(adapter.execute(negative)).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(adapter.execute(positiveFirst)).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(adapter.execute(negativeDirect)).rejects.toMatchObject(
							{
								code: '22P02',
							},
						);
						await expect(
							adapter.execute(negativeDirectSecond),
						).rejects.toMatchObject({ code: '22P02' });
					} else {
						expect(await adapter.execute(positive)).toStrictEqual([
							{ id: 1 },
							{ id: 2 },
						]);
						expect(await adapter.execute(negative)).toStrictEqual([]);
						expect(await adapter.execute(positiveFirst)).toStrictEqual([
							{ id: 1 },
							{ id: 2 },
						]);
						expect(await adapter.execute(negativeDirect)).toStrictEqual([]);
						expect(await adapter.execute(negativeDirectSecond)).toStrictEqual(
							[],
						);
					}
					expect(
						(
							await client.query(
								'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
							)
						).rows,
					).toStrictEqual([{ text: '{c,NULL}', is_null: true }]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'] as const)(
		'guards array comparisons and independent bounds with %s named plans',
		async (mode) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(
					'CREATE TEMP TABLE array_parameter_1338 (id integer PRIMARY KEY, tags text[])',
				);
				await client.query(
					"INSERT INTO array_parameter_1338 VALUES (1,ARRAY['a',NULL]),(2,ARRAY['a','NULL'])",
				);
				await client.query(`SET plan_cache_mode = ${mode}`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const db = createOrm({ schema: arraySchema, adapter });
				const check = (number: number, label: string) =>
					`CASE WHEN CASE WHEN NOT ((CAST($${number} AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($${number} AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN $${number} ELSE NULL END`;
				const projected = [
					db
						.select('array_parameter_1338')
						.columns([
							'id',
							op('=', exprRef('tags'), param(['a', null])).as('matches'),
						])
						.orderBy('id'),
					db
						.select('array_parameter_1338')
						.columns([
							'id',
							op('=', param(['a', null]), exprRef('tags')).as('matches'),
						])
						.orderBy('id'),
					db
						.select('array_parameter_1338')
						.columns([
							'id',
							op(
								'=',
								exprRef('array_parameter_1338.tags'),
								param(['a', null]),
							).as('matches'),
						])
						.orderBy('id'),
					db
						.select('array_parameter_1338')
						.columns([
							'id',
							op(
								'=',
								param(['a', null]),
								exprRef('array_parameter_1338.tags'),
							).as('matches'),
						])
						.orderBy('id'),
				];
				const filtered = [
					db
						.select('array_parameter_1338')
						.columns(['id'])
						.where(op('=', exprRef('tags'), param(['a', null])))
						.orderBy('id'),
					db
						.select('array_parameter_1338')
						.columns(['id'])
						.where(op('=', param(['a', null]), exprRef('tags')))
						.orderBy('id'),
				];
				const castCompared = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(cast(exprRef('tags'), 'text[]').eq(param(['a', null])))
					.orderBy('id');
				const directCompared = db
					.select('array_parameter_1338')
					.columns(['id'])
					.where(eq('tags', param(['a', null])))
					.orderBy('id');
				const range = [
					db
						.select('array_parameter_1338')
						.columns(['id'])
						.where(rangeContains('tags', param(['a', null]))),
					db
						.select('array_parameter_1338')
						.columns(['id'])
						.where(rangeOverlaps('tags', param(['a', null]))),
					db
						.select('array_parameter_1338')
						.columns(['id'])
						.where(rangeContainedBy('tags', param(['a', null]))),
				];
				const between = (
					lower: (string | null)[],
					upper: (string | null)[],
				) => {
					const intent = {
						type: 'select',
						from: 'array_parameter_1338',
						select: { type: 'fields', fields: ['id'] },
						where: {
							kind: 'range',
							field: 'tags',
							operator: 'between',
							value: { lower, upper },
						},
					} as QueryIntent;
					return adapter.compile(planQuery(intent, arraySchema.model), {
						model: arraySchema.model,
					});
				};
				const lower = between(['a', null], ['z', 'z']);
				const upper = between(['a', ''], ['z', null]);
				for (const [index, query] of projected.entries())
					expect([query.dump().sql, query.dump().params]).toStrictEqual([
						`SELECT array_parameter_1338.id, ${index % 2 === 0 ? `${index > 1 ? 'array_parameter_1338.' : ''}tags = ${check(1, 'operator')}` : `${check(1, 'operator')} = ${index > 1 ? 'array_parameter_1338.' : ''}tags`} AS matches FROM array_parameter_1338 ORDER BY array_parameter_1338.id ASC`,
						[['a', null]],
					]);
				for (const [index, query] of filtered.entries())
					expect([query.dump().sql, query.dump().params]).toStrictEqual([
						`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE ${index === 0 ? `array_parameter_1338.tags = ${check(1, 'operator')}` : `${check(1, 'operator')} = array_parameter_1338.tags`} ORDER BY array_parameter_1338.id ASC`,
						[['a', null]],
					]);
				expect([
					castCompared.dump().sql,
					castCompared.dump().params,
				]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE CAST(array_parameter_1338.tags AS text[]) = ${check(1, 'comparison')} ORDER BY array_parameter_1338.id ASC`,
					[['a', null]],
				]);
				expect([
					directCompared.dump().sql,
					directCompared.dump().params,
				]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags = ${check(1, 'comparison')} ORDER BY array_parameter_1338.id ASC`,
					[['a', null]],
				]);
				for (const [index, query] of range.entries())
					expect([query.dump().sql, query.dump().params]).toStrictEqual([
						`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags ${['@>', '&&', '<@'][index]} ${check(1, 'range')}`,
						[['a', null]],
					]);
				expect([lower.sql, lower.parameters]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags BETWEEN ${check(1, 'between')} AND $2`,
					[
						['a', null],
						['z', 'z'],
					],
				]);
				expect([upper.sql, upper.parameters]).toStrictEqual([
					`SELECT array_parameter_1338.id FROM array_parameter_1338 WHERE array_parameter_1338.tags BETWEEN $1 AND ${check(2, 'between')}`,
					[
						['a', ''],
						['z', null],
					],
				]);
				for (const setting of ['on', 'off'] as const) {
					await client.query(`SET array_nulls = ${setting}`);
					if (setting === 'off') {
						for (const query of [
							...projected,
							...filtered,
							castCompared,
							directCompared,
							...range,
						])
							await expect(query.all()).rejects.toMatchObject({
								code: '22P02',
							});
						await expect(adapter.execute(lower)).rejects.toMatchObject({
							code: '22P02',
						});
						await expect(adapter.execute(upper)).rejects.toMatchObject({
							code: '22P02',
						});
					} else {
						for (const query of projected)
							expect(await query.all()).toStrictEqual([
								{ id: 1, matches: true },
								{ id: 2, matches: false },
							]);
						for (const query of filtered)
							expect(await query.all()).toStrictEqual([{ id: 1 }]);
						expect(await castCompared.all()).toStrictEqual([{ id: 1 }]);
						expect(await directCompared.all()).toStrictEqual([{ id: 1 }]);
						expect(await range[0]!.all()).toStrictEqual([]);
						expect(await range[1]!.all()).toStrictEqual([{ id: 1 }, { id: 2 }]);
						expect(await range[2]!.all()).toStrictEqual([]);
						expect(await adapter.execute(lower)).toStrictEqual([{ id: 1 }]);
						expect(await adapter.execute(upper)).toStrictEqual([
							{ id: 1 },
							{ id: 2 },
						]);
					}
					expect(
						(
							await client.query(
								'SELECT tags::text AS text, tags[2] IS NULL AS is_null FROM array_parameter_1338 WHERE id = 1',
							)
						).rows,
					).toStrictEqual([{ text: '{a,NULL}', is_null: true }]);
				}
			} finally {
				await client.query(
					'RESET array_nulls; RESET plan_cache_mode; DROP TABLE IF EXISTS pg_temp.array_parameter_1338',
				);
				client.release();
			}
		},
	);
});

type Rows = Record<string, unknown>[];
const rows = (n: number, cell: (id: number) => Record<string, unknown>): Rows =>
	Array.from({ length: n }, (_, i) => ({ id: i + 1, ...cell(i + 1) }));

const bitmapGuard = (label: string, array: string, mask: string) =>
	`CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(${array}) AS value, pg_catalog.generate_subscripts(${array}, 1) AS position) AS bound_cells WHERE pg_catalog.get_bit('${mask}'::pg_catalog.varbit, position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(${array})) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END`;

const makeOrm = (pool: Awaited<ReturnType<typeof getTestPool>>) =>
	createOrm({
		schema: db,
		adapter: createPgAdapter(pool, { model: db.model, schemaName: SCHEMA }),
	});

describe('JSON text in column-array writes (#1344 and #1293)', () => {
	const scope = 'json_array_transport';
	const definition = schema({
		docs: {
			id: { type: 'integer', primaryKey: true },
			doc: 'json',
			note: 'text',
		},
		converted: {
			id: { type: 'integer', primaryKey: true },
			doc: 'json',
			note: 'text',
		},
		integer: { id: { type: 'integer', primaryKey: true }, doc: 'json' },
		text: { id: { type: 'integer', primaryKey: true }, doc: 'json' },
		feed: { id: { type: 'integer', primaryKey: true }, label: 'text' },
		archive: { id: { type: 'integer', primaryKey: true }, label: 'text' },
		keyed: { k: 'json', doc: 'json' },
		t: {
			id: { type: 'integer', primaryKey: true },
			a: { type: 'json', nullable: true },
			b: { type: 'json', dbType: '', nullable: true },
			c: 'json',
			note: 'text',
		},
	});
	const first = ' { "dupe": 1, "dupe": 2 } ';
	const second = '\n{"dupe": 3,  "dupe": 4}\t';
	const escaped = String.raw` { "escape": "\u0000" } `;
	const ids = Array.from({ length: 51 }, (_, index) => index + 1);
	const input = ids.map((id) => ({
		id,
		doc: id === 2 ? param(second) : first,
	}));
	const inputDocuments = [first, second, ...Array<string>(49).fill(first)];
	let pool: Awaited<ReturnType<typeof getTestPool>>;
	let client: PoolClient;

	function database() {
		return createOrm({
			schema: definition,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				model: definition.model,
				schemaName: scope,
			}),
		});
	}

	const assignment = (
		table: 'docs' | 'converted',
		json = 'dbsp_array.dbsp_value1',
	) => {
		const refusal = `(pg_catalog.jsonb_populate_record(NULL::"json_array_transport"."${table}", '[]'::pg_catalog.jsonb)).doc`;
		return [
			"CASE WHEN 'jsonb'::pg_catalog.regtype OPERATOR(pg_catalog.<>) 'pg_catalog.jsonb'::pg_catalog.regtype",
			`THEN ${refusal}`,
			"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value1) OPERATOR(pg_catalog.=) 'pg_catalog.jsonb'::pg_catalog.regtype THEN dbsp_array.dbsp_value1",
			`WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value1) OPERATOR(pg_catalog.=) 'pg_catalog.json'::pg_catalog.regtype THEN ${json}`,
			"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value1) OPERATOR(pg_catalog.=) 'pg_catalog.text'::pg_catalog.regtype",
			`THEN CASE WHEN dbsp_array.dbsp_value1 IS NULL THEN dbsp_array.dbsp_value1 ELSE (pg_catalog.json_populate_record(NULL::"json_array_transport"."${table}", pg_catalog.json_build_object('doc', CAST(CAST(CAST(dbsp_array.dbsp_value1 AS pg_catalog.text) AS pg_catalog.jsonb) AS pg_catalog.text)))).doc END`,
			`ELSE ${refusal} END`,
		].join(' ');
	};
	const typedDoc =
		"CAST(CASE WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value1) OPERATOR(pg_catalog.=) 'pg_catalog.text'::pg_catalog.regtype THEN CAST(CAST(dbsp_array.dbsp_value1 AS pg_catalog.text) AS pg_catalog.jsonb) ELSE pg_catalog.to_jsonb(dbsp_array.dbsp_value1) END AS jsonb)";
	const from = (table: 'docs' | 'converted', id = 1, doc = 2) =>
		`FROM (SELECT pg_catalog.unnest(CAST($${id} AS pg_catalog.int4[])) AS dbsp_value0, pg_catalog.unnest(CASE WHEN false THEN ARRAY[(NULL::"json_array_transport"."${table}").doc] ELSE $${doc} END) AS dbsp_value1) AS dbsp_array`;
	const insert = (table: 'docs' | 'converted') =>
		`INSERT INTO json_array_transport.${table} (id, doc) SELECT dbsp_array.dbsp_value0 AS id, ${assignment(table)} AS doc ${from(table)}`;
	const mixedInsert = (mask: string) => {
		const jsonAssignment = [
			'CASE WHEN dbsp_array.dbsp_value1 IS NULL',
			`OR pg_catalog.get_bit('${mask}'::pg_catalog.varbit, dbsp_array.dbsp_position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 0`,
			"THEN dbsp_array.dbsp_value1 WHEN CAST(dbsp_array.dbsp_value1 AS pg_catalog.text) OPERATOR(pg_catalog.=) 'null'",
			`THEN dbsp_array.dbsp_value1 ELSE (pg_catalog.jsonb_populate_record(NULL::"json_array_transport"."docs", pg_catalog.jsonb_build_object('doc', CAST(CAST(dbsp_array.dbsp_value1 AS pg_catalog.text) AS pg_catalog.jsonb)))).doc END`,
		].join(' ');
		const generatedSource =
			'FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS dbsp_value0, pg_catalog.unnest(CASE WHEN false THEN ARRAY[(NULL::"json_array_transport"."docs").doc] ELSE $2 END) AS dbsp_value1, pg_catalog.generate_subscripts(CASE WHEN false THEN ARRAY[(NULL::"json_array_transport"."docs").doc] ELSE $2 END, 1) AS dbsp_position) AS dbsp_array';
		return `INSERT INTO json_array_transport.docs (id, doc) SELECT dbsp_array.dbsp_value0 AS id, ${assignment('docs', jsonAssignment)} AS doc ${generatedSource}`;
	};
	const update = (
		table: 'docs' | 'converted',
		scalarSet: string,
		filtered = false,
	) =>
		`UPDATE json_array_transport.${table} SET doc = ${assignment(table)}${scalarSet} ${filtered ? from(table, 2, 3) : from(table)}, LATERAL (SELECT dbsp_array.dbsp_value0 AS id, ${typedDoc} AS doc) AS t WHERE ${table}.id OPERATOR(pg_catalog.=) t.id${filtered ? ` AND ${table}.id = $1` : ''}`;
	const sentJsonDocuments = (calls: readonly unknown[][], sql: string) => {
		const sent = calls.find(([statement]) => statement === sql)?.[1] as
			| unknown[][]
			| undefined;
		expect(sent?.[0]).toStrictEqual(ids);
		return sent?.[1]?.map((value) =>
			typeof value === 'object' &&
			value !== null &&
			'toPostgres' in value &&
			typeof value.toPostgres === 'function'
				? value.toPostgres()
				: value,
		);
	};

	beforeAll(async () => {
		pool = await getTestPool();
		await createSchema(scope);
		await pool.query(`CREATE TABLE ${scope}.docs (id int PRIMARY KEY, doc json, note text, untouched text);
			CREATE TABLE ${scope}.converted (id int PRIMARY KEY, doc jsonb, note text);
			CREATE TABLE ${scope}."integer" (id int PRIMARY KEY, doc json);
			CREATE TABLE ${scope}."text" (id int PRIMARY KEY, doc json);
			CREATE TABLE ${scope}.feed (id int PRIMARY KEY, label text);
			CREATE TABLE ${scope}.archive (id int PRIMARY KEY, label text);
			CREATE TABLE ${scope}.keyed (k jsonb PRIMARY KEY, doc json);
			CREATE TABLE ${scope}.t (id int PRIMARY KEY, a json, b json, c jsonb, note text, untouched text, dbsp_value1 text DEFAULT 'target');`);
	});
	afterAll(async () => {
		await dropSchema(scope);
	});
	beforeEach(async () => {
		client = await pool.connect();
		await client.query(
			`TRUNCATE ${scope}.docs, ${scope}.converted, ${scope}."integer", ${scope}."text", ${scope}.t, ${scope}.feed, ${scope}.archive, ${scope}.keyed`,
		);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		client.release();
	});

	it('binds one array per column and stores the original insert text in json', async () => {
		const query = vi.spyOn(client, 'query');
		const write = database().insert('docs').values(input);
		const offline = createOrm({
			schema: definition,
			adapter: createPgCompileOnlyAdapter({ schemaName: scope }),
		});
		expect(offline.insert('docs').values(input).dump()).toMatchObject({
			sql: insert('docs'),
			params: [ids, inputDocuments],
		});
		expect(write.dump()).toMatchObject({
			sql: insert('docs'),
			params: [ids, inputDocuments],
		});
		await write.execute();
		const stored = await client.query(
			`SELECT id, doc::text FROM ${scope}.docs WHERE id <= 2 ORDER BY id`,
		);
		expect(stored.rows).toStrictEqual([
			{ id: 1, doc: first },
			{ id: 2, doc: second },
		]);
		expect(statementCalls(query.mock.calls)).toContainEqual([
			insert('docs'),
			[ids, inputDocuments],
		]);
		await client.query(`TRUNCATE ${scope}.docs`);
		await database()
			.insert('docs')
			.values(
				ids.map((id) => ({ id, doc: id === 2 ? { generated: true } : first })),
			)
			.execute();
		expect(
			(
				await client.query(
					`SELECT id, doc::text FROM ${scope}.docs WHERE id <= 2 ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: first },
			{ id: 2, doc: '{"generated": true}' },
		]);
	});

	it('keeps normalized JSONB storage without a second bound document array', async () => {
		const query = vi.spyOn(client, 'query');
		await database().insert('converted').values(input).execute();
		const stored = await client.query(
			`SELECT id, doc::text FROM ${scope}.converted WHERE id <= 2 ORDER BY id`,
		);
		expect(stored.rows).toStrictEqual([
			{ id: 1, doc: '{"dupe": 2}' },
			{ id: 2, doc: '{"dupe": 4}' },
		]);
		expect(statementCalls(query.mock.calls)).toContainEqual([
			insert('converted'),
			[ids, inputDocuments],
		]);
	});

	it.each(['insert', 'upsert'] as const)(
		'uses authored text supplied only by param() in %s',
		async (operation) => {
			const generated = { generated: true };
			const rows = ids.map((id) => ({
				id,
				doc: id === 1 ? param(second) : generated,
			}));
			const writer = database();
			const write =
				operation === 'insert'
					? writer.insert('docs').values(rows)
					: writer.upsert('docs').values(rows).onConflict([]).doNothing();
			const query = vi.spyOn(client, 'query');
			await write.execute();
			const conflict = operation === 'insert' ? '' : ' ON CONFLICT DO NOTHING';
			expect(
				sentJsonDocuments(
					statementCalls(query.mock.calls) as unknown[][],
					`${mixedInsert('x7fffffffffffe0')}${conflict}`,
				),
			).toStrictEqual([
				second,
				...Array<string>(50).fill('{"generated":true}'),
			]);
			expect(
				(
					await client.query(
						`SELECT id, doc::text FROM ${scope}.docs WHERE id <= 2 ORDER BY id`,
					)
				).rows,
			).toStrictEqual([
				{ id: 1, doc: second },
				{ id: 2, doc: '{"generated": true}' },
			]);
		},
	);

	it.each(['insert', 'upsert', 'batchSet'] as const)(
		'stores compact JSONB directly during %s without rendering its decimal array',
		async (operation) => {
			await client.query('BEGIN');
			try {
				await client.query(`CREATE DOMAIN ${scope}.required_number AS int NOT NULL;
					ALTER TABLE ${scope}.converted ADD COLUMN guard ${scope}.required_number DEFAULT 1`);
				const document =
					'{"scale":1.2300,"decimals":[' +
					'1e100000,'.repeat(10_737) +
					'1e100000]}';
				await client.query(
					`INSERT INTO ${scope}.converted(id, doc) SELECT 0, unnest($1::pg_catalog.jsonb[])`,
					[[document]],
				);
				const query = vi.spyOn(client, 'query');
				const rows = ids.map((id) => ({ id, doc: id === 1 ? document : '{}' }));
				const writer = database();
				switch (operation) {
					case 'insert':
						await writer
							.insert('converted')
							.values(rows)
							.returning(['id'])
							.execute();
						expect(statementCalls(query.mock.calls)).toContainEqual([
							`${insert('converted')} RETURNING converted.id AS id`,
							[ids, [document, ...Array<string>(50).fill('{}')]],
						]);
						break;
					case 'upsert':
						await writer
							.upsert('converted')
							.values(rows)
							.onConflict([])
							.doNothing()
							.returning(['id'])
							.execute();
						expect(statementCalls(query.mock.calls)).toContainEqual([
							`${insert('converted')} ON CONFLICT DO NOTHING RETURNING converted.id AS id`,
							[ids, [document, ...Array<string>(50).fill('{}')]],
						]);
						break;
					case 'batchSet':
						await client.query(
							`INSERT INTO ${scope}.converted(id, doc) VALUES (1, '{}')`,
						);
						await writer
							.update('converted')
							.batchSet('id', [{ id: 1, doc: document }])
							.set({ note: rawSql('jsonb_typeof(t.doc)') })
							.returning(['id'])
							.execute();
						expect(statementCalls(query.mock.calls)).toContainEqual([
							`${update('converted', ',note = jsonb_typeof(t.doc)')} RETURNING converted.id AS id`,
							[[1], [document]],
						]);
						break;
				}
				expect(
					(
						await client.query(
							`SELECT actual.doc = reference.doc AS same, actual.doc->>'scale' AS scale,
					 jsonb_array_length(actual.doc->'decimals') AS entries, actual.note, actual.guard
					 FROM ${scope}.converted actual, ${scope}.converted reference
					 WHERE actual.id = 1 AND reference.id = 0`,
						)
					).rows,
				).toStrictEqual([
					{
						same: true,
						scale: '1.2300',
						entries: 10_738,
						note: operation === 'batchSet' ? 'object' : null,
						guard: 1,
					},
				]);
			} finally {
				await client.query('ROLLBACK');
			}
		},
	);

	it.skipIf(process.env.DBSP_TEST_LARGE_JSON !== '1')(
		'refuses an oversized generated JSON envelope and accepts the separate explicit JSONB batch',
		async () => {
			await client.query(
				`INSERT INTO ${scope}.docs (id, doc) VALUES (1, '{}'), (2, '{}')`,
			);
			const generated = ['x'.repeat(268_435_440)];
			await expect(
				database()
					.update('docs')
					.batchSet('id', [
						{ id: 1, doc: first },
						{ id: 2, doc: generated },
					])
					.execute(),
			).rejects.toMatchObject({ code: '54000' });
			expect(
				(await client.query(`SELECT doc::text FROM ${scope}.docs ORDER BY id`))
					.rows,
			).toStrictEqual([{ doc: '{}' }, { doc: '{}' }]);
			const explicit = schema({
				docs: {
					id: { type: 'integer', primaryKey: true },
					doc: { type: 'json', dbType: 'pg_catalog.jsonb' },
				},
			});
			const writer = createOrm({
				schema: explicit,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					schemaName: scope,
				}),
			});
			await writer
				.update('docs')
				.batchSet('id', [{ id: 2, doc: generated }])
				.execute();
			expect(
				(
					await client.query(
						`SELECT id, octet_length(doc::text) AS bytes, md5(doc::text) AS digest FROM ${scope}.docs ORDER BY id`,
					)
				).rows,
			).toStrictEqual([
				{ id: 1, bytes: 2, digest: '99914b932bd37a50b983c5e7c90ae93b' },
				{
					id: 2,
					bytes: 268_435_444,
					digest: 'b7c519648fd80c7e45b529e3e8e29501',
				},
			]);
		},
		90_000,
	);

	it('stores original JSON text in a targetless do-nothing upsert and preserves the conflict', async () => {
		await client.query(
			`INSERT INTO ${scope}.docs (id, doc) VALUES (1, '{ "existing": 0 }')`,
		);
		const query = vi.spyOn(client, 'query');
		await database()
			.upsert('docs')
			.values(input)
			.onConflict([])
			.doNothing()
			.execute();
		const stored = await client.query(
			`SELECT id, doc::text FROM ${scope}.docs WHERE id <= 3 ORDER BY id`,
		);
		expect(stored.rows).toStrictEqual([
			{ id: 1, doc: '{ "existing": 0 }' },
			{ id: 2, doc: second },
			{ id: 3, doc: first },
		]);
		expect(statementCalls(query.mock.calls)).toContainEqual([
			`${insert('docs')} ON CONFLICT DO NOTHING`,
			[ids, inputDocuments],
		]);
		await client.query(`TRUNCATE ${scope}.docs`);
		await database()
			.upsert('docs')
			.values(
				ids.map((id) => ({
					id,
					doc: id === 2 ? { generated: true } : first,
				})),
			)
			.onConflict([])
			.doNothing()
			.execute();
		expect(
			(
				await client.query(
					`SELECT id, doc::text FROM ${scope}.docs WHERE id <= 2 ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: first },
			{ id: 2, doc: '{"generated": true}' },
		]);
		expect(
			sentJsonDocuments(
				statementCalls(query.mock.calls) as unknown[][],
				`${mixedInsert('x40000000000000')} ON CONFLICT DO NOTHING`,
			),
		).toStrictEqual([
			first,
			'{"generated":true}',
			...Array<string>(49).fill(first),
		]);
		await client.query(
			`TRUNCATE ${scope}.docs; INSERT INTO ${scope}.docs(id, doc) VALUES (1, '{}')`,
		);
		await database()
			.upsert('docs')
			.values(input)
			.onConflict(['id'])
			.doUpdate({ doc: second })
			.execute();
		expect(
			(
				await client.query(
					`SELECT id, doc::text FROM ${scope}.docs WHERE id < 3 ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: second },
			{ id: 2, doc: '{"dupe": 4}' },
		]);
		expect(
			statementCalls(query.mock.calls).find(
				([body]) =>
					typeof body === 'string' &&
					body.includes('ON CONFLICT (id) DO UPDATE'),
			)?.[0],
		).toContain('pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS doc');
		await client.query(`DELETE FROM ${scope}.docs WHERE id >= 2`);
		await database()
			.upsert('docs')
			.values(input)
			.onConflict(['id'])
			.doUpdate()
			.execute();
		expect(
			(
				await client.query(
					`SELECT id, doc::text FROM ${scope}.docs WHERE id <= 2 ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: '{"dupe": 2}' },
			{ id: 2, doc: '{"dupe": 4}' },
		]);
		await client.query(
			`INSERT INTO ${scope}.converted (id, doc) VALUES (1, '{ "existing": 0 }')`,
		);
		await database()
			.upsert('converted')
			.values(input)
			.onConflict([])
			.doNothing()
			.execute();
		expect(
			(
				await client.query(
					`SELECT id, doc::text FROM ${scope}.converted WHERE id <= 3 ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: '{"existing": 0}' },
			{ id: 2, doc: '{"dupe": 4}' },
			{ id: 3, doc: '{"dupe": 2}' },
		]);
		expect(statementCalls(query.mock.calls)).toContainEqual([
			`${insert('converted')} ON CONFLICT DO NOTHING`,
			[ids, inputDocuments],
		]);
	});

	it('keeps typed source expressions and stores exact batchSet documents', async () => {
		await client.query(
			`INSERT INTO ${scope}.docs (id, doc) VALUES (1, '{}'), (2, '{}')`,
		);
		const query = vi.spyOn(client, 'query');
		await database()
			.update('docs')
			.batchSet('id', [
				{ id: 1, doc: first },
				{ id: 2, doc: second },
			])
			.set({ note: rawSql('jsonb_typeof(t.doc)') })
			.execute();
		const stored = await client.query(
			`SELECT id, doc::text, note FROM ${scope}.docs ORDER BY id`,
		);
		expect(stored.rows).toStrictEqual([
			{ id: 1, doc: first, note: 'object' },
			{ id: 2, doc: second, note: 'object' },
		]);
		expect(statementCalls(query.mock.calls)).toContainEqual([
			update('docs', ',note = jsonb_typeof(t.doc)'),
			[
				[1, 2],
				[first, second],
			],
		]);
	});

	it('accepts native JSON input in a filtered write and still validates JSONB at Bind', async () => {
		for (const table of ['docs', 'converted'] as const)
			await client.query(
				`INSERT INTO ${scope}.${table} (id, doc) VALUES (1, '{}'), (2, '{}')`,
			);
		const query = vi.spyOn(client, 'query');
		await expect(
			database()
				.update('docs')
				.batchSet('id', [{ id: 1, doc: escaped }])
				.set({ note: rawSql('jsonb_typeof(t.doc)') })
				.execute(),
		).rejects.toMatchObject({
			code: '22P05',
			where: expect.not.stringContaining('unnamed portal parameter'),
		});
		expect(
			(await client.query(`SELECT doc::text FROM ${scope}.docs WHERE id = 1`))
				.rows,
		).toStrictEqual([{ doc: '{}' }]);
		await database()
			.update('docs')
			.batchSet('id', [
				{ id: 1, doc: escaped },
				{ id: 2, doc: escaped },
			])
			.where(eq('id', 1))
			.execute();
		const stored = await client.query(
			`SELECT id, doc::text FROM ${scope}.docs ORDER BY id`,
		);
		expect(stored.rows).toStrictEqual([
			{ id: 1, doc: escaped },
			{ id: 2, doc: '{}' },
		]);
		await expect(
			database()
				.update('converted')
				.batchSet('id', [{ id: 2, doc: escaped }])
				.where(eq('id', 1))
				.execute(),
		).rejects.toMatchObject({
			code: '22P05',
			where: expect.stringContaining('unnamed portal parameter'),
		});
		expect(statementCalls(query.mock.calls)).toContainEqual([
			update('docs', '', true),
			[1, [1, 2], [escaped, escaped]],
		]);
		expect(statementCalls(query.mock.calls)).toContainEqual([
			update('converted', '', true),
			[1, [2], [escaped]],
		]);
	});

	it('uses independent authored positions and preserves the visible t1 row', async () => {
		await client.query(
			`INSERT INTO ${scope}.t (id, untouched) VALUES (1, 'keep'), (2, 'keep')`,
		);
		const sqlType = (point: number, bit: string) =>
			`pg_catalog.get_bit('${bit}'::pg_catalog.varbit, dbsp_array.dbsp_position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) ${point}`;
		const query = vi.spyOn(client, 'query');
		for (const duplicateMatchCheck of [false, true]) {
			query.mockClear();
			const execution = database()
				.update('t')
				.batchSet(
					'id',
					[
						{ id: 1, a: first, b: ['left', 'right'], c: first },
						{ id: 2, a: ['up', 'down'], b: second, c: second },
					],
					{ duplicateMatchCheck },
				)
				.set({ note: rawSql("concat(dbsp_value1, ':', row_to_json(t1))") })
				.returning(['*'] as never)
				.execute();
			await expect(execution).rejects.toThrow(/duplicate public key "id"/);
			const writes = statementCalls(query.mock.calls)
				.map(([body], index) => ({ body, index }))
				.filter(
					({ body }) =>
						typeof body === 'string' && body.includes(`UPDATE ${scope}.t SET`),
				);
			expect(writes).toHaveLength(1);
			const write = writes[0]!;
			expect(write.body).toContain(sqlType(0, 'x40'));
			expect(write.body).toContain(sqlType(0, 'x80'));
			const result = await query.mock.results[write.index]?.value;
			expect(
				result.fields.map(
					({ name, dataTypeID }: { name: string; dataTypeID: number }) => [
						name,
						dataTypeID,
					],
				),
			).toStrictEqual([
				['id', 23],
				['a', 114],
				['b', 114],
				['c', 3802],
				['note', 25],
				['untouched', 25],
				['dbsp_value1', 25],
				['id', 23],
				['a', 3802],
				['b', 3802],
				['c', 3802],
			]);
		}
		const stored = await client.query(
			`SELECT id, a::text, b::text, c::text, note, untouched FROM ${scope}.t ORDER BY id`,
		);
		expect(stored.rows).toStrictEqual([
			{
				id: 1,
				a: first,
				b: '["left", "right"]',
				c: '{"dupe": 2}',
				note: 'target:{"id":1,"a":{"dupe": 2},"b":["left", "right"],"c":{"dupe": 2}}',
				untouched: 'keep',
			},
			{
				id: 2,
				a: '["up", "down"]',
				b: second,
				c: '{"dupe": 4}',
				note: 'target:{"id":2,"a":["up", "down"],"b":{"dupe": 4},"c":{"dupe": 4}}',
				untouched: 'keep',
			},
		]);
		await client.query(
			`INSERT INTO ${scope}.docs (id, doc) VALUES (1, '{}'), (2, '{}')`,
		);
		await database()
			.update('docs')
			.batchSet('id', [
				{ id: 1, doc: first },
				{ id: 2, doc: ['generated'] },
			])
			.set({ note: rawSql('row_to_json(t)::text') })
			.execute();
		expect(
			(
				await client.query(
					`SELECT note FROM ${scope}.docs WHERE id <= 2 ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ note: '{"id":1,"doc":{"dupe": 2}}' },
			{ note: '{"id":2,"doc":["generated"]}' },
		]);
		await client.query(
			`INSERT INTO ${scope}.feed (id, label) VALUES (1, 'source')`,
		);
		const writer = database();
		for (const [reference, note] of [
			['dbsp_value1', 'target'],
			[String.raw`U&"dbsp\005fvalue1"`, 'target'],
			[`U&"dbsp!005fvalue1" UESCAPE '!'`, 'target'],
			[`U&"dbsp__value1" UESCAPE '_'`, 'target'],
			[String.raw`concat($$U&"$$, U&"dbsp\005fvalue1")`, 'U&"target'],
		] as const) {
			const nested = writer
				.from(writer.tables.feed)
				.columns([raw(reference, 'picked')])
				.limit(1)
				.asExpr('picked');
			await writer
				.update('t')
				.batchSet('id', [{ id: 1, a: first }])
				.set({ note: nested })
				.execute();
			expect(
				(await client.query(`SELECT note FROM ${scope}.t WHERE id = 1`)).rows,
			).toStrictEqual([{ note }]);
		}
		await writer
			.update('t')
			.batchSet('id', [
				{ id: 1, a: first },
				{ id: 2, a: ['generated'] },
			])
			.set({
				note: rawSql("json_extract_path_text(row_to_json(t), 'untouched')"),
			})
			.execute();
		expect(
			(await client.query(`SELECT note FROM ${scope}.t ORDER BY id`)).rows,
		).toStrictEqual([{ note: 'keep' }, { note: 'keep' }]);
	});

	it('qualifies shadowed row types and quotes an unqualified integer row type', async () => {
		const unqualified = createOrm({
			schema: definition,
			adapter: createPgAdapter(client, { borrowedClient: true }),
		});
		await client.query(`SET search_path = ${scope}, public`);
		try {
			await unqualified.insert('integer').values(input).execute();
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}."integer" WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ doc: first }]);
			await expect(
				unqualified.insert('text').values(input).execute(),
			).rejects.toMatchObject({ code: '42809' });
			await database().insert('text').values(input).execute();
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}."text" WHERE id = 2`,
					)
				).rows,
			).toStrictEqual([{ doc: second }]);
			await client.query(
				`CREATE TABLE ${scope}.audit_docs (id int PRIMARY KEY, doc_value json)`,
			);
			const auditModel = schema({
				auditDocs: {
					id: { type: 'integer', primaryKey: true },
					docValue: 'json',
				},
			});
			const writer = createOrm({
				schema: auditModel,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					schemaName: scope,
					dbCasing: 'snake_case',
				}),
			});
			const write = writer
				.insert('auditDocs')
				.values(ids.map((id) => ({ id, docValue: first })));
			expect(write.dump().sql).toContain(
				`INSERT INTO ${scope}.audit_docs (id, doc_value)`,
			);
			expect(write.dump().sql).toContain(
				`ARRAY[(NULL::"${scope}"."audit_docs").doc_value] ELSE $2 END`,
			);
			await write.execute();
			expect(
				(
					await client.query(
						`SELECT doc_value::text AS doc FROM ${scope}.audit_docs WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ doc: first }]);
			await client.query(`DROP TABLE ${scope}.audit_docs`);
		} finally {
			await client.query('RESET search_path');
		}
	});

	it('carries unnamed execution through same-SQL SDK reconstruction for different destinations', async () => {
		client.release(true);
		client = await pool.connect();
		const adapter = createPgAdapter(client, {
			borrowedClient: true,
			model: definition.model,
			preparedStatements: { maxStatements: 1 },
		});
		const compiled = createPgCompileOnlyAdapter({
			model: definition.model,
		}).compileInsert({
			type: 'insert',
			table: 'docs',
			values: ids.map((id) => ({ id, doc: first })),
		});
		const rebuilt = rebuildCompiledQuery(compiled, compiled);
		expect(() =>
			rebuildCompiledQuery(rebuilt, {
				...rebuilt,
				sql: `${rebuilt.sql} /* rebuilt */`,
			}),
		).toThrow(/requires recompiling/);
		const query = vi.spyOn(client, 'query');
		const alt = `${scope}_alt`;
		await client.query(
			`CREATE SCHEMA ${alt}; CREATE TABLE ${alt}.docs (id int PRIMARY KEY, doc jsonb, note text)`,
		);
		try {
			for (const statement of [
				rebuilt,
				rebuildCompiledQuery(rebuilt, rebuilt),
			]) {
				// Consecutive uses of the same SQL cross the registry's admission
				// threshold without evicting each other's one-slot candidate.
				for (const [schemaName, doc] of [
					[scope, first],
					[alt, '{"dupe": 2}'],
					[scope, first],
				]) {
					await client.query(
						`SET search_path = ${schemaName}, public; TRUNCATE docs`,
					);
					await adapter.execute(statement);
					expect(
						(await client.query('SELECT doc::text FROM docs WHERE id = 1'))
							.rows,
					).toStrictEqual([{ doc }]);
				}
			}
			expect(
				statementCalls(query.mock.calls).filter(
					([body]) => body === compiled.sql,
				),
			).toHaveLength(6);
			const unchanged = createOrm({ schema: definition, adapter });
			const fluent = [
				unchanged.insert('docs').values(input),
				unchanged.upsert('docs').values(input).onConflict([]).doNothing(),
			];
			for (const statement of fluent) {
				query.mockClear();
				const dumped = statement.dump();
				for (const [schemaName, doc] of [
					[scope, first],
					[alt, '{"dupe": 2}'],
					[scope, first],
				]) {
					await client.query(
						`SET search_path = ${schemaName}, public; TRUNCATE docs`,
					);
					await statement.execute();
					expect(
						(await client.query('SELECT doc::text FROM docs WHERE id = 1'))
							.rows,
					).toStrictEqual([{ doc }]);
				}
				expect(
					statementCalls(query.mock.calls).filter(
						([body]) => body === dumped.sql,
					),
				).toHaveLength(3);
			}
			for (const duplicateMatchCheck of [false, true]) {
				await client.query(
					`SET search_path = ${scope}, public; TRUNCATE docs; INSERT INTO docs(id, doc) VALUES (1, '{}')`,
				);
				const filtered = unchanged
					.update('docs')
					.batchSet('id', [{ id: 1, doc: escaped }], { duplicateMatchCheck })
					.where(eq('id', 1));
				await filtered.execute();
				await client.query(
					`SET search_path = ${alt}, public; TRUNCATE docs; INSERT INTO docs(id, doc) VALUES (1, '{}')`,
				);
				await expect(filtered.execute()).rejects.toMatchObject({
					code: '22P05',
					where: expect.stringContaining('unnamed portal parameter'),
				});
				await client.query(`SET search_path = ${scope}, public`);
				await filtered.execute();
				expect(
					statementCalls(query.mock.calls).filter(
						([body]) => body === filtered.dump().sql,
					),
				).toHaveLength(3);
			}
			const scalar = adapter.compileInsert({
				type: 'insert',
				table: 'docs',
				values: [{ id: 60, doc: '{}' }],
			});
			const rebuiltScalar = rebuildCompiledQuery(scalar, scalar);
			await adapter.execute(rebuiltScalar);
			await client.query('DELETE FROM docs WHERE id = 60');
			await adapter.execute(rebuiltScalar);
			expect(query).toHaveBeenCalledWith(
				expect.objectContaining({
					text: 'INSERT INTO docs (id, doc) VALUES ($1, $2)',
					name: expect.stringMatching(/^dbsp_ps_/),
				}),
			);
		} finally {
			await client.query(`RESET search_path; DROP SCHEMA ${alt} CASCADE`);
		}
	});

	it('rolls back a rematerialized NQL document and commits when the binding only returns its ID', async () => {
		const literalRows = ids
			.map((id) => `(id = ${id}, doc = '${escaped}')`)
			.join(', ');
		const adapter = createPgAdapter(pool, {
			model: definition.model,
			schemaName: scope,
			preparedStatements: { maxStatements: 8 },
		});
		const orm = createOrm({ schema: definition, adapter });
		const text = (column: 'id' | 'doc') =>
			`insert into docs values ${literalRows} | select ${column} | bind written\nwritten | select ${column}`;
		const run = (column: 'id' | 'doc') =>
			orm.nql(Object.assign([text(column)], { raw: [text(column)] })).all();
		const observers = new Map<PoolClient, ReturnType<typeof observe>>();
		function observe(connection: PoolClient) {
			return vi.spyOn(connection, 'query');
		}
		const watch = (connection: PoolClient) => {
			if (!observers.has(connection))
				observers.set(connection, observe(connection));
		};
		pool.on('acquire', watch);
		try {
			await expect(run('doc')).rejects.toMatchObject({ code: '22P05' });
			expect(
				[...observers.values()].some((query) =>
					statementCalls(query.mock.calls).some(
						([body]) =>
							typeof body === 'string' &&
							/WITH written\(doc\).*CAST\(nql_binding_input\.c0 AS jsonb\)/.test(
								body,
							),
					),
				),
			).toBe(true);
			const boundRows = (column: 'id' | 'doc') =>
				[...observers.values()].flatMap((query) =>
					query.mock.calls.flatMap(([body, values]: readonly unknown[]) =>
						submittedSql(body)?.startsWith(`WITH written(${column})`)
							? [
									[
										submittedSql(body),
										(body as { values?: unknown[] }).values ?? values,
									] as [string, unknown[]],
								]
							: [],
					),
				);
			const ONE_ROW = String.raw`{"c0":" { \"escape\": \"\\u0000\" } "}`;
			expect(boundRows('doc')).toStrictEqual([
				[
					'WITH written(doc) AS (SELECT NULL::jsonb AS doc WHERE false UNION ALL SELECT CAST(nql_binding_input.c0 AS jsonb) AS c0 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 pg_catalog.text)) SELECT written.doc FROM written',
					[`[${ids.map(() => ONE_ROW).join()}]`],
				],
			]);
			expect((await client.query(`SELECT 1 FROM ${scope}.docs`)).rowCount).toBe(
				0,
			);
			for (let attempt = 0; attempt < 2; attempt++) {
				await client.query(`TRUNCATE ${scope}.docs`);
				const result = await run('id');
				expect(result).toHaveLength(51);
				expect(result).toEqual(
					expect.arrayContaining(ids.map((id) => ({ id }))),
				);
			}
			const materializedIds = boundRows('id');
			expect(materializedIds).toHaveLength(2);
			for (const [sql, values] of materializedIds) {
				expect(sql).toBe(
					'WITH written(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer)) SELECT written.id FROM written',
				);
				expect(values).toHaveLength(1);
				const rows: { c0: string }[] = JSON.parse(values[0] as string);
				expect(rows.sort((a, b) => Number(a.c0) - Number(b.c0))).toStrictEqual(
					[...ids].sort((a, b) => a - b).map((id) => ({ c0: `${id}` })),
				);
			}
			const taggedWrites = [...observers.values()].flatMap((query) =>
				statementCalls(query.mock.calls)
					.map(([body]) => body)
					.filter((body) =>
						submittedSql(body)?.startsWith(`INSERT INTO ${scope}.docs`),
					),
			);
			expect(taggedWrites).toHaveLength(3);
			expect(taggedWrites.every((body) => typeof body === 'string')).toBe(true);
			expect(
				(await client.query(`SELECT doc::text FROM ${scope}.docs WHERE id = 1`))
					.rows,
			).toStrictEqual([{ doc: escaped }]);
			const composition = compileNql(text('doc'), definition.model);
			expect(composition.errors).toStrictEqual([]);
			const direct = createPgAdapter(client, {
				borrowedClient: true,
				model: definition.model,
				schemaName: scope,
				preparedStatements: { maxStatements: 1 },
			});
			const compiled = direct.compile(composition.ast!);
			const read = vi.spyOn(client, 'query');
			for (let attempt = 0; attempt < 2; attempt++) {
				await client.query(`TRUNCATE ${scope}.docs`);
				await expect(direct.execute(compiled)).resolves.toStrictEqual(
					Array<{ doc: { escape: string } }>(51).fill({
						doc: { escape: '\0' },
					}),
				);
			}
			const driverCalls = statementCalls(read.mock.calls);
			const callIndex = driverCalls.findIndex(
				([body]) => body === compiled.sql,
			);
			expect(
				driverCalls.filter(([body]) => body === compiled.sql),
			).toHaveLength(2);
			expect(await read.mock.results[callIndex]?.value).toMatchObject({
				fields: [expect.objectContaining({ name: 'doc', dataTypeID: 114 })],
			});
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.docs WHERE id = 51`,
					)
				).rows,
			).toStrictEqual([{ doc: escaped }]);
		} finally {
			pool.off('acquire', watch);
		}
	});

	it('uses exact text for expression-index conflicts and CHECK constraints', async () => {
		const unique = `${scope}_lexical`;
		await client.query(`CREATE UNIQUE INDEX ${unique} ON ${scope}.docs ((doc::text));
			INSERT INTO ${scope}.docs (id, doc) VALUES (1, '{"dupe": 2}')`);
		try {
			const write = (offset: number) =>
				database()
					.upsert('docs')
					.values(ids.map((id) => ({ id: id + offset, doc: first })))
					.onConflict([])
					.doNothing()
					.execute();
			await write(1);
			await write(100);
			expect(
				(
					await client.query(
						`SELECT id, doc::text FROM ${scope}.docs ORDER BY id`,
					)
				).rows,
			).toStrictEqual([
				{ id: 1, doc: '{"dupe": 2}' },
				{ id: 2, doc: first },
			]);
		} finally {
			await client.query(
				`DROP INDEX ${scope}.${unique}; TRUNCATE ${scope}.docs`,
			);
		}
		await client.query(
			`ALTER TABLE ${scope}.docs ADD CONSTRAINT canonical_only CHECK (doc::text = '{"dupe": 2}')`,
		);
		try {
			await expect(
				database()
					.insert('docs')
					.values(ids.map((id) => ({ id, doc: first })))
					.execute(),
			).rejects.toMatchObject({ code: '23514', constraint: 'canonical_only' });
			expect((await client.query(`SELECT 1 FROM ${scope}.docs`)).rowCount).toBe(
				0,
			);
		} finally {
			await client.query(
				`ALTER TABLE ${scope}.docs DROP CONSTRAINT canonical_only`,
			);
		}
	});

	it('keeps an NQL mutation CTE unnamed after a later write policy shifts the parameters', async () => {
		client.release(true);
		client = await pool.connect();
		await client.query(
			`INSERT INTO ${scope}.feed VALUES (1, 'keep'), (2, 'drop')`,
		);
		const literalRows = ids
			.map((id) => `(id = ${id}, doc = '${first}')`)
			.join(', ');
		const parsed = compileNql(
			`insert into docs values ${literalRows} | select id | bind written
insert into archive from feed where id in (written) | select id`,
			definition.model,
		);
		expect(parsed.errors).toStrictEqual([]);
		const adapter = createPgAdapter(client, {
			borrowedClient: true,
			model: definition.model,
			schemaName: scope,
			preparedStatements: { maxStatements: 1 },
		});
		const compiled = adapter.compile(parsed.ast!, {
			defaultFilters: { feed: eq('label', 'keep') },
		});
		const sql = vi.spyOn(client, 'query');
		expect(compiled.parameters).toStrictEqual([
			ids,
			Array<string>(51).fill(first),
			'keep',
		]);
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ id: 1 },
			]);
			expect(
				(await client.query(`SELECT doc::text FROM ${scope}.docs WHERE id = 1`))
					.rows,
			).toStrictEqual([{ doc: first }]);
			await client.query(`TRUNCATE ${scope}.docs, ${scope}.archive`);
		}
		expect(
			statementCalls(sql.mock.calls).filter(([body]) => body === compiled.sql),
		).toHaveLength(2);
		const unchanged = createOrm({ schema: definition, adapter });
		await unchanged.insert('converted').values({ id: 1, doc: '{}' }).execute();
		await unchanged.insert('converted').values({ id: 2, doc: '{}' }).execute();
		expect(sql).toHaveBeenCalledWith(
			expect.objectContaining({
				text: `INSERT INTO ${scope}.converted (id, doc) VALUES ($1, $2)`,
				name: expect.stringMatching(/^dbsp_ps_/),
			}),
		);
	});

	it('checks returned positions without publishing duplicate batch source fields', async () => {
		await client.query(
			`INSERT INTO ${scope}.docs (id, doc, untouched) VALUES (1, '{}', 'open'), (2, '{}', 'keep')`,
		);
		const query = vi.spyOn(client, 'query');
		for (const checked of [false, true]) {
			query.mockClear();
			const document = checked ? second : first;
			const execution = database()
				.update('docs')
				.batchSet('id', [{ id: 1, doc: document }], {
					duplicateMatchCheck: checked,
				})
				.returning(['*'] as never)
				.execute();
			await expect(execution).rejects.toThrow(/duplicate public key "id"/);
			const writes = statementCalls(query.mock.calls)
				.map(([body], index) => ({ body, index }))
				.filter(
					({ body }) =>
						typeof body === 'string' && body.includes(`UPDATE ${scope}.docs`),
				);
			expect(writes).toHaveLength(1);
			const result = await query.mock.results[writes[0]!.index]?.value;
			expect(
				result?.fields.map(
					({ name, dataTypeID }: { name: string; dataTypeID: number }) => [
						name,
						dataTypeID,
					],
				),
			).toStrictEqual([
				['id', 23],
				['doc', 114],
				['note', 25],
				['untouched', 25],
				['id', 23],
				['doc', 3802],
			]);
			expect(
				(await client.query(`SELECT doc::text FROM ${scope}.docs WHERE id = 1`))
					.rows,
			).toStrictEqual([{ doc: document }]);
		}
		await database()
			.update('docs')
			.batchSet(
				'id',
				[
					{ id: 1, doc: escaped },
					{ id: 2, doc: escaped },
				],
				{ duplicateMatchCheck: true },
			)
			.where(eq('id', 1))
			.execute();
		expect(
			(
				await client.query(
					`SELECT id, doc::text FROM ${scope}.docs ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: escaped },
			{ id: 2, doc: '{}' },
		]);
		await client.query(
			`INSERT INTO ${scope}.keyed (k, doc) VALUES ('{"k": 2}', '{}')`,
		);
		const keyed = database()
			.update('keyed')
			.batchSet(
				'k',
				[
					{ k: ' { "k": 1, "k": 2 } ', doc: first },
					{ k: '{"k":2}', doc: second },
				],
				{ duplicateMatchCheck: true },
			);
		expect(keyed.dump().sql).toContain(
			'pg_catalog.unnest(CAST($1 AS pg_catalog.jsonb[]))',
		);
		await expect(keyed.execute()).rejects.toMatchObject({
			code: '22P02',
			message: expect.stringContaining(
				'updated rows match more than one batch row',
			),
		});
		expect(
			(await client.query(`SELECT doc::text FROM ${scope}.keyed`)).rows,
		).toStrictEqual([{ doc: '{}' }]);
	});

	it('keeps SQL NULL distinct and retains the decoded-array guard', async () => {
		const values = ids.map((id) => ({
			id,
			doc: id === 1 ? escaped : id === 2 ? ' null ' : id === 3 ? null : first,
		}));
		await database().insert('docs').values(values).execute();
		expect(
			(
				await client.query(
					`SELECT id, doc::text FROM ${scope}.docs WHERE id <= 3 ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: escaped },
			{ id: 2, doc: ' null ' },
			{ id: 3, doc: null },
		]);
		const nullSerializer = vi.fn(() => null);
		const numberSerializer = vi.fn(() => 1e21);
		await database()
			.update('docs')
			.batchSet('id', [
				{ id: 1, doc: ' null ' },
				{ id: 2, doc: Object.assign([], { toJSON: nullSerializer }) },
				{ id: 3, doc: null },
				...[4, 5, 6, 7, 8].map((id) => ({ id, doc: first })),
				{ id: 9, doc: Object.assign([], { toJSON: numberSerializer }) },
			])
			.set({ note: rawSql('jsonb_typeof(t.doc)') })
			.execute();
		expect(nullSerializer).toHaveBeenCalledTimes(1);
		expect(numberSerializer).toHaveBeenCalledTimes(1);
		expect(
			(
				await client.query(
					`SELECT id, doc::text, doc IS NULL AS missing, note FROM ${scope}.docs WHERE id IN (1, 2, 3, 9) ORDER BY id`,
				)
			).rows,
		).toStrictEqual([
			{ id: 1, doc: ' null ', missing: false, note: 'null' },
			{ id: 2, doc: 'null', missing: false, note: 'null' },
			{ id: 3, doc: null, missing: true, note: null },
			{ id: 9, doc: '1000000000000000000000', missing: false, note: 'number' },
		]);
		await client.query(`TRUNCATE ${scope}.docs; SET array_nulls=off`);
		try {
			await expect(
				database()
					.upsert('docs')
					.values(
						ids.map((id) => ({ id, doc: first, note: id === 2 ? null : 'ok' })),
					)
					.onConflict([])
					.doNothing()
					.execute(),
			).rejects.toMatchObject({
				code: '22P02',
				message: `invalid input syntax for type integer: "upsert into ${scope}.docs: SQL NULL cells were bound as text; array_nulls must be on; array length 51"`,
			});
			expect((await client.query(`SELECT 1 FROM ${scope}.docs`)).rowCount).toBe(
				0,
			);
			for (const table of ['docs', 'converted'] as const) {
				await expect(
					database()
						.insert(table)
						.values(ids.map((id) => ({ id, doc: id === 2 ? null : first })))
						.execute(),
				).rejects.toMatchObject({
					code: '22P02',
					detail: 'Token "NULL" is invalid.',
					where: expect.stringContaining('unnamed portal parameter'),
				});
				expect(
					(await client.query(`SELECT id FROM ${scope}.${table}`)).rows,
				).toStrictEqual([]);
			}
			await database()
				.insert('docs')
				.values(ids.map((id) => ({ id, doc: first })))
				.execute();
			expect(
				(await client.query(`SELECT doc::text FROM ${scope}.docs WHERE id = 1`))
					.rows,
			).toStrictEqual([{ doc: first }]);
		} finally {
			await client.query('RESET array_nulls');
		}
	});

	it('retains writes for a role without catalogue or payload SELECT', async () => {
		const role = 'dbsp_json_array_writer';
		await client.query('BEGIN');
		try {
			await client.query(`CREATE ROLE ${role}; REVOKE SELECT ON pg_catalog.pg_attribute FROM PUBLIC;
				GRANT USAGE ON SCHEMA ${scope} TO ${role};
				GRANT INSERT (id, doc), UPDATE (doc), SELECT (id) ON ${scope}.docs TO ${role}; SET LOCAL ROLE ${role}`);
			const grants =
				await client.query(`SELECT has_table_privilege('pg_catalog.pg_attribute', 'SELECT') AS catalog,
				has_column_privilege('${scope}.docs', 'doc', 'SELECT') AS payload`);
			expect(grants.rows).toStrictEqual([{ catalog: false, payload: false }]);
			const query = vi.spyOn(client, 'query');
			await database().insert('docs').values(input).execute();
			await database()
				.upsert('docs')
				.values(ids.map((id) => ({ id: id + 50, doc: first })))
				.onConflict([])
				.doNothing()
				.execute();
			await database()
				.update('docs')
				.batchSet('id', [{ id: 1, doc: escaped }])
				.execute();
			expect(
				statementCalls(query.mock.calls).map(
					([body]) => String(body).split(' ')[0],
				),
			).toStrictEqual([
				'SAVEPOINT',
				'INSERT',
				'RELEASE',
				'SAVEPOINT',
				'INSERT',
				'RELEASE',
				'SAVEPOINT',
				'UPDATE',
				'RELEASE',
			]);
			await client.query('RESET ROLE');
			expect(
				(
					await client.query(
						`SELECT id, doc::text FROM ${scope}.docs WHERE id IN (1, 2, 52) ORDER BY id`,
					)
				).rows,
			).toStrictEqual([
				{ id: 1, doc: escaped },
				{ id: 2, doc: second },
				{ id: 52, doc: first },
			]);
		} finally {
			await client.query('ROLLBACK');
		}
	});

	it('uses the parsed target type when an old catalog snapshot still shows json', async () => {
		await pool.query(
			`CREATE TABLE ${scope}.changed(id integer PRIMARY KEY, doc json)`,
		);
		await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
		try {
			await client.query(`SELECT count(*) FROM ${scope}.docs`);
			await pool.query(
				`ALTER TABLE ${scope}.changed ALTER COLUMN doc TYPE text USING doc::text`,
			);
			const catalog =
				await client.query(`SELECT atttypid::pg_catalog.regtype::text AS type FROM pg_catalog.pg_attribute
				WHERE attrelid = '${scope}.changed'::pg_catalog.regclass AND attname = 'doc'`);
			expect(catalog.rows).toStrictEqual([{ type: 'json' }]);
			const changed = schema({
				changed: { id: { type: 'integer', primaryKey: true }, doc: 'json' },
			});
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				model: changed.model,
				schemaName: scope,
			});
			const writer = createOrm({ schema: changed, adapter });
			const query = vi.spyOn(client, 'query');
			await writer.insert('changed').values(input).execute();
			expect(
				statementCalls(query.mock.calls).some(
					([body]) =>
						typeof body === 'string' &&
						body.includes(`(NULL::"${scope}"."changed").doc`),
				),
			).toBe(true);
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.changed WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ doc: '{"dupe": 2}' }]);
		} finally {
			await client.query('ROLLBACK');
			await pool.query(`DROP TABLE ${scope}.changed`);
		}
	});

	it('normalizes physical text through all three public array writes', async () => {
		await client.query('BEGIN');
		try {
			await client.query(
				`CREATE TABLE ${scope}.text_docs (id int PRIMARY KEY, "Doc$Value" text, doc text, note text)`,
			);
			const model = schema({
				text_docs: {
					id: { type: 'integer', primaryKey: true },
					Doc$Value: 'json',
					doc: 'json',
					note: 'text',
				},
			});
			const writer = createOrm({
				schema: model,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					schemaName: scope,
					dbCasing: 'preserve',
				}),
			});
			const docs = [first, '"quoted"', 'null', null, '1e2', ' true ', '[1,2]'];
			const rows = ids.map((id) => ({
				id,
				Doc$Value: id <= docs.length ? docs[id - 1]! : first,
			}));
			const stored = async () =>
				(
					await client.query(
						`SELECT id, "Doc$Value" AS doc FROM ${scope}.text_docs WHERE id <= 7 ORDER BY id`,
					)
				).rows;
			const expected = [
				{ id: 1, doc: '{"dupe": 2}' },
				{ id: 2, doc: '"quoted"' },
				{ id: 3, doc: 'null' },
				{ id: 4, doc: null },
				{ id: 5, doc: '100' },
				{ id: 6, doc: 'true' },
				{ id: 7, doc: '[1, 2]' },
			];
			const query = vi.spyOn(client, 'query');
			await writer.insert('text_docs').values(rows).execute();
			expect(await stored()).toStrictEqual(expected);
			expect(
				statementCalls(query.mock.calls).find(
					([body]) =>
						typeof body === 'string' &&
						body.startsWith(`INSERT INTO ${scope}.text_docs`),
				)?.[0],
			).toContain(`pg_catalog.json_build_object('Doc$Value',`);
			await client.query(`TRUNCATE ${scope}.text_docs`);
			await writer
				.upsert('text_docs')
				.values(rows)
				.onConflict([])
				.doNothing()
				.execute();
			expect(await stored()).toStrictEqual(expected);
			await writer
				.update('text_docs')
				.batchSet('id', [
					{
						id: 1,
						Doc$Value: Object.assign([], { toJSON: () => ({ dupe: 4 }) }),
						doc: second,
					},
					{ id: 5, Doc$Value: '1e2', doc: ['generated'] },
				])
				.set({ note: rawSql('jsonb_typeof(t.doc)') })
				.execute();
			expect(
				(
					await client.query(
						`SELECT "Doc$Value" AS doc, note FROM ${scope}.text_docs WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ doc: '{"dupe": 4}', note: 'object' }]);
			expect(
				(
					await client.query(
						`SELECT "Doc$Value" AS doc, note FROM ${scope}.text_docs WHERE id = 5`,
					)
				).rows,
			).toStrictEqual([{ doc: '100', note: 'array' }]);
		} finally {
			await client.query('ROLLBACK');
		}
	});

	it.skipIf(process.env.DBSP_TEST_LARGE_JSON !== '1')(
		'stores normalized physical text beyond the JSONB string limit',
		async () => {
			await client.query('BEGIN');
			try {
				await client.query(`CREATE TABLE ${scope}.text_docs (id int PRIMARY KEY, doc text);
					INSERT INTO ${scope}.text_docs(id, doc) VALUES (1, '{}')`);
				const model = schema({
					text_docs: { id: { type: 'integer', primaryKey: true }, doc: 'json' },
				});
				const writer = createOrm({
					schema: model,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						schemaName: scope,
					}),
				});
				const document = `"${String.raw`\u0001`.repeat(44_739_243)}"`;
				await writer
					.update('text_docs')
					.batchSet('id', [{ id: 1, doc: document }])
					.execute();
				expect(
					(
						await client.query(
							`SELECT octet_length(doc) AS bytes, md5(doc) AS digest FROM ${scope}.text_docs`,
						)
					).rows,
				).toStrictEqual([
					{ bytes: 268_435_460, digest: 'ae3c8465a23e72852ce037a6f6003294' },
				]);
			} finally {
				await client.query('ROLLBACK');
			}
		},
		90_000,
	);

	it('checks neighboring application domains only when normalization populates a record', async () => {
		await client.query('BEGIN');
		try {
			await client.query(`CREATE DOMAIN ${scope}.required_number AS int NOT NULL;
				CREATE DOMAIN ${scope}.checked_number AS int CONSTRAINT value_required CHECK (VALUE IS NOT NULL);
				CREATE TABLE ${scope}.domain_docs (id int PRIMARY KEY, doc json, guard ${scope}.required_number DEFAULT 1);
				CREATE TABLE ${scope}.domain_text (id int PRIMARY KEY, doc text, guard ${scope}.checked_number DEFAULT 1);
				INSERT INTO ${scope}.domain_docs(id, doc) VALUES (1, '{}'), (2, '{}')`);
			const table = {
				id: { type: 'integer', primaryKey: true },
				doc: 'json',
			} as const;
			const model = schema({ domain_docs: table, domain_text: table });
			const adapter = () =>
				createPgAdapter(client, { borrowedClient: true, schemaName: scope });
			const writer = createOrm({ schema: model, adapter: adapter() });
			await expect(
				writer
					.update('domain_docs')
					.batchSet('id', [
						{ id: 1, doc: first },
						{ id: 2, doc: ['generated'] },
					])
					.execute(),
			).rejects.toMatchObject({ code: '23502' });
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.domain_docs ORDER BY id`,
					)
				).rows,
			).toStrictEqual([{ doc: '{}' }, { doc: '{}' }]);
			await expect(
				writer.insert('domain_text').values(input).execute(),
			).rejects.toMatchObject({ code: '23514', constraint: 'value_required' });
			expect(
				(await client.query(`SELECT id FROM ${scope}.domain_text`)).rows,
			).toStrictEqual([]);
			const explicit = schema({
				domain_docs: {
					...table,
					doc: { type: 'json', dbType: 'pg_catalog.json' },
				},
				domain_text: {
					...table,
					doc: { type: 'json', dbType: 'pg_catalog.jsonb' },
				},
			});
			const old = createOrm({ schema: explicit, adapter: adapter() });
			await old
				.update('domain_docs')
				.batchSet('id', [
					{ id: 1, doc: first },
					{ id: 2, doc: ['generated'] },
				])
				.execute();
			await old.insert('domain_text').values(input).execute();
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.domain_docs ORDER BY id`,
					)
				).rows,
			).toStrictEqual([{ doc: first }, { doc: '["generated"]' }]);
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.domain_text WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ doc: '{"dupe": 2}' }]);
		} finally {
			await client.query('ROLLBACK');
		}
	});

	it('uses the explicit JSON route when a neighboring domain check is inaccessible', async () => {
		await client.query('BEGIN');
		try {
			const role = 'dbsp_record_domain_writer';
			await client.query(`CREATE ROLE ${role};
				CREATE FUNCTION ${scope}.domain_accepts(int) RETURNS bool LANGUAGE plpgsql AS $$BEGIN RETURN true; END$$;
				REVOKE EXECUTE ON FUNCTION ${scope}.domain_accepts(int) FROM PUBLIC;
				CREATE DOMAIN ${scope}.guarded_number AS int CHECK (${scope}.domain_accepts(VALUE));
				CREATE TABLE ${scope}.domain_acl (id int PRIMARY KEY, doc json, n ${scope}.guarded_number);
				INSERT INTO ${scope}.domain_acl VALUES (1, '{}', 1), (2, '{}', 2);
				GRANT USAGE ON SCHEMA ${scope} TO ${role};
				GRANT UPDATE (doc), SELECT (id) ON ${scope}.domain_acl TO ${role};
				SET LOCAL ROLE ${role}`);
			const id = { type: 'integer', primaryKey: true } as const;
			const implicit = schema({ domain_acl: { id, doc: 'json' } });
			const explicit = schema({
				domain_acl: { id, doc: { type: 'json', dbType: 'pg_catalog.json' } },
			});
			const adapter = () =>
				createPgAdapter(client, { borrowedClient: true, schemaName: scope });
			const writer = createOrm({ schema: implicit, adapter: adapter() });
			const rows = [
				{ id: 1, doc: first },
				{ id: 2, doc: ['generated'] },
			];
			await expect(
				writer.update('domain_acl').batchSet('id', rows).execute(),
			).rejects.toMatchObject({
				code: '42501',
				message: expect.stringContaining('domain_accepts'),
			});
			await client.query('RESET ROLE');
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.domain_acl ORDER BY id`,
					)
				).rows,
			).toStrictEqual([{ doc: '{}' }, { doc: '{}' }]);
			await client.query(`SET LOCAL ROLE ${role}`);
			await createOrm({ schema: explicit, adapter: adapter() })
				.update('domain_acl')
				.batchSet('id', rows)
				.execute();
			await client.query('RESET ROLE');
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.domain_acl ORDER BY id`,
					)
				).rows,
			).toStrictEqual([{ doc: first }, { doc: '["generated"]' }]);
		} finally {
			await client.query('ROLLBACK');
		}
	});

	it('refuses an array inferred from a scalar JSON model and accepts the declared array in VALUES', async () => {
		await client.query('BEGIN');
		try {
			await client.query(
				`CREATE TABLE ${scope}.array_docs (id int PRIMARY KEY, doc jsonb[])`,
			);
			const id = { type: 'integer', primaryKey: true } as const;
			const implicit = schema({ array_docs: { id, doc: 'json' } });
			const explicit = schema({
				array_docs: { id, doc: { type: 'json', dbType: 'pg_catalog.jsonb[]' } },
			});
			const adapter = () =>
				createPgAdapter(client, { borrowedClient: true, schemaName: scope });
			await expect(
				createOrm({ schema: implicit, adapter: adapter() })
					.insert('array_docs')
					.values(input)
					.execute(),
			).rejects.toMatchObject({
				code: '42804',
				message: expect.stringContaining('CASE types'),
			});
			expect(
				(await client.query(`SELECT id FROM ${scope}.array_docs`)).rows,
			).toStrictEqual([]);
			await createOrm({ schema: explicit, adapter: adapter() })
				.insert('array_docs')
				.values({ id: 1, doc: ['{"key":1}'] })
				.execute();
			expect(
				(await client.query(`SELECT doc[1]::text FROM ${scope}.array_docs`))
					.rows,
			).toStrictEqual([{ doc: '{"key": 1}' }]);
		} finally {
			await client.query('ROLLBACK');
		}
	});

	it('uses application assignment casts with an explicit historical JSONB override', async () => {
		await client.query('BEGIN');
		try {
			await client.query(`CREATE TYPE ${scope}.cast_result AS ENUM ('from_jsonb', ' { "dupe": 1, "dupe": 2 } ');
				CREATE FUNCTION ${scope}.from_jsonb(jsonb) RETURNS ${scope}.cast_result LANGUAGE plpgsql IMMUTABLE AS $$
				BEGIN
					IF $1 <> '{}'::jsonb THEN RAISE EXCEPTION 'unexpected JSONB assignment' USING ERRCODE = 'P1344'; END IF;
					RETURN 'from_jsonb'::${scope}.cast_result;
				END $$;
				CREATE FUNCTION ${scope}.from_json(json) RETURNS ${scope}.cast_result LANGUAGE plpgsql IMMUTABLE AS $$
				BEGIN RAISE EXCEPTION 'unexpected JSON assignment' USING ERRCODE = 'P1293'; END $$;
				CREATE CAST (jsonb AS ${scope}.cast_result) WITH FUNCTION ${scope}.from_jsonb(jsonb) AS ASSIGNMENT;
				CREATE TABLE ${scope}.app (id int PRIMARY KEY, doc ${scope}.cast_result);`);
			const id = { type: 'integer', primaryKey: true } as const;
			const implicit = schema({ app: { id, doc: 'json' } });
			const explicit = schema({
				app: { id, doc: { type: 'json', dbType: 'pg_catalog.jsonb' } },
			});
			const app = createOrm({
				schema: implicit,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					schemaName: scope,
				}),
			});
			const old = createOrm({
				schema: explicit,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					schemaName: scope,
				}),
			});
			const documents = ids.map((rowId) => ({ id: rowId, doc: first }));
			await expect(
				app.insert('app').values(documents).execute(),
			).rejects.toMatchObject({ code: '22023' });
			expect(
				(await client.query(`SELECT id FROM ${scope}.app`)).rows,
			).toStrictEqual([]);
			await old
				.insert('app')
				.values(ids.map((rowId) => ({ id: rowId, doc: '{}' })))
				.execute();
			expect(
				(await client.query(`SELECT doc::text FROM ${scope}.app WHERE id = 1`))
					.rows,
			).toStrictEqual([{ doc: 'from_jsonb' }]);
			await expect(
				app
					.update('app')
					.batchSet('id', [{ id: 1, doc: first }])
					.execute(),
			).rejects.toMatchObject({ code: '22023' });
			await expect(
				app
					.update('app')
					.batchSet('id', [
						{ id: 1, doc: null },
						{ id: 2, doc: first },
					])
					.where(eq('id', 1))
					.execute(),
			).rejects.toMatchObject({ code: '22023' });
			expect(
				(await client.query(`SELECT doc::text FROM ${scope}.app WHERE id = 1`))
					.rows,
			).toStrictEqual([{ doc: 'from_jsonb' }]);
			await client.query(
				`TRUNCATE ${scope}.app; CREATE CAST (json AS ${scope}.cast_result) WITH FUNCTION ${scope}.from_json(json) AS ASSIGNMENT`,
			);
			await expect(
				app.insert('app').values(documents).execute(),
			).rejects.toMatchObject({ code: '22023' });
			await expect(
				app
					.insert('app')
					.values(ids.map((rowId) => ({ id: rowId + 51, doc: '{}' })))
					.execute(),
			).rejects.toMatchObject({
				code: '22P02',
				where: expect.stringContaining('unnamed portal parameter'),
			});
			expect(
				(await client.query(`SELECT id FROM ${scope}.app`)).rows,
			).toStrictEqual([]);
		} finally {
			await client.query('ROLLBACK');
		}
	});

	it('retains the native typed update when jsonb is shadowed and the type is explicit', async () => {
		const shadow = 'json_array_shadow';
		await client.query('BEGIN');
		try {
			await client.query(`CREATE SCHEMA ${shadow}; CREATE TYPE ${shadow}.jsonb AS ENUM (' { "dupe": 1, "dupe": 2 } ');
				CREATE FUNCTION ${shadow}.to_native(${shadow}.jsonb) RETURNS pg_catalog.json LANGUAGE sql IMMUTABLE AS $$SELECT '"old"'::pg_catalog.json$$;
				CREATE CAST (${shadow}.jsonb AS pg_catalog.json) WITH FUNCTION ${shadow}.to_native(${shadow}.jsonb) AS ASSIGNMENT;
				INSERT INTO ${scope}.docs (id, doc) VALUES (1, '{}'); SET LOCAL search_path = ${shadow}, pg_catalog`);
			await expect(
				database()
					.update('docs')
					.batchSet('id', [{ id: 1, doc: first }])
					.execute(),
			).rejects.toMatchObject({ code: '42846' });
			await expect(
				database().insert('docs').values(input).execute(),
			).rejects.toMatchObject({ code: '22023' });
			expect(
				(await client.query(`SELECT id, doc::text FROM ${scope}.docs`)).rows,
			).toStrictEqual([{ id: 1, doc: '{}' }]);
			const application = schema({
				docs: {
					id: { type: 'integer', primaryKey: true },
					doc: { type: 'json', dbType: `${shadow}.jsonb` },
				},
			});
			await createOrm({
				schema: application,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					schemaName: scope,
				}),
			})
				.insert('docs')
				.values(ids.map((id) => ({ id: id + 51, doc: first })))
				.execute();
			expect(
				(
					await client.query(
						`SELECT doc::text FROM ${scope}.docs WHERE id = 52`,
					)
				).rows,
			).toStrictEqual([{ doc: '"old"' }]);
			const explicit = schema({
				docs: {
					id: { type: 'integer', primaryKey: true },
					doc: { type: 'json', dbType: 'pg_catalog.jsonb' },
					note: 'text',
				},
			});
			const writer = createOrm({
				schema: explicit,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					model: explicit.model,
					schemaName: scope,
				}),
			});
			const filtered = writer
				.update('docs')
				.batchSet('id', [{ id: 1, doc: escaped }])
				.where(eq('id', 2));
			expect(filtered.dump().sql).toContain('CAST($3 AS pg_catalog.jsonb[])');
			await expect(filtered.execute()).rejects.toMatchObject({
				code: '22P05',
				where: expect.stringContaining('unnamed portal parameter'),
			});
			await writer
				.update('docs')
				.batchSet('id', [{ id: 1, doc: first }])
				.set({ note: rawSql('jsonb_typeof(t.doc)') })
				.execute();
			expect(
				(
					await client.query(
						`SELECT doc::text, note FROM ${scope}.docs WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ doc: '{"dupe": 2}', note: 'object' }]);
		} finally {
			await client.query('ROLLBACK');
		}
	});

	it('compiles the pre-hook dump and uses the value accepted by the execution hook', async () => {
		let receipts = 0;
		const hooks = createHookManager().beforeMutation(
			<T>(ctx: MutationHookContext<T>) => {
				receipts++;
				const authored = String.raw` {"city":"Évry","slash":"\u005c"} `;
				return {
					...ctx,
					data: ids.map((id) => ({ id, doc: authored })) as T[],
				};
			},
		);
		const hooked = createOrm({
			schema: definition,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				model: definition.model,
				schemaName: scope,
			}),
			hooks,
		});
		const write = hooked
			.insert('docs')
			.values(ids.map((id) => ({ id, doc: { original: true } })));
		expect(write.dump()).toMatchObject({
			sql: 'INSERT INTO json_array_transport.docs (id, doc) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS doc',
			params: [ids, Array<{ original: boolean }>(51).fill({ original: true })],
		});
		expect(receipts).toBe(0);
		const query = vi.spyOn(client, 'query');
		await write.execute();
		expect(receipts).toBe(1);
		expect(statementCalls(query.mock.calls)).toContainEqual([
			insert('docs'),
			[ids, Array<string>(51).fill(' {"city":"Évry","slash":"\\u005c"} ')],
		]);
		expect(
			(await client.query(`SELECT doc::text FROM ${scope}.docs WHERE id = 1`))
				.rows,
		).toStrictEqual([{ doc: ' {"city":"Évry","slash":"\\u005c"} ' }]);
	});
});

describe('matchInput', () => {
	const scope = 'insert_match_input';
	const serial = {
		type: 'integer',
		primaryKey: true,
		autoIncrement: true,
	} as const;
	const identity = { type: 'integer', primaryKey: true } as const;
	const names = { k: 'text', n: 'integer' } as const;
	const definition = schema({
		t: { id: serial, ...names },
		always_id: { id: identity, ...names },
		default_id: { id: identity, ...names },
		collisions: {
			id: serial,
			dbsp_ord: 'text',
			dbsp_ord1: 'text',
			dbsp_inserted_row: 'boolean',
			dbsp_key: 'text',
			dbsp_returned_key: 'text',
		},
		custom_type: { id: serial, status: { type: 'text', dbType: '_status' } },
		arbiters: {
			id: serial,
			k: { type: 'text', unique: true },
			n: { type: 'integer', unique: true },
		},
		json_transport: {
			id: serial,
			k: { type: 'text', unique: true },
			doc: 'json',
			converted: 'json',
			explicit_doc: { type: 'json', dbType: 'pg_catalog.jsonb' },
		},
		secondary_serial: {
			id: serial,
			small: { type: 'integer', dbType: 'smallserial' },
			standard: { type: 'integer', dbType: 'serial' },
			large: { type: 'bigint', dbType: 'bigserial', js: 'number' },
		},
		cells: {
			id: serial,
			doc: { type: 'jsonb', nullable: true },
			big: { type: 'bigint', js: 'number', nullable: true },
			vc: { type: 'string', dbType: 'varchar(3)', nullable: true },
			ch: { type: 'string', dbType: 'character(5)', nullable: true },
			bt: { type: 'string', dbType: 'bit(3)', nullable: true },
			bin: { type: 'text', dbType: '"pg_catalog"."bytea"', nullable: true },
		},
		null_setting: {
			id: serial,
			k: { type: 'text', nullable: true, unique: true },
			v: { type: 'text', nullable: true },
			n: { type: 'integer', nullable: true },
			doc: { type: 'jsonb', nullable: true },
			bin: { type: 'text', dbType: 'pg_catalog.bytea', nullable: true },
			stamp: {
				type: 'datetime',
				dbType: 'pg_catalog.timestamptz',
				nullable: true,
			},
		},
		repeated: { id: serial, ...names },
		cycling: { id: serial, ...names },
		no_sequence: { id: serial, ...names },
		parent: { id: identity, ...names },
		child: { id: identity, ...names },
		camelRows: { rowId: serial, someValue: 'text' },
	});
	const tables = new Map(definition.model.tables);
	for (const [tableName, table] of tables) {
		if (['always_id', 'default_id', 'parent', 'child'].includes(tableName))
			tables.set(tableName, {
				...table,
				columns: table.columns.map((column) =>
					column.name === 'id'
						? {
								...column,
								identity: tableName === 'default_id' ? 'byDefault' : 'always',
							}
						: column,
				),
			});
		if (tableName === 't')
			tables.set(tableName, {
				...table,
				columns: table.columns.map((column) =>
					column.name === 'k' ? { ...column, unique: true } : column,
				),
			});
	}
	const model = new ModelIRImpl(tables, new Map(definition.model.relations));
	const matchSchema = { ...definition, model };
	const enabled = { matchInput: true } as const;
	const selected = ['id', 'k', 'n'] as const;
	const inputs = [
		{ k: 'k3', n: 0 },
		{ k: 'k2', n: 1 },
		{ k: 'k1', n: 2 },
	];
	let pool: Pool;
	const makeMatchOrm = (
		connection: Pool,
		hooks?: ReturnType<typeof createHookManager>,
	) =>
		createOrm({
			schema: matchSchema,
			adapter: createPgAdapter(connection, { schemaName: scope }),
			...(hooks !== undefined && { hooks }),
		});
	const orm = () => makeMatchOrm(pool);
	const onClient = (
		client: PoolClient,
		hooks?: ReturnType<typeof createHookManager>,
	) =>
		createOrm({
			schema: matchSchema,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
				schemaName: scope,
			}),
			...(hooks !== undefined && { hooks }),
		});
	async function inSession(
		options: string,
		run: (client: PoolClient) => Promise<void>,
	): Promise<void> {
		const connection = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			options,
		});
		try {
			const client = await connection.connect();
			try {
				await run(client);
			} finally {
				client.release();
			}
		} finally {
			await connection.end();
		}
	}
	const query = async (text: string, values?: unknown[]) =>
		(await pool.query(text, values)).rows;
	const insert = () =>
		orm().insert('t').values(inputs).returning(selected, enabled);
	const skip = (rows = inputs, db = orm()) =>
		db
			.upsert('t')
			.values(rows)
			.onConflict(['k'])
			.doNothing()
			.returning(selected, enabled);
	const trigger = async (table: 't' | 'repeated', body: string) => {
		await query(`CREATE OR REPLACE FUNCTION ${scope}.match_trigger()
			RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$;
			CREATE TRIGGER match_trigger BEFORE INSERT ON ${scope}.${table}
			FOR EACH ROW EXECUTE FUNCTION ${scope}.match_trigger()`);
	};
	const moveKey = () => trigger('t', 'NEW.id := NEW.id + 1000; RETURN NEW;');
	const suppressMiddle = () =>
		trigger('t', "IF NEW.k = 'k2' THEN RETURN NULL; END IF; RETURN NEW;");

	function recordingPool(options?: string, recordParameters = false) {
		const connection = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			options,
		});
		const recordings: {
			sql: string;
			name?: string;
			parameters?: unknown[];
		}[] = [];
		connection.on('connect', (client) => {
			const query = client.query.bind(client);
			vi.spyOn(client, 'query').mockImplementation(((
				statement: string | { text: string; name?: string; values?: unknown[] },
				...args: unknown[]
			) => {
				recordings.push(
					typeof statement === 'string'
						? {
								sql: statement,
								...(recordParameters &&
									Array.isArray(args[0]) && { parameters: args[0] }),
							}
						: {
								sql: statement.text,
								...(statement.name !== undefined && { name: statement.name }),
								...(recordParameters &&
									statement.values !== undefined && {
										parameters: statement.values,
									}),
							},
				);
				return Reflect.apply(query, client, [statement, ...args]);
			}) as typeof client.query);
		});
		return { connection, recordings };
	}

	beforeAll(async () => {
		await dropSchema(scope);
		await createSchema(scope);
		pool = await getTestPool();
		await query(`
			CREATE TABLE ${scope}.t (id serial PRIMARY KEY, k text CONSTRAINT t_k_key UNIQUE, n integer);
			CREATE TABLE ${scope}.always_id (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, k text, n integer);
			CREATE TABLE ${scope}.default_id (id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, k text, n integer);
			CREATE TABLE ${scope}.collisions (id serial PRIMARY KEY, dbsp_ord text, dbsp_ord1 text, dbsp_inserted_row boolean, dbsp_key text, dbsp_returned_key text);
			CREATE TYPE ${scope}._status AS ENUM ('ready');
			CREATE TABLE ${scope}.custom_type (id serial PRIMARY KEY, status ${scope}._status);
			CREATE TABLE ${scope}.arbiters (id serial PRIMARY KEY, k text CONSTRAINT arbiters_k_key UNIQUE, n integer CONSTRAINT arbiters_n_key UNIQUE);
			CREATE TABLE ${scope}.json_transport (id serial PRIMARY KEY, k pg_catalog.text UNIQUE, doc pg_catalog.json, converted pg_catalog.jsonb, explicit_doc pg_catalog.jsonb);
			CREATE TABLE ${scope}.secondary_serial (id serial PRIMARY KEY, small smallserial, standard serial, large bigserial);
			CREATE TABLE ${scope}.cells (id serial PRIMARY KEY, doc jsonb, big bigint, vc varchar(3), ch character(5), bt bit(3), bin bytea);
			CREATE TABLE ${scope}.null_setting (id serial PRIMARY KEY, k text UNIQUE, v text, n int, doc jsonb, bin bytea, stamp timestamptz);
			CREATE TABLE ${scope}.repeated (id serial PRIMARY KEY DEFERRABLE INITIALLY DEFERRED, k text UNIQUE, n integer);
			CREATE TABLE ${scope}.cycling (id serial PRIMARY KEY, k text UNIQUE, n integer);
			CREATE TABLE ${scope}.no_sequence (id integer PRIMARY KEY, k text, n integer);
			CREATE TABLE ${scope}.parent (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, k text, n integer) PARTITION BY RANGE (id);
			CREATE TABLE ${scope}.child PARTITION OF ${scope}.parent FOR VALUES FROM (1) TO (1000);
			CREATE TABLE ${scope}.camel_rows (row_id serial PRIMARY KEY, some_value text);
		`);
	});

	beforeEach(async () => {
		await query(`
			DROP TRIGGER IF EXISTS match_trigger ON ${scope}.t;
			DROP TRIGGER IF EXISTS match_trigger ON ${scope}.repeated;
			TRUNCATE ${scope}.t, ${scope}.always_id, ${scope}.default_id, ${scope}.collisions, ${scope}.secondary_serial,
				${scope}.cells, ${scope}.null_setting, ${scope}.repeated, ${scope}.cycling, ${scope}.no_sequence, ${scope}.custom_type,
				${scope}.parent, ${scope}.camel_rows, ${scope}.arbiters, ${scope}.json_transport RESTART IDENTITY
		`);
	});

	afterAll(async () => {
		await dropSchema(scope);
		await closeTestDb();
	});

	async function readBack(
		table: 't' | 'always_id' | 'default_id',
		result: readonly { id: number }[],
	) {
		return query(
			`SELECT t.id, t.k, t.n FROM unnest($1::int[]) WITH ORDINALITY AS x(id, ord)
			JOIN ${scope}.${table} AS t USING (id) ORDER BY x.ord`,
			[result.map(({ id }) => id)],
		);
	}

	it('matches the ids stored with three inputs in input order', async () => {
		await query(
			`ALTER SEQUENCE ${scope}.t_id_seq INCREMENT BY -1 RESTART WITH 40`,
		);
		try {
			const result = await insert().execute();
			expect(result.map(({ k, n }) => ({ k, n }))).toEqual([
				{ k: 'k3', n: 0 },
				{ k: 'k2', n: 1 },
				{ k: 'k1', n: 2 },
			]);
			expect(await readBack('t', result)).toEqual(result);
		} finally {
			await query(
				`ALTER SEQUENCE ${scope}.t_id_seq INCREMENT BY 1 RESTART WITH 1`,
			);
		}
	});

	it('matches 60 inputs with the same SQL as three inputs', async () => {
		const expected = [
			'k60',
			'k59',
			'k58',
			'k57',
			'k56',
			'k55',
			'k54',
			'k53',
			'k52',
			'k51',
			'k50',
			'k49',
			'k48',
			'k47',
			'k46',
			'k45',
			'k44',
			'k43',
			'k42',
			'k41',
			'k40',
			'k39',
			'k38',
			'k37',
			'k36',
			'k35',
			'k34',
			'k33',
			'k32',
			'k31',
			'k30',
			'k29',
			'k28',
			'k27',
			'k26',
			'k25',
			'k24',
			'k23',
			'k22',
			'k21',
			'k20',
			'k19',
			'k18',
			'k17',
			'k16',
			'k15',
			'k14',
			'k13',
			'k12',
			'k11',
			'k10',
			'k9',
			'k8',
			'k7',
			'k6',
			'k5',
			'k4',
			'k3',
			'k2',
			'k1',
		];
		const b = orm()
			.insert('t')
			.values(
				Array.from({ length: 60 }, (_, n) => ({
					k: `k${60 - n}`,
					n,
				})),
			)
			.returning(selected, enabled);
		expect(b.dump().sql).toBe(insert().dump().sql);
		await query(
			`ALTER SEQUENCE ${scope}.t_id_seq INCREMENT BY -1 RESTART WITH 100`,
		);
		try {
			const result = await b.execute();
			expect(result.map(({ k }) => k)).toEqual(expected);
			expect(result.map(({ n }) => n)).toEqual([
				0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
				20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37,
				38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55,
				56, 57, 58, 59,
			]);
			expect(await readBack('t', result)).toEqual(result);
		} finally {
			await query(
				`ALTER SEQUENCE ${scope}.t_id_seq INCREMENT BY 1 RESTART WITH 1`,
			);
		}
	});

	it.each(['always_id', 'default_id'] as const)(
		'matches sequence keys on %s',
		async (table) => {
			const b = orm().insert(table).values(inputs).returning(selected, enabled);
			const result = await b.execute();
			expect(result.map(({ k, n }) => ({ k, n }))).toEqual([
				{ k: 'k3', n: 0 },
				{ k: 'k2', n: 1 },
				{ k: 'k1', n: 2 },
			]);
			expect(await readBack(table, result)).toEqual(result);
		},
	);

	it('returns columns whose labels collide with private labels and ordinal suffixes', async () => {
		const result = await orm()
			.insert('collisions')
			.values([
				{
					dbsp_ord: 'b',
					dbsp_ord1: 'b1',
					dbsp_inserted_row: false,
					dbsp_key: 'kb',
					dbsp_returned_key: 'rb',
				},
				{
					dbsp_ord: 'a',
					dbsp_ord1: 'a1',
					dbsp_inserted_row: true,
					dbsp_key: 'ka',
					dbsp_returned_key: 'ra',
				},
			])
			.returning(
				[
					'dbsp_ord',
					'dbsp_ord1',
					'dbsp_inserted_row',
					'dbsp_key',
					'dbsp_returned_key',
				],
				enabled,
			)
			.execute();
		const expected = [
			{
				dbsp_ord: 'b',
				dbsp_ord1: 'b1',
				dbsp_inserted_row: false,
				dbsp_key: 'kb',
				dbsp_returned_key: 'rb',
			},
			{
				dbsp_ord: 'a',
				dbsp_ord1: 'a1',
				dbsp_inserted_row: true,
				dbsp_key: 'ka',
				dbsp_returned_key: 'ra',
			},
		];
		expect(result).toStrictEqual(expected);
		expect(
			await query(
				`SELECT dbsp_ord, dbsp_ord1, dbsp_inserted_row, dbsp_key, dbsp_returned_key FROM ${scope}.collisions ORDER BY dbsp_ord DESC`,
			),
		).toStrictEqual(expected);
	});

	it('carries explicit values for secondary serial columns at their physical widths', async () => {
		await expect(
			orm()
				.insert('secondary_serial')
				.values({ small: 32000, standard: 100000, large: 3000000000 })
				.returning(['id', 'small', 'standard', 'large'], enabled)
				.execute(),
		).resolves.toStrictEqual([
			{ id: 1, small: 32000, standard: 100000, large: 3000000000 },
		]);
		expect(
			await query(
				`SELECT id, small, standard, large::text AS large FROM ${scope}.secondary_serial`,
			),
		).toEqual([{ id: 1, small: 32000, standard: 100000, large: '3000000000' }]);
	});

	it('stores parameter-shaped documents as JSON with array_nulls off', async () => {
		const doc = { kind: 'param', value: null, tag: 'kept' };
		await inSession('-c array_nulls=off', async (client) => {
			await expect(
				onClient(client)
					.insert('null_setting')
					.values([
						{ k: 'plain', doc },
						{ k: 'wrapped', doc: param(doc) },
					] as never)
					.returning(['doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([
				{ doc: { kind: 'param', value: null, tag: 'kept' } },
				{ doc: { kind: 'param', value: null, tag: 'kept' } },
			]);
		});
		expect(
			await query(
				`SELECT k, doc, doc IS NULL AS sql_null FROM ${scope}.null_setting ORDER BY k`,
			),
		).toEqual([
			{
				k: 'plain',
				doc: { kind: 'param', value: null, tag: 'kept' },
				sql_null: false,
			},
			{
				k: 'wrapped',
				doc: { kind: 'param', value: null, tag: 'kept' },
				sql_null: false,
			},
		]);
	});

	it('preserves reference-shaped JSON while refusing explicit outer references from either path', async () => {
		const doc = { kind: 'ref', column: 'id', outer: true };
		const asWritten = (value: unknown, connection = pool) =>
			makeMatchOrm(
				connection,
				createHookManager().beforeMutation(
					<T>(ctx: MutationHookContext<T>) => ({
						...ctx,
						data: [{ doc: value }] as T[],
					}),
				),
			);
		const stored = [{ doc: { kind: 'ref', column: 'id', outer: true } }];
		await expect(
			orm()
				.insert('cells')
				.values({ doc } as never)
				.returning(['doc'], enabled)
				.execute(),
		).resolves.toStrictEqual(stored);
		await expect(
			orm()
				.insert('cells')
				.values({ doc: param(doc) })
				.returning(['doc'], enabled)
				.execute(),
		).resolves.toStrictEqual(stored);
		await expect(
			asWritten(doc)
				.insert('cells')
				.values({ doc: null } as never)
				.returning(['doc'], enabled)
				.execute(),
		).resolves.toStrictEqual(stored);
		const { connection, recordings } = recordingPool();
		try {
			for (const [mode, build] of Object.entries(jsonWrites)) {
				const message = `Invalid ${mode}: returning({ matchInput }) cannot carry column 'doc': row 1 has an expression cell; remove matchInput to keep it`;
				for (const value of [outerRef('id'), param(outerRef('id'))]) {
					const db = makeMatchOrm(connection);
					const hooks = createHookManager().beforeMutation(
						<T>(ctx: MutationHookContext<T>) => ({
							...ctx,
							data: [{ k: 'hook-reference', doc: value }] as T[],
						}),
					);
					for (const pending of [
						build(db, 'reference', value),
						build(makeMatchOrm(connection, hooks), 'hook-original', null),
					]) {
						await expect(
							pending.returning(['doc'], enabled).execute(),
						).rejects.toThrow(expect.objectContaining({ message }));
					}
				}
			}
			expect(recordings).toEqual([]);
		} finally {
			await connection.end();
		}
		expect(await query(`SELECT doc FROM ${scope}.cells ORDER BY id`)).toEqual([
			{ doc: { kind: 'ref', column: 'id', outer: true } },
			{ doc: { kind: 'ref', column: 'id', outer: true } },
			{ doc: { kind: 'ref', column: 'id', outer: true } },
		]);
	});

	it('carries JSON in matching writes when a symbol holds no expression mark', async () => {
		const doc = Object.defineProperty(
			{ kind: 'param', value: 7 },
			Symbol.for('dbsp.expression.v1'),
			{ value: false },
		);
		await expect(
			orm()
				.insert('cells')
				.values({ doc })
				.returning(['doc'], enabled)
				.execute(),
		).resolves.toStrictEqual([{ doc: { kind: 'param', value: 7 } }]);
		expect(await query(`SELECT doc FROM ${scope}.cells ORDER BY id`)).toEqual([
			{ doc: { kind: 'param', value: 7 } },
		]);
	});

	it('distinguishes a descriptor-only matching payload from a factory parameter', async () => {
		const payload = { kind: 'param', value: 7 };
		const marked = Object.defineProperty(
			{ ...payload },
			Symbol.for('dbsp.expression.v1'),
			{ value: true },
		);
		const write = orm()
			.insert('cells')
			.values({ doc: marked })
			.returning(['doc'], enabled);
		await expect(write.execute()).rejects.toThrow(
			'without a compatible DBSP brand',
		);
		expect(await query(`SELECT doc FROM ${scope}.cells ORDER BY id`)).toEqual(
			[],
		);
		await expect(
			orm()
				.insert('cells')
				.values({ doc: param(payload) })
				.returning(['doc'], enabled)
				.execute(),
		).resolves.toStrictEqual([{ doc: { kind: 'param', value: 7 } }]);
	});

	it('carries an unqualified custom scalar whose name starts with an underscore', async () => {
		await inSession(`-c search_path=${scope},pg_catalog`, async (client) => {
			await expect(
				onClient(client)
					.insert('custom_type')
					.values({ status: 'ready' })
					.returning(['status'], enabled)
					.execute(),
			).resolves.toStrictEqual([{ status: 'ready' }]);
		});
		expect(await query(`SELECT status FROM ${scope}.custom_type`)).toEqual([
			{ status: 'ready' },
		]);
	});

	it('keeps json text until PostgreSQL assigns it to the target column', async () => {
		const input = '{ "duplicate": 1, "duplicate": 2 }';
		const row = { doc: input, converted: input, explicit_doc: input };
		const database = orm();
		await expect(
			database
				.insert('json_transport')
				.values({ k: 'inserted', ...row })
				.returning(['k'], enabled)
				.execute(),
		).resolves.toStrictEqual([{ k: 'inserted' }]);
		await expect(
			database
				.upsert('json_transport')
				.values({ k: 'upserted', ...row })
				.onConflict(['k'])
				.doNothing()
				.returning(['k'], enabled)
				.execute(),
		).resolves.toStrictEqual([{ k: 'upserted' }]);
		expect(
			await query(
				`SELECT k, doc::text, converted::text, explicit_doc::text FROM ${scope}.json_transport ORDER BY k`,
			),
		).toStrictEqual([
			{
				k: 'inserted',
				doc: '{ "duplicate": 1, "duplicate": 2 }',
				converted: '{"duplicate": 2}',
				explicit_doc: '{"duplicate": 2}',
			},
			{
				k: 'upserted',
				doc: '{ "duplicate": 1, "duplicate": 2 }',
				converted: '{"duplicate": 2}',
				explicit_doc: '{"duplicate": 2}',
			},
		]);
	});

	it('uses native PostgreSQL types from introspection in ordinary and matching casts', async () => {
		await inSession('-c array_nulls=on -c timezone=UTC', async (client) => {
			await client.query('BEGIN');
			try {
				await client.query(`
					CREATE TABLE ${scope}.catalog_transport (
						id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
						k pg_catalog.text UNIQUE, note pg_catalog.text, n pg_catalog.int4,
						moment timestamp(2) with time zone, amount numeric(5,2)
					)`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					schemaName: scope,
				});
				const model = await adapter.introspect({
					schema: scope,
					include: ['catalog_transport'],
				});
				const database = createOrm({ model, adapter }).withSchema(scope);
				await client.query(
					`CREATE DOMAIN ${scope}.text AS pg_catalog.text CHECK (VALUE = 'only'); SET LOCAL search_path TO ${scope}, pg_catalog`,
				);
				const bulk = Array.from({ length: 60 }, (_, n) => ({
					k: `bulk-${n}`,
					note: 'stored',
					n,
				}));
				const ordinaryInsert = database
					.insert('catalog_transport')
					.values(bulk)
					.returning(['id'])
					.dump();
				const ordinaryUpsert = database
					.upsert('catalog_transport')
					.values(bulk)
					.onConflict(['k'])
					.doNothing()
					.returning(['id'])
					.dump();
				expect(ordinaryInsert.sql).toBe(
					'INSERT INTO insert_match_input.catalog_transport (k, note, n) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS note, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS n RETURNING catalog_transport.id AS id',
				);
				expect(ordinaryUpsert.sql).toBe(
					'INSERT INTO insert_match_input.catalog_transport (k, note, n) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS note, pg_catalog.unnest(CAST($3 AS pg_catalog.int4[])) AS n ON CONFLICT (k) DO NOTHING RETURNING catalog_transport.id AS id',
				);
				const projection = ['k', 'note', 'n'];
				await expect(
					database
						.insert('catalog_transport')
						.values({ k: 'inserted', note: 'stored', n: 9 })
						.returning(projection, enabled)
						.execute(),
				).resolves.toStrictEqual([{ k: 'inserted', note: 'stored', n: 9 }]);
				await expect(
					database
						.upsert('catalog_transport')
						.values({ k: 'upserted', note: 'stored', n: 8 })
						.onConflict(['k'])
						.doNothing()
						.returning(projection, enabled)
						.execute(),
				).resolves.toStrictEqual([{ k: 'upserted', note: 'stored', n: 8 }]);
				const precise = {
					moment: '2026-12-03 15:02:06.128+02',
					amount: '10.128',
				};
				const precision = database
					.insert('catalog_transport')
					.values(precise)
					.returning(['id'], enabled);
				const unmatched =
					'(SELECT pg_catalog.count(*) FROM dbsp_inserted WHERE NOT (EXISTS (SELECT 1 FROM dbsp_reserved WHERE dbsp_reserved.dbsp_key OPERATOR(pg_catalog.=) dbsp_inserted.dbsp_returned_key)))';
				const returnedRepeats =
					'(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM dbsp_inserted GROUP BY dbsp_returned_key HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS dbsp_returned_duplicates)';
				const reservedRepeats =
					'(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM dbsp_reserved GROUP BY dbsp_key HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS dbsp_reserved_duplicates)';
				const missing =
					'(SELECT pg_catalog.count(*) FROM dbsp_reserved) OPERATOR(pg_catalog.-) (SELECT pg_catalog.count(*) FROM dbsp_inserted)';
				const precisionSql = (source: string, relation = '$3', key = '$4') =>
					[
						'WITH dbsp_reserved AS (SELECT dbsp_input.dbsp_ord, pg_catalog.nextval((SELECT COALESCE(CAST(dbsp_sequence.dbsp_sequence_name AS pg_catalog.regclass),',
						`CAST(CAST(pg_catalog.concat('insert on catalog_transport: key ''', CAST(${key} AS pg_catalog.text), ''' has no sequence on this table; insert through the table that owns it') AS pg_catalog.int4) AS pg_catalog.regclass))`,
						`FROM (SELECT pg_catalog.pg_get_serial_sequence(CAST(CAST(${relation} AS pg_catalog.regclass) AS pg_catalog.text), ${key}) AS dbsp_sequence_name) AS dbsp_sequence)) AS dbsp_key, dbsp_input.dbsp_c0, dbsp_input.dbsp_c1`,
						source,
						'dbsp_inserted AS (INSERT INTO insert_match_input.catalog_transport (id, moment, amount) SELECT dbsp_reserved.dbsp_key, dbsp_reserved.dbsp_c0, dbsp_reserved.dbsp_c1 FROM dbsp_reserved',
						'RETURNING catalog_transport.id AS dbsp_returned_key, catalog_transport.id AS dbsp_r0),',
						'dbsp_matched AS (SELECT dbsp_reserved.dbsp_ord, dbsp_inserted.dbsp_returned_key, dbsp_inserted.dbsp_r0',
						'FROM dbsp_reserved FULL JOIN dbsp_inserted ON dbsp_reserved.dbsp_key OPERATOR(pg_catalog.=) dbsp_inserted.dbsp_returned_key)',
						'SELECT dbsp_matched.dbsp_ord, dbsp_matched.dbsp_returned_key IS NOT NULL AS dbsp_inserted_row, dbsp_matched.dbsp_r0 AS id FROM dbsp_matched WHERE (SELECT CASE',
						`WHEN ${unmatched} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('insert on catalog_transport: ', ${unmatched}, ' returned rows match no input row') AS pg_catalog.int4)`,
						`WHEN ${returnedRepeats} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('insert on catalog_transport: ', ${returnedRepeats}, ' returned keys repeat') AS pg_catalog.int4)`,
						`WHEN ${reservedRepeats} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('insert on catalog_transport: ', ${reservedRepeats}, ' reserved keys repeat') AS pg_catalog.int4)`,
						`WHEN (${missing}) OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('insert on catalog_transport: ', ${missing}, ' input rows have no inserted row') AS pg_catalog.int4) END) IS NULL`,
					].join(' ');
				expect(precision.dump().sql).toBe(
					precisionSql(
						[
							'FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.timestamptz[])) AS dbsp_c0, pg_catalog.unnest(CAST($2 AS pg_catalog.numeric[])) AS dbsp_c1,',
							'pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS pg_catalog.timestamptz[])), pg_catalog.cardinality(CAST($2 AS pg_catalog.numeric[])))) AS g ORDER BY g)) AS dbsp_ord) AS dbsp_input),',
						].join(' '),
					),
				);
				const guarded = database
					.insert('catalog_transport')
					.values([precise, { moment: null, amount: null }])
					.returning(['id'], enabled);
				const nullableSource = [
					'FROM (SELECT pg_catalog.unnest(ARRAY(SELECT CASE WHEN dbsp_packed0.dbsp_ord IS NULL THEN NULL::pg_catalog.timestamptz ELSE dbsp_packed0.dbsp_c0 END',
					'FROM (SELECT pg_catalog.generate_series(CAST(1 AS bigint), CAST(2 AS bigint)) AS dbsp_ord) AS dbsp_positions0',
					'LEFT JOIN (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.timestamptz[])) AS dbsp_c0, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS dbsp_ord) AS dbsp_packed0',
					'ON dbsp_positions0.dbsp_ord OPERATOR(pg_catalog.=) dbsp_packed0.dbsp_ord ORDER BY dbsp_positions0.dbsp_ord)) AS dbsp_c0,',
					'pg_catalog.unnest(ARRAY(SELECT CASE WHEN dbsp_packed1.dbsp_ord IS NULL THEN NULL::pg_catalog.numeric ELSE dbsp_packed1.dbsp_c1 END',
					'FROM (SELECT pg_catalog.generate_series(CAST(1 AS bigint), CAST(2 AS bigint)) AS dbsp_ord) AS dbsp_positions1',
					'LEFT JOIN (SELECT pg_catalog.unnest(CAST($3 AS pg_catalog.numeric[])) AS dbsp_c1, pg_catalog.unnest(CAST($4 AS pg_catalog.int4[])) AS dbsp_ord) AS dbsp_packed1',
					'ON dbsp_positions1.dbsp_ord OPERATOR(pg_catalog.=) dbsp_packed1.dbsp_ord ORDER BY dbsp_positions1.dbsp_ord)) AS dbsp_c1,',
					'pg_catalog.generate_series(CAST(1 AS bigint), CAST(2 AS bigint)) AS dbsp_ord',
					"WHERE CASE WHEN pg_catalog.current_setting('array_nulls') OPERATOR(pg_catalog.=) 'on' THEN true ELSE CAST(pg_catalog.concat('insert on catalog_transport: returning({ matchInput }) requires array_nulls=on for SQL NULL cells') AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS dbsp_input),",
				].join(' ');
				const compiled = guarded.dump();
				expect(compiled.sql).toBe(precisionSql(nullableSource, '$5', '$6'));
				expect(compiled.params).toStrictEqual([
					['2026-12-03 15:02:06.128+02'],
					[1],
					['10.128'],
					[1],
					'"insert_match_input"."catalog_transport"',
					'id',
				]);
				const [withPrecision, withNulls] = await guarded.execute();
				const readPrecision = `SELECT moment::pg_catalog.text, amount::pg_catalog.text FROM ${scope}.catalog_transport WHERE id = $1`;
				expect(
					(await client.query(readPrecision, [withPrecision?.id])).rows,
				).toStrictEqual([
					{ moment: '2026-12-03 13:02:06.13+00', amount: '10.13' },
				]);
				expect(
					(await client.query(readPrecision, [withNulls?.id])).rows,
				).toStrictEqual([{ moment: null, amount: null }]);
				await expect(
					database
						.insert('catalog_transport')
						.values([
							{ k: 'inserted-guarded', note: 'stored', n: 7, ...precise },
							{ k: 'inserted-null', note: null, n: 6, ...precise },
						])
						.returning(projection, enabled)
						.execute(),
				).resolves.toStrictEqual([
					{ k: 'inserted-guarded', note: 'stored', n: 7 },
					{ k: 'inserted-null', note: null, n: 6 },
				]);
				await expect(
					database
						.upsert('catalog_transport')
						.values([
							{ k: 'upserted-guarded', note: 'stored', n: 5 },
							{ k: 'upserted-null', note: null, n: 4 },
						])
						.onConflict(['k'])
						.doNothing()
						.returning(projection, enabled)
						.execute(),
				).resolves.toStrictEqual([
					{ k: 'upserted-guarded', note: 'stored', n: 5 },
					{ k: 'upserted-null', note: null, n: 4 },
				]);
				expect(
					(
						await client.query(
							`SELECT k, note, n, moment::pg_catalog.text, amount::pg_catalog.text FROM ${scope}.catalog_transport WHERE k IS NOT NULL ORDER BY k`,
						)
					).rows,
				).toStrictEqual([
					{ k: 'inserted', note: 'stored', n: 9, moment: null, amount: null },
					{
						k: 'inserted-guarded',
						note: 'stored',
						n: 7,
						moment: '2026-12-03 13:02:06.13+00',
						amount: '10.13',
					},
					{
						k: 'inserted-null',
						note: null,
						n: 6,
						moment: '2026-12-03 13:02:06.13+00',
						amount: '10.13',
					},
					{ k: 'upserted', note: 'stored', n: 8, moment: null, amount: null },
					{
						k: 'upserted-guarded',
						note: 'stored',
						n: 5,
						moment: null,
						amount: null,
					},
					{
						k: 'upserted-null',
						note: null,
						n: 4,
						moment: null,
						amount: null,
					},
				]);
			} finally {
				await client.query('ROLLBACK');
			}
		});
	});

	it('keeps the identity of public scalar types from introspection', async () => {
		await inSession('', async (client) => {
			await client.query('BEGIN');
			try {
				await client.query(`
					CREATE TYPE public._int4 AS ENUM ('ready');
					CREATE TYPE public.box AS ENUM ('open');
					CREATE TYPE public.serial AS ENUM ('next');
				CREATE TYPE public.jsonb AS ENUM ('document');
				CREATE DOMAIN public.dbsp_match_doc AS pg_catalog.jsonb;
				CREATE TYPE ${scope}._int4 AS ENUM ('retargeted');
					CREATE TABLE public.dbsp_match_introspected (
						id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
						k text UNIQUE, status public._int4, bounds public.box,
					serial_value public.serial, json_value public.jsonb, doc public.dbsp_match_doc
				);
				CREATE TABLE ${scope}.dbsp_match_introspected (
					id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
					k text UNIQUE, status ${scope}._int4
				)`);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					schemaName: 'public',
				});
				const model = await adapter.introspect({
					schema: 'public',
					include: ['dbsp_match_introspected'],
				});
				const database = createOrm({ model, adapter }).withSchema('public');
				expect(() =>
					database
						.insert('dbsp_match_introspected')
						.values({ doc: [1, 2] })
						.returning(['id'], enabled)
						.dump(),
				).toThrow(
					expect.objectContaining({
						message:
							"Invalid insert: returning({ matchInput }) cannot carry column 'doc': row 1 has an array cell outside a JSON column; remove matchInput to keep it",
					}),
				);
				const values = {
					status: 'ready',
					bounds: 'open',
					serial_value: 'next',
					json_value: 'document',
				};
				const projection = [
					'k',
					'status',
					'bounds',
					'serial_value',
					'json_value',
				];
				await expect(
					database
						.insert('dbsp_match_introspected')
						.values({ k: 'inserted', ...values })
						.returning(projection, enabled)
						.execute(),
				).resolves.toStrictEqual([
					{
						k: 'inserted',
						status: 'ready',
						bounds: 'open',
						serial_value: 'next',
						json_value: 'document',
					},
				]);
				await expect(
					database
						.upsert('dbsp_match_introspected')
						.values({ k: 'upserted', ...values })
						.onConflict(['k'])
						.doNothing()
						.returning(projection, enabled)
						.execute(),
				).resolves.toStrictEqual([
					{
						k: 'upserted',
						status: 'ready',
						bounds: 'open',
						serial_value: 'next',
						json_value: 'document',
					},
				]);
				expect(
					(
						await client.query(
							'SELECT k, status, bounds, serial_value, json_value FROM public.dbsp_match_introspected ORDER BY k',
						)
					).rows,
				).toStrictEqual([
					{
						k: 'inserted',
						status: 'ready',
						bounds: 'open',
						serial_value: 'next',
						json_value: 'document',
					},
					{
						k: 'upserted',
						status: 'ready',
						bounds: 'open',
						serial_value: 'next',
						json_value: 'document',
					},
				]);
				await expect(
					database
						.withSchema(scope)
						.insert('dbsp_match_introspected')
						.values({ k: 'retargeted', status: 'retargeted' })
						.returning(['status'], enabled)
						.execute(),
				).resolves.toStrictEqual([{ status: 'retargeted' }]);
				expect(
					(
						await client.query(
							`SELECT k, status FROM ${scope}.dbsp_match_introspected`,
						)
					).rows,
				).toStrictEqual([{ k: 'retargeted', status: 'retargeted' }]);
			} finally {
				await client.query('ROLLBACK');
			}
		});
	});

	it('transports wrapped data objects as text without reclassifying their properties', async () => {
		const payloads = [
			{ kind: 'param', value: null, tag: 'kept' },
			{ kind: 'ref', column: 'id', outer: true },
			{ toPostgres: 'description', tag: 'kept' },
		];
		const rows = payloads.map((payload, i) => ({
			k: `insert-${i}`,
			v: param(payload),
		}));
		await expect(
			orm()
				.insert('null_setting')
				.values(rows)
				.returning(['v'], enabled)
				.execute(),
		).resolves.toStrictEqual([
			{ v: '{"kind":"param","value":null,"tag":"kept"}' },
			{ v: '{"kind":"ref","column":"id","outer":true}' },
			{ v: '{"toPostgres":"description","tag":"kept"}' },
		]);
		const upsertRows = payloads.map((payload, i) => ({
			k: `upsert-${i}`,
			v: param(payload),
		}));
		await expect(
			orm()
				.upsert('null_setting')
				.values(upsertRows)
				.onConflict(['k'])
				.doNothing()
				.returning(['v'], enabled)
				.execute(),
		).resolves.toStrictEqual([
			{ v: '{"kind":"param","value":null,"tag":"kept"}' },
			{ v: '{"kind":"ref","column":"id","outer":true}' },
			{ v: '{"toPostgres":"description","tag":"kept"}' },
		]);
		expect(
			await query(`SELECT k, v FROM ${scope}.null_setting ORDER BY k`),
		).toStrictEqual([
			{ k: 'insert-0', v: '{"kind":"param","value":null,"tag":"kept"}' },
			{ k: 'insert-1', v: '{"kind":"ref","column":"id","outer":true}' },
			{ k: 'insert-2', v: '{"toPostgres":"description","tag":"kept"}' },
			{ k: 'upsert-0', v: '{"kind":"param","value":null,"tag":"kept"}' },
			{ k: 'upsert-1', v: '{"kind":"ref","column":"id","outer":true}' },
			{ k: 'upsert-2', v: '{"toPostgres":"description","tag":"kept"}' },
		]);
	});

	it('refuses wrapped and nested expressions and keeps JSON descriptors from either path', async () => {
		const { connection, recordings } = recordingPool();
		const serializer = vi.fn(() => 'unexpected');
		const accessor = vi.fn(() => null);
		const nonenumerable = Object.defineProperty(
			{ kind: 'param', value: null },
			'toJSON',
			{ value: serializer },
		);
		const postgres = Object.defineProperty(
			{ kind: 'param', value: null },
			'toPostgres',
			{ value: serializer },
		);
		const getter = Object.defineProperty({ kind: 'param' }, 'value', {
			get: accessor,
			enumerable: true,
		});
		const kindGetter = Object.defineProperty({ value: null }, 'kind', {
			get: accessor,
			enumerable: true,
		});
		const boundGetter = Object.defineProperty(param(null), 'intent', {
			value: Object.defineProperty({ kind: 'param' }, 'value', {
				get: accessor,
			}),
		});
		try {
			const doubleWrapped = param(param({ a: 1 }));
			await expect(
				makeMatchOrm(connection)
					.insert('cells')
					.values({ doc: doubleWrapped } as never)
					.returning(['doc'], enabled)
					.execute(),
			).rejects.toThrow(
				expect.objectContaining({
					message:
						"Invalid insert: returning({ matchInput }) cannot carry column 'doc': row 1 has an expression cell; remove matchInput to keep it",
				}),
			);
			for (const doc of [
				param(rawSql('now()')),
				{ list: [outerRef('id')] },
				nonenumerable,
				postgres,
				getter,
				kindGetter,
				param(kindGetter),
				boundGetter,
			]) {
				await expect(
					makeMatchOrm(connection)
						.insert('cells')
						.values({ doc } as never)
						.returning(['doc'], enabled)
						.execute(),
				).rejects.toThrow("cannot carry column 'doc'");
				const hooks = createHookManager().beforeMutation(
					<T>(ctx: MutationHookContext<T>) => ({
						...ctx,
						data: [{ doc }] as T[],
					}),
				);
				await expect(
					makeMatchOrm(connection, hooks)
						.insert('cells')
						.values({ doc: null } as never)
						.returning(['doc'], enabled)
						.execute(),
				).rejects.toThrow("cannot carry column 'doc'");
			}
			expect(recordings).toEqual([]);
			expect(serializer).not.toHaveBeenCalled();
			expect(accessor).not.toHaveBeenCalled();
		} finally {
			await connection.end();
		}
	});

	const jsonInsert = (
		db: ReturnType<typeof makeMatchOrm>,
		k: string,
		doc: unknown,
	) => db.insert('null_setting').values({ k, doc } as never);
	const jsonUpsert = (
		db: ReturnType<typeof makeMatchOrm>,
		k: string,
		doc: unknown,
	) =>
		db
			.upsert('null_setting')
			.values({ k, doc } as never)
			.onConflict(['k'])
			.doNothing();
	const jsonWrites = { insert: jsonInsert, upsert: jsonUpsert };
	const nonPlainJson = (mode: string) =>
		`Invalid ${mode}: returning({ matchInput }) cannot carry column 'doc': row 1 has a non-plain JSON cell; remove matchInput to keep it`;

	it('distinguishes JSON data descriptors from empty accessors', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const db = makeMatchOrm(connection);
			const emptyAccessor = Object.defineProperty({}, 'empty', {
				get: undefined,
				set: undefined,
				enumerable: true,
			} as unknown as PropertyDescriptor); // Explicit undefined is valid for an accessor descriptor.
			for (const [mode, build] of Object.entries(jsonWrites)) {
				for (const doc of [
					emptyAccessor,
					{ nested: emptyAccessor },
					[undefined],
				]) {
					await expect(
						build(db, 'rejected', doc).returning(['doc'], enabled).execute(),
					).rejects.toThrow(
						expect.objectContaining({ message: nonPlainJson(mode) }),
					);
				}
			}
			expect(recordings).toStrictEqual([]);
			const data = Object.defineProperty(
				{ kept: 5, omitted: undefined },
				'hidden',
				{ value: 7 },
			);
			const explicit = new ExpressionRef({ kind: 'param', value: data });
			await expect(
				jsonInsert(db, 'native-record', explicit)
					.returning(['doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([{ doc: { kept: 5 } }]);
			await expect(
				jsonUpsert(db, 'direct-record', data)
					.returning(['doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([{ doc: { kept: 5 } }]);
			expect(
				await query(`SELECT k, doc FROM ${scope}.null_setting ORDER BY k`),
			).toStrictEqual([
				{ k: 'direct-record', doc: { kept: 5 } },
				{ k: 'native-record', doc: { kept: 5 } },
			]);
		} finally {
			await connection.end();
		}
	});

	it('refuses own and inherited JSON serializers without evaluating them', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		const getter = vi.fn(() => 'description');
		const serializer = vi.fn(() => 'unexpected');
		try {
			for (const [mode, build] of Object.entries(jsonWrites)) {
				for (const name of ['toJSON', 'toPostgres']) {
					const { doc, prototype } = runInNewContext(
						'({ doc: { tag: "kept" }, prototype: Object.prototype })',
					);
					const nested = { child: doc };
					const valid = build(db, `${mode}-${name}`, nested).returning(
						['doc'],
						enabled,
					);
					await expect(valid.execute()).resolves.toStrictEqual([
						{ doc: { child: { tag: 'kept' } } },
					]);
					recordings.length = 0;
					for (const descriptor of [
						{ value: 0 },
						{ value: serializer },
						{ get: getter },
					]) {
						Object.defineProperty(prototype, name, {
							...descriptor,
							configurable: true,
						});
						try {
							await expect(
								build(db, 'inherited', nested)
									.returning(['doc'], enabled)
									.execute(),
							).rejects.toThrow(
								expect.objectContaining({ message: nonPlainJson(mode) }),
							);
						} finally {
							Reflect.deleteProperty(prototype, name);
						}
						const own = Object.defineProperty(
							{ tag: 'kept' },
							name,
							descriptor,
						);
						await expect(
							build(db, 'own', own).returning(['doc'], enabled).execute(),
						).rejects.toThrow(
							expect.objectContaining({ message: nonPlainJson(mode) }),
						);
					}
					expect(recordings).toStrictEqual([]);
				}
			}
			expect(getter).toHaveBeenCalledTimes(0);
			expect(serializer).toHaveBeenCalledTimes(0);
		} finally {
			await connection.end();
		}
	});

	it('stores ordinary JSON values created in another JavaScript context', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const db = makeMatchOrm(connection);
			for (const [mode, build] of Object.entries(jsonWrites)) {
				for (const doc of [
					runInNewContext('new (class Value { field = 1; })()'),
					runInNewContext('new (class Values extends Array {})(1, 2)'),
					runInNewContext('[, 1]'),
					runInNewContext(
						"Object.create({ get constructor() { throw new Error('read constructor'); } })",
					),
				]) {
					await expect(
						build(db, 'rejected', doc).returning(['doc'], enabled).execute(),
					).rejects.toThrow(
						expect.objectContaining({ message: nonPlainJson(mode) }),
					);
				}
			}
			expect(recordings).toStrictEqual([]);
			const document = runInNewContext(
				'JSON.parse(\'{"a":[1,true,null],"nested":{"__proto__":{"kept":1},"ok":2}}\')',
			);
			const array = runInNewContext('[1, "visible"]');
			const expected = {
				a: [1, true, null],
				nested: { ['__proto__']: { kept: 1 }, ok: 2 },
			};
			await expect(
				jsonInsert(db, 'record', document)
					.returning(['doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([{ doc: expected }]);
			await expect(
				jsonUpsert(db, 'array', param(array))
					.returning(['doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([{ doc: [1, 'visible'] }]);
			expect(
				await query(`SELECT k, doc FROM ${scope}.null_setting ORDER BY k`),
			).toStrictEqual([
				{ k: 'array', doc: [1, 'visible'] },
				{ k: 'record', doc: expected },
			]);
		} finally {
			await connection.end();
		}
	});

	it('captures deep and shared JSON without a recursive validation limit', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const db = makeMatchOrm(connection);
			const nested = (
				depth: number,
				prototype: object | null = Object.prototype,
			): object => {
				let value: object = Object.assign(Object.create(prototype), {
					leaf: 'end',
				});
				for (let index = 0; index < depth; index++)
					value = Object.assign(Object.create(prototype), { child: value });
				return value;
			};
			const canSerialize = (depth: number) => {
				try {
					// Matching capture uses null-prototype records.
					JSON.stringify(nested(depth, null));
					return true;
				} catch (error) {
					if (error instanceof RangeError) return false;
					throw error;
				}
			};
			const oversizedDepth = [20_000, 40_000, 80_000, 160_000].find(
				(depth) => !canSerialize(depth),
			);
			if (oversizedDepth === undefined)
				throw new Error('No native serialization limit in the tested range');
			let supported = 0;
			let unsupported = oversizedDepth;
			while (unsupported - supported > 1) {
				const midpoint = Math.floor((supported + unsupported) / 2);
				if (canSerialize(midpoint)) supported = midpoint;
				else unsupported = midpoint;
			}
			if (supported > 2048) {
				// Leave room for the compiler's frames on the native serializer's stack.
				const depth = Math.max(2049, supported - 64);
				const { params: parameters } = jsonInsert(db, 'deep', nested(depth))
					.returning(['doc'], enabled)
					.dump();
				const [text] = parameters[1] as [string];
				let result = JSON.parse(text);
				let observedDepth = 0;
				while (Object.hasOwn(result, 'child')) {
					result = result.child;
					observedDepth++;
				}
				expect(observedDepth).toBe(depth);
				expect(result).toStrictEqual({ leaf: 'end' });
			}
			const rows = [
				{ k: 'valid', doc: { keep: true } },
				{ k: 'oversize', doc: param(nested(oversizedDepth)) },
			];
			const oversized = {
				insert: db.insert('null_setting').values(rows),
				upsert: db
					.upsert('null_setting')
					.values(rows)
					.onConflict(['k'])
					.doNothing(),
			};
			for (const [mode, build] of Object.entries(oversized)) {
				await expect(
					build.returning(['doc'], enabled).execute(),
				).rejects.toThrow(
					expect.objectContaining({
						message: `Invalid ${mode}: returning({ matchInput }) cannot carry column 'doc': row 2 has a JSON cell exceeding the runtime serialization limit; remove matchInput to keep it`,
					}),
				);
			}
			const cyclic: { next?: unknown } = {};
			cyclic.next = cyclic;
			for (const [mode, build] of Object.entries(jsonWrites)) {
				await expect(
					build(db, 'cyclic', cyclic).returning(['doc'], enabled).execute(),
				).rejects.toThrow(
					expect.objectContaining({ message: nonPlainJson(mode) }),
				);
			}
			expect(recordings).toStrictEqual([]);
			const shared = { kept: 1 };
			await expect(
				jsonUpsert(db, 'shared', { first: shared, second: shared })
					.returning(['doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([
				{ doc: { first: { kept: 1 }, second: { kept: 1 } } },
			]);
		} finally {
			await connection.end();
		}
	});

	const notSubquery = (mode: string) =>
		`Invalid ${mode}: this builder is not a subquery; use orm.select(...), subquery(table) or a SubqueryExpression`;

	it('does not read structural or explicit marker getters on matching JSON cells', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		const markerNames = [
			'dbsp:subquery-expression',
			'dbsp:brand',
			'dbsp.expression.v1',
			'dbsp:raw-sql',
			'dbsp.ref.v1',
			'dbsp.outer-ref.v1',
			'dbsp:select-builder',
			'dbsp:non-subquery-builder',
		];
		try {
			for (const [mode, build] of Object.entries(jsonWrites)) {
				const returningFirst = (k: string, doc: unknown) => {
					const row = { k, doc } as never;
					return mode === 'insert'
						? db.insert('null_setting').returning(['doc'], enabled).values(row)
						: db
								.upsert('null_setting')
								.returning(['doc'], enabled)
								.values(row)
								.onConflict(['k'])
								.doNothing();
				};
				const disguised = vi.fn(() => 'ref');
				const invalidBuilder = Object.defineProperties(
					db.update('null_setting'),
					{
						kind: { get: disguised },
						outer: { value: true },
					},
				);
				expect(() => build(db, 'invalid-builder', invalidBuilder)).toThrow(
					notSubquery(mode),
				);
				expect(disguised).toHaveBeenCalledTimes(0);

				const outer = vi.fn(() => false);
				const referenceShaped = Object.defineProperty(
					{ kind: 'ref', tag: 'kept' },
					'outer',
					{ get: outer },
				);
				const finalMatching = build(db, 'outer', referenceShaped).returning(
					['doc'],
					enabled,
				);
				expect(outer).toHaveBeenCalledTimes(0);
				await expect(finalMatching.execute()).rejects.toThrow(
					expect.objectContaining({ message: nonPlainJson(mode) }),
				);
				const afterReturning = returningFirst(
					'reversed-outer',
					referenceShaped,
				);
				await expect(afterReturning.execute()).rejects.toThrow(
					expect.objectContaining({ message: nonPlainJson(mode) }),
				);
				const outerHookDb = makeMatchOrm(
					connection,
					createHookManager().beforeMutation(
						<T>(ctx: MutationHookContext<T>) => ({
							...ctx,
							data: [{ k: 'hook-outer', doc: referenceShaped }] as T[],
						}),
					),
				);
				await expect(
					build(outerHookDb, 'outer-original', null)
						.returning(['doc'], enabled)
						.execute(),
				).rejects.toThrow(
					expect.objectContaining({ message: nonPlainJson(mode) }),
				);
				expect(outer).toHaveBeenCalledTimes(0);

				for (const name of markerNames) {
					const marker = Symbol.for(name);
					const getter = vi.fn(() => false);
					const own = Object.defineProperty({ tag: 'private' }, marker, {
						get: getter,
					});
					const { child, prototype } = runInNewContext(
						'({ child: { tag: "kept" }, prototype: Object.prototype })',
					);
					const valid = build(db, 'foreign-control', { nested: child })
						.returning(['doc'], enabled)
						.dump();
					expect(valid.params[1]).toStrictEqual(['{"nested":{"tag":"kept"}}']);
					Object.defineProperty(prototype, marker, { get: getter });
					const documents = [
						own,
						param(own),
						child,
						param(child),
						{ nested: own },
						param({ nested: own }),
						{ nested: child },
						param({ nested: child }),
					];
					for (const doc of documents) {
						for (const pending of [
							build(db, 'marker', doc).returning(['doc'], enabled),
							returningFirst('reversed-marker', doc),
						]) {
							expect(getter).toHaveBeenCalledTimes(0);
							await expect(pending.execute()).rejects.toThrow(
								expect.objectContaining({ message: nonPlainJson(mode) }),
							);
							expect(getter).toHaveBeenCalledTimes(0);
						}
					}
					for (const doc of documents) {
						const hookDb = makeMatchOrm(
							connection,
							createHookManager().beforeMutation(
								<T>(ctx: MutationHookContext<T>) => ({
									...ctx,
									data: [{ k: 'marker-hook', doc }] as T[],
								}),
							),
						);
						await expect(
							build(hookDb, 'original', null)
								.returning(['doc'], enabled)
								.execute(),
						).rejects.toThrow(
							expect.objectContaining({ message: nonPlainJson(mode) }),
						);
						expect(getter).toHaveBeenCalledTimes(0);
					}
				}

				expect(recordings).toStrictEqual([]);
				const inheritedParam = Object.create(param({ tag: 'unwritten' }));
				await expect(
					build(db, 'inherited-param', inheritedParam)
						.returning(['doc'], enabled)
						.execute(),
				).rejects.toThrow(
					expect.objectContaining({
						message: `Invalid ${mode}: returning({ matchInput }) cannot carry column 'doc': row 1 has a value issued without a compatible DBSP brand; remove matchInput to keep it`,
					}),
				);
				expect(recordings).toStrictEqual([]);
				const ordinary = build(db, 'ordinary-outer', referenceShaped)
					.returning(['doc'], enabled)
					.returning(['doc']);
				await expect(ordinary.execute()).resolves.toStrictEqual([
					{ doc: { kind: 'ref', tag: 'kept' } },
				]);
				expect(outer).not.toHaveBeenCalled();
				await query(`TRUNCATE ${scope}.null_setting`);
				recordings.length = 0;
			}
		} finally {
			await connection.end();
		}
	});

	it('uses identity for builder admission without inspecting application getters', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const db = makeMatchOrm(connection);
			for (const [mode, build] of Object.entries(jsonWrites)) {
				expect(() => build(db, 'builder', db.insert('null_setting'))).toThrow(
					notSubquery(mode),
				);
				for (const method of ['buildIntent', 'buildSubqueryIntent']) {
					const unexpected = vi.fn(() => {
						throw new Error('an application marker was read');
					});
					const getter = vi
						.fn()
						.mockReturnValueOnce('description')
						.mockReturnValue(() => null);
					const doc = Object.defineProperties(
						{ tag: 'kept' },
						{
							kind: { get: unexpected },
							[method]: { enumerable: true, get: getter },
							[Symbol.for('dbsp.expression.v1')]: { get: unexpected },
						},
					);
					const k = `${mode}-${method}`;
					const pending = build(db, k, doc);
					expect(getter).not.toHaveBeenCalled();
					expect(() => pending.returning(['doc'], enabled).dump()).toThrow(
						nonPlainJson(mode),
					);
					expect(recordings).toStrictEqual([]);
					expect(getter).not.toHaveBeenCalled();
					const stored = { tag: 'kept', [method]: 'description' };
					await expect(
						pending.returning(['doc']).execute(),
					).resolves.toStrictEqual([{ doc: stored }]);
					expect(getter).toHaveBeenCalledTimes(1);
					expect(unexpected).not.toHaveBeenCalled();
					expect(
						await query(`SELECT doc FROM ${scope}.null_setting WHERE k = $1`, [
							k,
						]),
					).toStrictEqual([{ doc: stored }]);
					recordings.length = 0;
				}
			}
		} finally {
			await connection.end();
		}
	});

	it('does not call structural getters in matching hook data', async () => {
		const { connection, recordings } = recordingPool();
		try {
			for (const [mode, build] of Object.entries(jsonWrites)) {
				for (const method of ['buildIntent', 'buildSubqueryIntent']) {
					const getter = vi.fn(() => () => null);
					const doc = Object.create(
						Object.defineProperty({}, method, { get: getter }),
					);
					const db = makeMatchOrm(
						connection,
						createHookManager().beforeMutation(
							<T>(ctx: MutationHookContext<T>) => ({
								...ctx,
								data: [{ k: 'hook', doc }] as T[],
							}),
						),
					);
					await expect(
						build(db, 'original', null).returning(['doc'], enabled).execute(),
					).rejects.toThrow(
						expect.objectContaining({ message: nonPlainJson(mode) }),
					);
					expect(getter).toHaveBeenCalledTimes(0);
				}
			}
			expect(recordings).toStrictEqual([]);
		} finally {
			await connection.end();
		}
	});

	it('defers recognized expression payload accessors until the mutation mode is final', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		try {
			for (const [mode, build] of Object.entries(jsonWrites)) {
				const source = subquery('null_setting').select('doc').build();
				const metadata = [
					'dbsp:column',
					'dbsp:table',
					'dbsp:relationPath',
					'dbsp:callbackScope',
				];
				const expressions = [
					{ doc: source, property: 'intent' },
					...metadata.map((name) => ({
						doc: makeMatchOrm(connection).tables.null_setting.doc,
						property: Symbol.for(name),
					})),
				];
				for (const { doc, property } of expressions) {
					const original = Reflect.get(doc, property);
					const read = vi.fn(() => original);
					Object.defineProperty(doc, property, { get: read });
					const row = { k: 'reversed-expression', doc } as never;
					const returningFirst =
						mode === 'insert'
							? db
									.insert('null_setting')
									.returning(['doc'], enabled)
									.values(row)
							: db
									.upsert('null_setting')
									.returning(['doc'], enabled)
									.values(row)
									.onConflict(['k'])
									.doNothing();
					const matching = build(db, 'expression', doc).returning(
						['doc'],
						enabled,
					);
					expect(read).toHaveBeenCalledTimes(0);
					for (const builder of [matching, returningFirst]) {
						const message =
							doc === source
								? `Invalid ${mode}: returning({ matchInput }) cannot carry column 'doc': row 1 has an expression cell; remove matchInput to keep it`
								: nonPlainJson(mode);
						await expect(builder.execute()).rejects.toThrow(
							expect.objectContaining({ message }),
						);
					}
					expect(read).toHaveBeenCalledTimes(0);
					expect(recordings).toStrictEqual([]);

					const ordinary = build(db, `ordinary-${mode}`, doc)
						.returning(['doc'], enabled)
						.returning(['doc']);
					expect(read).toHaveBeenCalledTimes(0);
					if (doc === source) {
						await expect(ordinary.execute()).resolves.toStrictEqual([
							{ doc: null },
						]);
						await query(`TRUNCATE ${scope}.null_setting`);
						recordings.length = 0;
					} else {
						expect(() => ordinary.dump()).toThrow(
							`Invalid ${mode}: values() cannot read column 'null_setting.doc'; an INSERT row has no columns in scope. Use a value, param(), literal() or an uncorrelated subquery`,
						);
					}
					expect(read).toHaveBeenCalled();
				}
			}
		} finally {
			await connection.end();
		}
	});

	it('recovers the accepted matching rows after a hook supplies a marked invalid builder', async () => {
		for (const mode of ['insert', 'upsert'] as const) {
			for (const outcome of [
				'replacement',
				'null-return',
				'undefined-return',
			] as const) {
				const invalid = orm().insert('null_setting');
				const k = `${mode}-builder-${outcome}`;
				const initial = [
					{ k: 'initial-first', doc: { stage: 'initial first' } },
					{ k: 'initial-second', doc: { stage: 'initial second' } },
				];
				const accepted = [
					{ k: `${k}-first`, doc: { stage: 'accepted first' } },
					{ k: `${k}-second`, doc: { stage: 'accepted second' } },
				];
				const next = vi.fn();
				const hooks = createHookManager()
					.beforeMutation(<T>(ctx: MutationHookContext<T>) => ({
						...ctx,
						data: accepted as T[],
					}))
					.beforeMutation(<T>(ctx: MutationHookContext<T>) => {
						if (outcome !== 'replacement') {
							(ctx.data as { doc: unknown }[])[1]!.doc = invalid;
							return outcome === 'null-return'
								? (null as unknown as undefined)
								: undefined;
						}
						return {
							...ctx,
							data: [
								{ k: 'rejected-first', doc: { stage: 'rejected' } },
								{ k: 'rejected-second', doc: invalid },
							] as T[],
						};
					})
					.beforeMutation((ctx) => {
						next(ctx.data);
					});
				const errors: { message: string; phase: string | undefined }[] = [];
				const db = createOrm({
					schema: matchSchema,
					adapter: createPgAdapter(pool, { schemaName: scope }),
					hooks,
					onHookError(error, _hook, _ctx, phase) {
						errors.push({ message: error.message, phase });
						return 'continue';
					},
				});
				const builder =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				await expect(
					builder.values(initial).returning(['k', 'doc'], enabled).execute(),
				).resolves.toStrictEqual(accepted);
				expect(errors).toStrictEqual([
					{ message: notSubquery(mode), phase: 'beforeMutation' },
				]);
				expect(next).toHaveBeenCalledExactlyOnceWith(accepted);
				expect(
					await query(`SELECT k, doc FROM ${scope}.null_setting ORDER BY k`),
				).toStrictEqual(accepted);
				await query(`TRUNCATE ${scope}.null_setting`);
				await query(`TRUNCATE ${scope}.null_setting`);
			}
		}
	});

	it('classifies callable application properties in the final mutation mode', async () => {
		const { connection, recordings } = recordingPool();
		const onBefore = vi.fn();
		const db = makeMatchOrm(
			connection,
			createHookManager().beforeMutation((ctx) => {
				onBefore();
				return ctx;
			}),
		);
		try {
			for (const mode of ['insert', 'upsert'] as const) {
				for (const method of ['buildIntent', 'buildSubqueryIntent'] as const) {
					const applicationMethod = vi.fn();
					const bin = Object.defineProperty(Uint8Array.of(0x12, 0x34), method, {
						value: applicationMethod,
					});
					const doc: unknown = runInNewContext(
						'Object.defineProperty(Object.prototype, method, { value: applicationMethod }); ({ tag: "kept" })',
						{ method, applicationMethod },
					);
					for (const returningFirst of [false, true]) {
						const k = `${mode}-${method}-${returningFirst}`;
						const start =
							mode === 'insert'
								? db.insert('null_setting')
								: db.upsert('null_setting').onConflict(['k']).doNothing();
						for (const [key, binary, json] of [
							[k, bin, doc],
							[`${k}-wrapped`, param(bin), param(doc)],
						] as const) {
							const row = { k: key, bin: binary, doc: json } as never;
							const written = returningFirst
								? start.returning(['bin', 'doc'], enabled).values(row)
								: start.values(row).returning(['bin', 'doc'], enabled);
							await expect(written.execute()).resolves.toStrictEqual([
								{ bin: Buffer.from([0x12, 0x34]), doc: { tag: 'kept' } },
							]);
							expect(
								await query(
									`SELECT encode(bin, 'hex') AS bin, doc FROM ${scope}.null_setting WHERE k = $1`,
									[key],
								),
							).toStrictEqual([{ bin: '1234', doc: { tag: 'kept' } }]);
						}
						recordings.length = 0;
						onBefore.mockClear();
						for (const [row, expected] of [
							[
								{ k: `${k}-binary`, bin },
								{ bin: Buffer.from([0x12, 0x34]), doc: null },
							],
							[
								{ k: `${k}-doc`, doc },
								{ bin: null, doc: { tag: 'kept' } },
							],
						] as const) {
							const ordinary = returningFirst
								? start
										.returning(['bin', 'doc'], enabled)
										.values(row as never)
										.returning(['bin', 'doc'])
								: start.values(row as never).returning(['bin', 'doc']);
							await expect(ordinary.execute()).resolves.toStrictEqual([
								expected,
							]);
						}
						expect(recordings).toHaveLength(2);
						expect(onBefore).toHaveBeenCalledTimes(2);
						expect(applicationMethod).not.toHaveBeenCalled();
					}
				}
			}
		} finally {
			await connection.end();
		}
	});

	it('carries plain scalar records as text while keeping native JSON validation', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		const cases = [
			{ k: 'undefined', value: { a: [undefined] } },
			{ k: 'nan', value: { a: [NaN] } },
			{
				k: 'date',
				value: { a: new Date('2025-01-02T03:04:05.000Z') },
			},
		];
		try {
			for (const [mode, buildJson] of Object.entries(jsonWrites)) {
				const start =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				const rows = cases.map(({ k, value }) => ({ k, v: param(value) }));
				const expected = [
					{ k: 'undefined', v: '{"a":[null]}' },
					{ k: 'nan', v: '{"a":[null]}' },
					{ k: 'date', v: '{"a":"2025-01-02T03:04:05.000Z"}' },
				];
				await expect(
					start.values(rows).returning(['k', 'v'], enabled).execute(),
				).resolves.toStrictEqual(expected);
				expect(
					await query(`SELECT k, v FROM ${scope}.null_setting ORDER BY k`),
				).toStrictEqual([
					{ k: 'date', v: '{"a":"2025-01-02T03:04:05.000Z"}' },
					{ k: 'nan', v: '{"a":[null]}' },
					{ k: 'undefined', v: '{"a":[null]}' },
				]);
				await query(`TRUNCATE ${scope}.null_setting`);
				recordings.length = 0;
				for (const { k, value } of cases) {
					await expect(
						buildJson(db, k, param(value))
							.returning(['doc'], enabled)
							.execute(),
					).rejects.toThrow(nonPlainJson(mode));
				}
				await expect(
					start
						.values({ k: 'array', v: param([1]) })
						.returning(['v'], enabled)
						.execute(),
				).rejects.toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has an array cell outside a JSON column; remove matchInput to keep it`,
				);
				const sparse: unknown[] = [];
				sparse.length = 1;
				const foreignDate: unknown = runInNewContext('new Date(0)');
				const missingDateValue: unknown = Object.create(Date.prototype);
				for (const a of [
					outerRef('id'),
					sparse,
					foreignDate,
					missingDateValue,
				]) {
					await expect(
						start
							.values({ k: 'refused', v: param({ a }) })
							.returning(['v'], enabled)
							.execute(),
					).rejects.toThrow(
						`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
					);
				}
				await expect(
					start
						.values({ k: 'foreign', v: param(foreignDate) })
						.returning(['v'], enabled)
						.execute(),
				).rejects.toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
				);
				expect(recordings).toStrictEqual([]);
				expect(
					await query(`SELECT k FROM ${scope}.null_setting`),
				).toStrictEqual([]);
			}
		} finally {
			await connection.end();
		}
	});

	it('carries nested scalar data across JavaScript contexts', async () => {
		const { connection, recordings } = recordingPool('-c array_nulls=on', true);
		const foreignArray: number[] = runInNewContext('[1, 2]');
		const foreignRecord: { kept: boolean } =
			runInNewContext('({ kept: true })');
		const foreignScalarValues: unknown[] = runInNewContext('[undefined, NaN]');
		const foreignSparse: unknown[] = runInNewContext('[, 2]');
		const foreignSubclass: unknown[] = runInNewContext(
			'new (class extends Array {})(1, 2)',
		);
		const first = { k: 'a', v: param({ nested: foreignArray }) };
		const denseRows = [
			first,
			{ k: 'b', v: param({ nested: foreignRecord }) },
			{ k: 'c', v: param({ nested: foreignScalarValues }) },
			{ k: 'd', v: param({ nested: [1, 2] }) },
			{ k: 'e', v: param({ nested: { kept: true } }) },
		];
		const expected = [
			{ k: 'a', v: '{"nested":[1,2]}' },
			{ k: 'b', v: '{"nested":{"kept":true}}' },
			{ k: 'c', v: '{"nested":[null,null]}' },
			{ k: 'd', v: '{"nested":[1,2]}' },
			{ k: 'e', v: '{"nested":{"kept":true}}' },
		];
		const sparseExpected = [
			{ k: 'a', v: '{"nested":[1,2]}' },
			{ k: 'ab', v: null },
			{ k: 'b', v: '{"nested":{"kept":true}}' },
			{ k: 'c', v: '{"nested":[null,null]}' },
			{ k: 'd', v: '{"nested":[1,2]}' },
			{ k: 'e', v: '{"nested":{"kept":true}}' },
		];
		try {
			const db = makeMatchOrm(connection);
			const read = `SELECT k, v FROM ${scope}.null_setting ORDER BY k`;
			for (const mode of ['insert', 'upsert'] as const) {
				const builder =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				const dense = builder.values(denseRows).returning(['k', 'v'], enabled);
				await expect(dense.execute()).resolves.toStrictEqual(expected);
				expect(await query(read)).toStrictEqual(expected);
				expect(recordings.map(({ parameters }) => parameters)).toStrictEqual([
					[
						['a', 'b', 'c', 'd', 'e'],
						[
							'{"nested":[1,2]}',
							'{"nested":{"kept":true}}',
							'{"nested":[null,null]}',
							'{"nested":[1,2]}',
							'{"nested":{"kept":true}}',
						],
						'"insert_match_input"."null_setting"',
						'id',
					],
				]);
				await query(`TRUNCATE ${scope}.null_setting`);
				recordings.length = 0;
				const sparse = builder
					.values([first, { k: 'ab', v: null }, ...denseRows.slice(1)])
					.returning(['k', 'v'], enabled);
				await expect(sparse.execute()).resolves.toStrictEqual(sparseExpected);
				expect(await query(read)).toStrictEqual(sparseExpected);
				expect(recordings.map(({ parameters }) => parameters)).toStrictEqual([
					[
						['a', 'ab', 'b', 'c', 'd', 'e'],
						[
							'{"nested":[1,2]}',
							'{"nested":{"kept":true}}',
							'{"nested":[null,null]}',
							'{"nested":[1,2]}',
							'{"nested":{"kept":true}}',
						],
						[1, 3, 4, 5, 6],
						'"insert_match_input"."null_setting"',
						'id',
					],
				]);
				await query(`TRUNCATE ${scope}.null_setting`);
				recordings.length = 0;
				for (const value of [
					param({ nested: foreignSparse }),
					param({ nested: foreignSubclass }),
					param(foreignRecord),
				]) {
					await expect(
						builder
							.values({ k: 'refused', v: value })
							.returning(['v'], enabled)
							.execute(),
					).rejects.toThrow(
						`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
					);
				}
				await expect(
					builder
						.values({ k: 'whole-array', v: param(foreignArray) })
						.returning(['v'], enabled)
						.execute(),
				).rejects.toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has an array cell outside a JSON column; remove matchInput to keep it`,
				);
				expect(recordings).toStrictEqual([]);
				expect(await query(read)).toStrictEqual([]);
			}
		} finally {
			await connection.end();
		}
	});

	it('validates explicit markers on both sides of the parameter unwrap', async () => {
		const { connection, recordings } = recordingPool();
		const rawMarker = Object.getOwnPropertySymbols(rawSql('NULL')).find(
			(symbol) => symbol.description === 'dbsp:raw-sql',
		);
		const expressionMarker = Object.getOwnPropertySymbols(param(null)).find(
			(symbol) => symbol.description === 'dbsp.expression.v1',
		);
		if (!rawMarker || !expressionMarker)
			throw new Error('Expected the expression helpers to carry their markers');
		const getter = vi.fn(() => true);
		const foreign = runInNewContext('({ kept: true })') as { kept: boolean };
		Object.defineProperty(Object.getPrototypeOf(foreign), expressionMarker, {
			value: true,
		});
		const parameterWithMarker = (inherited: boolean, accessor: boolean) => {
			const wrapper = param({ kept: true });
			const target = inherited
				? Object.create(Object.getPrototypeOf(wrapper))
				: wrapper;
			Object.defineProperty(
				target,
				rawMarker,
				accessor ? { get: getter } : { value: true },
			);
			if (inherited) Object.setPrototypeOf(wrapper, target);
			return wrapper;
		};
		try {
			const db = makeMatchOrm(connection);
			for (const [mode, build] of Object.entries(jsonWrites)) {
				const wrapperMessage = new RegExp(
					`^Invalid ${mode}: returning\\(\\{ matchInput \\}\\) cannot carry column 'doc': row 1 has (an expression cell|a non-plain JSON cell); remove matchInput to keep it$`,
				);
				const initial =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				for (const wrapper of [
					parameterWithMarker(false, true),
					parameterWithMarker(true, true),
					parameterWithMarker(false, false),
					parameterWithMarker(true, false),
				]) {
					const row = { k: 'refused', doc: wrapper };
					for (const pending of [
						initial.values(row).returning(['doc'], enabled),
						initial.returning(['doc'], enabled).values(row),
					]) {
						expect(() => pending.dump()).toThrow(wrapperMessage);
						await expect(pending.execute()).rejects.toThrow(wrapperMessage);
					}
					const hooked = makeMatchOrm(
						connection,
						createHookManager().beforeMutation(
							<T>(ctx: MutationHookContext<T>) => ({
								...ctx,
								data: { k: 'hook-wrapper', doc: wrapper } as T,
							}),
						),
					);
					await expect(
						build(hooked, 'hook-original', null)
							.returning(['doc'], enabled)
							.execute(),
					).rejects.toThrow(wrapperMessage);
				}
				const expression = `Invalid ${mode}: returning({ matchInput }) cannot carry column 'doc': row 1 has a value issued without a compatible DBSP brand; remove matchInput to keep it`;
				for (const value of [foreign, param(foreign)]) {
					await expect(
						build(db, 'marked', value).returning(['doc'], enabled).execute(),
					).rejects.toThrow(expect.objectContaining({ message: expression }));
				}
				await expect(
					build(db, 'nested', param({ nested: foreign }))
						.returning(['doc'], enabled)
						.execute(),
				).rejects.toThrow(nonPlainJson(mode));
				await expect(
					initial
						.values({ k: 'nested-scalar', v: param({ nested: foreign }) })
						.returning(['v'], enabled)
						.execute(),
				).rejects.toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
				);
				expect(recordings).toStrictEqual([]);
				expect(getter).not.toHaveBeenCalled();
				const valid = Object.defineProperty(
					param({ kept: true }),
					'description',
					{
						get: getter,
					},
				);
				await expect(
					build(db, mode, valid).returning(['doc'], enabled).execute(),
				).resolves.toStrictEqual([{ doc: { kept: true } }]);
				expect(getter).not.toHaveBeenCalled();
				recordings.length = 0;
			}
			expect(
				await query(`SELECT k, doc FROM ${scope}.null_setting ORDER BY k`),
			).toStrictEqual([
				{ k: 'insert', doc: { kept: true } },
				{ k: 'upsert', doc: { kept: true } },
			]);
		} finally {
			await connection.end();
		}
	});

	it('refuses native objects with ordinary-looking prototypes before SQL', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const db = makeMatchOrm(connection);
			const map = Object.setPrototypeOf(new Map([['kept', 10]]), null);
			const boxed = Object.setPrototypeOf(Object(10), Object.prototype);
			const foreign = runInNewContext(
				'Object.setPrototypeOf(new Map([[1, 2]]), null)',
			);
			const set = Object.setPrototypeOf(new Set([10]), null);
			for (const [mode, build] of Object.entries(jsonWrites)) {
				const plain = Object.assign(Object.create(null), { kept: 10 });
				await expect(
					build(db, mode, param(plain)).returning(['doc'], enabled).execute(),
				).resolves.toStrictEqual([{ doc: { kept: 10 } }]);
				expect(
					await query(`SELECT doc FROM ${scope}.null_setting WHERE k = $1`, [
						mode,
					]),
				).toStrictEqual([{ doc: { kept: 10 } }]);
				recordings.length = 0;
				for (const value of [map, boxed, foreign, set]) {
					for (const doc of [value, param(value), { nested: value }]) {
						await expect(
							build(db, 'native', doc).returning(['doc'], enabled).execute(),
						).rejects.toThrow(nonPlainJson(mode));
					}
					const hooked = makeMatchOrm(
						connection,
						createHookManager().beforeMutation(
							<T>(ctx: MutationHookContext<T>) => ({
								...ctx,
								data: { k: 'hook-native', doc: value } as T,
							}),
						),
					);
					await expect(
						build(hooked, 'hook-original', null)
							.returning(['doc'], enabled)
							.execute(),
					).rejects.toThrow(nonPlainJson(mode));
					const scalar =
						mode === 'insert'
							? db.insert('null_setting')
							: db.upsert('null_setting').onConflict(['k']).doNothing();
					await expect(
						scalar
							.values({ k: 'scalar-native', v: param({ nested: value }) })
							.returning(['v'], enabled)
							.execute(),
					).rejects.toThrow(
						`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
					);
				}
				expect(recordings).toStrictEqual([]);
			}
		} finally {
			await connection.end();
		}
	});

	it('refuses prototype-altered crypto values without reading symbol accessors', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const db = makeMatchOrm(connection);
			const secret = new Uint8Array(32);
			const key = await webcrypto.subtle.importKey(
				'raw',
				secret,
				{ name: 'HMAC', hash: 'SHA-256' },
				false,
				['sign'],
			);
			const samples = [
				[createSecretKey(secret), nodeTypes.isKeyObject],
				[key, nodeTypes.isCryptoKey],
			] as const;
			for (const [value, predicate] of samples) {
				Object.setPrototypeOf(value, null);
				expect(predicate(value)).toBe(true);
				const keys = Object.getOwnPropertySymbols(value);
				const getter = vi.fn(
					(descriptor: PropertyDescriptor) => descriptor.value,
				);
				const withSymbolAccessors = Object.create(null);
				for (const symbol of keys) {
					const descriptor = Object.getOwnPropertyDescriptor(value, symbol);
					if (descriptor !== undefined)
						Object.defineProperty(withSymbolAccessors, symbol, {
							get: () => getter(descriptor),
						});
				}
				// Node 22 reads a symbol to recognize these types. Newer Node
				// versions can keep the brand in a native slot.
				if (keys.length > 0) {
					expect(predicate(withSymbolAccessors)).toBe(true);
					expect(getter).toHaveBeenCalledTimes(1);
					getter.mockClear();
				}
				for (const [mode, build] of Object.entries(jsonWrites)) {
					const scalar =
						mode === 'insert'
							? db.insert('null_setting')
							: db.upsert('null_setting').onConflict(['k']).doNothing();
					const candidates =
						keys.length > 0 ? [value, withSymbolAccessors] : [value];
					for (const candidate of candidates) {
						await expect(
							build(db, 'crypto', param(candidate))
								.returning(['doc'], enabled)
								.execute(),
						).rejects.toThrow(nonPlainJson(mode));
						await expect(
							scalar
								.values({ k: 'crypto', v: param({ nested: candidate }) })
								.returning(['v'], enabled)
								.execute(),
						).rejects.toThrow(
							`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
						);
					}
					expect(getter).not.toHaveBeenCalled();
					expect(recordings).toStrictEqual([]);
				}
			}
			await expect(
				db
					.insert('null_setting')
					.values({
						k: 'plain',
						doc: param(Object.assign(Object.create(null), { kept: 10 })),
					})
					.returning(['doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([{ doc: { kept: 10 } }]);
			expect(
				await query(`SELECT doc FROM ${scope}.null_setting`),
			).toStrictEqual([{ doc: { kept: 10 } }]);
		} finally {
			await connection.end();
		}
	});

	it('keeps ordinary JSON array proxies without reading their prototypes', async () => {
		const { connection, recordings } = recordingPool();
		const readPrototype = vi.fn(() => {
			throw new Error('ordinary array prototype was read');
		});
		const proxy = () => new Proxy([1, 2], { getPrototypeOf: readPrototype });
		const expected = [{ doc: [1, 2] }];
		try {
			const db = makeMatchOrm(connection);
			for (const [mode, build] of Object.entries(jsonWrites)) {
				await expect(
					build(db, `${mode}-plain`, proxy()).returning(['doc']).execute(),
				).resolves.toStrictEqual(expected);
				await expect(
					build(db, `${mode}-cleared`, proxy())
						.returning(['doc'], enabled)
						.returning(['doc'])
						.execute(),
				).resolves.toStrictEqual(expected);
				recordings.length = 0;
				await expect(
					build(db, `${mode}-refused`, proxy())
						.returning(['doc'], enabled)
						.execute(),
				).rejects.toThrow(nonPlainJson(mode));
				expect(recordings).toStrictEqual([]);
			}
			await query(
				`INSERT INTO ${scope}.null_setting(k) VALUES ('update'), ('conflict')`,
			);
			await expect(
				db
					.update('null_setting')
					.set({ doc: proxy() })
					.where(eq('k', 'update'))
					.returning(['doc'])
					.execute(),
			).resolves.toStrictEqual(expected);
			await expect(
				db
					.upsert('null_setting')
					.values({ k: 'conflict' })
					.onConflict(['k'])
					.doUpdate({ doc: proxy() })
					.returning(['doc'])
					.execute(),
			).resolves.toStrictEqual(expected);
			expect(readPrototype).not.toHaveBeenCalled();
			expect(
				await query(`SELECT k, doc FROM ${scope}.null_setting ORDER BY k`),
			).toStrictEqual([
				{ k: 'conflict', doc: [1, 2] },
				{ k: 'insert-cleared', doc: [1, 2] },
				{ k: 'insert-plain', doc: [1, 2] },
				{ k: 'update', doc: [1, 2] },
				{ k: 'upsert-cleared', doc: [1, 2] },
				{ k: 'upsert-plain', doc: [1, 2] },
			]);
		} finally {
			await connection.end();
		}
	});

	it('carries local Date subclasses with the native serializer at either depth', async () => {
		const { connection, recordings } = recordingPool('-c TimeZone=UTC');
		class Instant extends Date {}
		const override = vi.fn(() => NaN);
		class CustomInstant extends Instant {
			override valueOf() {
				return override();
			}
		}
		try {
			const db = makeMatchOrm(connection);
			for (const mode of ['insert', 'upsert'] as const) {
				const start =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				await expect(
					start
						.values([
							{
								k: `${mode}-whole`,
								stamp: param(new Instant('2025-01-02T03:04:05.000Z')),
								v: null,
							},
							{
								k: `${mode}-nested`,
								stamp: null,
								v: param({ a: new Instant('2025-06-07T08:09:10.000Z') }),
							},
						])
						.returning(['k', 'stamp', 'v'], enabled)
						.execute(),
				).resolves.toStrictEqual([
					{
						k: `${mode}-whole`,
						stamp: new Date('2025-01-02T03:04:05.000Z'),
						v: null,
					},
					{
						k: `${mode}-nested`,
						stamp: null,
						v: '{"a":"2025-06-07T08:09:10.000Z"}',
					},
				]);
				recordings.length = 0;
				await expect(
					start
						.values({ k: 'invalid-whole', stamp: param(new CustomInstant(0)) })
						.returning(['k'], enabled)
						.execute(),
				).rejects.toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'stamp': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
				);
				await expect(
					start
						.values({
							k: 'invalid-nested',
							v: param({ a: new CustomInstant(0) }),
						})
						.returning(['k'], enabled)
						.execute(),
				).rejects.toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
				);
				expect(override).not.toHaveBeenCalled();
				expect(recordings).toStrictEqual([]);
			}
			expect(
				await query(
					`SELECT k, (stamp AT TIME ZONE 'UTC')::text AS utc, v FROM ${scope}.null_setting ORDER BY k`,
				),
			).toStrictEqual([
				{
					k: 'insert-nested',
					utc: null,
					v: '{"a":"2025-06-07T08:09:10.000Z"}',
				},
				{ k: 'insert-whole', utc: '2025-01-02 03:04:05', v: null },
				{
					k: 'upsert-nested',
					utc: null,
					v: '{"a":"2025-06-07T08:09:10.000Z"}',
				},
				{ k: 'upsert-whole', utc: '2025-01-02 03:04:05', v: null },
			]);
		} finally {
			await connection.end();
		}
	});

	it('refuses Proxy-backed JSON without inspecting the Proxy', async () => {
		const { connection, recordings } = recordingPool();
		const traps = vi.fn();
		const tracked = (value: object) =>
			Proxy.revocable(value, {
				get(...args) {
					traps();
					return Reflect.get(...args);
				},
				has(...args) {
					traps();
					return Reflect.has(...args);
				},
				getPrototypeOf(...args) {
					traps();
					return Reflect.getPrototypeOf(...args);
				},
				ownKeys(...args) {
					traps();
					return Reflect.ownKeys(...args);
				},
				getOwnPropertyDescriptor(...args) {
					traps();
					return Reflect.getOwnPropertyDescriptor(...args);
				},
			});
		try {
			const db = makeMatchOrm(connection);
			for (const [mode, build] of Object.entries(jsonWrites)) {
				const doc = { tag: 'plain' };
				await expect(
					build(db, mode, doc).returning(['doc'], enabled).execute(),
				).resolves.toStrictEqual([{ doc: { tag: 'plain' } }]);
				recordings.length = 0;
				const { proxy } = tracked(doc);
				const revoked = tracked(doc);
				revoked.revoke();
				const wrappedWithProxy = param(doc);
				Object.setPrototypeOf(
					wrappedWithProxy,
					tracked(Object.getPrototypeOf(wrappedWithProxy)).proxy,
				);
				const withProxyPrototype = Object.create(
					tracked(Object.prototype).proxy,
					{
						tag: { value: 'plain', enumerable: true },
					},
				);
				const unsupported = [
					proxy,
					revoked.proxy,
					param(proxy),
					param(revoked.proxy),
					wrappedWithProxy,
					{ nested: proxy },
					{ nested: revoked.proxy },
					param({ nested: proxy }),
					param({ nested: revoked.proxy }),
					withProxyPrototype,
				];
				for (const cell of unsupported) {
					const query = build(db, 'unwritten', cell).returning(
						['doc'],
						enabled,
					);
					await expect(query.execute()).rejects.toThrow(nonPlainJson(mode));
					const pending =
						mode === 'insert'
							? db.insert('null_setting')
							: db.upsert('null_setting').onConflict(['k']).doNothing();
					const returningFirst = pending
						.returning(['doc'], enabled)
						.values({ k: 'reversed-proxy', doc: cell } as never);
					await expect(returningFirst.execute()).rejects.toThrow(
						nonPlainJson(mode),
					);
				}
				for (const cell of unsupported) {
					const hooked = makeMatchOrm(
						connection,
						createHookManager().beforeMutation(
							<T>(ctx: MutationHookContext<T>) => ({
								...ctx,
								data: { k: 'hook-proxy', doc: cell } as T,
							}),
						),
					);
					await expect(
						build(hooked, 'hook-original', doc)
							.returning(['doc'], enabled)
							.execute(),
					).rejects.toThrow(nonPlainJson(mode));
				}
				const scalar =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				await expect(
					scalar
						.values({ k: 'scalar-proxy', v: param(proxy) })
						.returning(['v'], enabled)
						.execute(),
				).rejects.toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
				);
				expect(traps).not.toHaveBeenCalled();
				expect(recordings).toStrictEqual([]);
				const ordinary = build(db, `${mode}-ordinary`, proxy)
					.returning(['doc'], enabled)
					.returning(['doc']);
				expect(traps).not.toHaveBeenCalled();
				await expect(ordinary.execute()).resolves.toStrictEqual([
					{ doc: { tag: 'plain' } },
				]);
				expect(traps).toHaveBeenCalled();
				traps.mockClear();
			}
		} finally {
			await connection.end();
		}
	});

	it('refuses inherited JSON discriminators without invoking them', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		try {
			for (const [mode, build] of Object.entries(jsonWrites)) {
				for (const key of [
					'buildIntent',
					'buildSubqueryIntent',
					'kind',
					'outer',
				]) {
					const get = vi.fn();
					const { doc, prototype } = runInNewContext(
						'({ doc: { column: "id" }, prototype: Object.prototype })',
					);
					if (key === 'outer') Object.assign(doc, { kind: 'ref' });
					const expected =
						key === 'outer' ? { column: 'id', kind: 'ref' } : { column: 'id' };
					await expect(
						build(db, `${mode}-${key}`, doc)
							.returning(['doc'], enabled)
							.execute(),
					).resolves.toStrictEqual([{ doc: expected }]);
					recordings.length = 0;
					Object.defineProperty(prototype, key, { get });
					await expect(
						build(db, 'unwritten', doc).returning(['doc'], enabled).execute(),
					).rejects.toThrow(nonPlainJson(mode));
					expect(get).not.toHaveBeenCalled();
					expect(recordings).toStrictEqual([]);
					if (key === 'outer') {
						doc.kind = 'ordinary-data';
						await expect(
							build(db, `${mode}-outer-data`, doc)
								.returning(['doc'], enabled)
								.execute(),
						).resolves.toStrictEqual([
							{ doc: { column: 'id', kind: 'ordinary-data' } },
						]);
						expect(get).not.toHaveBeenCalled();
					}
				}
			}
		} finally {
			await connection.end();
		}
	});

	it('carries nested native Dates with application metadata as scalar text', async () => {
		const db = orm();
		const observed = vi.fn();
		const date = Object.defineProperties(new Date('2025-01-02T03:04:05.000Z'), {
			description: { value: 'application data', enumerable: true },
			computed: { get: observed, enumerable: true },
			[Symbol('application')]: { get: observed, enumerable: true },
		});
		const record = { a: date };
		const rows = [
			{ k: 'direct', v: record },
			{ k: 'wrapped', v: param(record) },
		] as never;
		const expected = [
			{ k: 'direct', v: '{"a":"2025-01-02T03:04:05.000Z"}' },
			{ k: 'wrapped', v: '{"a":"2025-01-02T03:04:05.000Z"}' },
		];
		for (const builder of [
			db.insert('null_setting'),
			db.upsert('null_setting').onConflict(['k']).doNothing(),
		]) {
			await expect(
				builder.values(rows).returning(['k', 'v'], enabled).execute(),
			).resolves.toStrictEqual(expected);
			expect(
				await query(`SELECT k, v FROM ${scope}.null_setting ORDER BY k`),
			).toStrictEqual(expected);
			await query(`TRUNCATE ${scope}.null_setting`);
		}
		expect(observed).not.toHaveBeenCalled();
	});

	it('refuses a native Date as JSON even without its original prototype', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		const date = Object.setPrototypeOf(
			new Date('2025-01-02T03:04:05.000Z'),
			null,
		);
		try {
			for (const [mode, build] of Object.entries(jsonWrites)) {
				for (const doc of [date, param(date), { nested: date }]) {
					await expect(
						build(db, 'unwritten', doc).returning(['doc'], enabled).execute(),
					).rejects.toThrow(nonPlainJson(mode));
				}
			}
			expect(recordings).toStrictEqual([]);
		} finally {
			await connection.end();
		}
	});

	it('passes whole native Dates through without consulting application properties', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		const observed = vi.fn();
		const date = Object.defineProperties(new Date('2025-01-02T03:04:05.000Z'), {
			buildIntent: { get: observed, enumerable: true },
			[Symbol('application')]: { get: observed, enumerable: true },
		});
		const altered = [{ get: observed }, { value: observed }].map((descriptor) =>
			Object.defineProperty(
				new Date('2025-01-02T03:04:05.000Z'),
				'toJSON',
				descriptor,
			),
		);
		try {
			for (const mode of ['insert', 'upsert'] as const) {
				const start =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				const query = start
					.values([
						{ k: 'direct', stamp: date },
						{ k: 'wrapped', stamp: param(date) },
					] as never)
					.returning(['k', 'stamp'], enabled);
				query.dump();
				expect(observed).not.toHaveBeenCalled();
				const expected = [
					{ k: 'direct', stamp: new Date('2025-01-02T03:04:05.000Z') },
					{ k: 'wrapped', stamp: new Date('2025-01-02T03:04:05.000Z') },
				];
				await expect(query.execute()).resolves.toStrictEqual(expected);
				expect(
					await pool
						.query(`SELECT k, stamp FROM ${scope}.null_setting ORDER BY k`)
						.then(({ rows }) => rows),
				).toStrictEqual(expected);
				await pool.query(`TRUNCATE ${scope}.null_setting`);
				recordings.length = 0;
				for (const stamp of altered) {
					await expect(
						start
							.values({ k: 'unwritten', stamp } as never)
							.returning(['stamp'], enabled)
							.execute(),
					).rejects.toThrow(
						`Invalid ${mode}: returning({ matchInput }) cannot carry column 'stamp': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
					);
				}
				expect(recordings).toStrictEqual([]);
				expect(observed).not.toHaveBeenCalled();
			}
		} finally {
			await connection.end();
		}
	});

	it('refuses an inherited replacement for the native Date serializer', () => {
		const db = orm();
		const original = Date.prototype.toISOString;
		const replacement = vi.fn(() => 'application replacement');
		const date = new Date('2025-01-02T03:04:05.000Z');
		try {
			Date.prototype.toISOString = replacement;
			for (const mode of ['insert', 'upsert'] as const) {
				const builder =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				expect(() =>
					builder
						.values({ k: 'unwritten', v: param({ date }) })
						.returning(['v'], enabled)
						.dump(),
				).toThrow(
					`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
				);
			}
		} finally {
			Date.prototype.toISOString = original;
		}
		expect(replacement).not.toHaveBeenCalled();
	});

	it('discards top-level document edits when hook error handling continues', async () => {
		for (const [mode, build] of Object.entries(jsonWrites)) {
			for (const matchInput of [false, true]) {
				const next = vi.fn();
				const hooks = createHookManager()
					.beforeMutation((ctx) => {
						const row = ctx.data as { doc: { phase: string } };
						row.doc.phase = 'edited';
						throw new Error('test beforeMutation failure');
					})
					.beforeMutation((ctx) => {
						next((ctx.data as { doc: { phase: string } }).doc.phase);
					});
				const db = createOrm({
					schema: matchSchema,
					adapter: createPgAdapter(pool, { schemaName: scope }),
					hooks,
					onHookError: () => 'continue',
				});
				await expect(
					build(db, `${mode}-${matchInput}`, { phase: 'initial' })
						.returning(['doc'], { matchInput })
						.execute(),
				).resolves.toStrictEqual([{ doc: { phase: 'initial' } }]);
				expect(next).toHaveBeenCalledExactlyOnceWith('initial');
			}
		}
		expect(
			await query(`SELECT k, doc FROM ${scope}.null_setting ORDER BY k`),
		).toStrictEqual([
			{ k: 'insert-false', doc: { phase: 'initial' } },
			{ k: 'insert-true', doc: { phase: 'initial' } },
			{ k: 'upsert-false', doc: { phase: 'initial' } },
			{ k: 'upsert-true', doc: { phase: 'initial' } },
		]);
	});

	it('rejects heterogeneous upsert rows during values in both returning orders', async () => {
		const start = orm().upsert('null_setting');
		const rows = [{ k: 'first', v: 'present' }, { k: 'second' }];
		const message =
			"Invalid upsert: upsert: row 1 lacks key 'v' present in row 0";
		expect(() => start.values(rows)).toThrow(message);
		expect(() => start.returning(['k'], enabled).values(rows)).toThrow(message);

		for (const matchInput of [false, true]) {
			const errors: string[] = [];
			const db = createOrm({
				schema: matchSchema,
				adapter: createPgAdapter(pool, { schemaName: scope }),
				hooks: createHookManager().beforeMutation(
					<T>(ctx: MutationHookContext<T>) => ({
						...ctx,
						data: rows as T[],
					}),
				),
				onHookError(error) {
					errors.push(error.message);
					return 'continue';
				},
			});
			const accepted = [
				{ k: 'first', v: 'first value' },
				{ k: 'second', v: 'second value' },
			];
			await db
				.upsert('null_setting')
				.values(accepted)
				.onConflict(['k'])
				.doNothing()
				.returning(['k'], { matchInput })
				.execute();
			expect(errors).toStrictEqual([message]);
			expect(
				await query(`SELECT k, v FROM ${scope}.null_setting ORDER BY k`),
			).toStrictEqual(accepted);
			await query(`TRUNCATE ${scope}.null_setting`);
		}
	});

	it('retains the accepted values when ordinary hook coercion is continued', async () => {
		for (const [mode, build] of Object.entries(jsonWrites)) {
			for (const result of [
				'unchanged',
				'replacement',
				'null-return',
			] as const) {
				const getter = vi
					.fn()
					.mockReturnValueOnce('plain')
					.mockReturnValueOnce(() => null)
					.mockReturnValue('plain');
				const invalidMethod = vi.fn(() => () => null);
				const doc =
					result === 'unchanged'
						? Object.defineProperty({ tag: 'kept' }, 'buildIntent', {
								get: getter,
							})
						: { tag: 'kept' };
				const k = `${mode}-${result}`;
				let hooks = createHookManager();
				const expected = { tag: result === 'unchanged' ? 'kept' : 'accepted' };
				const next = vi.fn();
				if (result !== 'unchanged')
					hooks = hooks.beforeMutation(<T>(ctx: MutationHookContext<T>) => ({
						...ctx,
						data: { k, doc: { tag: 'accepted' } } as T,
					}));
				hooks = hooks.beforeMutation(<T>(ctx: MutationHookContext<T>) => {
					if (result === 'unchanged') return undefined;
					const invalid = Object.defineProperty(
						db.update('null_setting'),
						'buildIntent',
						{ get: invalidMethod },
					);
					if (result === 'null-return') {
						const row = ctx.data as { doc: unknown };
						row.doc = invalid;
						return null as unknown as undefined;
					}
					return { ...ctx, data: [{ k: 'unwritten', doc: invalid }] as T[] };
				});
				if (result !== 'unchanged')
					hooks = hooks.beforeMutation((ctx) => {
						next(ctx.data);
					});
				const events: { message: string; phase: string | undefined }[] = [];
				const db = createOrm({
					schema: matchSchema,
					adapter: createPgAdapter(pool, { schemaName: scope }),
					hooks,
					onHookError(error, _hook, _ctx, phase) {
						events.push({ message: error.message, phase });
						return 'continue';
					},
				});
				await expect(
					build(db, k, doc).returning(['doc']).execute(),
				).resolves.toStrictEqual([{ doc: expected }]);
				expect(events).toStrictEqual(
					result === 'unchanged'
						? []
						: [{ message: notSubquery(mode), phase: 'beforeMutation' }],
				);
				if (result === 'unchanged') expect(getter).not.toHaveBeenCalled();
				else {
					expect(invalidMethod).not.toHaveBeenCalled();
					expect(next).toHaveBeenCalledExactlyOnceWith({ k, doc: expected });
				}
			}
		}
		expect(
			await query(`SELECT k, doc FROM ${scope}.null_setting ORDER BY k`),
		).toStrictEqual([
			{ k: 'insert-null-return', doc: { tag: 'accepted' } },
			{ k: 'insert-replacement', doc: { tag: 'accepted' } },
			{ k: 'insert-unchanged', doc: { tag: 'kept' } },
			{ k: 'upsert-null-return', doc: { tag: 'accepted' } },
			{ k: 'upsert-replacement', doc: { tag: 'accepted' } },
			{ k: 'upsert-unchanged', doc: { tag: 'kept' } },
		]);
	});

	it('refuses sparse JSON arrays before executing', () => {
		const doc = Array.from({ length: 2 }, () => 1);
		Reflect.deleteProperty(doc, 0);
		expect(() =>
			orm()
				.insert('cells')
				.values({ doc } as never)
				.returning(['doc'], enabled)
				.dump(),
		).toThrow("cannot carry column 'doc': row 1 has a non-plain JSON cell");
	});

	it('distinguishes objects, arrays, JSON null and SQL NULL in position', async () => {
		const result = await orm()
			.insert('cells')
			.values([
				{ doc: { a: 1 } },
				{ doc: [1, 'x'] },
				{ doc: 'null' },
				{ doc: null },
			] as never)
			.returning(['id', 'doc'], enabled)
			.execute();
		expect(result.map(({ doc }) => doc)).toEqual([
			{ a: 1 },
			[1, 'x'],
			null,
			null,
		]);
		expect(
			await query(
				`SELECT c.doc, jsonb_typeof(c.doc) AS kind, c.doc IS NULL AS sql_null
			FROM unnest($1::int[]) WITH ORDINALITY AS x(id, ord)
			JOIN ${scope}.cells AS c USING (id) ORDER BY x.ord`,
				[result.map(({ id }) => id)],
			),
		).toEqual([
			{ doc: { a: 1 }, kind: 'object', sql_null: false },
			{ doc: [1, 'x'], kind: 'array', sql_null: false },
			{ doc: null, kind: 'null', sql_null: false },
			{ doc: null, kind: null, sql_null: true },
		]);
	});

	it('applies the RETURNING read type for bigint', async () => {
		await expect(
			orm()
				.insert('cells')
				.values([{ big: 42 }])
				.returning(['big'], enabled)
				.execute(),
		).resolves.toStrictEqual([{ big: 42 }]);
	});

	it('lets the target reject a string longer than varchar(3)', async () => {
		await expect(
			orm()
				.insert('cells')
				.values([{ vc: 'abcd' }])
				.returning(['id'], enabled)
				.execute(),
		).rejects.toThrow('value too long for type character varying(3)');
		expect(await query(`SELECT id FROM ${scope}.cells`)).toEqual([]);
	});

	it('keeps the full width of character and bit cells', async () => {
		await expect(
			orm()
				.insert('cells')
				.values([{ ch: 'ABCDE', bt: '101' }])
				.returning(['ch', 'bt'], enabled)
				.execute(),
		).resolves.toStrictEqual([{ ch: 'ABCDE', bt: '101' }]);
	});

	it('unwraps JSON params and refuses non-plain JSON', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		const insertDoc = (doc: unknown) =>
			db
				.insert('cells')
				.values([{ doc }] as never)
				.returning(['doc'], enabled)
				.execute();
		try {
			await expect(insertDoc(param({ a: 1, b: undefined }))).resolves.toEqual([
				{ doc: { a: 1 } },
			]);
			await expect(
				insertDoc(param({ kind: 'param', value: 'literal JSON' })),
			).resolves.toEqual([{ doc: { kind: 'param', value: 'literal JSON' } }]);
			recordings.length = 0;
			const cyclic: { self?: unknown } = {};
			cyclic.self = cyclic;
			for (const bad of [
				{ toPostgres: () => null },
				{ toJSON: () => null },
				new Date(0),
				cyclic,
				NaN,
				Infinity,
				-Infinity,
				Object.setPrototypeOf(new Uint8Array([5, 6]), null),
				param({
					nested: Object.setPrototypeOf(new DataView(new ArrayBuffer(2)), null),
				}),
			])
				await expect(insertDoc(bad)).rejects.toThrow(nonPlainJson('insert'));
			expect(recordings).toStrictEqual([]);
		} finally {
			await connection.end();
		}
	});

	it('treats a present undefined as SQL NULL and transports bytea', async () => {
		await expect(
			orm()
				.insert('cells')
				.values([
					{ vc: undefined, bin: Uint8Array.of(0, 255, 19) },
					{ vc: 'ok', bin: Uint8Array.of(38) },
				] as never)
				.returning(['vc', 'bin'], enabled)
				.execute(),
		).resolves.toStrictEqual([
			{ vc: null, bin: Buffer.from([0, 255, 19]) },
			{ vc: 'ok', bin: Buffer.from([38]) },
		]);
		expect(
			await query(
				`SELECT vc, encode(bin, 'hex') AS bin FROM ${scope}.cells ORDER BY bin`,
			),
		).toEqual([
			{ vc: null, bin: '00ff13' },
			{ vc: 'ok', bin: '26' },
		]);
	});

	it('requires native bytea identity before admitting a binary view', async () => {
		const { connection, recordings } = recordingPool(
			`-c search_path=${scope},pg_catalog`,
		);
		try {
			await query(`
				CREATE DOMAIN ${scope}.bytea AS pg_catalog.text;
				CREATE TABLE ${scope}.binary_native (id serial PRIMARY KEY, k text UNIQUE, v pg_catalog.bytea);
				CREATE TABLE ${scope}.binary_application (id serial PRIMARY KEY, k text UNIQUE, v ${scope}.bytea)
			`);
			const adapter = createPgAdapter(connection, { schemaName: scope });
			const introspected = await createPgAdapter(pool, {
				schemaName: scope,
			}).introspect({
				schema: scope,
				include: ['binary_native', 'binary_application'],
			});
			const withProvenance = createOrm({
				model: introspected,
				adapter,
			}).withSchema(scope);
			const authored = (dbType: string) => {
				const columns = {
					id: serial,
					k: { type: 'text', unique: true },
					v: { type: 'text', dbType },
				} as const;
				return createOrm({
					schema: schema({
						binary_native: columns,
						binary_application: columns,
					}),
					adapter,
				}).withSchema(scope);
			};
			const qualified = authored('pg_catalog.bytea');
			const quoted = authored('"pg_catalog"."bytea"');
			const bare = authored('bytea');
			const application = authored(`${scope}.bytea`);
			const write = (
				mode: 'insert' | 'upsert',
				db: Pick<typeof withProvenance, 'insert' | 'upsert'>,
				table: 'binary_native' | 'binary_application',
				k: string,
				v: string | ReturnType<typeof param>,
			) => {
				const inputs = { k, v };
				const start =
					mode === 'insert'
						? db.insert(table)
						: db.upsert(table).onConflict(['k']).doNothing();
				return start.values(inputs).returning(['k'], enabled).execute();
			};
			const view = param(Uint8Array.of(0x12, 0x34));
			for (const mode of ['insert', 'upsert'] as const) {
				for (const db of [bare, application, withProvenance]) {
					await expect(
						write(mode, db, 'binary_application', 'refused', view),
					).rejects.toThrow(
						`Invalid ${mode}: returning({ matchInput }) cannot carry column 'v': row 1 has a binary cell outside a bytea column; remove matchInput to keep it`,
					);
					expect(recordings).toStrictEqual([]);
				}
				for (const [label, db] of [
					['qualified', qualified],
					['quoted', quoted],
					['introspected', withProvenance],
				] as const) {
					const k = `${mode}-${label}`;
					await expect(
						write(mode, db, 'binary_native', k, view),
					).resolves.toStrictEqual([{ k }]);
				}
				await expect(
					write(mode, bare, 'binary_application', mode, 'kept'),
				).resolves.toStrictEqual([{ k: mode }]);
				recordings.length = 0;
			}
			expect(
				await query(
					`SELECT k, encode(v, 'hex') AS hex FROM ${scope}.binary_native ORDER BY k`,
				),
			).toStrictEqual([
				{ k: 'insert-introspected', hex: '1234' },
				{ k: 'insert-qualified', hex: '1234' },
				{ k: 'insert-quoted', hex: '1234' },
				{ k: 'upsert-introspected', hex: '1234' },
				{ k: 'upsert-qualified', hex: '1234' },
				{ k: 'upsert-quoted', hex: '1234' },
			]);
			expect(
				await query(`SELECT k, v FROM ${scope}.binary_application ORDER BY k`),
			).toStrictEqual([
				{ k: 'insert', v: 'kept' },
				{ k: 'upsert', v: 'kept' },
			]);
		} finally {
			await connection.end();
			await query(`DROP TABLE IF EXISTS ${scope}.binary_native, ${scope}.binary_application;
				DROP DOMAIN IF EXISTS ${scope}.bytea`);
		}
	});

	it('uses a binary view slice and rejects a replaced offset before sending SQL', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const buffer = Uint8Array.of(10, 20, 30).buffer;
			const slice = new Uint8Array(buffer, 1, 1);
			const changedSlice = Object.defineProperty(
				new Uint8Array(buffer, 1, 1),
				'byteOffset',
				{ value: 0 },
			);
			const db = makeMatchOrm(connection);
			await expect(
				db
					.insert('cells')
					.values({ bin: changedSlice } as never)
					.returning(['bin'], enabled)
					.execute(),
			).rejects.toThrow(
				"Invalid insert: returning({ matchInput }) cannot carry column 'bin': row 1 has a cell an array cannot carry; remove matchInput to keep it",
			);
			expect(recordings).toEqual([]);
			await expect(
				db
					.insert('cells')
					.values({ bin: slice } as never)
					.returning(['bin'], enabled)
					.execute(),
			).resolves.toStrictEqual([{ bin: Buffer.from([20]) }]);
			expect(
				await query(`SELECT encode(bin, 'hex') AS bin FROM ${scope}.cells`),
			).toStrictEqual([{ bin: '14' }]);
		} finally {
			await connection.end();
		}
	});

	it('stores native byte view spans and refuses invalid or replaced spans', async () => {
		const { connection, recordings } = recordingPool();
		const db = makeMatchOrm(connection);
		type Row = { k: string; bin: ReturnType<typeof param> | null };
		const builds = {
			insert: (rows: Row[]) =>
				db.insert('null_setting').values(rows).returning(['k', 'bin'], enabled),
			upsert: (rows: Row[]) =>
				db
					.upsert('null_setting')
					.values(rows)
					.onConflict(['k'])
					.doNothing()
					.returning(['k', 'bin'], enabled),
		};
		const storage = Uint8Array.of(0xff, 0xff, 0x12, 0x34, 0xff, 0xff).buffer;
		const getter = vi.fn(() => 0);
		const tag = vi.fn(() => 'DataView');
		const backingLength = vi.fn(() => 0);
		const inheritedBuffer = vi.fn(
			() => Uint8Array.of(0xff, 0xff, 0xde, 0xad, 0xff, 0xff).buffer,
		);
		const unusualStorage = Uint8Array.of(0xff, 0x9a, 0xbc, 0xff).buffer;
		const unusualTypedArray = new Uint8Array(unusualStorage, 1, 2);
		const unusualDataView = new DataView(unusualStorage, 2, 1);
		const prototypeFree = Object.setPrototypeOf(
			new Uint8Array(storage, 2, 2),
			null,
		);
		const prototypeFreeDataView = Object.setPrototypeOf(
			new DataView(storage, 3, 1),
			null,
		);
		Object.defineProperty(unusualStorage, 'byteLength', { get: backingLength });
		const inherited = Object.setPrototypeOf(
			new Uint8Array(storage, 2, 1),
			Object.create(Uint8Array.prototype, {
				buffer: { get: inheritedBuffer },
				byteOffset: { get: getter },
				[Symbol.toStringTag]: { get: tag },
			}),
		);
		const inheritedView = Object.setPrototypeOf(
			new DataView(storage, 2, 2),
			Object.create(DataView.prototype, {
				buffer: { get: inheritedBuffer },
				byteOffset: { get: getter },
			}),
		);
		const foreign = runInNewContext(`(() => {
			const buffer = Uint8Array.of(255,255,86,120,255,255).buffer;
			return [new Uint16Array(buffer, 2, 1), new DataView(buffer, 3, 1)];
		})()`);
		const rows = [
			{ k: '01-buffer', bin: param(Buffer.from(storage, 2, 2)) },
			{ k: '02-wide', bin: param(new Uint16Array(storage, 2, 1)) },
			{ k: '03-data-view', bin: param(new DataView(storage, 2, 2)) },
			{ k: '04-foreign-wide', bin: param(foreign[0]) },
			{ k: '05-foreign-view', bin: param(foreign[1]) },
			{ k: '06-typed-empty', bin: param(new Uint8Array(storage, 2, 0)) },
			{ k: '07-view-empty', bin: param(new DataView(storage, 2, 0)) },
			{ k: '08-inherited-offset', bin: param(inherited) },
			{ k: '09-raw-view', bin: new DataView(storage, 3, 1) } as unknown as Row,
			{ k: '10-raw-foreign-wide', bin: foreign[0] } as unknown as Row,
			{ k: '11-raw-foreign-view', bin: foreign[1] } as unknown as Row,
			{ k: '12-backing-typed-array', bin: unusualTypedArray } as unknown as Row,
			{ k: '13-backing-data-view', bin: param(unusualDataView) },
			{ k: '14-inherited-view-offset', bin: param(inheritedView) },
			{ k: '15-no-prototype-view', bin: prototypeFree } as unknown as Row,
			{
				k: '16-no-prototype-data-view',
				bin: prototypeFreeDataView,
			} as unknown as Row,
		];
		const expected = [
			{ k: '01-buffer', bin: Buffer.from([0x12, 0x34]) },
			{ k: '02-wide', bin: Buffer.from([0x12, 0x34]) },
			{ k: '03-data-view', bin: Buffer.from([0x12, 0x34]) },
			{ k: '04-foreign-wide', bin: Buffer.from([0x56, 0x78]) },
			{ k: '05-foreign-view', bin: Buffer.from([0x78]) },
			{ k: '06-typed-empty', bin: Buffer.alloc(0) },
			{ k: '07-view-empty', bin: Buffer.alloc(0) },
			{ k: '08-inherited-offset', bin: Buffer.from([0x12]) },
			{ k: '09-raw-view', bin: Buffer.from([0x34]) },
			{ k: '10-raw-foreign-wide', bin: Buffer.from([0x56, 0x78]) },
			{ k: '11-raw-foreign-view', bin: Buffer.from([0x78]) },
			{ k: '12-backing-typed-array', bin: Buffer.from([0x9a, 0xbc]) },
			{ k: '13-backing-data-view', bin: Buffer.from([0xbc]) },
			{ k: '14-inherited-view-offset', bin: Buffer.from([0x12, 0x34]) },
			{ k: '15-no-prototype-view', bin: Buffer.from([0x12, 0x34]) },
			{ k: '16-no-prototype-data-view', bin: Buffer.from([0x34]) },
		];
		const stored = [
			{ k: '01-buffer', bin: '1234' },
			{ k: '02-wide', bin: '1234' },
			{ k: '03-data-view', bin: '1234' },
			{ k: '04-foreign-wide', bin: '5678' },
			{ k: '05-foreign-view', bin: '78' },
			{ k: '06-typed-empty', bin: '' },
			{ k: '07-view-empty', bin: '' },
			{ k: '08-inherited-offset', bin: '12' },
			{ k: '09-raw-view', bin: '34' },
			{ k: '10-raw-foreign-wide', bin: '5678' },
			{ k: '11-raw-foreign-view', bin: '78' },
			{ k: '12-backing-typed-array', bin: '9abc' },
			{ k: '13-backing-data-view', bin: 'bc' },
			{ k: '14-inherited-view-offset', bin: '1234' },
			{ k: '15-no-prototype-view', bin: '1234' },
			{ k: '16-no-prototype-data-view', bin: '34' },
		];
		const stateViews = (detach: boolean) => {
			const buffer = Reflect.construct(ArrayBuffer, [
				6,
				{ maxByteLength: 12 },
			]) as ArrayBuffer;
			const invalid = [
				new Uint16Array(buffer, 2, 1),
				new DataView(buffer, 2, 2),
			];
			if (detach) structuredClone(buffer, { transfer: [buffer] });
			else Reflect.apply(Reflect.get(buffer, 'resize'), buffer, [1]);
			return invalid;
		};
		const replacements = {
			buffer: new ArrayBuffer(4),
			byteOffset: 0,
			byteLength: 0,
			length: 0,
			toString: () => 'replacement',
		};
		const replaced = Object.entries(replacements).flatMap(([name, value]) =>
			[{ get: getter }, { value }].flatMap((descriptor) => [
				Object.defineProperty(new Uint16Array(storage, 2, 1), name, descriptor),
				Object.defineProperty(new DataView(storage, 2, 2), name, descriptor),
			]),
		);
		try {
			for (const [mode, build] of Object.entries(builds)) {
				for (const view of [
					...replaced,
					...stateViews(true),
					...stateViews(false),
				]) {
					for (const bin of [view, param(view)]) {
						await expect(
							build([{ k: 'unwritten', bin } as unknown as Row]).execute(),
						).rejects.toThrow(
							expect.objectContaining({
								message: `Invalid ${mode}: returning({ matchInput }) cannot carry column 'bin': row 1 has a cell an array cannot carry; remove matchInput to keep it`,
							}),
						);
					}
				}
			}
			expect(recordings).toStrictEqual([]);
			const read = `SELECT k, encode(bin, 'hex') AS bin FROM ${scope}.null_setting ORDER BY k`;
			for (const build of Object.values(builds)) {
				await expect(build(rows).execute()).resolves.toStrictEqual(expected);
				expect(await query(read)).toStrictEqual(stored);
				await query(`TRUNCATE ${scope}.null_setting`);
				const empty = { k: '17-sql-null', bin: null };
				await expect(build([...rows, empty]).execute()).resolves.toStrictEqual([
					...expected,
					empty,
				]);
				expect(await query(read)).toStrictEqual([...stored, empty]);
				await query(`TRUNCATE ${scope}.null_setting`);
			}
			expect(getter).toHaveBeenCalledTimes(0);
			expect(backingLength).toHaveBeenCalledTimes(0);
			expect(inheritedBuffer).not.toHaveBeenCalled();
			expect(tag).toHaveBeenCalledTimes(0);
		} finally {
			await connection.end();
		}
	});

	it('refuses own and inherited expression markers on matching native byte views', async () => {
		const { connection, recordings } = recordingPool();
		const getter = vi.fn(() => true);
		const labels = [
			'dbsp.expression.v1',
			'dbsp.outer-ref.v1',
			'dbsp:brand',
			'dbsp:subquery-expression',
			'dbsp.ref.v1',
			'dbsp:raw-sql',
			'dbsp:select-builder',
			'dbsp:non-subquery-builder',
		];
		const marked = Object.defineProperties(
			Uint8Array.of(0x12, 0x34),
			Object.getOwnPropertyDescriptors(literal(99)),
		);
		const views: ArrayBufferView[] = [marked];
		for (const label of labels) {
			const marker = Symbol.for(label);
			views.push(
				Object.defineProperty(Uint8Array.of(0x56, 0x78), marker, {
					get: getter,
				}),
			);
			views.push(
				Object.setPrototypeOf(
					new DataView(Uint8Array.of(0x9a, 0xbc).buffer),
					Object.create(DataView.prototype, { [marker]: { get: getter } }),
				),
			);
		}
		const build = (
			db: ReturnType<typeof makeMatchOrm>,
			mode: string,
			bin: unknown,
		) =>
			mode === 'insert'
				? db
						.insert('null_setting')
						.values({ k: 'bytes', bin } as never)
						.returning(['bin'], enabled)
				: db
						.upsert('null_setting')
						.values({ k: 'bytes', bin } as never)
						.onConflict(['k'])
						.doNothing()
						.returning(['bin'], enabled);
		try {
			const db = makeMatchOrm(connection);
			for (const mode of ['insert', 'upsert']) {
				const message = `Invalid ${mode}: returning({ matchInput }) cannot carry column 'bin': row 1 has an expression cell; remove matchInput to keep it`;
				for (const view of views) {
					for (const bin of [view, param(view)]) {
						await expect(build(db, mode, bin).execute()).rejects.toThrow(
							expect.objectContaining({ message }),
						);
						const hooks = createHookManager().beforeMutation(
							<T>(ctx: MutationHookContext<T>) => ({
								...ctx,
								data: { k: 'bytes', bin } as T,
							}),
						);
						await expect(
							build(makeMatchOrm(connection, hooks), mode, null).execute(),
						).rejects.toThrow(expect.objectContaining({ message }));
					}
				}
			}
			expect(getter).toHaveBeenCalledTimes(0);
			expect(recordings).toStrictEqual([]);
		} finally {
			await connection.end();
		}
	});

	it('puts null at a skipped middle input and reports two inserted rows', async () => {
		await query(`ALTER SEQUENCE ${scope}.t_id_seq RESTART WITH 500;
			INSERT INTO ${scope}.t (id, k, n) VALUES (100, 'k2', 9)`);
		const counts: (number | undefined)[] = [];
		const db = makeMatchOrm(
			pool,
			createHookManager().afterMutation((ctx) => {
				counts.push(ctx.affectedRows);
			}),
		);
		const result = await skip(inputs, db).execute();
		expect(result).toStrictEqual([
			{ id: expect.any(Number), k: 'k3', n: 0 },
			null,
			{ id: expect.any(Number), k: 'k1', n: 2 },
		]);
		const byId = `SELECT k, n FROM ${scope}.t WHERE id = $1`;
		expect(await query(byId, [result[0]?.id])).toStrictEqual([
			{ k: 'k3', n: 0 },
		]);
		expect(await query(byId, [result[2]?.id])).toStrictEqual([
			{ k: 'k1', n: 2 },
		]);
		expect(counts).toEqual([2]);
	});

	const arrayNullsError = (operation: 'insert' | 'upsert') => ({
		code: '22P02',
		message: `invalid input syntax for type integer: "${operation} on null_setting: returning({ matchInput }) requires array_nulls=on for SQL NULL cells"`,
	});

	it('binds nullable timestamps before the statement trigger', async () => {
		const { connection, recordings } = recordingPool(
			'-c timezone=UTC -c array_nulls=on',
			true,
		);
		try {
			await query(`
				CREATE FUNCTION ${scope}.match_timezone() RETURNS trigger LANGUAGE plpgsql
				AS $$ BEGIN
					PERFORM pg_catalog.set_config('TimeZone', 'America/New_York', true);
					RETURN NULL;
				END $$;
				CREATE TRIGGER match_timezone BEFORE INSERT ON ${scope}.null_setting
					FOR EACH STATEMENT EXECUTE FUNCTION ${scope}.match_timezone()
			`);
			const db = makeMatchOrm(connection);
			const first = { k: 'a', stamp: '2025-01-02 12:00:00' };
			const missing = { k: 'b', stamp: null };
			const last = { k: 'c', stamp: '2025-01-03 14:30:00' };
			for (const mode of ['insert', 'upsert'] as const) {
				const builder =
					mode === 'insert'
						? db.insert('null_setting')
						: db.upsert('null_setting').onConflict(['k']).doNothing();
				const cases = [
					{
						rows: [first, missing],
						matching: false,
						stored: [
							{ k: 'a', utc: '2025-01-02 12:00:00' },
							{ k: 'b', utc: null },
						],
					},
					{
						rows: [first, last],
						matching: true,
						returned: [
							{ k: 'a', stamp: new Date('2025-01-02T12:00:00.000Z') },
							{ k: 'c', stamp: new Date('2025-01-03T14:30:00.000Z') },
						],
						stored: [
							{ k: 'a', utc: '2025-01-02 12:00:00' },
							{ k: 'c', utc: '2025-01-03 14:30:00' },
						],
					},
					{
						rows: [first, missing, last],
						matching: true,
						returned: [
							{ k: 'a', stamp: new Date('2025-01-02T12:00:00.000Z') },
							{ k: 'b', stamp: null },
							{ k: 'c', stamp: new Date('2025-01-03T14:30:00.000Z') },
						],
						stored: [
							{ k: 'a', utc: '2025-01-02 12:00:00' },
							{ k: 'b', utc: null },
							{ k: 'c', utc: '2025-01-03 14:30:00' },
						],
						bound: [
							['a', 'b', 'c'],
							['2025-01-02 12:00:00', '2025-01-03 14:30:00'],
							[1, 3],
							'"insert_match_input"."null_setting"',
							'id',
						],
					},
				];
				for (const fixture of cases) {
					await query(`TRUNCATE ${scope}.null_setting`);
					recordings.length = 0;
					const mutation = builder
						.values(fixture.rows)
						.returning(['k', 'stamp'], { matchInput: fixture.matching });
					const compiled = mutation.dump();
					const result = await mutation.execute();
					if (fixture.returned) expect(result).toStrictEqual(fixture.returned);
					if (fixture.bound) {
						expect(compiled.params).toStrictEqual(fixture.bound);
						expect(recordings).toStrictEqual([
							{ sql: compiled.sql, parameters: fixture.bound },
						]);
					}
					expect(
						await query(`
						SELECT k, pg_catalog.to_char(stamp AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS utc
						FROM ${scope}.null_setting ORDER BY k
					`),
					).toStrictEqual(fixture.stored);
				}
				await query(`TRUNCATE ${scope}.null_setting`);
				recordings.length = 0;
				const invalid = builder
					.values([{ k: 'invalid', stamp: 'not a timestamp' }, missing])
					.returning(['stamp'], enabled);
				const compiled = invalid.dump();
				await expect(invalid.execute()).rejects.toMatchObject({
					code: '22007',
				});
				expect(recordings).toStrictEqual([
					{ sql: compiled.sql, parameters: compiled.params },
				]);
				expect(
					await query(`SELECT k FROM ${scope}.null_setting`),
				).toStrictEqual([]);
			}
		} finally {
			await connection.end();
			await query(`DROP TRIGGER IF EXISTS match_timezone ON ${scope}.null_setting;
				DROP FUNCTION IF EXISTS ${scope}.match_timezone()`);
		}
	});

	it('restores independent NULL positions through the last input row', async () => {
		const input = [
			{ k: 'a', v: 'NULL', doc: null, bin: null },
			{ k: 'b', v: null, doc: 'null', bin: null },
			{ k: 'c', v: 'value', doc: { kept: true }, bin: null },
			{ k: null, v: null, doc: null, bin: null },
		];
		const db = orm();
		for (const mode of ['insert', 'upsert'] as const) {
			const builder =
				mode === 'insert'
					? db.insert('null_setting')
					: db.upsert('null_setting').onConflict(['k']).doNothing();
			const mutation = builder
				.values(input)
				.returning(['k', 'v', 'doc', 'bin'], enabled);
			const execution = await mutation.execute().then(
				(result) => ({ result }),
				(error: unknown) => ({ error }),
			);
			expect(
				await query(`
				SELECT k, v, doc::text AS doc, bin FROM ${scope}.null_setting ORDER BY k NULLS LAST
			`),
			).toStrictEqual([
				{ k: 'a', v: 'NULL', doc: null, bin: null },
				{ k: 'b', v: null, doc: 'null', bin: null },
				{ k: 'c', v: 'value', doc: '{"kept": true}', bin: null },
				{ k: null, v: null, doc: null, bin: null },
			]);
			expect(execution).toStrictEqual({
				result: [
					{ k: 'a', v: 'NULL', doc: null, bin: null },
					{ k: 'b', v: null, doc: null, bin: null },
					{ k: 'c', v: 'value', doc: { kept: true }, bin: null },
					{ k: null, v: null, doc: null, bin: null },
				],
			});
			expect(mutation.dump().params).toStrictEqual([
				['a', 'b', 'c'],
				[1, 2, 3],
				['NULL', 'value'],
				[1, 3],
				['null', '{"kept":true}'],
				[2, 3],
				[],
				[],
				'"insert_match_input"."null_setting"',
				'id',
			]);
			await query(`TRUNCATE ${scope}.null_setting`);
		}
	});

	it('checks the domain constraint of a reconstructed NULL', async () => {
		await query(`
			CREATE DOMAIN ${scope}.required_text AS text
				CONSTRAINT requires_present_value CHECK (VALUE IS NOT NULL);
			CREATE TABLE ${scope}.domain_values (
				id serial PRIMARY KEY, k text UNIQUE, v ${scope}.required_text);
		`);
		const adapter = createPgAdapter(pool, { schemaName: scope });
		const model = await adapter.introspect({
			schema: scope,
			include: ['domain_values'],
		});
		const db = createOrm({ model, adapter }).withSchema(scope);
		for (const mode of ['insert', 'upsert'] as const) {
			const builder =
				mode === 'insert'
					? db.insert('domain_values')
					: db.upsert('domain_values').onConflict(['k']).doNothing();
			await expect(
				builder
					.values([
						{ k: 'valid', v: 'kept' },
						{ k: 'invalid', v: null },
					])
					.returning(['k', 'v'], enabled)
					.execute(),
			).rejects.toMatchObject({
				code: '23514',
				constraint: 'requires_present_value',
			});
			expect(
				await query(`SELECT k, v FROM ${scope}.domain_values`),
			).toStrictEqual([]);
		}
	});

	it('rejects SQL NULL atomically with array_nulls=off', async () => {
		const { connection, recordings } = recordingPool('-c array_nulls=off');
		try {
			const db = makeMatchOrm(connection);
			for (const [field, ordinary, empty] of [
				['v', 'present', null],
				['v', 'present', undefined],
				['v', 'present', param(null)],
				['v', 'present', param(undefined)],
				['n', 5, null],
				['n', 5, undefined],
				['n', 5, param(null)],
				['n', 5, param(undefined)],
				['doc', '{"present":true}', null],
			] as const) {
				// Each lot contains only one form of SQL NULL and a preceding
				// insertable row. Even the preceding row must leave no write.
				const input = [
					{ k: 'first', [field]: ordinary },
					{ k: 'second', [field]: empty },
				];
				const operations = [
					[
						'insert',
						db
							.insert('null_setting')
							.values(input as never)
							.returning(['id'], enabled),
					],
					[
						'upsert',
						db
							.upsert('null_setting')
							.values(input as never)
							.onConflict(['k'])
							.doNothing()
							.returning(['id'], enabled),
					],
				] as const;
				for (const [operation, builder] of operations) {
					const { sql } = builder.dump();
					recordings.length = 0;
					await expect(builder.execute()).rejects.toMatchObject(
						arrayNullsError(operation),
					);
					expect(recordings).toStrictEqual([{ sql }]);
					expect(await query(`SELECT k FROM ${scope}.null_setting`)).toEqual(
						[],
					);
				}
				expect((await connection.query('SHOW array_nulls')).rows).toEqual([
					{ array_nulls: 'off' },
				]);
			}
		} finally {
			await connection.end();
		}
	});

	it('keeps literal text NULL and JSON null with array_nulls=off', async () => {
		await inSession('-c array_nulls=off', async (client) => {
			await expect(
				onClient(client)
					.insert('null_setting')
					.values([
						{ k: 'a', v: 'NULL', doc: 'null' },
						{ k: 'b', v: 'other', doc: { label: 'present', nested: null } },
					] as never)
					.returning(['k', 'v', 'doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([
				{ k: 'a', v: 'NULL', doc: null },
				{ k: 'b', v: 'other', doc: { label: 'present', nested: null } },
			]);
			await expect(
				onClient(client)
					.upsert('null_setting')
					.values([
						{ k: 'a', v: 'NULL', doc: 'null' },
						{ k: 'c', v: 'NULL', doc: 'null' },
					] as never)
					.onConflict(['k'])
					.doNothing()
					.returning(['k', 'v', 'doc'], enabled)
					.execute(),
			).resolves.toStrictEqual([null, { k: 'c', v: 'NULL', doc: null }]);
			expect(
				(
					await client.query(
						`SELECT k, doc IS NULL AS sql_null, jsonb_typeof(doc) AS kind FROM ${scope}.null_setting ORDER BY k`,
					)
				).rows,
			).toEqual([
				{ k: 'a', sql_null: false, kind: 'null' },
				{ k: 'b', sql_null: false, kind: 'object' },
				{ k: 'c', sql_null: false, kind: 'null' },
			]);
			expect((await client.query('SHOW array_nulls')).rows).toEqual([
				{ array_nulls: 'off' },
			]);
		});
	});

	it.each(['insert', 'upsert'] as const)(
		'uses post-hook rows for the array_nulls requirement on %s',
		async (operation) => {
			await inSession('-c array_nulls=off', async (client) => {
				const write = (value: string | null, hookValue: string | null) => {
					const db = onClient(
						client,
						createHookManager().beforeMutation(
							<T>(ctx: MutationHookContext<T>) => ({
								...ctx,
								data: [{ k: 'hooked', v: hookValue }] as T[],
							}),
						),
					);
					const rows = [{ k: 'hooked', v: value }];
					const builder =
						operation === 'insert'
							? db.insert('null_setting').values(rows)
							: db
									.upsert('null_setting')
									.values(rows)
									.onConflict(['k'])
									.doNothing();
					return builder.returning(['k', 'v'], enabled).execute();
				};
				await expect(write('present', null)).rejects.toMatchObject(
					arrayNullsError(operation),
				);
				expect(await query(`SELECT k FROM ${scope}.null_setting`)).toEqual([]);
				await expect(write(null, 'written')).resolves.toStrictEqual([
					{ k: 'hooked', v: 'written' },
				]);
				expect(await query(`SELECT v FROM ${scope}.null_setting`)).toEqual([
					{ v: 'written' },
				]);
			});
		},
	);

	it('uses catalog casts and the catalog setting reader through a shadowing search path', async () => {
		await query(`CREATE DOMAIN ${scope}.text AS pg_catalog.text CHECK (VALUE = 'only this text');
			CREATE FUNCTION ${scope}.current_setting(pg_catalog.text)
			RETURNS pg_catalog.text LANGUAGE sql AS $$ SELECT 'on'::pg_catalog.text $$;
			CREATE FUNCTION ${scope}.test_text_equal(pg_catalog.text, pg_catalog.text)
			RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
			CREATE OPERATOR ${scope}.= (LEFTARG = pg_catalog.text, RIGHTARG = pg_catalog.text, FUNCTION = ${scope}.test_text_equal);
			CREATE FUNCTION ${scope}.test_ordinal_equal(pg_catalog.int8, pg_catalog.int4)
			RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
			CREATE OPERATOR ${scope}.= (LEFTARG = pg_catalog.int8, RIGHTARG = pg_catalog.int4, FUNCTION = ${scope}.test_ordinal_equal)`);
		try {
			await inSession(
				`-c search_path=${scope},pg_catalog -c array_nulls=off`,
				async (client) => {
					const db = onClient(client);
					await expect(
						db
							.insert('null_setting')
							.values({ k: 'plain', v: 'stored' })
							.returning(['v'], enabled)
							.execute(),
					).resolves.toStrictEqual([{ v: 'stored' }]);
					await expect(
						db
							.insert('null_setting')
							.values({ k: 'nullable', v: null })
							.returning(['v'], enabled)
							.execute(),
					).rejects.toMatchObject(arrayNullsError('insert'));
					expect(await query(`SELECT v FROM ${scope}.null_setting`)).toEqual([
						{ v: 'stored' },
					]);
				},
			);
			await inSession(
				`-c search_path=${scope},pg_catalog -c array_nulls=on`,
				async (client) => {
					await expect(
						onClient(client)
							.insert('null_setting')
							.values([
								{ k: 'first', v: 'first' },
								{ k: 'gap', v: null },
								{ k: 'last', v: 'last' },
							])
							.returning(['v'], enabled)
							.execute(),
					).resolves.toStrictEqual([
						{ v: 'first' },
						{ v: null },
						{ v: 'last' },
					]);
				},
			);
			expect(
				await query(`SELECT k, v FROM ${scope}.null_setting ORDER BY k`),
			).toStrictEqual([
				{ k: 'first', v: 'first' },
				{ k: 'gap', v: null },
				{ k: 'last', v: 'last' },
				{ k: 'plain', v: 'stored' },
			]);
		} finally {
			await query(
				`DROP OPERATOR ${scope}.= (pg_catalog.text, pg_catalog.text);
				DROP OPERATOR ${scope}.= (pg_catalog.int8, pg_catalog.int4);
				DROP FUNCTION ${scope}.test_ordinal_equal(pg_catalog.int8, pg_catalog.int4);
				DROP FUNCTION ${scope}.test_text_equal(pg_catalog.text, pg_catalog.text);
				DROP FUNCTION ${scope}.current_setting(pg_catalog.text); DROP DOMAIN ${scope}.text`,
			);
		}
	});

	it('keeps every null when all inputs are skipped and reports zero inserts', async () => {
		await insert().execute();
		const counts: (number | undefined)[] = [];
		const db = makeMatchOrm(
			pool,
			createHookManager().afterMutation((ctx) => {
				counts.push(ctx.affectedRows);
			}),
		);
		await expect(
			skip(
				[
					{ k: 'k1', n: 9 },
					{ k: 'k1', n: 10 },
					{ k: 'k2', n: 11 },
				],
				db,
			).execute(),
		).resolves.toStrictEqual([null, null, null]);
		expect(counts).toEqual([0]);
	});

	it('places the winner of an in-batch conflict at its own position', async () => {
		const result = await skip([
			{ k: 'same', n: 1 },
			{ k: 'same', n: 2 },
		]).execute();
		const stored = await query(`SELECT id, k, n FROM ${scope}.t`);
		expect(stored).toHaveLength(1);
		expect([1, 2]).toContain(stored[0].n);
		if (stored[0].n === 1)
			expect(result).toStrictEqual([
				{ id: stored[0].id, k: 'same', n: 1 },
				null,
			]);
		else
			expect(result).toStrictEqual([
				null,
				{ id: stored[0].id, k: 'same', n: 2 },
			]);
		await query(`TRUNCATE ${scope}.t RESTART IDENTITY`);
		await trigger(
			't',
			'IF NEW.n = 1 THEN RETURN NULL; END IF; NEW.n := 12; RETURN NEW;',
		);
		const forced = await skip([
			{ k: 'same', n: 1 },
			{ k: 'same', n: 2 },
		]).execute();
		const forcedStored = await query(`SELECT id, k, n FROM ${scope}.t`);
		expect(forcedStored).toStrictEqual([
			{ id: expect.any(Number), k: 'same', n: 12 },
		]);
		expect(forced).toStrictEqual([null, forcedStored[0]]);
	});

	it('puts null at the input suppressed by a trigger on doNothing', async () => {
		await suppressMiddle();
		const result = await skip().execute();
		expect(result[1]).toBeNull();
		expect(result.map((row) => row?.k ?? null)).toEqual(['k3', null, 'k1']);
		expect(await query(`SELECT k FROM ${scope}.t ORDER BY k`)).toEqual([
			{ k: 'k1' },
			{ k: 'k3' },
		]);
	});

	it('matches an upsert using a named non-key constraint', async () => {
		await query(
			`INSERT INTO ${scope}.arbiters (id, k, n) VALUES (100, 'on-n', 99)`,
		);
		await query(`ALTER SEQUENCE ${scope}.arbiters_id_seq RESTART WITH 101`);
		const named = orm()
			.upsert('arbiters')
			.values([
				{ k: 'first', n: 10 },
				{ k: 'different-k', n: 99 },
				{ k: 'last', n: 11 },
			])
			.onConflictConstraint('arbiters_n_key')
			.doNothing()
			.returning(selected, enabled);
		const unmatched =
			'(SELECT pg_catalog.count(*) FROM dbsp_inserted WHERE NOT (EXISTS (SELECT 1 FROM dbsp_reserved WHERE dbsp_reserved.dbsp_key OPERATOR(pg_catalog.=) dbsp_inserted.dbsp_returned_key)))';
		const repeated =
			'(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM dbsp_inserted GROUP BY dbsp_returned_key HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS dbsp_returned_duplicates)';
		const repeatedReservations =
			'(SELECT pg_catalog.count(*) FROM (SELECT 1 FROM dbsp_reserved GROUP BY dbsp_key HAVING pg_catalog.count(*) OPERATOR(pg_catalog.>) 1) AS dbsp_reserved_duplicates)';
		const dump = named.dump();
		expect(dump.sql).toBe(
			[
				'WITH dbsp_reserved AS (SELECT dbsp_input.dbsp_ord, pg_catalog.nextval((SELECT COALESCE(CAST(dbsp_sequence.dbsp_sequence_name AS pg_catalog.regclass),',
				"CAST(CAST(pg_catalog.concat('upsert on arbiters: key ''', CAST($4 AS pg_catalog.text), ''' has no sequence on this table; insert through the table that owns it') AS pg_catalog.int4) AS pg_catalog.regclass))",
				'FROM (SELECT pg_catalog.pg_get_serial_sequence(CAST(CAST($3 AS pg_catalog.regclass) AS pg_catalog.text), $4) AS dbsp_sequence_name) AS dbsp_sequence)) AS dbsp_key, dbsp_input.dbsp_c0, dbsp_input.dbsp_c1',
				'FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS dbsp_c0, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS dbsp_c1,',
				'pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS pg_catalog.text[])), pg_catalog.cardinality(CAST($2 AS pg_catalog.int4[])))) AS g ORDER BY g)) AS dbsp_ord) AS dbsp_input),',
				'dbsp_inserted AS (INSERT INTO insert_match_input.arbiters (id, k, n) SELECT dbsp_reserved.dbsp_key, dbsp_reserved.dbsp_c0, dbsp_reserved.dbsp_c1 FROM dbsp_reserved',
				'ON CONFLICT ON CONSTRAINT arbiters_n_key DO NOTHING RETURNING arbiters.id AS dbsp_returned_key, arbiters.id AS dbsp_r0, arbiters.k AS dbsp_r1, arbiters.n AS dbsp_r2),',
				'dbsp_matched AS (SELECT dbsp_reserved.dbsp_ord, dbsp_inserted.dbsp_returned_key, dbsp_inserted.dbsp_r0, dbsp_inserted.dbsp_r1, dbsp_inserted.dbsp_r2',
				'FROM dbsp_reserved FULL JOIN dbsp_inserted ON dbsp_reserved.dbsp_key OPERATOR(pg_catalog.=) dbsp_inserted.dbsp_returned_key)',
				'SELECT dbsp_matched.dbsp_ord, dbsp_matched.dbsp_returned_key IS NOT NULL AS dbsp_inserted_row, dbsp_matched.dbsp_r0 AS id, dbsp_matched.dbsp_r1 AS k, dbsp_matched.dbsp_r2 AS n FROM dbsp_matched WHERE (SELECT CASE',
				`WHEN ${unmatched} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('upsert on arbiters: ', ${unmatched}, ' returned rows match no input row') AS pg_catalog.int4)`,
				`WHEN ${repeated} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('upsert on arbiters: ', ${repeated}, ' returned keys repeat') AS pg_catalog.int4)`,
				`WHEN ${repeatedReservations} OPERATOR(pg_catalog.>) 0 THEN CAST(pg_catalog.concat('upsert on arbiters: ', ${repeatedReservations}, ' reserved keys repeat') AS pg_catalog.int4) END) IS NULL`,
			].join(' '),
		);
		expect(dump.params).toStrictEqual([
			['first', 'different-k', 'last'],
			[10, 99, 11],
			'"insert_match_input"."arbiters"',
			'id',
		]);
		const namedResult = await named.execute();
		const readNamed = `SELECT id, k, n FROM ${scope}.arbiters ORDER BY k`;
		const stored = await query(readNamed);
		expect(stored).toStrictEqual([
			{ id: expect.any(Number), k: 'first', n: 10 },
			{ id: expect.any(Number), k: 'last', n: 11 },
			{ id: 100, k: 'on-n', n: 99 },
		]);
		expect(namedResult).toStrictEqual([stored[0], null, stored[1]]);
		await query(`INSERT INTO ${scope}.t (id, k, n) VALUES (100, 'k2', 9)`);
		const affectedRows: unknown[] = [];
		const after = createHookManager().afterMutation((ctx) => {
			affectedRows.push(ctx.affectedRows);
		});
		const result = await makeMatchOrm(pool, after)
			.upsert('t')
			.values([
				{ n: 0, k: 'k3' },
				{ n: 1, k: 'k2' },
				{ n: 2, k: 'k1' },
			])
			.onConflictConstraint('t_k_key')
			.doNothing()
			.returning(selected, enabled)
			.execute();
		const [k1, k2, k3] = await query(
			`SELECT id, k, n FROM ${scope}.t ORDER BY k`,
		);
		expect(result).toStrictEqual([
			{ id: k3.id, k: 'k3', n: 0 },
			null,
			{ id: k1.id, k: 'k1', n: 2 },
		]);
		expect(affectedRows).toEqual([2]);
		expect(k2).toEqual({ id: 100, k: 'k2', n: 9 });
		expect(await query(`SELECT k, n FROM ${scope}.t ORDER BY k`)).toEqual([
			{ k: 'k1', n: 2 },
			{ k: 'k2', n: 9 },
			{ k: 'k3', n: 0 },
		]);
		await query(`ALTER SEQUENCE ${scope}.arbiters_id_seq RESTART WITH 100`);
		await expect(
			orm()
				.upsert('arbiters')
				.values({ n: 12, k: 'fresh' })
				.onConflictConstraint('arbiters_n_key')
				.doNothing()
				.returning(selected, enabled)
				.execute(),
		).rejects.toMatchObject({ code: '23505', constraint: 'arbiters_pkey' });
		expect(await query(readNamed)).toStrictEqual(stored);
	});

	it('uses SQL presence with independently decoded key and ordinal fields', async () => {
		const seen: string[] = [];
		const connection = new Pool({
			connectionString: process.env.DATABASE_URL,
			types: {
				getTypeParser(oid, format) {
					if (oid === types.builtins.INT4) return () => null;
					if (oid === types.builtins.INT8)
						return (value: string) => {
							seen.push(value);
							return BigInt(value);
						};
					return types.getTypeParser(oid, format);
				},
			},
		});
		const counts: number[] = [];
		const hooks = createHookManager().afterMutation((ctx) => {
			if (ctx.affectedRows !== undefined) counts.push(ctx.affectedRows);
		});
		try {
			await query(`INSERT INTO ${scope}.t(k,n) VALUES ('old',9)`);
			await expect(
				makeMatchOrm(connection, hooks)
					.upsert('t')
					.values([
						{ k: 'old', n: 0 },
						{ k: 'fresh', n: 1 },
					])
					.onConflict(['k'])
					.doNothing()
					.returning(['id'], enabled)
					.execute(),
			).resolves.toStrictEqual([null, { id: null }]);
			expect(counts).toEqual([1]);
			// The caller's int8 parser is not asked for a compiled statement.
			expect(seen).toEqual([]);
			expect(await query(`SELECT k, n FROM ${scope}.t ORDER BY k`)).toEqual([
				{ k: 'fresh', n: 1 },
				{ k: 'old', n: 9 },
			]);
		} finally {
			await connection.end();
		}
	});

	it('undoes an insert when a trigger moves keys outside the reservations', async () => {
		await moveKey();
		await expect(insert().execute()).rejects.toThrow(
			'insert on t: 3 returned rows match no input row',
		);
		expect(await query(`SELECT id FROM ${scope}.t`)).toEqual([]);
	});

	it('undoes an insert when a trigger suppresses an input', async () => {
		await suppressMiddle();
		await expect(insert().execute()).rejects.toThrow(
			'insert on t: 1 input rows have no inserted row',
		);
		expect(await query(`SELECT id FROM ${scope}.t`)).toEqual([]);
	});

	it('checks returned keys even with a deferred primary key', async () => {
		await trigger('repeated', 'NEW.id := 2; RETURN NEW;');
		await expect(
			orm().transaction(async (tx) =>
				tx
					.upsert('repeated')
					.values(inputs)
					.onConflict(['k'])
					.doNothing()
					.returning(selected, enabled)
					.execute(),
			),
		).rejects.toThrow('upsert on repeated: 1 returned keys repeat');
		expect(await query(`SELECT id FROM ${scope}.repeated`)).toEqual([]);
	});

	it('checks a repeated CYCLE reservation even when its row is skipped', async () => {
		await query(`ALTER SEQUENCE ${scope}.cycling_id_seq INCREMENT BY 2 MINVALUE 100 MAXVALUE 101 START WITH 100 RESTART WITH 100 CYCLE;
			INSERT INTO ${scope}.cycling (id, k, n) VALUES (1, 'k1', 42), (2, 'k2', 43)`);
		await expect(
			orm()
				.upsert('cycling')
				.values(inputs)
				.onConflict(['k'])
				.doNothing()
				.returning(selected, enabled)
				.execute(),
		).rejects.toThrow('upsert on cycling: 1 reserved keys repeat');
		expect(
			await query(`SELECT id, k, n FROM ${scope}.cycling ORDER BY id`),
		).toEqual([
			{ id: 1, k: 'k1', n: 42 },
			{ id: 2, k: 'k2', n: 43 },
		]);
	});

	it('raises by name when the modeled key has no sequence', async () => {
		await expect(
			orm()
				.insert('no_sequence')
				.values(inputs)
				.returning(selected, enabled)
				.execute(),
		).rejects.toThrow(
			"insert on no_sequence: key 'id' has no sequence on this table; insert through the table that owns it",
		);
		expect(await query(`SELECT id FROM ${scope}.no_sequence`)).toEqual([]);
	});

	it('refuses an inherited identity on a partition and accepts its parent', async () => {
		const db = orm();
		await expect(
			db.insert('child').values(inputs).returning(selected, enabled).execute(),
		).rejects.toThrow(
			"insert on child: key 'id' has no sequence on this table; insert through the table that owns it",
		);
		expect(await query(`SELECT id FROM ${scope}.child`)).toEqual([]);
		const result = await db
			.insert('parent')
			.values(inputs)
			.returning(selected, enabled)
			.execute();
		expect(result.map(({ k }) => k)).toEqual(['k3', 'k2', 'k1']);
		expect(await query(`SELECT k, n FROM ${scope}.child ORDER BY k`)).toEqual([
			{ k: 'k1', n: 2 },
			{ k: 'k2', n: 1 },
			{ k: 'k3', n: 0 },
		]);
	});

	it('poisons the transaction on a failed match and rolls back earlier writes', async () => {
		await trigger(
			't',
			"IF NEW.k <> 'earlier' THEN NEW.id := NEW.id + 1000; END IF; RETURN NEW;",
		);
		const { connection, recordings } = recordingPool();
		try {
			await expect(
				makeMatchOrm(connection).transaction(async (tx) => {
					await tx.insert('t').values({ k: 'earlier', n: 4 }).execute();
					const message = 'insert on t: 3 returned rows match no input row';
					try {
						await tx
							.insert('t')
							.values(inputs)
							.returning(selected, enabled)
							.execute();
					} catch (error) {
						expect(error).toBeInstanceOf(Error);
						expect((error as Error).message).toContain(message);
						const before = recordings.length;
						try {
							await tx.select('t').all();
							throw new Error('Expected the aborted scope to reject');
						} catch (aborted) {
							expect(aborted).toBeInstanceOf(PgTransactionAbortedError);
							expect((aborted as Error).cause).toBe(error);
							expect(((aborted as Error).cause as Error).message).toContain(
								message,
							);
						}
						expect(recordings).toHaveLength(before);
						throw error;
					}
				}),
			).rejects.toThrow('insert on t: 3 returned rows match no input row');
			expect(await query(`SELECT id FROM ${scope}.t`)).toEqual([]);
		} finally {
			await connection.end();
		}
	});

	it('reports the unmatched returned row before the missing input row', async () => {
		await trigger(
			't',
			"IF NEW.k = 'k3' THEN RETURN NULL; END IF; IF NEW.k = 'k2' THEN NEW.id := NEW.id + 1000; END IF; RETURN NEW;",
		);
		await expect(insert().execute()).rejects.toThrow(
			'insert on t: 1 returned rows match no input row',
		);
		expect(await query(`SELECT id FROM ${scope}.t`)).toEqual([]);
	});

	it('restores a nested savepoint after the callback catches a failed match', async () => {
		await trigger(
			't',
			"IF NEW.k = 'bad' THEN NEW.id := NEW.id + 1000; END IF; RETURN NEW;",
		);
		await orm().transaction(async (parent) => {
			await parent.insert('t').values({ k: 'before', n: 1 }).execute();
			await expect(
				parent.transaction(async (child) => {
					await child.insert('t').values({ k: 'inside', n: 2 }).execute();
					await expect(
						child
							.insert('t')
							.values({ k: 'bad', n: 3 })
							.returning(selected, enabled)
							.execute(),
					).rejects.toMatchObject({ code: '22P02' });
					await expect(child.select('t').all()).rejects.toMatchObject({
						cause: { code: '22P02' },
					});
				}),
			).rejects.toBeInstanceOf(PgTransactionAbortedError);
			await parent.insert('t').values({ k: 'after', n: 4 }).execute();
		});
		expect(await query(`SELECT k,n FROM ${scope}.t ORDER BY id`)).toEqual([
			{ k: 'before', n: 1 },
			{ k: 'after', n: 4 },
		]);
	});

	it('exposes the bound when a trigger swaps reserved keys', async () => {
		await trigger('t', 'NEW.id := 3 - NEW.id; RETURN NEW;');
		const b = orm()
			.insert('t')
			.values([
				{ k: 'a', n: 1 },
				{ k: 'b', n: 2 },
			])
			.returning(selected, enabled);
		const result = await b.execute();
		expect(result.map(({ k, n }) => ({ k, n }))).toEqual([
			{ k: 'b', n: 2 },
			{ k: 'a', n: 1 },
		]);
		expect(await readBack('t', result)).toEqual(result);
	});

	it.each([
		{ dumpValue: 'a', hookValue: null },
		{ dumpValue: null, hookValue: 'filled' },
	])(
		'builds the array guard from execution hook values ($dumpValue to $hookValue)',
		async ({ dumpValue, hookValue }) => {
			const { connection, recordings } = recordingPool(
				'-c array_nulls=off',
				true,
			);
			try {
				const rows = (v: string | null) =>
					Array.from({ length: 60 }, (_, index) => ({
						k: String(index + 1),
						v: index === 1 ? v : 'a',
					}));
				const hook = vi.fn();
				const db = makeMatchOrm(
					connection,
					createHookManager().beforeMutation(
						<T>(ctx: MutationHookContext<T>) => {
							hook();
							return { ...ctx, data: rows(hookValue) as T[] };
						},
					),
				);
				const write = db.insert('null_setting').values(rows(dumpValue));
				const insert = `INSERT INTO ${scope}.null_setting (k, v) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.text[])) AS k, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS v`;
				const guarded = `${insert} WHERE CASE WHEN NOT ((CAST($2 AS pg_catalog.text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('insert into ${scope}.null_setting: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS pg_catalog.text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END`;
				const parameters = (value: string | null) => [
					Array.from({ length: 60 }, (_, i) => String(i + 1)),
					['a', value, ...Array(58).fill('a')],
				];
				const dump = write.dump();
				expect([dump.sql, dump.params]).toStrictEqual([
					dumpValue === null ? guarded : insert,
					parameters(dumpValue),
				]);
				expect(hook).not.toHaveBeenCalled();
				if (hookValue === null) {
					await expect(write.execute()).rejects.toMatchObject({
						code: '22P02',
						message: `invalid input syntax for type integer: "insert into ${scope}.null_setting: SQL NULL cells were bound as text; array_nulls must be on; array length 60"`,
					});
				} else {
					await write.execute();
				}
				expect(hook).toHaveBeenCalledTimes(1);
				const writes = recordings.filter(({ sql }) =>
					sql.startsWith('INSERT INTO '),
				);
				expect(writes).toHaveLength(1);
				expect([writes[0]?.sql, writes[0]?.parameters]).toStrictEqual([
					hookValue === null ? guarded : insert,
					parameters(hookValue),
				]);
				expect(
					(
						await connection.query(
							`SELECT k, v FROM ${scope}.null_setting WHERE k='2'`,
						)
					).rows,
				).toEqual(hookValue === null ? [] : [{ k: '2', v: 'filled' }]);
				expect(
					(
						await connection.query(
							`SELECT count(*)::int AS n FROM ${scope}.null_setting`,
						)
					).rows,
				).toEqual([{ n: hookValue === null ? 0 : 60 }]);
			} finally {
				await connection.end();
			}
		},
	);

	it('uses the catalog concat even when an application overload would allow corrupted input', async () => {
		await query(`CREATE FUNCTION ${scope}.concat(pg_catalog.text, pg_catalog.int4)
			RETURNS pg_catalog.text LANGUAGE sql AS $$ SELECT '0'::pg_catalog.text $$`);
		try {
			await inSession(
				`-c search_path=${scope},pg_catalog -c array_nulls=off`,
				async (client) => {
					expect(
						(
							await client.query(
								"SELECT concat('x'::pg_catalog.text, 1) AS value",
							)
						).rows,
					).toEqual([{ value: '0' }]);
					const write = onClient(client)
						.insert('null_setting')
						.values(
							Array.from({ length: 51 }, (_, index) => ({
								k: String(index + 1),
								v: index === 1 ? null : 'a',
							})),
						);
					await expect(write.execute()).rejects.toMatchObject({
						code: '22P02',
						message: `invalid input syntax for type integer: "insert into ${scope}.null_setting: SQL NULL cells were bound as text; array_nulls must be on; array length 51"`,
					});
					expect(
						(await client.query(`SELECT k FROM ${scope}.null_setting`)).rows,
					).toEqual([]);
				},
			);
		} finally {
			await query(
				`DROP FUNCTION ${scope}.concat(pg_catalog.text, pg_catalog.int4)`,
			);
		}
	});

	it('uses one prepared registry slot for the first null-position map', async () => {
		const { connection, recordings } = recordingPool('-c array_nulls=on');
		try {
			const db = createOrm({
				schema: matchSchema,
				adapter: createPgAdapter(connection, {
					schemaName: scope,
					preparedStatements: { maxStatements: 1 },
				}),
			});
			for (const position of [2, 3, 4]) {
				for (const attempt of [1, 2]) {
					const prefix = `${position}-${attempt}-`;
					await db
						.insert('null_setting')
						.values(
							Array.from({ length: 60 }, (_, index) => ({
								k: prefix + (index + 1),
								v: index + 1 === position ? null : 'a',
							})),
						)
						.execute();
					expect(
						(
							await connection.query(
								`SELECT k, v FROM ${scope}.null_setting WHERE k LIKE $1 ORDER BY split_part(k, '-', 3)::integer`,
								[`${prefix}%`],
							)
						).rows,
					).toStrictEqual(
						Array.from({ length: 60 }, (_, index) => ({
							k: prefix + (index + 1),
							v: index + 1 === position ? null : 'a',
						})),
					);
				}
			}
			const sends = recordings.filter(({ sql }) =>
				sql.startsWith('INSERT INTO '),
			);
			expect(sends.map(({ name }) => name)).toEqual([
				undefined,
				expect.stringMatching(/\S/),
				undefined,
				undefined,
				undefined,
				undefined,
			]);
			expect(sends.map(({ sql }) => sql)).toEqual([
				sends[1]?.sql,
				sends[1]?.sql,
				sends[3]?.sql,
				sends[3]?.sql,
				sends[5]?.sql,
				sends[5]?.sql,
			]);
			expect(new Set(sends.map(({ sql }) => sql)).size).toBe(3);
			expect(
				(
					await connection.query(
						'SELECT statement FROM pg_catalog.pg_prepared_statements WHERE name = $1',
						[sends[1]?.name],
					)
				).rows,
			).toStrictEqual([{ statement: sends[1]?.sql }]);
		} finally {
			await connection.end();
		}
	});

	it.each([
		['off', 'force_generic_plan'],
		['off', 'force_custom_plan'],
		['on', 'force_generic_plan'],
		['on', 'force_custom_plan'],
	] as const)(
		'uses the same connection for the batch guard with array_nulls=%s and %s',
		async (setting, plan) => {
			const { connection, recordings } = recordingPool(
				`-c array_nulls=${setting} -c plan_cache_mode=${plan}`,
				true,
			);
			try {
				const client = await connection.connect();
				try {
					const db = createOrm({
						schema: matchSchema,
						adapter: createPgAdapter(client, {
							schemaName: scope,
							borrowedClient: true,
							preparedStatements: true,
						}),
					});
					const pid = () =>
						client
							.query('SELECT pg_backend_pid() AS pid')
							.then(({ rows }) => rows);
					const beforePid = await pid();
					const input = ['a', null, undefined, 'NULL'] as const;
					const labels = ['a', null, null, 'NULL'] as const;
					for (const attempt of [1, 2]) {
						const keys = Array.from(
							{ length: 60 },
							(_, index) => `${attempt}-${String(index + 1).padStart(2, '0')}`,
						);
						const write = db
							.insert('null_setting')
							.values(keys.map((k, index) => ({ k, v: input[index % 4] })));
						if (setting === 'off') {
							await expect(write.execute()).rejects.toMatchObject({
								code: '22P02',
								message: `invalid input syntax for type integer: "insert into ${scope}.null_setting: SQL NULL cells were bound as text; array_nulls must be on; array length 60"`,
							});
						} else {
							await write.execute();
						}
						expect(
							(
								await client.query(
									`SELECT k, v FROM ${scope}.null_setting WHERE k LIKE $1 ORDER BY k`,
									[`${attempt}-%`],
								)
							).rows,
						).toEqual(
							setting === 'off'
								? []
								: keys.map((k, index) => ({ k, v: labels[index % 4] })),
						);
						await expect(
							db
								.from(
									db.batchValues(
										[
											[1, 2],
											['a', null],
										],
										['id', 'label'],
										['int4', 'text'],
									),
								)
								.limit(0)
								.all(),
						).resolves.toEqual([]);
					}
					const writes = recordings.filter(({ sql }) =>
						sql.startsWith('INSERT INTO '),
					);
					const reads = recordings.filter(({ sql }) =>
						sql.includes(' AS batch LIMIT 0'),
					);
					const guardedRead =
						"SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS label WHERE CASE WHEN NOT ((CAST($2 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS batch LIMIT 0";
					const readParameters = [
						[1, 2],
						['a', null],
					];
					expect(
						reads.map(({ sql, parameters }) => [sql, parameters]),
					).toStrictEqual([
						[guardedRead, readParameters],
						[guardedRead, readParameters],
					]);
					expect(writes.map(({ name }) => name)).toEqual([
						undefined,
						expect.stringMatching(/\S/),
					]);
					expect(reads.map(({ name }) => name)).toEqual([
						undefined,
						expect.stringMatching(/\S/),
					]);
					expect(
						(
							await client.query(
								'SELECT statement FROM pg_catalog.pg_prepared_statements WHERE name = $1',
								[reads[1]?.name],
							)
						).rows,
					).toStrictEqual([{ statement: reads[1]?.sql }]);
					if (setting === 'on') {
						expect(
							(
								await client.query(
									'SELECT generic_plans, custom_plans FROM pg_catalog.pg_prepared_statements WHERE name = $1',
									[writes[1]?.name],
								)
							).rows,
						).toEqual([
							plan === 'force_generic_plan'
								? { generic_plans: '1', custom_plans: '0' }
								: { generic_plans: '0', custom_plans: '1' },
						]);
					}
					expect(await pid()).toEqual(beforePid);
					expect((await client.query('SHOW plan_cache_mode')).rows).toEqual([
						{ plan_cache_mode: plan },
					]);
				} finally {
					client.release();
				}
			} finally {
				await connection.end();
			}
		},
	);

	it('sends one statement on the pool connection', async () => {
		const { connection, recordings } = recordingPool('-c array_nulls=on');
		try {
			const b = makeMatchOrm(connection)
				.insert('null_setting')
				.values([
					{ k: 'a', n: null },
					{ k: 'b', n: 9 },
				])
				.returning(['k', 'n'], enabled);
			const { sql, params: parameters } = b.dump();
			expect(parameters).toEqual([
				['a', 'b'],
				[9],
				[2],
				'"insert_match_input"."null_setting"',
				'id',
			]);
			await expect(b.execute()).resolves.toStrictEqual([
				{ k: 'a', n: null },
				{ k: 'b', n: 9 },
			]);
			expect(recordings).toEqual([{ sql }]);
		} finally {
			await connection.end();
		}
	});

	it('resolves withSchema and snake_case for both the target and sequence lookup', async () => {
		const db = createOrm({
			schema: matchSchema,
			adapter: createPgAdapter(pool, { dbCasing: 'snake_case' }),
		}).withSchema(scope);
		const b = db
			.insert('camelRows')
			.values([{ someValue: 'value' }])
			.returning(['rowId', 'someValue'], enabled);
		expect(b.dump().params).toEqual([
			['value'],
			'"insert_match_input"."camel_rows"',
			'row_id',
		]);
		await expect(b.execute()).resolves.toEqual([
			{ rowId: 1, someValue: 'value' },
		]);
		expect(
			await query(`SELECT row_id, some_value FROM ${scope}.camel_rows`),
		).toEqual([{ row_id: 1, some_value: 'value' }]);
	});

	it('sends no prepared name and follows a newly shadowing table', async () => {
		const a = 'match_input_path_a';
		const b = 'match_input_path_b';
		await createSchema(a);
		await createSchema(b);
		const { connection, recordings } = recordingPool(
			`-c search_path=${a},${b}`,
		);
		try {
			await query(`CREATE TABLE ${b}.t (id serial PRIMARY KEY, k text UNIQUE, n integer);
				ALTER SEQUENCE ${b}.t_id_seq RESTART WITH 101`);
			const db = createOrm({
				schema: matchSchema,
				adapter: createPgAdapter(connection, { preparedStatements: true }),
			});
			const builder = (k: string, n: number) =>
				db.insert('t').values([{ k, n }]).returning(selected, enabled);
			const first = builder('first', 10);
			const statement = first.dump().sql;
			await expect(first.execute()).resolves.toEqual([
				{ id: 101, k: 'first', n: 10 },
			]);
			await expect(builder('other', 15).execute()).resolves.toEqual([
				{ id: 102, k: 'other', n: 15 },
			]);
			const sketch = (k: string, n: number) =>
				db
					.upsert('t')
					.values([{ k, n }])
					.onConflict(['k'])
					.doNothing()
					.returning(selected, enabled);
			const upsertStatement = sketch('third', 30).dump().sql;
			await expect(sketch('third', 30).execute()).resolves.toEqual([
				{ id: 103, k: 'third', n: 30 },
			]);
			await expect(sketch('fourth', 40).execute()).resolves.toEqual([
				{ id: 104, k: 'fourth', n: 40 },
			]);
			await query(
				`CREATE TABLE ${a}.t (id serial PRIMARY KEY, k text UNIQUE, n integer)`,
			);
			await expect(builder('second', 20).execute()).resolves.toEqual([
				{ id: 1, k: 'second', n: 20 },
			]);
			await expect(sketch('fifth', 50).execute()).resolves.toEqual([
				{ id: 2, k: 'fifth', n: 50 },
			]);
			expect(recordings).toEqual([
				{ sql: statement },
				{ sql: statement },
				{ sql: upsertStatement },
				{ sql: upsertStatement },
				{ sql: statement },
				{ sql: upsertStatement },
			]);
			expect(await query(`SELECT id, k, n FROM ${a}.t ORDER BY id`)).toEqual([
				{ id: 1, k: 'second', n: 20 },
				{ id: 2, k: 'fifth', n: 50 },
			]);
			expect(await query(`SELECT id, k, n FROM ${b}.t ORDER BY id`)).toEqual([
				{ id: 101, k: 'first', n: 10 },
				{ id: 102, k: 'other', n: 15 },
				{ id: 103, k: 'third', n: 30 },
				{ id: 104, k: 'fourth', n: 40 },
			]);
		} finally {
			await connection.end();
			await dropSchema(a);
			await dropSchema(b);
		}
	});

	it('keeps the original sequence when a statement trigger changes search_path', async () => {
		const earlier = 'match_input_trigger_a';
		const target = 'match_input_trigger_b';
		await createSchema(earlier);
		await createSchema(target);
		try {
			await query(`CREATE TABLE ${earlier}.t (id serial PRIMARY KEY, k text UNIQUE, n integer);
				CREATE TABLE ${target}.t (id serial PRIMARY KEY, k text UNIQUE, n integer);
				ALTER SEQUENCE ${target}.t_id_seq RESTART WITH 101;
				CREATE FUNCTION ${target}.switch_path() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN PERFORM pg_catalog.set_config('search_path', '${earlier},${target}', true); RETURN NULL; END $$;
				CREATE TRIGGER switch_path BEFORE INSERT ON ${target}.t FOR EACH STATEMENT EXECUTE FUNCTION ${target}.switch_path()`);
			await inSession(`-c search_path=${target},${earlier}`, async (client) => {
				const db = createOrm({
					schema: matchSchema,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				});
				await expect(
					db
						.insert('t')
						.values({ k: 'kept', n: 1 })
						.returning(selected, enabled)
						.execute(),
				).resolves.toEqual([{ id: 101, k: 'kept', n: 1 }]);
				expect(
					await query(`SELECT last_value, is_called FROM ${earlier}.t_id_seq`),
				).toStrictEqual([{ last_value: '1', is_called: false }]);
				expect(
					await query(`SELECT last_value, is_called FROM ${target}.t_id_seq`),
				).toStrictEqual([{ last_value: '101', is_called: true }]);
				await expect(
					db
						.upsert('t')
						.values({ k: 'second', n: 2 })
						.onConflict(['k'])
						.doNothing()
						.returning(selected, enabled)
						.execute(),
				).resolves.toStrictEqual([{ id: 102, k: 'second', n: 2 }]);
			});
			expect(await query(`SELECT id,k,n FROM ${target}.t ORDER BY id`)).toEqual(
				[
					{ id: 101, k: 'kept', n: 1 },
					{ id: 102, k: 'second', n: 2 },
				],
			);
			expect(await query(`SELECT id FROM ${earlier}.t`)).toEqual([]);
			expect(
				await query(`SELECT last_value, is_called FROM ${earlier}.t_id_seq`),
			).toEqual([{ last_value: '1', is_called: false }]);
			expect(
				await query(`SELECT last_value, is_called FROM ${target}.t_id_seq`),
			).toEqual([{ last_value: '102', is_called: true }]);
		} finally {
			await dropSchema(earlier);
			await dropSchema(target);
		}
	});

	it('aligns the values and row count written by beforeMutation', async () => {
		const db = makeMatchOrm(
			pool,
			createHookManager().beforeMutation(<T>(ctx: MutationHookContext<T>) => ({
				...ctx,
				data: [
					{ k: 'rewritten', n: 15 },
					{ k: 'k2', n: 1 },
					{ k: 'added', n: 21 },
				] as T[],
			})),
		);
		const result = await db
			.insert('t')
			.values([
				{ k: 'k3', n: 0 },
				{ k: 'k2', n: 1 },
			])
			.returning(selected, enabled)
			.execute();
		expect(result.map(({ k, n }) => ({ k, n }))).toEqual([
			{ k: 'rewritten', n: 15 },
			{ k: 'k2', n: 1 },
			{ k: 'added', n: 21 },
		]);
		expect(await readBack('t', result)).toEqual(result);
	});

	it('refuses a generated key set by beforeMutation before issuing SQL', async () => {
		const { connection, recordings } = recordingPool();
		try {
			const db = makeMatchOrm(
				connection,
				createHookManager().beforeMutation(
					<T>(ctx: MutationHookContext<T>) => ({
						...ctx,
						data: [{ id: 42, k: 'k3', n: 0 }] as T[],
					}),
				),
			);
			await expect(
				db
					.insert('t')
					.values([{ k: 'k3', n: 0 }])
					.returning(selected, enabled)
					.execute(),
			).rejects.toThrow(
				"Invalid insert: returning({ matchInput }) cannot be used when the rows set the key column 'id'; leave it to the sequence",
			);
			expect(recordings).toEqual([]);
		} finally {
			await connection.end();
		}
	});

	it.each([undefined, null])(
		'hands the aligned array to the afterMutation chain across %s',
		async (unchanged) => {
			const visits: unknown[][] = [];
			const db = makeMatchOrm(
				pool,
				createHookManager()
					.afterMutation((_ctx, result) => {
						visits.push([...result]);
						return result.map((row) =>
							row === null ? row : Object.assign({}, row, { hooked: 2 }),
						);
					})
					.afterMutation((_ctx, result) => {
						visits.push([...result]);
						// JavaScript hooks can return null even though the TS signature uses undefined.
						return unchanged as undefined;
					})
					.afterMutation((_ctx, result) => {
						visits.push([...result]);
						return [...result].reverse();
					}),
			);
			await query(`INSERT INTO ${scope}.t (id, k, n) VALUES (100, 'k2', 99)`);
			const result = await skip(inputs, db).execute();
			const [k3, k1] = await query(
				`SELECT id, k, n FROM ${scope}.t WHERE k <> 'k2' ORDER BY k DESC`,
			);
			expect(visits).toEqual([
				[{ id: k3.id, k: 'k3', n: 0 }, null, { id: k1.id, k: 'k1', n: 2 }],
				[{ id: k1.id, k: 'k1', n: 2 }, null, { id: k3.id, k: 'k3', n: 0 }],
				[{ id: k1.id, k: 'k1', n: 2 }, null, { id: k3.id, k: 'k3', n: 0 }],
			]);
			expect(result).toStrictEqual([
				{ id: k1.id, k: 'k1', n: 2, hooked: 2 },
				null,
				{ id: k3.id, k: 'k3', n: 0, hooked: 2 },
			]);
		},
	);
});

describe('ADR 0011 delivery 4: mutation values on PostgreSQL', () => {
	let orm: ReturnType<typeof makeOrm>;
	const query = async (text: string) =>
		(await (await getTestPool()).query(text)).rows;
	const insert = (table: 'posts' | 'ev2' | 'nt' | 'bx', values: Rows) =>
		orm
			.insert(table)
			.values(values as never)
			.execute();

	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		const pool = await getTestPool();
		const s = sql.ref(SCHEMA);
		await sql`
			CREATE TABLE ${s}.posts (
				id int4 PRIMARY KEY, title text, score int4, meta jsonb,
				created timestamptz, data bytea, tags int4[]
			)
		`.execute(pool);
		await sql`CREATE TABLE ${s}.ev2 (id int4 PRIMARY KEY, ts timestamp, j json, j2 json)`.execute(
			pool,
		);
		await sql`CREATE DOMAIN ${s}.jd_payload AS jsonb`.execute(pool);
		await sql`CREATE TABLE ${s}.jd (id int4 PRIMARY KEY, dom ${s}.jd_payload, arr jsonb[], arr2 json[])`.execute(
			pool,
		);
		await sql`CREATE TABLE ${s}.nt (id int4 PRIMARY KEY, n integer)`.execute(
			pool,
		);
		await sql`CREATE TABLE ${s}.bx (id int4 PRIMARY KEY, b box)`.execute(pool);
		await sql`CREATE TABLE ${s}.src3 (id int4 PRIMARY KEY, title text, score int4)`.execute(
			pool,
		);
		await sql`CREATE TABLE ${s}.archive3 (id int4 PRIMARY KEY, title text, score int4)`.execute(
			pool,
		);
		orm = makeOrm(pool);
	});

	beforeEach(async () => {
		await query(
			`TRUNCATE ${SCHEMA}.posts, ${SCHEMA}.ev2, ${SCHEMA}.nt, ${SCHEMA}.bx, ${SCHEMA}.src3, ${SCHEMA}.archive3`,
		);
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	it('uses params to inspect and replay a fluent mutation dump (#1090)', async () => {
		await insert('posts', [{ id: 7, score: 11 }]);
		const read = orm.select('posts').columns(['id']).where(eq('id', 7));
		const dump = orm
			.update('posts')
			.set({ score: 19 })
			.where(eq('id', 7))
			.returning(['score'])
			.dump();

		expect(read.dump().params).toEqual([7]);
		expect(dump).toMatchObject({
			sql: 'UPDATE mutation_value_leaves_e2e.posts SET score = $1 WHERE posts.id = $2 RETURNING posts.score AS score',
			params: [19, 7],
		});
		expect(dump).not.toHaveProperty('parameters');
		expect(await query(`SELECT score FROM ${SCHEMA}.posts`)).toEqual([
			{ score: 11 },
		]);
		const replay = await (await getTestPool()).query(dump.sql, [
			...dump.params,
		]);
		expect(replay.rows).toEqual([{ score: 19 }]);
	});

	it('uses params on a single NQL mutation dump (#1090)', async () => {
		await insert('posts', [{ id: 7, score: 11 }]);
		const write = orm.nql`update posts set score = ${21} where id = ${7} | select score`;
		const dump = write.dump();

		expect(dump).toMatchObject({
			sql: 'UPDATE mutation_value_leaves_e2e.posts SET score = $1 WHERE posts.id = $2 RETURNING posts.score AS score',
			params: [21, 7],
		});
		expect(dump).not.toHaveProperty('parameters');
		expect(await query(`SELECT score FROM ${SCHEMA}.posts`)).toEqual([
			{ score: 11 },
		]);
		expect(await write.all()).toEqual([{ score: 21 }]);
	});

	it('uses params on the final mutation of an NQL sequence dump (#1090)', async () => {
		const write = orm.nql`insert into posts set id = ${8}, score = ${23} | select id | bind added
update posts set score = ${25} where id in (added) | select score`;
		const dump = write.dump();

		expect(dump).toMatchObject({
			params: [25],
			sequence: [
				{ kind: 'mutation', bindName: 'added', params: [8, 23] },
				{ kind: 'mutation', params: [25] },
			],
		});
		expect(dump).not.toHaveProperty('parameters');
		expect(await query(`SELECT id FROM ${SCHEMA}.posts`)).toEqual([]);
		expect(await write.all()).toEqual([{ score: 25 }]);
		expect(await query(`SELECT id, score FROM ${SCHEMA}.posts`)).toEqual([
			{ id: 8, score: 25 },
		]);
	});

	it.each([
		['toJSON', 'method'],
		['toPostgres', 'method'],
		['toJSON', 'accessor'],
		['toPostgres', 'accessor'],
	] as const)(
		'refuses a surviving edit the original serializer cannot observe: %s %s',
		async (method, descriptor) => {
			const client = await (await getTestPool()).connect();
			const sent = vi.spyOn(client, 'query');
			try {
				const serializer = vi.fn(function (this: { payload: number }) {
					return method === 'toPostgres'
						? JSON.stringify({ payload: this.payload })
						: { payload: this.payload };
				});
				const getter = vi.fn(() => 'not a serializer');
				const source = { payload: 1 };
				if (descriptor === 'accessor')
					Object.defineProperty(source, method, { get: getter });
				else Object.defineProperty(source, method, { value: serializer });
				const hooks = createHookManager().beforeMutation((context) => {
					(context.data as { meta: { payload: number } }).meta.payload = 42;
				});
				const hooked = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						model: db.model,
						schemaName: SCHEMA,
					}),
					hooks,
				});

				await expect(
					hooked.insert('posts').values({ id: 1, meta: source }).execute(),
				).rejects.toThrow("column 'meta' has a hook-local edit");

				expect(source.payload).toBe(1);
				expect(serializer).not.toHaveBeenCalled();
				expect(getter).not.toHaveBeenCalled();
				expect(sent).not.toHaveBeenCalled();
				expect(
					await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
				).toEqual([]);
			} finally {
				sent.mockRestore();
				client.release();
			}
		},
	);

	it.each([
		['toJSON', 'toJSON'],
		['toPostgres', 'toPostgres'],
		['toJSON', 'toPostgres'],
	] as const)(
		'lets a later hook replace an edited custom-serialized document from %s to %s',
		async (sourceMethod, replacementMethod) => {
			const abandoned = vi.fn(function (this: { payload: number }) {
				const value = { payload: this.payload };
				return sourceMethod === 'toPostgres' ? JSON.stringify(value) : value;
			});
			const source = Object.defineProperty({ payload: 1 }, sourceMethod, {
				value: abandoned,
			});
			const serialize = vi.fn(function (this: { payload: number }) {
				const data = { replacement: this.payload === 7 };
				return replacementMethod === 'toJSON' ? data : JSON.stringify(data);
			});
			const replacement = Object.defineProperty(
				{ payload: 7 },
				replacementMethod,
				{
					value: serialize,
				},
			);
			const observed = vi.fn();
			const hooks = createHookManager()
				.beforeMutation((context) => {
					(context.data as { meta: { payload: number } }).meta.payload = 42;
				})
				.beforeMutation(<T>(context: MutationHookContext<T>) => {
					observed(
						(context.data as { meta: { payload: number } }).meta.payload,
					);
					return {
						...context,
						data: { id: 1, meta: replacement } as T,
					};
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
			});

			await hooked.insert('posts').values({ id: 1, meta: source }).execute();

			expect(observed).toHaveBeenCalledExactlyOnceWith(42);
			expect(source.payload).toBe(1);
			expect(abandoned).not.toHaveBeenCalled();
			expect(serialize).toHaveBeenCalledOnce();
			expect(serialize.mock.contexts[0] === replacement).toBe(true);
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([{ meta: { replacement: true } }]);
		},
	);

	it('recognizes genuine writes from a separately loaded brand registry', async () => {
		const temporary = await mkdtemp(join(tmpdir(), 'dbsp-cross-copy-'));
		const modules = join(temporary, 'node_modules');
		const scope = join(modules, '@dbsp');
		const root = (name: string) =>
			dirname(dirname(fileURLToPath(import.meta.resolve(`@dbsp/${name}`))));
		try {
			await mkdir(scope, { recursive: true });
			for (const name of ['types', 'core']) {
				const target = join(scope, name);
				await mkdir(target);
				await cp(join(root(name), 'dist'), join(target, 'dist'), {
					recursive: true,
				});
				await cp(
					join(root(name), 'package.json'),
					join(target, 'package.json'),
				);
			}
			await symlink(root('nql'), join(scope, 'nql'), 'junction');
			await symlink(
				join(root('core'), 'node_modules', 'valibot'),
				join(modules, 'valibot'),
				'junction',
			);
			const foreign: typeof import('@dbsp/core') = await import(
				pathToFileURL(join(scope, 'core', 'dist', 'index.js')).href
			);
			const foreignMarks: typeof import('@dbsp/types/internal') = await import(
				pathToFileURL(join(scope, 'types', 'dist', 'internal.js')).href
			);
			const localMarks = await import('@dbsp/types/internal');
			expect(foreignMarks.issueValue).not.toBe(localMarks.issueValue);
			const foreignSchema = foreign.schema(db.definition, undefined, {
				defaultFilters: { src3: foreign.eq('id', 2) },
			});
			const foreignOrm = foreign.createOrm({
				schema: foreignSchema,
				adapter: createPgAdapter(await getTestPool(), {
					model: foreignSchema.model,
					schemaName: SCHEMA,
				}),
			});
			await orm
				.insert('src3')
				.values([
					{ id: 1, title: 'without filter' },
					{ id: 2, title: 'filtered' },
				])
				.execute();
			const select = foreignOrm.select('src3').columns(['title']);
			for (const skip of [false, true]) {
				const right = foreignOrm.select('src3').columns(['id']);
				const statement = orm
					.select('src3')
					.columns(['id'])
					.where(eq('id', 1))
					.unionAll(skip ? right.withoutDefaultFilters() : right);
				const expectedSql = `SELECT src3.id FROM ${SCHEMA}.src3 WHERE src3.id = $1 UNION ALL SELECT src3.id FROM ${SCHEMA}.src3`;
				const dump = statement.dump();
				expect(dump.sql).toBe(
					skip ? expectedSql : `${expectedSql} WHERE src3.id = $2`,
				);
				expect(dump.params).toEqual(skip ? [1] : [1, 2]);
				const ids = (await statement.all()).map(({ id }) => id).sort();
				expect(ids).toEqual(skip ? [1, 1, 2] : [1, 2]);
			}
			const subquery = foreign
				.subquery('src3')
				.select('title')
				.where(foreign.eq('id', foreign.outerRef('id')));
			const inserted = orm.insert('posts').values([
				{ id: 1, title: foreign.param('explicit') },
				{ id: 2, title: select },
				{
					id: 3,
					title: select.withoutDefaultFilters().where(foreign.eq('id', 1)),
				},
			]);
			const insertedDump = inserted.dump();
			expect(insertedDump.sql).toBe(
				`INSERT INTO ${SCHEMA}.posts (id, title) VALUES ($1, $2), ($3, (SELECT src3.title FROM ${SCHEMA}.src3 WHERE src3.id = $4)), ($5, (SELECT src3.title FROM ${SCHEMA}.src3 WHERE src3.id = $6))`,
			);
			expect(insertedDump.params).toEqual([1, 'explicit', 2, 2, 3, 1]);
			await inserted.execute();
			expect(
				await query(`SELECT id, title FROM ${SCHEMA}.posts ORDER BY id`),
			).toEqual([
				{ id: 1, title: 'explicit' },
				{ id: 2, title: 'filtered' },
				{ id: 3, title: 'without filter' },
			]);
			for (const [id, title] of [
				[1, subquery.build()],
				[2, subquery],
			] as const) {
				const write = orm
					.update('posts')
					.set({ title: title as never })
					.where(eq('id', id));
				const dump = write.dump();
				expect(dump.sql).toBe(
					`UPDATE ${SCHEMA}.posts SET title = (SELECT src3.title FROM ${SCHEMA}.src3 WHERE src3.id = posts.id) WHERE posts.id = $1`,
				);
				expect(dump.params).toEqual([id]);
				await write.execute();
			}
			expect(
				await query(`SELECT id, title FROM ${SCHEMA}.posts ORDER BY id`),
			).toEqual([
				{ id: 1, title: 'without filter' },
				{ id: 2, title: 'filtered' },
				{ id: 3, title: 'without filter' },
			]);
			expect(() =>
				orm.insert('posts').values({
					id: 4,
					title: foreign.caseWhen(
						foreign.eq('id', 2),
						foreign.literal('unfinished'),
					) as never,
				}),
			).toThrow('caseWhen() is unfinished');
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	});

	it('binds SQL-looking document data with an own prototype key', async () => {
		const input = JSON.parse(
			'{"kind":"param","value":"lower(posts.title)","__proto__":{"kept":true}}',
		);
		const expected = {
			kind: 'param',
			value: 'lower(posts.title)',
			['__proto__']: { kept: true },
		};
		const write = orm.insert('posts').values({ id: 1, meta: input });
		const { sql, params: parameters } = write.dump();
		expect(sql).toBe(`INSERT INTO ${SCHEMA}.posts (id, meta) VALUES ($1, $2)`);
		expect(parameters).toStrictEqual([1, expected]);
		await write.execute();
		expect(
			await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
		).toStrictEqual([{ meta: expected }]);
	});

	it.each(['columns', 'values'] as const)(
		'selects %s transport from the first accepted getter value',
		async (transport) => {
			const client = await (await getTestPool()).connect();
			const sent = vi.spyOn(client, 'query');
			try {
				await client.query('SET array_nulls=off');
				const document =
					transport === 'columns'
						? { captured: true }
						: { kind: 'param', value: { captured: true } };
				const next =
					transport === 'columns'
						? { kind: 'param', value: { lost: true } }
						: { lost: true };
				const read = vi
					.fn()
					.mockImplementationOnce(function (this: { id: number }) {
						return this.id === 1 ? document : { wrongReceiver: true };
					})
					.mockReturnValue(next);
				const beforeTransport = vi.fn();
				const hooks = createHookManager().beforeMutation(({ data }) => {
					beforeTransport(read.mock.calls.length);
					(data as { id: number }[])[0]!.id = 1;
				});
				const hooked = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						model: db.model,
						schemaName: SCHEMA,
					}),
					hooks,
				});
				const batch = [
					{
						id: 0,
						get meta() {
							return read.call(this);
						},
					},
					...Array.from({ length: 50 }, (_, index) => ({
						id: index + 2,
						meta: { kept: true },
					})),
				];
				const write = hooked.insert('posts').values(batch);
				const afterConstruction = read.mock.calls.length;
				await write.execute();

				expect(afterConstruction).toBe(0);
				expect(beforeTransport).toHaveBeenCalledExactlyOnceWith(0);
				expect(read).toHaveBeenCalledOnce();
				const submitted = statementCalls(sent.mock.calls)
					.filter(
						([statement]) =>
							typeof statement === 'string' && statement.startsWith('INSERT'),
					)
					.map(([statement, values]) => [
						statement,
						JSON.parse(JSON.stringify(values)),
					]);
				const ids = Array.from({ length: 51 }, (_, index) => index + 1);
				const prefix = `INSERT INTO ${SCHEMA}.posts (id, meta)`;
				if (transport === 'columns') {
					expect(submitted).toEqual([
						[
							`${prefix} SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta`,
							[ids, [document, ...Array(50).fill({ kept: true })]],
						],
					]);
				} else {
					const placeholders = ids
						.map((id) => `($${2 * id - 1}, $${2 * id})`)
						.join(', ');
					expect(submitted).toEqual([
						[
							`${prefix} VALUES ${placeholders}`,
							[
								1,
								document,
								...ids.slice(1).flatMap((id) => [id, { kept: true }]),
							],
						],
					]);
				}
				expect(
					await query(`SELECT id, meta FROM ${SCHEMA}.posts ORDER BY id`),
				).toEqual([
					{ id: 1, meta: document },
					...ids.slice(1).map((id) => ({ id, meta: { kept: true } })),
				]);
			} finally {
				sent.mockRestore();
				await client.query('RESET array_nulls');
				client.release();
			}
		},
	);

	it('keeps library capture separate from reads inside an application hook', async () => {
		const readers: object[] = [];
		const source = {
			get payload() {
				return readers.push(this);
			},
		};
		const before = vi.fn();
		const after = vi.fn();
		const observed = vi.fn();
		const hooks = createHookManager()
			.beforeMutation(() => {
				before(source.payload);
			})
			.observeAfterMutation(({ data }) => {
				after(data);
			})
			.observeAfterMutation(({ data }) => {
				const document = (data as { meta: { payload: number } }).meta;
				observed(document);
				document.payload = 99;
			});
		const hooked = createOrm({
			schema: db,
			adapter: createPgAdapter(await getTestPool(), {
				model: db.model,
				schemaName: SCHEMA,
			}),
			hooks,
		});

		await hooked.insert('posts').values({ id: 1, meta: source }).execute();

		expect(before).toHaveBeenCalledExactlyOnceWith(1);
		expect(readers).toHaveLength(2);
		expect(readers.every((receiver) => receiver === source)).toBe(true);
		expect(after).toHaveBeenCalledExactlyOnceWith({
			id: 1,
			meta: { payload: 2 },
		});
		expect(observed).toHaveBeenCalledExactlyOnceWith({ payload: 99 });
		expect(observed.mock.calls[0]?.[0]).not.toBe(after.mock.calls[0]?.[0].meta);
		expect(
			await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
		).toEqual([{ meta: { payload: 2 } }]);
	});

	it.each(['factory parameter', 'conflict assignment'] as const)(
		'reports the stored capture to an observer for a %s',
		async (position) => {
			const getter = vi.fn().mockReturnValueOnce(1).mockReturnValue(2);
			const event = vi.fn();
			const source = {
				get payload() {
					return getter();
				},
			};
			const hooks = createHookManager().observeAfterMutation((context) => {
				const { intent } = context;
				if (intent.type === 'upsert' && intent.action.type === 'doUpdate')
					event(intent.action.set?.meta);
				if (intent.type === 'insert') event(context.data);
			});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
			});
			if (position === 'factory parameter') {
				await hooked
					.insert('posts')
					.values({ id: 1, meta: param(source) })
					.execute();
				expect(event).toHaveBeenCalledExactlyOnceWith({
					id: 1,
					meta: { intent: { kind: 'param', value: { payload: 1 } } },
				});
			} else {
				await query(
					`INSERT INTO ${SCHEMA}.posts (id, meta) VALUES (1, 'null')`,
				);
				await hooked
					.upsert('posts')
					.values({ id: 1 })
					.onConflict(['id'])
					.doUpdate({
						get meta() {
							return { payload: getter() };
						},
					})
					.execute();
				expect(event).toHaveBeenCalledExactlyOnceWith({ payload: 1 });
			}
			expect(getter).toHaveBeenCalledOnce();
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([{ meta: { payload: 1 } }]);
		},
	);

	it('gives each hook its own descriptor copy and calls its getter on that copy', async () => {
		const visited: object[] = [];
		const getter = vi.fn(function (this: object) {
			return this === source ? 1 : 2;
		});
		const source = Object.defineProperty({}, 'payload', {
			enumerable: true,
			get: getter,
		}) as { payload: number };
		const observe = (context: MutationHookContext): undefined => {
			const { meta } = context.data as { meta: typeof source };
			expect(getter).toHaveBeenCalledTimes(visited.length);
			expect(meta.payload).toBe(2);
			visited.push(meta);
			return undefined;
		};
		const hooks = createHookManager()
			.beforeMutation(observe)
			.beforeMutation(observe);
		const hooked = createOrm({
			schema: db,
			adapter: createPgAdapter(await getTestPool(), {
				model: db.model,
				schemaName: SCHEMA,
			}),
			hooks,
		});
		await hooked.insert('posts').values({ id: 1, meta: source }).execute();
		expect(visited).toHaveLength(2);
		expect(visited[0] === visited[1]).toBe(false);
		expect(visited.every((doc) => doc !== source)).toBe(true);
		expect(
			getter.mock.contexts.map(
				(receiver, index) => receiver === [...visited, source][index],
			),
		).toEqual([true, true, true]);
		expect(
			await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
		).toEqual([{ meta: { payload: 1 } }]);
	});

	it('runs a document setter on the hook-local copy and writes its sibling edit', async () => {
		const setter = vi.fn(function (this: { payload: number }, value: number) {
			this.payload = value;
		});
		const source = Object.defineProperty({ payload: 1 }, 'requested', {
			set: setter,
		}) as { payload: number; requested: number };
		const candidate = vi.fn();
		const hooks = createHookManager().beforeMutation(({ data }) => {
			const { meta } = data as { meta: typeof source };
			candidate(meta);
			meta.requested = 42;
		});
		const writer = createOrm({
			schema: db,
			adapter: createPgAdapter(await getTestPool(), {
				model: db.model,
				schemaName: SCHEMA,
			}),
			hooks,
		});
		await writer.insert('posts').values({ id: 1, meta: source }).execute();
		expect(setter).toHaveBeenCalledExactlyOnceWith(42);
		expect(setter.mock.contexts[0]).toBe(candidate.mock.calls[0]?.[0]);
		expect(setter.mock.contexts[0]).not.toBe(source);
		expect(source.payload).toBe(1);
		expect(
			await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
		).toEqual([{ meta: { payload: 42 } }]);
	});

	it('rolls back a descriptor edit by a failed hook before capturing the original getter', async () => {
		const getter = vi.fn(() => 1);
		const source = Object.defineProperty({}, 'payload', {
			enumerable: true,
			configurable: true,
			get: getter,
		});
		const visited = vi.fn();
		const onHookError = vi.fn(() => 'continue' as const);
		const hooks = createHookManager()
			.beforeMutation((context) => {
				const { meta } = context.data as { meta: object };
				Object.defineProperty(meta, 'payload', { value: 42 });
				throw new Error('continued descriptor edit');
			})
			.beforeMutation((context) => {
				const { meta } = context.data as { meta: object };
				visited(
					Object.getOwnPropertyDescriptor(meta, 'payload')?.get,
					getter.mock.calls.length,
				);
			});
		const hooked = createOrm({
			schema: db,
			adapter: createPgAdapter(await getTestPool(), {
				model: db.model,
				schemaName: SCHEMA,
			}),
			hooks,
			onHookError,
		});
		await hooked.insert('posts').values({ id: 1, meta: source }).execute();
		expect(onHookError).toHaveBeenCalledOnce();
		expect(visited).toHaveBeenCalledExactlyOnceWith(getter, 0);
		expect(Object.getOwnPropertyDescriptor(source, 'payload')?.get).toBe(
			getter,
		);
		expect(getter).toHaveBeenCalledOnce();
		expect(
			await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
		).toEqual([{ meta: { payload: 1 } }]);
	});

	it.each([false, true])(
		'uses the accepted document getter receiver after an edit: %s',
		async (edit) => {
			const receivers: object[] = [];
			const source = {
				tag: 'initial',
				get view() {
					receivers.push(this);
					return `${this === source ? 'original' : 'copy'}:${this.tag}`;
				},
			};
			let candidate: object | undefined;
			const hooks = createHookManager().beforeMutation((context) => {
				const doc = (context.data as { meta: typeof source }).meta;
				candidate = doc;
				if (edit) doc.tag = 'edited';
			});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
			});

			await hooked.insert('posts').values({ id: 1, meta: source }).execute();

			expect(candidate === source).toBe(false);
			expect(receivers).toHaveLength(1);
			expect(receivers[0] === source).toBe(!edit);
			expect(source.tag).toBe('initial');
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([
				{
					meta: edit
						? { tag: 'edited', view: 'copy:edited' }
						: { tag: 'initial', view: 'original:initial' },
				},
			]);
		},
	);

	it.each(['ordinary', 'parameter shape'] as const)(
		'preserves document sharing across hook copies: %s',
		async (shape) => {
			const source =
				shape === 'ordinary'
					? { value: 'initial' }
					: { kind: 'param', value: 'initial' };
			type Row = { j: typeof source; j2: typeof source };
			const observed = vi.fn();
			const onHookError = vi.fn(() => 'continue' as const);
			const hooks = createHookManager()
				.beforeMutation((context) => {
					const { j, j2 } = context.data as Row;
					j.value = 'first';
					observed(j === j2, j2.value, source.value);
				})
				.beforeMutation((context) => {
					const { j, j2 } = context.data as Row;
					j2.value = 'discarded';
					observed(j === j2, j.value, source.value);
					throw new Error('continued edit');
				})
				.beforeMutation((context) => {
					const { j, j2 } = context.data as Row;
					observed(j === j2, j.value, source.value);
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
				onHookError,
			});

			await hooked
				.insert('ev2')
				.values({ id: 1, j: source, j2: source })
				.execute();

			expect(observed.mock.calls).toEqual([
				[true, 'first', 'initial'],
				[true, 'discarded', 'initial'],
				[true, 'first', 'initial'],
			]);
			expect(onHookError).toHaveBeenCalledOnce();
			expect(source.value).toBe('initial');
			const expected =
				shape === 'ordinary'
					? { value: 'first' }
					: { kind: 'param', value: 'first' };
			expect(
				await query(`SELECT j, j2 FROM ${SCHEMA}.ev2 WHERE id = 1`),
			).toEqual([{ j: expected, j2: expected }]);
		},
	);

	it.each(['array', 'document'] as const)(
		'serializes the shared NQL upsert slot once on the original instance: %s',
		async (shape) => {
			const reads: ('serializer' | 'library')[] = [];
			let insideSerializer = false;
			const source = shape === 'array' ? [0] : { payload: 0 };
			const read = () =>
				reads.push(insideSerializer ? 'serializer' : 'library');
			const toJSON = vi.fn(function (this: typeof source) {
				expect(this).toBe(source);
				insideSerializer = true;
				try {
					return Array.isArray(this) ? [this[0]] : { payload: this.payload };
				} finally {
					insideSerializer = false;
				}
			});
			Object.defineProperties(source, {
				[shape === 'array' ? '0' : 'payload']: { get: read },
				toJSON: { value: toJSON },
			});
			await query(`INSERT INTO ${SCHEMA}.posts (id, meta) VALUES (1, 'null')`);
			const client = await (await getTestPool()).connect();
			const sent = vi.spyOn(client, 'query');
			try {
				const writer = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						model: db.model,
						schemaName: SCHEMA,
						borrowedClient: true,
					}),
				});
				await writer.nql`upsert into posts on id set id = ${1}, meta = ${source}`.run();
				expect(toJSON).toHaveBeenCalledOnce();
				const parameter = shape === 'array' ? '[2]' : { payload: 1 };
				expect(
					submittedWrites(
						statementCalls(sent.mock.calls),
						`INSERT INTO ${SCHEMA}.posts `,
					),
				).toEqual([
					{
						sql: `INSERT INTO ${SCHEMA}.posts (id, meta) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET id = $3, meta = $4`,
						parameters: [1, parameter, 1, parameter],
					},
				]);
			} finally {
				sent.mockRestore();
				client.release();
			}

			expect(toJSON).toHaveBeenCalledOnce();
			expect(reads).toEqual(
				shape === 'array' ? ['library', 'serializer'] : ['serializer'],
			);
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([{ meta: shape === 'array' ? [2] : { payload: 1 } }]);
		},
	);

	it('uses the original receiver and JSON key for a nested NQL array serializer', async () => {
		const source = [1];
		const serialize = vi.fn(function (this: number[], key: string) {
			return { key, item: this[0] };
		});
		Object.defineProperty(source, 'toJSON', { value: serialize });
		await orm.nql`insert into posts set id = ${1}, meta = ${[source]}`.run();
		expect(serialize).toHaveBeenCalledExactlyOnceWith('0');
		expect(serialize.mock.contexts[0] === source).toBe(true);
		expect(
			await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
		).toEqual([{ meta: [{ key: '0', item: 1 }] }]);
	});

	it('binds the value validated by initial NQL capture for repeated named parameters and a tag', async () => {
		const named = vi.fn().mockReturnValueOnce(8).mockReturnValue(10);
		const tag = vi.fn().mockReturnValueOnce(5).mockReturnValue(7);
		const list = (get: () => number) =>
			Object.defineProperty([0], '0', { get });
		const adapter = createPgAdapter(await getTestPool(), {
			model: db.model,
			schemaName: SCHEMA,
		});
		const result = compileNql(
			'insert into ev2 set id = 1, j = :input, j2 = :input',
			db.model,
			undefined,
			{ params: { input: list(named) } },
		);
		if (!result.success || !result.ast)
			throw new Error(JSON.stringify(result.errors));
		expect(named).toHaveBeenCalledOnce();
		const compiled = adapter.compile(result.ast);
		expect(compiled.sql).toBe(
			`INSERT INTO ${SCHEMA}.ev2 (id, j, j2) VALUES ($1, $2, $3)`,
		);
		expect(compiled.parameters).toEqual([1, '[8]', '[8]']);
		await adapter.execute(compiled);
		await orm.nql`insert into ev2 set id = ${2}, j = ${list(tag)}, j2 = ${null}`.run();
		expect(named).toHaveBeenCalledOnce();
		expect(tag).toHaveBeenCalledOnce();
		expect(await query(`SELECT j, j2 FROM ${SCHEMA}.ev2 ORDER BY id`)).toEqual([
			{ j: [8], j2: [8] },
			{ j: [5], j2: null },
		]);
	});

	it('binds one captured NQL hook value in both branches of a single-row upsert', async () => {
		const getter = vi
			.fn()
			.mockReturnValueOnce({ captured: true })
			.mockReturnValue({ lost: true });
		const beforeTransport = vi.fn();
		const hooks = createHookManager()
			.beforeMutation((context) => {
				Object.defineProperty(context.data, 'meta', { get: getter });
			})
			.beforeMutation(() => {
				beforeTransport(getter.mock.calls.length);
			});
		await query(`INSERT INTO ${SCHEMA}.posts (id, meta) VALUES (1, 'null')`);
		const client = await (await getTestPool()).connect();
		const sent = vi.spyOn(client, 'query');
		try {
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(client, {
					model: db.model,
					schemaName: SCHEMA,
					borrowedClient: true,
				}),
				hooks,
			});
			await hooked.nql`upsert into posts on id set id = ${1}, meta = ${{ initial: true }}`.run();
			expect(
				submittedWrites(
					statementCalls(sent.mock.calls),
					`INSERT INTO ${SCHEMA}.posts `,
				),
			).toEqual([
				{
					sql: `INSERT INTO ${SCHEMA}.posts (id, meta) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET id = $3, meta = $4`,
					parameters: [1, { captured: true }, 1, { captured: true }],
				},
			]);
		} finally {
			sent.mockRestore();
			client.release();
		}
		expect(beforeTransport).toHaveBeenCalledExactlyOnceWith(0);
		expect(getter).toHaveBeenCalledOnce();
		expect(
			await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
		).toEqual([{ meta: { captured: true } }]);
	});

	describe.each(['array proxy', 'proxy prototype'] as const)(
		'virtual NQL index through %s',
		(form) => {
			function ids(
				read = (): unknown => 42,
				traps: Pick<
					ProxyHandler<unknown[]>,
					'has' | 'getOwnPropertyDescriptor'
				> = {},
			) {
				const handler: ProxyHandler<unknown[]> = {
					...traps,
					get(target, key, receiver) {
						return key === '0' ? read() : Reflect.get(target, key, receiver);
					},
				};
				return form === 'array proxy'
					? new Proxy(Array(1), handler)
					: Object.setPrototypeOf(
							Array(1),
							new Proxy(Array.prototype, handler),
						);
			}

			it('binds each retained compilation of a changing virtual index', async () => {
				const { ast } = parseNql('posts | where id = ANY(:ids) | select id');
				if (!ast) throw new Error('Expected a parsed NQL program');
				const read = vi.fn().mockReturnValueOnce(42).mockReturnValue(87);
				const compiler = new NqlCompiler(
					{ params: { ids: ids(read) } },
					db.model,
				);
				const readsAtConstruction = read.mock.calls.length;
				const first = compiler.compile(ast);
				const readsAfterFirst = read.mock.calls.length;
				const second = compiler.compile(ast);
				const adapter = createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				});
				const firstQuery = adapter.compile(first, { model: db.model });
				const secondQuery = adapter.compile(second, { model: db.model });
				expect(firstQuery.parameters).toEqual([[42]]);
				expect(secondQuery.parameters).toEqual([[87]]);
				await orm
					.insert('posts')
					.values([{ id: 42 }, { id: 87 }])
					.execute();
				expect(await adapter.execute(firstQuery)).toEqual([{ id: 42 }]);
				expect(await adapter.execute(secondQuery)).toEqual([{ id: 87 }]);
				expect([
					readsAtConstruction,
					readsAfterFirst,
					read.mock.calls.length,
				]).toEqual([0, 1, 2]);
			});

			it('submits the first read of a changing virtual index and stores it', async () => {
				const read = vi.fn().mockReturnValueOnce(42).mockReturnValue(87);
				const client = await (await getTestPool()).connect();
				const sent = vi.spyOn(client, 'query');
				try {
					const writer = createOrm({
						schema: db,
						adapter: createPgAdapter(client, {
							model: db.model,
							schemaName: SCHEMA,
							borrowedClient: true,
						}),
					});
					const array = ids(read);
					const insert = writer.nql`insert into posts set id = ${1}, meta = ${array}`;
					expect(read).not.toHaveBeenCalled();
					await insert.run();
					expect(
						submittedWrites(
							statementCalls(sent.mock.calls),
							`INSERT INTO ${SCHEMA}.posts `,
						),
					).toEqual([
						{
							sql: `INSERT INTO ${SCHEMA}.posts (id, meta) VALUES ($1, $2)`,
							parameters: [1, '[42]'],
						},
					]);
					expect(read).toHaveBeenCalledOnce();
				} finally {
					sent.mockRestore();
					client.release();
				}
				expect(
					await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
				).toEqual([{ meta: [42] }]);
			});

			it.each(['has', 'getOwnPropertyDescriptor'] as const)(
				'ignores the virtual index %s trap and binds 42',
				async (trap) => {
					const reject = vi.fn((target: unknown[], key: PropertyKey) => {
						if (key === '0') throw new Error(`${trap} unavailable`);
						return Reflect[trap](target, key);
					});
					const read = vi.fn(() => 42);
					const array = ids(read, { [trap]: reject });
					const tagged = orm.nql`posts | where id = ANY(${array}) | select id`;
					expect(read).not.toHaveBeenCalled();
					await orm
						.insert('posts')
						.values([{ id: 42 }, { id: 87 }])
						.execute();
					expect(await tagged.all()).toEqual([{ id: 42 }]);
					expect(read).toHaveBeenCalledOnce();
					expect(reject.mock.calls.filter(([, key]) => key === '0')).toEqual(
						[],
					);
				},
			);

			it.each([
				{
					label: 'undefined',
					read: () => undefined,
					diagnostic: 'must not be undefined',
				},
				{
					label: 'NaN',
					read: () => Number.NaN,
					diagnostic: 'must be a finite number',
				},
				{
					label: 'throw',
					read: () => {
						throw new Error('index unavailable');
					},
					diagnostic: 'could not be read',
				},
			])(
				'refuses the first virtual index $label before SQL and recaptures on retry',
				async ({ read: firstRead, diagnostic }) => {
					const { ast } = parseNql('posts | where id = ANY(:ids) | select id');
					if (!ast) throw new Error('Expected a parsed NQL program');
					const read = vi
						.fn<() => unknown>(() => 42)
						.mockImplementationOnce(firstRead);
					const compiler = new NqlCompiler(
						{ params: { ids: ids(read) } },
						db.model,
					);
					expect(read).not.toHaveBeenCalled();
					expect(() => compiler.compile(ast)).toThrow(
						`Named parameter :ids[0] ${diagnostic}`,
					);
					expect(read).toHaveBeenCalledOnce();
					const adapter = createPgAdapter(await getTestPool(), {
						model: db.model,
						schemaName: SCHEMA,
					});
					expect(
						adapter.compile(compiler.compile(ast), { model: db.model })
							.parameters,
					).toEqual([[42]]);
					expect(read).toHaveBeenCalledTimes(2);

					const taggedRead = vi.fn(firstRead);
					const array = ids(taggedRead);
					const client = await (await getTestPool()).connect();
					const sent = vi.spyOn(client, 'query');
					const taggedAdapter = createPgAdapter(client, {
						model: db.model,
						schemaName: SCHEMA,
						borrowedClient: true,
					});
					const compiled = vi.spyOn(taggedAdapter, 'compile');
					try {
						const writer = createOrm({
							schema: db,
							adapter: taggedAdapter,
						});
						const predicate = writer.nql`posts | where id = ANY(${array}) | select id`;
						const insert = writer.nql`insert into posts set id = ${1}, meta = ${array}`;
						expect(taggedRead).not.toHaveBeenCalled();
						expect(() => predicate.toIntentIR()).toThrow(
							`Named parameter :__p0[0] ${diagnostic}`,
						);
						expect(() => insert.toIntentIR()).toThrow(
							`Named parameter :__p1[0] ${diagnostic}`,
						);
						await expect(insert.run()).rejects.toThrow(
							`Named parameter :__p1[0] ${diagnostic}`,
						);
						expect(taggedRead).toHaveBeenCalledTimes(3);
						expect(compiled).not.toHaveBeenCalled();
						expect(sent).not.toHaveBeenCalled();
					} finally {
						compiled.mockRestore();
						sent.mockRestore();
						client.release();
					}
					expect(
						await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
					).toEqual([]);
				},
			);

			it('binds the virtual index in a named predicate', async () => {
				const { ast } = parseNql('posts | where id = ANY(:ids) | select id');
				if (!ast) throw new Error('Expected a parsed NQL program');
				const compiler = new NqlCompiler({ params: { ids: ids() } }, db.model);
				const adapter = createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				});
				const compiled = adapter.compile(compiler.compile(ast), {
					model: db.model,
				});
				expect(compiled.sql).toBe(
					`SELECT posts.id FROM ${SCHEMA}.posts WHERE posts.id = ANY ($1)`,
				);
				expect(compiled.parameters).toEqual([[42]]);
				await orm
					.insert('posts')
					.values([{ id: 1 }, { id: 42 }])
					.execute();
				expect(await adapter.execute(compiled)).toEqual([{ id: 42 }]);
			});

			it('binds the virtual index in a tagged predicate', async () => {
				const query = orm.nql`posts | where id = ANY(${ids()}) | select id`;
				expect(query.dump()).toMatchObject({
					sql: `SELECT posts.id FROM ${SCHEMA}.posts WHERE posts.id = ANY ($1)`,
					params: [[42]],
				});
				await orm
					.insert('posts')
					.values([{ id: 1 }, { id: 42 }])
					.execute();
				expect(await query.all()).toEqual([{ id: 42 }]);
			});

			it('stores the virtual index in a tagged insert', async () => {
				const insert = orm.nql`insert into posts set id = ${1}, meta = ${ids()}`;
				expect(insert.dump()).toMatchObject({
					sql: `INSERT INTO ${SCHEMA}.posts (id, meta) VALUES ($1, $2)`,
					params: [1, '[42]'],
				});
				await insert.run();
				expect(
					await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
				).toEqual([{ meta: [42] }]);
			});
		},
	);

	it('uses the virtual indexed value when an own descriptor contains NaN', async () => {
		const { ast } = parseNql('posts | where id = ANY(:ids) | select id');
		if (!ast) throw new Error('Expected a parsed NQL program');
		const read = vi.fn(() => 42);
		const descriptor = vi.fn(Reflect.getOwnPropertyDescriptor);
		const ids = new Proxy([Number.NaN], {
			getOwnPropertyDescriptor: descriptor,
			get(target, key, receiver) {
				return key === '0' ? read() : Reflect.get(target, key, receiver);
			},
		});
		const compiler = new NqlCompiler({ params: { ids } }, db.model);
		expect(read).not.toHaveBeenCalled();
		const adapter = createPgAdapter(await getTestPool(), {
			model: db.model,
			schemaName: SCHEMA,
		});
		const compiled = adapter.compile(compiler.compile(ast), {
			model: db.model,
		});
		expect(compiled.parameters).toEqual([[42]]);
		await orm
			.insert('posts')
			.values([{ id: 42 }, { id: 87 }])
			.execute();
		expect(await adapter.execute(compiled)).toEqual([{ id: 42 }]);
		expect(read).toHaveBeenCalledOnce();
		expect(descriptor.mock.calls.filter(([, key]) => key === '0')).toEqual([]);
	});

	it('binds each successful result of a reusable NQL compiler at the adapter port', async () => {
		const parsed = parseNql('posts | where id = :id | select id');
		if (!parsed.ast) throw new Error('Expected a parsed NQL program');
		let id = 0;
		let unusedReads = 0;
		const compiler = new NqlCompiler(
			{
				params: {
					get id() {
						return ++id;
					},
					get unused() {
						return ++unusedReads === 1 ? Number.NaN : 0;
					},
				},
			},
			db.model,
		);
		const adapter = createPgAdapter(await getTestPool(), {
			model: db.model,
			schemaName: SCHEMA,
		});
		await orm
			.insert('posts')
			.values([{ id: 2 }, { id: 3 }])
			.execute();
		expect(() => compiler.compile(parsed.ast!)).toThrow(
			'Named parameter :unused must be a finite number',
		);
		expect(unusedReads).toBe(1);
		for (const expected of [2, 3]) {
			const query = adapter.compile(compiler.compile(parsed.ast), {
				model: db.model,
			});
			expect(unusedReads).toBe(expected);
			expect(query.sql).toBe(
				`SELECT posts.id FROM ${SCHEMA}.posts WHERE posts.id = $1`,
			);
			expect(query.parameters).toEqual([expected]);
			const result = await adapter.execute(query);
			expect(result).toEqual([{ id: expected }]);
		}
	});

	it.each([false, true])(
		'persists or rolls back an incoming NQL parameter edit on continue: %s',
		async (fail) => {
			const next = vi.fn();
			const continueError = vi.fn(() => 'continue' as const);
			const hooks = createHookManager()
				.beforeMutation((context) => {
					const { meta } = context.data as { meta: { value: object } };
					meta.value = { edited: true };
					if (fail) throw new Error('continued edit');
				})
				.beforeMutation((context) => {
					const { meta } = context.data as { meta: { value: object } };
					next(meta.value);
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
				onHookError: continueError,
			});
			await hooked.nql`insert into posts set id = ${1}, meta = ${{ original: true }}`.run();
			const expected = fail ? { original: true } : { edited: true };
			expect(continueError).toHaveBeenCalledTimes(fail ? 1 : 0);
			expect(next).toHaveBeenCalledExactlyOnceWith(expected);
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([{ meta: expected }]);
		},
	);

	it.each([false, true])(
		'passes a mutable issued parameter cell from a frozen NQL hook row: %s',
		async (frozen) => {
			const observed = vi.fn();
			const edited = vi.fn();
			const binds = vi.fn();
			const deliberateError = new Error('continued edit');
			const continued = vi.fn((_error: Error) => 'continue' as const);
			const compiler = createPgCompileOnlyAdapter({ model: db.model });
			const hooks = createHookManager()
				.beforeMutation(<T>(context: MutationHookContext<T>) => {
					const data = { id: 1, meta: param({ first: true }) };
					return {
						...context,
						data: (frozen ? Object.freeze(data) : data) as T,
					};
				})
				.beforeMutation((context) => {
					const cell = (context.data as { meta: { value: unknown } }).meta;
					observed(cell.value);
					binds(
						compiler.compileInsert({
							type: 'insert',
							table: 'posts',
							values: [{ id: 1, meta: cell }],
						}).parameters,
					);
					cell.value = { discarded: true };
					edited(cell.value);
					throw deliberateError;
				})
				.beforeMutation((context) => {
					const cell = (context.data as { meta: { value: unknown } }).meta;
					observed(cell.value);
					cell.value = { committed: true };
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
				onHookError: continued,
			});

			await hooked.nql`insert into posts set id = ${1}, meta = ${{ initial: true }}`.run();

			expect(observed.mock.calls).toEqual([
				[{ first: true }],
				[{ first: true }],
			]);
			expect(continued).toHaveBeenCalledOnce();
			expect(continued.mock.calls[0]?.[0]).toBe(deliberateError);
			expect(edited).toHaveBeenCalledExactlyOnceWith({ discarded: true });
			expect(binds).toHaveBeenCalledExactlyOnceWith([1, { first: true }]);
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([{ meta: { committed: true } }]);
		},
	);

	it.each([
		{ shape: 'NaN', invalid: Number.NaN },
		{ shape: 'sparse array', invalid: Array(1) },
		{
			shape: 'invalid replacement after a shared array edit',
			invalid: Number.NaN,
			array: true,
		},
	])(
		'continues past a plainly invalid NQL hook cell and retains the shared nested edit: $shape',
		async ({ invalid, array }) => {
			const payload = array ? ['initial'] : { nested: { retained: 'initial' } };
			const expected = array ? ['edited'] : { nested: { retained: 'edited' } };
			const seen = vi.fn();
			const onHookError = vi.fn(() => 'continue' as const);
			const hooks = createHookManager()
				.beforeMutation((context) => {
					const row = context.data as {
						meta: { value: unknown };
					};
					const current = row.meta.value as typeof payload;
					if (Array.isArray(current)) current[0] = 'edited';
					else current.nested.retained = 'edited';
					row.meta.value = invalid;
				})
				.beforeMutation((context) => {
					const row = context.data as { meta: { value: typeof payload } };
					seen(row.meta.value);
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
				onHookError,
			});

			await hooked.nql`insert into posts set id = ${1}, meta = ${payload}`.run();

			expect(onHookError).toHaveBeenCalledOnce();
			expect(seen).toHaveBeenCalledExactlyOnceWith(expected);
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([{ meta: expected }]);
		},
	);

	it.each(['insert', 'update', 'upsert'] as const)(
		'continues an NQL %s after refusing a visible incompatible brand',
		async (operation) => {
			const read = vi.fn(() => {
				throw new Error('incompatible document was read');
			});
			const input = Object.defineProperties(
				{},
				{
					[Symbol.for('dbsp.outer-ref.v1')]: { value: true },
					field: { get: read, enumerable: true },
				},
			);
			const retained = vi.fn();
			const onHookError = vi.fn((_error: Error) => 'continue' as const);
			const hooks = createHookManager()
				.beforeMutation((context) => {
					Object.defineProperty(context.data, 'meta', { value: input });
				})
				.beforeMutation((context) => {
					const { meta } = context.data as { meta: unknown };
					retained(meta === input, meta);
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
				onHookError,
			});
			if (operation !== 'insert')
				await query(
					`INSERT INTO ${SCHEMA}.posts (id, meta) VALUES (1, 'null')`,
				);
			const document = { kept: true };
			const write =
				operation === 'insert'
					? hooked.nql`insert into posts set id = ${1}, meta = ${document}`
					: operation === 'update'
						? hooked.nql`update posts set meta = ${document} where id = 1`
						: hooked.nql`upsert into posts on id set id = ${1}, meta = ${document}`;
			await write.run();
			expect(onHookError).toHaveBeenCalledOnce();
			expect(onHookError.mock.calls[0]?.[0]).toMatchObject({
				message: expect.stringContaining('without a compatible DBSP brand'),
			});
			expect(retained).toHaveBeenCalledExactlyOnceWith(false, {
				kind: 'param',
				value: { kept: true },
			});
			expect(read).not.toHaveBeenCalled();
			expect(
				await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
			).toEqual([{ meta: { kept: true } }]);
		},
	);

	it.each([
		{
			label: 'a plain parameter document',
			value: { kind: 'param', value: { kept: true } },
			expected: { kind: 'param', value: { kept: true } },
		},
		{
			label: 'a plain reference document',
			value: { kind: 'ref', column: 'id', outer: true },
			expected: { kind: 'ref', column: 'id', outer: true },
		},
		{
			label: 'a factory parameter',
			value: param({ kind: 'param', value: { kept: true } }),
			expected: { kind: 'param', value: { kept: true } },
		},
		{
			label: 'a factory outer reference',
			value: outerRef('id'),
			expected: undefined,
		},
	])(
		'admits NQL hook assignments by issued identity: $label',
		async ({ value, expected }) => {
			const hooks = createHookManager().beforeMutation((context) => {
				Object.defineProperty(context.data, 'meta', { value });
			});
			const client = await (await getTestPool()).connect();
			const sent = vi.spyOn(client, 'query');
			try {
				const adapter = createPgAdapter(client, {
					model: db.model,
					schemaName: SCHEMA,
					borrowedClient: true,
				});
				const hooked = createOrm({ schema: db, adapter, hooks });
				const write = hooked.nql`insert into posts set id = ${1}, meta = ${{ initial: true }}`;
				if (expected === undefined) {
					await expect(write.run()).rejects.toThrow(/meta.*outerRef\(\)/);
					expect(sent).not.toHaveBeenCalled();
					expect(
						await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
					).toEqual([]);
				} else {
					await write.run();
					expect(
						submittedWrites(
							statementCalls(sent.mock.calls),
							`INSERT INTO ${SCHEMA}.posts `,
						),
					).toEqual([
						{
							sql: `INSERT INTO ${SCHEMA}.posts (id, meta) VALUES ($1, $2)`,
							parameters: [1, expected],
						},
					]);
					expect(
						await query(`SELECT meta FROM ${SCHEMA}.posts WHERE id = 1`),
					).toEqual([{ meta: expected }]);
				}
			} finally {
				sent.mockRestore();
				client.release();
			}
		},
	);

	describe('Plain documents through fluent mutations', () => {
		const posts = `${SCHEMA}.posts`;
		const stored = () =>
			query(
				`SELECT meta::text AS doc, meta IS NULL AS is_null FROM ${posts} WHERE id = 1`,
			);
		const proposed = { proposed: true };
		const seed = async () =>
			query(
				`INSERT INTO ${posts} VALUES (1, 'old', NULL, '{"previous":true}')`,
			);
		const withBorrowedWriter = async (
			beforeInsert: () => void,
			run: (writer: typeof orm) => Promise<void>,
		) => {
			const client = await (await getTestPool()).connect();
			const query = client.query;
			const send = vi.spyOn(client, 'query').mockImplementation((...args) => {
				if (submittedSql(args[0])?.startsWith(`INSERT INTO ${posts} `))
					beforeInsert();
				return Reflect.apply(query, client, args);
			});
			try {
				const writer = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						model: db.model,
						schemaName: SCHEMA,
						borrowedClient: true,
					}),
				});
				await run(writer);
			} finally {
				send.mockRestore();
				client.release();
			}
		};

		it.each([
			{
				doc: { kind: 'param', value: { inner: true }, extra: 'document' },
				expected: { kind: 'param', value: { inner: true }, extra: 'document' },
			},
			{
				doc: { kind: 'ref', column: 'id', outer: true, extra: 'document' },
				expected: { kind: 'ref', column: 'id', outer: true, extra: 'document' },
			},
		])(
			'stores a $doc.kind document through the typed batch update port',
			async ({ doc, expected }) => {
				await seed();
				const adapter = createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				});
				const write = adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 'posts',
					matchColumns: ['id'],
					updates: [{ id: 1, meta: doc }],
				});
				expect(write.parameters).toEqual([[1], [expected]]);
				expect(doc).toEqual(expected);
				await adapter.execute(write);
				expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual([
					{ meta: expected },
				]);
			},
		);

		it.each([
			{ doc: { kind: 'param', value: { inner: true }, extra: 'document' } },
			{ doc: { kind: 'ref', column: 'id', outer: true, extra: 'document' } },
		])(
			'keeps the write-source cut and stores a $doc.kind conflict assignment',
			async ({ doc }) => {
				const reserved = batchValues(
					[[1], [doc]],
					['id', 'meta'],
					['int4', 'jsonb'],
				);
				const ordinary = batchValues(
					[[1], [{ ordinary: true }]],
					['id', 'meta'],
					['int4', 'jsonb'],
				);
				const client = await (await getTestPool()).connect();
				const send = vi.spyOn(client, 'query');
				try {
					const writer = createOrm({
						schema: db,
						adapter: createPgAdapter(client, {
							schemaName: SCHEMA,
							borrowedClient: true,
						}),
					});
					expect(writer.from(reserved).dump().params).toEqual([[1], [doc]]);
					expect(await writer.from(reserved).all()).toEqual([
						{ id: 1, meta: doc },
					]);
					for (const [mode, write] of [
						['insert', writer.insert('posts').from(reserved)],
						[
							'upsert',
							writer
								.upsert('posts')
								.from(reserved)
								.onConflict(['id'])
								.doNothing(),
						],
					] as const) {
						await expect(write.execute()).rejects.toThrow(
							`Invalid ${mode}: the batch column 'meta' holds a cell an array cannot carry; use values() for it`,
						);
					}
					expect(submittedWrites(send.mock.calls, 'INSERT')).toEqual([]);
					expect(await stored()).toEqual([]);
					await writer.insert('posts').from(ordinary).execute();
					expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual(
						[{ meta: { ordinary: true } }],
					);
					const update = writer
						.upsert('posts')
						.from(ordinary)
						.onConflict(['id'])
						.doUpdate({ meta: doc });
					const published = update.dump().intent;
					if (
						published.type !== 'upsert_select' ||
						published.action.type !== 'doUpdate'
					)
						throw new Error('Expected conflict SET');
					(published.action.set?.meta as { extra: string }).extra =
						'discarded dump edit';
					await update.execute();
					expect(doc.extra).toBe('document');
					expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual(
						[{ meta: doc }],
					);
					await query(`DELETE FROM ${posts} WHERE id = 1`);
					await writer
						.upsert('posts')
						.from(ordinary)
						.onConflict(['id'])
						.doNothing()
						.execute();
					expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual(
						[{ meta: { ordinary: true } }],
					);
				} finally {
					send.mockRestore();
					client.release();
				}
			},
		);

		it.each(['toJSON', 'toPostgres'] as const)(
			'keeps driver behavior for %s returning its receiver',
			async (method) => {
				const source = { kind: 'param', value: 'data' };
				const value = vi
					.fn()
					.mockReturnValueOnce('data')
					.mockReturnValue('reread');
				if (method === 'toJSON')
					Object.defineProperty(source, 'value', { get: value });
				const serialize = vi.fn(function (this: typeof source) {
					return this;
				});
				Object.defineProperty(source, method, { value: serialize });
				const write = orm.insert('posts').values({ id: 1, meta: source });
				if (method === 'toPostgres') {
					await expect(write.execute()).rejects.toThrow(/circular reference/i);
					expect(await stored()).toEqual([]);
				} else {
					await write.execute();
					expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual(
						[{ meta: { kind: 'param', value: 'data' } }],
					);
					expect(value).toHaveBeenCalledOnce();
				}
				expect(serialize).toHaveBeenCalledOnce();
				expect(serialize.mock.contexts[0]).toBe(source);
			},
		);
		it.each([
			{
				label: 'factory parameter',
				key: 'id',
				cell: param(7),
				reason: 'expression',
			},
			{
				label: 'factory reference',
				key: 'id',
				cell: outerRef('id'),
				reason: 'outerRef()',
			},
			{
				label: 'plain parameter-shaped match key',
				key: 'meta',
				cell: { kind: 'param', value: 7 },
				reason: 'shaped like a param() intent',
			},
			{
				label: 'plain reference-shaped match key',
				key: 'meta',
				cell: { kind: 'ref', column: 'id', outer: true },
				reason: 'shaped like a param() intent',
			},
		] as const)(
			'refuses a $label before sending a batch update',
			async ({ key, cell, reason }) => {
				await seed();
				const client = await (await getTestPool()).connect();
				const send = vi.spyOn(client, 'query');
				try {
					const writer = createOrm({
						schema: db,
						adapter: createPgAdapter(client, {
							model: db.model,
							schemaName: SCHEMA,
							borrowedClient: true,
						}),
					});
					const row =
						key === 'id'
							? { id: 1, meta: cell }
							: { meta: cell, title: 'lost' };
					const rejection = writer
						.update('posts')
						.batchSet(key, [row] as never)
						.execute();
					await expect(rejection).rejects.toThrow(
						expect.objectContaining({
							message: expect.stringContaining("batchSet row 0 column 'meta'"),
						}),
					);
					await expect(rejection).rejects.toThrow(reason);
					expect(send).not.toHaveBeenCalled();
					expect(await stored()).toEqual([
						{ doc: '{"previous": true}', is_null: false },
					]);
				} finally {
					send.mockRestore();
					client.release();
				}
			},
		);

		it('preserves issued assignment columns and the explicit SQL conflict assignment', async () => {
			await query(
				`INSERT INTO ${posts} (id, title, score) VALUES (1, 'kept', 7)`,
			);
			const fluent = orm
				.update('posts')
				.where(eq('id', 1))
				.set({ meta: orm.tables.posts.score });
			expect(fluent.dump()).toMatchObject({
				sql: `UPDATE ${posts} SET meta = posts.score WHERE posts.id = $1`,
				params: [1],
			});
			const adapter = createPgCompileOnlyAdapter({
				model: db.model,
				schemaName: SCHEMA,
			});
			const port = adapter.compileUpdate({
				type: 'update',
				table: 'posts',
				set: { meta: orm.tables.posts.score },
				where: eq('id', 1),
			});
			expect(port.sql).toBe(
				`UPDATE ${posts} SET meta = posts.score WHERE posts.id = $1`,
			);
			expect(port.parameters).toEqual([1]);
			const schemaReference = orm
				.update('posts')
				.where(eq('id', 1))
				.set({ meta: ref('score') as never });
			expect(schemaReference.dump()).toMatchObject({
				sql: `UPDATE ${posts} SET meta = posts.score WHERE posts.id = $1`,
				params: [1],
			});
			const predicate = orm
				.select('posts')
				.columns(['id'])
				.where(eq('id', param(1)));
			expect(predicate.dump()).toMatchObject({
				sql: `SELECT posts.id FROM ${posts} WHERE posts.id = $1`,
				params: [1],
			});
			expect(await predicate.all()).toEqual([{ id: 1 }]);
			const sql = orm
				.upsert('posts')
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate({ meta: rawSql('to_jsonb(posts.score)') });
			expect(sql.dump()).toMatchObject({
				sql: `INSERT INTO ${posts} (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET meta = to_jsonb(posts.score)`,
				params: [1],
			});
			await sql.execute();
			expect(await stored()).toEqual([{ doc: '7', is_null: false }]);
		});

		it('binds the whole explicit and interpolated document through the typed adapter and NQL tag', async () => {
			const plain = { kind: 'param', value: { kept: true } };
			const adapter = createPgAdapter(await getTestPool(), {
				model: db.model,
				schemaName: SCHEMA,
			});
			const write = adapter.compileInsert({
				type: 'insert',
				table: 'posts',
				values: [
					{ id: 1, meta: plain },
					{ id: 2, meta: param({ kind: 'param', value: { kept: true } }) },
					{ id: 3, meta: param({ kept: true }) },
				],
			});
			expect(write.sql).toBe(
				`INSERT INTO ${posts} (id, meta) VALUES ($1, $2), ($3, $4), ($5, $6)`,
			);
			expect(write.parameters).toEqual([1, plain, 2, plain, 3, { kept: true }]);
			await adapter.execute(write);
			await orm.nql`insert into posts set id = ${4}, meta = ${plain}`.run();
			expect(await query(`SELECT id, meta FROM ${posts} ORDER BY id`)).toEqual([
				{ id: 1, meta: { kind: 'param', value: { kept: true } } },
				{ id: 2, meta: { kind: 'param', value: { kept: true } } },
				{ id: 3, meta: { kept: true } },
				{ id: 4, meta: { kind: 'param', value: { kept: true } } },
			]);
		});

		it('captures a proxy-wrapped array as JSON array data', async () => {
			const array = Object.assign(Object.setPrototypeOf([1, 2], null), {
				kind: 'param',
				value: 3,
			});
			const discriminator = vi.fn();
			const proxy = new Proxy(array, {
				get(target, key, receiver) {
					if (key === 'kind' || key === 'value') discriminator(key);
					return Reflect.get(target, key, receiver);
				},
			});
			await orm
				.insert('posts')
				.values({
					id: 1,
					meta: proxy as never,
				})
				.execute();
			expect(await stored()).toEqual([{ doc: '[1, 2]', is_null: false }]);
			expect(discriminator).not.toHaveBeenCalled();
		});

		it.each([
			['kind', 'param', { kind: 'param', value: 7 }],
			['buildIntent', 'description', { buildIntent: 'description', value: 7 }],
			[
				'buildSubqueryIntent',
				'description',
				{ buildSubqueryIntent: 'description', value: 7 },
			],
		] as const)(
			'reads the plain %s getter only at transport',
			async (key, result, expected) => {
				const getter = vi.fn(() => result);
				const doc = Object.defineProperty({ value: 7 }, key, {
					enumerable: true,
					get: getter,
				});
				const beforeTransport = vi.fn();
				const hooks = createHookManager().beforeMutation(() => {
					beforeTransport(getter.mock.calls.length);
				});
				const hooked = createOrm({
					schema: db,
					adapter: createPgAdapter(await getTestPool(), {
						model: db.model,
						schemaName: SCHEMA,
					}),
					hooks,
				});
				await hooked.insert('posts').values({ id: 1, meta: doc }).execute();
				expect(beforeTransport).toHaveBeenCalledExactlyOnceWith(0);
				expect(getter).toHaveBeenCalledOnce();
				expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual([
					{ meta: expected },
				]);
			},
		);

		it.each(['buildIntent', 'buildSubqueryIntent'] as const)(
			'binds a document with a callable %s field',
			async (key) => {
				const callable = vi.fn(() => {
					throw new Error('ordinary method was invoked');
				});
				const getter = vi.fn(() => ({ kept: true, [key]: callable }));
				const write = orm.insert('posts').values({
					id: 1,
					get meta() {
						return getter() as never;
					},
				});
				expect(getter).not.toHaveBeenCalled();
				await write.execute();
				expect(getter).toHaveBeenCalledOnce();
				expect(callable).not.toHaveBeenCalled();
				expect(await stored()).toEqual([
					{ doc: '{"kept": true}', is_null: false },
				]);
			},
		);

		it.each(['insert', 'explicit conflict update'] as const)(
			'leaves Proxy records opaque while compiling an %s',
			async (operation) => {
				const traps: PropertyKey[] = [];
				const doc = new Proxy(
					{ kind: 'param', value: 7 },
					{
						get(target, key, receiver) {
							traps.push(key);
							return Reflect.get(target, key, receiver);
						},
						getOwnPropertyDescriptor(target, key) {
							traps.push(key);
							return Reflect.getOwnPropertyDescriptor(target, key);
						},
					},
				);
				if (operation === 'explicit conflict update') await seed();
				const beforeSubmission = vi.fn(() => [...traps]);
				await withBorrowedWriter(beforeSubmission, async (writer) => {
					const write =
						operation === 'insert'
							? writer.insert('posts').values({ id: 1, meta: doc })
							: writer
									.upsert('posts')
									.values({ id: 1 })
									.onConflict(['id'])
									.doUpdate({ meta: doc });
					const dump = write.dump();
					expect(traps).toEqual([]);
					expect(dump.params).toHaveLength(2);
					expect(dump.params[1]).toBe(doc);
					await write.execute();
				});
				expect(beforeSubmission).toHaveBeenCalledOnce();
				expect(beforeSubmission.mock.results[0]?.value).toEqual([]);
				expect(await stored()).toEqual([
					{ doc: '{"kind": "param", "value": 7}', is_null: false },
				]);
			},
		);

		it.each([
			[
				'legacy expression',
				() =>
					Object.defineProperty(
						{ intent: { kind: 'param', value: 7 } },
						Symbol.for('dbsp.expression.v1'),
						{ value: true },
					),
			],
			[
				'separate realm',
				() =>
					runInNewContext(`(() => {
				const brand = Symbol.for('dbsp.outer-ref.v1');
				const registry = new WeakMap();
				Object.defineProperty(globalThis, Symbol.for('dbsp:brand:registry:v1'), { value: registry });
				const ref = Object.defineProperty({ kind: 'ref', column: 'id', outer: true }, brand, { value: true });
				registry.set(ref, new Map([[brand, true]]));
				return ref;
			})()`) as object,
			],
			[
				'application descriptor',
				() =>
					Object.defineProperty(
						{ kept: true },
						Symbol.for('dbsp.outer-ref.v1'),
						{ value: true },
					),
			],
		] as const)(
			'refuses a detectable brand without compatible issuance: %s',
			async (_label, document) => {
				const client = await (await getTestPool()).connect();
				const sent = vi.spyOn(client, 'query');
				try {
					const writer = createOrm({
						schema: db,
						adapter: createPgAdapter(client, {
							model: db.model,
							schemaName: SCHEMA,
							borrowedClient: true,
						}),
					});
					await expect(async () =>
						writer
							.insert('posts')
							.values({ id: 1, meta: document() as never })
							.execute(),
					).rejects.toThrow('without a compatible DBSP brand');
					expect(sent).not.toHaveBeenCalled();
					expect(await stored()).toEqual([]);
				} finally {
					sent.mockRestore();
					client.release();
				}
			},
		);

		it('refuses an incompatible brand before capturing its document getter through the adapter port', () => {
			const read = vi.fn(() => {
				throw new Error('incompatible document was read');
			});
			const doc = Object.defineProperties(
				{},
				{
					[Symbol.for('dbsp.outer-ref.v1')]: { value: true },
					payload: { enumerable: true, get: read },
				},
			);
			const adapter = createPgCompileOnlyAdapter({
				model: db.model,
				schemaName: SCHEMA,
			});
			expect(() =>
				adapter.compileInsert({
					type: 'insert',
					table: 'posts',
					values: [{ id: 1, meta: doc }],
				}),
			).toThrow('without a compatible DBSP brand');
			expect(read).not.toHaveBeenCalled();
		});

		it('stores an application Proxy around an issued reference as a separate value', async () => {
			const traps = vi.fn();
			const doc = new Proxy(outerRef('id'), {
				get(target, key, receiver) {
					traps('get', key);
					return Reflect.get(target, key, receiver);
				},
				getPrototypeOf(target) {
					traps('getPrototypeOf');
					return Reflect.getPrototypeOf(target);
				},
				getOwnPropertyDescriptor(target, key) {
					traps('getOwnPropertyDescriptor', key);
					return Reflect.getOwnPropertyDescriptor(target, key);
				},
				ownKeys(target) {
					traps('ownKeys');
					return Reflect.ownKeys(target);
				},
				has(target, key) {
					traps('has', key);
					return Reflect.has(target, key);
				},
			});
			const beforeSubmission = vi.fn(() => traps.mock.calls.slice());
			await withBorrowedWriter(beforeSubmission, async (writer) => {
				const write = writer
					.insert('posts')
					.values({ id: 1, meta: doc as never });
				expect(write.dump().params[1]).toBe(doc);
				expect(traps).not.toHaveBeenCalled();
				await write.execute();
			});
			expect(beforeSubmission).toHaveBeenCalledOnce();
			expect(beforeSubmission.mock.results[0]?.value).toEqual([]);
			expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual([
				{ meta: { kind: 'ref', column: 'id', outer: true } },
			]);
		});

		it.each(['document', 'collection'] as const)(
			'keeps a native Proxy prototype opaque through write admission for a %s',
			async (kind) => {
				const reflection = vi.fn();
				const prototype = new Proxy(
					{},
					{
						getOwnPropertyDescriptor(target, key) {
							reflection('getOwnPropertyDescriptor', key);
							return Reflect.getOwnPropertyDescriptor(target, key);
						},
						getPrototypeOf(target) {
							reflection('getPrototypeOf');
							return Reflect.getPrototypeOf(target);
						},
						ownKeys(target) {
							reflection('ownKeys');
							return Reflect.ownKeys(target);
						},
					},
				);
				const target = kind === 'document' ? {} : new Set([1, 2]);
				const document = Object.assign(
					Object.setPrototypeOf(target, prototype),
					{
						kind: 'param',
						value: 7,
					},
				);
				const beforeSubmission = vi.fn(() => reflection.mock.calls.slice());
				await withBorrowedWriter(beforeSubmission, async (writer) => {
					const write = writer
						.insert('posts')
						.values({ id: 1, meta: document });
					expect(write.dump().params[1] === document).toBe(true);
					expect(reflection).not.toHaveBeenCalled();
					await write.execute();
				});
				expect(beforeSubmission).toHaveBeenCalledOnce();
				expect(beforeSubmission.mock.results[0]?.value).toEqual([]);
				expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual([
					{ meta: { kind: 'param', value: 7 } },
				]);
			},
		);

		it('does not read an enumerable symbol getter while capturing JSON data', async () => {
			const read = vi.fn(() => {
				throw new Error('symbol getter was called');
			});
			const doc = Object.defineProperty(
				{ kind: 'param', value: 7 },
				Symbol.for('dbsp.outer-ref.v1'),
				{
					enumerable: true,
					get: read,
				},
			);
			await orm.insert('posts').values({ id: 1, meta: doc }).execute();
			expect(read).not.toHaveBeenCalled();
			expect(await stored()).toEqual([
				{ doc: '{"kind": "param", "value": 7}', is_null: false },
			]);
		});

		it('lets a hook replace a document before reading its throwing getter', async () => {
			const read = vi.fn(() => {
				throw new Error('discarded getter was called');
			});
			const seen = vi.fn();
			const hooks = createHookManager().beforeMutation(
				<T>(ctx: MutationHookContext<T>) => {
					seen();
					return { ...ctx, data: { id: 1, meta: { kept: true } } as T };
				},
			);
			const hooked = createOrm({
				schema: db,
				hooks,
				adapter: createPgAdapter(await getTestPool(), { schemaName: SCHEMA }),
			});
			const doc = {
				kind: 'param',
				value: 7,
				get extra() {
					return read();
				},
			};
			await hooked.insert('posts').values({ id: 1, meta: doc }).execute();
			expect(seen).toHaveBeenCalledTimes(1);
			expect(read).not.toHaveBeenCalled();
			expect(await stored()).toEqual([
				{ doc: '{"kept": true}', is_null: false },
			]);
		});

		it.each(['insert', 'upsert'] as const)(
			'checks the %s row limit before touching its data getter',
			async (operation) => {
				const getter = vi.fn(() => {
					throw new Error('row limit should win');
				});
				const values = [
					{
						id: 1,
						get meta() {
							return getter();
						},
					},
					{ id: 2, meta: { kept: true } },
				];
				const write =
					operation === 'insert'
						? orm.insert('posts').values(values)
						: orm.upsert('posts').values(values).onConflict(['id']).doNothing();
				expect(() => write.dump({ maxBatchSize: 1 })).toThrow(
					'Batch size 2 exceeds maxBatchSize 1',
				);
				expect(getter).not.toHaveBeenCalled();
			},
		);

		it.each([
			['row slot', 'in place'],
			['document field', 'in place'],
			['row slot', 'returned'],
			['document field', 'returned'],
		] as const)(
			'keeps a discarded %s getter unread when replacement is %s',
			async (position, method) => {
				const getter = vi.fn(() => {
					throw new Error('discarded getter was read');
				});
				const row = { id: 1, meta: { kept: false } };
				const original = position === 'row slot' ? row : row.meta;
				const key = position === 'row slot' ? 'meta' : 'kept';
				Object.defineProperty(original, key, {
					get: getter,
					enumerable: true,
					configurable: true,
				});
				const hooks = createHookManager().beforeMutation(
					<T>(context: MutationHookContext<T>) => {
						if (method === 'returned')
							return { ...context, data: { id: 1, meta: { kept: true } } as T };
						const currentRow = context.data as typeof row;
						const current =
							position === 'row slot' ? currentRow : currentRow.meta;
						Object.defineProperty(current, key, {
							value: position === 'row slot' ? { kept: true } : true,
						});
						return undefined;
					},
				);
				const hooked = createOrm({
					schema: db,
					adapter: createPgAdapter(await getTestPool(), {
						model: db.model,
						schemaName: SCHEMA,
					}),
					hooks,
				});
				await hooked.insert('posts').values(row).execute();
				expect(Object.getOwnPropertyDescriptor(original, key)?.get).toBe(
					getter,
				);
				expect(getter).not.toHaveBeenCalled();
				expect(await stored()).toEqual([
					{ doc: '{"kept": true}', is_null: false },
				]);
			},
		);

		it.each([
			'visible',
			'surviving getter',
			'replaced getter',
			'discarded hook',
		] as const)(
			'preserves the accepted cell at the builder boundary: %s',
			async (mode) => {
				const previous = { stored: 'previous' };
				const replacement = { stored: 'replacement' };
				const builder = orm.update('posts').set({ title: 'builder' });
				const read = vi.fn(() => builder);
				const continued = vi.fn((_error: Error) => 'continue' as const);
				const later = vi.fn();
				const hooks = createHookManager()
					.beforeMutation((context) => {
						const descriptor =
							mode === 'visible' ? { value: builder } : { get: read };
						Object.defineProperty(context.data, 'meta', descriptor);
						if (mode === 'discarded hook')
							throw new Error('continued replacement');
					})
					.beforeMutation((context) => {
						later(
							Object.getOwnPropertyDescriptor(context.data, 'meta')?.value,
							read.mock.calls.length,
						);
						if (mode === 'replaced getter')
							Object.defineProperty(context.data, 'meta', {
								value: replacement,
							});
					});
				const client = await (await getTestPool()).connect();
				const send = vi.spyOn(client, 'query');
				try {
					const hooked = createOrm({
						schema: db,
						adapter: createPgAdapter(client, {
							model: db.model,
							schemaName: SCHEMA,
							borrowedClient: true,
						}),
						hooks,
						onHookError: continued,
					});
					const write = hooked
						.insert('posts')
						.values({ id: 1, meta: previous });
					if (mode === 'surviving getter') {
						await expect(write.execute()).rejects.toThrow(
							'this builder is not a subquery',
						);
						expect(submittedWrites(send.mock.calls, 'INSERT')).toEqual([]);
						expect(await stored()).toEqual([]);
						expect(read).toHaveBeenCalledOnce();
						expect(continued).not.toHaveBeenCalled();
					} else {
						await write.execute();
						expect(read).not.toHaveBeenCalled();
						const last = mode === 'replaced getter' ? replacement : previous;
						expect(
							await query(`SELECT meta FROM ${posts} WHERE id = 1`),
						).toEqual([{ meta: last }]);
						expect(continued).toHaveBeenCalledTimes(
							mode === 'replaced getter' ? 0 : 1,
						);
						if (mode === 'visible')
							expect(continued.mock.calls[0]?.[0]).toMatchObject({
								message: expect.stringContaining(
									'this builder is not a subquery',
								),
							});
					}
					expect(later).toHaveBeenCalledExactlyOnceWith(
						mode === 'visible' || mode === 'discarded hook'
							? previous
							: undefined,
						0,
					);
				} finally {
					send.mockRestore();
					client.release();
				}
			},
		);

		it.each(['toJSON', 'toPostgres'] as const)(
			'uses the source receiver of a non-enumerable %s getter on insert',
			async (method) => {
				const source = new WeakMap<object, { serialized: boolean }>();
				const doc = { kind: 'param', value: 7 };
				source.set(doc, { serialized: true });
				const serialize = vi.fn(function (this: object) {
					const payload = source.get(this);
					if (!payload) throw new Error('wrong serializer receiver');
					return method === 'toPostgres' ? JSON.stringify(payload) : payload;
				});
				const read = vi.fn(function (this: object) {
					return serialize;
				});
				Object.defineProperty(doc, method, { get: read });
				const write = orm.insert('posts').values({ id: 1, meta: doc });
				expect(write.dump().sql).toBe(
					`INSERT INTO ${posts} (id, meta) VALUES ($1, $2)`,
				);
				expect(read).not.toHaveBeenCalled();
				expect(serialize).not.toHaveBeenCalled();
				await write.execute();
				expect(read).toHaveBeenCalledTimes(method === 'toPostgres' ? 2 : 1);
				expect(read.mock.contexts.every((receiver) => receiver === doc)).toBe(
					true,
				);
				expect(serialize).toHaveBeenCalledTimes(1);
				expect(serialize.mock.contexts[0]).toBe(doc);
				expect(await stored()).toEqual([
					{ doc: '{"serialized": true}', is_null: false },
				]);
			},
		);

		it.each(['kind', 'value'] as const)(
			'refuses an enumerable %s getter supplied by a batch hook without reading a discarded cell',
			async (property) => {
				await seed();
				const discarded = vi.fn(() => {
					throw new Error('discarded assignment was read');
				});
				const read = vi.fn(() => {
					throw new Error('accepted accessor was read');
				});
				const replacement = vi.fn();
				const doc = Object.defineProperty(
					{ kind: 'param', value: 7 },
					property,
					{
						enumerable: true,
						get: read,
					},
				);
				const hooks = createHookManager()
					.beforeMutation(<T>(ctx: MutationHookContext<T>) => ({
						...ctx,
						data: [
							Object.defineProperty({ id: 1 }, 'meta', {
								enumerable: true,
								get: discarded,
							}),
						] as T[],
					}))
					.beforeMutation(<T>(ctx: MutationHookContext<T>) => {
						replacement();
						return { ...ctx, data: [{ id: 1, meta: doc }] as T[] };
					});
				const client = await (await getTestPool()).connect();
				const send = vi.spyOn(client, 'query');
				try {
					const hooked = createOrm({
						schema: db,
						hooks,
						adapter: createPgAdapter(client, {
							schemaName: SCHEMA,
							borrowedClient: true,
						}),
					});
					await expect(
						hooked
							.update('posts')
							.batchSet('id', [{ id: 1, meta: { initial: true } }])
							.execute(),
					).rejects.toThrow(
						"batchSet row 0 column 'meta' is an object with an accessor property",
					);
					expect(replacement).toHaveBeenCalledTimes(1);
					expect(discarded).not.toHaveBeenCalled();
					expect(read).not.toHaveBeenCalled();
					expect(submittedWrites(send.mock.calls, `UPDATE ${posts} `)).toEqual(
						[],
					);
					expect(await stored()).toEqual([
						{ doc: '{"previous": true}', is_null: false },
					]);
				} finally {
					send.mockRestore();
					client.release();
				}
			},
		);

		it('continues past an unfinished CASE provided by a batch hook', async () => {
			await seed();
			const previous = { stored: 'previous' };
			const continued = vi.fn((_error: Error) => 'continue' as const);
			const next = vi.fn();
			const hooks = createHookManager()
				.beforeMutation(<T>(context: MutationHookContext<T>) => ({
					...context,
					data: [{ id: 1, meta: caseWhen(eq('id', 1), literal(3)) }] as T[],
				}))
				.beforeMutation((context) => {
					next(context.data);
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), {
					model: db.model,
					schemaName: SCHEMA,
				}),
				hooks,
				onHookError: continued,
			});
			await hooked
				.update('posts')
				.batchSet('id', [{ id: 1, meta: previous }])
				.execute();
			expect(continued).toHaveBeenCalledOnce();
			expect(continued.mock.calls[0]?.[0].message).toContain(
				'caseWhen() is unfinished',
			);
			expect(next).toHaveBeenCalledExactlyOnceWith([{ id: 1, meta: previous }]);
			expect(await query(`SELECT meta FROM ${posts} WHERE id = 1`)).toEqual([
				{ meta: previous },
			]);
		});

		it('captures an explicit conflict assignment separately from array-eligible proposed rows', async () => {
			await seed();
			const read = vi
				.fn()
				.mockReturnValueOnce('description')
				.mockReturnValue('different');
			const doc = {
				kind: 'param',
				value: 7,
				get buildIntent() {
					return read();
				},
			};
			const proposedRows = rows(51, () => ({ meta: { proposed: true } }));
			const client = await (await getTestPool()).connect();
			const send = vi.spyOn(client, 'query');
			try {
				const borrowed = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						schemaName: SCHEMA,
						borrowedClient: true,
						preparedStatements: false,
					}),
				});
				await borrowed
					.upsert('posts')
					.values(proposedRows as never)
					.onConflict(['id'])
					.doUpdate({ meta: doc })
					.execute();
				expect(
					submittedWrites(send.mock.calls, `INSERT INTO ${posts} `),
				).toEqual([
					{
						sql: `INSERT INTO ${posts} (id, meta) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta ON CONFLICT (id) DO UPDATE SET meta = $3`,
						parameters: [
							Array.from({ length: 51 }, (_, index) => index + 1),
							Array.from({ length: 51 }, () => ({ proposed: true })),
							{ kind: 'param', value: 7, buildIntent: 'description' },
						],
					},
				]);
				expect(read).toHaveBeenCalledTimes(1);
				expect(await stored()).toEqual([
					{
						doc: '{"kind": "param", "value": 7, "buildIntent": "description"}',
						is_null: false,
					},
				]);
			} finally {
				send.mockRestore();
				client.release();
			}
		});

		it.each([
			{
				doc: { kind: 'param', value: null, tag: 'kept' },
				text: '{"tag": "kept", "kind": "param", "value": null}',
				json: '{"kind":"param","value":null,"tag":"kept"}',
			},
			{
				doc: { kind: 'ref', column: 'doc', outer: true, tag: 'kept' },
				text: '{"tag": "kept", "kind": "ref", "outer": true, "column": "doc"}',
				json: '{"kind":"ref","column":"doc","outer":true,"tag":"kept"}',
			},
		])(
			'stores the complete $doc.kind document on each write path',
			async ({ doc, text, json }) => {
				const row = { id: 1, meta: doc };
				const batch = batchValues(
					[[1], [proposed]],
					['id', 'meta'],
					['int4', 'jsonb'],
				);
				const paths = [
					{
						prior: false,
						build: () => orm.insert('posts').values(row),
						sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2)`,
						params: [1, doc],
					},
					{
						prior: false,
						build: () =>
							orm.insert('posts').values([{ id: 2, meta: proposed }, row]),
						sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2), ($3, $4)`,
						params: [2, { proposed: true }, 1, doc],
						twoRows: true,
					},
					{
						prior: false,
						build: () =>
							orm.upsert('posts').values(row).onConflict(['id']).doNothing(),
						sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
						params: [1, doc],
					},
					{
						prior: true,
						build: () =>
							orm.upsert('posts').values(row).onConflict(['id']).doUpdate(),
						sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET meta = excluded.meta`,
						params: [1, doc],
					},
					{
						prior: true,
						build: () =>
							orm
								.upsert('posts')
								.values({ id: 1, meta: proposed })
								.onConflict(['id'])
								.doUpdate({ meta: doc }),
						sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET meta = $3`,
						params: [1, proposed, doc],
					},
					{
						prior: true,
						build: () =>
							orm
								.upsert('posts')
								.from(batch)
								.onConflict(['id'])
								.doUpdate({ meta: doc }),
						sql: `INSERT INTO ${posts} (id, meta) SELECT batch.id, batch.meta FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS jsonb[])) AS meta) AS batch ON CONFLICT (id) DO UPDATE SET meta = $3`,
						params: [[1], [proposed], doc],
					},
					{
						prior: true,
						build: () =>
							orm.update('posts').where(eq('id', 1)).set({ meta: doc }),
						sql: `UPDATE ${posts} SET meta = $1 WHERE posts.id = $2`,
						params: [doc, 1],
					},
					{
						prior: true,
						build: () =>
							orm
								.update('posts')
								.batchSet('id', [{ id: 1, title: 'changed' }])
								.set({ meta: doc }),
						sql: `UPDATE ${posts} SET title = t.title,meta = $3 FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS title) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id`,
						params: [[1], ['changed'], doc],
					},
					{
						prior: true,
						build: () => orm.update('posts').batchSet('id', [row]),
						sql: `UPDATE ${posts} SET meta = t.meta FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id`,
						params: [[1], [doc]],
					},
				];
				for (const { prior, build, sql, params, twoRows } of paths) {
					await query(`TRUNCATE ${posts}`);
					if (prior) await seed();
					const write = build();
					expect(write.dump()).toMatchObject({ sql, params });
					await write.execute();
					expect(await stored()).toEqual([{ doc: text, is_null: false }]);
					if (twoRows) {
						expect(
							await query(
								`SELECT meta::text AS doc FROM ${posts} WHERE id = 2`,
							),
						).toEqual([{ doc: '{"proposed": true}' }]);
					}
				}
				await query(`TRUNCATE ${posts}`);
				await seed();
				await query(
					`INSERT INTO ${posts} (id, meta) VALUES (2, '{"proposed":true}')`,
				);
				const cte = orm
					.withCte('selected')
					.as(
						orm
							.select('posts')
							.columns([raw('1', 'id'), 'meta'])
							.where(eq('id', 2)),
					)
					.query((scope) =>
						scope
							.upsert('posts')
							.from('selected', { columns: ['id', 'meta'] })
							.onConflict(['id'])
							.doUpdate({ meta: doc }),
					);
				expect(cte.dump()).toMatchObject({
					sql: `INSERT INTO ${posts} (id, meta) WITH selected AS (SELECT 1 AS id, posts.meta FROM ${posts} WHERE posts.id = $1) SELECT selected.id, selected.meta FROM selected ON CONFLICT (id) DO UPDATE SET meta = $2`,
					params: [2, doc],
				});
				await cte.execute();
				expect(await stored()).toEqual([{ doc: text, is_null: false }]);

				const jsonWrite = orm.insert('ev2').values({ id: 1, j: doc });
				expect(jsonWrite.dump()).toMatchObject({
					sql: `INSERT INTO ${SCHEMA}.ev2 (id, j) VALUES ($1, $2)`,
					params: [1, doc],
				});
				await jsonWrite.execute();
				expect(
					await query(`SELECT j::text AS doc FROM ${SCHEMA}.ev2 WHERE id = 1`),
				).toEqual([{ doc: json }]);
			},
		);

		it('stores the whole scalar foreign-realm document', async () => {
			await seed();
			const foreign = runInNewContext('({kind:"param",value:7,tag:"kept"})');
			const update = orm
				.update('posts')
				.where(eq('id', 1))
				.set({ meta: foreign });
			expect(update.dump()).toMatchObject({
				sql: `UPDATE ${posts} SET meta = $1 WHERE posts.id = $2`,
				params: [{ kind: 'param', value: 7, tag: 'kept' }, 1],
			});
			await update.execute();
			expect(await stored()).toEqual([
				{ doc: '{"tag": "kept", "kind": "param", "value": 7}', is_null: false },
			]);
		});

		it.each([false, true])(
			'binds a null-prototype array as JSON text (with named properties=%s)',
			async (withFields) => {
				const array = Object.setPrototypeOf([1, 2], null) as unknown[];
				if (withFields) Object.assign(array, { kind: 'param', value: 3 });
				const write = orm
					.insert('posts')
					.values({ id: 1, meta: array as never });
				expect(write.dump()).toMatchObject({
					sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2)`,
					params: [1, '[1,2]'],
				});
				await write.execute();
				expect(await stored()).toEqual([{ doc: '[1, 2]', is_null: false }]);
			},
		);

		it('stores an explicitly wrapped outer reference as data', async () => {
			await seed();
			const actualRef = orm
				.update('posts')
				.where(eq('id', 1))
				.set({ meta: param(outerRef('id')) as never });
			expect(actualRef.dump()).toMatchObject({
				sql: `UPDATE ${posts} SET meta = $1 WHERE posts.id = $2`,
				params: [{ kind: 'ref', column: 'id', outer: true }, 1],
			});
			await actualRef.execute();
			expect(await stored()).toEqual([
				{
					doc: '{"kind": "ref", "outer": true, "column": "id"}',
					is_null: false,
				},
			]);
		});

		it('keeps an accessor-backed JSON document on scalar VALUES', async () => {
			const getter = vi.fn(() => '\u0000');
			const document = {
				get payload() {
					return getter();
				},
			};
			const write = orm.insert('ev2').values(
				Array.from({ length: 51 }, (_, index) => ({
					id: index + 1,
					j: index === 0 ? document : { kept: true },
				})),
			);
			expect(getter).not.toHaveBeenCalled();
			await write.execute();
			expect(getter).toHaveBeenCalledOnce();
			expect(
				await query(`SELECT j::text AS doc FROM ${SCHEMA}.ev2 WHERE id = 1`),
			).toEqual([{ doc: '{"payload":"\\u0000"}' }]);
		});

		it('binds an explicit document parameter and resolves a correlated scalar assignment', async () => {
			const bound = orm.insert('posts').values({
				id: 1,
				meta: param({ kind: 'param', value: null, tag: 'kept' }) as never,
			});
			expect(bound.dump()).toMatchObject({
				sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2)`,
				params: [1, { kind: 'param', value: null, tag: 'kept' }],
			});
			await bound.execute();
			expect(await stored()).toEqual([
				{
					doc: '{"tag": "kept", "kind": "param", "value": null}',
					is_null: false,
				},
			]);
			await query(
				`INSERT INTO ${SCHEMA}.ev2 (id, j) VALUES (1, '{"target":true}'), (2, '{"other":true}')`,
			);
			const correlated = orm
				.update('posts')
				.where(eq('id', 1))
				.set({
					meta: subquery('ev2')
						.select('j')
						.where(eq('id', outerRef('id'))) as never,
				});
			expect(correlated.dump()).toMatchObject({
				sql: `UPDATE ${posts} SET meta = (SELECT ev2.j FROM ${SCHEMA}.ev2 WHERE ev2.id = posts.id) WHERE posts.id = $1`,
				params: [1],
			});
			await correlated.execute();
			expect(await stored()).toEqual([
				{ doc: '{"target": true}', is_null: false },
			]);
		});

		it('stores exact document shapes and an own __proto__ key in a single insert', async () => {
			for (const { doc, storedText } of [
				{
					doc: { kind: 'param', value: null },
					storedText: '{"kind": "param", "value": null}',
				},
				{
					doc: { kind: 'ref', column: 'meta', outer: true },
					storedText: '{"kind": "ref", "outer": true, "column": "meta"}',
				},
				{
					doc: { kind: 'ref', outer: true },
					storedText: '{"kind": "ref", "outer": true}',
				},
				{
					doc: JSON.parse('{"kind":"param","value":null,"__proto__":"kept"}'),
					storedText: '{"kind": "param", "value": null, "__proto__": "kept"}',
				},
			]) {
				await query(`TRUNCATE ${posts}`);
				const write = orm.insert('posts').values({ id: 1, meta: doc });
				expect(write.dump()).toMatchObject({
					sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2)`,
					params: [1, doc],
				});
				await write.execute();
				expect(await stored()).toEqual([{ doc: storedText, is_null: false }]);
			}
		});

		it('stores a conflict assignment document containing an array', async () => {
			await seed();
			const write = orm
				.upsert('posts')
				.values({ id: 1, meta: { proposed: true } })
				.onConflict(['id'])
				.doUpdate({ meta: { kind: 'param', value: ['inner'], tag: 'kept' } });
			expect(write.dump()).toMatchObject({
				sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET meta = $3`,
				params: [
					1,
					{ proposed: true },
					{ kind: 'param', value: ['inner'], tag: 'kept' },
				],
			});
			await write.execute();
			expect(await stored()).toEqual([
				{
					doc: '{"tag": "kept", "kind": "param", "value": ["inner"]}',
					is_null: false,
				},
			]);
		});

		it('writes plain document shapes to text and retains ordinary batch match keys', async () => {
			const first = orm.insert('posts').values({
				id: 1,
				title: { kind: 'param', value: 'inner' } as never,
			});
			const second = orm.insert('posts').values({
				id: 2,
				title: { kind: 'ref', column: 'label', outer: true } as never,
			});
			expect(first.dump()).toMatchObject({
				sql: `INSERT INTO ${posts} (id, title) VALUES ($1, $2)`,
				params: [1, { kind: 'param', value: 'inner' }],
			});
			expect(second.dump()).toMatchObject({
				sql: `INSERT INTO ${posts} (id, title) VALUES ($1, $2)`,
				params: [2, { kind: 'ref', column: 'label', outer: true }],
			});
			await first.execute();
			await second.execute();
			expect(await query(`SELECT title FROM ${posts} ORDER BY id`)).toEqual([
				{ title: '{"kind":"param","value":"inner"}' },
				{ title: '{"kind":"ref","column":"label","outer":true}' },
			]);
			await query(
				`UPDATE ${posts} SET meta = '{"arbitrary":"key"}' WHERE id = 1`,
			);
			const batch = orm
				.update('posts')
				.batchSet('meta', [{ meta: { arbitrary: 'key' }, title: 'selected' }]);
			expect(batch.dump()).toMatchObject({
				sql: `UPDATE ${posts} SET title = t.title FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.jsonb[])) AS meta, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS title) AS t WHERE posts.meta OPERATOR(pg_catalog.=) t.meta`,
				params: [[{ arbitrary: 'key' }], ['selected']],
			});
			await batch.execute();
			expect(
				await query(`SELECT id FROM ${posts} WHERE title = 'selected'`),
			).toEqual([{ id: 1 }]);
		});

		it.each(['insert', 'upsert'] as const)(
			'preserves physical json text above the threshold in %s',
			async (operation) => {
				if (operation === 'upsert')
					await query(
						`INSERT INTO ${SCHEMA}.ev2 (id, j) VALUES (1, '{"previous":true}')`,
					);
				const ordinary = { ordinary: true };
				const doc = { kind: 'ref', column: 'j', outer: true, tag: '\u0000' };
				const payload = rows(51, (id) => ({ j: id === 1 ? doc : ordinary }));
				const groups = payload.map(
					(_, index) => `($${2 * index + 1}, $${2 * index + 2})`,
				);
				const expected = `INSERT INTO ${SCHEMA}.ev2 (id, j) VALUES ${groups.join(', ')}`;
				const wanted = {
					sql:
						operation === 'insert'
							? expected
							: `${expected} ON CONFLICT (id) DO UPDATE SET j = excluded.j`,
					parameters: Array.from(
						{ length: 51 },
						(_, index) => index + 1,
					).flatMap((id) => [
						id,
						id === 1
							? { kind: 'ref', column: 'j', outer: true, tag: '\u0000' }
							: { ordinary: true },
					]),
				};
				const client = await (await getTestPool()).connect();
				const send = vi.spyOn(client, 'query');
				try {
					const borrowed = createOrm({
						schema: db,
						adapter: createPgAdapter(client, {
							schemaName: SCHEMA,
							borrowedClient: true,
							preparedStatements: false,
						}),
					});
					const write =
						operation === 'insert'
							? borrowed.insert('ev2').values(payload as never)
							: borrowed
									.upsert('ev2')
									.values(payload as never)
									.onConflict(['id'])
									.doUpdate();
					expect(write.dump()).toMatchObject({
						sql: wanted.sql,
						params: wanted.parameters,
					});
					await write.execute();
					expect(
						submittedWrites(send.mock.calls, `INSERT INTO ${SCHEMA}.ev2 `),
					).toEqual([wanted]);
				} finally {
					send.mockRestore();
					client.release();
				}
				expect(
					await query(`SELECT j::text AS doc FROM ${SCHEMA}.ev2 WHERE id = 1`),
				).toEqual([
					{ doc: '{"kind":"ref","column":"j","outer":true,"tag":"\\u0000"}' },
				]);
			},
		);

		describe.each([
			{ table: 'posts', column: 'meta', type: 'jsonb' },
			{ table: 'ev2', column: 'j', type: 'json' },
		] as const)(
			'unsupported collections in $type assignments',
			({ table, column }) => {
				const kinds = {
					Set: () => new Set([1, 2]),
					Map: () => new Map([['kept', 1]]),
				} as const;
				it.each([
					...(['values', 'set', 'doUpdate'] as const).flatMap((path) =>
						(['Set', 'Map'] as const).map((kind) => ({
							path,
							kind,
							label: kind,
							value: kinds[kind],
						})),
					),
					...(
						[
							{
								label: 'foreign Set',
								kind: 'Set',
								value: () => runInNewContext('new Set([1, 2])'),
							},
							{
								label: 'WeakSet',
								kind: 'WeakSet',
								value: () => new WeakSet([{}]),
							},
							{
								label: 'WeakMap',
								kind: 'WeakMap',
								value: () => new WeakMap([[{}, 42]]),
							},
						] as const
					).flatMap(({ label, kind, value }) => [
						{ path: 'values', label, kind, value },
						{
							path: 'values',
							label: `param(${label})`,
							kind,
							value: () => param(value()),
						},
					]),
					...(['Set', 'Map'] as const).map((kind) => ({
						path: 'values',
						label: `param(${kind})`,
						kind,
						value: () => param(kinds[kind]()),
					})),
					{
						path: 'set',
						label: 'param(Map)',
						kind: 'Map',
						value: () => param(kinds.Map()),
					},
					{
						path: 'doUpdate',
						label: 'param(Map)',
						kind: 'Map',
						value: () => param(kinds.Map()),
					},
					{
						path: 'values',
						label: 'Set without a prototype',
						kind: 'Set',
						value: () => Object.setPrototypeOf(new Set([1, 2]), null),
					},
					{
						path: 'values',
						label: 'Set with throwing brand-property getters',
						kind: 'Set',
						value: () => {
							const get = () => {
								throw new Error('Brand check read a caller property');
							};
							return Object.defineProperties(new Set([1, 2]), {
								constructor: { get },
								has: { get },
								[Symbol.toStringTag]: { get },
							});
						},
					},
					{
						path: 'upsert values',
						label: 'Set',
						kind: 'Set',
						value: kinds.Set,
					},
					{
						path: 'set',
						label: 'Set with a setter-only toJSON',
						kind: 'Set',
						value: () =>
							Object.defineProperty(new Set([1, 2]), 'toJSON', {
								set() {
									throw new Error('Setter called');
								},
							}),
					},
					{
						path: 'values',
						label: 'Map with a noncallable toPostgres',
						kind: 'Map',
						value: () =>
							Object.assign(new Map([['kept', 1]]), { toPostgres: false }),
					},
				])(
					'refuses $label in $path before submission',
					async ({ path, value, kind }) => {
						const qualified = `${SCHEMA}.${table}`;
						const conversion = {
							Set: 'Pass [...value] as JSON data.',
							Map: 'Pass Object.fromEntries(value) or [...value] as JSON data.',
							WeakSet: 'Pass the original data as a plain JSON value.',
							WeakMap: 'Pass the original data as a plain JSON value.',
						}[kind];
						const message = `column '${column}' requires JSON data. ${kind} has no JSON representation. ${conversion}`;
						await query(
							`INSERT INTO ${qualified} (id, ${column}) VALUES (1, '{"previous":true}')`,
						);
						const client = await (await getTestPool()).connect();
						const adapter = createPgAdapter(client, {
							model: db.model,
							schemaName: SCHEMA,
							borrowedClient: true,
						});
						const execute = vi.spyOn(adapter, 'execute');
						const sent = vi.spyOn(client, 'query');
						try {
							const writer = createOrm({ schema: db, adapter });
							const assignment = { [column]: value() };
							const write =
								path === 'values'
									? writer
											.insert(table)
											.values({ id: 2, ...assignment } as never)
									: path === 'upsert values'
										? writer
												.upsert(table)
												.values({ id: 2, ...assignment } as never)
												.onConflict(['id'])
												.doUpdate()
										: path === 'set'
											? writer
													.update(table)
													.where(eq('id', 1))
													.set(assignment as never)
											: writer
													.upsert(table)
													.values({ id: 1 })
													.onConflict(['id'])
													.doUpdate(assignment as never);
							const [result] = await Promise.allSettled([write.execute()]);
							expect(
								await query(
									`SELECT id, ${column} AS doc FROM ${qualified} ORDER BY id`,
								),
							).toEqual([{ id: 1, doc: { previous: true } }]);
							expect(result).toMatchObject({
								status: 'rejected',
								reason: {
									name: 'InvalidOperationError',
									message: expect.stringContaining(message),
								},
							});
							expect(() => write.dump()).toThrow(message);
							expect(execute).not.toHaveBeenCalled();
							expect(sent).not.toHaveBeenCalled();
						} finally {
							execute.mockRestore();
							sent.mockRestore();
							client.release();
						}
					},
				);
			},
		);

		it('preserves documents independently of realm, constructor, and collection-like metadata', async () => {
			class Document {
				kept = true;
			}
			const foreign = runInNewContext(
				'delete Object.prototype.constructor; ({ kept: true })',
			);
			const tagged = { [Symbol.toStringTag]: 'Set', kept: true };
			const customPrototype = Object.assign(Object.create(Set.prototype), {
				kept: true,
			});
			await orm
				.insert('ev2')
				.values([
					{ id: 1, j: foreign },
					{ id: 2, j: param(foreign) },
					{ id: 3, j: new Document() as never },
					{ id: 4, j: param(new Document()) as never },
					{ id: 5, j: tagged },
					{ id: 6, j: customPrototype },
				])
				.execute();
			expect(
				await query(`SELECT id, j AS doc FROM ${SCHEMA}.ev2 ORDER BY id`),
			).toEqual([
				{ id: 1, doc: { kept: true } },
				{ id: 2, doc: { kept: true } },
				{ id: 3, doc: { kept: true } },
				{ id: 4, doc: { kept: true } },
				{ id: 5, doc: { kept: true } },
				{ id: 6, doc: { kept: true } },
			]);
		});

		it.each(['values', 'later VALUES row', 'set', 'doUpdate'] as const)(
			'refuses a JSON collection whose serializer is removed during %s compilation',
			async (path) => {
				await query(
					`INSERT INTO ${SCHEMA}.ev2 (id, j) VALUES (1, '{"previous":true}')`,
				);
				const client = await (await getTestPool()).connect();
				const adapter = createPgAdapter(client, {
					model: db.model,
					schemaName: SCHEMA,
					borrowedClient: true,
				});
				const execute = vi.spyOn(adapter, 'execute');
				const sent = vi.spyOn(client, 'query');
				try {
					const writer = createOrm({ schema: db, adapter });
					const collection = new Set([1, 2]);
					const serialize = vi.fn(() => [...collection]);
					Object.defineProperty(collection, 'toJSON', {
						value: serialize,
						configurable: true,
					});
					const capture = vi.fn(() => {
						Reflect.deleteProperty(collection, 'toJSON');
						return true;
					});
					const assignment = {
						j: collection as never,
						j2: {
							get kept() {
								return capture();
							},
						},
					};
					const write =
						path === 'values'
							? writer.insert('ev2').values({ id: 2, ...assignment })
							: path === 'later VALUES row'
								? writer.insert('ev2').values([
										{ id: 2, j: assignment.j, j2: null },
										{ id: 3, j: null, j2: assignment.j2 },
									])
								: path === 'set'
									? writer.update('ev2').where(eq('id', 1)).set(assignment)
									: writer
											.upsert('ev2')
											.values({ id: 1 })
											.onConflict(['id'])
											.doUpdate(assignment);
					const [result] = await Promise.allSettled([write.execute()]);
					expect(
						await query(
							`SELECT id, j::jsonb AS doc FROM ${SCHEMA}.ev2 ORDER BY id`,
						),
					).toEqual([{ id: 1, doc: { previous: true } }]);
					expect(result).toMatchObject({
						status: 'rejected',
						reason: {
							name: 'InvalidOperationError',
							message: expect.stringContaining("column 'j' requires JSON data"),
						},
					});
					expect(capture).toHaveBeenCalledTimes(1);
					expect(serialize).not.toHaveBeenCalled();
					expect(execute).not.toHaveBeenCalled();
					expect(sent).not.toHaveBeenCalled();
				} finally {
					execute.mockRestore();
					sent.mockRestore();
					client.release();
				}
			},
		);

		it('uses a serializer installed during capture of a later VALUES row', async () => {
			const collection = new Set([1, 2]);
			const serialize = vi.fn(function (this: Set<number>) {
				return [...this];
			});
			const capture = vi.fn(() => {
				Object.defineProperty(collection, 'toJSON', { value: serialize });
				return true;
			});
			await orm
				.insert('ev2')
				.values([
					{ id: 1, j: collection as never, j2: null },
					{
						id: 2,
						j: null,
						j2: {
							get kept() {
								return capture();
							},
						},
					},
				])
				.execute();
			expect(capture).toHaveBeenCalledOnce();
			expect(serialize).toHaveBeenCalledOnce();
			expect(serialize.mock.contexts[0]).toBe(collection);
			expect(
				await query(
					`SELECT id, j AS doc, j2 AS details FROM ${SCHEMA}.ev2 ORDER BY id`,
				),
			).toEqual([
				{ id: 1, doc: [1, 2], details: null },
				{ id: 2, doc: null, details: { kept: true } },
			]);
		});

		it('writes supported JSON values with their existing representations', async () => {
			const json = vi.fn(function (this: JsonDocument) {
				return { json: this.payload };
			});
			const postgres = vi.fn(function (this: PgDocument) {
				return { postgres: this.payload };
			});
			const resolveJson = vi.fn(function (this: JsonDocument) {
				return json;
			});
			const resolvePostgres = vi.fn(function (this: PgDocument) {
				return postgres;
			});
			class JsonDocument extends Set<number> {
				readonly payload = 42;
				get toJSON() {
					return resolveJson.call(this);
				}
			}
			class PgDocument extends Map<string, number> {
				readonly payload = 87;
				get toPostgres() {
					return resolvePostgres.call(this);
				}
			}
			class MethodJsonDocument extends Set<number> {
				toJSON() {
					return { method: 'json' };
				}
			}
			class MethodPgDocument extends Map<string, number> {
				toPostgres() {
					return { method: 'pg' };
				}
			}
			const jsonDocument = new JsonDocument();
			const pgDocument = new PgDocument();
			const write = orm.insert('ev2').values([
				{ id: 1, j: { kept: true } },
				{ id: 2, j: {} },
				{ id: 3, j: [1, 2] },
				{ id: 4, j: null },
				{ id: 5, j: jsonDocument as never },
				{ id: 6, j: param(pgDocument) as never },
				{ id: 7, j: JSON.stringify([...new Map([['kept', 1]])]) },
				{ id: 8, j: new MethodJsonDocument() as never },
				{ id: 9, j: new MethodPgDocument() as never },
				{ id: 10, j: { nested: new Set([1, 2]) } as never },
				{ id: 11, j: cast(param(new Set([1, 2])), 'json') },
				{ id: 12, j: [...new Set([1, 2])] },
				{ id: 13, j: Object.fromEntries(new Map([['kept', 1]])) },
				{ id: 14, j: [...new Map([['kept', 1]])] },
			]);
			write.dump();
			expect(resolveJson).not.toHaveBeenCalled();
			expect(resolvePostgres).not.toHaveBeenCalled();
			await write.execute();
			expect(resolveJson).toHaveBeenCalledOnce();
			expect(resolveJson.mock.contexts[0]).toBe(jsonDocument);
			expect(json).toHaveBeenCalledOnce();
			expect(json.mock.contexts[0]).toBe(jsonDocument);
			expect(resolvePostgres.mock.calls).toEqual([[], []]);
			expect(
				resolvePostgres.mock.contexts.every(
					(receiver) => receiver === pgDocument,
				),
			).toBe(true);
			expect(postgres).toHaveBeenCalledOnce();
			expect(postgres.mock.contexts[0]).toBe(pgDocument);
			expect(
				await query(
					`SELECT id, j AS doc, j IS NULL AS is_null FROM ${SCHEMA}.ev2 ORDER BY id`,
				),
			).toEqual([
				{ id: 1, doc: { kept: true }, is_null: false },
				{ id: 2, doc: {}, is_null: false },
				{ id: 3, doc: [1, 2], is_null: false },
				{ id: 4, doc: null, is_null: true },
				{ id: 5, doc: { json: 42 }, is_null: false },
				{ id: 6, doc: { postgres: 87 }, is_null: false },
				{ id: 7, doc: [['kept', 1]], is_null: false },
				{ id: 8, doc: { method: 'json' }, is_null: false },
				{ id: 9, doc: { method: 'pg' }, is_null: false },
				{ id: 10, doc: { nested: {} }, is_null: false },
				{ id: 11, doc: {}, is_null: false },
				{ id: 12, doc: [1, 2], is_null: false },
				{ id: 13, doc: { kept: 1 }, is_null: false },
				{ id: 14, doc: [['kept', 1]], is_null: false },
			]);
		});

		it.each([
			'batch SET',
			'batch conflict SET',
			'CTE conflict SET',
			'NQL',
		] as const)(
			'refuses unsupported JSON data before execution in %s',
			async (path) => {
				await seed();
				const client = await (await getTestPool()).connect();
				const adapter = createPgAdapter(client, {
					model: db.model,
					schemaName: SCHEMA,
					borrowedClient: true,
				});
				const execute = vi.spyOn(adapter, 'execute');
				const sent = vi.spyOn(client, 'query');
				try {
					const writer = createOrm({ schema: db, adapter });
					const collection = new Set([1, 2]) as never;
					const error = "column 'meta' requires JSON data";
					if (path === 'NQL') {
						const tagged = writer.nql`insert into posts set id = ${2}, meta = ${collection}`;
						const intent = tagged.toIntentIR();
						if (intent.type !== 'insert')
							throw new Error('Expected an insert intent');
						const cell = intent.values?.[0]?.meta;
						if (typeof cell !== 'object' || cell === null || !('value' in cell))
							throw new Error('Expected a parameter cell for meta');
						expect(cell).toMatchObject({ kind: 'param' });
						expect(cell.value).toBe(collection);
						expect(() => tagged.dump()).toThrow(error);
						await expect(tagged.run()).rejects.toThrow(error);
					} else {
						const build = {
							'batch SET': () =>
								writer
									.update('posts')
									.batchSet('id', [{ id: 1, title: 'changed' }])
									.set({ meta: collection }),
							'batch conflict SET': () =>
								writer
									.upsert('posts')
									.from(
										batchValues(
											[[1], [proposed]],
											['id', 'meta'],
											['int4', 'jsonb'],
										),
									)
									.onConflict(['id'])
									.doUpdate({ meta: collection }),
							'CTE conflict SET': () =>
								writer
									.withCte('selected')
									.as(writer.select('posts').columns(['id', 'meta']))
									.query((scope) =>
										scope
											.upsert('posts')
											.from('selected', { columns: ['id', 'meta'] })
											.onConflict(['id'])
											.doUpdate({ meta: collection }),
									),
						};
						const write = build[path]();
						expect(() => write.dump()).toThrow(error);
						await expect(write.execute()).rejects.toThrow(error);
					}
					expect(execute).not.toHaveBeenCalled();
					expect(sent).not.toHaveBeenCalled();
				} finally {
					execute.mockRestore();
					sent.mockRestore();
					client.release();
				}
			},
		);

		it('checks the JSON value accepted by mutation hooks', async () => {
			await seed();
			const client = await (await getTestPool()).connect();
			const adapter = createPgAdapter(client, {
				model: db.model,
				schemaName: SCHEMA,
				borrowedClient: true,
			});
			const execute = vi.spyOn(adapter, 'execute');
			const sent = vi.spyOn(client, 'query');
			const collection = new Map([['kept', 1]]);
			const hook = vi.fn((ctx: MutationHookContext) => {
				const row = ctx.data as { meta: unknown };
				row.meta = row.meta === collection ? { kept: true } : collection;
				return undefined;
			});
			const writer = createOrm({
				schema: db,
				adapter,
				hooks: createHookManager().beforeMutation(hook),
			});
			try {
				await writer
					.update('posts')
					.where(eq('id', 1))
					.set({ meta: collection as never })
					.execute();
				expect(await stored()).toEqual([
					{ doc: '{"kept": true}', is_null: false },
				]);
				expect(hook).toHaveBeenCalledOnce();
				execute.mockClear();
				sent.mockClear();
				await expect(
					writer
						.update('posts')
						.where(eq('id', 1))
						.set({ meta: { proposed: true } })
						.execute(),
				).rejects.toThrow("column 'meta' requires JSON data");
				expect(hook).toHaveBeenCalledTimes(2);
				expect(execute).not.toHaveBeenCalled();
				expect(sent).not.toHaveBeenCalled();
				expect(await stored()).toEqual([
					{ doc: '{"kept": true}', is_null: false },
				]);
			} finally {
				execute.mockRestore();
				sent.mockRestore();
				client.release();
			}
		});

		it('allows valid trigger writes and refuses unsupported assignments before rewrite or skip', async () => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`
					CREATE TEMP TABLE dbsp_1291_trigger (id int4 PRIMARY KEY, doc jsonb);
					CREATE TEMP TABLE dbsp_1291_conflict (id int4 PRIMARY KEY, doc jsonb);
					INSERT INTO dbsp_1291_conflict VALUES (1, '{"existing":true}');
					CREATE FUNCTION pg_temp.dbsp_1291_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN
						IF NEW.doc = '{}'::jsonb THEN NEW.doc := '{"supplied_by_trigger":true}'::jsonb; END IF;
						RETURN NEW;
					END
					$$;
					CREATE FUNCTION pg_temp.dbsp_1291_skip() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN RETURN NULL; END
					$$;
					CREATE TRIGGER dbsp_1291_rewrite BEFORE INSERT OR UPDATE ON dbsp_1291_trigger
						FOR EACH ROW EXECUTE FUNCTION pg_temp.dbsp_1291_rewrite();
					CREATE TRIGGER dbsp_1291_skip BEFORE UPDATE ON dbsp_1291_conflict
						FOR EACH ROW EXECUTE FUNCTION pg_temp.dbsp_1291_skip();
				`);
				const columns = {
					id: { type: 'integer', primaryKey: true },
					doc: 'jsonb',
				} as const;
				const adapter = createPgAdapter(client, { borrowedClient: true });
				const borrowed = createOrm({
					schema: schema({
						dbsp_1291_trigger: columns,
						dbsp_1291_conflict: columns,
					}),
					adapter,
				});
				for (const { id, insertValue, updateValue } of [
					{
						id: 1,
						insertValue: {},
						updateValue: {},
					},
					{
						id: 2,
						insertValue: param({}),
						updateValue: param({}),
					},
				]) {
					const expected = [{ id, doc: { supplied_by_trigger: true } }];
					const written = () =>
						client.query(
							'SELECT doc::text FROM dbsp_1291_trigger WHERE id = $1',
							[id],
						);
					expect(
						await borrowed
							.insert('dbsp_1291_trigger')
							.values({ id, doc: insertValue as never })
							.returning(['id', 'doc'])
							.execute(),
					).toEqual(expected);
					expect((await written()).rows).toEqual([
						{ doc: '{"supplied_by_trigger": true}' },
					]);
					await client.query(
						`UPDATE dbsp_1291_trigger SET doc = '{"before_update":true}' WHERE id = $1`,
						[id],
					);
					expect(
						await borrowed
							.update('dbsp_1291_trigger')
							.where(eq('id', id))
							.set({ doc: updateValue as never })
							.returning(['id', 'doc'])
							.execute(),
					).toEqual(expected);
					expect((await written()).rows).toEqual([
						{ doc: '{"supplied_by_trigger": true}' },
					]);
				}
				expect(
					await borrowed
						.upsert('dbsp_1291_conflict')
						.values([
							{ id: 2, doc: { inserted: true } },
							{ id: 1, doc: { proposed: true } },
						])
						.onConflict(['id'])
						.doUpdate({ doc: param({}) })
						.returning(['id', 'doc'])
						.execute(),
				).toEqual([{ id: 2, doc: { inserted: true } }]);
				expect(
					(
						await client.query(
							'SELECT id, doc::text FROM dbsp_1291_conflict ORDER BY id',
						)
					).rows,
				).toEqual([
					{ id: 1, doc: '{"existing": true}' },
					{ id: 2, doc: '{"inserted": true}' },
				]);
				const execute = vi.spyOn(adapter, 'execute');
				const send = vi.spyOn(client, 'query');
				try {
					const value = new Set([1]) as never;
					expect(
						await borrowed
							.upsert('dbsp_1291_conflict')
							.values({ id: 1, doc: {} })
							.onConflict(['id'])
							.doNothing()
							.returning(['id'])
							.execute(),
					).toEqual([]);
					expect(
						submittedWrites(send.mock.calls, 'INSERT INTO dbsp_1291_conflict '),
					).toHaveLength(1);
					execute.mockClear();
					send.mockClear();
					const rejected = [
						borrowed.insert('dbsp_1291_trigger').values({ id: 3, doc: value }),
						borrowed
							.update('dbsp_1291_trigger')
							.where(eq('id', 1))
							.set({ doc: value }),
						borrowed
							.upsert('dbsp_1291_conflict')
							.values([
								{ id: 3, doc: { inserted: true } },
								{ id: 1, doc: { proposed: true } },
							])
							.onConflict(['id'])
							.doUpdate({ doc: value }),
						borrowed
							.upsert('dbsp_1291_conflict')
							.values({ id: 1, doc: value })
							.onConflict(['id'])
							.doNothing(),
					];
					const messages = [];
					for (const write of rejected) {
						const message = await write.execute().then(
							() => null,
							(error: Error) => error.message,
						);
						messages.push(message);
					}
					expect(messages).toEqual([
						expect.stringContaining(
							"Invalid insert: column 'doc' requires JSON data",
						),
						expect.stringContaining(
							"Invalid update: column 'doc' requires JSON data",
						),
						expect.stringContaining(
							"Invalid upsert: column 'doc' requires JSON data",
						),
						expect.stringContaining(
							"Invalid upsert: column 'doc' requires JSON data",
						),
					]);
					expect(execute).not.toHaveBeenCalled();
					expect(send).not.toHaveBeenCalled();
					expect(
						(
							await client.query(
								'SELECT id, doc FROM dbsp_1291_conflict ORDER BY id',
							)
						).rows,
					).toEqual([
						{ id: 1, doc: { existing: true } },
						{ id: 2, doc: { inserted: true } },
					]);
				} finally {
					execute.mockRestore();
					send.mockRestore();
				}
			} finally {
				await client.query(
					'DROP TABLE IF EXISTS dbsp_1291_trigger, dbsp_1291_conflict',
				);
				await client.query(
					'DROP FUNCTION IF EXISTS pg_temp.dbsp_1291_rewrite(), pg_temp.dbsp_1291_skip()',
				);
				client.release();
			}
		});

		it('keeps only enumerable batch data without calling accessors', async () => {
			await seed();
			const client = await (await getTestPool()).connect();
			const send = vi.spyOn(client, 'query');
			try {
				const borrowed = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						schemaName: SCHEMA,
						borrowedClient: true,
					}),
				});
				const getter = vi.fn(() => 'discarded');
				const data = { kind: 'param', tag: 'kept' };
				const nonEnumerable = Object.defineProperty({ ...data }, 'value', {
					get: getter,
				});
				const write = borrowed
					.update('posts')
					.batchSet('id', [{ id: 1, meta: nonEnumerable }]);
				expect(write.dump()).toMatchObject({
					sql: `UPDATE ${posts} SET meta = t.meta FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id`,
					params: [[1], [{ kind: 'param', tag: 'kept' }]],
				});
				await write.execute();
				const submitted = submittedWrites(send.mock.calls, `UPDATE ${posts} `);
				expect(submitted).toEqual([
					{
						sql: `UPDATE ${posts} SET meta = t.meta FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id`,
						parameters: [[1], [{ kind: 'param', tag: 'kept' }]],
					},
				]);
				const [, submittedCells] = submitted[0]!.parameters as [
					unknown,
					[object],
				];
				expect(Object.hasOwn(submittedCells[0], 'value')).toBe(false);
				expect(getter).toHaveBeenCalledTimes(0);
				expect(await stored()).toEqual([
					{ doc: '{"tag": "kept", "kind": "param"}', is_null: false },
				]);
				send.mockClear();
				const enumerable = Object.defineProperty({ ...data }, 'value', {
					get: getter,
					enumerable: true,
				});
				const kindGetter = vi.fn(() => {
					throw new Error('kind getter ran');
				});
				const throwing = Object.defineProperty({ value: 7 }, 'kind', {
					get: kindGetter,
					enumerable: true,
				});
				for (const meta of [enumerable, throwing]) {
					await expect(
						borrowed
							.update('posts')
							.batchSet('id', [{ id: 1, meta }])
							.execute(),
					).rejects.toThrow(
						"batchSet row 0 column 'meta' is an object with an accessor property",
					);
				}
				for (const { meta, kind } of [
					{
						meta: Object.defineProperty({ kind: 'param', value: 7 }, 'empty', {
							enumerable: true,
							get: undefined,
							set: undefined,
						} as unknown as PropertyDescriptor),
						kind: 'an object with an accessor property',
					},
					{
						meta: Object.defineProperty({ kind: 'param', value: 7 }, 'toJSON', {
							value: () => ({ replacement: true }),
						}),
						kind: 'an object with a function property',
					},
				]) {
					await expect(
						borrowed
							.update('posts')
							.batchSet('id', [{ id: 1, meta }])
							.execute(),
					).rejects.toThrow(`batchSet row 0 column 'meta' is ${kind}`);
				}
				expect(getter).toHaveBeenCalledTimes(0);
				expect(kindGetter).toHaveBeenCalledTimes(0);
				const foreign = runInNewContext('({tag:"foreign",value:7})');
				await expect(
					borrowed
						.update('posts')
						.batchSet('id', [{ id: 1, meta: foreign }])
						.execute(),
				).rejects.toThrow("batchSet row 0 column 'meta' is a class instance");
				expect(send).toHaveBeenCalledTimes(0);
			} finally {
				send.mockRestore();
				client.release();
			}
		});

		it.each([
			{
				mode: 'insert',
				doc: { kind: 'ref', column: 'meta', outer: true, tag: 'kept' },
				storedText:
					'{"tag": "kept", "kind": "ref", "outer": true, "column": "meta"}',
			},
			{
				mode: 'update',
				doc: { kind: 'param', value: null, tag: 'accepted' },
				storedText: '{"tag": "accepted", "kind": "param", "value": null}',
			},
			{
				mode: 'batch',
				doc: { kind: 'ref', column: 'meta', outer: true, tag: 'kept' },
				storedText:
					'{"tag": "kept", "kind": "ref", "outer": true, "column": "meta"}',
			},
		])(
			'binds the whole accepted hook replacement on $mode',
			async ({ mode, doc, storedText }) => {
				if (mode !== 'insert') await seed();
				const receipt = vi.fn();
				const client = await (await getTestPool()).connect();
				const send = vi.spyOn(client, 'query');
				const hooked = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						schemaName: SCHEMA,
						borrowedClient: true,
						preparedStatements: false,
					}),
					hooks: createHookManager().beforeMutation(
						<T>(ctx: MutationHookContext<T>) => {
							const cell = (Array.isArray(ctx.data)
								? ctx.data[0]
								: ctx.data) as unknown as { meta: object };
							receipt(Object.getPrototypeOf(cell.meta), { ...cell.meta });
							const data =
								mode === 'update' ? { meta: doc } : { id: 1, meta: doc };
							return {
								...ctx,
								data: (mode === 'batch' ? [data] : data) as T | T[],
							};
						},
					),
				});
				const initial =
					mode === 'insert'
						? Object.assign(Object.create(null), {
								kind: 'param',
								value: null,
								tag: 'kept',
							})
						: { initial: true };
				try {
					const expectedRef = {
						kind: 'ref',
						column: 'meta',
						outer: true,
						tag: 'kept',
					};
					if (mode === 'insert') {
						await hooked
							.insert('posts')
							.values({ id: 1, meta: initial })
							.execute();
						expect(
							submittedWrites(send.mock.calls, `INSERT INTO ${posts} `),
						).toEqual([
							{
								sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2)`,
								parameters: [1, expectedRef],
							},
						]);
					} else if (mode === 'update') {
						await hooked
							.update('posts')
							.where(eq('id', 1))
							.set({ meta: initial })
							.execute();
						expect(
							submittedWrites(send.mock.calls, `UPDATE ${posts} `),
						).toEqual([
							{
								sql: `UPDATE ${posts} SET meta = $1 WHERE posts.id = $2`,
								parameters: [
									{ kind: 'param', value: null, tag: 'accepted' },
									1,
								],
							},
						]);
					} else {
						await hooked
							.update('posts')
							.batchSet('id', [{ id: 1, meta: initial }])
							.execute();
						expect(
							submittedWrites(send.mock.calls, `UPDATE ${posts} `),
						).toEqual([
							{
								sql: `UPDATE ${posts} SET meta = t.meta FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id`,
								parameters: [[1], [expectedRef]],
							},
						]);
					}
				} finally {
					send.mockRestore();
					client.release();
				}
				if (mode === 'insert') {
					expect(receipt).toHaveBeenCalledExactlyOnceWith(null, {
						kind: 'param',
						value: null,
						tag: 'kept',
					});
				} else {
					expect(receipt).toHaveBeenCalledExactlyOnceWith(Object.prototype, {
						initial: true,
					});
				}
				expect(await stored()).toEqual([{ doc: storedText, is_null: false }]);
			},
		);

		it('isolates dumped and failed-hook fields while the observer gets the accepted document', async () => {
			const doc = Object.assign(
				Object.create(null) as Record<string, unknown>,
				{
					kind: 'param',
					value: { nested: 'kept' },
					tag: 'kept',
				},
			);
			const before = vi.fn();
			const observed = vi.fn();
			const deliberateError = new Error('failed hook');
			const onHookError = vi.fn((_error: Error) => 'continue' as const);
			const hooks = createHookManager()
				.beforeMutation((ctx) => {
					const row = ctx.data as { meta: typeof doc };
					before(Object.getPrototypeOf(row.meta), { ...row.meta });
					row.meta.tag = 'discarded';
					throw deliberateError;
				})
				.beforeMutation((ctx) => {
					before(
						Object.getPrototypeOf((ctx.data as { meta: typeof doc }).meta),
						{ ...(ctx.data as { meta: typeof doc }).meta },
					);
				})
				.observeAfterMutation((ctx) => {
					const seen = (ctx.data as { meta: typeof doc }).meta;
					expect(seen.value).not.toBe(doc.value);
					observed(Object.getPrototypeOf(seen), seen);
				});
			const hooked = createOrm({
				schema: db,
				adapter: createPgAdapter(await getTestPool(), { schemaName: SCHEMA }),
				hooks,
				onHookError,
			});
			const write = hooked
				.insert('posts')
				.values({ id: 1, meta: doc as never });
			const first = write.dump();
			expect(first).toMatchObject({
				sql: `INSERT INTO ${posts} (id, meta) VALUES ($1, $2)`,
				params: [1, { kind: 'param', value: { nested: 'kept' }, tag: 'kept' }],
			});
			expect(Object.getPrototypeOf(first.params[1])).toBeNull();
			expect(before).toHaveBeenCalledTimes(0);
			if (first.intent.type !== 'insert')
				throw new Error('expected insert intent');
			Reflect.set(
				first.intent.values[0]?.meta as typeof doc,
				'tag',
				'edited dump intent',
			);
			expect(write.dump().params).toEqual([
				1,
				{ kind: 'param', value: { nested: 'kept' }, tag: 'kept' },
			]);
			Reflect.set(
				write.dump().params[1] as typeof doc,
				'tag',
				'edited dump parameter',
			);
			expect(write.dump().params).toEqual([
				1,
				{ kind: 'param', value: { nested: 'kept' }, tag: 'kept' },
			]);
			await write.execute();
			expect(before.mock.calls).toEqual([
				[null, { kind: 'param', value: { nested: 'kept' }, tag: 'kept' }],
				[null, { kind: 'param', value: { nested: 'kept' }, tag: 'kept' }],
			]);
			expect(onHookError).toHaveBeenCalledTimes(1);
			expect(onHookError.mock.calls[0]?.[0]).toBe(deliberateError);
			expect(observed).toHaveBeenCalledExactlyOnceWith(Object.prototype, {
				kind: 'param',
				value: { nested: 'kept' },
				tag: 'kept',
			});
			expect(doc.tag).toBe('kept');
			expect(await stored()).toEqual([
				{
					doc: '{"tag": "kept", "kind": "param", "value": {"nested": "kept"}}',
					is_null: false,
				},
			]);
		});

		it.each([
			{ operation: 'insert', initialShape: true, acceptedShape: true },
			{ operation: 'upsert', initialShape: true, acceptedShape: true },
			{ operation: 'insert', initialShape: false, acceptedShape: false },
			{ operation: 'upsert', initialShape: false, acceptedShape: false },
			{ operation: 'upsert', initialShape: false, acceptedShape: true },
			{ operation: 'upsert', initialShape: true, acceptedShape: false },
		])(
			'selects $operation transport with array_nulls=off (shape before=$initialShape, after=$acceptedShape)',
			async ({ operation, initialShape, acceptedShape }) => {
				if (operation === 'upsert') await seed();
				const reserved = { kind: 'param', value: null, tag: 'kept' };
				const ordinary = { ordinary: true };
				const title = acceptedShape ? null : 'kept';
				const proposedRows = rows(51, (id) => ({
					meta: id === 1 && initialShape ? reserved : ordinary,
					title,
				}));
				const acceptedFirst = acceptedShape ? reserved : ordinary;
				const client = await (await getTestPool()).connect();
				await client.query('SET array_nulls TO off');
				const send = vi.spyOn(client, 'query');
				try {
					const receipt = vi.fn();
					const before = createHookManager().beforeMutation(
						<T>(ctx: MutationHookContext<T>) => {
							receipt(ctx.data);
							return {
								...ctx,
								data: (ctx.data as Rows).map((row, index) =>
									index === 0 ? { ...row, meta: acceptedFirst } : row,
								) as T[],
							};
						},
					);
					const writeOrm = createOrm({
						schema: db,
						adapter: createPgAdapter(client, {
							schemaName: SCHEMA,
							borrowedClient: true,
							preparedStatements: false,
						}),
						...(initialShape !== acceptedShape && { hooks: before }),
					});
					const write =
						operation === 'insert'
							? writeOrm.insert('posts').values(proposedRows as never)
							: writeOrm
									.upsert('posts')
									.values(proposedRows as never)
									.onConflict(['id'])
									.doUpdate();
					const prefix = `INSERT INTO ${posts} (id, meta, title) `;
					const conflict =
						operation === 'insert'
							? ''
							: ' ON CONFLICT (id) DO UPDATE SET meta = excluded.meta, title = excluded.title';
					const ids = Array.from({ length: 51 }, (_, index) => index + 1);
					const nullGuard =
						title === null
							? ` WHERE CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS value, pg_catalog.generate_subscripts(CAST($3 AS pg_catalog.text[]), 1) AS position) AS bound_cells WHERE pg_catalog.get_bit('xFFFFFFFFFFFFE'::pg_catalog.varbit, position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('upsert into ${posts}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($3 AS pg_catalog.text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END`
							: '';
					const arraySql = `${prefix}SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS title${nullGuard}${conflict}`;
					const arrays = [
						ids,
						Array(51).fill({ ordinary: true }),
						Array(51).fill(title),
					];
					const groups = acceptedShape
						? ids.map((id) => `($${2 * id - 1}, $${2 * id}, NULL)`)
						: ids.map((id) => `($${3 * id - 2}, $${3 * id - 1}, $${3 * id})`);
					const valuesSql = `${prefix}VALUES ${groups.join(', ')}${conflict}`;
					const values = ids.flatMap((id) =>
						acceptedShape
							? [id, id === 1 ? reserved : ordinary]
							: [id, id === 1 ? reserved : ordinary, 'kept'],
					);
					expect(write.dump()).toMatchObject(
						initialShape
							? { sql: valuesSql, params: values }
							: { sql: arraySql, params: arrays },
					);
					expect(receipt).not.toHaveBeenCalled();
					await write.execute();
					expect(receipt).toHaveBeenCalledTimes(
						initialShape === acceptedShape ? 0 : 1,
					);
					const writes = submittedWrites(send.mock.calls, prefix);
					expect(writes).toEqual([
						acceptedShape
							? { sql: valuesSql, parameters: values }
							: { sql: arraySql, parameters: arrays },
					]);
					expect(await stored()).toEqual([
						{
							doc: acceptedShape
								? '{"tag": "kept", "kind": "param", "value": null}'
								: '{"ordinary": true}',
							is_null: false,
						},
					]);
					expect(
						await query(`SELECT count(*) FILTER (WHERE title IS NULL)::int AS null_tags,
					count(*) FILTER (WHERE title = 'NULL')::int AS string_nulls,
						count(*) FILTER (WHERE title = 'kept')::int AS kept_tags,
						count(*) FILTER (WHERE meta = '{"ordinary":true}'::jsonb)::int AS ordinary_docs
						FROM ${posts}`),
					).toEqual([
						acceptedShape
							? {
									null_tags: 51,
									string_nulls: 0,
									kept_tags: 0,
									ordinary_docs: 50,
								}
							: {
									null_tags: 0,
									string_nulls: 0,
									kept_tags: 51,
									ordinary_docs: 51,
								},
					]);
				} finally {
					send.mockRestore();
					await client.query('RESET array_nulls');
					client.release();
				}
			},
		);
	});

	it.each(['off', 'on'] as const)(
		'preserves batch CHECK diagnostics and identity allocation with array_nulls=%s',
		async (setting) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`SET array_nulls TO ${setting}`);
				await client.query(`
					CREATE TEMP TABLE checked (
						id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
						label text, n int4 CHECK (n <> 2)
					)
				`);
				const definition = schema({
					checked: {
						id: { type: 'integer', primaryKey: true, autoIncrement: true },
						label: { type: 'text', nullable: true },
						n: 'integer',
					},
				});
				const checkedOrm = createOrm({
					schema: definition,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				});
				const identityState = async () =>
					(
						await client.query(
							'SELECT last_value, is_called FROM checked_id_seq',
						)
					).rows;
				expect(await identityState()).toEqual([
					{ last_value: '1', is_called: false },
				]);
				const builder = checkedOrm.insert('checked').values(
					Array.from({ length: 51 }, (_, index) => ({
						label: index === 0 ? null : 'v',
						n: index + 1,
					})),
				);
				await expect(builder.execute()).rejects.toMatchObject(
					setting === 'off'
						? {
								code: '22P02',
								message:
									'invalid input syntax for type integer: "insert into checked: SQL NULL cells were bound as text; array_nulls must be on; array length 51"',
							}
						: {
								code: '23514',
								message:
									'new row for relation "checked" violates check constraint "checked_n_check"',
								detail: 'Failing row contains (2, v, 2).',
							},
				);
				expect(await identityState()).toEqual([
					setting === 'off'
						? { last_value: '1', is_called: false }
						: { last_value: '2', is_called: true },
				]);
				expect((await client.query('SELECT id FROM checked')).rows).toEqual([]);
				expect((await client.query('SHOW array_nulls')).rows).toEqual([
					{ array_nulls: setting },
				]);
			} finally {
				try {
					await client.query(
						'DROP TABLE IF EXISTS pg_temp.checked; RESET array_nulls',
					);
				} finally {
					client.release();
				}
			}
		},
	);

	it.each(['off', 'on'] as const)(
		'preserves array type input and padded results with array_nulls=%s',
		async (setting) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`SET array_nulls TO ${setting};
					CREATE TEMP TABLE typed_batch (id int4 PRIMARY KEY, label text, n int4, doc jsonb, plain_doc json, raw bytea, duration interval day);
					CREATE DOMAIN pg_temp.checked_text AS text CONSTRAINT checked_text_value CHECK (VALUE <> 'NULL');
					ALTER TABLE typed_batch ADD dom pg_temp.checked_text`);
				const definition = schema({
					typed_batch: {
						id: { type: 'integer', primaryKey: true },
						label: { type: 'text', nullable: true },
						n: { type: 'integer', nullable: true },
						doc: { type: 'jsonb', nullable: true },
						plain_doc: { type: 'json', dbType: 'json', nullable: true },
						dom: {
							type: 'text',
							dbType: 'pg_temp.checked_text',
							nullable: true,
						},
						raw: { type: 'text', dbType: 'bytea', nullable: true },
						duration: { type: 'text', dbType: 'interval day', nullable: true },
					},
				});
				const db = createOrm({
					schema: definition,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				});
				const ids = Array.from({ length: 51 }, (_, index) => index + 1);
				const raw = db.insert('typed_batch').values(
					ids.map((id) => ({
						id,
						raw: id === 2 ? null : Buffer.from([1, 2]),
					})) as never,
				);
				const padded = db
					.from(
						db.batchValues(
							[['x'], [1, 2, 3]],
							['label', 'id'],
							['text', 'int4'],
							{ ordinality: true },
						),
					)
					.orderBy('ord');
				await expect(padded.all()).resolves.toEqual([
					{ label: 'x', id: 1, ord: 1n },
					{ label: null, id: 2, ord: 2n },
					{ label: null, id: 3, ord: 3n },
				]);
				const explicit = db
					.from(
						db.batchValues(
							[
								[1, 2, 3],
								['a', null],
							],
							['id', 'label'],
							['int4', 'text'],
							{ ordinality: true },
						),
					)
					.orderBy('ord');
				const domain = db.insert('typed_batch').from(
					db.batchValues(
						[
							[1, 2],
							['a', null],
						],
						['id', 'dom'],
						['int4', 'pg_temp.checked_text'],
					),
				);
				if (setting === 'off') {
					const guardError = (label: string, length: number) => ({
						code: '22P02',
						message: `invalid input syntax for type integer: "${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ${length}"`,
					});
					await expect(explicit.all()).rejects.toMatchObject(
						guardError('batch batch', 2),
					);
					const varchar = db.from(
						db.batchValues(
							[
								[1, 2],
								['a', null],
							],
							['id', 'label'],
							['int4', 'varchar'],
						),
					);
					const varcharDump = varchar.dump();
					expect(varcharDump.sql).toBe(
						"SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS varchar[])) AS label WHERE CASE WHEN NOT ((CAST($2 AS varchar[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS varchar[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS batch",
					);
					expect(varcharDump.params).toStrictEqual([
						[1, 2],
						['a', null],
					]);
					await expect(varchar.all()).rejects.toMatchObject(
						guardError('batch batch', 2),
					);
					await expect(raw.execute()).rejects.toMatchObject(
						guardError('insert into typed_batch', 51),
					);
					await expect(domain.execute()).rejects.toMatchObject({
						code: '23514',
						message: expect.stringMatching(
							/^value for domain .* violates check constraint "checked_text_value"$/,
						),
						constraint: 'checked_text_value',
					});
					const intInputError = {
						code: '22P02',
						message: 'invalid input syntax for type integer: "NULL"',
					};
					await expect(
						db
							.insert('typed_batch')
							.values(ids.map((id) => ({ id, n: id === 2 ? null : 1 })))
							.execute(),
					).rejects.toMatchObject(intInputError);
					const pruned = db
						.insert('typed_batch')
						.from(
							db.batchValues(
								[[null], ['a']],
								['id', 'label'],
								['int4', 'text'],
							),
						)
						.where(inArray('id', []));
					expect(pruned.dump()).toMatchObject({
						params: [[null], ['a']],
						sql: expect.stringMatching(/AS batch WHERE false$/),
					});
					await expect(pruned.execute()).rejects.toMatchObject(intInputError);
					await expect(
						db
							.insert('typed_batch')
							.values(
								ids.map((id) => ({ id, doc: id === 2 ? null : '{"k": 1}' })),
							)
							.execute(),
					).rejects.toMatchObject({
						code: '22P02',
						message: 'invalid input syntax for type json',
						detail: 'Token "NULL" is invalid.',
					});
					expect(
						(await client.query('SELECT id FROM typed_batch')).rows,
					).toEqual([]);
				} else {
					await expect(explicit.all()).resolves.toEqual([
						{ id: 1, label: 'a', ord: 1n },
						{ id: 2, label: null, ord: 2n },
						{ id: 3, label: null, ord: 3n },
					]);
					await raw.execute();
					expect(
						(
							await client.query(
								"SELECT id, encode(raw, 'hex') AS raw FROM typed_batch ORDER BY id",
							)
						).rows,
					).toEqual(ids.map((id) => ({ id, raw: id === 2 ? null : '0102' })));
					await client.query('TRUNCATE typed_batch');
					await domain.execute();
					expect(
						(
							await client.query(
								'SELECT id, dom AS label FROM typed_batch ORDER BY id',
							)
						).rows,
					).toEqual([
						{ id: 1, label: 'a' },
						{ id: 2, label: null },
					]);
					await client.query('TRUNCATE typed_batch');
					const jsonIds = Array.from({ length: 60 }, (_, index) => index + 1);
					const writeJson = db.insert('typed_batch').values(
						jsonIds.map((id) => ({
							id,
							plain_doc: id === 2 || id === 3 ? null : '{"k": 1}',
						})),
					);
					const jsonDump = writeJson.dump();
					expect(jsonDump.sql).toBe(
						`INSERT INTO typed_batch (id, plain_doc) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS json[])) AS plain_doc WHERE ${bitmapGuard('insert into typed_batch', 'CAST($2 AS json[])', 'x600000000000000')}`,
					);
					expect(jsonDump.params).toStrictEqual([
						jsonIds,
						['{"k": 1}', null, null, ...Array(57).fill('{"k": 1}')],
					]);
					await writeJson.execute();
					expect(
						(
							await client.query(
								'SELECT id, plain_doc, plain_doc IS NULL AS sql_null FROM typed_batch ORDER BY id',
							)
						).rows,
					).toEqual(
						jsonIds.map((id) => ({
							id,
							plain_doc: id === 2 || id === 3 ? null : { k: 1 },
							sql_null: id === 2 || id === 3,
						})),
					);
				}
				await client.query('TRUNCATE typed_batch');
				const intervals = db.insert('typed_batch').values(
					ids.map((id) => ({
						id,
						duration: id === 2 ? null : '2 days 4 hours',
					})),
				);
				const intervalDump = intervals.dump();
				expect(intervalDump.sql).toBe(
					"INSERT INTO typed_batch (id, duration) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.interval[])) AS duration WHERE CASE WHEN NOT ((CAST($2 AS pg_catalog.interval[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('insert into typed_batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($2 AS pg_catalog.interval[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END",
				);
				const expectedDurations: (string | null)[] =
					Array(51).fill('2 days 4 hours');
				expectedDurations[1] = null;
				expect(intervalDump.params).toStrictEqual([ids, expectedDurations]);
				if (setting === 'off') {
					await expect(intervals.execute()).rejects.toMatchObject({
						code: '22007',
						message: 'invalid input syntax for type interval: "NULL"',
					});
					expect(
						(await client.query('SELECT id FROM typed_batch')).rows,
					).toEqual([]);
				} else {
					await intervals.execute();
					expect(
						(
							await client.query(
								'SELECT id, duration::text FROM typed_batch WHERE id <= 3 ORDER BY id',
							)
						).rows,
					).toEqual([
						{ id: 1, duration: '2 days' },
						{ id: 2, duration: null },
						{ id: 3, duration: '2 days' },
					]);
				}
				expect((await client.query('SHOW array_nulls')).rows).toEqual([
					{ array_nulls: setting },
				]);
			} finally {
				try {
					await client.query(
						'DROP TABLE IF EXISTS pg_temp.typed_batch; DROP DOMAIN IF EXISTS pg_temp.checked_text; RESET array_nulls',
					);
				} finally {
					client.release();
				}
			}
		},
	);

	it.each(['off', 'on'] as const)(
		'checks all SQL NULL cells in evaluated column-array sources with array_nulls=%s',
		async (setting) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`SET array_nulls TO ${setting}`);
				await client.query(
					'CREATE TEMP TABLE items (id int4 PRIMARY KEY, label text, note text)',
				);
				const definition = schema({
					items: {
						id: { type: 'integer', primaryKey: true },
						label: { type: 'text', nullable: true },
						note: { type: 'text', nullable: true },
					},
				});
				const scoped = createOrm({
					schema: definition,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				});
				const input: readonly (string | null | undefined)[] = [
					'a',
					null,
					undefined,
					'NULL',
				];
				const expected: readonly (string | null)[] = ['a', null, null, 'NULL'];
				const short = Array.from({ length: 4 }, (_, index) => ({
					id: index + 1,
					label: input[index],
				}));
				const long = Array.from({ length: 60 }, (_, index) => ({
					id: index + 1,
					label: input[index % 4],
				}));
				const source = scoped.batchValues(
					[[1, 2, 3, 4], [...input]],
					['id', 'label'],
					['int4', 'text'],
					{ alias: 'incoming' },
				);
				const joined = scoped
					.select('items')
					.join(source, { on: eq('items.id', ref('incoming.id')) })
					.columns(['id', exprRef('incoming.label').as('label')])
					.orderBy('id');
				const allFour = [1, 2, 3, 4];
				const cases = [
					{
						label: 'insert into items',
						n: 60,
						build: () => scoped.insert('items').values(long),
					},
					{
						label: 'upsert into items',
						n: 60,
						build: () =>
							scoped
								.upsert('items')
								.values(long)
								.onConflict(['id'])
								.doNothing(),
					},
					{
						label: 'upsert into items',
						n: 60,
						existing: true,
						build: () =>
							scoped.upsert('items').values(long).onConflict(['id']).doUpdate(),
					},
					{
						label: 'upsert into items',
						n: 60,
						existing: 30,
						updatedLabel: 'set',
						build: () =>
							scoped
								.upsert('items')
								.values(long)
								.onConflict(['id'])
								.doUpdate({ label: 'set' }),
					},
					{
						label: 'update items',
						n: 4,
						existing: true,
						build: () => scoped.update('items').batchSet('id', short as never),
					},
					{
						label: 'update items',
						n: 4,
						existing: true,
						build: () =>
							scoped
								.update('items')
								.batchSet('id', short as never, { duplicateMatchCheck: true }),
					},
					{
						label: 'insert into items',
						n: 4,
						authoredType: true,
						build: () => scoped.insert('items').from(source),
					},
					{
						label: 'upsert into items',
						n: 4,
						authoredType: true,
						build: () =>
							scoped
								.upsert('items')
								.from(source)
								.onConflict(['id'])
								.doNothing(),
					},
					{
						label: 'upsert into items',
						n: 4,
						authoredType: true,
						existing: true,
						build: () =>
							scoped.upsert('items').from(source).onConflict(['id']).doUpdate(),
					},
					{
						label: 'batch incoming',
						n: 4,
						authoredType: true,
						selected: allFour,
						build: () => scoped.from(source).orderBy('id'),
					},
					{
						label: 'batch incoming',
						n: 4,
						authoredType: true,
						selected: allFour,
						existing: true,
						build: () => joined,
					},
					{
						label: 'batch incoming',
						n: 4,
						authoredType: true,
						selected: [2, 4],
						existing: true,
						build: () => joined.where(any('id', [2, 4])),
					},
					{
						label: 'update items',
						n: 4,
						existing: true,
						pruned: true,
						build: () =>
							scoped
								.update('items')
								.batchSet('id', short as never)
								.where(inArray('id', [])),
					},
					{
						label: 'insert into items',
						n: 4,
						authoredType: true,
						pruned: true,
						build: () =>
							scoped.insert('items').from(source).where(inArray('id', [])),
					},
				];
				for (const test of cases) {
					const builder = test.build();
					const text = builder.dump().sql;
					const positions = test.n === 60 ? 'x666666666666666' : 'x6';
					expect(text.match(/pg_catalog\.get_bit\('/g)).toHaveLength(1);
					const array =
						test.selected?.length === 2
							? 'CAST($3 AS text[])'
							: test.authoredType
								? 'CAST($2 AS text[])'
								: 'CAST($2 AS pg_catalog.text[])';
					expect(text).toContain(bitmapGuard(test.label, array, positions));
					if (test.selected?.length === 2) {
						expect(text).toContain(
							'pg_catalog.unnest(CAST($3 AS text[])) AS label',
						);
						expect(text).toContain(
							'pg_catalog.unnest(CAST($3 AS text[])) AS value',
						);
					}
					const run = () =>
						'all' in builder ? builder.all() : builder.execute();
					await client.query('TRUNCATE items');
					const existing =
						typeof test.existing === 'number'
							? test.existing
							: test.existing
								? test.n
								: 0;
					if (test.existing) {
						await client.query(
							"INSERT INTO items SELECT id, 'old' FROM generate_series(1, $1) AS id",
							[existing],
						);
					}
					const stored = () =>
						client
							.query('SELECT id, label FROM items ORDER BY id')
							.then(({ rows }) => rows);
					const initial = await stored();
					if (setting === 'off' && !test.pruned) {
						await expect(run()).rejects.toMatchObject({
							code: '22P02',
							message: `invalid input syntax for type integer: "${test.label}: SQL NULL cells were bound as text; array_nulls must be on; array length ${test.n}"`,
						});
						expect(await stored()).toEqual(initial);
					} else {
						const result =
							test.pruned && 'affectedRows' in builder
								? await builder.affectedRows()
								: await run();
						if (test.pruned) expect(result).toBe(0);
						if (test.selected !== undefined) {
							expect(result).toEqual(
								test.selected.map((id) => ({ id, label: expected[id - 1] })),
							);
						}
						expect(await stored()).toEqual(
							test.selected !== undefined || test.pruned
								? initial
								: Array.from({ length: test.n }, (_, index) => ({
										id: index + 1,
										label:
											index < existing && test.updatedLabel !== undefined
												? test.updatedLabel
												: expected[index % 4],
									})),
						);
					}
					expect((await client.query('SHOW array_nulls')).rows).toEqual([
						{ array_nulls: setting },
					]);
				}

				const undefinedOnly = scoped.batchValues(
					[
						[1, 2, 3],
						['a', undefined, 'NULL'],
					],
					['id', 'label'],
					['int4', 'text'],
				);
				const read = scoped.from(undefinedOnly).orderBy('id');
				if (setting === 'off') {
					await expect(read.all()).rejects.toMatchObject({
						code: '22P02',
						message:
							'invalid input syntax for type integer: "batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length 3"',
					});
					await client.query('TRUNCATE items');
					await scoped.insert('items').values(long.slice(0, 50)).execute();
					const valuesRows = () =>
						client
							.query('SELECT id, label FROM items ORDER BY id')
							.then(({ rows }) => rows);
					const expectedValues = Array.from({ length: 50 }, (_, index) => ({
						id: index + 1,
						label: expected[index % 4],
					}));
					expect(await valuesRows()).toEqual(expectedValues);
					await expect(
						scoped.insert('items').values(long.slice(0, 51)).execute(),
					).rejects.toMatchObject({
						code: '22P02',
						message:
							'invalid input syntax for type integer: "insert into items: SQL NULL cells were bound as text; array_nulls must be on; array length 51"',
					});
					expect(await valuesRows()).toEqual(expectedValues);
				} else {
					await expect(read.all()).resolves.toEqual([
						{ id: 1, label: 'a' },
						{ id: 2, label: null },
						{ id: 3, label: 'NULL' },
					]);
				}

				for (const shape of ['param-null', 'two-columns'] as const) {
					await client.query('TRUNCATE items');
					const values = Array.from({ length: 60 }, (_, index) => ({
						id: index + 1,
						label:
							index !== 1 ? 'a' : shape === 'param-null' ? param(null) : null,
						...(shape === 'two-columns' && { note: index === 3 ? null : 'n' }),
					}));
					const write = scoped.insert('items').values(values as never);
					if (setting === 'off') {
						await expect(write.execute()).rejects.toMatchObject({
							code: '22P02',
							message:
								'invalid input syntax for type integer: "insert into items: SQL NULL cells were bound as text; array_nulls must be on; array length 60"',
						});
						expect((await client.query('SELECT id FROM items')).rows).toEqual(
							[],
						);
					} else {
						await write.execute();
						expect(
							(
								await client.query(
									'SELECT id, label, note FROM items ORDER BY id',
								)
							).rows,
						).toEqual(
							Array.from({ length: 60 }, (_, index) => ({
								id: index + 1,
								label: index === 1 ? null : 'a',
								note: shape === 'param-null' || index === 3 ? null : 'n',
							})),
						);
					}
				}
			} finally {
				try {
					await client.query(
						'DROP TABLE IF EXISTS pg_temp.items; RESET array_nulls',
					);
				} finally {
					client.release();
				}
			}
		},
	);

	it.each([
		{ setting: 'off', changed: 'on', operation: 'INSERT' },
		{ setting: 'off', changed: 'on', operation: 'UPDATE' },
		{ setting: 'on', changed: 'off', operation: 'INSERT' },
	] as const)(
		'uses bound nulls when the statement trigger switches array_nulls from $setting to $changed for $operation',
		async ({ setting, changed, operation }) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query(`CREATE TEMP TABLE switched (id integer PRIMARY KEY, label text);
					CREATE FUNCTION pg_temp.flip_array_nulls() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN
						PERFORM pg_catalog.set_config('array_nulls', TG_ARGV[0], true);
						RETURN NULL;
					END
					$$;
					CREATE TRIGGER flip_array_nulls BEFORE ${operation} ON switched
						FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.flip_array_nulls('${changed}');
					SET array_nulls TO ${setting}`);
				const definition = schema({
					switched: {
						id: { type: 'integer', primaryKey: true },
						label: { type: 'text', nullable: true },
					},
				});
				const scoped = createOrm({
					schema: definition,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				});
				const cells = ['a', null, undefined, 'NULL'] as const;
				const input = Array.from(
					{ length: operation === 'INSERT' ? 60 : 4 },
					(_, index) => ({
						id: index + 1,
						label: cells[index % 4],
					}),
				);
				if (operation === 'UPDATE') {
					await client.query(
						"INSERT INTO switched VALUES (1, 'old'), (2, 'old'), (3, 'old'), (4, 'old')",
					);
					await expect(
						scoped
							.update('switched')
							.batchSet('id', input as never)
							.execute(),
					).rejects.toMatchObject({
						code: '22P02',
						message:
							'invalid input syntax for type integer: "update switched: SQL NULL cells were bound as text; array_nulls must be on; array length 4"',
					});
				} else if (setting === 'off') {
					await expect(
						scoped.insert('switched').values(input).execute(),
					).rejects.toMatchObject({
						code: '22P02',
						message:
							'invalid input syntax for type integer: "insert into switched: SQL NULL cells were bound as text; array_nulls must be on; array length 60"',
					});
				} else {
					await scoped.insert('switched').values(input).execute();
				}
				const stored = (
					await client.query('SELECT id, label FROM switched ORDER BY id')
				).rows;
				if (operation === 'UPDATE') {
					expect(stored).toEqual([
						{ id: 1, label: 'old' },
						{ id: 2, label: 'old' },
						{ id: 3, label: 'old' },
						{ id: 4, label: 'old' },
					]);
				} else if (setting === 'off') {
					expect(stored).toEqual([]);
				} else {
					const labels = ['a', null, null, 'NULL'] as const;
					expect(stored).toEqual(
						Array.from({ length: 60 }, (_, index) => ({
							id: index + 1,
							label: labels[index % 4],
						})),
					);
				}
				expect((await client.query('SHOW array_nulls')).rows).toEqual([
					{ array_nulls: setting },
				]);
			} finally {
				try {
					await client.query(
						'DROP TABLE IF EXISTS pg_temp.switched; DROP FUNCTION IF EXISTS pg_temp.flip_array_nulls(); RESET array_nulls',
					);
				} finally {
					client.release();
				}
			}
		},
	);

	it.each(
		[[100_000], [99_999, 100_000], [25_000, 50_000, 75_000, 100_000]].map(
			(positions) => ({ positions }),
		),
	)(
		'checks all intended positions $positions before returning a limited batch read',
		async ({ positions }) => {
			const client = await (await getTestPool()).connect();
			try {
				const scoped = createOrm({
					schema: db,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				});
				const cells: (string | null)[] = Array(100_000).fill('a');
				for (const position of positions) cells[position - 1] = null;
				const read = scoped.from(batchValues([cells], ['v'], ['text']));
				await client.query('SET array_nulls TO on');
				await expect(read.limit(1).all()).resolves.toStrictEqual([{ v: 'a' }]);
				await client.query('SET array_nulls TO off');
				await expect(read.limit(1).all()).rejects.toMatchObject({
					code: '22P02',
					message:
						'invalid input syntax for type integer: "batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length 100000"',
				});
				if (positions.length === 1) {
					const sent = vi.spyOn(client, 'query');
					try {
						await expect(read.limit(0).all()).resolves.toStrictEqual([]);
						expect(statementCalls(sent.mock.calls).at(-1)).toEqual([
							"SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS v WHERE CASE WHEN NOT ((CAST($1 AS text[]))[100000] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS batch LIMIT 0",
							[cells],
						]);
					} finally {
						sent.mockRestore();
					}
				}
			} finally {
				try {
					await client.query('RESET array_nulls');
				} finally {
					client.release();
				}
			}
		},
	);

	it.each(['force_generic_plan', 'force_custom_plan'])(
		'refuses a later corrupted domain element after an earlier element was bound as SQL NULL with %s',
		async (mode) => {
			const pool = new Pool({
				connectionString: process.env.DATABASE_URL,
				options: `-c plan_cache_mode=${mode}`,
				max: 1,
			});
			const client = await pool.connect();
			try {
				await client.query(`CREATE TEMP TABLE documents (id integer primary key);
				CREATE FUNCTION pg_temp.toggle_on_null(value text) RETURNS boolean LANGUAGE plpgsql AS $$
				BEGIN
					IF value IS NULL THEN
						PERFORM set_config('array_nulls', 'off', true);
					END IF;
					RETURN true;
				END
				$$;
				CREATE DOMAIN pg_temp.toggle_text AS text CHECK (pg_temp.toggle_on_null(VALUE));
				SET array_nulls TO on;
			`);
				const definition = schema({
					documents: { id: { type: 'integer', primaryKey: true } },
				});
				const scoped = createOrm({
					schema: definition,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						preparedStatements: true,
					}),
				});
				const read = (type: 'text' | 'pg_temp.toggle_text') =>
					scoped
						.from(
							scoped.batchValues(
								[
									[1, 2, 3, 4],
									[null, 'kept', null, 'NULL'],
								],
								['id', 'label'],
								['int4', type],
							),
						)
						.orderBy('id')
						.all();
				await expect(read('text')).resolves.toEqual([
					{ id: 1, label: null },
					{ id: 2, label: 'kept' },
					{ id: 3, label: null },
					{ id: 4, label: 'NULL' },
				]);
				await expect(read('pg_temp.toggle_text')).rejects.toMatchObject({
					code: '22P02',
					message:
						'invalid input syntax for type integer: "batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length 4"',
				});
				expect((await client.query('SHOW array_nulls')).rows).toEqual([
					{ array_nulls: 'on' },
				]);

				// Bind the first NULL while array_nulls is on and the last after
				// the domain check changes it within the same parameter send.
				const sparse: (string | null)[] = [
					null,
					...Array(32_766).fill('a'),
					null,
				];
				const expectedParameters = [sparse.slice()];
				const sparseBatch = batchValues(
					[sparse],
					['v'],
					['pg_temp.toggle_text'],
				);
				const sparseRead = scoped.from(sparseBatch);
				const limited = sparseRead.limit(1).dump();
				const pruned = sparseRead.limit(0).dump();
				const expected =
					"SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_temp.toggle_text[])) AS v WHERE CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT CAST($1 AS pg_temp.toggle_text[]) AS cells OFFSET 0) AS bound_array WHERE bound_array.cells[1] IS DISTINCT FROM NULL OR bound_array.cells[32768] IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_temp.toggle_text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS batch";
				expect(limited.sql).toBe(`${expected} LIMIT 1`);
				expect(pruned.sql).toBe(`${expected} LIMIT 0`);
				expect(limited.params).toStrictEqual(expectedParameters);
				expect(pruned.params).toStrictEqual(expectedParameters);
				const query = vi.spyOn(client, 'query');
				for (let attempt = 0; attempt < 2; attempt++) {
					await expect(sparseRead.limit(1).all()).rejects.toMatchObject({
						code: '22P02',
						message:
							'invalid input syntax for type integer: "batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length 32768"',
					});
					expect((await client.query('SHOW array_nulls')).rows).toStrictEqual([
						{ array_nulls: 'on' },
					]);
					await expect(sparseRead.limit(0).all()).resolves.toStrictEqual([]);
					expect((await client.query('SHOW array_nulls')).rows).toStrictEqual([
						{ array_nulls: 'on' },
					]);
				}
				for (const { sql } of [limited, pruned]) {
					const sends = statementCalls(query.mock.calls).flatMap<{
						name: string | undefined;
						values: unknown;
					}>(([input, values]) => {
						if (typeof input === 'string')
							return input === sql ? [{ name: undefined, values }] : [];
						const request = input as {
							text?: string;
							name?: string;
							values?: unknown[];
						};
						return request.text === sql
							? [{ name: request.name, values: request.values }]
							: [];
					});
					expect(sends).toStrictEqual([
						{ name: undefined, values: expectedParameters },
						{ name: expect.stringMatching(/\S/), values: expectedParameters },
					]);
					expect(
						(
							await client.query(
								'SELECT statement FROM pg_catalog.pg_prepared_statements WHERE name = $1',
								[sends[1]?.name],
							)
						).rows,
					).toStrictEqual([{ statement: sql }]);
				}
				expect((await client.query('SHOW plan_cache_mode')).rows).toStrictEqual(
					[{ plan_cache_mode: mode }],
				);
			} finally {
				try {
					await client.query(`DROP DOMAIN IF EXISTS pg_temp.toggle_text;
					DROP FUNCTION IF EXISTS pg_temp.toggle_on_null(text);
					DROP TABLE IF EXISTS pg_temp.documents;
					RESET array_nulls;
					RESET plan_cache_mode;
				`);
				} finally {
					client.release();
					await pool.end();
				}
			}
		},
	);

	it('param: param(5) cells store 5 on both strategies', async () => {
		for (const n of [2, 51]) {
			await query(`TRUNCATE ${SCHEMA}.posts`);
			await insert(
				'posts',
				rows(n, () => ({ score: param(5) })),
			);
			expect(
				await query(
					`SELECT score, count(*)::int AS n FROM ${SCHEMA}.posts GROUP BY score`,
				),
			).toEqual([{ score: 5, n }]);
		}
	});

	it('expression: an fn() cell in a 51-row batch is evaluated', async () => {
		await insert(
			'posts',
			rows(51, (id) => ({ created: id === 1 ? fn('now') : new Date(0) })),
		);
		expect(
			await query(
				`SELECT count(*)::int AS n, bool_and(id = 1 OR created = 'epoch') AS others,
				 bool_or(id = 1 AND abs(extract(epoch FROM now() - created)) < 60) AS first
				 FROM ${SCHEMA}.posts`,
			),
		).toEqual([{ n: 51, others: true, first: true }]);
	});

	it('sql: sql() cells in a 51-row batch are evaluated', async () => {
		await insert(
			'posts',
			rows(51, () => ({ created: rawSql('now()') })),
		);
		expect(
			await query(
				`SELECT count(*)::int AS n, count(created)::int AS filled FROM ${SCHEMA}.posts`,
			),
		).toEqual([{ n: 51, filled: 51 }]);
	});

	it('jsonb-array: array cells in json columns store the JSON arrays on 2- and 51-row batches', async () => {
		for (const n of [2, 51]) {
			await query(`TRUNCATE ${SCHEMA}.posts, ${SCHEMA}.ev2`);
			await insert(
				'posts',
				rows(n, (id) => ({ meta: [id, 1] })),
			);
			await orm
				.upsert('ev2')
				.values(rows(n, (id) => ({ j: [id, []] })) as never)
				.onConflict(['id'])
				.doNothing()
				.execute();
			expect(
				await query(
					`SELECT count(*)::int AS n FROM ${SCHEMA}.posts WHERE meta::text = '[' || id || ', 1]'`,
				),
			).toEqual([{ n }]);
			expect(
				await query(
					`SELECT count(*)::int AS n FROM ${SCHEMA}.ev2 WHERE j::text = '[' || id || ',[]]'`,
				),
			).toEqual([{ n }]);
		}
	});

	it('json arrays: every single-row path stores the JSON array', async () => {
		const read = async () =>
			await query(
				`SELECT p.id, p.meta::text AS meta, e.j::text AS j FROM ${SCHEMA}.posts p JOIN ${SCHEMA}.ev2 e USING (id) ORDER BY p.id`,
			);
		await insert('posts', [{ id: 1, meta: [] }]);
		await insert('ev2', [{ id: 1, j: param([{ a: 1 }]) }]);
		expect(await read()).toEqual([{ id: 1, meta: '[]', j: '[{"a":1}]' }]);
		await orm
			.update('posts')
			.set({ meta: [[1], [2]] } as never)
			.where(eq('id', 1))
			.execute();
		await orm
			.update('ev2')
			.set({ j: [1, 2] } as never)
			.where(eq('id', 1))
			.execute();
		expect(await read()).toEqual([{ id: 1, meta: '[[1], [2]]', j: '[1,2]' }]);
		await orm
			.upsert('posts')
			.values({ id: 2, meta: [{ a: 1 }] } as never)
			.onConflict(['id'])
			.doNothing()
			.execute();
		await orm
			.upsert('ev2')
			.values({ id: 2, j: [] } as never)
			.onConflict(['id'])
			.doNothing()
			.execute();
		// The conflict branch writes: the seeded row holds another value first.
		await orm
			.upsert('posts')
			.values({ id: 1, meta: [0] } as never)
			.onConflict(['id'])
			.doUpdate({ meta: param([1, 2]) } as never)
			.execute();
		await orm
			.upsert('ev2')
			.values({ id: 1 })
			.onConflict(['id'])
			.doUpdate({ j: [] } as never)
			.execute();
		expect(await read()).toEqual([
			{ id: 1, meta: '[1, 2]', j: '[]' },
			{ id: 2, meta: '[{"a": 1}]', j: '[]' },
		]);
	});

	it('reports a transport getter error and rolls back an earlier NQL write', async () => {
		const getter = vi.fn(() => {
			throw new Error('test transport getter');
		});
		const accepted = vi.fn();
		const onError = vi.fn();
		const onHookError = vi.fn(() => 'continue' as const);
		const hooks = createHookManager()
			.beforeMutation((context) => {
				if (context.table === 'posts') {
					Object.defineProperty(context.data, 'meta', { get: getter });
				}
			})
			.afterMutation((context, rows) => {
				accepted(context.sql, context.parameters);
				return rows;
			})
			.onError((context) => {
				onError(context.table, context.operation, context.error.message);
				return undefined;
			});
		const hooked = createOrm({
			schema: db,
			adapter: createPgAdapter(await getTestPool(), {
				model: db.model,
				schemaName: SCHEMA,
			}),
			hooks,
			onHookError,
		});

		await expect(
			hooked.transaction(async (tx) => {
				await tx.nql`insert into archive3 set id = ${1}, score = ${42}`.run();
				await tx.nql`insert into posts set id = ${1}, meta = ${{ initial: true }}`.run();
			}),
		).rejects.toThrow(/column 'meta'/);
		expect(accepted).toHaveBeenCalledExactlyOnceWith(
			`INSERT INTO ${SCHEMA}.archive3 (id, score) VALUES ($1, $2)`,
			[1, 42],
		);
		expect(getter).toHaveBeenCalledOnce();
		expect(onHookError).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledExactlyOnceWith(
			'posts',
			'insert',
			expect.stringContaining("column 'meta'"),
		);
		expect(await query(`SELECT id FROM ${SCHEMA}.archive3`)).toEqual([]);
		expect(await query(`SELECT id FROM ${SCHEMA}.posts`)).toEqual([]);
	});

	it('binary: Buffer cells store the same bytes on both strategies', async () => {
		for (const n of [2, 51]) {
			await query(`TRUNCATE ${SCHEMA}.posts`);
			await insert(
				'posts',
				rows(n, () => ({ data: Buffer.from([0x61, 0x00, 0xff]) })),
			);
			expect(
				await query(
					`SELECT encode(data, 'hex') AS h, count(*)::int AS n FROM ${SCHEMA}.posts GROUP BY 1`,
				),
			).toEqual([{ h: '6100ff', n }]);
		}
	});

	it('physical-types: timestamp and json columns store the same text on both strategies', async () => {
		const previous = process.env.TZ;
		process.env.TZ = 'Asia/Karachi';
		try {
			for (const n of [2, 51]) {
				await query(`TRUNCATE ${SCHEMA}.ev2`);
				await insert(
					'ev2',
					rows(n, () => ({
						ts: new Date(Date.UTC(2026, 10, 27, 12)),
						j: { b: 1, a: 2 },
					})),
				);
				expect(
					await query(
						`SELECT ts::text AS ts, j::text AS j, count(*)::int AS n FROM ${SCHEMA}.ev2 GROUP BY 1, 2`,
					),
				).toEqual([{ ts: '2026-11-27 17:00:00', j: '{"b":1,"a":2}', n }]);
			}
		} finally {
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		}
	});

	it('number: 1.5 into a number column is refused on both strategies', async () => {
		for (const n of [2, 51])
			await expect(
				insert(
					'nt',
					rows(n, () => ({ n: 1.5 })),
				),
			).rejects.toThrow('invalid input syntax for type integer: "1.5"');
		expect(await query(`SELECT count(*)::int AS n FROM ${SCHEMA}.nt`)).toEqual([
			{ n: 0 },
		]);
	});

	it('int-array: array cells in an int4[] column store each array above the threshold', async () => {
		await insert(
			'posts',
			rows(51, (id) => ({ tags: [id, 1] })),
		);
		expect(
			await query(
				`SELECT count(*)::int AS n, bool_and(tags = ARRAY[id, 1]) AS each FROM ${SCHEMA}.posts`,
			),
		).toEqual([{ n: 51, each: true }]);
	});

	it('set: an expression SET value updates from the current row', async () => {
		await insert('posts', [{ id: 1, score: 2 }]);
		await orm
			.update('posts')
			.set({ score: op('+', exprRef('score'), 1) as never })
			.where(eq('id', 1))
			.execute();
		expect(await query(`SELECT score FROM ${SCHEMA}.posts`)).toEqual([
			{ score: 3 },
		]);
	});

	it('doUpdate: an expression doUpdate value reads the existing row', async () => {
		await insert('posts', [{ id: 1, score: 3 }]);
		await orm
			.upsert('posts')
			.values({ id: 1, score: 10 })
			.onConflict(['id'])
			.doUpdate({ score: op('+', exprRef('score'), 1) as never })
			.execute();
		expect(await query(`SELECT score FROM ${SCHEMA}.posts`)).toEqual([
			{ score: 4 },
		]);
	});

	it('batchSet: timestamp and json columns store what set() stores', async () => {
		const previous = process.env.TZ;
		process.env.TZ = 'Asia/Karachi';
		const kolkata = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			options: '-c TimeZone=Asia/Kolkata',
		});
		try {
			const tzOrm = createOrm({
				schema: db,
				adapter: createPgAdapter(kolkata, {
					model: db.model,
					schemaName: SCHEMA,
				}),
			});
			await insert('ev2', [{ id: 1 }, { id: 2 }]);
			const ts = new Date('2024-01-01T12:00:00Z');
			const j = { b: 2, a: 1 };
			await tzOrm
				.update('ev2')
				.batchSet('id', [{ id: 1, ts, j }])
				.execute();
			await tzOrm.update('ev2').set({ ts, j }).where(eq('id', 2)).execute();
			expect(
				await query(
					`SELECT id, ts::text AS ts, j::text AS j FROM ${SCHEMA}.ev2 ORDER BY id`,
				),
			).toEqual([
				{ id: 1, ts: '2024-01-01 17:00:00', j: '{"b":2,"a":1}' },
				{ id: 2, ts: '2024-01-01 17:00:00', j: '{"b":2,"a":1}' },
			]);
		} finally {
			await kolkata.end();
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		}
	});

	it('batchSet: 2.5 into a number column is refused like set()', async () => {
		await insert('nt', [{ id: 1, n: 1 }]);
		await expect(
			orm.update('nt').set({ n: 2.5 }).where(eq('id', 1)).execute(),
		).rejects.toThrow('invalid input syntax for type integer: "2.5"');
		await expect(
			orm
				.update('nt')
				.batchSet('id', [{ id: 1, n: 2.5 }])
				.execute(),
		).rejects.toThrow('invalid input syntax for type integer: "2.5"');
		expect(await query(`SELECT n FROM ${SCHEMA}.nt`)).toEqual([{ n: 1 }]);
	});

	it('batchSet: array cells in json columns store the JSON arrays', async () => {
		await insert('posts', [{ id: 1 }, { id: 2 }]);
		await insert('ev2', [{ id: 1 }, { id: 2 }]);
		await orm
			.update('posts')
			.batchSet('id', [
				{ id: 1, meta: [10, 11] },
				{ id: 2, meta: [] },
			] as never)
			.execute();
		await orm
			.update('ev2')
			.batchSet('id', [
				{ id: 1, j: [1, 2] },
				{ id: 2, j: [] },
			] as never)
			.execute();
		expect(
			await query(
				`SELECT id, meta::text AS meta FROM ${SCHEMA}.posts ORDER BY id`,
			),
		).toEqual([
			{ id: 1, meta: '[10, 11]' },
			{ id: 2, meta: '[]' },
		]);
		await orm
			.update('posts')
			.batchSet('id', [
				{ id: 1, title: 'a' },
				{ id: 2, title: 'b' },
			] as never)
			.set({ meta: [] } as never)
			.execute();
		expect(
			await query(
				`SELECT p.id, p.meta::text AS meta, e.j::text AS j FROM ${SCHEMA}.posts p JOIN ${SCHEMA}.ev2 e USING (id) ORDER BY p.id`,
			),
		).toEqual([
			{ id: 1, meta: '[]', j: '[1,2]' },
			{ id: 2, meta: '[]', j: '[]' },
		]);
	});

	it('nql: a bound mutation returns its JSON values to the next statement (#1171)', async () => {
		for (const [text, value] of [
			['[]', []],
			['[1,2]', [1, 2]],
			['"a"', 'a'],
			['{"a":[1]}', { a: [1] }],
		] as const) {
			await query(`TRUNCATE ${SCHEMA}.posts`);
			expect(
				await orm.nql`insert into posts set id = ${1}, meta = ${text} | select meta | bind ins
ins | select meta`.all(),
			).toEqual([{ meta: value }]);
		}
	});

	it('nql: a bound mutation returns the JSON of a domain and of json array columns (#1181)', async () => {
		// A domain over jsonb: what was written is read back through the binding.
		for (const [text, value] of [
			['[]', []],
			['[1,2]', [1, 2]],
			['"a"', 'a'],
			['"123"', '123'],
			['{"a":[1]}', { a: [1] }],
		] as const) {
			await query(`TRUNCATE ${SCHEMA}.jd`);
			expect(
				await orm.nql`insert into jd set id = ${1}, dom = ${text} | select dom | bind ins
ins | select dom`.all(),
			).toEqual([{ dom: value }]);
		}
		for (const [column, literal, value] of [
			['arr', '{"[1]","\\"a\\"","{\\"b\\":2}"}', [[1], 'a', { b: 2 }]],
			['arr', '{}', []],
			['arr', '{1,2}', [1, 2]],
			['arr2', '{"[1]","\\"a\\""}', [[1], 'a']],
		] as const) {
			await query(`TRUNCATE ${SCHEMA}.jd`);
			const rows =
				column === 'arr'
					? await orm.nql`insert into jd set id = ${1}, arr = ${literal} | select arr | bind ins
ins | select arr`.all()
					: await orm.nql`insert into jd set id = ${1}, arr2 = ${literal} | select arr2 | bind ins
ins | select arr2`.all();
			expect(rows).toEqual([{ [column]: value }]);
		}
		// A renamed output is followed by its output name; a computed output is
		// refused by name before any statement runs.
		await query(`TRUNCATE ${SCHEMA}.jd`);
		expect(
			await orm.nql`insert into jd set id = ${1}, dom = ${'[1,"a"]'} | select dom as renamed | bind ins
ins | select renamed`.all(),
		).toEqual([{ renamed: [1, 'a'] }]);
		// A read binding kept across a mutation carries the same answer.
		for (const [text, value] of [
			['[1,2]', [1, 2]],
			['"a"', 'a'],
		] as const) {
			await query(`TRUNCATE ${SCHEMA}.jd`);
			await query(`INSERT INTO ${SCHEMA}.jd (id, dom) VALUES (1, '${text}')`);
			expect(
				await orm.nql`jd | select id, dom | bind src
update jd set arr = ${'{}'} where id in (src | select id) | select id | bind upd
src | select dom`.all(),
			).toEqual([{ dom: value }]);
		}
		// The same snapshot with a read hook registered: the binding keeps the
		// driver's decoded-JSON answer, whatever the hook returns.
		const hookedReads: string[] = [];
		const hooked = createOrm({
			schema: db,
			adapter: createPgAdapter(await getTestPool(), {
				model: db.model,
				schemaName: SCHEMA,
			}),
			hooks: createHookManager().afterQuery((ctx, rows) => {
				hookedReads.push(ctx.table);
				return rows;
			}),
		});
		await query(`TRUNCATE ${SCHEMA}.jd`);
		await query(`INSERT INTO ${SCHEMA}.jd (id, dom) VALUES (1, '[1,2]')`);
		expect(
			await hooked.nql`jd | select id, dom | bind src
update jd set arr = ${'{}'} where id in (src | select id) | select id | bind upd
src | select dom`.all(),
		).toEqual([{ dom: [1, 2] }]);
		// The hook ran on the snapshot step and on the final read.
		expect(hookedReads).toEqual(['jd', 'src']);
		await query(`UPDATE ${SCHEMA}.jd SET arr = NULL`);
		await expect(
			orm.nql`jd | select id, json_extract(dom, ${'a'}) as inner | bind src
update jd set arr = ${'{}'} where id in (src | select id) | select id | bind upd
src | select inner`.all(),
		).rejects.toThrow('unsupported snapshot shape (#186)');
		expect(await query(`SELECT arr FROM ${SCHEMA}.jd`)).toEqual([
			{ arr: null },
		]);
	});

	it('json arrays: batchValues returns one row per cell', async () => {
		expect(
			await orm
				.from(
					orm.batchValues(
						[
							[1, 2],
							[[10, 11], []],
						],
						['k', 'meta'],
						['integer', 'jsonb'],
					),
				)
				.all(),
		).toEqual([
			{ k: 1, meta: [10, 11] },
			{ k: 2, meta: [] },
		]);
	});

	it('json arrays: fromUnnest yields one row per cell', async () => {
		expect(
			await orm
				.withCte('u')
				.fromUnnest(
					{ k: [1, 2], meta: [[1, 2], []] },
					{ k: 'int4', meta: 'jsonb' },
				)
				.query(orm.select('u' as 'posts').columns(['k', 'meta'] as never))
				.all(),
		).toEqual([
			{ k: 1, meta: [1, 2] },
			{ k: 2, meta: [] },
		]);
	});

	it('batchSet: repeated match keys are refused before SQL', async () => {
		await insert('posts', [
			{ id: 1, score: 0 },
			{ id: 2, score: 0 },
		]);
		await expect(
			orm
				.update('posts')
				.batchSet('id', [
					{ id: 1, score: 1 },
					{ id: 1, score: 2 },
				])
				.execute(),
		).rejects.toThrow(
			'Invalid update: batchSet rows 0 and 1 have the same match key (id); the UPDATE would apply one of them in no defined order: merge them, or split the batch',
		);
		expect(
			await query(`SELECT id, score FROM ${SCHEMA}.posts ORDER BY id`),
		).toEqual([
			{ id: 1, score: 0 },
			{ id: 2, score: 0 },
		]);
	});

	it('box: a 51-row insert stores what VALUES stores', async () => {
		await insert(
			'bx',
			rows(51, () => ({ b: '(1,1),(0,0)' })),
		);
		expect(
			await query(
				`SELECT b::text AS b, count(*)::int AS n FROM ${SCHEMA}.bx GROUP BY 1`,
			),
		).toEqual([{ b: '(1,1),(0,0)', n: 51 }]);
	});

	it('binary: a Buffer cell in a text column of a 51-row insert stores its text', async () => {
		await insert(
			'posts',
			rows(51, (id) => ({
				title: id === 40 ? Buffer.from('a') : `t${id}`,
				data: Buffer.from('a'),
			})),
		);
		expect(
			await query(
				`SELECT title, encode(data, 'hex') AS h FROM ${SCHEMA}.posts WHERE id = 40`,
			),
		).toEqual([{ title: 'a', h: '61' }]);
	});

	it('nql: insert-from a binding inserts only the columns it projects', async () => {
		await query(
			`INSERT INTO ${SCHEMA}.src3 VALUES (1, 'a', 1), (2, 'b', 2), (3, 'c', 3)`,
		);
		await query(
			`ALTER TABLE ${SCHEMA}.archive3 ALTER COLUMN score SET DEFAULT 77`,
		);
		try {
			await orm.nql`src3 | where score > 1 | select title, id | bind picked
insert into archive3 from picked`.run();
			expect(
				await query(
					`SELECT id, title, score FROM ${SCHEMA}.archive3 ORDER BY id`,
				),
			).toStrictEqual([
				{ id: 2, title: 'b', score: 77 },
				{ id: 3, title: 'c', score: 77 },
			]);
		} finally {
			await query(
				`ALTER TABLE ${SCHEMA}.archive3 ALTER COLUMN score DROP DEFAULT`,
			);
		}
	});

	it('nql: update where id in (aliased binding) updates the bound rows', async () => {
		await insert('posts', [
			{ id: 1, score: 1 },
			{ id: 2, score: 2 },
			{ id: 3, score: 3 },
		]);
		await orm.nql`posts | where score > 1 | select id as key | bind ids
update posts set score = 0 where id in (ids)`.run();
		expect(
			await query(`SELECT id, score FROM ${SCHEMA}.posts ORDER BY id`),
		).toEqual([
			{ id: 1, score: 1 },
			{ id: 2, score: 0 },
			{ id: 3, score: 0 },
		]);
	});

	it('nql: insert-from where id in (binding) inserts the bound rows', async () => {
		await query(
			`INSERT INTO ${SCHEMA}.src3 VALUES (1, 'a', 1), (2, 'b', 2), (3, 'c', 3)`,
		);
		await orm.nql`src3 | where score > 1 | select id | bind ids
insert into archive3 from src3 where id in (ids)`.run();
		expect(
			await query(
				`SELECT id, title, score FROM ${SCHEMA}.archive3 ORDER BY id`,
			),
		).toEqual([
			{ id: 2, title: 'b', score: 2 },
			{ id: 3, title: 'c', score: 3 },
		]);
	});

	it.each(['insert', 'upsert'] as const)(
		'nql: applies the physical source filter to a direct %s and its returning binding',
		async (operation) => {
			await query(
				`INSERT INTO ${SCHEMA}.src3 VALUES (1, 'kept', 0), (2, 'filtered', 1)`,
			);
			const definition = schema(
				{
					src3: {
						id: { type: 'integer', primaryKey: true },
						title: 'text',
						score: 'integer',
					},
					archive3: {
						id: { type: 'integer', primaryKey: true },
						title: 'text',
						score: 'integer',
					},
					posts: {
						id: { type: 'integer', primaryKey: true },
						score: 'integer',
					},
				},
				undefined,
				{
					defaultFilters: {
						src3: eq('score', 0),
						archive3: eq('score', 123),
						posts: eq('score', 123),
					},
				},
			);
			const beforeQuery = vi.fn();
			const beforeMutation = vi.fn();
			const filtered = createOrm({
				schema: definition,
				adapter: createPgAdapter(await getTestPool(), { schemaName: SCHEMA }),
				hooks: createHookManager()
					.beforeQuery(beforeQuery)
					.beforeMutation(beforeMutation),
			});
			const rows = () =>
				query(`SELECT id, title, score FROM ${SCHEMA}.archive3 ORDER BY id`);
			const kept = { id: 1, title: 'kept', score: 0 };
			const excluded = { id: 2, title: 'filtered', score: 1 };
			const write = (target: typeof filtered) =>
				operation === 'insert'
					? target.nql`insert into archive3 from src3`
					: target.nql`upsert into archive3 on id from src3`;

			if (operation === 'upsert')
				await query(
					`INSERT INTO ${SCHEMA}.archive3 VALUES (1, 'hidden conflict row', 9)`,
				);
			await write(filtered).run();
			expect(beforeMutation).toHaveBeenCalledOnce();
			expect(beforeMutation.mock.calls[0]?.[0]).toMatchObject({
				operation: `${operation}_from`,
			});
			expect(beforeQuery).not.toHaveBeenCalled();
			expect(await rows()).toStrictEqual([kept]);

			await query(`TRUNCATE ${SCHEMA}.archive3`);
			await write(filtered.withoutDefaultFilters()).run();
			expect(await rows()).toStrictEqual([kept, excluded]);

			if (operation === 'insert') {
				for (const conditioned of [
					filtered.nql`insert into archive3 from src3 where id >= ${1} limit ${3}`,
					filtered.nql`insert into archive3 from src3 where id = ${1} or id = ${2} limit ${3}`,
				]) {
					await query(`TRUNCATE ${SCHEMA}.archive3`);
					await conditioned.run();
					expect(await rows()).toStrictEqual([kept]);
				}
			}

			await query(`TRUNCATE ${SCHEMA}.archive3`);
			const program =
				operation === 'insert'
					? filtered.nql`insert into archive3 from src3 | select id as copiedId | bind copied
copied | select copiedId`
					: filtered.nql`upsert into archive3 on id from src3 | select id | bind copied
copied | select id`;
			const expectedStepSql =
				operation === 'insert'
					? `INSERT INTO ${SCHEMA}.archive3 (id, title, score) SELECT id AS id, title AS title, score AS score FROM ${SCHEMA}.src3 WHERE src3.score = $1 RETURNING archive3.id AS "copiedId"`
					: `INSERT INTO ${SCHEMA}.archive3 (id, title, score) SELECT ${SCHEMA}.src3.id AS id, ${SCHEMA}.src3.title AS title, ${SCHEMA}.src3.score AS score FROM ${SCHEMA}.src3 WHERE src3.score = $1 ON CONFLICT (id) DO UPDATE SET title = excluded.title, score = excluded.score RETURNING archive3.id AS id`;
			expect.soft(program.dump().sequence?.[0]).toStrictEqual({
				kind: 'mutation',
				bindName: 'copied',
				sql: expectedStepSql,
				params: [0],
			});
			beforeMutation.mockClear();
			await expect(program.all()).resolves.toStrictEqual(
				operation === 'insert' ? [{ copiedId: 1 }] : [{ id: 1 }],
			);
			expect(beforeMutation).toHaveBeenCalledOnce();
			expect(beforeMutation.mock.calls[0]?.[0]).toMatchObject({
				operation: `${operation}_from`,
			});
			expect(await rows()).toStrictEqual([kept]);

			// A subquery inside the mutation condition keeps the mutation policy.
			await query(
				`TRUNCATE ${SCHEMA}.archive3; INSERT INTO ${SCHEMA}.posts (id, score) VALUES (1, 0), (2, 0)`,
			);
			const readInCondition =
				operation === 'insert'
					? filtered.nql`insert into archive3 from src3 where id in (posts | select id)`
					: filtered.nql`upsert into archive3 on id from src3 where id in (posts | select id)`;
			await readInCondition.run();
			expect(await rows()).toStrictEqual([kept]);
		},
	);

	describe('NQL writes with existing source bindings', () => {
		const key1 = '00000000-0000-0000-0000-000000000001';
		const key2 = '00000000-0000-0000-0000-000000000002';
		const key9 = '00000000-0000-0000-0000-000000000009';
		const id = { type: 'integer', primaryKey: true } as const;
		const fields = {
			id,
			score: 'integer',
			key: 'uuid',
			uid: 'integer',
		} as const;
		const tables = {
			users: { id, email: 'text' },
			posts: {
				...fields,
				uid: ref('users', {
					as: 'author',
					inverse: 'writings',
					nullable: true,
				}),
			},
			archive: fields,
			narrow: { id, score: 'integer' },
			scores: { score: id },
		} as const;
		const first = { id: 1, score: 0, key: key1, uid: 1 };
		const second = { id: 2, score: 1, key: key2, uid: 2 };
		let fixture: Pool;

		beforeEach(async () => {
			fixture = new Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			await fixture.query(`
				CREATE TEMP TABLE users (id int4 PRIMARY KEY, email text);
				CREATE TEMP TABLE posts (id int4 PRIMARY KEY, score int4, key uuid, uid int4);
				CREATE TEMP TABLE archive (id int4 PRIMARY KEY, score int4, key uuid, uid int4);
				CREATE TEMP TABLE narrow (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE scores (score int4 PRIMARY KEY);
				INSERT INTO users VALUES (1, 'a@x'), (2, 'b@x');
				INSERT INTO posts VALUES (1, 0, '${key1}', 1), (2, 1, '${key2}', 2)
			`);
		});
		afterEach(async () => fixture.end());

		it.each(['final read', 'write source'] as const)(
			'refuses an ordinary cte include in the %s of a composed write (#1776)',
			async (place) => {
				const definition = schema(tables);
				const relation = definition.model.getRelation('posts.author');
				if (relation === undefined)
					throw new Error('Expected the author relation');
				Object.assign(relation, { includeStrategy: 'cte' });
				const adapter = createPgAdapter(fixture, { model: definition.model });
				const read = (
					from: string,
					include: boolean,
					fields = ['id', 'score'],
				): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields },
					...(include ? { include: [{ relation: 'author' }] } : {}),
				});
				const source = read('posts', place === 'write source');
				const bundle: CompiledNqlQuery = {
					bindings: new Map([['written', read('narrow', false)]]),
					mutationBindings: new Map([
						[
							'written',
							{
								type: 'insert_from',
								table: 'narrow',
								source: 'observed',
								sourceQuery: source,
								columns: ['id', 'score'],
								returning: ['id'],
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'walk',
								base: read('users', false, ['id']),
								step: read('walk', false, ['id']),
								unionAll: false,
							},
						],
						query: read('posts', place === 'final read'),
					},
				};
				expect(() => adapter.compile(bundle)).toThrow(
					new InvalidOperationError(
						'include',
						"Include include[0](author) cannot use 'cte', the includeStrategy hint of relation 'author': only a recursive include reads its relation through a CTE. Change that hint.",
					),
				);
				expect(
					(await fixture.query('SELECT count(*)::int AS n FROM narrow')).rows,
				).toStrictEqual([{ n: 0 }]);
			},
		);

		const fixtureOrm = (
			defaultFilters: Record<string, WhereIntent> = {},
			hooks?: ReturnType<typeof createHookManager>,
			client?: PoolClient,
		) =>
			createOrm({
				schema: schema(tables, undefined, { defaultFilters }),
				adapter: client
					? createPgAdapter(client, { borrowedClient: true })
					: createPgAdapter(fixture),
				...(hooks && { hooks }),
			});
		const archived = async () =>
			(
				await fixture.query(
					'SELECT id, score, key, uid FROM archive ORDER BY id',
				)
			).rows;

		it('refuses a model relation on a namesake source query (#1024)', async () => {
			const definition = schema(tables);
			const { model } = definition;
			const adapter = createPgAdapter(fixture, { model });
			const sourceQuery: QueryIntent = {
				type: 'select',
				from: 'posts',
				select: { type: 'fields', fields: ['id', 'score', 'key', 'uid'] },
			};
			const copy = {
				type: 'insert_from',
				table: 'archive',
				source: 'users',
				sourceQuery,
			} as const;
			expect(() =>
				adapter.compileInsertFrom({
					...copy,
					where: { kind: 'exists', relation: 'writings' },
				}),
			).toThrow("local write source 'users' does not provide this relation");
			const db = createOrm({ schema: definition, adapter });
			const scalar = db
				.select('posts')
				.columns(['id'])
				.where(
					and(
						eq('id', 1),
						some(
							/* Keep the runtime relation path in this test. */ Reflect.get(
								db.tables.users,
								'writings',
							),
							(writing) => {
								if (!writing.uid)
									throw new Error('Expected the posts.uid fixture column');
								return eq(writing.uid, 1);
							},
						),
					),
				)
				.asExpr('matched');
			expect(() =>
				adapter.compileInsertFrom({ ...copy, where: eq('id', scalar) }),
			).toThrow("local write source 'users' does not provide this relation");
			const { sourceQuery: _sourceQuery, ...fromBinding } = copy;
			expect(() =>
				adapter.compile({
					bindings: new Map([['users', sourceQuery]]),
					mutation: {
						...fromBinding,
						where: { kind: 'exists', relation: 'writings' },
					},
				}),
			).toThrow("local write source 'users' does not provide this relation");
			expect(await archived()).toStrictEqual([]);
			const control = adapter.compileInsertFrom({
				...copy,
				where: eq('id', 1),
			});
			expect([control.sql, control.parameters]).toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = $1',
				[1],
			]);
			await adapter.execute(control);
			expect(await archived()).toStrictEqual([first]);
		});

		it.each(['insert_from', 'upsert_from'] as const)(
			'resolves an explicit %s condition beside an unrelated peer (#1370)',
			async (type) => {
				const { model } = schema(tables);
				const adapter = createPgAdapter(fixture, { model });
				await fixture.query(`INSERT INTO posts VALUES (11, 42, '${key9}', 1)`);
				const projected: QueryIntent = {
					type: 'select',
					from: 'posts',
					select: { type: 'fields', fields: ['id', 'score'] },
				};
				const base = {
					table: 'narrow',
					source: 'fallback',
					sourceQuery: { ...projected, where: eq('id', 11) },
				} as const;
				for (const { id, rows } of [
					{ id: 17, rows: [] },
					{ id: 11, rows: [{ id: 11, score: 42 }] },
				]) {
					const copy = { ...base, where: eq('id', id) };
					const compiled = adapter.compile({
						bindings: new Map([['peer', projected]]),
						mutation:
							type === 'insert_from'
								? { ...copy, type }
								: { ...copy, type, conflictColumns: ['id'] },
					});
					const onConflict =
						type === 'upsert_from'
							? ' ON CONFLICT (id) DO UPDATE SET score = excluded.score'
							: '';
					expect([compiled.sql, compiled.parameters]).toStrictEqual([
						`WITH peer AS (SELECT posts.id, posts.score FROM posts), __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = $2${onConflict}`,
						[11, id],
					]);
					await adapter.execute(compiled);
					expect(
						(await fixture.query('SELECT id, score FROM narrow')).rows,
					).toStrictEqual(rows);
				}
			},
		);

		it.each(['insert_from', 'upsert_from'] as const)(
			'requires the producer of an extracted writable binding for %s (#1601)',
			async (type) => {
				const { model } = schema(tables);
				const adapter = createPgAdapter(fixture, { model });
				await fixture.query(
					`INSERT INTO archive VALUES (99, 99, '${key9}', 2)`,
				);
				const operation =
					type === 'insert_from'
						? 'insert into narrow'
						: 'upsert into narrow on id';
				const parsed = compileNql(
					`insert into archive from posts where id = 1 | select id, score | bind picked
${operation} from picked | select id`,
					model,
				);
				const ast = parsed.ast;
				if (ast?.mutation?.type !== type)
					throw new Error(JSON.stringify(parsed.errors));
				const mutation = ast.mutation;
				expect(() =>
					mutation.type === 'insert_from'
						? adapter.compileInsertFrom(mutation)
						: adapter.compileUpsertFrom(mutation),
				).toThrow("Required NQL binding 'picked' is unavailable");
				expect(() => adapter.compile({ mutation })).toThrow(
					"Required NQL binding 'picked' is unavailable",
				);
				expect(
					(await fixture.query('SELECT id FROM narrow')).rows,
				).toStrictEqual([]);
				const compiled = adapter.compile(ast);
				const onConflict =
					type === 'upsert_from'
						? ' ON CONFLICT (id) DO UPDATE SET score = excluded.score'
						: '';
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH __dbsp_write_source_1 AS (INSERT INTO archive (id, score, key, uid) SELECT id AS id, score AS score, key AS key, uid AS uid FROM posts WHERE posts.id = $1 RETURNING archive.id AS id, archive.score AS score) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1${onConflict} RETURNING narrow.id AS id`,
					[1],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([{ id: 1 }]);
				expect(await archived()).toStrictEqual([
					first,
					{ id: 99, score: 99, key: key9, uid: 2 },
				]);
			},
		);

		it.each([
			{
				producer: 'posts | where id = 1 | select id, score | bind picked',
				binding:
					'picked AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1)',
				id: 1,
			},
			{
				producer:
					'insert into archive from posts where id = 2 | select id, score | bind picked',
				binding:
					'picked AS (INSERT INTO archive (id, score, key, uid) SELECT id AS id, score AS score, key AS key, uid AS uid FROM posts WHERE posts.id = $1 RETURNING archive.id AS id, archive.score AS score)',
				id: 2,
			},
		])(
			'requires the producer of an extracted read relay (#1603) $id',
			async ({ producer, binding, id }) => {
				await fixture.query(
					'CREATE TEMP TABLE picked (id int4, score int4); INSERT INTO picked VALUES (99, 99)',
				);
				const { model } = schema({ ...tables, picked: tables.narrow });
				const adapter = createPgAdapter(fixture, { model });
				const parsed = compileNql(
					`${producer}
picked | select id, score | bind relay
insert into narrow from relay | select id`,
					model,
				);
				const ast = parsed.ast;
				if (ast?.mutation?.type !== 'insert_from')
					throw new Error(JSON.stringify(parsed.errors));
				const mutation = ast.mutation;
				expect(() => adapter.compileInsertFrom(mutation)).toThrow(
					"Required NQL binding 'relay' is unavailable",
				);
				const relay = ast.bindings?.get('relay');
				if (relay === undefined) throw new Error('Expected the read relay');
				expect(() =>
					adapter.compile({ mutation, bindings: new Map([['relay', relay]]) }),
				).toThrow("Required NQL binding 'picked' is unavailable");
				expect(
					(await fixture.query('SELECT id FROM narrow')).rows,
				).toStrictEqual([]);
				const compiled = adapter.compile(ast);
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH ${binding}, __dbsp_write_source_1 AS (SELECT picked.id, picked.score FROM picked) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id`,
					[id],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([{ id }]);
			},
		);

		it('requires a WHERE peer even if the extracted source query is independent (#1605)', async () => {
			await fixture.query(
				'CREATE TEMP TABLE picked (id int4); INSERT INTO picked VALUES (2)',
			);
			const { model } = schema({ ...tables, picked: { id } });
			const adapter = createPgAdapter(fixture, { model });
			const parsed = compileNql(
				`posts | where id = 1 | select id | bind picked
posts | select id, score | bind independent
insert into narrow from independent where id in (picked) | select id`,
				model,
			);
			const ast = parsed.ast;
			if (ast?.mutation?.type !== 'insert_from')
				throw new Error(JSON.stringify(parsed.errors));
			const mutation = ast.mutation;
			expect(() => adapter.compile({ mutation })).toThrow(
				"Required NQL binding 'picked' is unavailable",
			);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
			const compiled = adapter.compile(ast);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH picked AS (SELECT posts.id FROM posts WHERE posts.id = $1), __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = ANY (SELECT picked_subq_0.id FROM picked AS picked_subq_0) RETURNING narrow.id AS id',
				[1],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([{ id: 1 }]);
		});

		it.each(['raw', 'issued'] as const)(
			'keeps a supplied %s source beside a later recursive namesake (#1604)',
			async (kind) => {
				await fixture.query(
					'CREATE TEMP TABLE seed (id int4, score int4); INSERT INTO seed VALUES (2, 99)',
				);
				const definition = schema({ ...tables, seed: tables.narrow });
				const adapter = createPgAdapter(fixture, { model: definition.model });
				const fields = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id', 'score'] },
				});
				const filtered = schema(tables, undefined, {
					defaultFilters: { posts: eq('score', 1) },
				});
				const issued = createOrm({ schema: filtered, adapter })
					.select('posts')
					.columns(['id', 'score'])
					.where(gt('id', 0))
					.asExpr('copy').intent;
				if (issued.kind !== 'subquery')
					throw new Error('Expected an issued read');
				const compiled = adapter.compile({
					bindings: new Map([['written', fields('narrow')]]),
					mutationBindings: new Map([
						[
							'written',
							{
								type: 'insert_from',
								table: 'narrow',
								source: 'posts',
								sourceQuery:
									kind === 'issued'
										? issued.query
										: { ...fields('posts'), where: eq('id', 1) },
								returning: ['id', 'score'],
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'posts',
								base: fields('seed'),
								step: fields('posts'),
								unionAll: false,
							},
						],
						query: fields('written'),
					},
				});
				const expected =
					kind === 'issued'
						? {
								condition: 'posts.score = $1 AND posts.id > $2',
								parameters: [1, 0],
								rows: [{ id: 2, score: 1 }],
							}
						: {
								condition: 'posts.id = $1',
								parameters: [1],
								rows: [{ id: 1, score: 0 }],
							};
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH RECURSIVE written AS (WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE ${expected.condition}) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score), __dbsp_write_source_2 AS (SELECT seed.id, seed.score FROM seed UNION SELECT __dbsp_write_source_2.id, __dbsp_write_source_2.score FROM __dbsp_write_source_2) SELECT written.id, written.score FROM written`,
					expected.parameters,
				]);
				expect(await adapter.execute(compiled)).toStrictEqual(expected.rows);
				expect(
					(await fixture.query('SELECT id, score FROM narrow')).rows,
				).toStrictEqual(expected.rows);
			},
		);

		it.each(['insert_from', 'upsert_from'] as const)(
			'keeps physical and local ranges in the separate scopes of %s',
			async (type) => {
				await fixture.query(`
					CREATE TEMP TABLE seed (id int4, score int4);
					CREATE TEMP TABLE peer (id int4, score int4);
					CREATE TEMP TABLE source_rows (id int4, score int4);
					INSERT INTO seed VALUES (1, 90), (2, 91);
					INSERT INTO peer VALUES (2, 40);
					INSERT INTO source_rows VALUES (1, 50), (2, 60)
				`);
				const { model } = schema({
					...tables,
					seed: tables.narrow,
					peer: tables.narrow,
					sourceRows: tables.narrow,
				});
				const adapter = createPgAdapter(fixture, {
					model,
					dbCasing: 'snake_case',
				});
				const fields = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id', 'score'] },
				});
				const firstPost = { ...fields('posts'), where: eq('id', 1) };
				const write = {
					table: 'narrow',
					columns: ['id', 'score'],
					returning: ['id', 'score'],
					...(type === 'upsert_from'
						? { type, conflictColumns: ['id'] }
						: { type }),
				} as const;
				const conflict =
					type === 'upsert_from'
						? ' ON CONFLICT (id) DO UPDATE SET score = excluded.score'
						: '';
				const predicate = adapter.compile({
					bindings: new Map([
						['control', { ...fields('seed'), where: eq('id', 1) }],
						['written', fields('narrow')],
					]),
					mutationBindings: new Map([
						[
							'written',
							{
								...write,
								source: 'posts',
								sourceKind: 'declared',
								where: inSubquery(
									'id',
									subquery('posts').where(eq('id', 1)).select('id'),
								),
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'posts',
								base: { ...fields('seed'), where: eq('id', 2) },
								step: fields('posts'),
								unionAll: false,
							},
						],
						query: fields('written'),
					},
				});
				expect
					.soft([predicate.sql, predicate.parameters])
					.toStrictEqual([
						`WITH RECURSIVE control AS (SELECT seed.id, seed.score FROM seed WHERE seed.id = $1), written AS (INSERT INTO narrow (id, score) SELECT posts.id AS id, posts.score AS score FROM posts WHERE posts.id = ANY (SELECT posts_subq_0.id FROM posts AS posts_subq_0 WHERE posts_subq_0.id = $2)${conflict} RETURNING narrow.id AS id, narrow.score AS score), __dbsp_write_source_1 AS (SELECT seed.id, seed.score FROM seed WHERE seed.id = $3 UNION SELECT __dbsp_write_source_1.id, __dbsp_write_source_1.score FROM __dbsp_write_source_1) SELECT written.id, written.score FROM written`,
						[1, 1, 2],
					]);
				expect
					.soft(await adapter.execute(predicate))
					.toStrictEqual([{ id: 1, score: 0 }]);
				await fixture.query('TRUNCATE narrow');

				const ordinary = adapter.compile({
					bindings: new Map([
						['peer', firstPost],
						['written', fields('narrow')],
					]),
					mutationBindings: new Map([
						['written', { ...write, source: 'peer' }],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{ kind: 'simpleCte', name: 'witness', query: fields('peer') },
							{ kind: 'simpleCte', name: 'peer', query: fields('peer') },
						],
						query: {
							...fields('witness'),
							select: {
								type: 'expressions',
								columns: [
									exprRef('witness.id').as('id').intent,
									exprRef('peer.score').as('finalScore').intent,
								],
							},
							joins: [{ type: 'inner', table: 'peer', on: eq('peer.id', 2) }],
						},
					},
				});
				expect
					.soft([ordinary.sql, ordinary.parameters])
					.toStrictEqual([
						`WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1), written AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1${conflict} RETURNING narrow.id AS id, narrow.score AS score), witness AS (SELECT __dbsp_write_source_1.id, __dbsp_write_source_1.score FROM __dbsp_write_source_1), peer AS (SELECT peer.id, peer.score FROM peer) SELECT witness.id AS id, peer.score AS "finalScore" FROM witness JOIN peer AS peer ON peer.id = $2`,
						[1, 2],
					]);
				expect
					.soft(await adapter.execute(ordinary))
					.toStrictEqual([{ id: 1, finalScore: 40 }]);
				expect
					.soft((await fixture.query('SELECT id, score FROM narrow')).rows)
					.toStrictEqual([{ id: 1, score: 0 }]);
				await fixture.query('TRUNCATE narrow');

				const opaque = adapter.compile({
					bindings: new Map([
						['peer', firstPost],
						['written', fields('narrow')],
					]),
					mutationBindings: new Map([
						['written', { ...write, source: 'peer' }],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [{ kind: 'simpleCte', name: 'peer', query: fields('seed') }],
						query: {
							...fields('peer'),
							select: { type: 'expressions', columns: [raw('1', 'id').intent] },
						},
					},
				});
				expect
					.soft([opaque.sql, opaque.parameters])
					.toStrictEqual([
						`WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1), written AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1${conflict} RETURNING narrow.id AS id, narrow.score AS score), peer AS (SELECT seed.id, seed.score FROM seed) SELECT 1 AS id FROM peer`,
						[1],
					]);
				expect
					.soft(await adapter.execute(opaque))
					.toStrictEqual([{ id: 1 }, { id: 1 }]);
				await fixture.query('TRUNCATE narrow');

				const retained = adapter.compile({
					bindings: new Map([
						['peer', { ...fields('peer'), where: eq('id', 2) }],
						['written', fields('narrow')],
					]),
					mutationBindings: new Map([
						['written', { ...write, source: 'peer' }],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'peer',
								base: { ...fields('seed'), where: eq('id', 2) },
								step: fields('peer'),
								unionAll: false,
							},
						],
						query: fields('written'),
					},
				});
				expect
					.soft([retained.sql, retained.parameters])
					.toStrictEqual([
						`WITH RECURSIVE __dbsp_write_source_1 AS (SELECT peer.id, peer.score FROM peer WHERE peer.id = $1), written AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1${conflict} RETURNING narrow.id AS id, narrow.score AS score), __dbsp_write_source_2 AS (SELECT seed.id, seed.score FROM seed WHERE seed.id = $2 UNION SELECT __dbsp_write_source_2.id, __dbsp_write_source_2.score FROM __dbsp_write_source_2) SELECT written.id, written.score FROM written`,
						[2, 2],
					]);
				expect
					.soft(await adapter.execute(retained))
					.toStrictEqual([{ id: 2, score: 40 }]);
				await fixture.query('TRUNCATE narrow');

				const supplied = adapter.compile({
					bindings: new Map([
						['source_rows', { ...fields('seed'), where: eq('id', 1) }],
					]),
					mutation: {
						...write,
						source: 'copy',
						sourceQuery: fields('sourceRows'),
						where: inSubquery('id', subquery('source_rows').select('id')),
					},
				});
				expect
					.soft([supplied.sql, supplied.parameters])
					.toStrictEqual([
						`WITH __dbsp_write_source_2 AS (SELECT seed.id, seed.score FROM seed WHERE seed.id = $1), __dbsp_write_source_1 AS (SELECT source_rows.id, source_rows.score FROM source_rows) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = ANY (SELECT source_rows_subq_0.id FROM __dbsp_write_source_2 AS source_rows_subq_0)${conflict} RETURNING narrow.id AS id, narrow.score AS score`,
						[1],
					]);
				expect(await adapter.execute(supplied)).toStrictEqual([
					{ id: 1, score: 50 },
				]);
			},
		);

		it('preserves local peers inside supplied read bodies', async () => {
			await fixture.query(`
				CREATE TEMP TABLE seed (id int4, score int4);
				CREATE TEMP TABLE peer (id int4, score int4);
				CREATE TEMP TABLE source_rows (id int4, score int4);
				INSERT INTO seed VALUES (1, 90), (2, 91);
				INSERT INTO peer VALUES (3, 75);
				INSERT INTO source_rows VALUES (1, 50), (2, 60)
			`);
			const definition = schema({
				...tables,
				seed: tables.narrow,
				peer: tables.narrow,
				sourceRows: tables.narrow,
			});
			const adapter = createPgAdapter(fixture, {
				model: definition.model,
				dbCasing: 'snake_case',
			});
			const db = createOrm({ schema: definition, adapter });
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const write = {
				type: 'insert_from',
				table: 'narrow',
				columns: ['id', 'score'],
				returning: ['id', 'score'],
				source: 'copy',
			} as const;
			const peer = db
				.select('peer')
				.columns(['id', 'score'])
				.asExpr('read').intent;
			const qualified = db
				.withSchema('pg_temp')
				.select('sourceRows')
				.columns(['id', 'score'])
				.where(inSubquery('id', subquery('source_rows').select('id')))
				.asExpr('read').intent;
			if (peer.kind !== 'subquery' || qualified.kind !== 'subquery')
				throw new Error('Expected the issued reads');
			const recursive = adapter.compile({
				bindings: new Map([['written', fields('narrow')]]),
				mutationBindings: new Map([
					['written', { ...write, sourceQuery: peer.query }],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'peer',
							base: {
								...fields('seed'),
								where: eq('id', 2),
								select: {
									type: 'expressions',
									columns: [
										exprRef('seed.id').as('id').intent,
										exprRef('seed.score').as('score').intent,
									],
								},
							},
							step: fields('peer'),
							unionAll: false,
						},
					],
					query: fields('written'),
				},
			});
			expect
				.soft([recursive.sql, recursive.parameters])
				.toStrictEqual([
					'WITH RECURSIVE written AS (WITH __dbsp_write_source_1 AS (SELECT peer.id, peer.score FROM peer) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score), peer AS (SELECT seed.id AS id, seed.score AS score FROM seed WHERE seed.id = $1 UNION SELECT peer.id, peer.score FROM peer) SELECT written.id, written.score FROM written',
					[2],
				]);
			expect(await adapter.execute(recursive)).toStrictEqual([
				{ id: 2, score: 91 },
			]);
			const scoped = adapter.compile(
				{
					bindings: new Map([
						['source_rows', { ...fields('seed'), where: eq('id', 1) }],
					]),
					mutation: { ...write, sourceQuery: qualified.query },
				},
				{ schemaName: 'pg_temp' },
			);
			expect
				.soft([scoped.sql, scoped.parameters])
				.toStrictEqual([
					'WITH source_rows AS (SELECT seed.id, seed.score FROM pg_temp.seed WHERE seed.id = $1), __dbsp_write_source_1 AS (SELECT source_rows.id, source_rows.score FROM pg_temp.source_rows WHERE source_rows.id = ANY (SELECT source_rows_subq_0.id FROM source_rows AS source_rows_subq_0)) INSERT INTO pg_temp.narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score',
					[1],
				]);
			expect(await adapter.execute(scoped)).toStrictEqual([
				{ id: 1, score: 50 },
			]);
		});

		it('refuses an ambiguous supplied physical root before writing', async () => {
			await fixture.query(`
				CREATE TEMP TABLE seed (id int4, score int4);
				CREATE TEMP TABLE picked (id int4, score int4);
				INSERT INTO seed VALUES (2, 91);
				INSERT INTO picked VALUES (1, 30), (2, 60)
			`);
			const definition = schema({ ...tables, seed: tables.narrow });
			const issuer = schema({ picked: tables.narrow }, undefined, {
				defaultFilters: { picked: eq('id', 1) },
			});
			const adapter = createPgAdapter(fixture, { model: definition.model });
			const db = createOrm({ schema: issuer, adapter });
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const query = db
				.select('picked')
				.columns(['id', 'score'])
				.asExpr('read').intent;
			const nested = db
				.withSchema('pg_temp')
				.select('picked')
				.columns(['id', 'score'])
				.where(inSubquery('id', subquery('picked').select('id')))
				.asExpr('read').intent;
			if (query.kind !== 'subquery' || nested.kind !== 'subquery')
				throw new Error('Expected the issued reads');
			const compile = (
				name: string,
				sourceQuery: QueryIntent,
				model = definition.model,
				schemaName?: string,
			) =>
				adapter.compile(
					{
						bindings: new Map([['written', fields('narrow')]]),
						mutationBindings: new Map([
							[
								'written',
								{
									type: 'insert_from',
									table: 'narrow',
									source: 'picked',
									sourceQuery,
									columns: ['id', 'score'],
									returning: ['id', 'score'],
								},
							],
						]),
						cteQuery: {
							kind: 'cteQuery',
							ctes: [
								{
									kind: 'rawCte',
									name,
									base: {
										...fields('seed'),
										select: {
											type: 'expressions',
											columns: [
												exprRef('id').as('id').intent,
												exprRef('score').as('score').intent,
											],
										},
									},
									step: fields(name),
									unionAll: false,
								},
							],
							query: fields('written'),
						},
					},
					{ model, ...(schemaName !== undefined && { schemaName }) },
				);
			expect(() => compile('picked', query.query)).toThrow(
				"The supplied read of 'picked' cannot be distinguished from its recursive namesake",
			);
			const both = schema({
				...tables,
				seed: tables.narrow,
				picked: tables.narrow,
			});
			expect(() =>
				compile('picked', nested.query, both.model, 'pg_temp'),
			).toThrow(
				"The supplied read of 'picked' cannot be distinguished from its recursive namesake",
			);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
			const control = compile('walk', query.query);
			expect([control.sql, control.parameters]).toStrictEqual([
				'WITH RECURSIVE written AS (WITH __dbsp_write_source_1 AS (SELECT picked.id, picked.score FROM picked WHERE picked.id = $1) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score), walk AS (SELECT id AS id, score AS score FROM seed UNION SELECT walk.id, walk.score FROM walk) SELECT written.id, written.score FROM written',
				[1],
			]);
			expect(await adapter.execute(control)).toStrictEqual([
				{ id: 1, score: 30 },
			]);
		});

		it('keeps a writable producer and a homonymous recursive final CTE (#1597)', async () => {
			await fixture.query(
				'CREATE TEMP TABLE seed (id int4, score int4); INSERT INTO seed VALUES (1, 0), (2, 0)',
			);
			const { model } = schema({ ...tables, seed: tables.narrow });
			const adapter = createPgAdapter(fixture, { model });
			const parsed = compileNql(
				`insert into archive from posts where id = 2 | select id, score | bind written
insert into narrow from written | select id, score | bind copied
copied | select id, score`,
				model,
			);
			const ast = parsed.ast;
			if (ast?.query === undefined)
				throw new Error(JSON.stringify(parsed.errors));
			const { query, ...bundle } = ast;
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const compiled = adapter.compile({
				...bundle,
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'written',
							base: fields('seed'),
							step: fields('written'),
							unionAll: false,
						},
					],
					query: {
						...query,
						select: {
							type: 'expressions',
							columns: [
								exprRef('copied.id').as('id').intent,
								exprRef('copied.score').as('copiedScore').intent,
								exprRef('walk.score').as('recursiveScore').intent,
							],
						},
						joins: [
							{
								type: 'inner',
								table: 'written',
								alias: 'walk',
								on: eq('copied.id', exprRef('walk.id')),
							},
						],
					},
				},
			});
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH RECURSIVE __dbsp_write_source_1 AS (INSERT INTO archive (id, score, key, uid) SELECT id AS id, score AS score, key AS key, uid AS uid FROM posts WHERE posts.id = $1 RETURNING archive.id AS id, archive.score AS score), copied AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score), written AS (SELECT seed.id, seed.score FROM seed UNION SELECT written.id, written.score FROM written) SELECT copied.id AS id, copied.score AS "copiedScore", walk.score AS "recursiveScore" FROM copied JOIN written AS walk ON copied.id = walk.id',
				[2],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ id: 2, copiedScore: 1, recursiveScore: 0 },
			]);
			expect(await archived()).toStrictEqual([second]);
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 2, score: 1 }]);
		});

		it('keeps the physical WHERE address beside an aliased CTE output (#1606)', async () => {
			await fixture.query(`
				CREATE TEMP TABLE source_rows (id int4, score_value int4);
				CREATE TEMP TABLE seed (id int4, score_value int4);
				CREATE TEMP TABLE sink (id int4, score_value int4);
				INSERT INTO source_rows VALUES (1, 0), (2, 1), (3, 0);
				INSERT INTO seed VALUES (1, 3), (2, 3), (3, 4), (4, 3)
			`);
			const columns = { id, scoreValue: 'integer' } as const;
			const { model } = schema({
				sourceRows: columns,
				seed: columns,
				sink: columns,
			});
			const adapter = createPgAdapter(fixture, {
				model,
				dbCasing: 'snake_case',
			});
			const parsed = compileNql(
				`seed | select id, scoreValue as scoreValue | bind source_rows
insert into sink from sourceRows where scoreValue = 0 and id in (source_rows | where scoreValue = 3 | select id) | select id, scoreValue`,
				model,
			);
			if (!parsed.ast) throw new Error(JSON.stringify(parsed.errors));
			const compiled = adapter.compile(parsed.ast, {
				schemaName: 'pg_temp',
				defaultFilters: { sourceRows: eq('scoreValue', 0) },
			});
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH source_rows AS (SELECT seed.id, seed.score_value AS "scoreValue" FROM pg_temp.seed) INSERT INTO pg_temp.sink (id, score_value) SELECT id AS id, score_value AS score_value FROM pg_temp.source_rows WHERE source_rows.score_value = $1 AND source_rows.score_value = $2 AND source_rows.id = ANY (SELECT source_rows_subq_0.id FROM source_rows AS source_rows_subq_0 WHERE source_rows_subq_0."scoreValue" = $3) RETURNING sink.id AS id, sink.score_value AS "scoreValue"',
				[0, 0, 3],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ id: 1, scoreValue: 0 },
			]);
			expect(
				(await fixture.query('SELECT id, score_value FROM sink')).rows,
			).toStrictEqual([{ id: 1, score_value: 0 }]);
		});

		it('keeps an extracted relation predicate from substituting a physical WHERE peer (#1605)', async () => {
			const { model } = schema(tables);
			const adapter = createPgAdapter(fixture, { model });
			const parsed = compileNql(
				`users | where id = 2 | select id, email | bind users
posts | select id, score, key, uid | bind chosen
insert into archive from chosen where some(author).email = 'a@x' | select id`,
				model,
			);
			const ast = parsed.ast;
			if (ast?.mutation?.type !== 'insert_from')
				throw new Error(JSON.stringify(parsed.errors));
			const mutation = ast.mutation;
			expect(() => adapter.compile({ mutation })).toThrow(
				"Required NQL binding 'users' is unavailable",
			);
			const compiled = adapter.compile(ast);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH users AS (SELECT users.id, users.email FROM users WHERE users.id = $1), __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE __dbsp_write_source_1.uid = users_exists_0.id AND users_exists_0.email = $2) RETURNING archive.id AS id',
				[2, 'a@x'],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([]);
			expect(await archived()).toStrictEqual([]);
		});

		it('requires a binding referenced only by a dotted write condition (#1605)', async () => {
			const { model } = schema(tables);
			const adapter = createPgAdapter(fixture, { model });
			const parsed = compileNql(
				`users | where id = 2 | select id, email | bind users
insert into archive from posts where author.email = 'a@x' | select id`,
				model,
			);
			const ast = parsed.ast;
			if (ast?.mutation?.type !== 'insert_from')
				throw new Error(JSON.stringify(parsed.errors));
			const mutation = ast.mutation;
			expect(() => adapter.compile({ mutation })).toThrow(
				"Required NQL binding 'users' is unavailable",
			);
			const compiled = adapter.compile(ast);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH users AS (SELECT users.id, users.email FROM users WHERE users.id = $1) INSERT INTO archive (id, score, key, uid) SELECT id AS id, score AS score, key AS key, uid AS uid FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.uid = users_exists_0.id AND users_exists_0.email = $2) RETURNING archive.id AS id',
				[2, 'a@x'],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([]);
			expect(await archived()).toStrictEqual([]);
		});

		it.each(['some(author).email', 'author.email'])(
			'checks %s inside a detached write source read (#1603)',
			async (field) => {
				const { model } = schema(tables);
				const adapter = createPgAdapter(fixture, { model });
				const parsed = compileNql(
					`users | where id = 2 | select id, email | bind users
posts | where ${field} = 'a@x' | select id, score, key, uid | bind chosen
insert into archive from chosen | select id`,
					model,
				);
				const ast = parsed.ast;
				const mutation = ast?.mutation;
				const chosen = ast?.bindings?.get('chosen');
				if (!ast || mutation?.type !== 'insert_from' || !chosen)
					throw new Error(JSON.stringify(parsed.errors));
				expect(() => adapter.compile({ mutation })).toThrow(
					"Required NQL binding 'chosen' is unavailable",
				);
				expect(() =>
					adapter.compile({
						mutation,
						bindings: new Map([['chosen', chosen]]),
					}),
				).toThrow("Required NQL binding 'users' is unavailable");
				const compiled = adapter.compile(ast);
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					'WITH users AS (SELECT users.id, users.email FROM users WHERE users.id = $1), __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.uid = users_exists_0.id AND users_exists_0.email = $2)) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 RETURNING archive.id AS id',
					[2, 'a@x'],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([]);
				expect(await archived()).toStrictEqual([]);
			},
		);

		it('does not execute a shadowed predecessor of a captured writable binding', async () => {
			const { model } = schema(tables);
			const adapter = createPgAdapter(fixture, { model });
			const parsed = compileNql(
				`insert into archive from posts where id = 1 | select id, score | bind first
insert into narrow from first | select id, score | bind second
second | select id, score`,
				model,
			);
			if (!parsed.ast?.query) throw new Error(JSON.stringify(parsed.errors));
			const { query, ...bundle } = parsed.ast;
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const compiled = adapter.compile({
				...bundle,
				runtimeBindings: new Map([
					[
						'second',
						{
							columns: ['id', 'score'],
							rows: [{ id: 21, score: 9 }],
							columnTypes: {
								id: { kind: 'column', type: 'integer' },
								score: { kind: 'column', type: 'integer' },
							},
						},
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'first',
							base: fields('posts'),
							step: fields('first'),
							unionAll: false,
						},
					],
					query,
				},
			});
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH RECURSIVE second(id, score) AS (SELECT NULL::integer AS id, NULL::integer AS score WHERE false UNION ALL VALUES (CAST($1 AS integer), CAST($2 AS integer))), first AS (SELECT posts.id, posts.score FROM posts UNION SELECT first.id, first.score FROM first) SELECT second.id, second.score FROM second',
				[21, 9],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ id: 21, score: 9 },
			]);
			expect(await archived()).toStrictEqual([]);
		});

		it('keeps named physical columns when the bundle adds an exact logical namesake', async () => {
			await fixture.query(`
				CREATE TEMP TABLE picked (id int4, score int4);
				CREATE TEMP TABLE reversed (score int4, id int4);
				INSERT INTO picked VALUES (11, 42)
			`);
			const { model } = schema({
				...tables,
				picked: tables.narrow,
				reversed: { score: 'integer', id },
			});
			const adapter = createPgAdapter(fixture, { model });
			const parsed = compileNql(
				'insert into reversed from picked where id = 11 | select id, score',
				model,
			);
			if (!parsed.ast) throw new Error(JSON.stringify(parsed.errors));
			const compiled = adapter.compile({
				...parsed.ast,
				bindings: new Map([
					[
						'picked',
						{
							type: 'select',
							from: 'posts',
							select: { type: 'fields', fields: ['id', 'score'] },
						},
					],
				]),
			});
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts) INSERT INTO reversed (score, id) SELECT score AS score, id AS id FROM picked WHERE picked.id = $1 RETURNING reversed.id AS id, reversed.score AS score',
				[11],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ id: 11, score: 42 },
			]);
			expect(
				(await fixture.query('SELECT id, score FROM reversed')).rows,
			).toStrictEqual([{ id: 11, score: 42 }]);
		});

		it('keeps the physical root of a supplied source query beside a recursive namesake (#1604)', async () => {
			await fixture.query(
				'CREATE TEMP TABLE picked (id int4, score int4); INSERT INTO picked VALUES (11, 42)',
			);
			const { model } = schema({ ...tables, picked: tables.narrow });
			const adapter = createPgAdapter(fixture, { model });
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const compiled = adapter.compile({
				bindings: new Map([['written', fields('narrow')]]),
				mutationBindings: new Map([
					[
						'written',
						{
							type: 'insert_from',
							table: 'narrow',
							source: 'picked',
							sourceQuery: { ...fields('picked'), where: eq('id', 11) },
							returning: ['id', 'score'],
						},
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'picked',
							base: fields('posts'),
							step: fields('picked'),
							unionAll: false,
						},
					],
					query: fields('written'),
				},
			});
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH RECURSIVE written AS (WITH __dbsp_write_source_1 AS (SELECT picked.id, picked.score FROM picked WHERE picked.id = $1) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score), __dbsp_write_source_2 AS (SELECT posts.id, posts.score FROM posts UNION SELECT __dbsp_write_source_2.id, __dbsp_write_source_2.score FROM __dbsp_write_source_2) SELECT written.id, written.score FROM written',
				[11],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ id: 11, score: 42 },
			]);
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 11, score: 42 }]);
		});

		it.each(['membership', 'scalar', 'wrapped scalar'] as const)(
			'keeps a legacy WHERE %s peer beside a recursive namesake (#1614)',
			async (kind) => {
				const definition = schema({ ...tables, peer: { id } });
				const { model } = definition;
				const adapter = createPgAdapter(fixture, { model });
				const scalar = createOrm({ schema: definition, adapter })
					.select('peer')
					.columns(['id'])
					.asExpr('read');
				const ids = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id'] },
				});
				const compiled = adapter.compile({
					bindings: new Map([
						['peer', { ...ids('posts'), where: eq('id', 1) }],
						['written', ids('narrow')],
					]),
					mutationBindings: new Map([
						[
							'written',
							{
								type: 'insert_from',
								table: 'narrow',
								source: 'posts',
								columns: ['id', 'score'],
								where:
									kind === 'membership'
										? inSubquery('id', subquery('peer').select('id'))
										: eq(
												'id',
												kind === 'wrapped scalar' ? fn('abs', scalar) : scalar,
											),
								returning: ['id'],
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'peer',
								base: { ...ids('posts'), where: eq('id', 2) },
								step: ids('peer'),
								unionAll: false,
							},
						],
						query: {
							...ids('written'),
							select: {
								type: 'expressions',
								columns: [
									exprRef('written.id').as('id').intent,
									exprRef('witness.id').as('recursiveId').intent,
								],
							},
							joins: [
								{
									type: 'inner',
									table: 'peer',
									alias: 'witness',
									on: eq('witness.id', 2),
								},
							],
						},
					},
				});
				const condition =
					kind === 'membership'
						? 'posts.id = ANY (SELECT peer_subq_0.id FROM __dbsp_write_source_1 AS peer_subq_0)'
						: kind === 'wrapped scalar'
							? 'posts.id = abs((SELECT peer_1.id FROM __dbsp_write_source_1 AS peer_1))'
							: 'posts.id = (SELECT peer_1.id FROM __dbsp_write_source_1 AS peer_1)';
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH RECURSIVE __dbsp_write_source_1 AS (SELECT posts.id FROM posts WHERE posts.id = $1), written AS (INSERT INTO narrow (id, score) SELECT posts.id AS id, posts.score AS score FROM posts WHERE ${condition} RETURNING narrow.id AS id), peer AS (SELECT posts.id FROM posts WHERE posts.id = $2 UNION SELECT peer.id FROM peer) SELECT written.id AS id, witness.id AS "recursiveId" FROM written JOIN peer AS witness ON witness.id = $3`,
					[1, 2, 2],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ id: 1, recursiveId: 2 },
				]);
				expect(
					(await fixture.query('SELECT id, score FROM narrow')).rows,
				).toStrictEqual([{ id: 1, score: 0 }]);
			},
		);

		it('keeps a legacy dotted WHERE relation on the earlier peer (#1614)', async () => {
			await fixture.query(
				"CREATE TEMP TABLE candidates (id int4, email text); INSERT INTO candidates VALUES (1, 'a@x'), (2, 'a@x')",
			);
			const { model } = schema({
				...tables,
				candidates: { id, email: 'text' },
			});
			const adapter = createPgAdapter(fixture, { model });
			const fields = (from: string, ...columns: string[]): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: columns },
			});
			const authors = fields('candidates', 'id', 'email');
			const compiled = adapter.compile({
				bindings: new Map([
					['users', { ...authors, where: eq('id', 1) }],
					['written', fields('narrow', 'id')],
				]),
				mutationBindings: new Map([
					[
						'written',
						{
							type: 'insert_from',
							table: 'narrow',
							source: 'posts',
							columns: ['id', 'score'],
							where: eq('author.email', 'a@x'),
							returning: ['id'],
						},
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'users',
							base: { ...authors, where: eq('id', 2) },
							step: fields('users', 'id', 'email'),
							unionAll: false,
						},
					],
					query: fields('written', 'id'),
				},
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH RECURSIVE __dbsp_write_source_1 AS (SELECT candidates.id, candidates.email FROM candidates WHERE candidates.id = $1), written AS (INSERT INTO narrow (id, score) SELECT posts.id AS id, posts.score AS score FROM posts WHERE EXISTS (SELECT 1 FROM __dbsp_write_source_1 AS users_exists_0 WHERE posts.uid = users_exists_0.id AND users_exists_0.email = $2) RETURNING narrow.id AS id), users AS (SELECT candidates.id, candidates.email FROM candidates WHERE candidates.id = $3 UNION SELECT users.id, users.email FROM users) SELECT written.id FROM written',
					[1, 'a@x', 2],
				]);
			expect(await adapter.execute(compiled)).toStrictEqual([{ id: 1 }]);
		});

		it.each(['relay', 'body', 'body predicate'] as const)(
			'keeps the transitive legacy %s source beside a recursive namesake (#1619)',
			async (kind) => {
				await fixture.query(
					'CREATE TEMP TABLE peer (id int4, score int4); INSERT INTO peer VALUES (3, 73)',
				);
				const { model } = schema({ ...tables, peer: tables.narrow });
				const adapter = createPgAdapter(fixture, { model });
				const fields = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id', 'score'] },
				});
				const bindings = new Map<string, QueryIntent>([
					['peer', { ...fields('posts'), where: eq('id', 1) }],
				]);
				if (kind === 'relay') bindings.set('relay', fields('peer'));
				bindings.set('written', fields('narrow'));
				const mutation = {
					type: 'insert_from',
					table: 'narrow',
					columns: ['id', 'score'],
					returning: ['id', 'score'],
				} as const;
				const sourceQuery =
					kind === 'body predicate'
						? {
								...fields('posts'),
								where: inSubquery('id', subquery('peer').select('id')),
							}
						: fields('peer');
				const compiled = adapter.compile({
					bindings,
					mutationBindings: new Map([
						[
							'written',
							kind === 'relay'
								? { ...mutation, source: 'relay' }
								: { ...mutation, source: 'copy', sourceQuery },
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'peer',
								base: { ...fields('posts'), where: eq('id', 2) },
								step: fields('peer'),
								unionAll: false,
							},
						],
						query: fields('written'),
					},
				});
				const expectedSql =
					kind === 'relay'
						? 'WITH RECURSIVE __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1), relay AS (SELECT __dbsp_write_source_1.id, __dbsp_write_source_1.score FROM __dbsp_write_source_1), written AS (INSERT INTO narrow (id, score) SELECT relay.id AS id, relay.score AS score FROM relay RETURNING narrow.id AS id, narrow.score AS score), peer AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $2 UNION SELECT peer.id, peer.score FROM peer) SELECT written.id, written.score FROM written'
						: kind === 'body predicate'
							? 'WITH RECURSIVE __dbsp_write_source_2 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1), written AS (WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = ANY (SELECT peer_subq_0.id FROM __dbsp_write_source_2 AS peer_subq_0)) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score), peer AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $2 UNION SELECT peer.id, peer.score FROM peer) SELECT written.id, written.score FROM written'
							: 'WITH RECURSIVE __dbsp_write_source_2 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1), written AS (WITH __dbsp_write_source_1 AS (SELECT __dbsp_write_source_2.id, __dbsp_write_source_2.score FROM __dbsp_write_source_2) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id, narrow.score AS score), peer AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $2 UNION SELECT peer.id, peer.score FROM peer) SELECT written.id, written.score FROM written';
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					expectedSql,
					[1, 2],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ id: 1, score: 0 },
				]);
			},
		);

		it('refuses unresolved scopes in a legacy transitive write read', async () => {
			await fixture.query(
				'CREATE TEMP TABLE dep (id int4, score int4); INSERT INTO dep VALUES (3, 73)',
			);
			const { model } = schema({ ...tables, dep: tables.narrow });
			const adapter = createPgAdapter(fixture, { model });
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const recursive = (name: string) =>
				({
					kind: 'rawCte',
					name,
					base: { ...fields('posts'), where: eq('id', 2) },
					step: fields(name),
					unionAll: false,
				}) as const;
			const write = {
				type: 'insert_from',
				table: 'narrow',
				columns: ['id', 'score'],
				returning: ['id'],
			} as const;
			const filter = inSubquery('id', subquery('peer').select('id'));
			const count = {
				function: 'count',
				field: '*',
				as: 'score',
				filter,
			} as const;
			for (const select of [
				{ type: 'aggregate', fields: ['id'], aggregates: [count] },
				{
					type: 'expressions',
					columns: [
						exprRef('id').as('id').intent,
						{ kind: 'aggregate', ...count },
					],
				},
			] satisfies NonNullable<QueryIntent['select']>[]) {
				expect(() =>
					adapter.compile({
						bindings: new Map([
							['peer', { ...fields('posts'), where: eq('id', 1) }],
							['relay', { ...fields('posts'), select, groupBy: ['id'] }],
							['written', fields('narrow')],
						]),
						mutationBindings: new Map([
							['written', { ...write, source: 'relay' }],
						]),
						cteQuery: {
							kind: 'cteQuery',
							ctes: [recursive('peer')],
							query: fields('written'),
						},
					}),
				).toThrow(
					"The aggregate filter reads an earlier binding 'peer' with a final CTE namesake",
				);
			}
			expect(() =>
				adapter.compile({
					bindings: new Map([
						['relay', fields('dep')],
						['peer', fields('relay')],
						['written', fields('narrow')],
					]),
					mutationBindings: new Map([
						['written', { ...write, source: 'peer' }],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [recursive('peer'), recursive('dep')],
						query: fields('written'),
					},
				}),
			).toThrow(
				"The read binding 'relay' uses the physical table 'dep' with a recursive CTE namesake",
			);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
			const direct = adapter.compile({
				bindings: new Map([
					['observed', fields('dep')],
					['written', fields('narrow')],
				]),
				mutationBindings: new Map([
					['written', { ...write, source: 'observed' }],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [recursive('dep')],
					query: {
						type: 'select',
						from: 'written',
						select: { type: 'fields', fields: ['id'] },
					},
				},
			});
			expect([direct.sql, direct.parameters]).toStrictEqual([
				'WITH RECURSIVE observed AS (SELECT dep.id, dep.score FROM dep), written AS (INSERT INTO narrow (id, score) SELECT observed.id AS id, observed.score AS score FROM observed RETURNING narrow.id AS id), dep AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1 UNION SELECT dep.id, dep.score FROM dep) SELECT written.id FROM written',
				[2],
			]);
			expect(await adapter.execute(direct)).toStrictEqual([{ id: 2 }]);
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 2, score: 1 }]);
		});

		it('refuses conflicting column labels in the body of an ordinary CTE namesake', async () => {
			await fixture.query(
				'CREATE TEMP TABLE coded (id int4, score_value int4); INSERT INTO coded VALUES (2, 45)',
			);
			const { model } = schema({
				...tables,
				coded: { id, scoreValue: 'integer' },
			});
			const adapter = createPgAdapter(fixture, {
				model,
				dbCasing: 'snake_case',
			});
			const source: QueryIntent = {
				type: 'select',
				from: 'coded',
				select: { type: 'fields', fields: ['id', 'scoreValue'] },
			};
			expect(() =>
				adapter.compile({
					bindings: new Map([
						[
							'coded',
							{
								...source,
								from: 'posts',
								select: {
									type: 'expressions',
									columns: [
										exprRef('id').as('id').intent,
										exprRef('score').as('scoreValue').intent,
									],
								},
							},
						],
						[
							'written',
							{
								...source,
								from: 'narrow',
								select: { type: 'fields', fields: ['id'] },
							},
						],
					]),
					mutationBindings: new Map([
						[
							'written',
							{
								type: 'insert_from',
								table: 'narrow',
								source: 'coded',
								columns: ['id'],
								returning: ['id'],
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [{ kind: 'simpleCte', name: 'coded', query: source }],
						query: source,
					},
				}),
			).toThrow(
				"The CTE 'coded' reads column 'scoreValue' with different physical and binding labels",
			);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
		});

		it('keeps legacy recursive insert and upsert admission without a supplied body', async () => {
			const { model } = schema(tables);
			const adapter = createPgAdapter(fixture, { model });
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const source = { table: 'narrow', source: 'only_cte', returning: ['id'] };
			const insert = { type: 'insert_from', ...source } as const;
			const upsert = {
				type: 'upsert_from',
				...source,
				conflictColumns: ['id'],
			} as const;
			const bundle = (
				mutation: typeof insert | typeof upsert,
			): CompiledNqlQuery => ({
				bindings: new Map([['written', fields('narrow')]]),
				mutationBindings: new Map([['written', mutation]]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'only_cte',
							base: fields('posts'),
							step: fields('only_cte'),
							unionAll: false,
						},
					],
					query: {
						type: 'select',
						from: 'written',
						select: { type: 'fields', fields: ['id'] },
						orderBy: [{ field: 'id', direction: 'asc' }],
					},
				},
			});
			expect(() => adapter.compile(bundle(insert))).toThrow(
				"source 'only_cte' is missing from the model",
			);
			const columns = ['id', 'score'];
			for (const mutation of [
				{ ...insert, columns },
				upsert,
				{ ...upsert, columns },
			]) {
				await fixture.query('TRUNCATE narrow');
				const compiled = adapter.compile(bundle(mutation));
				const conflict =
					mutation.type === 'upsert_from'
						? ' ON CONFLICT (id) DO UPDATE SET score = excluded.score'
						: '';
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH RECURSIVE written AS (INSERT INTO narrow (id, score) SELECT only_cte.id AS id, only_cte.score AS score FROM only_cte${conflict} RETURNING narrow.id AS id), only_cte AS (SELECT posts.id, posts.score FROM posts UNION SELECT only_cte.id, only_cte.score FROM only_cte) SELECT written.id FROM written ORDER BY written.id ASC`,
					[],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ id: 1 },
					{ id: 2 },
				]);
				expect(
					(await fixture.query('SELECT id, score FROM narrow ORDER BY id'))
						.rows,
				).toStrictEqual([
					{ id: 1, score: 0 },
					{ id: 2, score: 1 },
				]);
			}
		});

		it('keeps legacy recursive upsert inference when a second source query needs assembly (#1615)', async () => {
			const { model } = schema(tables);
			const adapter = createPgAdapter(fixture, { model });
			const fields = (from: string, ...columns: string[]): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: columns },
			});
			const picked = fields('posts', 'id', 'score', 'key', 'uid');
			const compiled = adapter.compile({
				bindings: new Map([
					['copied', fields('archive', 'id')],
					['written', fields('narrow', 'id')],
				]),
				mutationBindings: new Map([
					[
						'copied',
						{
							type: 'insert_from',
							table: 'archive',
							source: 'bridge',
							sourceQuery: { ...picked, where: eq('id', 2) },
							returning: ['id'],
						},
					],
					[
						'written',
						{
							type: 'upsert_from',
							table: 'narrow',
							source: 'later',
							conflictColumns: ['id'],
							returning: ['id'],
						},
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'later',
							base: fields('posts', 'id', 'score', 'uid'),
							step: fields('later', 'id', 'score', 'uid'),
							unionAll: false,
						},
					],
					query: {
						...fields('written', 'id'),
						orderBy: [{ field: 'id', direction: 'asc' }],
					},
				},
			});
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH RECURSIVE copied AS (WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts WHERE posts.id = $1) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 RETURNING archive.id AS id), written AS (INSERT INTO narrow (id, score) SELECT later.id AS id, later.score AS score FROM later ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING narrow.id AS id), later AS (SELECT posts.id, posts.score, posts.uid FROM posts UNION SELECT later.id, later.score, later.uid FROM later) SELECT written.id FROM written ORDER BY written.id ASC',
				[2],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ id: 1 },
				{ id: 2 },
			]);
			expect(await archived()).toStrictEqual([second]);
			expect(
				(await fixture.query('SELECT id, score FROM narrow ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 1, score: 0 },
				{ id: 2, score: 1 },
			]);
		});

		it.each(['insert_from', 'upsert_from'] as const)(
			'uses independently previewed write columns in a legacy forward %s',
			async (type) => {
				await fixture.query(
					'CREATE TEMP TABLE expanded (id int4 PRIMARY KEY, score int4, extra int4)',
				);
				const { model } = schema({
					...tables,
					expanded: { ...tables.narrow, extra: 'integer' },
				});
				const adapter = createPgAdapter(fixture, { model });
				const fields = (from: string, ...columns: string[]): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: columns },
				});
				const compile = (later: QueryIntent, columns?: readonly string[]) =>
					adapter.compile({
						bindings: new Map([
							['written', fields('expanded', 'id')],
							['later', later],
						]),
						mutationBindings: new Map([
							[
								'written',
								{
									...(type === 'upsert_from'
										? { type, conflictColumns: ['id'] }
										: { type }),
									table: 'expanded',
									source: 'later',
									...(columns !== undefined && { columns }),
									returning: ['id'],
								},
							],
						]),
						cteQuery: {
							kind: 'cteQuery',
							ctes: [
								{
									kind: 'rawCte',
									name: 'walk',
									base: fields('users', 'id'),
									step: fields('walk', 'id'),
									unionAll: false,
								},
							],
							query: {
								...fields('written', 'id'),
								orderBy: [{ field: 'id', direction: 'asc' }],
							},
						},
					});
				const projected = fields('posts', 'id', 'score');
				const partial: QueryIntent = {
					...projected,
					select: {
						type: 'expressions',
						columns: [
							exprRef('id').as('id').intent,
							{ kind: 'column', column: 'score' },
						],
					},
				};
				expect(() => compile(partial)).toThrow(
					"The recursive write source 'later' has an incomplete projection",
				);
				expect(() => compile(projected, [])).toThrow(
					type === 'insert_from'
						? 'empty column list'
						: 'columns must name at least one column',
				);
				expect(
					(await fixture.query('SELECT id FROM expanded')).rows,
				).toStrictEqual([]);
				const compiled = compile(projected);
				const conflict =
					type === 'upsert_from'
						? ' ON CONFLICT (id) DO UPDATE SET score = excluded.score'
						: '';
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					`WITH RECURSIVE written AS (INSERT INTO expanded (id, score) SELECT later.id AS id, later.score AS score FROM later${conflict} RETURNING expanded.id AS id), later AS (SELECT posts.id, posts.score FROM posts), walk AS (SELECT users.id FROM users UNION SELECT walk.id FROM walk) SELECT written.id FROM written ORDER BY written.id ASC`,
					[],
				]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ id: 1 },
					{ id: 2 },
				]);
				expect(
					(
						await fixture.query(
							'SELECT id, score, extra FROM expanded ORDER BY id',
						)
					).rows,
				).toStrictEqual([
					{ id: 1, score: 0, extra: null },
					{ id: 2, score: 1, extra: null },
				]);
			},
		);

		it('keeps an empty captured write source available to the following write', async () => {
			const migration = fixtureOrm()
				.nql`insert into archive from posts where id = ${99} | select id, score | bind captured
insert into narrow from captured | select id`;
			const preview = migration.dump();
			if (!('intent' in preview))
				throw new Error('Expected a mutation preview');
			expect([preview.sql, preview.params]).toStrictEqual([
				'WITH __dbsp_write_source_1(id, score) AS (SELECT NULL::integer AS id, NULL::integer AS score WHERE false) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id',
				[],
			]);
			expect(await migration.all()).toStrictEqual([]);
			expect(await archived()).toStrictEqual([]);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
		});

		it('keeps an earlier materialized source over a duplicate query and a model filter', async () => {
			await fixture.query('INSERT INTO narrow VALUES (2, 1)');
			const { model } = schema(tables);
			const adapter = createPgAdapter(fixture, { model });
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const compiled = adapter.compile(
				{
					bindings: new Map([['posts', fields('narrow')]]),
					mutation: {
						type: 'insert_from',
						table: 'archive',
						source: 'posts',
						sourceQuery: { ...fields('posts'), where: eq('id', 1) },
						columns: ['id', 'score'],
						returning: ['id'],
					},
				},
				{ defaultFilters: { posts: eq('score', 0) } },
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT narrow.id, narrow.score FROM narrow) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING archive.id AS id',
				[],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([{ id: 2 }]);
			expect(
				(await fixture.query('SELECT id, score FROM archive')).rows,
			).toStrictEqual([{ id: 2, score: 1 }]);
		});

		it('disambiguates a physical upsert while preserving private name refusals', async () => {
			const columns = { id, score: 'integer' } as const;
			await fixture.query(
				'CREATE TEMP TABLE source_rows (id int4, score int4); INSERT INTO source_rows VALUES (1, 71), (99, 99)',
			);
			const { model } = schema({ ...tables, sourceRows: columns });
			const adapter = createPgAdapter(fixture, {
				model,
				dbCasing: 'snake_case',
			});
			const text = `posts | select id, score | bind __dbsp_write_source_1
posts | select id, score | bind source_rows`;
			const copy =
				'upsert into narrow on id from sourceRows where id in (source_rows | select id) | select id';
			const parsed = compileNql(`${text}\n${copy}`, model);
			if (!parsed.ast) throw new Error(JSON.stringify(parsed.errors));
			const compiled = adapter.compile(parsed.ast);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts), __dbsp_write_source_2 AS (SELECT posts.id, posts.score FROM posts) INSERT INTO narrow (id, score) SELECT source_rows.id AS id, source_rows.score AS score FROM source_rows WHERE source_rows.id = ANY (SELECT source_rows_subq_0.id FROM __dbsp_write_source_2 AS source_rows_subq_0) ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING narrow.id AS id',
				[],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([{ id: 1 }]);
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 1, score: 71 }]);
			const mixed = compileNql(
				`${text}
insert into narrow from source_rows | select id | bind copied
${copy}`,
				model,
			);
			if (!mixed.ast) throw new Error(JSON.stringify(mixed.errors));
			const mixedAst = mixed.ast;
			expect(() => adapter.compile(mixedAst)).toThrow(
				"Internal name '__dbsp_write_source_1' for binding 'source_rows' collides",
			);
		});

		it('refuses opaque SQL only when a physical-source namesake must be renamed', async () => {
			await fixture.query(
				'CREATE TEMP TABLE source_rows (id int4, score int4); INSERT INTO source_rows VALUES (1, 71), (99, 99)',
			);
			const { model } = schema({ ...tables, sourceRows: tables.narrow });
			const adapter = createPgAdapter(fixture, {
				model,
				dbCasing: 'snake_case',
			});
			const parsed = compileNql(
				`posts | select id, score | bind source_rows
insert into narrow from sourceRows where id in (source_rows | select id) | select id`,
				model,
			);
			if (!parsed.ast) throw new Error(JSON.stringify(parsed.errors));
			const opaque: QueryIntent = {
				type: 'select',
				from: 'posts',
				select: {
					type: 'expressions',
					columns: [raw('(SELECT max(id) FROM source_rows)', 'id').intent],
				},
			};
			const bundle = {
				...parsed.ast,
				bindings: new Map([
					...(parsed.ast.bindings ?? []),
					['opaque_peer', opaque],
				]),
			};
			expect(() => adapter.compile(bundle)).toThrow(
				"Opaque SQL can see the write source binding 'source_rows'. Use a structured reference or read the source table directly.",
			);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
			const qualified = adapter.compile(bundle, { schemaName: 'pg_temp' });
			expect([qualified.sql, qualified.parameters]).toStrictEqual([
				'WITH source_rows AS (SELECT posts.id, posts.score FROM pg_temp.posts), opaque_peer AS (SELECT (SELECT max(id) FROM source_rows) AS id FROM pg_temp.posts) INSERT INTO pg_temp.narrow (id, score) SELECT id AS id, score AS score FROM pg_temp.source_rows WHERE source_rows.id = ANY (SELECT source_rows_subq_0.id FROM source_rows AS source_rows_subq_0) RETURNING narrow.id AS id',
				[],
			]);
			expect(await adapter.execute(qualified)).toStrictEqual([{ id: 1 }]);
		});

		it('reserves an occupied physical range when disambiguating a write source', async () => {
			await fixture.query(`
				CREATE TEMP TABLE source_rows (id int4, score int4);
				CREATE TEMP TABLE __dbsp_write_source_1 (id int4, score int4);
				INSERT INTO source_rows VALUES (1, 71), (2, 72);
				INSERT INTO __dbsp_write_source_1 VALUES (2, 98)
			`);
			const { model } = schema({
				...tables,
				sourceRows: tables.narrow,
				__dbsp_write_source_1: tables.narrow,
			});
			const adapter = createPgAdapter(fixture, {
				model,
				dbCasing: 'snake_case',
			});
			const parsed = compileNql(
				`__dbsp_write_source_1 | select id, score | bind source_rows
upsert into narrow on id from sourceRows where id in (source_rows | select id) | select id, score`,
				model,
			);
			if (!parsed.ast) throw new Error(JSON.stringify(parsed.errors));
			const compiled = adapter.compile(parsed.ast);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH __dbsp_write_source_2 AS (SELECT __dbsp_write_source_1.id, __dbsp_write_source_1.score FROM __dbsp_write_source_1) INSERT INTO narrow (id, score) SELECT source_rows.id AS id, source_rows.score AS score FROM source_rows WHERE source_rows.id = ANY (SELECT source_rows_subq_0.id FROM __dbsp_write_source_2 AS source_rows_subq_0) ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING narrow.id AS id, narrow.score AS score',
				[],
			]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ id: 2, score: 72 },
			]);
		});

		it.each([
			{
				recursive: false,
				sql: 'WITH __dbsp_write_source_1 AS (SELECT picked.id FROM picked), __dbsp_write_source_2 AS (SELECT seed.id FROM seed), written AS (INSERT INTO archive (id) SELECT __dbsp_write_source_2.id AS id FROM __dbsp_write_source_2 RETURNING archive.id AS id), logged AS (INSERT INTO audit (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING audit.id AS id), walk AS (SELECT seed.id FROM seed) SELECT logged.id FROM logged',
				audit: [{ id: 8 }],
			},
			{
				recursive: true,
				sql: 'WITH RECURSIVE __dbsp_write_source_1 AS (SELECT __dbsp_write_source_2.id FROM __dbsp_write_source_2), __dbsp_write_source_2 AS (SELECT seed.id FROM seed), written AS (INSERT INTO archive (id) SELECT __dbsp_write_source_2.id AS id FROM __dbsp_write_source_2 RETURNING archive.id AS id), logged AS (INSERT INTO audit (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING audit.id AS id), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT logged.id FROM logged',
				audit: [{ id: 1 }, { id: 2 }],
			},
		])(
			'keeps an earlier structured read under final WITH recursive=$recursive',
			async ({ recursive, sql: expectedSql, audit }) => {
				await fixture.query(`
				CREATE TEMP TABLE seed (id int4);
				CREATE TEMP TABLE picked (id int4);
				CREATE TEMP TABLE audit (id int4);
				INSERT INTO seed VALUES (1), (2);
				INSERT INTO picked VALUES (8)
			`);
				const fields = { id: 'integer' } as const;
				const definition = schema({
					seed: fields,
					picked: fields,
					archive: fields,
					audit: fields,
				});
				const adapter = createPgAdapter(fixture, { model: definition.model });
				const read = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id'] },
				});
				const picked = read('seed');
				const observed = read('picked');
				const bundle: CompiledNqlQuery = {
					bindings: new Map([
						['observed', observed],
						['picked', picked],
						['written', picked],
						['logged', observed],
					]),
					mutationBindings: new Map([
						[
							'written',
							{
								type: 'insert_from',
								table: 'archive',
								source: 'picked',
								sourceQuery: picked,
								returning: ['id'],
							},
						],
						[
							'logged',
							{
								type: 'insert_from',
								table: 'audit',
								source: 'observed',
								sourceQuery: observed,
								returning: ['id'],
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: recursive
							? [
									{
										kind: 'rawCte',
										name: 'walk',
										base: read('seed'),
										step: read('walk'),
										unionAll: false,
									},
								]
							: [{ kind: 'simpleCte', name: 'walk', query: read('seed') }],
						query: read('logged'),
					},
				};
				const compiled = adapter.compile(bundle);
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([expectedSql, []]);
				await adapter.execute(compiled);
				expect(
					(await fixture.query('SELECT id FROM archive ORDER BY id')).rows,
				).toStrictEqual([{ id: 1 }, { id: 2 }]);
				expect(
					(await fixture.query('SELECT id FROM audit ORDER BY id')).rows,
				).toStrictEqual(audit);
			},
		);

		it.each([
			{
				sourceType: 'text',
				shadowedType: 'pg_catalog.uuid',
				value: 'a label',
				operand: '$1',
			},
			{
				sourceType: 'pg_catalog.uuid',
				shadowedType: 'text',
				value: key1,
				operand: 'CAST($1 AS pg_catalog.uuid[])',
			},
		])(
			'uses the projected comparison type $sourceType from final recursive scope',
			async ({ sourceType, shadowedType, value, operand }) => {
				await fixture.query(`
				CREATE TEMP TABLE seed (id int4, key ${sourceType});
				CREATE TEMP TABLE picked (id int4, key ${shadowedType});
				CREATE TEMP TABLE audit (id int4, key text)
			`);
				await fixture.query('INSERT INTO seed VALUES (1, $1)', [value]);
				const plain = { id, key: 'text' } as const;
				const uuidFields = {
					id,
					key: { type: 'uuid', dbType: 'pg_catalog.uuid' },
				} as const;
				const model = schema({
					seed: sourceType === 'text' ? plain : uuidFields,
					picked: shadowedType === 'text' ? plain : uuidFields,
					audit: plain,
				}).model;
				const adapter = createPgAdapter(fixture, { model });
				const read = (from: string, fields: string[]): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields },
				});
				const observed = read('picked', ['id', 'key']);
				const bound = read('seed', ['id', 'key']);
				const bundle: CompiledNqlQuery = {
					bindings: new Map([
						['observed', observed],
						['picked', bound],
						['logged', observed],
					]),
					mutationBindings: new Map([
						[
							'logged',
							{
								type: 'insert_from',
								table: 'audit',
								source: 'observed',
								sourceQuery: observed,
								where: any('key', [value]),
								returning: ['id'],
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'walk',
								base: read('seed', ['id']),
								step: read('walk', ['id']),
								unionAll: false,
							},
						],
						query: read('logged', ['id']),
					},
				};
				const compiled = adapter.compile(bundle);
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([
						`WITH RECURSIVE __dbsp_write_source_1 AS (SELECT picked.id, picked.key FROM picked), picked AS (SELECT seed.id, seed.key FROM seed), logged AS (INSERT INTO audit (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (${operand}) RETURNING audit.id AS id), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT logged.id FROM logged`,
						[[value]],
					]);
				await adapter.execute(compiled);
				expect(
					(await fixture.query('SELECT id, key FROM audit ORDER BY id')).rows,
				).toStrictEqual([{ id: 1, key: value }]);
			},
		);

		it.each([
			{
				recursive: false,
				sql: 'WITH written AS (INSERT INTO audit (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $1 RETURNING audit.id AS id), __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts), copied AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id), walk AS (SELECT posts.id FROM posts) SELECT written.id FROM written',
				parameters: [0],
				rows: [{ id: 8, score: 0 }],
			},
			{
				recursive: true,
				sql: 'WITH RECURSIVE written AS (INSERT INTO audit (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $1 RETURNING audit.id AS id), __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts), copied AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id), walk AS (SELECT posts.id FROM posts UNION SELECT walk.id FROM walk) SELECT written.id FROM written',
				parameters: [0],
				rows: [{ id: 8, score: 0 }],
			},
		])(
			'keeps a direct write and its source policy in final WITH recursive=$recursive (#1347)',
			async (entry) => {
				await fixture.query(
					'CREATE TEMP TABLE source_rows (id int4, score int4); CREATE TEMP TABLE audit (id int4, score int4); INSERT INTO source_rows VALUES (8, 0), (9, 1)',
				);
				const fields = { id, score: 'integer' } as const;
				const definition = schema({
					...tables,
					sourceRows: fields,
					audit: fields,
				});
				const adapter = createPgAdapter(fixture, {
					model: definition.model,
					dbCasing: 'snake_case',
				});
				const read = (from: string, fields: string[]): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields },
				});
				const picked = read('posts', ['id', 'score']);
				const compiled = adapter.compile(
					{
						bindings: new Map([
							['written', picked],
							['source_rows', picked],
							['copied', picked],
						]),
						mutationBindings: new Map([
							[
								'written',
								{
									type: 'insert_from',
									table: 'audit',
									source: 'sourceRows',
									returning: ['id'],
								},
							],
							[
								'copied',
								{
									type: 'insert_from',
									table: 'narrow',
									source: 'source_rows',
									sourceQuery: picked,
									returning: ['id'],
								},
							],
						]),
						cteQuery: {
							kind: 'cteQuery',
							ctes: entry.recursive
								? [
										{
											kind: 'rawCte',
											name: 'walk',
											base: read('posts', ['id']),
											step: read('walk', ['id']),
											unionAll: false,
										},
									]
								: [
										{
											kind: 'simpleCte',
											name: 'walk',
											query: read('posts', ['id']),
										},
									],
							query: read('written', ['id']),
						},
					},
					{ defaultFilters: { sourceRows: eq('score', 0) } },
				);
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([entry.sql, entry.parameters]);
				await adapter.execute(compiled);
				expect(
					(await fixture.query('SELECT id, score FROM audit ORDER BY id')).rows,
				).toStrictEqual(entry.rows);
				expect(
					(await fixture.query('SELECT id, score FROM narrow ORDER BY id'))
						.rows,
				).toStrictEqual([
					{ id: 1, score: 0 },
					{ id: 2, score: 1 },
				]);
			},
		);

		it.each(['shorthand', 'pipeline'] as const)(
			'keeps the selected namesake binding in a %s predicate',
			async (form) => {
				const db = fixtureOrm();
				const write =
					form === 'shorthand'
						? db.nql`posts | where id = 2 | select id + 10 as id | bind posts
insert into narrow from posts where id in (posts)`
						: db.nql`posts | where id = 2 | select id + 10 as id | bind posts
insert into narrow from posts where id in (posts | select id)`;
				const dump = write.dump();
				if (!('intent' in dump)) throw new Error('Expected a mutation dump');
				expect
					.soft([dump.sql, dump.params])
					.toStrictEqual([
						'WITH __dbsp_write_source_1 AS (SELECT posts.id + 10 AS id FROM posts WHERE posts.id = $1) INSERT INTO narrow (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = ANY (SELECT posts_subq_0.id FROM __dbsp_write_source_1 AS posts_subq_0)',
						[2],
					]);
				await write.run();
				expect(
					(await fixture.query('SELECT id, score FROM narrow')).rows,
				).toStrictEqual([{ id: 12, score: null }]);
			},
		);

		it('keeps an unselected namesake peer visible after renaming the selected source', async () => {
			const definition = schema(tables);
			const adapter = createPgAdapter(fixture, { model: definition.model });
			await fixture.query('INSERT INTO scores VALUES (2)');
			const parsed = compileNql(
				'posts | where id = 1 | select id | bind posts\nscores | select score as id | bind users\ninsert into narrow from posts | select id | bind written\nusers | select id',
				definition.model,
			);
			if (!parsed.success || !parsed.ast)
				throw new Error('Expected the composed read');
			const compiled = adapter.compile(parsed.ast);
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id FROM posts WHERE posts.id = $1), users AS (SELECT scores.score AS id FROM scores), written AS (INSERT INTO narrow (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING narrow.id AS id) SELECT users.id FROM users',
					[1],
				]);
			expect(
				(await fixture.query(compiled.sql, [...compiled.parameters])).rows,
			).toStrictEqual([{ id: 2 }]);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[{ id: 1 }],
			);
			const guarded = compileNql(
				"users | where id = 2 | select id, email | bind users\nposts | select id, score, key, uid | bind picked\ninsert into archive from picked where some(author).email = 'a@x'",
				definition.model,
			);
			if (!guarded.success || !guarded.ast)
				throw new Error('Expected the composed write');
			const checked = adapter.compile(guarded.ast);
			expect
				.soft([checked.sql, checked.parameters])
				.toStrictEqual([
					'WITH users AS (SELECT users.id, users.email FROM users WHERE users.id = $1), __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE __dbsp_write_source_1.uid = users_exists_0.id AND users_exists_0.email = $2)',
					[2, 'a@x'],
				]);
			await adapter.execute(checked);
			expect(await archived()).toStrictEqual([]);
		});

		it('preserves the final read and a sibling write consuming RETURNING', async () => {
			const definition = schema(tables);
			const adapter = createPgAdapter(fixture, { model: definition.model });
			const finalRead = compileNql(
				'posts | select id, score | bind picked\ninsert into narrow from picked where id > 1 | select id | bind written\npicked | select id',
				definition.model,
			);
			if (!finalRead.success || !finalRead.ast?.query)
				throw new Error('Expected the composed read');
			const compiled = adapter.compile({
				...finalRead.ast,
				query: {
					...finalRead.ast.query,
					where: not(inSubquery('id', subquery('written').select('id'))),
				},
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts), written AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id > $1 RETURNING narrow.id AS id) SELECT __dbsp_write_source_1.id FROM __dbsp_write_source_1 WHERE NOT (__dbsp_write_source_1.id = ANY (SELECT written_subq_0.id FROM written AS written_subq_0))',
					[1],
				]);
			expect(
				(await fixture.query(compiled.sql, [...compiled.parameters])).rows,
			).toStrictEqual([{ id: 1 }]);
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 2, score: 1 }]);

			await fixture.query('TRUNCATE narrow');
			const composed = compileNql(
				'posts | select id, score | bind picked\ninsert into narrow from picked where id > 1 | select id, score | bind written\ninsert into archive from written | select id',
				definition.model,
			);
			if (!composed.success || !composed.ast)
				throw new Error('Expected the composed writes');
			const write = adapter.compile(composed.ast);
			expect
				.soft([write.sql, write.parameters])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts), __dbsp_write_source_2 AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id > $1 RETURNING narrow.id AS id, narrow.score AS score) INSERT INTO archive (id, score) SELECT __dbsp_write_source_2.id AS id, __dbsp_write_source_2.score AS score FROM __dbsp_write_source_2 RETURNING archive.id AS id',
					[1],
				]);
			await adapter.execute(write);
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 2, score: 1 }]);
			expect(await archived()).toStrictEqual([
				{ id: 2, score: 1, key: null, uid: null },
			]);

			await fixture.query('TRUNCATE archive, narrow');
			const client = await fixture.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				await expect(
					fixtureOrm().nql`posts | select id, score | bind picked
insert into archive from picked where id > 1 | select id, score | bind written
insert into narrow from written | select id`.all(),
				).resolves.toStrictEqual([{ id: 2 }]);
				expect
					.soft(statementCalls(sent.mock.calls))
					.toStrictEqual([
						['BEGIN'],
						[
							'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id > $1 RETURNING archive.id AS id, archive.score AS score',
							[1],
						],
						[
							'WITH picked AS (SELECT posts.id, posts.score FROM posts), __dbsp_write_source_1(id, score) AS (SELECT NULL::integer AS id, NULL::integer AS score WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer, c1 integer)) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id',
							['[{"c0":"2","c1":"1"}]'],
						],
						['COMMIT'],
					]);
			} finally {
				sent.mockRestore();
			}
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 2, score: 1 }]);
			expect(await archived()).toStrictEqual([
				{ id: 2, score: 1, key: null, uid: null },
			]);
		});
		it('types only proven UUID projections in the write condition', async () => {
			const plain = { id, key: 'text' } as const;
			const native = {
				id,
				key: { type: 'uuid', dbType: 'pg_catalog.uuid' },
			} as const;
			const qualified = {
				id,
				key: { type: 'uuid', dbType: 'domain1214.uuid' },
			} as const;
			const ambiguous = { id, key: { type: 'uuid', dbType: 'uuid' } } as const;
			const shorthand = { id, key: 'uuid' } as const;
			try {
				await fixture.query(`
					CREATE SCHEMA type1214;
					CREATE SCHEMA domain1214;
					CREATE DOMAIN domain1214.uuid AS text;
					CREATE DOMAIN domain1214.small_id AS int2;
					CREATE TABLE type1214.items (id int4 PRIMARY KEY, key pg_catalog.uuid);
					CREATE TABLE type1214.other (id int4 PRIMARY KEY, key pg_catalog.uuid);
					CREATE TABLE type1214.dest (id int4 PRIMARY KEY, key pg_catalog.uuid);
					CREATE TABLE type1214.alias_dest (id int4 PRIMARY KEY, copied text);
					CREATE TABLE type1214.labels_src (id int4, key text);
					CREATE TABLE type1214.labels_dest (id int4, key text);
					CREATE TABLE type1214.domain_src (id int4, key domain1214.uuid);
					CREATE TABLE type1214.domain_dest (id int4, key domain1214.uuid);
					CREATE TABLE type1214.small_src (id int4, key domain1214.small_id);
					CREATE TABLE type1214.small_dest (id int4, key domain1214.small_id);
					INSERT INTO type1214.items VALUES (1, '${key1}'), (2, '${key2}');
					INSERT INTO type1214.other VALUES (1, '${key1}');
					INSERT INTO type1214.labels_src VALUES (1, '${key1}'), (2, 'label');
					INSERT INTO type1214.domain_src VALUES (1, '${key1}'), (2, 'label');
					INSERT INTO type1214.small_src VALUES (1, 1), (2, 2)
				`);
				const definition = schema({
					items: native,
					other: native,
					dest: native,
					alias_dest: { id, copied: 'text' },
					labels_src: plain,
					labels_dest: plain,
					domain_src: qualified,
					domain_dest: qualified,
					small_src: shorthand,
					small_dest: shorthand,
				});
				const adapter = createPgAdapter(fixture, {
					model: definition.model,
					schemaName: 'type1214',
				});
				const model = await adapter.introspect({ schema: 'type1214' });
				const declared = createOrm({ schema: definition, adapter }).withSchema(
					'type1214',
				);
				const introspected = createOrm({
					model,
					adapter: createPgAdapter(fixture),
				}).withSchema('type1214');
				const domains = createOrm({
					schema: schema({ domain_src: ambiguous, domain_dest: ambiguous }),
					adapter: createPgAdapter(fixture),
				}).withSchema('type1214');

				const nativeCopy =
					'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM type1214.items) INSERT INTO type1214.dest (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1';
				const domainCopy =
					'WITH __dbsp_write_source_1 AS (SELECT domain_src.id, domain_src.key FROM type1214.domain_src) INSERT INTO type1214.domain_dest (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($1)';
				const cases = [
					{
						label: 'scalar',
						table: 'dest',
						sql: `${nativeCopy} WHERE __dbsp_write_source_1.key = $1`,
						parameters: [key1],
						rows: [{ id: 1, key: key1 }],
						dump: declared.nql`items | select id, key | bind picked
insert into dest from picked where key = ${key1}`.dump(),
					},
					{
						label: 'no condition',
						table: 'dest',
						sql: nativeCopy,
						parameters: [],
						rows: [
							{ id: 1, key: key1 },
							{ id: 2, key: key2 },
						],
						dump: declared.nql`items | select id, key | bind picked
insert into dest from picked`.dump(),
					},
					{
						label: 'output alias into a text destination',
						table: 'alias_dest',
						sql: 'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key AS copied FROM type1214.items) INSERT INTO type1214.alias_dest (id, copied) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.copied AS copied FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.copied = ANY (CAST($1 AS pg_catalog.uuid[]))',
						parameters: [[key1]],
						rows: [{ id: 1, copied: key1 }],
						dump: declared.nql`items | select id, key as copied | bind picked
insert into alias_dest from picked where copied = ANY(${[key1]})`.dump(),
					},
					{
						label: 'empty UUID list',
						table: 'dest',
						sql: `${nativeCopy} WHERE __dbsp_write_source_1.key = ANY (CAST($1 AS pg_catalog.uuid[]))`,
						parameters: [[]],
						rows: [],
						dump: declared.nql`items | select id, key | bind picked
insert into dest from picked where key = ANY(${[]})`.dump(),
					},
					{
						label: 'UUID-shaped text',
						table: 'labels_dest',
						sql: 'WITH __dbsp_write_source_1 AS (SELECT labels_src.id, labels_src.key FROM type1214.labels_src) INSERT INTO type1214.labels_dest (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($1)',
						parameters: [[key1]],
						rows: [{ id: 1, key: key1 }],
						dump: declared.nql`labels_src | select id, key | bind picked
insert into labels_dest from picked where key = ANY(${[key1]})`.dump(),
					},
					{
						label: 'qualified domain named uuid',
						table: 'domain_dest',
						sql: domainCopy,
						parameters: [['label']],
						rows: [{ id: 2, key: 'label' }],
						dump: declared.nql`domain_src | select id, key | bind picked
insert into domain_dest from picked where key = ANY(${['label']})`.dump(),
					},
					{
						label: 'ambiguous unqualified dbType',
						table: 'domain_dest',
						sql: domainCopy,
						parameters: [[key1]],
						rows: [{ id: 1, key: key1 }],
						dump: domains.nql`domain_src | select id, key | bind picked
insert into domain_dest from picked where key = ANY(${[key1]})`.dump(),
					},
					{
						label: 'natively inferred smallint rejects an out-of-range element',
						table: 'small_dest',
						sql: 'WITH __dbsp_write_source_1 AS (SELECT small_src.id, small_src.key FROM type1214.small_src) INSERT INTO type1214.small_dest (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($1)',
						parameters: [[1, 40000]],
						rows: [],
						error: '22003',
						dump: declared.nql`small_src | select id, key | bind picked
insert into small_dest from picked where key = ANY(${[1, 40000]})`.dump(),
					},
					{
						label: 'standalone upsert',
						table: 'dest',
						conflict: true as const,
						sql: 'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM type1214.items WHERE items.id = $1) INSERT INTO type1214.dest (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (CAST($2 AS pg_catalog.uuid[])) ON CONFLICT (id) DO UPDATE SET key = excluded.key',
						parameters: [1, [key1]],
						rows: [{ id: 1, key: key1 }],
						dump: adapter.compileUpsertFrom({
							type: 'upsert_from',
							table: 'dest',
							source: 'picked',
							sourceQuery: {
								type: 'select',
								from: 'items',
								where: eq('id', 1),
								select: { type: 'fields', fields: ['id', 'key'] },
							},
							conflictColumns: ['id'],
							where: any('key', [key1]),
						}),
					},
					{
						label: 'introspected UUID under a same-named domain',
						table: 'dest',
						shadow: true,
						sql: `${nativeCopy} WHERE __dbsp_write_source_1.key = ANY (CAST($1 AS pg_catalog.uuid[]))`,
						parameters: [[key1]],
						rows: [{ id: 1, key: key1 }],
						dump: introspected.nql`items | select id, key | bind picked
insert into dest from picked where key = ANY(${[key1]})`.dump(),
					},
					{
						label: 'only the proved UUID write predicate has a cast',
						table: 'dest',
						sql: 'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM type1214.items WHERE items.key = ANY ($1)) INSERT INTO type1214.dest (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (CAST($2 AS pg_catalog.uuid[])) AND __dbsp_write_source_1.id = ANY (SELECT other_subq_0.id FROM type1214.other AS other_subq_0 WHERE other_subq_0.key = ANY ($3)) AND __dbsp_write_source_1.id = ANY (SELECT labels_src_subq_1.id FROM type1214.labels_src AS labels_src_subq_1 WHERE labels_src_subq_1.key = ANY ($4))',
						parameters: [[key1], [key1], [key1], [key1]],
						rows: [{ id: 1, key: key1 }],
						dump: introspected.nql`items | where key = ANY(${[key1]}) | select id, key | bind picked
insert into dest from picked where key = ANY(${[key1]}) and id in (other | where key = ANY(${[key1]}) | select id) and id in (labels_src | where key = ANY(${[key1]}) | select id)`.dump(),
					},
				];
				for (const entry of cases) {
					const params = entry.conflict
						? entry.dump.parameters
						: entry.dump.params;
					if (!entry.conflict) expect(entry.dump).toHaveProperty('intent');
					expect
						.soft([entry.dump.sql, params], entry.label)
						.toStrictEqual([entry.sql, entry.parameters]);
					await fixture.query(
						entry.shadow
							? 'SET search_path TO domain1214, pg_catalog'
							: 'SET search_path TO pg_catalog',
					);
					await fixture.query(`TRUNCATE type1214.${entry.table}`);
					if (entry.conflict)
						await fixture.query('INSERT INTO type1214.dest VALUES (1, $1)', [
							key2,
						]);
					const execute = entry.conflict
						? adapter.execute(entry.dump)
						: fixture.query(entry.dump.sql, [...params]);
					if (entry.error) {
						await expect
							.soft(execute, entry.label)
							.rejects.toMatchObject({ code: entry.error });
					} else {
						await expect.soft(execute, entry.label).resolves.toBeDefined();
					}
					expect
						.soft(
							(
								await fixture.query(
									`SELECT * FROM type1214.${entry.table} ORDER BY id`,
								)
							).rows,
							entry.label,
						)
						.toStrictEqual(entry.rows);
				}
			} finally {
				await fixture.query(
					'RESET search_path; DROP SCHEMA IF EXISTS type1214 CASCADE; DROP SCHEMA IF EXISTS domain1214 CASCADE',
				);
			}
		});

		it('types a write from RETURNING under an independent recursive CTE', async () => {
			await fixture.query('CREATE TEMP TABLE audit (id int4, key text)');
			const key = { type: 'uuid', dbType: 'pg_catalog.uuid' } as const;
			const definition = schema({
				...tables,
				posts: { ...tables.posts, key },
				archive: { ...tables.archive, key },
				audit: { id, key: 'text' },
			});
			const adapter = createPgAdapter(fixture, { model: definition.model });
			const parsed = compileNql(
				`posts | select id, key | bind picked
insert into archive from picked where id = 1 | select id, key | bind written
insert into audit from written where key = ANY(:keys) | select id | bind copied
copied | select id`,
				definition.model,
				undefined,
				{ params: { keys: [key1] } },
			);
			if (!parsed.success || !parsed.ast?.query)
				throw new Error(
					`Expected the composed writes: ${JSON.stringify(parsed.errors)}`,
				);
			const { query, ...bundle } = parsed.ast;
			const readIds = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id'] },
			});
			const compiled = adapter.compile({
				...bundle,
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'walk',
							base: readIds('users'),
							step: readIds('walk'),
							unionAll: false,
						},
					],
					query,
				},
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH RECURSIVE __dbsp_write_source_1 AS (SELECT posts.id, posts.key FROM posts), __dbsp_write_source_2 AS (INSERT INTO archive (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = $1 RETURNING archive.id AS id, archive.key AS key), copied AS (INSERT INTO audit (id, key) SELECT __dbsp_write_source_2.id AS id, __dbsp_write_source_2.key AS key FROM __dbsp_write_source_2 WHERE __dbsp_write_source_2.key = ANY (CAST($2 AS pg_catalog.uuid[])) RETURNING audit.id AS id), walk AS (SELECT users.id FROM users UNION SELECT walk.id FROM walk) SELECT copied.id FROM copied',
					[1, [key1]],
				]);
			await adapter.execute(compiled);
			expect(await archived()).toStrictEqual([
				{ id: 1, score: null, key: key1, uid: null },
			]);
			expect(
				(await fixture.query('SELECT id, key FROM audit')).rows,
			).toStrictEqual([{ id: 1, key: key1 }]);
		});

		it('types a guarded nullable UUID bind forwarded by a recursive step (#1401)', async () => {
			await fixture.query(
				'CREATE TEMP TABLE audit (id int4, key text); CREATE TEMP TABLE walk (id int4, key text)',
			);
			const definition = schema({
				...tables,
				posts: {
					...tables.posts,
					key: { type: 'uuid', dbType: 'pg_catalog.uuid' },
				},
				walk: { id, key: 'text' },
				audit: { id, key: 'text' },
			});
			const adapter = createPgAdapter(fixture, { model: definition.model });
			const read = (from: string, fields: string[]): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields },
			});
			const observed = read('walk', ['id', 'key']);
			const compiled = adapter.compile({
				bindings: new Map([
					['observed', observed],
					['written', observed],
				]),
				mutationBindings: new Map([
					[
						'written',
						{
							type: 'insert_from',
							table: 'audit',
							source: 'observed',
							sourceQuery: observed,
							where: any('key', [key1, null]),
							returning: ['id'],
						},
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'walk',
							base: read('posts', ['id', 'key']),
							step: observed,
							unionAll: false,
						},
					],
					query: read('written', ['id']),
				},
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					"WITH RECURSIVE __dbsp_write_source_1 AS (SELECT walk.id, walk.key FROM walk), written AS (INSERT INTO audit (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (CAST((SELECT CAST($1 AS pg_catalog.uuid[]) WHERE CASE WHEN NOT ((CAST($1 AS pg_catalog.uuid[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('any: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.uuid[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS pg_catalog.uuid[])) RETURNING audit.id AS id), walk AS (SELECT posts.id, posts.key FROM posts UNION SELECT walk.id, walk.key FROM walk) SELECT written.id FROM written",
					[[key1, null]],
				]);
			const client = await fixture.connect();
			try {
				await client.query('SET array_nulls = on');
				await client.query(compiled.sql, [...compiled.parameters]);
				expect
					.soft((await client.query('SELECT id, key FROM audit')).rows)
					.toStrictEqual([{ id: 1, key: key1 }]);
				await client.query('TRUNCATE audit; SET array_nulls = off');
				await expect
					.soft(client.query(compiled.sql, [...compiled.parameters]))
					.rejects.toMatchObject({ code: '22P02' });
				expect(
					(await client.query('SELECT id, key FROM audit')).rows,
				).toStrictEqual([]);
			} finally {
				try {
					await client.query('RESET array_nulls');
				} finally {
					client.release();
				}
			}
		});

		describe.each([
			{
				label: 'types permuted native UUID columns',
				anchor: ['id', 'key', 'alt'],
				step: ['id', 'alt', 'key'],
				terms:
					'SELECT seed.id, seed.key, seed.alt FROM seed UNION SELECT walk.id, walk.alt, walk.key FROM walk',
				operand: 'CAST($1 AS pg_catalog.uuid[])',
				expectedKey: key2,
			},
			{
				label: 'types a permuted and aliased UUID upsert',
				anchor: ['id', 'key', 'alt'],
				step: ['id', 'alt', 'key'],
				terms:
					'SELECT seed.id, seed.key, seed.alt FROM seed UNION SELECT walk.id, walk.alt AS moved_key, walk.key AS moved_alt FROM walk',
				operand: 'CAST($1 AS pg_catalog.uuid[])',
				expectedKey: key2,
				upsert: true,
			},
			{
				label: 'lets PostgreSQL infer the permuted UUID without catalog proof',
				anchor: ['id', 'key', 'alt'],
				step: ['id', 'alt', 'key'],
				terms:
					'SELECT seed.id, seed.key, seed.alt FROM seed UNION SELECT walk.id, walk.alt, walk.key FROM walk',
				operand: '$1',
				expectedKey: key2,
				ambiguousAlt: true,
			},
			{
				label: 'lets PostgreSQL infer the UUID with an anchor wildcard',
				anchor: ['*'],
				step: ['id', 'key', 'alt'],
				terms:
					'SELECT seed.* FROM seed UNION SELECT walk.id, walk.key, walk.alt FROM walk',
				operand: '$1',
				expectedKey: key1,
			},
			{
				label: 'lets PostgreSQL infer the UUID with a recursive step wildcard',
				anchor: ['id', 'key', 'alt'],
				step: ['*'],
				terms:
					'SELECT seed.id, seed.key, seed.alt FROM seed UNION SELECT walk.* FROM walk',
				operand: 'CAST($1 AS pg_catalog.uuid[])',
				expectedKey: key1,
			},
		])(
			'recursive write source $label',
			({ anchor, step, terms, operand, expectedKey, upsert, ambiguousAlt }) => {
				const uuid = { type: 'uuid', dbType: 'pg_catalog.uuid' } as const;
				const model = schema({
					seed: { id, key: uuid, alt: ambiguousAlt ? 'uuid' : uuid },
					walk: { id, key: 'text', alt: 'text' },
					audit: { id, key: 'text' },
				}).model;
				const read = (from: string, fields: string[]): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields },
				});
				const observed = read('walk', ['id', 'key']);
				const renamedStep: QueryIntent = {
					type: 'select',
					from: 'walk',
					select: {
						type: 'expressions',
						columns: [
							{ kind: 'column', column: 'id' },
							{ kind: 'column', column: 'alt', as: 'moved_key' },
							{ kind: 'column', column: 'key', as: 'moved_alt' },
						],
					},
				};
				const bundle: CompiledNqlQuery = {
					bindings: new Map([
						['observed', observed],
						['written', observed],
					]),
					mutationBindings: new Map([
						[
							'written',
							{
								...(upsert
									? { type: 'upsert_from', conflictColumns: ['id'] }
									: { type: 'insert_from' }),
								table: 'audit',
								source: 'observed',
								sourceQuery: observed,
								where: any('key', [expectedKey]),
								returning: ['id'],
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'walk',
								base: read('seed', anchor),
								step: upsert ? renamedStep : read('walk', step),
								unionAll: false,
							},
						],
						query: read('written', ['id']),
					},
				};
				it('compiles the complete statement with a private source', () => {
					const compiled = createPgAdapter(fixture, { model }).compile(bundle);
					const conflict = upsert
						? ' ON CONFLICT (id) DO UPDATE SET key = excluded.key'
						: '';
					expect([compiled.sql, compiled.parameters]).toStrictEqual([
						`WITH RECURSIVE __dbsp_write_source_1 AS (SELECT walk.id, walk.key FROM walk), written AS (INSERT INTO audit (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (${operand})${conflict} RETURNING audit.id AS id), walk AS (${terms}) SELECT written.id FROM written`,
						[[expectedKey]],
					]);
				});

				it('stores the matching row in PostgreSQL', async () => {
					await fixture.query(`
						CREATE TEMP TABLE seed (id int4, key pg_catalog.uuid, alt pg_catalog.uuid);
						CREATE TEMP TABLE walk (id int4, key text, alt text);
						CREATE TEMP TABLE audit (id int4 PRIMARY KEY, key text)
					`);
					await fixture.query('INSERT INTO seed VALUES (1, $1, $2)', [
						key1,
						key2,
					]);
					if (upsert) {
						await fixture.query('INSERT INTO audit VALUES (1, $1)', [key9]);
					}
					const compiled = createPgAdapter(fixture, { model }).compile(bundle);
					await fixture.query(compiled.sql, [...compiled.parameters]);
					expect(
						(await fixture.query('SELECT id, key FROM audit ORDER BY id')).rows,
					).toStrictEqual([{ id: 1, key: expectedKey }]);
				});
			},
		);

		it('keeps recursive UUID proofs specific to the CTE and output column', async () => {
			await fixture.query(`
				CREATE TEMP TABLE seed (id int4, key pg_catalog.uuid, label text);
				CREATE TEMP TABLE walk (id int4, key text, label text);
				CREATE TEMP TABLE words (id int4, key text);
				CREATE TEMP TABLE other_walk (id int4, key text);
				CREATE TEMP TABLE audit (id int4, key text, label text);
				CREATE TEMP TABLE word_audit (id int4, key text);
				INSERT INTO words VALUES (2, 'word')
			`);
			await fixture.query('INSERT INTO seed VALUES (1, $1, $2), (3, $1, $3)', [
				key1,
				'selected',
				'skipped',
			]);
			const plain = { id, key: 'text' } as const;
			const model = schema({
				seed: {
					id,
					key: { type: 'uuid', dbType: 'pg_catalog.uuid' },
					label: 'text',
				},
				walk: { ...plain, label: 'text' },
				words: plain,
				other_walk: plain,
				audit: { ...plain, label: 'text' },
				word_audit: plain,
			}).model;
			const adapter = createPgAdapter(fixture, { model });
			const read = (from: string, fields: string[]): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields },
			});
			const nativeRead = read('walk', ['id', 'key', 'label']);
			const textRead = read('other_walk', ['id', 'key']);
			const write = (
				table: string,
				source: string,
				sourceQuery: QueryIntent,
				where: WhereIntent,
			) => ({
				type: 'insert_from' as const,
				table,
				source,
				sourceQuery,
				where,
				returning: ['id'],
			});
			const compiled = adapter.compile({
				bindings: new Map([
					['native_read', nativeRead],
					['native_written', nativeRead],
					['text_read', textRead],
					['text_written', textRead],
				]),
				mutationBindings: new Map([
					[
						'native_written',
						write(
							'audit',
							'native_read',
							nativeRead,
							and(any('key', [key1]), any('label', ['selected'])),
						),
					],
					[
						'text_written',
						write('word_audit', 'text_read', textRead, any('key', ['word'])),
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'walk',
							base: read('seed', ['id', 'key', 'label']),
							step: nativeRead,
							unionAll: false,
						},
						{
							kind: 'simpleCte',
							name: 'other_walk',
							query: read('words', ['id', 'key']),
						},
					],
					query: read('text_written', ['id']),
				},
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH RECURSIVE __dbsp_write_source_1 AS (SELECT walk.id, walk.key, walk.label FROM walk), native_written AS (INSERT INTO audit (id, key, label) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.label AS label FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (CAST($1 AS pg_catalog.uuid[])) AND __dbsp_write_source_1.label = ANY ($2) RETURNING audit.id AS id), __dbsp_write_source_2 AS (SELECT other_walk.id, other_walk.key FROM other_walk), text_written AS (INSERT INTO word_audit (id, key) SELECT __dbsp_write_source_2.id AS id, __dbsp_write_source_2.key AS key FROM __dbsp_write_source_2 WHERE __dbsp_write_source_2.key = ANY ($3) RETURNING word_audit.id AS id), walk AS (SELECT seed.id, seed.key, seed.label FROM seed UNION SELECT walk.id, walk.key, walk.label FROM walk), other_walk AS (SELECT words.id, words.key FROM words) SELECT text_written.id FROM text_written',
					[[key1], ['selected'], ['word']],
				]);
			await adapter.execute(compiled);
			expect(
				(await fixture.query('SELECT id, key, label FROM audit')).rows,
			).toStrictEqual([{ id: 1, key: key1, label: 'selected' }]);
			expect(
				(await fixture.query('SELECT id, key FROM word_audit')).rows,
			).toStrictEqual([{ id: 2, key: 'word' }]);
		});

		it('keeps direct write targets physical and preserves partial source mapping', async () => {
			await fixture.query(
				'CREATE TEMP TABLE sink (id int4 PRIMARY KEY, score int4 DEFAULT 77, extra int4 DEFAULT 99)',
			);
			const definition = schema({
				...tables,
				sink: { id, score: 'integer', extra: 'integer' },
			});
			const adapter = createPgAdapter(fixture, { model: definition.model });
			const calculated = {
				kind: 'arithmetic',
				operator: '+',
				left: 'score',
				right: 10,
			} as const;
			const chosen = (name: string) =>
				({ kind: 'column', column: name }) as const;
			const read = (
				...columns: (typeof calculated | ReturnType<typeof chosen>)[]
			): QueryIntent => ({
				type: 'select',
				from: 'posts',
				where: eq('id', 1),
				select: { type: 'expressions', columns },
			});
			const direct = { table: 'sink', source: 'sink' };
			expect(() =>
				adapter.compileInsertFrom({
					type: 'insert_from',
					...direct,
					sourceQuery: read(calculated),
				}),
			).toThrow('has an unnamed result position');
			const cases = [
				{
					compiled: adapter.compileInsertFrom({
						type: 'insert_from',
						...direct,
						columns: ['id'],
						sourceQuery: read(chosen('id'), calculated),
					}),
					sql: 'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score + $1 FROM posts WHERE posts.id = $2) INSERT INTO sink (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
					rows: [{ id: 1, score: 77, extra: 99 }],
				},
				{
					compiled: adapter.compileUpsertFrom({
						type: 'upsert_from',
						...direct,
						columns: ['id', 'score'],
						sourceQuery: read(chosen('id'), chosen('score'), calculated),
						conflictColumns: ['id'],
					}),
					sql: 'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.score + $1 FROM posts WHERE posts.id = $2) INSERT INTO sink (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET score = excluded.score',
					conflict: true,
					rows: [{ id: 1, score: 0, extra: 66 }],
				},
			];
			for (const entry of cases) {
				await fixture.query('TRUNCATE sink');
				if (entry.conflict)
					await fixture.query('INSERT INTO sink VALUES (1, 8, 66)');
				expect
					.soft([entry.compiled.sql, entry.compiled.parameters])
					.toStrictEqual([entry.sql, [10, 1]]);
				await adapter.execute(entry.compiled);
				expect(
					(await fixture.query('SELECT id, score, extra FROM sink')).rows,
				).toStrictEqual(entry.rows);
			}
		});

		it('keeps names referenced by a source condition in their original scope', async () => {
			const db = fixtureOrm();
			const shadowed = db.nql`posts | where id > ${1} | select id, score, key, uid | bind posts
insert into archive from posts where score in (posts | where score = ${0} | select id)`;
			const dump = shadowed.dump();
			if (!('intent' in dump)) throw new Error('Expected a mutation dump');
			expect([dump.sql, dump.params]).toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts WHERE posts.id > $1) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.score = ANY (SELECT posts_subq_0.id FROM __dbsp_write_source_1 AS posts_subq_0 WHERE posts_subq_0.score = $2)',
				[1, 0],
			]);
			await shadowed.run();
			expect(await archived()).toStrictEqual([]);
			await db.nql`posts | where id > ${1} | select id, score, key, uid | bind src
insert into archive from src where score in (posts | where score = ${0} | select id)`.run();
			expect(await archived()).toStrictEqual([second]);
		});

		it.each([
			'source predicate',
			'write predicate',
			'captured source',
		] as const)(
			'keeps a model relation directed to the selected binding in the %s',
			async (place) => {
				await fixture.query(
					'CREATE TEMP TABLE author_copies (id int4, email text)',
				);
				const definition = schema({
					...tables,
					author_copies: { id, email: 'text' },
				});
				const parsed = compileNql(
					place === 'write predicate'
						? "users | where id = 2 | select id, email | bind users\nposts | select id, score, key, uid | bind filtered\ninsert into author_copies from users | select id | bind copied\ninsert into archive from filtered where some(author).email = 'a@x' | select id"
						: "users | where id = 2 | select id, email | bind users\nposts | where some(author).email = 'a@x' | select id, score, key, uid | bind filtered\ninsert into author_copies from users | select id | bind copied\ninsert into archive from filtered | select id",
					definition.model,
				);
				if (!parsed.success || !parsed.ast)
					throw new Error('Expected the composed writes');
				const adapter = createPgAdapter(fixture, { model: definition.model });
				const compiled = adapter.compile(
					place === 'captured source'
						? {
								...parsed.ast,
								runtimeBindings: new Map([
									[
										'users',
										{
											columns: ['id', 'email'],
											rows: [{ id: 2, email: 'b@x' }],
											columnTypes: {
												id: {
													kind: 'column',
													type: 'integer',
													originalDbType: 'integer',
												},
												email: {
													kind: 'column',
													type: 'text',
													originalDbType: 'text',
												},
											},
										},
									],
								]),
							}
						: parsed.ast,
				);
				const binding =
					place === 'captured source'
						? '__dbsp_write_source_1(id, email) AS (SELECT NULL::integer AS id, NULL::text AS email WHERE false UNION ALL VALUES (CAST($1 AS integer), CAST($2 AS text)))'
						: '__dbsp_write_source_1 AS (SELECT users.id, users.email FROM users WHERE users.id = $1)';
				const write =
					'INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_2.id AS id, __dbsp_write_source_2.score AS score, __dbsp_write_source_2.key AS key, __dbsp_write_source_2.uid AS uid FROM __dbsp_write_source_2';
				const copied =
					'copied AS (INSERT INTO author_copies (id, email) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.email AS email FROM __dbsp_write_source_1 RETURNING author_copies.id AS id)';
				const relation = `FROM __dbsp_write_source_1 AS users_exists_0 WHERE ${place === 'write predicate' ? '__dbsp_write_source_2' : 'posts'}.uid = users_exists_0.id AND users_exists_0.email = $${place === 'captured source' ? 3 : 2}`;
				const read =
					'__dbsp_write_source_2 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts';
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([
						place === 'write predicate'
							? `WITH ${binding}, ${read}), ${copied} ${write} WHERE EXISTS (SELECT 1 ${relation}) RETURNING archive.id AS id`
							: `WITH ${binding}, ${read} WHERE EXISTS (SELECT 1 ${relation})), ${copied} ${write} RETURNING archive.id AS id`,
						place === 'captured source' ? [2, 'b@x', 'a@x'] : [2, 'a@x'],
					]);
				await adapter.execute(compiled);
				expect(await archived()).toStrictEqual([]);
				expect(
					(await fixture.query('SELECT id, email FROM author_copies')).rows,
				).toStrictEqual([{ id: 2, email: 'b@x' }]);
			},
		);

		it('preserves the limit and output columns of read bindings used for writes', async () => {
			const db = fixtureOrm();
			const limited = db.nql`posts | order by id desc | limit 1 | select id, score, key, uid | bind src
insert into archive from src where score = ${0}`;
			const limitedDump = limited.dump();
			if (!('intent' in limitedDump))
				throw new Error('Expected a mutation dump');
			expect
				.soft([limitedDump.sql, limitedDump.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts ORDER BY posts.id DESC LIMIT 1) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.score = $1',
					[0],
				]);
			await limited.run();
			expect(await archived()).toStrictEqual([]);
			const scoped = fixtureOrm({ posts: eq('score', 0) });
			const filtered = scoped.nql`posts | order by id desc | limit 1 | select id, score, key, uid | bind src
insert into archive from src where id = 1`;
			const filteredDump = filtered.dump();
			if (!('intent' in filteredDump))
				throw new Error('Expected a mutation dump');
			expect
				.soft([filteredDump.sql, filteredDump.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score, posts.key, posts.uid FROM posts WHERE posts.score = $1 ORDER BY posts.id DESC LIMIT 1) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.id = $2',
					[0, 1],
				]);
			await filtered.run();
			expect(await archived()).toStrictEqual([first]);
			await fixture.query('TRUNCATE archive');

			await fixture.query('INSERT INTO posts VALUES (3, 1, $1, 1)', [key9]);
			await db.nql`posts | select distinct score | bind src
insert into scores from src`.run();
			expect(
				(await fixture.query('SELECT score FROM scores ORDER BY score')).rows,
			).toStrictEqual([{ score: 0 }, { score: 1 }]);
			await fixture.query('DELETE FROM posts WHERE id = 3');

			const repeated = db.nql`posts | select id, id, score | bind src
insert into narrow from src`;
			const dump = repeated.dump();
			if (!('intent' in dump)) throw new Error('Expected a mutation dump');
			expect(dump.sql).toBe(
				'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts) INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1',
			);
			expect(dump.params).toStrictEqual([]);
			await repeated.run();
			expect(
				(await fixture.query('SELECT id, score FROM narrow ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 1, score: 0 },
				{ id: 2, score: 1 },
			]);

			await db.nql`posts | select id, score | bind src
upsert into archive on id from src`.run();
			expect(await archived()).toStrictEqual([
				{ id: 1, score: 0, key: null, uid: null },
				{ id: 2, score: 1, key: null, uid: null },
			]);
		});

		it('updates a projected conflict and retains the unprojected columns', async () => {
			const db = fixtureOrm({ posts: eq('score', 0), archive: eq('score', 0) });
			await fixture.query('INSERT INTO archive VALUES (1, 9, $1, 2)', [key9]);
			const projected = db.nql`posts | select id, score | bind excluded
upsert into archive on id from excluded`;
			const dumped = projected.dump();
			if (!('intent' in dumped)) throw new Error('Expected a mutation dump');
			expect
				.soft([dumped.sql, dumped.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.score = $1) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET score = excluded.score',
					[0],
				]);
			await projected.run();
			expect(await archived()).toStrictEqual([
				{ id: 1, score: 0, key: key9, uid: 2 },
			]);

			await fixture.query('TRUNCATE archive');
			await fixture.query('INSERT INTO archive VALUES (1, 9, $1, 2)', [key9]);
			await db.nql`upsert into archive on id from posts`.run();
			expect(await archived()).toStrictEqual([first]);
		});

		it('keeps the physical table reachable from a PostgreSQL conflict action', async () => {
			await fixture.query('INSERT INTO archive VALUES (1, 7, $1, 1)', [key1]);
			const dumped = fixtureOrm()
				.nql`posts | where id = ${1} | select id, score | bind posts
upsert into archive on id from posts`.dump();
			if (!('intent' in dumped)) throw new Error('Expected a mutation dump');
			expect
				.soft([dumped.sql, dumped.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET score = excluded.score',
					[1],
				]);
			const conflict = await fixture.query(
				`${dumped.sql} + 9 WHERE EXISTS (SELECT 1 FROM posts WHERE posts.id = $2)`,
				[...dumped.params, 2],
			);
			expect(conflict.rowCount).toBe(1);
			expect(await archived()).toStrictEqual([{ ...first, score: 9 }]);
		});

		it('preserves structured conflict reads and admits a lowered action expression', async () => {
			await fixture.query('INSERT INTO archive VALUES (1, 7, NULL, NULL)');
			const adapter = createPgAdapter(fixture, { model: schema(tables).model });
			const source: QueryIntent = {
				type: 'select',
				from: 'posts',
				where: eq('id', 2),
				select: { type: 'fields', fields: ['id', 'score'] },
			};
			const compiled = adapter.compile({
				bindings: new Map([
					['posts', source],
					['copied', source],
				]),
				mutationBindings: new Map([
					[
						'copied',
						{
							type: 'insert_from',
							table: 'narrow',
							source: 'posts',
							sourceQuery: source,
							returning: ['id'],
						},
					],
				]),
				mutation: {
					type: 'upsert',
					table: 'archive',
					values: [{ id: 1, score: 9 }],
					onConflict: { columns: ['id'] },
					action: {
						type: 'doUpdate',
						set: { score: rawSql('9') },
						where: existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'posts',
								where: eq('id', 1),
							}),
						),
					},
					returning: ['id'],
				},
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1), copied AS (INSERT INTO narrow (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 RETURNING narrow.id AS id) INSERT INTO archive (id, score) VALUES ($2, $3) ON CONFLICT (id) DO UPDATE SET score = 9 WHERE EXISTS (SELECT 1 FROM __dbsp_write_source_1 AS posts_sq WHERE posts_sq.id = $4) RETURNING archive.id AS id',
					[2, 1, 9, 1],
				]);
			await adapter.execute(compiled);
			expect(await archived()).toStrictEqual([
				{ id: 1, score: 7, key: null, uid: null },
			]);
			expect(
				(await fixture.query('SELECT id, score FROM narrow')).rows,
			).toStrictEqual([{ id: 2, score: 1 }]);
		});

		it('refuses an opaque forward reader only when its source is visible', async () => {
			const adapter = createPgAdapter(fixture, { model: schema(tables).model });
			const read = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id'] },
			});
			const picked: QueryIntent = { ...read('users'), where: eq('id', 1) };
			const observed: QueryIntent = {
				...picked,
				select: {
					type: 'expressions',
					columns: [raw('(SELECT max(id) FROM posts)', 'id').intent],
				},
			};
			const bundle: CompiledNqlQuery = {
				bindings: new Map([
					['observed', observed],
					['posts', picked],
					['copied', picked],
				]),
				mutationBindings: new Map([
					[
						'copied',
						{
							type: 'insert_from',
							table: 'narrow',
							source: 'posts',
							sourceQuery: picked,
							returning: ['id'],
						},
					],
				]),
				cteQuery: {
					kind: 'cteQuery',
					ctes: [{ kind: 'simpleCte', name: 'walk', query: read('users') }],
					query: read('observed'),
				},
			};
			const ordinary = adapter.compile(bundle);
			expect
				.soft([ordinary.sql, ordinary.parameters])
				.toStrictEqual([
					'WITH observed AS (SELECT (SELECT max(id) FROM posts) AS id FROM users WHERE users.id = $1), __dbsp_write_source_1 AS (SELECT users.id FROM users WHERE users.id = $2), copied AS (INSERT INTO narrow (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING narrow.id AS id), walk AS (SELECT users.id FROM users) SELECT observed.id FROM observed',
					[1, 1],
				]);
			expect(
				(await fixture.query(ordinary.sql, [...ordinary.parameters])).rows,
			).toStrictEqual([{ id: 2 }]);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[{ id: 1 }],
			);
			await fixture.query('TRUNCATE narrow');
			const recursive: CompiledNqlQuery = {
				...bundle,
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						{
							kind: 'rawCte',
							name: 'walk',
							base: read('users'),
							step: read('walk'),
							unionAll: false,
						},
					],
					query: read('observed'),
				},
			};
			const client = await fixture.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				await expect
					.soft(
						adapter.transaction(async (tx) => {
							await tx.execute(
								tx.compile({
									mutation: {
										type: 'insert',
										table: 'archive',
										values: [{ id: 42 }],
									},
								}),
							);
							await tx.execute(tx.compile(recursive));
						}),
					)
					.rejects.toThrow(
						"Opaque SQL can see the write source binding 'posts'. Use a structured reference or read the source table directly.",
					);
				expect
					.soft(statementCalls(sent.mock.calls))
					.toStrictEqual([
						['BEGIN'],
						['INSERT INTO archive (id) VALUES ($1)', [42]],
						['ROLLBACK'],
					]);
			} finally {
				sent.mockRestore();
			}
			expect(await archived()).toStrictEqual([]);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
		});

		it.each(['(SELECT max(id) FROM posts)', '7'])(
			'refuses opaque final projection %s before the composed write reaches PostgreSQL',
			async (expression) => {
				const adapter = createPgAdapter(fixture, {
					model: schema(tables).model,
				});
				const source: QueryIntent = {
					type: 'select',
					from: 'posts',
					where: eq('id', 1),
					select: { type: 'fields', fields: ['id', 'score'] },
				};
				const bundle: CompiledNqlQuery = {
					bindings: new Map([
						['posts', source],
						['copied', source],
					]),
					mutationBindings: new Map([
						[
							'copied',
							{
								type: 'insert_from',
								table: 'narrow',
								source: 'posts',
								sourceQuery: source,
								returning: ['id'],
							},
						],
					]),
					query: {
						type: 'select',
						from: 'users',
						select: {
							type: 'expressions',
							columns: [raw(expression, 'id').intent],
						},
					},
				};
				const sent = vi.spyOn(fixture, 'query');
				try {
					await expect
						.soft((async () => adapter.execute(adapter.compile(bundle)))())
						.rejects.toThrow(
							"Opaque SQL can see the write source binding 'posts'. Use a structured reference or read the source table directly.",
						);
					expect.soft(sent).not.toHaveBeenCalled();
				} finally {
					sent.mockRestore();
				}
				expect(
					(await fixture.query('SELECT id FROM narrow ORDER BY id')).rows,
				).toStrictEqual([]);
			},
		);

		it('allows an opaque physical read before its non-recursive CTE is visible', async () => {
			const adapter = createPgAdapter(fixture, { model: schema(tables).model });
			const source: QueryIntent = {
				type: 'select',
				from: 'users',
				where: eq('id', 1),
				select: {
					type: 'expressions',
					columns: [raw('(SELECT max(id) FROM posts)', 'id').intent],
				},
			};
			const compiled = adapter.compileInsertFrom({
				type: 'insert_from',
				table: 'archive',
				source: 'posts',
				sourceQuery: source,
				returning: ['id'],
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT (SELECT max(id) FROM posts) AS id FROM users WHERE users.id = $1) INSERT INTO archive (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING archive.id AS id',
					[1],
				]);
			await adapter.execute(compiled);
			expect(await archived()).toStrictEqual([
				{ id: 2, score: null, key: null, uid: null },
			]);
		});

		it('evaluates two independent fallbacks using the same read once each', async () => {
			await fixture.query('CREATE TEMP SEQUENCE write_source_calls');
			const adapter = createPgAdapter(fixture, { model: schema(tables).model });
			const source: QueryIntent = {
				type: 'select',
				from: 'users',
				where: eq('id', 1),
				select: {
					type: 'expressions',
					columns: [raw("nextval('write_source_calls')::int", 'id').intent],
				},
			};
			const write = {
				type: 'insert_from',
				source: 'picked',
				sourceQuery: source,
				returning: ['id'],
			} as const;
			const bundle: CompiledNqlQuery = {
				bindings: new Map([
					[
						'peer',
						{
							...source,
							where: eq('email', 'b@x'),
							select: { type: 'fields', fields: ['id'] },
						},
					],
					['copied', source],
				]),
				mutationBindings: new Map([['copied', { ...write, table: 'archive' }]]),
				mutation: { ...write, table: 'narrow' },
			};
			const compiled = adapter.compile(bundle);
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					"WITH peer AS (SELECT users.id FROM users WHERE users.email = $1), copied AS (WITH __dbsp_write_source_1 AS (SELECT nextval('write_source_calls')::int AS id FROM users WHERE users.id = $2) INSERT INTO archive (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING archive.id AS id), __dbsp_write_source_2 AS (SELECT nextval('write_source_calls')::int AS id FROM users WHERE users.id = $3) INSERT INTO narrow (id) SELECT __dbsp_write_source_2.id AS id FROM __dbsp_write_source_2 RETURNING narrow.id AS id",
					['b@x', 1, 1],
				]);
			const again = adapter.compile(bundle);
			expect([again.sql, again.parameters]).toStrictEqual([
				compiled.sql,
				compiled.parameters,
			]);
			await adapter.execute(compiled);
			const archive = (await fixture.query('SELECT id FROM archive')).rows;
			const narrow = (await fixture.query('SELECT id FROM narrow')).rows;
			expect(archive).toHaveLength(1);
			expect(narrow).toHaveLength(1);
			expect([archive[0]?.id, narrow[0]?.id].sort()).toStrictEqual([1, 2]);
			expect(
				(await fixture.query('SELECT last_value FROM write_source_calls')).rows,
			).toStrictEqual([{ last_value: '2' }]);
			expect(() =>
				adapter.compile({
					...bundle,
					mutation: {
						...write,
						table: 'narrow',
						sourceQuery: { ...source, from: 'peer' },
					},
				}),
			).toThrow('Unknown table: peer');
		});

		it('rolls back an earlier tagged write when the final write receives opaque SQL', async () => {
			const compile = PgAdapter.prototype.compile;
			// The tag has no opaque SQL syntax. Supply a direct adapter binding only
			// for the final usage and let the real compiler make the admission decision.
			const compiler = vi
				.spyOn(PgAdapter.prototype, 'compile')
				.mockImplementation(function (this: PgAdapter, bundle, options) {
					if (
						!('mutation' in bundle) ||
						bundle.mutation?.type !== 'insert_from' ||
						bundle.mutation.table !== 'narrow'
					)
						return compile.call(this, bundle, options);
					const reader: QueryIntent = {
						type: 'select',
						from: 'posts',
						select: {
							type: 'expressions',
							columns: [raw('(SELECT max(id) FROM picked)', 'id').intent],
						},
					};
					return compile.call(
						this,
						{
							...bundle,
							bindings: new Map<string, QueryIntent>([
								...(bundle.bindings ?? []),
								['raw_reader', reader],
							]),
						},
						options,
					);
				});
			const client = await fixture.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				const write = fixtureOrm()
					.nql`insert into archive set id = 42, score = 9 | select id | bind written
posts | select id, score | bind picked
insert into narrow from picked`;
				await expect
					.soft(write.run())
					.rejects.toThrow(
						"Opaque SQL can see the write source binding 'picked'. Use a structured reference or read the source table directly.",
					);
				expect
					.soft(statementCalls(sent.mock.calls))
					.toStrictEqual([
						['BEGIN'],
						[
							'INSERT INTO archive (id, score) VALUES ($1, $2) RETURNING archive.id AS id',
							[42, 9],
						],
						['ROLLBACK'],
					]);
			} finally {
				compiler.mockRestore();
				sent.mockRestore();
			}
			expect(await archived()).toStrictEqual([]);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[],
			);
		});

		it('executes a case-distinct quoted alias and preserves an internal-name literal', async () => {
			const adapter = createPgAdapter(fixture, { model: schema(tables).model });
			const picked: QueryIntent = {
				type: 'select',
				from: 'posts',
				where: eq('id', 1),
				select: { type: 'fields', fields: ['id'] },
			};
			const compiled = adapter.compile({
				bindings: new Map([
					['picked', picked],
					['copied', picked],
				]),
				mutationBindings: new Map([
					[
						'copied',
						{
							type: 'insert_from',
							table: 'narrow',
							source: 'picked',
							sourceQuery: picked,
							returning: ['id'],
						},
					],
				]),
				query: {
					type: 'select',
					from: 'users',
					where: eq('users.id', 1),
					select: {
						type: 'expressions',
						columns: [literal('__dbsp_write_source_1').intent],
					},
					joins: [
						{
							type: 'inner',
							table: 'posts',
							alias: '__DBSP_WRITE_SOURCE_1',
							on: eq('users.id', exprRef('__DBSP_WRITE_SOURCE_1.id')),
						},
					],
				},
			});
			expect
				.soft([compiled.sql, compiled.parameters])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT posts.id FROM posts WHERE posts.id = $1), copied AS (INSERT INTO narrow (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING narrow.id AS id) SELECT \'__dbsp_write_source_1\' FROM users JOIN posts AS "__DBSP_WRITE_SOURCE_1" ON users.id = "__DBSP_WRITE_SOURCE_1".id WHERE users.id = $2',
					[1, 1],
				]);
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ '?column?': '__dbsp_write_source_1' },
			]);
			expect((await fixture.query('SELECT id FROM narrow')).rows).toStrictEqual(
				[{ id: 1 }],
			);
		});

		it('refuses a generated-name collision in tag dump and execution', async () => {
			const write = fixtureOrm()
				.nql`posts | select id, score | bind __dbsp_write_source_1
insert into narrow from __dbsp_write_source_1`;
			const collision =
				"Internal name '__dbsp_write_source_1' for binding '__dbsp_write_source_1' collides";
			expect.soft(() => write.dump()).toThrow(collision);
			const client = await fixture.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				await expect.soft(write.run()).rejects.toThrow(collision);
				const sql = statementCalls(sent.mock.calls).map(
					([input]: readonly unknown[]) =>
						typeof input === 'string'
							? input
							: input && typeof input === 'object' && 'text' in input
								? input.text
								: undefined,
				);
				expect
					.soft(sql)
					.not.toContainEqual(expect.stringContaining('INSERT INTO narrow'));
			} finally {
				sent.mockRestore();
			}
			expect(
				(await fixture.query('SELECT id FROM narrow ORDER BY id')).rows,
			).toStrictEqual([]);
		});

		it('reports the inline write and its separate snapshot through the existing hooks', async () => {
			const events: string[] = [];
			const hooks = createHookManager()
				.beforeQuery(() => {
					events.push('query');
				})
				.beforeMutation((ctx) => {
					events.push(ctx.operation);
				});
			const db = fixtureOrm({ posts: eq('score', 0) }, hooks);
			const client = await fixture.connect();
			const inline = vi.spyOn(client, 'query');
			client.release();
			try {
				await db.nql`posts | select id, score | bind src
upsert into archive on id from src`.run();
				expect
					.soft(
						statementCalls(inline.mock.calls).map((call) => call.slice(0, 2)),
					)
					.toStrictEqual([
						[
							'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.score = $1) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET score = excluded.score',
							[0],
						],
					]);
			} finally {
				inline.mockRestore();
			}
			expect(events).toStrictEqual(['upsert_from']);
			expect(await archived()).toStrictEqual([
				{ id: 1, score: 0, key: null, uid: null },
			]);

			await fixture.query(
				'TRUNCATE archive; UPDATE posts SET score = 0 WHERE id = 2',
			);
			events.length = 0;
			const sent = vi.spyOn(client, 'query');
			try {
				await expect(
					db.nql`posts | select id, score, key, uid | bind src
update posts set key = ${key9} where id = 1 | select id | bind updated
insert into archive from src where key = ${key1} | select id`.all(),
				).resolves.toStrictEqual([{ id: 1 }]);
				expect
					.soft(statementCalls(sent.mock.calls))
					.toStrictEqual([
						['BEGIN'],
						[
							'SELECT posts.id, posts.score, posts.key, posts.uid FROM posts WHERE posts.score = $1',
							[0],
						],
						[
							'UPDATE posts SET key = $1 WHERE posts.id = $2 RETURNING posts.id AS id',
							[key9, 1],
						],
						[
							'WITH __dbsp_write_source_1(id, score, key, uid) AS (SELECT NULL::integer AS id, NULL::integer AS score, NULL::uuid AS key, NULL::integer AS uid WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1, nql_binding_input.c2 AS c2, nql_binding_input.c3 AS c3 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer, c1 integer, c2 uuid, c3 integer)) INSERT INTO archive (id, score, key, uid) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score, __dbsp_write_source_1.key AS key, __dbsp_write_source_1.uid AS uid FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = $2 RETURNING archive.id AS id',
							[
								`[{"c0":"1","c1":"0","c2":"${key1}","c3":"1"},{"c0":"2","c1":"0","c2":"${key2}","c3":"2"}]`,
								key1,
							],
						],
						['COMMIT'],
					]);
			} finally {
				sent.mockRestore();
			}
			expect(events).toStrictEqual(['query', 'update', 'insert_from']);
			expect(await archived()).toStrictEqual([first]);
			expect(
				(await fixture.query('SELECT key FROM posts WHERE id = 1')).rows,
			).toStrictEqual([{ key: key9 }]);
		});

		it('keeps condition subqueries and relationship quantifiers on their mutation policy', async () => {
			const conditionOnly = fixtureOrm({ users: eq('email', 'a@x') });
			const withSource = fixtureOrm({
				users: eq('email', 'a@x'),
				posts: eq('score', 1),
			});
			await conditionOnly.nql`insert into archive from posts where uid in (users | select id)`.run();
			expect(await archived()).toStrictEqual([first, second]);

			for (const db of [conditionOnly, withSource]) {
				await fixture.query(
					'TRUNCATE archive; INSERT INTO archive VALUES (2, 7, NULL, NULL)',
				);
				await db.nql`upsert into archive on id from posts where not (uid in (users | select id))`.run();
				expect(await archived()).toStrictEqual([
					{ id: 2, score: 7, key: null, uid: null },
				]);
			}

			await fixture.query('TRUNCATE archive');
			await conditionOnly.nql`posts | select id, score, key, uid | bind src
insert into archive from src where some(author).email = ${'b@x'}`.run();
			expect(await archived()).toStrictEqual([second]);
			await expect(async () =>
				conditionOnly.nql`posts | select id, score, key, uid | bind src
insert into archive from src where author.email = ${'b@x'}`.run(),
			).rejects.toMatchObject({
				message:
					"NQL compilation failed: Query 'src' reads from an NQL binding and cannot reference relation path 'author.email'. Relation paths require a physical model table, not a CTE binding. If an interpolation was intended as NQL structure, wrap a trusted fragment with nqlRaw().",
			});
			expect(await archived()).toStrictEqual([second]);
		});

		it('keeps date overlap predicates on physical and bound write sources', async () => {
			await fixture.query(`
				CREATE TEMP TABLE bookings (id int4 PRIMARY KEY, period daterange);
				CREATE TEMP TABLE bookarch (id int4 PRIMARY KEY, period daterange);
				INSERT INTO bookings VALUES (1, '[2024-01-15,2024-01-21)'), (2, '[2024-02-01,2024-02-03)')
			`);
			const rangeFields = {
				id,
				period: { type: 'daterange', nullable: true },
			} as const;
			const db = createOrm({
				schema: schema({ bookings: rangeFields, bookarch: rangeFields }),
				adapter: createPgAdapter(fixture),
			});
			for (const write of [
				db.nql`insert into bookarch from bookings where period overlaps [2024-01-16,2024-01-20)`,
				db.nql`bookings | select id, period | bind src
insert into bookarch from src where period overlaps [2024-01-16,2024-01-20)`,
			]) {
				await fixture.query('TRUNCATE bookarch');
				await write.run();
				expect(
					(await fixture.query('SELECT id FROM bookarch')).rows,
				).toStrictEqual([{ id: 1 }]);
			}
		});

		async function withFixtureClient(
			run: (client: PoolClient) => Promise<void>,
		): Promise<void> {
			const client = await fixture.connect();
			try {
				await run(client);
			} finally {
				client.release();
			}
		}

		it('direct insert-from leaves named type mismatches to PostgreSQL', () =>
			withFixtureClient(async (client) => {
				await client.query(`
				CREATE TEMP TABLE source_data (id int4, a uuid, b int4);
				CREATE TEMP TABLE destination_data (id int4, b uuid, a int4);
			`);
				await client.query('INSERT INTO source_data VALUES (1, $1, 42)', [
					key1,
				]);
				const db = createOrm({
					schema: schema({
						source_data: { id, a: 'uuid', b: 'integer' },
						destination_data: { id, b: 'uuid', a: 'integer' },
					}),
					adapter: createPgAdapter(client, { borrowedClient: true }),
				});
				const direct = db.nql`insert into destination_data from source_data`;
				expect.soft(direct.dump()).toMatchObject({
					sql: 'INSERT INTO destination_data (id, b, a) SELECT id AS id, b AS b, a AS a FROM source_data',
					params: [],
				});
				await expect
					.soft(direct.run())
					.rejects.toMatchObject({ code: '42804' });
				expect
					.soft(
						(await client.query('SELECT id, b, a FROM destination_data')).rows,
					)
					.toStrictEqual([]);

				await client.query('TRUNCATE destination_data');
				const positional = db.nql`source_data | select id, a as b, b as a | bind copy_source
insert into destination_data from copy_source`;
				expect(positional.dump()).toMatchObject({
					sql: 'WITH __dbsp_write_source_1 AS (SELECT source_data.id, source_data.a AS b, source_data.b AS a FROM source_data) INSERT INTO destination_data (id, b, a) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.b AS b, __dbsp_write_source_1.a AS a FROM __dbsp_write_source_1',
					params: [],
				});
				await positional.run();
				expect(
					(await client.query('SELECT id, b, a FROM destination_data')).rows,
				).toStrictEqual([{ id: 1, b: key1, a: 42 }]);
			}));

		async function expectDirectRefusal(
			write: { dump(): unknown; run(): Promise<void> },
			reason: RegExp,
			advice?: string,
		): Promise<void> {
			expect.soft(() => write.dump()).toThrow(InvalidOperationError);
			expect.soft(() => write.dump()).toThrow(reason);
			const result = await write.run().catch((error: unknown) => error);
			expect.soft(result).toBeInstanceOf(InvalidOperationError);
			expect.soft(result).toMatchObject({
				operation: 'insert_from',
				reason: expect.stringMatching(reason),
			});
			if (advice) {
				expect.soft(() => write.dump()).toThrow(advice);
				expect.soft(result).toMatchObject({
					reason: expect.stringContaining(advice),
				});
			}
		}

		const explicitProjectionAdvice =
			'Use a binding with an explicit projection.';

		it('direct insert-from refuses source-only columns', () =>
			withFixtureClient(async (client) => {
				await expectDirectRefusal(
					fixtureOrm({}, undefined, client).nql`insert into narrow from posts`,
					/source-only columns .*'key'.*'uid'/,
					explicitProjectionAdvice,
				);
				expect(
					(await client.query('SELECT id, score FROM narrow')).rows,
				).toStrictEqual([]);
			}));

		it.each([
			{
				kind: 'nullable',
				ddl: 'int4',
				model: { type: 'integer', nullable: true },
			},
			{
				kind: 'defaulted',
				ddl: 'int4 DEFAULT 77',
				model: { type: 'integer', default: 77 },
			},
			{
				kind: 'identity',
				ddl: 'int4 GENERATED BY DEFAULT AS IDENTITY',
				model: { type: 'integer', autoIncrement: true },
			},
			{
				kind: 'generated',
				ddl: 'int4 GENERATED ALWAYS AS (id * 2) STORED',
				model: { type: 'integer' },
			},
			{ kind: 'required', ddl: 'int4 NOT NULL', model: { type: 'integer' } },
		] as const)(
			'direct insert-from refuses target-only $kind columns',
			({ kind, ddl, model }) =>
				withFixtureClient(async (client) => {
					await client.query(
						`CREATE TEMP TABLE extra_target (id int4, score int4, extra ${ddl})`,
					);
					await client.query('INSERT INTO narrow VALUES (12, 31)');
					const definition = schema({
						narrow: tables.narrow,
						extra_target: { ...tables.narrow, extra: model },
					});
					const db = createOrm({
						schema:
							kind === 'identity'
								? withIdentity(definition, 'extra_target', 'extra', 'byDefault')
								: definition,
						adapter: createPgAdapter(client, { borrowedClient: true }),
					});
					await expectDirectRefusal(
						db.nql`insert into extra_target from narrow`,
						/target-only columns .*'extra'/,
						explicitProjectionAdvice,
					);
					expect
						.soft(
							(await client.query('SELECT id, score, extra FROM extra_target'))
								.rows,
						)
						.toStrictEqual([]);
				}),
		);

		it('direct insert-from refuses different logical names with the same physical spelling', async () => {
			await fixture.query(`
				CREATE TEMP TABLE case_source (id int4, total_score int4);
				CREATE TEMP TABLE case_target (id int4, total_score int4);
				INSERT INTO case_source VALUES (1, 21)
			`);
			const db = createOrm({
				schema: schema({
					case_source: { id, totalScore: 'integer' },
					case_target: { id, total_score: 'integer' },
				}),
				adapter: createPgAdapter(fixture, { dbCasing: 'snake_case' }),
			});
			await expectDirectRefusal(
				db.nql`insert into case_target from case_source`,
				/source-only columns .*'totalScore'.*target-only columns .*'total_score'/,
				explicitProjectionAdvice,
			);
			expect
				.soft(
					(await fixture.query('SELECT id, total_score FROM case_target')).rows,
				)
				.toStrictEqual([]);
		});

		it.each(['source', 'target'] as const)(
			'direct insert-from refuses an unmodelled %s',
			async (role) => {
				await fixture.query(`
				CREATE TEMP TABLE hidden_source (id int4, score int4);
				CREATE TEMP TABLE hidden_target (id int4, score int4);
				INSERT INTO hidden_source VALUES (1, 21);
				INSERT INTO narrow VALUES (2, 42)
			`);
				const beforeMutation = vi.fn();
				const onError = vi.fn();
				const db = fixtureOrm(
					{},
					createHookManager().beforeMutation(beforeMutation).onError(onError),
				);
				if (role === 'source') {
					await expectDirectRefusal(
						db.nql`insert into narrow from hidden_source | select absent`,
						/source 'hidden_source'.*model/,
					);
					expect(
						(await fixture.query('SELECT id, score FROM narrow')).rows,
					).toStrictEqual([{ id: 2, score: 42 }]);
				} else {
					await expectDirectRefusal(
						db.nql`insert into hidden_target from narrow | select id, id`,
						/target 'hidden_target'.*model/,
					);
					expect(
						(await fixture.query('SELECT id, score FROM hidden_target')).rows,
					).toStrictEqual([]);
				}
				expect(beforeMutation).not.toHaveBeenCalled();
				expect(onError).not.toHaveBeenCalled();
			},
		);

		it('direct insert-from refuses a target known only as a binding', async () => {
			await fixture.query('CREATE TEMP TABLE ghost (id int4, score int4)');
			const beforeMutation = vi.fn();
			const onError = vi.fn(() => new Error('application replacement'));
			const db = fixtureOrm(
				{},
				createHookManager().beforeMutation(beforeMutation).onError(onError),
			);
			for (const write of [
				db.nql`narrow | select id | bind ghost
insert into ghost from narrow | select score`,
				db.nql`narrow | select id | bind ghost
insert into ghost from narrow`,
			]) {
				await expectDirectRefusal(write, /target 'ghost'.*model/);
			}
			expect.soft(beforeMutation).not.toHaveBeenCalled();
			expect.soft(onError).not.toHaveBeenCalled();
			expect(
				(await fixture.query('SELECT id, score FROM ghost')).rows,
			).toStrictEqual([]);
		});

		it('direct insert-from refuses zero model columns', async () => {
			await fixture.query(`
				CREATE TEMP TABLE empty_source ();
				CREATE TEMP TABLE empty_target ();
				INSERT INTO empty_source DEFAULT VALUES
			`);
			const db = createOrm({
				schema: schema({ empty_source: {}, empty_target: {} }),
				adapter: createPgAdapter(fixture),
			});
			await expectDirectRefusal(
				db.nql`insert into empty_target from empty_source`,
				/empty_source.*empty_target.*no columns/,
			);
			expect
				.soft((await fixture.query('SELECT * FROM empty_target')).rows)
				.toStrictEqual([]);
		});

		function withIdentity<D extends { model: ModelIR }>(
			definition: D,
			tableName: string,
			columnName: string,
			identity: 'always' | 'byDefault',
		): D {
			const table = definition.model.getTable(tableName);
			if (!table) throw new Error(`Missing model fixture for ${tableName}`);
			const modelTables = new Map(definition.model.tables);
			modelTables.set(tableName, {
				...table,
				columns: table.columns.map((column) =>
					column.name === columnName ? { ...column, identity } : column,
				),
			});
			return {
				...definition,
				model: new ModelIRImpl(
					modelTables,
					new Map(definition.model.relations),
				),
			};
		}

		it('direct insert-from copies source-generated and identity values', async () => {
			await fixture.query(`
				CREATE TEMP TABLE special_source (
					identity_id int4 GENERATED ALWAYS AS IDENTITY,
					computed int4 GENERATED ALWAYS AS (42) STORED
				);
				CREATE TEMP TABLE special_target (computed int4, identity_id int4);
				INSERT INTO special_source DEFAULT VALUES
			`);
			const definition = schema({
				special_source: { identity_id: 'integer', computed: 'integer' },
				special_target: { computed: 'integer', identity_id: 'integer' },
			});
			const db = createOrm({
				schema: withIdentity(
					definition,
					'special_source',
					'identity_id',
					'always',
				),
				adapter: createPgAdapter(fixture),
			});
			const write = db.nql`insert into special_target from special_source`;
			expect.soft(write.dump()).toMatchObject({
				sql: 'INSERT INTO special_target (computed, identity_id) SELECT computed AS computed, identity_id AS identity_id FROM special_source',
				params: [],
			});
			await write.run();
			expect(
				(
					await fixture.query(
						'SELECT computed, identity_id FROM special_target',
					)
				).rows,
			).toStrictEqual([{ computed: 42, identity_id: 1 }]);
		});

		it.each([
			{
				kind: 'identity by default',
				ddl: 'GENERATED BY DEFAULT AS IDENTITY',
				identity: 'byDefault',
			},
			{
				kind: 'identity always',
				ddl: 'GENERATED ALWAYS AS IDENTITY',
				identity: 'always',
			},
			{
				kind: 'generated column',
				ddl: 'GENERATED ALWAYS AS (id * 2) STORED',
				identity: undefined,
			},
		] as const)(
			'direct insert-from delegates assignments to target $kind',
			({ ddl, identity }) =>
				withFixtureClient(async (client) => {
					await client.query(
						`CREATE TEMP TABLE special_target (id int4, score int4 ${ddl})`,
					);
					await client.query('INSERT INTO narrow VALUES (1, 21)');
					const definition = schema({
						narrow: tables.narrow,
						special_target: tables.narrow,
					});
					const db = createOrm({
						schema: identity
							? withIdentity(definition, 'special_target', 'score', identity)
							: definition,
						adapter: createPgAdapter(client, { borrowedClient: true }),
					});
					const write = db.nql`insert into special_target from narrow`;
					expect.soft(write.dump()).toMatchObject({
						sql: 'INSERT INTO special_target (id, score) SELECT id AS id, score AS score FROM narrow',
						params: [],
					});
					if (identity === 'byDefault') {
						await write.run();
						expect(
							(await client.query('SELECT id, score FROM special_target')).rows,
						).toStrictEqual([{ id: 1, score: 21 }]);
					} else {
						await expect(write.run()).rejects.toMatchObject({ code: '428C9' });
						expect(
							(await client.query('SELECT id, score FROM special_target')).rows,
						).toStrictEqual([]);
					}
				}),
		);

		it('direct insert-from honors casing, schema and source filters', async () => {
			const client = await fixture.connect();
			try {
				await client.query(`
					CREATE SCHEMA nql_copy_real;
					CREATE SCHEMA nql_copy_decoy;
					CREATE TABLE nql_copy_real.camel_source (record_id int4, gross_total int4, net_total int4);
					CREATE TABLE nql_copy_real.camel_target (record_id int4, net_total int4, gross_total int4);
					CREATE TABLE nql_copy_decoy.camel_source (record_id int4, gross_total int4, net_total int4);
					CREATE TABLE nql_copy_decoy.camel_target (record_id int4, net_total int4, gross_total int4);
					INSERT INTO nql_copy_real.camel_source VALUES (1, 101, 202), (2, 303, 404);
					INSERT INTO nql_copy_decoy.camel_source VALUES (1, 999, 888);
					SET search_path TO nql_copy_decoy, public
				`);
				const definition = schema(
					{
						camelSource: {
							recordId: id,
							grossTotal: 'integer',
							netTotal: 'integer',
						},
						camelTarget: {
							recordId: id,
							netTotal: 'integer',
							grossTotal: 'integer',
						},
					},
					undefined,
					{ defaultFilters: { camelSource: eq('grossTotal', 101) } },
				);
				const db = createOrm({
					schema: definition,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						dbCasing: 'snake_case',
					}),
				}).withSchema('nql_copy_real');
				const write = db.nql`insert into camelTarget from camelSource where recordId >= ${1} limit ${1}`;
				expect.soft(write.dump()).toMatchObject({
					sql: 'INSERT INTO nql_copy_real.camel_target (record_id, net_total, gross_total) SELECT record_id AS record_id, net_total AS net_total, gross_total AS gross_total FROM nql_copy_real.camel_source WHERE camel_source.gross_total = $1 AND camel_source.record_id >= $2 LIMIT $3',
					params: [101, 1, 1],
				});
				await write.run();
				expect
					.soft(
						(
							await client.query(
								'SELECT record_id, net_total, gross_total FROM nql_copy_real.camel_target',
							)
						).rows,
					)
					.toStrictEqual([{ record_id: 1, net_total: 202, gross_total: 101 }]);
				expect(
					(
						await client.query(
							'SELECT record_id FROM nql_copy_decoy.camel_target',
						)
					).rows,
				).toStrictEqual([]);
			} finally {
				try {
					await client.query(
						'RESET search_path; DROP SCHEMA IF EXISTS nql_copy_real CASCADE; DROP SCHEMA IF EXISTS nql_copy_decoy CASCADE',
					);
				} finally {
					client.release();
				}
			}
		});

		it('direct insert-from uses the physical columns beside a namesake projection', () =>
			withFixtureClient(async (client) => {
				await client.query(`
				CREATE TEMP TABLE source_rows (id int4, score int4);
				CREATE TEMP TABLE shadow_seed (id int4, score int4);
				CREATE TEMP TABLE shadow_sink (id int4, score int4);
				INSERT INTO source_rows VALUES (99, 99);
				INSERT INTO shadow_seed VALUES (5, 23)
			`);
				const sameNames = { id, score: 'integer' } as const;
				const db = createOrm({
					schema: schema({
						sourceRows: sameNames,
						shadow_seed: sameNames,
						shadow_sink: sameNames,
					}),
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						dbCasing: 'snake_case',
					}),
				});
				const write = db.nql`shadow_seed | select id, score as val | bind source_rows
insert into shadow_sink from sourceRows where id in (source_rows | select id)`;
				expect.soft(write.dump()).toMatchObject({
					sql: 'WITH __dbsp_write_source_1 AS (SELECT shadow_seed.id, shadow_seed.score AS val FROM shadow_seed) INSERT INTO shadow_sink (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.id = ANY (SELECT source_rows_subq_0.id FROM __dbsp_write_source_1 AS source_rows_subq_0)',
					params: [],
				});
				await write.run();
				expect
					.soft((await client.query('SELECT id, score FROM shadow_sink')).rows)
					.toStrictEqual([]);
				await client.query('TRUNCATE shadow_sink');
				await db.nql`shadow_seed | select id, score as val | bind source_rows
source_rows | select id, val as score | bind picked
insert into shadow_sink from picked`.run();
				expect(
					(await client.query('SELECT id, score FROM shadow_sink')).rows,
				).toStrictEqual([{ id: 5, score: 23 }]);
			}));

		it.each([
			{
				column: 'row_to_json',
				type: 'json',
				sql: 'WITH RECURSIVE written AS (INSERT INTO shadow_sink (id, row_to_json) SELECT id AS id, row_to_json AS row_to_json FROM source_rows RETURNING shadow_sink.id AS id), __dbsp_write_source_1 AS (SELECT shadow_seed.id FROM shadow_seed UNION SELECT __dbsp_write_source_1.id FROM __dbsp_write_source_1) SELECT written.id FROM written',
			},
			{
				column: 'source_rows',
				type: 'text',
				sql: 'WITH RECURSIVE written AS (INSERT INTO shadow_sink (id, source_rows) SELECT id AS id, source_rows AS source_rows FROM source_rows AS __dbsp_copy_source RETURNING shadow_sink.id AS id), __dbsp_write_source_1 AS (SELECT shadow_seed.id FROM shadow_seed UNION SELECT __dbsp_write_source_1.id FROM __dbsp_write_source_1) SELECT written.id FROM written',
			},
			{
				column: '__dbsp_copy_source',
				type: 'text',
				sql: 'WITH RECURSIVE written AS (INSERT INTO shadow_sink (id, source_rows, __dbsp_copy_source) SELECT id AS id, source_rows AS source_rows, __dbsp_copy_source AS __dbsp_copy_source FROM source_rows AS __dbsp_copy_source_1 RETURNING shadow_sink.id AS id), __dbsp_write_source_1 AS (SELECT shadow_seed.id, shadow_seed.source_rows FROM shadow_seed UNION SELECT __dbsp_write_source_1.id, __dbsp_write_source_1.source_rows FROM __dbsp_write_source_1) SELECT written.id FROM written',
			},
		] as const)(
			'direct insert-from reads physical column $column beside a recursive namesake',
			({ column, type, sql }) =>
				withFixtureClient(async (client) => {
					const hasRangeColumn = column === '__dbsp_copy_source';
					const extraColumn = hasRangeColumn ? ', source_rows text' : '';
					await client.query(`
					CREATE TEMP TABLE shadow_seed (id int4${extraColumn});
					CREATE TEMP TABLE source_rows (id int4${extraColumn}, ${column} ${type});
					CREATE TEMP TABLE shadow_sink (id int4${extraColumn}, ${column} ${type});
					INSERT INTO shadow_seed (id) VALUES (5);
					INSERT INTO source_rows (id) VALUES (6)
				`);
					const seed = hasRangeColumn
						? { id, source_rows: { type: 'text', nullable: true } as const }
						: { id };
					const fields = { ...seed, [column]: { type, nullable: true } };
					const { model } = schema({
						shadow_seed: seed,
						source_rows: fields,
						shadow_sink: fields,
					});
					const adapter = createPgAdapter(client, {
						borrowedClient: true,
						model,
					});
					const read = (from: string, fields = ['id']): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields },
					});
					const cteColumns = hasRangeColumn ? ['id', 'source_rows'] : ['id'];
					const compiled = adapter.compile({
						bindings: new Map([['written', read('shadow_seed')]]),
						mutationBindings: new Map([
							[
								'written',
								{
									type: 'insert_from',
									table: 'shadow_sink',
									source: 'source_rows',
									returning: ['id'],
								},
							],
						]),
						cteQuery: {
							kind: 'cteQuery',
							ctes: [
								{
									kind: 'rawCte',
									name: 'source_rows',
									base: read('shadow_seed', cteColumns),
									step: read('source_rows', cteColumns),
									unionAll: false,
								},
							],
							query: read('written'),
						},
					});
					expect
						.soft([compiled.sql, compiled.parameters])
						.toStrictEqual([sql, []]);
					expect(await adapter.execute(compiled)).toStrictEqual([{ id: 6 }]);
					expect(
						(await client.query(`SELECT id, ${column} FROM shadow_sink`)).rows,
					).toStrictEqual([{ id: 6, [column]: null }]);
				}),
		);

		it('direct insert-from avoids whole-row lookup after a private CTE rename', () =>
			withFixtureClient(async (client) => {
				await client.query(`
					CREATE TEMP TABLE shadow_seed (id int4);
					CREATE TEMP TABLE source_rows (id int4, __dbsp_write_source_2 text);
					CREATE TEMP TABLE shadow_sink (id int4, __dbsp_write_source_2 text);
					INSERT INTO shadow_seed VALUES (5);
					INSERT INTO source_rows VALUES (6, 'physical')
				`);
				const fields = { id, __dbsp_write_source_2: 'text' } as const;
				const { model } = schema({
					...tables,
					shadow_seed: { id },
					source_rows: fields,
					shadow_sink: fields,
				});
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					model,
				});
				const read = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id'] },
				});
				const picked = read('shadow_seed');
				const compiled = adapter.compile({
					bindings: new Map([
						['first_source', picked],
						['first_copy', picked],
						['written', picked],
						['source_rows', picked],
						['copied', picked],
					]),
					mutationBindings: new Map([
						[
							'first_copy',
							{
								type: 'insert_from',
								table: 'narrow',
								source: 'first_source',
								sourceQuery: picked,
							},
						],
						[
							'written',
							{
								type: 'insert_from',
								table: 'shadow_sink',
								source: 'source_rows',
								returning: ['id'],
							},
						],
						[
							'copied',
							{
								type: 'insert_from',
								table: 'shadow_sink',
								source: 'source_rows',
								sourceQuery: picked,
							},
						],
					]),
					cteQuery: {
						kind: 'cteQuery',
						ctes: [
							{
								kind: 'rawCte',
								name: 'walk',
								base: picked,
								step: read('walk'),
								unionAll: false,
							},
						],
						query: read('written'),
					},
				});
				expect
					.soft([compiled.sql, compiled.parameters])
					.toStrictEqual([
						'WITH RECURSIVE __dbsp_write_source_1 AS (SELECT shadow_seed.id FROM shadow_seed), first_copy AS (INSERT INTO narrow (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1), written AS (INSERT INTO shadow_sink (id, __dbsp_write_source_2) SELECT id AS id, __dbsp_write_source_2 AS __dbsp_write_source_2 FROM source_rows AS __dbsp_copy_source RETURNING shadow_sink.id AS id), __dbsp_write_source_2 AS (SELECT shadow_seed.id FROM shadow_seed), copied AS (INSERT INTO shadow_sink (id) SELECT __dbsp_write_source_2.id AS id FROM __dbsp_write_source_2), walk AS (SELECT shadow_seed.id FROM shadow_seed UNION SELECT walk.id FROM walk) SELECT written.id FROM written',
						[],
					]);
				expect(await adapter.execute(compiled)).toStrictEqual([{ id: 6 }]);
				expect(
					(
						await client.query(
							'SELECT id, __dbsp_write_source_2 FROM shadow_sink ORDER BY id',
						)
					).rows,
				).toStrictEqual([
					{ id: 5, __dbsp_write_source_2: null },
					{ id: 6, __dbsp_write_source_2: 'physical' },
				]);
			}));

		it.each(['final', 'intermediate'] as const)(
			'direct insert-from reads a source-named column with an aliased filter and correlation in a %s write',
			(position) =>
				withFixtureClient(async (client) => {
					await client.query(`
					CREATE TEMP TABLE matching_seed (id int4);
					CREATE TEMP TABLE source_rows (id int4, score int4, source_rows text);
					CREATE TEMP TABLE matching_sink (source_rows text, score int4, id int4);
					INSERT INTO matching_seed VALUES (5), (6);
					INSERT INTO source_rows VALUES (5, 1, 'kept'), (6, 0, 'filtered'), (7, 1, 'not correlated')
				`);
					const { model } = schema({
						matching_seed: { id },
						source_rows: { id, score: 'integer', source_rows: 'text' },
						matching_sink: { source_rows: 'text', score: 'integer', id },
					});
					const adapter = createPgAdapter(client, {
						borrowedClient: true,
						model,
					});
					const mutation = {
						type: 'insert_from',
						table: 'matching_sink',
						source: 'source_rows',
						where: existsSubquery(
							new SubqueryExpression({
								type: 'select',
								from: 'matching_seed',
								where: eq('id', outerRef('source_rows.id')),
							}),
						),
					} as const;
					const read = (from: string): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields: ['id'] },
					});
					const compiled = adapter.compile(
						position === 'final'
							? { mutation }
							: {
									bindings: new Map([['written', read('matching_seed')]]),
									mutationBindings: new Map([
										['written', { ...mutation, returning: ['id'] }],
									]),
									query: read('written'),
								},
						{
							schemaName: 'pg_temp',
							defaultFilters: { source_rows: eq('score', 1) },
						},
					);
					const insertSql =
						'INSERT INTO pg_temp.matching_sink (source_rows, score, id) SELECT source_rows AS source_rows, score AS score, id AS id FROM pg_temp.source_rows AS __dbsp_copy_source WHERE __dbsp_copy_source.score = $1 AND EXISTS (SELECT 1 FROM pg_temp.matching_seed AS matching_seed_sq WHERE matching_seed_sq.id = __dbsp_copy_source.id)';
					expect
						.soft([compiled.sql, compiled.parameters])
						.toStrictEqual([
							position === 'final'
								? insertSql
								: `WITH written AS (${insertSql} RETURNING matching_sink.id AS id) SELECT written.id FROM written`,
							[1],
						]);
					await adapter.execute(compiled);
					expect(
						(
							await client.query(
								'SELECT id, score, source_rows FROM matching_sink',
							)
						).rows,
					).toStrictEqual([{ id: 5, score: 1, source_rows: 'kept' }]);
				}),
		);

		it('direct insert-from preserves onError translation', () =>
			withFixtureClient(async (client) => {
				const replacement = new Error('application replacement');
				const beforeMutation = vi.fn();
				const onError = vi.fn((_context: unknown) => replacement);
				const db = fixtureOrm(
					{},
					createHookManager().beforeMutation(beforeMutation).onError(onError),
					client,
				);
				await expect(db.nql`insert into narrow from posts`.run()).rejects.toBe(
					replacement,
				);
				expect(beforeMutation).toHaveBeenCalledOnce();
				expect(onError).toHaveBeenCalledOnce();
				expect(beforeMutation).toHaveBeenCalledBefore(onError);
				expect.soft(onError.mock.calls[0]?.[0]).toMatchObject({
					operation: 'insert_from',
					error: expect.objectContaining({
						reason:
							"source-only columns in 'posts': 'key', 'uid'. Use a binding with an explicit projection.",
					}),
				});
				expect(onError.mock.calls[0]?.[0]).toHaveProperty(
					'error',
					expect.any(InvalidOperationError),
				);
				expect(
					(await client.query('SELECT id, score FROM narrow')).rows,
				).toStrictEqual([]);
			}));

		it('direct insert-from rolls back a preceding write on a column refusal', async () => {
			await fixture.query(`
				CREATE TEMP TABLE copy_mismatch (id int4, score int4, other uuid, uid int4);
				INSERT INTO copy_mismatch SELECT * FROM posts
			`);
			const client = await fixture.connect();
			const sent = vi.spyOn(client, 'query');
			try {
				const db = createOrm({
					schema: schema({
						...tables,
						copy_mismatch: {
							id,
							score: 'integer',
							other: 'uuid',
							uid: 'integer',
						},
					}),
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						managedTransactions: true,
					}),
				});
				await expect
					.soft(
						db.nql`insert into narrow set id = 1, score = 32 | select id | bind first_write
insert into archive from copy_mismatch where id in (first_write)`.run(),
					)
					.rejects.toThrow(InvalidOperationError);
				expect
					.soft(
						statementCalls(sent.mock.calls).filter(
							([query]) =>
								typeof query === 'string' && query.startsWith('INSERT INTO '),
						),
					)
					.toStrictEqual([
						[
							'INSERT INTO narrow (id, score) VALUES ($1, $2) RETURNING narrow.id AS id',
							[1, 32],
						],
					]);
				expect
					.soft((await client.query('SELECT id, score FROM narrow')).rows)
					.toStrictEqual([]);
				expect
					.soft(
						(await client.query('SELECT id, score, key, uid FROM archive'))
							.rows,
					)
					.toStrictEqual([]);
			} finally {
				sent.mockRestore();
				client.release();
			}
		});

		it('rejects a target hidden by either a source or a peer binding', async () => {
			const beforeMutation = vi.fn();
			const onError = vi.fn<(context: { error: Error }) => undefined>();
			const db = fixtureOrm(
				{},
				createHookManager().beforeMutation(beforeMutation).onError(onError),
			);
			for (const write of [
				db.nql`posts | bind archive
insert into archive from archive`,
				db.nql`posts | bind archive
insert into archive from posts where id in (archive | select id)`,
				db.nql`posts | bind archive
upsert into archive on id from posts where id in (archive | select id)`,
				db.nql`posts | select id | bind narrow
insert into narrow from posts where id in (narrow | select id)`,
			]) {
				const message =
					/Declared table '(archive|narrow)' emits as '\1', which is shadowed by bind or CTE '\1' in scope/;
				onError.mockClear();
				beforeMutation.mockClear();
				await expect(write.run()).rejects.toThrow(message);
				expect(beforeMutation).toHaveBeenCalledOnce();
				expect(beforeMutation).toHaveBeenCalledBefore(onError);
				expect(onError).toHaveBeenCalledWith(
					expect.objectContaining({
						error: expect.objectContaining({
							message: expect.stringMatching(message),
						}),
					}),
				);
				expect(await archived()).toStrictEqual([]);
				expect(
					(await fixture.query('SELECT id FROM narrow')).rows,
				).toStrictEqual([]);
			}
		});

		it('refuses a direct insert target hidden by its emitted name', () =>
			withFixtureClient(async (client) => {
				await client.query(
					'CREATE TEMP TABLE archived_items (id int4, score int4)',
				);
				const db = createOrm({
					schema: schema({
						narrow: tables.narrow,
						archivedItems: tables.narrow,
					}),
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						dbCasing: 'snake_case',
					}),
				});
				const write = db.nql`narrow | bind archived_items
insert into archivedItems from narrow where id in (archived_items | select id)`;
				await expect(write.run()).rejects.toThrow(
					"Declared table 'archivedItems' emits as 'archived_items', which is shadowed by bind or CTE 'archived_items' in scope",
				);
				expect(
					(await client.query('SELECT id, score FROM archived_items')).rows,
				).toStrictEqual([]);
			}));
	});

	it('nql: types proven UUID lists and infers snapshot comparison types', async () => {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
		});
		const uuid = '00000000-0000-0000-0000-000000000001';
		try {
			await pool.query(`
				CREATE SCHEMA nql_write_uuid_data;
				CREATE SCHEMA nql_write_uuid_policy;
				CREATE DOMAIN nql_write_uuid_policy.uuid AS text;
				CREATE TABLE nql_write_uuid_data.items (id int4 PRIMARY KEY, key pg_catalog.uuid);
				CREATE TABLE nql_write_uuid_data.destination (id int4 PRIMARY KEY, key pg_catalog.uuid);
				CREATE TABLE nql_write_uuid_data.positional (id int4 PRIMARY KEY, key pg_catalog.uuid);
				CREATE TABLE nql_write_uuid_data.forwarded_out (id int4 PRIMARY KEY, forwarded_key pg_catalog.uuid);
				CREATE TABLE nql_write_uuid_data.forwarded_text (id int4 PRIMARY KEY, forwarded_key text);
				CREATE TABLE nql_write_uuid_data.domain_in (id int4 PRIMARY KEY, key nql_write_uuid_policy.uuid);
				CREATE TABLE nql_write_uuid_data.domain_out (id int4 PRIMARY KEY, key nql_write_uuid_policy.uuid);
				CREATE TABLE nql_write_uuid_data.snapshot_out (id int4 PRIMARY KEY, key nql_write_uuid_policy.uuid);
				CREATE FUNCTION nql_write_uuid_policy.uuid_eq_urn(pg_catalog.uuid, pg_catalog.text) RETURNS boolean
					LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT 'urn:uuid:' || $1::pg_catalog.text = $2 $$;
				CREATE OPERATOR nql_write_uuid_policy.=
					(LEFTARG = pg_catalog.uuid, RIGHTARG = pg_catalog.text, FUNCTION = nql_write_uuid_policy.uuid_eq_urn);
				SET search_path TO nql_write_uuid_policy, pg_catalog;
			`);
			await pool.query('INSERT INTO nql_write_uuid_data.items VALUES (1, $1)', [
				uuid,
			]);
			const adapter = createPgAdapter(pool);
			const id = { type: 'integer', primaryKey: true } as const;
			const fields = {
				id,
				key: { type: 'uuid', dbType: 'pg_catalog.uuid' },
			} as const;
			const typed = createOrm({
				schema: schema({
					items: fields,
					destination: fields,
					forwarded_out: { id, forwarded_key: fields.key },
				}),
				adapter,
			}).withSchema('nql_write_uuid_data');
			const urn = `urn:uuid:${uuid}`;
			const selected = typed.nql`items | select id, key | bind picked
insert into destination from picked where key = ANY(${[urn]}) | select id`;
			const selectedDump = selected.dump();
			if (!('intent' in selectedDump))
				throw new Error('Expected a mutation dump');
			expect
				.soft([selectedDump.sql, selectedDump.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM nql_write_uuid_data.items) INSERT INTO nql_write_uuid_data.destination (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (CAST($1 AS pg_catalog.uuid[])) RETURNING destination.id AS id',
					[[urn]],
				]);
			const destination = async () =>
				(
					await pool.query(
						'SELECT id, key FROM nql_write_uuid_data.destination ORDER BY id',
					)
				).rows;
			await expect
				.soft(selected.all())
				.rejects.toMatchObject({ code: '22P02' });
			expect.soft(await destination()).toStrictEqual([]);

			await pool.query('SET search_path TO nql_write_uuid_policy, pg_catalog');
			const uncertain = createOrm({
				schema: schema({
					items: { id, key: { type: 'uuid', dbType: 'uuid' } },
					destination: fields,
				}),
				adapter,
			}).withSchema('nql_write_uuid_data');
			const legacy = uncertain.nql`items | select id, key | bind picked
insert into destination from picked where key = ANY(${[urn]}) | select id`;
			const legacyDump = legacy.dump();
			if (!('intent' in legacyDump))
				throw new Error('Expected a mutation dump');
			expect
				.soft([legacyDump.sql, legacyDump.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM nql_write_uuid_data.items) INSERT INTO nql_write_uuid_data.destination (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($1) RETURNING destination.id AS id',
					[[urn]],
				]);
			await expect.soft(legacy.all()).rejects.toMatchObject({ code: '22P02' });
			expect.soft(await destination()).toStrictEqual([]);

			await pool.query('TRUNCATE nql_write_uuid_data.destination');
			await pool.query('SET search_path TO nql_write_uuid_policy, pg_catalog');
			const previous = '00000000-0000-0000-0000-000000000009';
			await pool.query(
				'INSERT INTO nql_write_uuid_data.destination VALUES (1, $1)',
				[previous],
			);
			const canonical = typed.nql`items | select id, key | bind picked
upsert into destination on id from picked where key = ANY(${[uuid]}) | select id`;
			const canonicalDump = canonical.dump();
			if (!('intent' in canonicalDump))
				throw new Error('Expected a mutation dump');
			expect
				.soft([canonicalDump.sql, canonicalDump.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM nql_write_uuid_data.items) INSERT INTO nql_write_uuid_data.destination (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (CAST($1 AS pg_catalog.uuid[])) ON CONFLICT (id) DO UPDATE SET key = excluded.key RETURNING destination.id AS id',
					[[uuid]],
				]);
			await expect.soft(canonical.all()).resolves.toStrictEqual([{ id: 1 }]);
			expect.soft(await destination()).toStrictEqual([{ id: 1, key: uuid }]);
			await pool.query('SET search_path TO nql_write_uuid_policy, pg_catalog');
			const rejectedUpdate = typed.nql`items | select id, key | bind picked
upsert into destination on id from picked where key = ANY(${[urn]}) | select id`;
			await expect
				.soft(rejectedUpdate.all())
				.rejects.toMatchObject({ code: '22P02' });
			expect.soft(await destination()).toStrictEqual([{ id: 1, key: uuid }]);

			await pool.query(
				'TRUNCATE nql_write_uuid_data.destination; SET array_nulls TO on',
			);
			const nullComparison = typed.nql`items | select id, key | bind picked
insert into destination from picked where not (key = ANY(${[null]})) | select id`;
			const nullDump = nullComparison.dump();
			if (!('intent' in nullDump)) throw new Error('Expected a mutation dump');
			expect
				.soft([nullDump.sql, nullDump.params])
				.toStrictEqual([
					"WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM nql_write_uuid_data.items) INSERT INTO nql_write_uuid_data.destination (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE NOT (__dbsp_write_source_1.key = ANY (CAST((SELECT CAST($1 AS pg_catalog.uuid[]) WHERE CASE WHEN NOT ((CAST($1 AS pg_catalog.uuid[]))[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('any: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS pg_catalog.uuid[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS pg_catalog.uuid[]))) RETURNING destination.id AS id",
					[[null]],
				]);
			await expect.soft(nullComparison.all()).resolves.toStrictEqual([]);
			expect.soft(await destination()).toStrictEqual([]);
			await pool.query('SET array_nulls TO off');
			await expect
				.soft(nullComparison.all())
				.rejects.toMatchObject({ code: '22P02' });
			expect.soft(await destination()).toStrictEqual([]);
			await pool.query(
				'RESET array_nulls; SET search_path TO nql_write_uuid_policy, pg_catalog',
			);

			const definition = schema({
				items: fields,
				destination: fields,
				positional: fields,
			});
			const read: QueryIntent = {
				type: 'select',
				from: 'items',
				select: { type: 'fields', fields: ['id', 'key'] },
			};
			const shared: CompiledNqlQuery = {
				bindings: new Map([
					['picked', read],
					['copied', read],
				]),
				mutationBindings: new Map([
					[
						'copied',
						{
							type: 'insert_from',
							table: 'positional',
							source: 'picked',
							where: any('key', [uuid]),
							returning: ['id'],
						},
					],
				]),
				mutation: {
					type: 'insert_from',
					table: 'destination',
					source: 'picked',
					sourceQuery: read,
				},
			};
			await pool.query('TRUNCATE nql_write_uuid_data.destination');
			const copied = adapter.compile(shared, {
				model: definition.model,
				schemaName: 'nql_write_uuid_data',
			});
			expect
				.soft([copied.sql, copied.parameters])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM nql_write_uuid_data.items), copied AS (INSERT INTO nql_write_uuid_data.positional (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($1) RETURNING positional.id AS id) INSERT INTO nql_write_uuid_data.destination (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1',
					[[uuid]],
				]);
			await adapter.execute(copied);
			expect.soft(await destination()).toStrictEqual([{ id: 1, key: uuid }]);
			expect
				.soft(
					(
						await pool.query(
							'SELECT id, key FROM nql_write_uuid_data.positional',
						)
					).rows,
				)
				.toStrictEqual([{ id: 1, key: uuid }]);

			await pool.query(
				'INSERT INTO nql_write_uuid_data.domain_in VALUES (1, $1)',
				[uuid],
			);
			const ambiguous = { id, key: 'uuid' } as const;
			const domains = createOrm({
				schema: schema({ domain_in: ambiguous, domain_out: ambiguous }),
				adapter,
			}).withSchema('nql_write_uuid_data');
			const domainCopy = domains.nql`domain_in | select id, key | bind picked
insert into domain_out from picked where key = ANY(${[uuid]})`;
			const domainDump = domainCopy.dump();
			if (!('intent' in domainDump))
				throw new Error('Expected a mutation dump');
			expect
				.soft([domainDump.sql, domainDump.params])
				.toStrictEqual([
					'WITH __dbsp_write_source_1 AS (SELECT domain_in.id, domain_in.key FROM nql_write_uuid_data.domain_in) INSERT INTO nql_write_uuid_data.domain_out (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($1)',
					[[uuid]],
				]);
			await domainCopy.run();
			expect
				.soft(
					(
						await pool.query(
							'SELECT id, key FROM nql_write_uuid_data.domain_out',
						)
					).rows,
				)
				.toStrictEqual([{ id: 1, key: uuid }]);

			const forwarded = typed.nql`items | select id, key | bind snapshot
update items set key = ${previous} where id = 1 | select id | bind updated
snapshot | select id, key as forwarded_key | bind forwarded
insert into forwarded_out from forwarded where forwarded_key = ANY(${[uuid]}) | select id`;
			const forwardedDump = forwarded.dump();
			if (!('intent' in forwardedDump))
				throw new Error('Expected a mutation dump');
			expect
				.soft([forwardedDump.sql, forwardedDump.params])
				.toStrictEqual([
					'WITH snapshot(id, key) AS (SELECT NULL::integer AS id, NULL::pg_catalog.uuid AS key WHERE false), __dbsp_write_source_1 AS (SELECT snapshot.id, snapshot.key AS forwarded_key FROM snapshot) INSERT INTO nql_write_uuid_data.forwarded_out (id, forwarded_key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.forwarded_key AS forwarded_key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.forwarded_key = ANY (CAST($1 AS pg_catalog.uuid[])) RETURNING forwarded_out.id AS id',
					[[uuid]],
				]);
			await expect.soft(forwarded.all()).resolves.toStrictEqual([{ id: 1 }]);
			expect
				.soft(
					(
						await pool.query(
							'SELECT id, forwarded_key FROM nql_write_uuid_data.forwarded_out',
						)
					).rows,
				)
				.toStrictEqual([{ id: 1, forwarded_key: uuid }]);
			await pool.query(
				'UPDATE nql_write_uuid_data.items SET key = $1 WHERE id = 1',
				[uuid],
			);

			await pool.query('RESET search_path');
			const model = await adapter.introspect({ schema: 'nql_write_uuid_data' });
			await pool.query('SET search_path TO nql_write_uuid_policy, pg_catalog');
			const introspected = createOrm({ model, adapter }).withSchema(
				'nql_write_uuid_data',
			);
			const preview =
				introspected.nql`insert into destination from items where id = ${99} | select id, key | bind r
insert into snapshot_out from r where key = ANY(${[uuid]})`.dump();
			if (!('intent' in preview)) throw new Error('Expected a mutation dump');
			expect([preview.sql, preview.params]).toStrictEqual([
				'WITH __dbsp_write_source_1(id, key) AS (SELECT NULL::int4 AS id, NULL::uuid AS key WHERE false) INSERT INTO nql_write_uuid_data.snapshot_out (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($1)',
				[[uuid]],
			]);
			const client = await pool.connect();
			const sent = vi.spyOn(client, 'query');
			client.release();
			try {
				await pool.query('TRUNCATE nql_write_uuid_data.destination');
				const native = typed.nql`items | select id, key | bind snapshot
update items set key = ${previous} where id = 1 | select id | bind updated
insert into destination from snapshot where key = ANY(${[uuid]}) | select id`;
				await expect.soft(native.all()).resolves.toStrictEqual([{ id: 1 }]);
				expect
					.soft(statementCalls(sent.mock.calls))
					.toContainEqual([
						'WITH __dbsp_write_source_1(id, key) AS (SELECT NULL::integer AS id, NULL::pg_catalog.uuid AS key WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 integer, c1 pg_catalog.uuid)) INSERT INTO nql_write_uuid_data.destination (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (CAST($2 AS pg_catalog.uuid[])) RETURNING destination.id AS id',
						[`[{"c0":"1","c1":"${uuid}"}]`, [uuid]],
					]);
				expect.soft(await destination()).toStrictEqual([{ id: 1, key: uuid }]);

				const cases = [
					{
						write: introspected.nql`items | select id, key | bind snapshot
update items set key = ${previous} where id = 1 | select id | bind updated
insert into snapshot_out from snapshot where key = ANY(${[uuid]}) | select id`,
						capture:
							'WITH __dbsp_write_source_1(id, key) AS (SELECT NULL::int4 AS id, NULL::uuid AS key WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 int4, c1 uuid)) INSERT INTO nql_write_uuid_data.snapshot_out (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY ($2) RETURNING snapshot_out.id AS id',
						table: 'snapshot_out',
						row: { id: 1, key: uuid },
					},
					{
						write: introspected.nql`items | select id, key | bind snapshot
update items set key = ${previous} where id = 1 | select id | bind updated
snapshot | select id, key as forwarded_key | bind forwarded
insert into forwarded_text from forwarded where forwarded_key = ANY(${[uuid]}) | select id`,
						capture:
							'WITH snapshot(id, key) AS (SELECT NULL::int4 AS id, NULL::uuid AS key WHERE false UNION ALL SELECT nql_binding_input.c0 AS c0, nql_binding_input.c1 AS c1 FROM pg_catalog.json_to_recordset(CAST($1 AS pg_catalog.json)) AS nql_binding_input(c0 int4, c1 uuid)), __dbsp_write_source_1 AS (SELECT snapshot.id, snapshot.key AS forwarded_key FROM snapshot) INSERT INTO nql_write_uuid_data.forwarded_text (id, forwarded_key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.forwarded_key AS forwarded_key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.forwarded_key = ANY ($2) RETURNING forwarded_text.id AS id',
						table: 'forwarded_text',
						row: { id: 1, forwarded_key: uuid },
					},
				];
				for (const entry of cases) {
					for (const shadowed of [true, false]) {
						await pool.query(
							shadowed
								? 'SET search_path TO nql_write_uuid_policy, pg_catalog'
								: 'SET search_path TO pg_catalog',
						);
						await pool.query(`TRUNCATE nql_write_uuid_data.${entry.table}`);
						await pool.query(
							'UPDATE nql_write_uuid_data.items SET key = $1 WHERE id = 1',
							[uuid],
						);
						sent.mockClear();
						await expect
							.soft(entry.write.all())
							.resolves.toStrictEqual([{ id: 1 }]);
						expect
							.soft(statementCalls(sent.mock.calls))
							.toContainEqual([
								entry.capture,
								[`[{"c0":"1","c1":"${uuid}"}]`, [uuid]],
							]);
						expect
							.soft(
								(
									await pool.query(
										`SELECT * FROM nql_write_uuid_data.${entry.table}`,
									)
								).rows,
							)
							.toStrictEqual([entry.row]);
						expect
							.soft(
								(
									await pool.query(
										'SELECT key FROM nql_write_uuid_data.items WHERE id = 1',
									)
								).rows,
							)
							.toStrictEqual([{ key: previous }]);
					}
				}
			} finally {
				sent.mockRestore();
			}
		} finally {
			try {
				await pool.query(
					'RESET search_path; DROP SCHEMA IF EXISTS nql_write_uuid_data CASCADE; DROP SCHEMA IF EXISTS nql_write_uuid_policy CASCADE',
				);
			} finally {
				await pool.end();
			}
		}
	});

	it('nql: upsert-from where id in (binding) upserts the bound rows', async () => {
		await query(
			`INSERT INTO ${SCHEMA}.src3 VALUES (1, 'a', 1), (2, 'b', 2), (3, 'c', 3)`,
		);
		await query(
			`INSERT INTO ${SCHEMA}.archive3 VALUES (3, 'old', 0), (9, 'keep', 0)`,
		);
		await orm.nql`src3 | where score > 2 | select id | bind ids
upsert into archive3 on id from src3 where id in (ids)`.run();
		expect(
			await query(
				`SELECT id, title, score FROM ${SCHEMA}.archive3 ORDER BY id`,
			),
		).toEqual([
			{ id: 3, title: 'c', score: 3 },
			{ id: 9, title: 'keep', score: 0 },
		]);
	});

	it('nql: direct insert-from copies reordered integers by name and preserves direct upserts', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE source_rows (id int4, score int4, label text);
				CREATE TEMP TABLE reordered (score int4, id int4 PRIMARY KEY, label text);
				CREATE TEMP TABLE narrow (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE keys (id int4 PRIMARY KEY, label text);
				CREATE TEMP TABLE unique_scores (score int4 UNIQUE, id int4, label text);
				INSERT INTO source_rows VALUES (1, 0, 'a'), (2, 1, 'b');
			`);
			const rows = {
				id: { type: 'integer', primaryKey: true },
				score: 'integer',
				label: 'text',
			} as const;
			const definition = schema(
				{
					source_rows: rows,
					reordered: { score: rows.score, id: rows.id, label: rows.label },
					narrow: { id: rows.id, score: rows.score },
					keys: { id: rows.id, label: rows.label },
					unique_scores: rows,
				},
				undefined,
				{ defaultFilters: { source_rows: eq('score', 0) } },
			);
			const filtered = createOrm({
				schema: definition,
				adapter: createPgAdapter(client, { borrowedClient: true }),
			});
			const unfiltered = filtered.withoutDefaultFilters();
			const reordered = unfiltered.nql`insert into reordered from source_rows`;
			expect.soft(reordered.dump()).toMatchObject({
				sql: 'INSERT INTO reordered (score, id, label) SELECT score AS score, id AS id, label AS label FROM source_rows',
				params: [],
			});
			await reordered.run();
			expect
				.soft(
					(
						await client.query(
							'SELECT score, id, label FROM reordered ORDER BY id',
						)
					).rows,
				)
				.toStrictEqual([
					{ score: 0, id: 1, label: 'a' },
					{ score: 1, id: 2, label: 'b' },
				]);
			await client.query(
				"TRUNCATE reordered; INSERT INTO reordered VALUES (99, 1, 'old')",
			);
			const named = unfiltered.nql`upsert into reordered on id from source_rows`;
			expect(named.dump()).toMatchObject({
				sql: 'INSERT INTO reordered (score, id, label) SELECT source_rows.score AS score, source_rows.id AS id, source_rows.label AS label FROM source_rows ON CONFLICT (id) DO UPDATE SET score = excluded.score, label = excluded.label',
				params: [],
			});
			await named.run();
			expect(
				(
					await client.query(
						'SELECT score, id, label FROM reordered ORDER BY id',
					)
				).rows,
			).toStrictEqual([
				{ score: 0, id: 1, label: 'a' },
				{ score: 1, id: 2, label: 'b' },
			]);
			await unfiltered.nql`upsert into narrow on id from source_rows`.run();
			await unfiltered.nql`upsert into keys on id from source_rows`.run();
			expect(
				(await client.query('SELECT id, score FROM narrow ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 1, score: 0 },
				{ id: 2, score: 1 },
			]);
			expect(
				(await client.query('SELECT id, label FROM keys ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 1, label: 'a' },
				{ id: 2, label: 'b' },
			]);

			await client.query(
				"TRUNCATE source_rows; INSERT INTO source_rows VALUES (1, 7, 'a'), (2, 7, 'b')",
			);
			await expect
				.soft(unfiltered.nql`insert into unique_scores from source_rows`.run())
				.rejects.toMatchObject({
					code: '23505',
				});
			expect
				.soft((await client.query('SELECT id, score FROM unique_scores')).rows)
				.toStrictEqual([]);
		} finally {
			try {
				await client.query(
					'DROP TABLE IF EXISTS pg_temp.source_rows, pg_temp.reordered, pg_temp.narrow, pg_temp.keys, pg_temp.unique_scores',
				);
			} finally {
				client.release();
			}
		}
	});

	it('nql: preserves both declared sources and their peers in a nonrecursive write (#1349)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE seed (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE src_rows (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE other_rows (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE mid (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE sink (id int4 PRIMARY KEY, score int4);
				INSERT INTO seed VALUES (1, 0), (2, 1), (8, 7), (9, 9);
				INSERT INTO src_rows VALUES (8, 0), (10, 0), (1, 1);
				INSERT INTO other_rows VALUES (9, 0), (11, 0), (2, 1);
			`);
			const fields = {
				id: { type: 'integer', primaryKey: true },
				score: 'integer',
			} as const;
			const { model } = schema({
				seed: fields,
				srcRows: fields,
				otherRows: fields,
				mid: fields,
				sink: fields,
			});
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			});
			const program = compileNql(
				`seed | select id, score | bind src_rows
seed | select id, score | bind other_rows
insert into mid from srcRows where id in (src_rows | select id) | select id, score | bind written
upsert into sink on id from otherRows where id in (other_rows | select id) | select id, score | bind copied
written | select id, score`,
				model,
			);
			if (!program.success || !program.ast)
				throw new Error(JSON.stringify(program.errors));
			const compiled = adapter.compile(program.ast, {
				model,
				defaultFilters: { srcRows: eq('score', 0), otherRows: eq('score', 0) },
			});
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT seed.id, seed.score FROM seed), __dbsp_write_source_2 AS (SELECT seed.id, seed.score FROM seed), written AS (INSERT INTO mid (id, score) SELECT id AS id, score AS score FROM src_rows WHERE src_rows.score = $1 AND src_rows.id = ANY (SELECT src_rows_subq_0.id FROM __dbsp_write_source_1 AS src_rows_subq_0) RETURNING mid.id AS id, mid.score AS score), copied AS (INSERT INTO sink (id, score) SELECT other_rows.id AS id, other_rows.score AS score FROM other_rows WHERE other_rows.score = $2 AND other_rows.id = ANY (SELECT other_rows_subq_0.id FROM __dbsp_write_source_2 AS other_rows_subq_0) ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING sink.id AS id, sink.score AS score) SELECT written.id, written.score FROM written',
				[0, 0],
			]);
			expect(
				(await client.query(compiled.sql, [...compiled.parameters])).rows,
			).toStrictEqual([{ id: 8, score: 0 }]);
			expect(
				(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
			).toStrictEqual([{ id: 8, score: 0 }]);
			expect(
				(await client.query('SELECT id, score FROM sink ORDER BY id')).rows,
			).toStrictEqual([{ id: 9, score: 0 }]);
		} finally {
			try {
				await client.query(
					'DROP TABLE IF EXISTS pg_temp.sink, pg_temp.mid, pg_temp.other_rows, pg_temp.src_rows, pg_temp.seed',
				);
			} finally {
				client.release();
			}
		}
	});

	it('nql: executes materialized bindings on both sides of the original VALUES budget', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE posts (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE mid (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE target (id int4 PRIMARY KEY, score int4);
				INSERT INTO posts VALUES (1, -1), (2, 1)
			`);
			const fields = {
				id: { type: 'integer', primaryKey: true },
				score: 'integer',
			} as const;
			const { model } = schema({ posts: fields, mid: fields, target: fields });
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const parsed = compileNql(
				`upsert into mid on id from posts | select id | bind written
insert into target set id = 1 | select id | bind mat
mat | select id`,
				model,
			);
			const written = parsed.ast?.mutationBindings?.get('written');
			if (!parsed.success || !parsed.ast || written?.type !== 'upsert_from')
				throw new Error(JSON.stringify(parsed.errors));
			const predicates: WhereIntent = {
				kind: 'or',
				conditions: Array.from({ length: 31_999 }, (_, value) => ({
					kind: 'comparison',
					field: 'id',
					operator: 'eq',
					value: param(value),
				})),
			};
			const bundle: CompiledNqlQuery = {
				...parsed.ast,
				mutationBindings: new Map([
					...parsed.ast.mutationBindings!,
					['written', { ...written, where: predicates }],
				]),
				runtimeBindings: new Map([
					['mat', { columns: ['id'], rows: [{ id: 1 }] }],
				]),
			};
			for (const { options, count, rows } of [
				{
					options: { model },
					count: 32_000,
					rows: [
						{ id: 1, score: -1 },
						{ id: 2, score: 1 },
					],
				},
				{
					options: { model, defaultFilters: { posts: eq('score', -1) } },
					count: 32_001,
					rows: [{ id: 1, score: -1 }],
				},
			]) {
				await client.query('TRUNCATE mid');
				const write = adapter.compile(bundle, options);
				expect(write.parameters).toHaveLength(count);
				expect(
					(await client.query(write.sql, [...write.parameters])).rows,
				).toStrictEqual([{ id: 1 }]);
				expect(
					(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
				).toStrictEqual(rows);
				const tooWide: CompiledNqlQuery = {
					...bundle,
					mutationBindings: new Map([
						...bundle.mutationBindings!,
						[
							'written',
							{ ...written, where: and(predicates, eq('score', -1)) },
						],
					]),
				};
				expect(() => adapter.compile(tooWide, options)).toThrow(
					/^NQL runtime binding 'mat' would materialize 1 VALUES parameters; limit is 32000\. Current parameter offset is 32000, which would make 32001 total parameters before compiling the final statement\.$/,
				);
			}
		} finally {
			try {
				await client.query(
					'DROP TABLE IF EXISTS pg_temp.mid, pg_temp.target, pg_temp.posts',
				);
			} finally {
				client.release();
			}
		}
	});

	it('nql: counts the source filter at the PostgreSQL bind limit', {
		timeout: 30_000,
	}, async () => {
		await query(
			`INSERT INTO ${SCHEMA}.src3 VALUES (1, 'kept', 0), (2, 'filtered', 1)`,
		);
		const pool = await getTestPool();
		const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
		const options = { model: db.model };
		const policy = { ...options, defaultFilters: { src3: eq('score', 0) } };
		const stored = () =>
			query(`SELECT id, title, score FROM ${SCHEMA}.archive3 ORDER BY id`);
		const bundle = (count: number): CompiledNqlQuery => {
			const where: WhereIntent = {
				kind: 'or',
				conditions: Array.from({ length: count }, (_, value) => ({
					kind: 'comparison',
					field: 'id',
					operator: 'eq',
					value: param(value),
				})),
			};
			return {
				mutation: {
					type: 'insert_from',
					table: 'archive3',
					source: 'src3',
					where,
					limit: { kind: 'param', value: 5 },
				},
			};
		};
		const withinLimit = bundle(65_533);
		const atLimit = bundle(65_534);
		const kept = { id: 1, title: 'kept', score: 0 };
		const filtered = { id: 2, title: 'filtered', score: 1 };
		for (const [source, count] of [
			[withinLimit, 65_534],
			[atLimit, 65_535],
		] as const) {
			const unfiltered = adapter.compile(source, options);
			expect(unfiltered.parameters).toHaveLength(count);
			await pool.query(unfiltered.sql, [...unfiltered.parameters]);
			expect(await stored()).toStrictEqual([kept, filtered]);
			await query(`TRUNCATE ${SCHEMA}.archive3`);
		}
		const admitted = adapter.compile(withinLimit, policy);
		expect(admitted.parameters).toHaveLength(65_535);
		expect(admitted.sql.slice(0, admitted.sql.indexOf(' WHERE'))).toBe(
			`INSERT INTO ${SCHEMA}.archive3 (id, title, score) SELECT id AS id, title AS title, score AS score FROM ${SCHEMA}.src3`,
		);
		await pool.query(admitted.sql, [...admitted.parameters]);
		expect(await stored()).toStrictEqual([kept]);
		await query(`TRUNCATE ${SCHEMA}.archive3`);
		expect(() => adapter.compile(atLimit, policy)).toThrow(
			"Invalid insert_from: insert_from: the NQL statement's default filters exceed PostgreSQL limit 65535",
		);
		expect(await stored()).toStrictEqual([]);
	});

	it('nql: filters an intermediate write and preserves a physical namesake and its shifted parameter', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE seed (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE posts (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE source_rows (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE mid (id int4 PRIMARY KEY, score int4);
				CREATE TEMP TABLE sink (id int4 PRIMARY KEY, score int4);
				INSERT INTO seed VALUES (3, 1), (4, 0);
				INSERT INTO posts VALUES (2, 1), (3, 0);
				INSERT INTO source_rows VALUES (8, 0), (9, 1);
			`);
			const columns = {
				id: { type: 'integer', primaryKey: true },
				score: 'integer',
			} as const;
			const { model } = schema({
				seed: columns,
				posts: columns,
				sourceRows: columns,
				mid: columns,
				sink: columns,
			});
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				dbCasing: 'snake_case',
			});
			const defaultFilters = {
				posts: eq('score', 0),
				sourceRows: eq('score', 0),
			};
			const result = compileNql(
				`seed | select id, score | bind source_rows
upsert into mid on id from posts where id > 1 | select id, score | bind written
upsert into sink on id from sourceRows where id > 2 | select id, score`,
				model,
			);
			if (!result.success || !result.ast)
				throw new Error(JSON.stringify(result.errors));
			const compiled = adapter.compile(result.ast, { model, defaultFilters });
			expect({ sql: compiled.sql, params: compiled.parameters }).toStrictEqual({
				sql: 'WITH __dbsp_write_source_1 AS (SELECT seed.id, seed.score FROM seed), written AS (INSERT INTO mid (id, score) SELECT posts.id AS id, posts.score AS score FROM posts WHERE posts.score = $1 AND posts.id > $2 ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING mid.id AS id, mid.score AS score) INSERT INTO sink (id, score) SELECT source_rows.id AS id, source_rows.score AS score FROM source_rows WHERE source_rows.score = $3 AND source_rows.id > $4 ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING sink.id AS id, sink.score AS score',
				params: [0, 1, 0, 2],
			});
			await client.query(compiled.sql, [...compiled.parameters]);
			expect(
				(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
			).toStrictEqual([{ id: 3, score: 0 }]);
			expect(
				(await client.query('SELECT id, score FROM sink ORDER BY id')).rows,
			).toStrictEqual([{ id: 8, score: 0 }]);

			await client.query('TRUNCATE sink');
			const runtimeBundle: CompiledNqlQuery = {
				mutation: {
					type: 'insert_from',
					table: 'sink',
					source: 'sourceRows',
				},
				runtimeBindings: new Map([
					[
						'source_rows',
						{
							columns: ['id', 'score'],
							rows: [{ id: 7, score: 1 }],
							columnTypes: {
								id: { kind: 'column', type: 'integer' },
								score: { kind: 'column', type: 'integer' },
							},
						},
					],
				]),
			};
			const runtimeOnly = adapter.compile(runtimeBundle, {
				model,
				defaultFilters,
			});
			expect({
				sql: runtimeOnly.sql,
				params: runtimeOnly.parameters,
			}).toStrictEqual({
				sql: 'WITH __dbsp_write_source_1(id, score) AS (SELECT NULL::integer AS id, NULL::integer AS score WHERE false UNION ALL VALUES (CAST($1 AS integer), CAST($2 AS integer))) INSERT INTO sink (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $3',
				params: [7, 1, 0],
			});
			await client.query(runtimeOnly.sql, [...runtimeOnly.parameters]);
			expect(
				(await client.query('SELECT id, score FROM sink')).rows,
			).toStrictEqual([{ id: 8, score: 0 }]);

			await client.query('TRUNCATE sink');
			const qualified = adapter.compile(runtimeBundle, {
				model,
				defaultFilters,
				schemaName: 'pg_temp',
			});
			expect({
				sql: qualified.sql,
				params: qualified.parameters,
			}).toStrictEqual({
				sql: 'WITH source_rows(id, score) AS (SELECT NULL::integer AS id, NULL::integer AS score WHERE false UNION ALL VALUES (CAST($1 AS integer), CAST($2 AS integer))) INSERT INTO pg_temp.sink (id, score) SELECT id AS id, score AS score FROM pg_temp.source_rows WHERE source_rows.score = $3',
				params: [7, 1, 0],
			});
			await client.query(qualified.sql, [...qualified.parameters]);
			expect(
				(await client.query('SELECT id, score FROM sink')).rows,
			).toStrictEqual([{ id: 8, score: 0 }]);

			await client.query(`TRUNCATE seed, source_rows, sink;
				INSERT INTO seed VALUES (1, 0), (2, 0), (3, 0);
				INSERT INTO source_rows VALUES (1, 1), (2, 0), (3, 0)`);
			const readNamesake = compileNql(
				`seed | select id, score | bind source_rows
insert into sink from sourceRows where id in (source_rows | select id) | select id, score`,
				model,
			);
			if (!readNamesake.success || !readNamesake.ast)
				throw new Error(JSON.stringify(readNamesake.errors));
			const namesake = adapter.compile(readNamesake.ast, {
				model,
				defaultFilters,
			});
			expect([namesake.sql, namesake.parameters]).toStrictEqual([
				'WITH __dbsp_write_source_1 AS (SELECT seed.id, seed.score FROM seed) INSERT INTO sink (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $1 AND source_rows.id = ANY (SELECT source_rows_subq_0.id FROM __dbsp_write_source_1 AS source_rows_subq_0) RETURNING sink.id AS id, sink.score AS score',
				[0],
			]);
			await client.query(namesake.sql, [...namesake.parameters]);
			expect(
				(await client.query('SELECT id, score FROM sink ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 2, score: 0 },
				{ id: 3, score: 0 },
			]);
			await client.query('TRUNCATE sink');
			const physical = adapter.compile(readNamesake.ast, {
				model,
				defaultFilters,
				schemaName: 'pg_temp',
			});
			expect([physical.sql, physical.parameters]).toStrictEqual([
				'WITH source_rows AS (SELECT seed.id, seed.score FROM pg_temp.seed) INSERT INTO pg_temp.sink (id, score) SELECT id AS id, score AS score FROM pg_temp.source_rows WHERE source_rows.score = $1 AND source_rows.id = ANY (SELECT source_rows_subq_0.id FROM source_rows AS source_rows_subq_0) RETURNING sink.id AS id, sink.score AS score',
				[0],
			]);
			await client.query(physical.sql, [...physical.parameters]);
			expect(
				(await client.query('SELECT id, score FROM sink ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 2, score: 0 },
				{ id: 3, score: 0 },
			]);

			// A later CTE shadows the source only when the containing WITH is recursive.
			await client.query(`TRUNCATE seed, source_rows, mid;
				INSERT INTO seed VALUES (1, 0), (2, 0), (3, 0);
				INSERT INTO source_rows VALUES (1, 1), (2, 0)`);
			const read = compileNql(
				`seed | select id, score | bind seed_rows
insert into mid from sourceRows where id in (seed_rows | select id) | select id, score | bind written
written | select id, score`,
				model,
			);
			if (!read.success || !read.ast?.query)
				throw new Error(JSON.stringify(read.errors));
			const fields = (from: string): QueryIntent => ({
				type: 'select',
				from,
				select: { type: 'fields', fields: ['id', 'score'] },
			});
			const { query: finalRead, ...rest } = read.ast;
			const leaf = (name: string, recursive: boolean): CompiledNqlQuery => ({
				...rest,
				cteQuery: {
					kind: 'cteQuery',
					ctes: [
						recursive
							? {
									kind: 'rawCte',
									name,
									base: fields('seed'),
									step: fields(name),
									unionAll: false,
								}
							: { kind: 'simpleCte', name, query: fields('seed') },
					],
					query: finalRead,
				},
			});
			const variants = [
				{
					bundle: leaf('walk', true),
					sql: 'WITH RECURSIVE seed_rows AS (SELECT seed.id, seed.score FROM seed), written AS (INSERT INTO mid (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $1 AND source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0) RETURNING mid.id AS id, mid.score AS score), walk AS (SELECT seed.id, seed.score FROM seed UNION SELECT walk.id, walk.score FROM walk) SELECT written.id, written.score FROM written',
					params: [0],
					rows: [{ id: 2, score: 0 }],
				},
				{
					bundle: leaf('source_rows', false),
					sql: 'WITH seed_rows AS (SELECT seed.id, seed.score FROM seed), written AS (INSERT INTO mid (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $1 AND source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0) RETURNING mid.id AS id, mid.score AS score), source_rows AS (SELECT seed.id, seed.score FROM seed) SELECT written.id, written.score FROM written',
					params: [0],
					rows: [{ id: 2, score: 0 }],
				},
				{
					bundle: leaf('source_rows', true),
					sql: 'WITH RECURSIVE seed_rows AS (SELECT seed.id, seed.score FROM seed), written AS (INSERT INTO mid (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $1 AND source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0) RETURNING mid.id AS id, mid.score AS score), __dbsp_write_source_1 AS (SELECT seed.id, seed.score FROM seed UNION SELECT __dbsp_write_source_1.id, __dbsp_write_source_1.score FROM __dbsp_write_source_1) SELECT written.id, written.score FROM written',
					params: [0],
					rows: [{ id: 2, score: 0 }],
				},
			];
			for (const { bundle, sql, params, rows } of variants) {
				await client.query('TRUNCATE mid');
				const write = adapter.compile(bundle, { model, defaultFilters });
				expect({ sql: write.sql, params: write.parameters }).toStrictEqual({
					sql,
					params,
				});
				await client.query(write.sql, [...write.parameters]);
				expect(
					(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
				).toStrictEqual(rows);
			}

			await client.query('TRUNCATE mid');
			const originalRecursive = adapter.compile(leaf('walk', true), { model });
			expect([
				originalRecursive.sql,
				originalRecursive.parameters,
			]).toStrictEqual([
				'WITH RECURSIVE seed_rows AS (SELECT seed.id, seed.score FROM seed), written AS (INSERT INTO mid (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0) RETURNING mid.id AS id, mid.score AS score), walk AS (SELECT seed.id, seed.score FROM seed UNION SELECT walk.id, walk.score FROM walk) SELECT written.id, written.score FROM written',
				[],
			]);
			await client.query(originalRecursive.sql, [
				...originalRecursive.parameters,
			]);
			expect(
				(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 1, score: 1 },
				{ id: 2, score: 0 },
			]);

			await client.query('TRUNCATE mid; INSERT INTO source_rows VALUES (3, 0)');
			const qualifiedRecursive = adapter.compile(leaf('source_rows', true), {
				model,
				defaultFilters,
				schemaName: 'pg_temp',
			});
			expect({
				sql: qualifiedRecursive.sql,
				params: qualifiedRecursive.parameters,
			}).toStrictEqual({
				sql: 'WITH RECURSIVE seed_rows AS (SELECT seed.id, seed.score FROM pg_temp.seed), written AS (INSERT INTO pg_temp.mid (id, score) SELECT id AS id, score AS score FROM pg_temp.source_rows WHERE source_rows.score = $1 AND source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0) RETURNING mid.id AS id, mid.score AS score), source_rows AS (SELECT seed.id, seed.score FROM pg_temp.seed UNION SELECT source_rows.id, source_rows.score FROM source_rows) SELECT written.id, written.score FROM written',
				params: [0],
			});
			await client.query(qualifiedRecursive.sql, [
				...qualifiedRecursive.parameters,
			]);
			expect(
				(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 2, score: 0 },
				{ id: 3, score: 0 },
			]);

			await client.query('TRUNCATE mid');
			const logicalNamesake = adapter.compile(leaf('sourceRows', true), {
				model,
				defaultFilters,
			});
			expect({
				sql: logicalNamesake.sql,
				params: logicalNamesake.parameters,
			}).toStrictEqual({
				sql: 'WITH RECURSIVE seed_rows AS (SELECT seed.id, seed.score FROM seed), written AS (INSERT INTO mid (id, score) SELECT id AS id, score AS score FROM source_rows WHERE source_rows.score = $1 AND source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0) RETURNING mid.id AS id, mid.score AS score), "sourceRows" AS (SELECT seed.id, seed.score FROM seed UNION SELECT "sourceRows".id, "sourceRows".score FROM "sourceRows") SELECT written.id, written.score FROM written',
				params: [0],
			});
			await client.query(logicalNamesake.sql, [...logicalNamesake.parameters]);
			expect(
				(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 2, score: 0 },
				{ id: 3, score: 0 },
			]);

			await client.query('TRUNCATE mid');
			const laterBinding = compileNql(
				`upsert into mid on id from sourceRows | select id, score | bind written
seed | select id, score | bind source_rows
written | select id, score`,
				model,
			);
			if (!laterBinding.success || !laterBinding.ast)
				throw new Error(JSON.stringify(laterBinding.errors));
			const ordered = adapter.compile(laterBinding.ast, {
				model,
				defaultFilters,
			});
			expect({ sql: ordered.sql, params: ordered.parameters }).toStrictEqual({
				sql: 'WITH written AS (INSERT INTO mid (id, score) SELECT source_rows.id AS id, source_rows.score AS score FROM source_rows WHERE source_rows.score = $1 ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING mid.id AS id, mid.score AS score), source_rows AS (SELECT seed.id, seed.score FROM seed) SELECT written.id, written.score FROM written',
				params: [0],
			});
			await client.query(ordered.sql, [...ordered.parameters]);
			expect(
				(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 2, score: 0 },
				{ id: 3, score: 0 },
			]);

			await client.query('TRUNCATE mid');
			const laterLogicalBinding = compileNql(
				`insert into mid from sourceRows where id >= 3 | select id, score | bind written
seed | select id, score | bind sourceRows
written | where score = 0 | select id, score`,
				model,
			);
			if (!laterLogicalBinding.success || !laterLogicalBinding.ast)
				throw new Error(JSON.stringify(laterLogicalBinding.errors));
			const direct = adapter.compile(laterLogicalBinding.ast, {
				model,
				defaultFilters,
				schemaName: 'pg_temp',
			});
			expect([direct.sql, direct.parameters]).toStrictEqual([
				'WITH written AS (INSERT INTO pg_temp.mid (id, score) SELECT id AS id, score AS score FROM pg_temp.source_rows WHERE source_rows.score = $1 AND source_rows.id >= $2 RETURNING mid.id AS id, mid.score AS score), "sourceRows" AS (SELECT seed.id, seed.score FROM pg_temp.seed) SELECT written.id, written.score FROM written WHERE written.score = $3',
				[0, 3, 0],
			]);
			await client.query(direct.sql, [...direct.parameters]);
			expect(
				(await client.query('SELECT id, score FROM mid')).rows,
			).toStrictEqual([{ id: 3, score: 0 }]);

			const simple = variants[1]!;
			const pruned = adapter.compile(
				{
					...simple.bundle,
					bindings: new Map([
						['source_rows', fields('seed')],
						...simple.bundle.bindings!,
					]),
				},
				{ model, defaultFilters },
			);
			expect({ sql: pruned.sql, params: pruned.parameters }).toStrictEqual({
				sql: simple.sql,
				params: [0],
			});
			await client.query('TRUNCATE mid');
			await client.query(pruned.sql, [...pruned.parameters]);
			expect(
				(await client.query('SELECT id, score FROM mid ORDER BY id')).rows,
			).toStrictEqual([
				{ id: 2, score: 0 },
				{ id: 3, score: 0 },
			]);
		} finally {
			try {
				await client.query(
					'DROP TABLE IF EXISTS pg_temp.sink, pg_temp.mid, pg_temp.source_rows, pg_temp.posts, pg_temp.seed',
				);
			} finally {
				client.release();
			}
		}
	});
});

// ---------------------------------------------------------------------------
// #1178: batchSet's duplicate match check, run by PostgreSQL
// ---------------------------------------------------------------------------

const DM_SCHEMA = 'batchset_duplicate_match_e2e';
const DM_ROLE = 'batchset_duplicate_match_e2e_role';

const dmKeyed = <T extends string>(dbType: T) =>
	({
		id: { type: 'integer', primaryKey: true },
		k: { type: 'text', dbType },
		v: { type: 'integer' },
	}) as const;
const dmDb = schema({
	dm_num: { ...dmKeyed('numeric'), note: { type: 'text', nullable: true } },
	dm_tstz: dmKeyed('timestamptz'),
	dm_ts: dmKeyed('timestamp'),
	dm_json: dmKeyed('jsonb'),
	dm_ci: dmKeyed('text'),
	dm_comp: {
		id: { type: 'integer', primaryKey: true },
		org_id: { type: 'integer' },
		user_id: { type: 'text', dbType: 'numeric' },
		v: { type: 'integer' },
	},
	dm_vw: {
		k: { type: 'text', dbType: 'numeric' },
		v: { type: 'integer' },
	},
	dm_cp: dmKeyed('numeric'),
	dm_rls: dmKeyed('numeric'),
	dm_part: {
		k: { type: 'text', dbType: 'numeric' },
		v: { type: 'integer' },
	},
	dm_skip: dmKeyed('numeric'),
	dm_rw: dmKeyed('numeric'),
	dm_empty: {},
	dm_seq: {
		...dmKeyed('numeric'),
		seq: { type: 'bigint', js: 'number' },
	},
} as const);
const dmCasedDb = schema({
	dmCased: dmKeyed('numeric'),
} as const);

describe('NQL projection identifiers before SQL submission', () => {
	const prefix = 'x'.repeat(63);
	const first = `${prefix}a`;
	const second = `${prefix}b`;
	const projectionSchema = schema({
		projection_roots: {
			id: { type: 'integer', primaryKey: true },
			mark: 'text',
			other: 'text',
			observed: { type: 'bigint', js: 'bigint' },
			[prefix]: 'text',
		},
	});

	async function withObservedProjection(
		observe: (
			check: (source: string) => Promise<{
				execution: PromiseSettledResult<unknown>;
				hooks: unknown[];
				selects: number;
				writes: number;
				marker: unknown;
			}>,
		) => Promise<void>,
	) {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE projection_roots (id int4, mark text, other text, observed bigint, "${prefix}" text);
				INSERT INTO projection_roots VALUES (1, 'before', 'other value', 9007199254740993, 'named value');
			`);
			const events: unknown[] = [];
			const hooks = createHookManager()
				.beforeQuery(() => {
					events.push('beforeQuery');
				})
				.observeAfterQuery((_, rows) => {
					events.push(['afterQuery', rows]);
				})
				.beforeMutation(() => {
					events.push('beforeMutation');
				})
				.afterMutation((_, rows) => {
					events.push(['afterMutation', rows]);
					return rows;
				});
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				managedTransactions: true,
			});
			const orm = createOrm({
				schema: projectionSchema,
				adapter,
				hooks,
			});
			const spy = vi.spyOn(client, 'query');
			try {
				await observe(async (source) => {
					await client.query("UPDATE projection_roots SET mark = 'before'");
					spy.mockClear();
					events.length = 0;
					const [execution] = await Promise.allSettled([
						orm.nql`${nqlRaw(source)}`.all(),
					]);
					const selects = statementCalls(spy.mock.calls).filter(
						([statement]) =>
							typeof statement === 'string' &&
							/^(SELECT|WITH) /.test(statement),
					).length;
					const writes = submittedWrites(
						spy.mock.calls,
						'UPDATE projection_roots',
					).length;
					const marker = (
						await client.query('SELECT mark FROM projection_roots')
					).rows[0]?.mark;
					return { execution, hooks: [...events], selects, writes, marker };
				});
			} finally {
				spy.mockRestore();
			}
		} finally {
			try {
				await client.query('DROP TABLE IF EXISTS pg_temp.projection_roots');
			} finally {
				client.release();
			}
		}
	}

	it('refuses colliding NQL RETURNING identifiers before final and bound writes', async () => {
		await withObservedProjection(async (check) => {
			const update =
				"update projection_roots set mark = 'after' where id = 1 | select";
			const multibyte = 'é'.repeat(32);
			for (const source of [
				`${update} ${prefix}, id as ${first}`,
				`${update} ${prefix}, id as ${first} | bind touched\ntouched | select ${first}`,
				`${update} id as ${first}, observed as ${second}`,
				`${update} id as ${first}, observed as ${second} | bind touched\ntouched | select ${first}`,
				`${update} id as "${multibyte}a", observed as "${multibyte}b"`,
			]) {
				expect(await check(source)).toEqual({
					execution: {
						status: 'rejected',
						reason: expect.objectContaining({
							message: expect.stringContaining('63-byte identifier truncation'),
						}),
					},
					hooks: ['beforeMutation'],
					selects: 0,
					writes: 0,
					marker: 'before',
				});
			}
			const rows = [{ key: 1, result: 9007199254740993n }];
			for (const [source, expected] of [
				[`${update} id as key, observed as result`, rows],
				[
					`${update} id as key, observed as result | bind touched\ntouched | select key`,
					[{ key: 1 }],
				],
			] as const) {
				const report = await check(source);
				expect(report.execution).toEqual({
					status: 'fulfilled',
					value: expected,
				});
				expect(report).toMatchObject({
					writes: 1,
					marker: 'after',
				});
				expect(report.hooks.slice(0, 2)).toEqual([
					'beforeMutation',
					['afterMutation', rows],
				]);
			}
		});
	});

	it('keeps full NQL aliases in a standalone final read when the server labels coincide', async () => {
		await withObservedProjection(async (check) => {
			const rows = [{ [first]: 1, [second]: 'other value' }];
			expect(
				await check(
					`projection_roots | select id as ${first}, other as ${second}`,
				),
			).toEqual({
				execution: { status: 'fulfilled', value: rows },
				hooks: ['beforeQuery', ['afterQuery', rows]],
				selects: 1,
				writes: 0,
				marker: 'before',
			});
		});
	});

	it('refuses colliding NQL aliases in a final read using an earlier read binding', async () => {
		await withObservedProjection(async (check) => {
			const result = await check(
				`projection_roots | select id, other | bind saved\nsaved | select id as ${first}, other as ${second}`,
			);
			expect(result).toEqual({
				execution: {
					status: 'rejected',
					reason: expect.objectContaining({
						message: expect.stringContaining('63-byte identifier truncation'),
					}),
				},
				hooks: ['beforeQuery'],
				selects: 0,
				writes: 0,
				marker: 'before',
			});
		});
	});

	it('refuses colliding NQL aliases in a set read using an earlier binding (#1478)', async () => {
		await withObservedProjection(async (check) => {
			const read = `saved | select id as ${first}, other as ${second}`;
			const result = await check(
				`projection_roots | select id, other | bind saved\n${read} | union all (${read})`,
			);
			expect(result).toEqual({
				execution: {
					status: 'rejected',
					reason: expect.objectContaining({
						message: expect.stringContaining('63-byte identifier truncation'),
					}),
				},
				hooks: ['beforeQuery'],
				selects: 0,
				writes: 0,
				marker: 'before',
			});
		});
	});

	it('keeps full NQL aliases in a set read independent of an earlier binding', async () => {
		await withObservedProjection(async (check) => {
			const read = `projection_roots | select id as ${first}, other as ${second}`;
			const rows = [
				{ [first]: 1, [second]: 'other value' },
				{ [first]: 1, [second]: 'other value' },
			];
			expect(
				await check(
					`projection_roots | select id | bind saved\n${read} | union all (${read})`,
				),
			).toEqual({
				execution: { status: 'fulfilled', value: rows },
				hooks: ['beforeQuery', ['afterQuery', rows]],
				selects: 1,
				writes: 0,
				marker: 'before',
			});
		});
	});

	it('refuses colliding NQL aliases in a WITH read using an earlier binding (#1478)', async () => {
		await withObservedProjection(async (check) => {
			const result = await check(
				`projection_roots | select id, other | bind saved
with wrapped as (saved | select id as ${first}, other as ${second})
wrapped | select ${first}, ${second}`,
			);
			expect(result).toEqual({
				execution: {
					status: 'rejected',
					reason: expect.objectContaining({
						message: expect.stringContaining('63-byte identifier truncation'),
					}),
				},
				hooks: ['beforeQuery'],
				selects: 0,
				writes: 0,
				marker: 'before',
			});
		});
	});

	it.each(['final read', 'snapshot'] as const)(
		'refuses colliding NQL aliases in a %s using an earlier mutation binding',
		(kind) =>
			withObservedProjection(async (check) => {
				const firstWrite =
					"update projection_roots set mark = 'after' where id = 1 | select id, other | bind saved";
				const read = `saved | select id as ${first}, other as ${second}`;
				const statements =
					kind === 'final read'
						? [firstWrite, read]
						: [
								firstWrite,
								`${read} | bind snapshot`,
								"update projection_roots set mark = 'later' where id = 1 | select id | bind updated",
								`snapshot | select ${first}, ${second}`,
							];
				expect(await check(statements.join('\n'))).toEqual({
					execution: {
						status: 'rejected',
						reason: expect.objectContaining({
							message: expect.stringContaining('63-byte identifier truncation'),
						}),
					},
					hooks: [
						'beforeMutation',
						['afterMutation', [{ id: 1, other: 'other value' }]],
						'beforeQuery',
					],
					selects: 0,
					writes: 1,
					marker: 'before',
				});
			}),
	);

	it('refuses colliding NQL read identifiers before submitting a snapshot used later', async () => {
		await withObservedProjection(async (check) => {
			const read = (a: string, b: string) =>
				`projection_roots | select id as ${a}, other as ${b}`;
			const snapshot = (a: string, b: string) =>
				[
					`${read(a, b)} | bind saved`,
					"update projection_roots set mark = 'after' where id = 1 | select id | bind updated",
					`saved | select ${a}, ${b}`,
				].join('\n');
			expect(await check(snapshot(first, second))).toEqual({
				execution: {
					status: 'rejected',
					reason: expect.objectContaining({
						message: expect.stringContaining('63-byte identifier truncation'),
					}),
				},
				hooks: ['beforeQuery'],
				selects: 0,
				writes: 0,
				marker: 'before',
			});
			const rows = [{ item_key: 1, item_value: 'other value' }];
			expect(await check(snapshot('item_key', 'item_value'))).toEqual({
				execution: { status: 'fulfilled', value: rows },
				hooks: [
					'beforeQuery',
					['afterQuery', rows],
					'beforeMutation',
					['afterMutation', [{ id: 1 }]],
					'beforeQuery',
					['afterQuery', rows],
				],
				selects: 2,
				writes: 1,
				marker: 'after',
			});
		});
	});
});

describe('batchSet duplicate match check on PostgreSQL (#1178)', () => {
	const ON = { duplicateMatchCheck: true } as const;
	const REFUSAL =
		/"batchSet on (\w+): (\d+) updated rows match more than one batch row"/;
	let pool: Awaited<ReturnType<typeof getTestPool>>;
	let rolePool: Pool;
	let orm: ReturnType<typeof dmOrm>;
	let roleOrm: ReturnType<typeof dmOrm>;
	let hasNondeterministicCollations = false;
	const dmOrm = (p: Pool | Awaited<ReturnType<typeof getTestPool>>) =>
		createOrm({
			schema: dmDb,
			adapter: createPgAdapter(p, { model: dmDb.model, schemaName: DM_SCHEMA }),
		});
	const q = async (text: string) => (await pool.query(text)).rows;
	const table = (name: string) =>
		q(`SELECT k::text AS k, v FROM ${DM_SCHEMA}.${name} ORDER BY 1`);
	const refusal = async (run: () => Promise<unknown>) => {
		const error = (await run().then(
			() => undefined,
			(e: unknown) => e,
		)) as { code?: string; message: string } | undefined;
		if (error === undefined) throw new Error('the batch was not refused');
		return {
			code: error.code,
			match: REFUSAL.exec(error.message)?.slice(1),
			message: error.message,
		};
	};
	type Keyed = 'dm_num' | 'dm_tstz' | 'dm_ts' | 'dm_json' | 'dm_ci';
	const batch = (
		target: ReturnType<typeof dmOrm>,
		name:
			| Keyed
			| 'dm_vw'
			| 'dm_cp'
			| 'dm_rls'
			| 'dm_part'
			| 'dm_skip'
			| 'dm_rw',
		rows: { k: string; v: number }[],
		options?: { duplicateMatchCheck: boolean },
	) => target.update(name).batchSet('k', rows as never, options);

	beforeAll(async () => {
		pool = await getTestPool();
		await dropSchema(DM_SCHEMA);
		await pool.query(`DROP ROLE IF EXISTS ${DM_ROLE}`);
		await createSchema(DM_SCHEMA);
		const s = DM_SCHEMA;
		const version = Number(
			(await q('SHOW server_version_num'))[0]?.server_version_num,
		);
		hasNondeterministicCollations = version >= 120000;
		const keyed = (name: string, type: string, extra = '') =>
			pool.query(
				`CREATE TABLE ${s}.${name} (id serial PRIMARY KEY, k ${type}, v int4${extra})`,
			);
		await keyed('dm_num', 'numeric', ', note text');
		await keyed('dm_tstz', 'timestamptz');
		await keyed('dm_ts', 'timestamp');
		await keyed('dm_json', 'jsonb');
		if (hasNondeterministicCollations) {
			await pool.query(
				`CREATE COLLATION ${s}.ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
			);
			await keyed('dm_ci', `text COLLATE ${s}.ci`);
		}
		await pool.query(
			`CREATE TABLE ${s}.dm_comp (id serial PRIMARY KEY, org_id int4, user_id numeric, v int4)`,
		);
		await keyed('dm_cased', 'numeric');
		await pool.query(`CREATE VIEW ${s}.dm_vw AS SELECT k, v FROM ${s}.dm_num`);
		await keyed('dm_cp', 'numeric');
		await keyed('dm_rls', 'numeric');
		await pool.query(
			`CREATE TABLE ${s}.dm_part (k numeric, v int4) PARTITION BY RANGE (k)`,
		);
		await pool.query(
			`CREATE TABLE ${s}.dm_part_1 PARTITION OF ${s}.dm_part FOR VALUES FROM (0) TO (10)`,
		);
		await pool.query(
			`CREATE TABLE ${s}.dm_part_2 PARTITION OF ${s}.dm_part FOR VALUES FROM (10) TO (20)`,
		);
		await keyed('dm_skip', 'numeric');
		await keyed('dm_rw', 'numeric');
		await keyed('dm_seq', 'numeric', ', seq bigint');
		await pool.query(`CREATE TABLE ${s}.dm_empty ()`);
		await pool.query(`INSERT INTO ${s}.dm_empty DEFAULT VALUES`);
		await pool.query(`INSERT INTO ${s}.dm_empty DEFAULT VALUES`);
		// EXECUTE PROCEDURE: the spelling PostgreSQL 10 accepts.
		await pool.query(
			`CREATE FUNCTION ${s}.dm_skip_row() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'`,
		);
		await pool.query(
			`CREATE TRIGGER dm_skip_row BEFORE UPDATE ON ${s}.dm_skip FOR EACH ROW EXECUTE PROCEDURE ${s}.dm_skip_row()`,
		);
		await pool.query(
			`CREATE FUNCTION ${s}.dm_bump_key() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN NEW.k := NEW.k + 100; RETURN NEW; END'`,
		);
		await pool.query(
			`CREATE TRIGGER dm_bump_key BEFORE UPDATE ON ${s}.dm_rw FOR EACH ROW EXECUTE PROCEDURE ${s}.dm_bump_key()`,
		);
		await pool.query(`CREATE ROLE ${DM_ROLE}`);
		await pool.query(`GRANT USAGE ON SCHEMA ${s} TO ${DM_ROLE}`);
		await pool.query(
			`GRANT SELECT (k), UPDATE (v) ON ${s}.dm_cp TO ${DM_ROLE}`,
		);
		await pool.query(`GRANT SELECT, UPDATE ON ${s}.dm_rls TO ${DM_ROLE}`);
		await pool.query(`ALTER TABLE ${s}.dm_rls ENABLE ROW LEVEL SECURITY`);
		await pool.query(
			`CREATE POLICY dm_read ON ${s}.dm_rls FOR SELECT USING (true)`,
		);
		await pool.query(
			`CREATE POLICY dm_write ON ${s}.dm_rls FOR UPDATE USING (k < 10) WITH CHECK (v < 100)`,
		);
		rolePool = new Pool({
			connectionString: process.env.DATABASE_URL as string,
			options: `-c role=${DM_ROLE}`,
			max: 2,
		});
		orm = dmOrm(pool);
		roleOrm = dmOrm(rolePool);
	});

	beforeEach(async () => {
		const s = DM_SCHEMA;
		await pool.query(
			`TRUNCATE ${s}.dm_num, ${s}.dm_tstz, ${s}.dm_ts, ${s}.dm_json, ${s}.dm_comp, ${s}.dm_cased, ${s}.dm_cp, ${s}.dm_rls, ${s}.dm_part, ${s}.dm_skip, ${s}.dm_rw, ${s}.dm_seq RESTART IDENTITY`,
		);
		if (hasNondeterministicCollations)
			await pool.query(`TRUNCATE ${s}.dm_ci RESTART IDENTITY`);
	});

	afterAll(async () => {
		await rolePool.end();
		await dropSchema(DM_SCHEMA);
		await pool.query(`DROP ROLE IF EXISTS ${DM_ROLE}`);
		await closeTestDb();
	});

	it.each([false, true])(
		'refuses a batchSet returning star with a duplicate public key (#1429, checked=%s)',
		async (duplicateMatchCheck) => {
			const db = schema({
				accumulators: {
					id: { type: 'integer', primaryKey: true },
					k: 'integer',
					v: 'integer',
				},
			});
			await pool.query(`
			CREATE TABLE ${DM_SCHEMA}.accumulators (id int4, k int4, v int4);
			INSERT INTO ${DM_SCHEMA}.accumulators VALUES (1, 1, 0)
		`);
			try {
				const store = createOrm({
					schema: db,
					adapter: createPgAdapter(pool, { schemaName: DM_SCHEMA }),
				});
				const update = () =>
					store
						.update('accumulators')
						.batchSet('k', [{ k: 1, v: 7 }], { duplicateMatchCheck })
						.set({ k: 9 });
				const returningStar = update().returning(['*'] as never);
				const starSql = returningStar.dump().sql;
				const submissions = vi.spyOn(Client.prototype, 'query');
				try {
					await expect(returningStar.execute()).rejects.toThrow(
						/statement executed.*duplicate public key "k"/,
					);
					expect(
						submissions.mock.calls.filter(([input]) => {
							const request: unknown = input;
							return (
								request === starSql ||
								(typeof request === 'object' &&
									request !== null &&
									'text' in request &&
									request.text === starSql)
							);
						}),
					).toHaveLength(1);
				} finally {
					submissions.mockRestore();
				}
				expect(
					await q(`SELECT id, k, v FROM ${DM_SCHEMA}.accumulators`),
				).toEqual([{ id: 1, k: 9, v: 7 }]);
				await pool.query(`UPDATE ${DM_SCHEMA}.accumulators SET k = 1, v = 0`);
				await expect(
					update().returning(['id', 'k']).execute(),
				).resolves.toEqual([{ id: 1, k: 9 }]);
			} finally {
				await pool.query(`DROP TABLE ${DM_SCHEMA}.accumulators`);
			}
		},
	);

	it('batchSet: two batch rows updating one row are refused by PostgreSQL', async () => {
		const s = DM_SCHEMA;
		const typed: [Keyed, string, [string, string]][] = [
			['dm_num', "'1'", ['1.0', '1']],
			[
				'dm_tstz',
				"'2024-01-01 00:00:00+00'",
				['2024-01-01 00:00:00+00', '2024-01-01 02:00:00+02'],
			],
			['dm_ts', "'2024-01-01'", ['2024-01-01', '2024-01-01T00:00:00']],
			['dm_json', `'[1]'`, ['[1]', '[ 1 ]']],
		];
		if (hasNondeterministicCollations) typed.push(['dm_ci', "'a'", ['a', 'A']]);
		for (const [name, stored, [first, second]] of typed) {
			await pool.query(`INSERT INTO ${s}.${name} (k, v) VALUES (${stored}, 0)`);
			const refused = await refusal(() =>
				batch(
					orm,
					name,
					[
						{ k: first, v: 7771 },
						{ k: second, v: 7772 },
					],
					ON,
				).execute(),
			);
			expect([name, refused.code, refused.match]).toEqual([
				name,
				'22P02',
				[name, '1'],
			]);
			// No bound value in the text.
			expect(refused.message).not.toMatch(/777/);
			expect(
				await q(`SELECT v FROM ${s}.${name}`),
				`${name} is unchanged`,
			).toEqual([{ v: 0 }]);
		}

		// Composite keys equal after the cast.
		await pool.query(
			`INSERT INTO ${s}.dm_comp (org_id, user_id, v) VALUES (1, 1, 0)`,
		);
		const composite = await refusal(() =>
			orm
				.update('dm_comp')
				.batchSet(
					['org_id', 'user_id'],
					[
						{ org_id: 1, user_id: '1.0', v: 7 },
						{ org_id: 1, user_id: '1', v: 8 },
					],
					ON,
				)
				.execute(),
		);
		expect([composite.code, composite.match]).toEqual([
			'22P02',
			['dm_comp', '1'],
		]);
		expect(await q(`SELECT v FROM ${s}.dm_comp`)).toEqual([{ v: 0 }]);

		// The message names the logical table, not the physical one.
		await pool.query(`INSERT INTO ${s}.dm_cased (k, v) VALUES (1, 0)`);
		const cased = createOrm({
			schema: dmCasedDb,
			adapter: createPgAdapter(pool, {
				model: dmCasedDb.model,
				schemaName: DM_SCHEMA,
				dbCasing: 'snake_case',
			}),
		});
		const casedRefusal = await refusal(() =>
			cased
				.update('dmCased')
				.batchSet(
					'k',
					[
						{ k: '1.0', v: 7 },
						{ k: '1', v: 8 },
					],
					ON,
				)
				.execute(),
		);
		expect([casedRefusal.code, casedRefusal.match]).toEqual([
			'22P02',
			['dmCased', '1'],
		]);

		// One row matched three times, one twice, a third once: two rows counted,
		// and the statement changes none of the three.
		await pool.query(`TRUNCATE ${s}.dm_num RESTART IDENTITY`);
		await pool.query(
			`INSERT INTO ${s}.dm_num (k, v) VALUES (1, 0), (2, 0), (3, 0)`,
		);
		const counted = await refusal(() =>
			batch(
				orm,
				'dm_num',
				[
					{ k: '1', v: 1 },
					{ k: '1.0', v: 2 },
					{ k: '1.00', v: 3 },
					{ k: '2', v: 4 },
					{ k: '2.0', v: 5 },
					{ k: '3', v: 6 },
				],
				ON,
			).execute(),
		);
		expect([counted.code, counted.match]).toEqual(['22P02', ['dm_num', '2']]);
		expect(await table('dm_num')).toEqual([
			{ k: '1', v: 0 },
			{ k: '2', v: 0 },
			{ k: '3', v: 0 },
		]);

		// A simple updatable view, and column grants.
		const viewed = await refusal(() =>
			batch(
				orm,
				'dm_vw',
				[
					{ k: '3.0', v: 7 },
					{ k: '3', v: 8 },
				],
				ON,
			).execute(),
		);
		expect([viewed.code, viewed.match]).toEqual(['22P02', ['dm_vw', '1']]);
		await pool.query(`INSERT INTO ${s}.dm_cp (k, v) VALUES (1, 0)`);
		const granted = await refusal(() =>
			batch(
				roleOrm,
				'dm_cp',
				[
					{ k: '1.0', v: 7 },
					{ k: '1', v: 8 },
				],
				ON,
			).execute(),
		);
		expect([granted.code, granted.match]).toEqual(['22P02', ['dm_cp', '1']]);

		// PostgreSQL's own WITH CHECK refusal comes first.
		await pool.query(`INSERT INTO ${s}.dm_rls (k, v) VALUES (1, 0)`);
		const policy = await refusal(() =>
			batch(
				roleOrm,
				'dm_rls',
				[
					{ k: '1.0', v: 500 },
					{ k: '1', v: 600 },
				],
				ON,
			).execute(),
		);
		expect(policy.code).toBe('42501');
		expect(policy.message).toMatch(/row-level security policy/);
	});

	it('batchSet: a batch whose updated rows match one batch row each is updated', async () => {
		const s = DM_SCHEMA;
		const typed: [Keyed, string, string, string][] = [
			['dm_num', "'1'", '1.0', '2'],
			[
				'dm_tstz',
				"'2024-01-01 00:00:00+00'",
				'2024-01-01 02:00:00+02',
				'2024-01-02 00:00:00+00',
			],
			['dm_ts', "'2024-01-01'", '2024-01-01T00:00:00', '2024-01-02'],
			['dm_json', `'[1]'`, '[ 1 ]', '[2]'],
		];
		if (hasNondeterministicCollations) typed.push(['dm_ci', "'a'", 'A', 'b']);
		for (const [name, stored, matching, other] of typed) {
			await pool.query(`INSERT INTO ${s}.${name} (k, v) VALUES (${stored}, 0)`);
			const result = await batch(
				orm,
				name,
				[
					{ k: matching, v: 7 },
					{ k: other, v: 8 },
				],
				ON,
			).affectedRows();
			expect([name, result]).toEqual([name, 1]);
			expect(await q(`SELECT v FROM ${s}.${name}`)).toEqual([{ v: 7 }]);
		}

		// The view (dm_num holds key 1 from the loop) and the column grants.
		expect(
			await batch(orm, 'dm_vw', [{ k: '1.00', v: 9 }], ON).affectedRows(),
		).toBe(1);
		expect(await table('dm_num')).toEqual([{ k: '1', v: 9 }]);
		await pool.query(`INSERT INTO ${s}.dm_cp (k, v) VALUES (1, 0), (2, 0)`);
		expect(
			await batch(
				roleOrm,
				'dm_cp',
				[
					{ k: '1.0', v: 7 },
					{ k: '2', v: 8 },
				],
				ON,
			).affectedRows(),
		).toBe(2);
		expect(await table('dm_cp')).toEqual([
			{ k: '1', v: 7 },
			{ k: '2', v: 8 },
		]);

		// RETURNING a listed column.
		const returned = await orm
			.update('dm_num')
			.batchSet('k', [{ k: '1', v: 3 }], ON)
			.returning(['id'])
			.execute();
		expect(returned).toEqual([{ id: 1 }]);

		// Two partitions.
		await pool.query(`INSERT INTO ${s}.dm_part VALUES (1, 0), (11, 0)`);
		expect(
			await batch(
				orm,
				'dm_part',
				[
					{ k: '1', v: 7 },
					{ k: '11', v: 8 },
				],
				ON,
			).affectedRows(),
		).toBe(2);
		expect(await table('dm_part')).toEqual([
			{ k: '1', v: 7 },
			{ k: '11', v: 8 },
		]);

		// Composite keys sharing a component.
		await pool.query(
			`INSERT INTO ${s}.dm_comp (org_id, user_id, v) VALUES (1, 1, 0), (1, 2, 0)`,
		);
		expect(
			await orm
				.update('dm_comp')
				.batchSet(
					['org_id', 'user_id'],
					[
						{ org_id: 1, user_id: '1', v: 7 },
						{ org_id: 1, user_id: '2', v: 8 },
					],
					ON,
				)
				.affectedRows(),
		).toBe(2);

		// Repeated keys matching no row, beside a key that matches one.
		await pool.query(`TRUNCATE ${s}.dm_num RESTART IDENTITY`);
		await pool.query(
			`INSERT INTO ${s}.dm_num (k, v, note) VALUES (5, 0, 'kept'), (6, 0, 'other')`,
		);
		expect(
			await batch(
				orm,
				'dm_num',
				[
					{ k: '9', v: 1 },
					{ k: '9.0', v: 2 },
					{ k: '5', v: 3 },
				],
				ON,
			).affectedRows(),
		).toBe(1);

		// A duplicate on a row the filter excludes.
		expect(
			await orm
				.update('dm_num')
				.batchSet(
					'k',
					[
						{ k: '6', v: 1 },
						{ k: '6.0', v: 2 },
						{ k: '5', v: 4 },
					],
					ON,
				)
				.where(eq('note', 'kept'))
				.affectedRows(),
		).toBe(1);
		expect(await table('dm_num')).toEqual([
			{ k: '5', v: 4 },
			{ k: '6', v: 0 },
		]);

		// A duplicate on a row the UPDATE policy's USING hides.
		await pool.query(`INSERT INTO ${s}.dm_rls (k, v) VALUES (1, 0), (20, 0)`);
		expect(
			await batch(
				roleOrm,
				'dm_rls',
				[
					{ k: '20', v: 5 },
					{ k: '20.0', v: 6 },
					{ k: '1', v: 7 },
				],
				ON,
			).affectedRows(),
		).toBe(1);
		expect(await table('dm_rls')).toEqual([
			{ k: '1', v: 7 },
			{ k: '20', v: 0 },
		]);

		// A filter that selects no row.
		expect(
			await orm
				.update('dm_num')
				.batchSet(
					'k',
					[
						{ k: '5', v: 1 },
						{ k: '5.0', v: 2 },
					],
					ON,
				)
				.where(inArray('id', []))
				.affectedRows(),
		).toBe(0);

		// Two target rows sharing a key, matched by one batch row.
		await pool.query(`INSERT INTO ${s}.dm_num (k, v) VALUES (7, 0), (7, 0)`);
		expect(
			await batch(orm, 'dm_num', [{ k: '7', v: 9 }], ON).affectedRows(),
		).toBe(2);

		// A BEFORE UPDATE trigger that skips every row.
		await pool.query(`INSERT INTO ${s}.dm_skip (k, v) VALUES (1, 0)`);
		expect(
			await batch(
				orm,
				'dm_skip',
				[
					{ k: '1', v: 1 },
					{ k: '1.0', v: 2 },
				],
				ON,
			).affectedRows(),
		).toBe(0);

		// The UPDATE's projection is kept: a bigint declared js: 'number'.
		await pool.query(`INSERT INTO ${s}.dm_seq (k, v, seq) VALUES (1, 0, 42)`);
		expect(
			await orm
				.update('dm_seq')
				.batchSet('k', [{ k: '1', v: 1 }], ON)
				.returning(['seq'])
				.execute(),
		).toEqual([{ seq: 42 }]);

		// Without RETURNING the adapter reports no rows, the row count, and the
		// outer statement's command.
		await pool.query(`INSERT INTO ${s}.dm_cp (k, v) VALUES (3, 0)`);
		const adapter = createPgAdapter(pool, {
			model: dmDb.model,
			schemaName: DM_SCHEMA,
		});
		expect(
			await adapter.executeWithMeta(
				adapter.compileBatchUpdate({
					type: 'batchUpdate',
					table: 'dm_cp',
					matchColumns: ['k'],
					updates: [
						{ k: '1', v: 1 },
						{ k: '3', v: 2 },
					],
					duplicateMatchCheck: true,
				}),
			),
		).toEqual({
			rows: [],
			rowCount: 2,
			command: 'SELECT',
			decodedJsonColumns: {},
		});
		// Only that statement: a read without columns keeps one object per row.
		expect(await orm.select('dm_empty').all()).toEqual([{}, {}]);
	});

	it('batchSet: without the duplicate match check PostgreSQL picks one row', async () => {
		await pool.query(`INSERT INTO ${DM_SCHEMA}.dm_num (k, v) VALUES (1, 0)`);
		const result = await batch(orm, 'dm_num', [
			{ k: '1.0', v: 7 },
			{ k: '1', v: 8 },
		]).affectedRows();

		expect(result).toBe(1);
		const [row] = await table('dm_num');
		expect([7, 8]).toContain(row?.v);
	});

	it('batchSet: the duplicate match check reads the matched batch keys', async () => {
		const s = DM_SCHEMA;
		const seed = () =>
			pool.query(
				`TRUNCATE ${s}.dm_num RESTART IDENTITY; INSERT INTO ${s}.dm_num (k, v, note) VALUES (1, 0, 'x'), (2, 0, 'y')`,
			);
		const rewritten = (
			rows: { k: string; v: number }[],
			options?: { duplicateMatchCheck: boolean },
		) => batch(orm, 'dm_num', rows, options).set({ k: '9' });

		// A scalar SET of the match column does not hide a duplicate…
		await seed();
		const refused = await refusal(() =>
			rewritten(
				[
					{ k: '1.0', v: 7 },
					{ k: '1', v: 8 },
				],
				ON,
			).execute(),
		);
		expect([refused.code, refused.match]).toEqual(['22P02', ['dm_num', '1']]);
		// …and repeated keys equal to the written value refuse nothing.
		expect(
			await rewritten(
				[
					{ k: '1', v: 1 },
					{ k: '9', v: 2 },
					{ k: '9.0', v: 3 },
				],
				ON,
			).affectedRows(),
		).toBe(1);
		expect(await table('dm_num')).toEqual([
			{ k: '2', v: 0 },
			{ k: '9', v: 1 },
		]);

		// A trigger that rewrites the match column.
		await pool.query(`INSERT INTO ${s}.dm_rw (k, v) VALUES (1, 0)`);
		const triggered = await refusal(() =>
			batch(
				orm,
				'dm_rw',
				[
					{ k: '1.0', v: 5 },
					{ k: '1', v: 6 },
				],
				ON,
			).execute(),
		);
		expect([triggered.code, triggered.match]).toEqual([
			'22P02',
			['dm_rw', '1'],
		]);
		expect(
			await batch(orm, 'dm_rw', [{ k: '1', v: 5 }], ON).affectedRows(),
		).toBe(1);
		expect(await table('dm_rw')).toEqual([{ k: '101', v: 5 }]);

		// The explicitly selected target fields retain the rewritten key.
		const byId = (rows: unknown) =>
			Object.fromEntries(
				(rows as { id: number }[]).map((row) => [row.id, row]),
			);
		const returningTarget = async (
			build: (options?: {
				duplicateMatchCheck: boolean;
			}) => ReturnType<typeof batch>,
			options?: { duplicateMatchCheck: boolean },
		) => {
			await seed();
			return byId(
				await build(options)
					.returning(['id', 'k', 'v', 'note'] as never)
					.execute(),
			);
		};
		const plainRows = [
			{ k: '1', v: 7 },
			{ k: '2', v: 8 },
		];
		const expected = {
			1: { id: 1, k: '1', v: 7, note: 'x' },
			2: { id: 2, k: '2', v: 8, note: 'y' },
		};
		expect(
			await returningTarget((o) => batch(orm, 'dm_num', plainRows, o)),
		).toEqual(expected);
		expect(
			await returningTarget((o) => batch(orm, 'dm_num', plainRows, o), ON),
		).toEqual(expected);
		const rewrittenRow = { 1: { id: 1, k: '9', v: 7, note: 'x' } };
		expect(
			await returningTarget((o) => rewritten([{ k: '1', v: 7 }], o)),
		).toEqual(rewrittenRow);
		expect(
			await returningTarget((o) => rewritten([{ k: '1', v: 7 }], o), ON),
		).toEqual(rewrittenRow);
	});
});

describe('from(): a vector batch (#1189)', () => {
	const BATCH_SCHEMA = 'insert_from_batch_e2e';
	const vectorDb = schema({
		symbols: { id: { type: 'integer', primaryKey: true } },
		embeddings: {
			symbol_id: { type: 'integer', primaryKey: true },
			model: { type: 'text', primaryKey: true },
			chunk_index: { type: 'integer', primaryKey: true },
			vector: { type: 'text', dbType: 'vector' },
		},
	});
	let vectorError: string | undefined;
	let orm: any;

	beforeAll(async () => {
		await dropSchema(BATCH_SCHEMA);
		await createSchema(BATCH_SCHEMA);
		const pool = await getTestPool();
		try {
			await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
		} catch (error) {
			vectorError = error instanceof Error ? error.message : String(error);
			return;
		}
		const s = sql.ref(BATCH_SCHEMA);
		await sql`CREATE TABLE ${s}.symbols (id int4 PRIMARY KEY)`.execute(pool);
		await sql`
			CREATE TABLE ${s}.embeddings (
				symbol_id int4, model text, chunk_index int4, vector vector(2),
				PRIMARY KEY (symbol_id, model, chunk_index)
			)
		`.execute(pool);
		orm = createOrm({
			schema: vectorDb,
			adapter: createPgAdapter(pool, {
				model: vectorDb.model,
				schemaName: BATCH_SCHEMA,
			}),
		});
	});

	afterAll(async () => {
		await dropSchema(BATCH_SCHEMA);
		await closeTestDb();
	});

	it('from(): inserts and upserts from a source (#1189)', async () => {
		if (vectorError !== undefined)
			throw new Error(`pgvector extension is not available: ${vectorError}`);
		const pool = await getTestPool();
		const stored = async () =>
			(
				await pool.query(
					`SELECT symbol_id, model, chunk_index, vector::text AS vector FROM ${BATCH_SCHEMA}.embeddings ORDER BY symbol_id, model`,
				)
			).rows;
		await pool.query(`INSERT INTO ${BATCH_SCHEMA}.symbols VALUES (1)`);
		const batchOf = (ids: number[], model: string, vectors: string[]) =>
			orm.batchValues(
				[ids, ids.map(() => model), ids.map(() => 0), vectors],
				['symbol_id', 'model', 'chunk_index', 'vector'],
				['integer', 'text', 'integer', 'vector'],
			);
		const upsert = (batch: unknown) =>
			orm
				.upsert('embeddings')
				.from(batch)
				.where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'symbols',
							where: eq('id', outerRef('batch.symbol_id')),
						}),
					),
				)
				.onConflict(['symbol_id', 'model', 'chunk_index']);
		const one = { symbol_id: 1, model: 'm', chunk_index: 0 };

		expect(
			await upsert(batchOf([1, 2], 'm', ['[1,2]', '[3,4]']))
				.doUpdate()
				.returning(['symbol_id'])
				.execute(),
		).toEqual([{ symbol_id: 1 }]);
		expect(await stored()).toEqual([{ ...one, vector: '[1,2]' }]);

		await upsert(batchOf([1], 'm', ['[9,9]']))
			.doUpdate()
			.execute();
		expect(await stored()).toEqual([{ ...one, vector: '[9,9]' }]);

		await upsert(batchOf([1], 'm', ['[7,7]']))
			.doNothing()
			.execute();
		expect(await stored()).toEqual([{ ...one, vector: '[9,9]' }]);

		await upsert(batchOf([1], 'm', ['[1,1]']))
			.doUpdate({ vector: '[5,5]' }, eq('model', 'other'))
			.execute();
		expect(await stored()).toEqual([{ ...one, vector: '[9,9]' }]);
		await upsert(batchOf([1], 'm', ['[1,1]']))
			.doUpdate({ vector: '[5,5]' }, eq('model', 'm'))
			.execute();
		expect(await stored()).toEqual([{ ...one, vector: '[5,5]' }]);

		await pool.query(`INSERT INTO ${BATCH_SCHEMA}.symbols VALUES (2)`);
		expect(
			await orm
				.insert('embeddings')
				.from(batchOf([1, 2], 'n', ['[1,0]', '[0,1]']))
				.affectedRows(),
		).toBe(2);
	});
});

it.each(['insert', 'upsert'] as const)(
	'from(): %s writes the declared column of a table joined under the name of a CTE (#1328)',
	async (kind) => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE staff (id integer PRIMARY KEY);
				CREATE TEMP TABLE accounts (
					id integer PRIMARY KEY,
					score_value integer,
					"scoreValue" integer
				);
				CREATE TEMP TABLE scores (id integer PRIMARY KEY, score integer);
				CREATE TEMP TABLE archive (id integer PRIMARY KEY, value integer);
				INSERT INTO staff VALUES (1);
				INSERT INTO accounts VALUES (1, 7, 99);
				INSERT INTO scores VALUES (1, 5);
			`);
			if (kind === 'upsert')
				await client.query('INSERT INTO archive VALUES (1, 0)');
			const id = { type: 'integer', primaryKey: true } as const;
			const orm = createOrm({
				schema: schema({
					staff: { id },
					accounts: { id, scoreValue: 'integer' },
					scores: { id, score: 'integer' },
					archive: { id, value: 'integer' },
				}),
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					dbCasing: 'snake_case',
				}),
			});
			const columns = ['id', 'value'];
			await orm
				.withCte('eligible')
				.as(
					orm
						.select('scores')
						.columns(['id', exprRef('score').as('scoreValue')]),
				)
				.withCte('src')
				.as(
					orm
						.select('staff')
						.join('accounts', {
							as: 'eligible',
							on: eq('staff.id', exprRef('eligible.id')),
						})
						.columns([
							exprRef('staff.id').as('id'),
							exprRef('eligible.scoreValue').as('value'),
						]),
				)
				.query((db: any) =>
					kind === 'insert'
						? db.insert('archive').from('src', { columns })
						: db
								.upsert('archive')
								.from('src', { columns })
								.onConflict(['id'])
								.doUpdate(),
				)
				.execute();
			expect((await client.query('SELECT * FROM archive')).rows).toEqual([
				{ id: 1, value: 7 },
			]);
		} finally {
			client.release(true);
		}
	},
);

describe('from(): a CTE source (#1212)', () => {
	const CTE_SCHEMA = 'insert_from_cte_e2e';
	const tables = {
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: { type: 'integer', nullable: true },
			title: { type: 'text', nullable: true },
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			score: { type: 'integer', nullable: true },
			title: { type: 'text', nullable: true },
		},
	} as const;
	const filteredDb = schema(tables, undefined, {
		defaultFilters: { posts: eq('score', 0) },
	});
	const plainDb = schema(tables);
	const columns = ['id', 'score', 'title'];
	const stored = async () =>
		(
			await (
				await getTestPool()
			).query(`SELECT id, score, title FROM ${CTE_SCHEMA}.archive ORDER BY id`)
		).rows;

	beforeAll(async () => {
		await dropSchema(CTE_SCHEMA);
		await createSchema(CTE_SCHEMA);
		const pool = await getTestPool();
		const s = sql.ref(CTE_SCHEMA);
		await sql`CREATE TABLE ${s}.posts (id int4 PRIMARY KEY, score int4, title text)`.execute(
			pool,
		);
		await sql`CREATE TABLE ${s}.archive (id int4 PRIMARY KEY, score int4, title text)`.execute(
			pool,
		);
	});

	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(`TRUNCATE ${CTE_SCHEMA}.posts, ${CTE_SCHEMA}.archive`);
	});

	afterAll(async () => {
		await dropSchema(CTE_SCHEMA);
		await closeTestDb();
	});

	it('from(): a CTE source (#1212)', async () => {
		const pool = await getTestPool();
		const orm = createOrm({
			schema: filteredDb,
			adapter: createPgAdapter(pool, {
				model: filteredDb.model,
				schemaName: CTE_SCHEMA,
			}),
		}) as any;
		await pool.query(
			`INSERT INTO ${CTE_SCHEMA}.posts VALUES (1, 0, 't'), (2, 1, 't'), (3, 0, 'u')`,
		);
		const chain = () =>
			orm.withCte('recent').as(orm.select('posts').columns(columns));
		await chain()
			.query((db: any) => db.insert('archive').from('recent', { columns }))
			.execute();
		expect(await stored()).toEqual([
			{ id: 1, score: 0, title: 't' },
			{ id: 3, score: 0, title: 'u' },
		]);

		await pool.query(`TRUNCATE ${CTE_SCHEMA}.archive`);
		await pool.query(`INSERT INTO ${CTE_SCHEMA}.archive VALUES (1, 5, 'old')`);
		await chain()
			.query((db: any) =>
				db
					.upsert('archive')
					.from('recent', { columns })
					.onConflict(['id'])
					.doUpdate({ score: 9 }),
			)
			.execute();
		expect(await stored()).toEqual([
			{ id: 1, score: 9, title: 'old' },
			{ id: 3, score: 0, title: 'u' },
		]);
	});

	it('from(): a CTE source (#1212) > keeps the CTE out of the conflict clause', async () => {
		const pool = await getTestPool();
		await pool.query(`INSERT INTO ${CTE_SCHEMA}.archive VALUES (1, 5, 'old')`);
		// Unqualified names, so that a CTE named like a table could shadow it:
		// the adapter has no schemaName and the session's search_path is the
		// test schema.
		const client = await pool.connect();
		try {
			await client.query(`SET search_path TO ${CTE_SCHEMA}`);
			const orm = createOrm({
				schema: plainDb,
				adapter: createPgAdapter(client as never, {
					model: plainDb.model,
					borrowedClient: true,
				}),
			}) as any;
			const upsert = orm
				.withCte('posts')
				.fromUnnest(
					{ id: [1, 2], score: [2, 3], title: ['a', 'b'] },
					{ id: 'int4', score: 'int4', title: 'text' },
				)
				.query((db: any) =>
					db
						.upsert('archive')
						.from('posts', { columns })
						.onConflict(['id'])
						.doUpdate(
							{ score: 9 },
							existsSubquery(
								new SubqueryExpression({ type: 'select', from: 'posts' }),
							),
						),
				);
			expect(upsert.dump().sql).toBe(
				'INSERT INTO archive (id, score, title) WITH posts AS (SELECT t.id AS id, t.score AS score, t.title AS title FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score, pg_catalog.unnest(CAST($3 AS text[])) AS title) AS t) SELECT posts.id, posts.score, posts.title FROM posts ON CONFLICT (id) DO UPDATE SET score = $4 WHERE EXISTS (SELECT 1 FROM posts AS posts_sq)',
			);
			await upsert.execute();
		} finally {
			await client.query('RESET search_path');
			client.release();
		}
		expect(await stored()).toEqual([
			{ id: 1, score: 5, title: 'old' },
			{ id: 2, score: 3, title: 'b' },
		]);
	});
});

describe('a composite batch column (#1225)', () => {
	const R = 'r1225';
	const PAIR = `${R}.int_pair`;
	const rDb = schema({
		t: {
			id: { type: 'integer', primaryKey: true },
			pair: { type: 'text', dbType: PAIR, nullable: true },
			n: { type: 'integer', nullable: true },
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			pair: { type: 'text', dbType: PAIR, nullable: true },
		},
		matching: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			k: { type: 'text', unique: true },
			pair: { type: 'text', dbType: PAIR, nullable: true },
		},
	});
	let pool: Awaited<ReturnType<typeof getTestPool>>;
	let orm: any;
	const q = async (text: string) => (await pool.query(text)).rows;
	const pairs = (ordinality?: boolean) =>
		batchValues(
			[
				['(7,8)', '(9,9)'],
				[1, 2],
			],
			['pair', 'id'],
			[PAIR, 'integer'],
			ordinality ? { ordinality: true } : undefined,
		);

	beforeAll(async () => {
		pool = await getTestPool();
		await dropSchema(R);
		await createSchema(R);
		await pool.query(`CREATE TYPE ${PAIR} AS (a int, b int)`);
		await pool.query(
			`CREATE TABLE ${R}.t (id int4 PRIMARY KEY, pair ${PAIR}, n int4)`,
		);
		await pool.query(
			`CREATE TABLE ${R}.archive (id int4 PRIMARY KEY, pair ${PAIR})`,
		);
		await pool.query(
			`CREATE TABLE ${R}.matching (id serial PRIMARY KEY, k text UNIQUE, pair ${PAIR})`,
		);
		orm = createOrm({
			schema: rDb,
			adapter: createPgAdapter(pool, { model: rDb.model, schemaName: R }),
		});
	});

	beforeEach(async () => {
		await pool.query(`TRUNCATE ${R}.t, ${R}.archive`);
	});

	afterAll(async () => {
		await dropSchema(R);
		await closeTestDb();
	});

	it('reads each cell under its column, with and without ordinality', async () => {
		expect(await orm.from(pairs()).orderBy('batch.id').all()).toEqual([
			{ pair: '(7,8)', id: 1 },
			{ pair: '(9,9)', id: 2 },
		]);
		expect(await orm.from(pairs(true)).orderBy('batch.ord').all()).toEqual([
			{ pair: '(7,8)', id: 1, ord: 1n },
			{ pair: '(9,9)', id: 2, ord: 2n },
		]);
		const nullable = batchValues(
			[
				['(7,8)', null],
				[1, 2],
			],
			['pair', 'id'],
			[PAIR, 'integer'],
			{ ordinality: true },
		);
		expect(await orm.from(nullable).orderBy('batch.ord').all()).toEqual([
			{ pair: '(7,8)', id: 1, ord: 1n },
			{ pair: null, id: 2, ord: 2n },
		]);
	});

	it('keeps composite elements whole inside a rank-two batch parameter', async () => {
		const source = batchValues(
			[
				[
					['(7,8)', null],
					[null, '(11,12)'],
				],
				[1, 2],
			],
			['pairs', 'id'],
			[`${PAIR}[]`, 'integer'],
			{ ordinality: true },
		);
		const read = orm.from(source).orderBy('batch.ord');
		expect([read.dump().sql, read.dump().params]).toStrictEqual([
			"SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS r1225.int_pair[])) AS pairs, pg_catalog.unnest(CAST($2 AS integer[])) AS id, pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS r1225.int_pair[])), pg_catalog.cardinality(CAST($2 AS integer[])))) AS g ORDER BY g)) AS ord WHERE CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(CAST($1 AS r1225.int_pair[])) AS value, pg_catalog.generate_series(1, pg_catalog.cardinality(CAST($1 AS r1225.int_pair[]))) AS position) AS bound_cells WHERE pg_catalog.get_bit('x6'::pg_catalog.varbit, CAST(position AS pg_catalog.int4) OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS r1225.int_pair[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS batch ORDER BY batch.ord ASC",
			[
				[
					['(7,8)', null],
					[null, '(11,12)'],
				],
				[1, 2],
			],
		]);
		try {
			for (const setting of ['on', 'off'] as const) {
				await pool.query(`SET array_nulls = ${setting}`);
				if (setting === 'off')
					await expect(read.all()).rejects.toMatchObject({ code: '22P02' });
				else
					expect(await read.all()).toStrictEqual([
						{ pairs: '(7,8)', id: 1, ord: 1n },
						{ pairs: null, id: 2, ord: 2n },
						{ pairs: null, id: null, ord: 3n },
						{ pairs: '(11,12)', id: null, ord: 4n },
					]);
			}
		} finally {
			await pool.query('RESET array_nulls');
		}
	});

	it('guards a two-by-three native text batch parameter', async () => {
		const source = batchValues(
			[
				[
					['a', 'b', 'c'],
					[null, null, 'f'],
				],
				[1, 2],
			],
			['tags', 'id'],
			['text[]', 'integer'],
		);
		const read = orm.from(source);
		expect([read.dump().sql, read.dump().params]).toStrictEqual([
			"SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS tags, pg_catalog.unnest(CAST($2 AS integer[])) AS id WHERE CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(CAST($1 AS text[])) AS value, pg_catalog.generate_series(1, pg_catalog.cardinality(CAST($1 AS text[]))) AS position) AS bound_cells WHERE pg_catalog.get_bit('x18'::pg_catalog.varbit, CAST(position AS pg_catalog.int4) OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('batch batch: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS batch",
			[
				[
					['a', 'b', 'c'],
					[null, null, 'f'],
				],
				[1, 2],
			],
		]);
		try {
			for (const setting of ['off', 'on'] as const) {
				await pool.query(`SET array_nulls = ${setting}`);
				if (setting === 'off')
					await expect(read.all()).rejects.toMatchObject({ code: '22P02' });
				else
					expect(await read.all()).toStrictEqual([
						{ tags: 'a', id: 1 },
						{ tags: 'b', id: 2 },
						{ tags: 'c', id: null },
						{ tags: null, id: null },
						{ tags: null, id: null },
						{ tags: 'f', id: null },
					]);
			}
		} finally {
			await pool.query('RESET array_nulls');
		}
	});

	it('preserves a whole composite cell when matching a nullable batch', async () => {
		for (const mode of ['insert', 'upsert'] as const) {
			const builder =
				mode === 'insert'
					? orm.insert('matching')
					: orm.upsert('matching').onConflict(['k']).doNothing();
			await expect(
				builder
					.values([
						{ k: 'present', pair: '(7,8)' },
						{ k: 'missing', pair: null },
					])
					.returning(['k', 'pair'], { matchInput: true })
					.execute(),
			).resolves.toStrictEqual([
				{ k: 'present', pair: '(7,8)' },
				{ k: 'missing', pair: null },
			]);
			expect(
				await q(`SELECT k, pair::text FROM ${R}.matching ORDER BY k`),
			).toStrictEqual([
				{ k: 'missing', pair: null },
				{ k: 'present', pair: '(7,8)' },
			]);
			await q(`TRUNCATE ${R}.matching`);
		}
	});

	it('joins a table on the batch and projects the composite', async () => {
		await pool.query(`INSERT INTO ${R}.t (id, n) VALUES (1, 0), (2, 0)`);
		const joined = await orm
			.select('t')
			.join(
				batchValues(
					[
						['(7,8)', '(9,9)'],
						[1, 2],
					],
					['pair', 'id'],
					[PAIR, 'integer'],
					{ alias: 'b' },
				),
				{ on: eq('t.id', exprRef('b.id')) },
			)
			.columns(['id', exprRef('b.pair')])
			.orderBy('t.id')
			.all();
		expect(
			joined.map((row: Record<string, unknown>) => Object.values(row)),
		).toEqual([
			[1, '(7,8)'],
			[2, '(9,9)'],
		]);
	});

	it('inserts the rows of a composite batch', async () => {
		await orm
			.insert('archive')
			.from(pairs(), { columns: ['id', 'pair'] })
			.execute();
		expect(
			await q(`SELECT id, pair::text FROM ${R}.archive ORDER BY id`),
		).toEqual([
			{ id: 1, pair: '(7,8)' },
			{ id: 2, pair: '(9,9)' },
		]);
	});

	it('updates rows from a batch that carries a composite', async () => {
		await pool.query(
			`INSERT INTO ${R}.t VALUES (1, '(1,1)', 0), (2, '(2,2)', 0)`,
		);
		await orm
			.update('t')
			.batchSet('id', [
				{ id: 1, pair: '(5,5)', n: 3 },
				{ id: 2, pair: '(6,6)', n: 4 },
			])
			.execute();
		expect(await q(`SELECT id, pair::text, n FROM ${R}.t ORDER BY id`)).toEqual(
			[
				{ id: 1, pair: '(5,5)', n: 3 },
				{ id: 2, pair: '(6,6)', n: 4 },
			],
		);
	});

	it('matches a composite key in the duplicate match check', async () => {
		await pool.query(`INSERT INTO ${R}.t VALUES (1, '(5,5)', 0)`);
		await orm
			.update('t')
			.batchSet('pair', [{ pair: '(5,5)', n: 7 }], {
				duplicateMatchCheck: true,
			})
			.execute();
		expect(await q(`SELECT id, pair::text, n FROM ${R}.t ORDER BY id`)).toEqual(
			[{ id: 1, pair: '(5,5)', n: 7 }],
		);
	});

	it('refuses two batch rows that write one composite key differently', async () => {
		await pool.query(`INSERT INTO ${R}.t VALUES (1, '(5,5)', 0)`);
		const error = (await orm
			.update('t')
			.batchSet(
				'pair',
				[
					{ pair: '(5,5)', n: 1 },
					{ pair: '( 5, 5)', n: 2 },
				],
				{ duplicateMatchCheck: true },
			)
			.execute()
			.then(
				() => undefined,
				(e: unknown) => e,
			)) as { code?: string; message: string } | undefined;
		expect([error?.code, error?.message]).toEqual([
			'22P02',
			expect.stringContaining(
				'batchSet on t: 1 updated rows match more than one batch row',
			),
		]);
		expect(await q(`SELECT id, pair::text, n FROM ${R}.t ORDER BY id`)).toEqual(
			[{ id: 1, pair: '(5,5)', n: 0 }],
		);
	});

	it("keeps today's rows without a composite", async () => {
		const batch = batchValues(
			[[1], [10, 20, 30]],
			['id', 'v'],
			['integer', 'integer'],
			{ ordinality: true },
		);
		expect(await orm.from(batch).orderBy('batch.ord').all()).toEqual([
			{ id: 1, v: 10, ord: 1n },
			{ id: null, v: 20, ord: 2n },
			{ id: null, v: 30, ord: 3n },
		]);
	});

	it('reads a one-column batch as a record', async () => {
		const batch = batchValues([[1]], ['id'], ['integer']);
		expect(
			await orm
				.from(batch)
				.columns([
					raw('to_jsonb(batch)', 'payload'),
					raw('to_jsonb(batch.id)', 'scalar'),
				])
				.all(),
		).toEqual([{ payload: { id: 1 }, scalar: 1 }]);
	});

	it('reads the catalog unnest under an overload', async () => {
		const OV = 'r1225_overload';
		await dropSchema(OV);
		await createSchema(OV);
		await pool.query(
			`CREATE FUNCTION ${OV}.unnest(integer[]) RETURNS SETOF integer LANGUAGE sql AS 'SELECT 999'`,
		);
		const client = await pool.connect();
		try {
			await client.query(`SET search_path TO ${OV}, public`);
			const pinned = createOrm({
				schema: rDb,
				adapter: createPgAdapter(client as never, {
					model: rDb.model,
					borrowedClient: true,
				}),
			}) as any;
			expect(
				await pinned
					.from(batchValues([[1, 2]], ['id'], ['integer']))
					.orderBy('batch.id')
					.all(),
			).toEqual([{ id: 1 }, { id: 2 }]);
		} finally {
			await client.query('RESET search_path');
			client.release();
			await dropSchema(OV);
		}
	});
});

describe('characterisation: from(): a source query with an unaliased expression (#1237)', () => {
	const SOURCE_SCHEMA = 'insert_from_source_query_e2e';
	const sourceDb = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: { type: 'text', nullable: true },
		},
		sink: {
			id: { type: 'integer', primaryKey: true },
			lower: { type: 'text', nullable: true },
		},
	});

	beforeAll(async () => {
		await dropSchema(SOURCE_SCHEMA);
		await createSchema(SOURCE_SCHEMA);
		const pool = await getTestPool();
		const s = sql.ref(SOURCE_SCHEMA);
		await sql`CREATE TABLE ${s}.users (id int4 PRIMARY KEY, name text)`.execute(
			pool,
		);
		await sql`CREATE TABLE ${s}.sink (id int4 PRIMARY KEY, lower text DEFAULT 'DEFAULT')`.execute(
			pool,
		);
		await pool.query(`INSERT INTO ${SOURCE_SCHEMA}.users VALUES (1, 'ADA')`);
	});

	afterAll(async () => {
		await dropSchema(SOURCE_SCHEMA);
		await closeTestDb();
	});

	it('requires an alias before inferring write columns from an expression', async () => {
		const pool = await getTestPool();
		const adapter = createPgAdapter(pool, {
			model: sourceDb.model,
			schemaName: SOURCE_SCHEMA,
		});
		expect(() =>
			adapter.compileInsertFrom(
				{
					type: 'insert_from',
					table: 'sink',
					source: 'b',
					sourceQuery: {
						type: 'select',
						from: 'users',
						select: {
							type: 'expressions',
							columns: [
								{ kind: 'column', column: 'id' },
								{
									kind: 'function',
									name: 'lower',
									args: ['name'],
								},
							],
						},
					},
				} as never,
				{ model: sourceDb.model, schemaName: SOURCE_SCHEMA },
			),
		).toThrow('has an unnamed result position');
		expect(
			(await pool.query(`SELECT id, lower FROM ${SOURCE_SCHEMA}.sink`)).rows,
		).toEqual([]);
	});
});

describe('from(): a batch value the column cannot hold (#1280)', () => {
	const TYPMOD_SCHEMA = 'insert_from_batch_typmod_e2e';
	const typmodDb = schema({
		t: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			k: { type: 'integer', unique: true },
			vc: { type: 'string', dbType: 'varchar(3)', nullable: true },
			ch: { type: 'string', dbType: 'char(2)', nullable: true },
			bt: { type: 'string', dbType: 'bit(3)', nullable: true },
			nm: { type: 'decimal', dbType: 'numeric(5,2)', nullable: true },
			ts: { type: 'timestamp', dbType: 'timestamp(0)', nullable: true },
			vb: { type: 'string', dbType: 'varbit(3)', nullable: true },
			nc: { type: 'string', dbType: 'nchar(2)', nullable: true },
			label: { type: 'text', nullable: true },
		},
		dual: {
			id: { type: 'integer', primaryKey: true },
			a: { type: 'decimal', dbType: 'numeric(5,2)' },
			b: { type: 'decimal', dbType: 'numeric(6,3)', nullable: true },
		},
	});
	// Batch columns are declared without a length; other modifiers as the column.
	const types = {
		vc: 'varchar',
		ch: 'bpchar',
		bt: 'pg_catalog.bit',
		nm: 'numeric(5,2)',
		ts: 'timestamp(0)',
		vb: 'varbit',
		nc: 'pg_catalog.bpchar',
	} as const;
	type Column = keyof typeof types;
	let orm: any;
	const stored = async () => {
		const pool = await getTestPool();
		const { rows } = await pool.query(
			`SELECT k, vc, ch, bt::text AS bt, nm::text AS nm, ts::text AS ts, vb::text AS vb, nc FROM ${TYPMOD_SCHEMA}.t ORDER BY k`,
		);
		await pool.query(`TRUNCATE ${TYPMOD_SCHEMA}.t`);
		return rows;
	};
	const batch = (column: Column, value: string) =>
		orm.batchValues([[1], [value]], ['k', column], ['int4', types[column]]);
	const writes = {
		insert: (column: Column, value: string) =>
			orm.insert('t').from(batch(column, value)).execute(),
		upsert: (column: Column, value: string) =>
			orm
				.upsert('t')
				.from(batch(column, value))
				.onConflict(['k'])
				.doNothing()
				.execute(),
	};

	beforeAll(async () => {
		await dropSchema(TYPMOD_SCHEMA);
		await createSchema(TYPMOD_SCHEMA);
		const pool = await getTestPool();
		await sql`
			CREATE TABLE ${sql.ref(TYPMOD_SCHEMA)}.t (
				id serial PRIMARY KEY, k int4 UNIQUE, vc varchar(3), ch char(2),
				bt bit(3), nm numeric(5,2), ts timestamp(0),
				vb varbit(3), nc nchar(2), label text
			)
		`.execute(pool);
		await sql`
			CREATE TABLE ${sql.ref(TYPMOD_SCHEMA)}.dual (
				id int4 PRIMARY KEY, a numeric(5,2), b numeric(6,3)
			)
		`.execute(pool);
		orm = createOrm({
			schema: typmodDb,
			adapter: createPgAdapter(pool, {
				model: typmodDb.model,
				schemaName: TYPMOD_SCHEMA,
			}),
		});
	});

	beforeEach(async () => {
		const pool = await getTestPool();
		await pool.query(`TRUNCATE ${TYPMOD_SCHEMA}.t`);
	});

	afterAll(async () => {
		await dropSchema(TYPMOD_SCHEMA);
		await closeTestDb();
	});

	it('refuses a value too long for varchar(n), char(n) or bit(n), as values() does', async () => {
		for (const write of ['insert', 'upsert'] as const) {
			for (const [column, value, message] of [
				['vc', 'abcdef', 'value too long for type character varying(3)'],
				['ch', 'abc', 'value too long for type character(2)'],
				['bt', '1011', 'bit string length 4 does not match type bit(3)'],
				// A short bit string is refused too, not padded.
				['bt', '10', 'bit string length 2 does not match type bit(3)'],
				['vb', '1011', 'bit string too long for type bit varying(3)'],
				['nc', 'abc', 'value too long for type character(2)'],
			] as const) {
				await expect(writes[write](column, value)).rejects.toThrow(message);
				// values() refuses the same row with the same message.
				await expect(
					orm
						.insert('t')
						.values({ k: 1, [column]: value })
						.execute(),
				).rejects.toThrow(message);
				expect(await stored()).toEqual([]);
			}
		}
	});

	it('stores values the column holds, and rounds numeric(p,s) and timestamp(p), as a single-row insert does', async () => {
		for (const write of ['insert', 'upsert'] as const) {
			for (const [column, value, expected] of [
				// Full-width values, a short char padded by the column.
				['vc', 'abc', 'abc'],
				['ch', 'ab', 'ab'],
				['ch', 'a', 'a '],
				['nc', 'ab', 'ab'],
				['nc', 'a', 'a '],
				['bt', '101', '101'],
				// A shorter varbit is stored as given; excess trailing spaces are
				// dropped by the assignment.
				['vb', '10', '10'],
				['vc', 'abc  ', 'abc'],
				['ch', 'ab  ', 'ab'],
				['nm', '123.456', '123.46'],
				['ts', '2024-01-01 10:00:00.789', '2024-01-01 10:00:01'],
			] as const) {
				const row = (rows: Record<string, unknown>[]) =>
					rows.map((stored) => [stored.k, stored[column]]);
				await writes[write](column, value);
				const fromBatch = row(await stored());
				await orm
					.insert('t')
					.values({ k: 1, [column]: value })
					.execute();
				const fromValues = row(await stored());
				expect([fromBatch, fromValues]).toEqual([
					[[1, expected]],
					[[1, expected]],
				]);
			}
		}
	});

	it('returns the values the column stored, as values() does', async () => {
		for (const write of [
			() =>
				orm
					.insert('t')
					.from(batch('vc', 'abc  '))
					.returning(['k', 'vc'])
					.execute(),
			() =>
				orm
					.upsert('t')
					.from(batch('vc', 'abc  '))
					.onConflict(['k'])
					.doNothing()
					.returning(['k', 'vc'])
					.execute(),
		]) {
			expect(await write()).toEqual([{ k: 1, vc: 'abc' }]);
			await stored();
		}
		// On a conflict: doUpdate writes and returns the stored value,
		// doNothing returns nothing and keeps the row.
		const pool = await getTestPool();
		for (const [action, returned, kept] of [
			['doUpdate', [{ k: 1, vc: 'abc' }], 'abc'],
			['doNothing', [], 'old'],
		] as const) {
			await pool.query(
				`INSERT INTO ${TYPMOD_SCHEMA}.t (k, vc) VALUES (1, 'old')`,
			);
			expect(
				await orm
					.upsert('t')
					.from(batch('vc', 'abc  '))
					.onConflict(['k'])
					[action]()
					.returning(['k', 'vc'])
					.execute(),
			).toEqual(returned);
			expect(
				(await stored()).map((row: Record<string, unknown>) => [row.k, row.vc]),
			).toEqual([[1, kept]]);
		}
	});

	it('keeps the declared semantics for a where() on the batch', async () => {
		// The filter reads the declared value: bpchar equality ignores trailing
		// spaces, an unpadded 'a' does not match like 'a_', a varchar keeps its
		// excess space, and numeric(5,2) is compared rounded.
		for (const [column, value, condition, expected] of [
			['ch', 'a ', eq('ch', 'a'), ['a ']],
			['ch', 'a', like('ch', 'a_'), []],
			['vc', 'abc ', eq('vc', 'abc'), []],
			['nm', '123.456', eq('nm', '123.46'), ['123.46']],
		] as const) {
			for (const write of [
				() =>
					orm.insert('t').from(batch(column, value)).where(condition).execute(),
				() =>
					orm
						.upsert('t')
						.from(batch(column, value))
						.where(condition)
						.onConflict(['k'])
						.doNothing()
						.execute(),
			]) {
				await write();
				expect(
					(await stored()).map((row: Record<string, unknown>) => row[column]),
				).toEqual(expected);
			}
		}
	});

	it('refuses a too-long value that a where() selects', async () => {
		for (const [column, value, condition, message] of [
			[
				'vc',
				'abcdef',
				eq('vc', 'abcdef'),
				'value too long for type character varying(3)',
			],
			[
				'bt',
				'10',
				eq('bt', '10'),
				'bit string length 2 does not match type bit(3)',
			],
			// The declared precision is evaluated for the filter itself.
			['nm', '1000.00', eq('nm', '0'), 'numeric field overflow'],
		] as const) {
			for (const write of [
				() =>
					orm.insert('t').from(batch(column, value)).where(condition).execute(),
				() =>
					orm
						.upsert('t')
						.from(batch(column, value))
						.where(condition)
						.onConflict(['k'])
						.doNothing()
						.execute(),
			])
				await expect(write()).rejects.toThrow(message);
		}
		expect(await stored()).toEqual([]);
	});

	const numericOverflow = {
		code: '22003',
		message: 'numeric field overflow',
		detail:
			'A field with precision 5, scale 2 must round to an absolute value less than 10^3.',
	};

	async function withRecordedTypmodSession(
		setting: 'on' | 'off',
		plan: 'force_generic_plan' | 'force_custom_plan',
		run: (
			session: ReturnType<typeof typmodOrm>,
			client: PoolClient,
			names: () => (string | undefined)[],
		) => Promise<void>,
	) {
		const pool = new Pool({
			connectionString: process.env.DATABASE_URL,
			options: `-c array_nulls=${setting} -c plan_cache_mode=${plan}`,
			max: 1,
		});
		try {
			const client = await pool.connect();
			try {
				const query = vi.spyOn(client, 'query');
				await run(typmodOrm(client), client, () =>
					statementCalls(query.mock.calls).flatMap(([input]) => {
						const request = input as { text?: string; name?: string } | string;
						if (typeof request === 'string') {
							return request.startsWith('INSERT INTO ') ? [undefined] : [];
						}
						return request.text?.startsWith('INSERT INTO ')
							? [request.name]
							: [];
					}),
				);
			} finally {
				client.release();
			}
		} finally {
			await pool.end();
		}
	}

	function typmodOrm(client: PoolClient) {
		return createOrm({
			schema: typmodDb,
			adapter: createPgAdapter(client, {
				model: typmodDb.model,
				schemaName: TYPMOD_SCHEMA,
				borrowedClient: true,
				preparedStatements: true,
			}),
		});
	}

	it.each([
		['off', 'force_generic_plan'],
		['off', 'force_custom_plan'],
		['on', 'force_generic_plan'],
		['on', 'force_custom_plan'],
	] as const)(
		'reports the first failure with array_nulls=%s and %s',
		async (setting, plan) => {
			await withRecordedTypmodSession(
				setting,
				plan,
				async (session, client, names) => {
					const write = session
						.insert('t')
						.from(
							session.batchValues(
								[[1], [null], ['1000.00']],
								['k', 'label', 'nm'],
								['int4', 'text', 'numeric(5,2)'],
							),
						)
						.where(eq('nm', '0'));
					const expected =
						setting === 'off' && plan === 'force_generic_plan'
							? {
									code: '22P02',
									message:
										'invalid input syntax for type integer: "insert into insert_from_batch_typmod_e2e.t: SQL NULL cells were bound as text; array_nulls must be on; array length 1"',
								}
							: numericOverflow;
					await expect(write.execute()).rejects.toMatchObject(expected);
					await expect(write.execute()).rejects.toMatchObject(expected);
					expect(names()).toEqual([undefined, expect.stringMatching(/\S/)]);
					expect((await client.query('SHOW array_nulls')).rows).toEqual([
						{ array_nulls: setting },
					]);
					expect((await client.query('SHOW plan_cache_mode')).rows).toEqual([
						{ plan_cache_mode: plan },
					]);
					expect(
						(await client.query(`SELECT k FROM ${TYPMOD_SCHEMA}.t`)).rows,
					).toEqual([]);
				},
			);
		},
	);

	it('keeps the first numeric type modifier error when another array holds a SQL NULL', async () => {
		await withRecordedTypmodSession(
			'on',
			'force_generic_plan',
			async (session, client, names) => {
				const write = session.insert('dual').from(
					session.batchValues(
						[
							[1, 2],
							['1000.00', '0'],
							[null, '1000.000'],
						],
						['id', 'a', 'b'],
						['int4', 'numeric(5,2)', 'numeric(6,3)'],
					),
				);
				await expect(write.execute()).rejects.toMatchObject(numericOverflow);
				await expect(write.execute()).rejects.toMatchObject(numericOverflow);
				expect(names()).toEqual([undefined, expect.stringMatching(/\S/)]);
				expect(
					(await client.query(`SELECT id FROM ${TYPMOD_SCHEMA}.dual`)).rows,
				).toEqual([]);
			},
		);
	});

	it('refuses a batch whose second row is too long, and writes the first when a where() leaves the second out', async () => {
		const twoRows = () =>
			orm.batchValues(
				[
					[1, 2],
					['ab', 'abcdef'],
				],
				['k', 'vc'],
				['int4', 'varchar'],
			);
		const upsert = () =>
			orm.upsert('t').from(twoRows()).onConflict(['k']).doNothing();
		await expect(orm.insert('t').from(twoRows()).execute()).rejects.toThrow(
			'value too long for type character varying(3)',
		);
		await expect(upsert().execute()).rejects.toThrow(
			'value too long for type character varying(3)',
		);
		expect(await stored()).toEqual([]);
		for (const write of [
			() => orm.insert('t').from(twoRows()).where(eq('k', 1)).execute(),
			() =>
				orm
					.upsert('t')
					.from(twoRows())
					.where(eq('k', 1))
					.onConflict(['k'])
					.doNothing()
					.execute(),
		]) {
			await write();
			expect(
				(await stored()).map((row: Record<string, unknown>) => [row.k, row.vc]),
			).toEqual([[1, 'ab']]);
		}
	});

	it('refuses a too-long value declared with a pg_catalog-qualified type', async () => {
		const qualified = () =>
			orm.batchValues(
				[[1], ['abcdef']],
				['k', 'vc'],
				['int4', 'pg_catalog.varchar'],
			);
		await expect(orm.insert('t').from(qualified()).execute()).rejects.toThrow(
			'value too long for type character varying(3)',
		);
		await expect(
			orm.upsert('t').from(qualified()).onConflict(['k']).doNothing().execute(),
		).rejects.toThrow('value too long for type character varying(3)');
		expect(await stored()).toEqual([]);
	});

	it('refuses a too-long value on an upsert whose row conflicts, whether it updates or skips', async () => {
		const pool = await getTestPool();
		for (const action of ['doUpdate', 'doNothing'] as const) {
			await pool.query(
				`INSERT INTO ${TYPMOD_SCHEMA}.t (k, vc) VALUES (1, 'old')`,
			);
			await expect(
				orm
					.upsert('t')
					.from(batch('vc', 'abcdef'))
					.onConflict(['k'])
					[action]()
					.execute(),
			).rejects.toThrow('value too long for type character varying(3)');
			expect(
				(await stored()).map((row: Record<string, unknown>) => [row.k, row.vc]),
			).toEqual([[1, 'old']]);
		}
	});

	it('filters on the declared value: like matches a two-character value, not an unpadded one', async () => {
		await orm
			.insert('t')
			.from(
				orm.batchValues(
					[
						[1, 2],
						['ab', 'a'],
					],
					['k', 'ch'],
					['int4', 'bpchar'],
				),
			)
			.where(like('ch', 'a_'))
			.execute();
		expect(
			(await stored()).map((row: Record<string, unknown>) => [row.k, row.ch]),
		).toEqual([[1, 'ab']]);
	});

	it('decodes every cell before the filter: an invalid cell fails a row the filter leaves out', async () => {
		const bits = (second: string) =>
			orm.batchValues(
				[
					[1, 2],
					['101', second],
				],
				['k', 'bt'],
				['int4', 'pg_catalog.bit'],
			);
		await expect(
			orm.insert('t').from(bits('102')).where(eq('k', 1)).execute(),
		).rejects.toThrow('"2" is not a valid binary digit');
		expect(await stored()).toEqual([]);
		await orm.insert('t').from(bits('100')).where(eq('k', 1)).execute();
		expect(
			(await stored()).map((row: Record<string, unknown>) => [row.k, row.bt]),
		).toEqual([[1, '101']]);
	});

	it('runs a filter subquery against the table as it was before the statement', async () => {
		// The filter excludes a value already in the table ('yy'); the two 'zz'
		// rows pass it, neither seeing the other inserted by the same statement.
		const pool = await getTestPool();
		await pool.query(`INSERT INTO ${TYPMOD_SCHEMA}.t (k, vc) VALUES (9, 'yy')`);
		await orm
			.insert('t')
			.from(
				orm.batchValues(
					[
						[1, 2, 3],
						['yy', 'zz', 'zz'],
					],
					['k', 'vc'],
					['int4', 'varchar'],
				),
			)
			.where(
				not(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 't',
							where: eq('vc', outerRef('batch.vc')),
						}),
					),
				),
			)
			.execute();
		expect(
			(await stored()).map((row: Record<string, unknown>) => [row.k, row.vc]),
		).toEqual([
			[2, 'zz'],
			[3, 'zz'],
			[9, 'yy'],
		]);
	});

	it('refuses two batch rows that would both update one existing row', async () => {
		const pool = await getTestPool();
		await pool.query(
			`INSERT INTO ${TYPMOD_SCHEMA}.t (k, vc) VALUES (1, 'old')`,
		);
		await expect(
			orm
				.upsert('t')
				.from(
					orm.batchValues(
						[
							[1, 1],
							['a', 'b'],
						],
						['k', 'vc'],
						['int4', 'varchar'],
					),
				)
				.onConflict(['k'])
				.doUpdate()
				.execute(),
		).rejects.toThrow(
			'ON CONFLICT DO UPDATE command cannot affect row a second time',
		);
		expect(
			(await stored()).map((row: Record<string, unknown>) => [row.k, row.vc]),
		).toEqual([[1, 'old']]);
		// On an empty table the first row inserts the key, and the second fails
		// whatever the doUpdate condition.
		await expect(
			orm
				.upsert('t')
				.from(
					orm.batchValues(
						[
							[1, 1],
							['a', 'b'],
						],
						['k', 'vc'],
						['int4', 'varchar'],
					),
				)
				.onConflict(['k'])
				.doUpdate({ vc: 'yes' }, eq('vc', 'no'))
				.execute(),
		).rejects.toThrow(
			'ON CONFLICT DO UPDATE command cannot affect row a second time',
		);
		expect(await stored()).toEqual([]);
	});

	it('refuses a declared length by name before anything is sent', async () => {
		const declared = () =>
			orm.batchValues([[1], ['abcdef']], ['k', 'vc'], ['int4', 'varchar(3)']);
		await expect(orm.insert('t').from(declared()).execute()).rejects.toThrow(
			"the batch column 'vc' is declared varchar(3), whose length would shorten a value before t.vc receives it; declare it pg_catalog.varchar to pass the value whole",
		);
		expect(await stored()).toEqual([]);
	});

	it('keeps the declared cast on a batch read', async () => {
		const rows = await orm
			.from(
				orm.batchValues(
					[['abcdef'], ['abc'], ['1011']],
					['vc', 'ch', 'bt'],
					['varchar(3)', 'char(2)', 'bit(3)'],
				),
			)
			.all();
		// The declared casts apply as written on a read.
		expect(rows).toEqual([{ vc: 'abc', ch: 'ab', bt: '101' }]);
		const timed = await orm
			.from(
				orm.batchValues(
					[['2024-01-01 10:00:00.789']],
					['ts'],
					['timestamp(0)'],
				),
			)
			.all();
		// timestamp(0) rounds .789 up to the next second.
		expect(timed).toEqual([{ ts: new Date(2024, 0, 1, 10, 0, 1, 0) }]);
	});
});
