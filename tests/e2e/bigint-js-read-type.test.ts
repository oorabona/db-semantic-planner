import {
	aggOrderBy,
	array,
	arrayAgg,
	avg,
	batchValues,
	boolFn,
	caseWhen,
	cast,
	coalesce,
	count as countRows,
	createHookManager,
	createOrm,
	distinct,
	eq,
	exprRef,
	fn,
	gt,
	gte,
	InvalidOperationError,
	inArray,
	literal,
	max,
	min,
	op,
	param,
	type QueryHookContext,
	ref,
	rowNumber,
	schema,
	star,
	subquery,
	sum,
	wCount,
} from '@dbsp/core';
import { observeCompileCache } from '@dbsp/core/internal';
import { compile as compileNql } from '@dbsp/nql';
import type {
	CompiledNqlQuery,
	CompiledQuery,
	CompileOptions,
	PlanReport,
	SetOperationIntent,
} from '@dbsp/types';
import {
	compiledQueryFromProjection,
	rebuildCompiledQuery,
} from '@dbsp/types/adapter-sdk';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	createPgAdapter,
	PgAdapter,
} from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import { encodeResultProjection } from '../../packages/adapter-pgsql/src/result-projection.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestAdapter,
	getTestPool,
	sql,
} from './testkit/index.js';

const SCHEMA = 'bigint_js_read_type_e2e';
const WRITTEN_BIGINT = 9_007_199_254_740_993n;
const OVERFLOW_NUMBER = 9_007_199_254_740_992n;

function submittedQueryText(input: unknown): string | undefined {
	if (typeof input === 'string') return input;
	if (
		typeof input === 'object' &&
		input !== null &&
		'text' in input &&
		typeof input.text === 'string'
	)
		return input.text;
	return undefined;
}

function submittedRowMode(input: unknown): unknown {
	if (input instanceof pg.Query)
		return (input as pg.Query & { _rowMode?: unknown })._rowMode;
	return input && typeof input === 'object' && 'rowMode' in input
		? input.rowMode
		: undefined;
}

function observeSubmittedQueries(pool: pg.Pool) {
	const calls: unknown[][] = [];
	const originalQueries = new Map<pg.PoolClient, pg.PoolClient['query']>();
	const onAcquire = (client: pg.PoolClient) => {
		if (originalQueries.has(client)) return;
		const original = client.query;
		originalQueries.set(client, original);
		client.query = ((...args: unknown[]) => {
			calls.push(args);
			return Reflect.apply(original, client, args);
		}) as typeof client.query;
	};
	pool.on('acquire', onAcquire);
	return {
		calls,
		clear: () => {
			calls.length = 0;
		},
		stop: () => {
			pool.off('acquire', onAcquire);
			for (const [client, original] of originalQueries) client.query = original;
		},
	};
}

const bigintReadSchema = schema({
	accounts: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	readings: {
		id: { type: 'integer', primaryKey: true },
		accountId: ref('accounts', { inverse: 'readings' }),
		observedAt: { type: 'bigint', js: 'bigint' },
		safeMetric: { type: 'bigint', js: 'number' },
	},
});

it('carries a joined composite type through a flat NQL binding (#1412)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TYPE pg_temp.probe_pair AS (k int4, value text);
			CREATE TEMP TABLE users (id integer PRIMARY KEY);
			CREATE TEMP TABLE posts (
				id integer PRIMARY KEY,
				"authorId" integer REFERENCES users,
				pair pg_temp.probe_pair
			);
			INSERT INTO users VALUES (1), (2);
			INSERT INTO posts VALUES (101, 1, '(1,hi)'), (102, 2, '(2,lo)');
		`);
		const definition = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author', inverse: 'posts' }),
				pair: {
					type: 'text',
					dbType: 'pg_temp.probe_pair',
					dbTypeKind: 'composite',
				},
			},
		});
		const orm = createOrm({
			schema: definition,
			adapter: createPgAdapter(client, {
				borrowedClient: true,
			}),
		});
		const read = orm.nql`users | select id, posts.pair as pairs | flat | bind p
p | where pairs = ${'(1,hi)'} | select id`;
		const dumped = read.dump();
		if (!('params' in dumped)) throw new Error('Expected a read dump');
		const { sql: compiledSql, params } = dumped;
		expect({ sql: compiledSql, params }).toStrictEqual({
			sql: 'WITH p AS (SELECT users.id, posts.pair AS pairs FROM users LEFT JOIN posts AS posts ON users.id = posts."authorId") SELECT p.id FROM p WHERE p.pairs = CAST($1 AS pg_temp.probe_pair)',
			params: ['(1,hi)'],
		});
		await expect(read.all()).resolves.toStrictEqual([{ id: 1 }]);
	} finally {
		await client.query(
			'DROP TABLE IF EXISTS pg_temp.posts, pg_temp.users; DROP TYPE IF EXISTS pg_temp.probe_pair',
		);
		client.release();
	}
});

async function createFixtures(): Promise<void> {
	const pool = await getTestPool();
	await sql`
		CREATE TABLE ${sql.ref(SCHEMA)}.accounts (
			id integer PRIMARY KEY,
			name text NOT NULL
		)
	`.execute(pool);
	await sql`
		CREATE TABLE ${sql.ref(SCHEMA)}.readings (
			id integer PRIMARY KEY,
			account_id integer NOT NULL REFERENCES ${sql.ref(SCHEMA)}.accounts(id),
			observed_at bigint NOT NULL,
			safe_metric bigint NOT NULL
		)
	`.execute(pool);
	await sql`
		INSERT INTO ${sql.ref(SCHEMA)}.accounts (id, name)
		VALUES (${1}, ${'primary'}), (${2}, ${'overflow-holder'})
	`.execute(pool);
	// reading 1 is account 1's only reading: safe_metric fits in a JS number, so the
	// success round-trip (which includes ALL of account 1's readings) never hits an
	// overflow. The overflow reading 2 lives under account 2 so the include cannot pull
	// it; the separate overflow test selects it directly by id.
	await sql`
		INSERT INTO ${sql.ref(SCHEMA)}.readings
			(id, account_id, observed_at, safe_metric)
		VALUES
			(${1}, ${1}, ${WRITTEN_BIGINT.toString()}, ${42}),
			(${2}, ${2}, ${WRITTEN_BIGINT.toString()}, ${OVERFLOW_NUMBER.toString()})
	`.execute(pool);
}

it('converts a dotted CTE output and a column of a table joined under the name of a CTE', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TEMP TABLE items (id integer PRIMARY KEY, total bigint);
			CREATE TEMP TABLE notes (id integer PRIMARY KEY, body text);
			CREATE TEMP TABLE prices (id integer PRIMARY KEY, total bigint);
			INSERT INTO items VALUES (1, 9007199254740993);
			INSERT INTO prices VALUES (1, 5);
			INSERT INTO notes VALUES (1, 'n');
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const orm = createOrm({
			schema: schema({
				// Not the read type of an undeclared bigint.
				items: { id, total: { type: 'bigint', js: 'string' } },
				prices: { id, total: { type: 'bigint', js: 'number' } },
				notes: { id, body: 'text' },
			}),
			adapter: createPgAdapter(client, { borrowedClient: true }),
		});
		const dotted = (query: (db: any) => any) =>
			orm
				.withCte('e')
				.as(
					orm
						.select('items')
						.columns(['id', exprRef('total').as('category.total')]),
				)
				.query(query)
				.all();
		for (const query of [
			(db: any) => db.select('e'),
			(db: any) =>
				db.select('e').join('prices', {
					as: 'category',
					on: eq('e.id', exprRef('category.id')),
				}),
		])
			await expect(
				dotted((db) => query(db).columns([]).coalesce(['category.total'], 'v')),
			).resolves.toStrictEqual([{ v: '9007199254740993' }]);
		await expect(
			orm
				.withCte('e')
				.as(
					orm
						.select('items')
						.columns(['id', exprRef('total').as('category.total')]),
				)
				.query((db) =>
					db
						.select('notes')
						.join('e', { on: eq('notes.id', exprRef('e.id')) })
						.columns([exprRef('e.category.total').as('v')]),
				)
				.all(),
		).resolves.toStrictEqual([{ v: '9007199254740993' }]);
		await expect(
			orm
				.withCte('i')
				.as(orm.select('notes').columns(['id', exprRef('body').as('total')]))
				.query((db) =>
					db
						.select('notes')
						.join('items', { as: 'i', on: eq('notes.id', exprRef('i.id')) })
						.columns([exprRef('i.total').as('v')]),
				)
				.all(),
		).resolves.toStrictEqual([{ v: '9007199254740993' }]);
	} finally {
		client.release(true);
	}
});

describe('#310 bigint js read type e2e', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);
		await createFixtures();
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	it('reads time as text and a foreign key as its target column (#1834)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.slots (
				id integer PRIMARY KEY,
				day date NOT NULL UNIQUE,
				open boolean NOT NULL UNIQUE,
				starts time NOT NULL UNIQUE,
				details jsonb NOT NULL UNIQUE
			);
			CREATE TABLE ${SCHEMA}.shifts (
				id integer PRIMARY KEY,
				ends_at time NOT NULL,
				day date NOT NULL REFERENCES ${SCHEMA}.slots (day),
				open boolean NOT NULL REFERENCES ${SCHEMA}.slots (open),
				starts time NOT NULL REFERENCES ${SCHEMA}.slots (starts),
				details jsonb NOT NULL REFERENCES ${SCHEMA}.slots (details)
			);
		`);
		const db = schema({
			slots: {
				id: 'integer',
				day: { type: 'date', unique: true },
				open: { type: 'boolean', unique: true },
				starts: { type: 'time', unique: true },
				details: { type: 'jsonb', unique: true },
			},
			shifts: {
				id: 'integer',
				endsAt: 'time',
				day: ref('slots', {
					references: ['day'],
					as: 'byDay',
					inverse: 'days',
				}),
				open: ref('slots', {
					references: ['open'],
					as: 'byOpen',
					inverse: 'opens',
				}),
				starts: ref('slots', {
					references: ['starts'],
					as: 'byStart',
					inverse: 'starting',
				}),
				details: ref('slots', {
					references: ['details'],
					as: 'byDetails',
					inverse: 'detailed',
				}),
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const slot = {
			day: '2026-01-02',
			open: true,
			starts: '12:34:56',
			details: { a: 1 },
		};
		await pool.query(
			`INSERT INTO ${SCHEMA}.slots VALUES (1, $1, $2, $3, $4)`,
			Object.values(slot),
		);
		await orm
			.insert('shifts')
			.values({
				id: 1,
				endsAt: '18:00:41',
				...slot,
				open: 'true',
				details: '{"a":1}',
			})
			.execute();
		const rows: readonly {
			id: number;
			endsAt: string;
			day: Date;
			open: boolean;
			starts: string;
		}[] = await orm.select('shifts').all();
		expect(rows).toEqual([
			{
				id: 1,
				endsAt: '18:00:41',
				day: new Date(2026, 0, 2),
				open: true,
				starts: '12:34:56',
				details: { a: 1 },
			},
		]);
		const { shifts } = orm.tables;
		const on = (day: string) =>
			orm.select('shifts').where(eq(shifts.day, day)).all();
		await expect(on('2026-01-02')).resolves.toEqual(rows);
		await expect(on('2026-01-03')).resolves.toEqual([]);
	});

	it('reads an infinite date as a number (#1834)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.validity (id integer PRIMARY KEY, day date, at timestamptz);
			INSERT INTO ${SCHEMA}.validity VALUES
				(1, 'infinity', '-infinity'), (2, '-infinity', 'infinity');
		`);
		const db = schema({
			validity: { id: 'integer', day: 'date', at: 'timestamp' },
		});
		const orm = createOrm({
			schema: db,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		await expect(orm.select('validity').orderBy('id').all()).resolves.toEqual([
			{ id: 1, day: Infinity, at: -Infinity },
			{ id: 2, day: -Infinity, at: Infinity },
		]);
	});

	it('reads a declared bigint as bigint without a js option (#350)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.default_bigint_samples (
				id integer PRIMARY KEY, short_form bigint, long_form bigint, simple bigint NOT NULL
			);
			INSERT INTO ${SCHEMA}.default_bigint_samples VALUES
				(1, -9223372036854775808, 9223372036854775807, 9007199254740993),
				(2, NULL, NULL, 42);
		`);
		try {
			const definition = schema({
				default_bigint_samples: {
					id: { type: 'integer', primaryKey: true },
					shortForm: { type: 'bigint', nullable: true },
					longForm: { type: 'bigint', nullable: true },
					simple: 'bigint',
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, {
					dbCasing: 'snake_case',
					schemaName: SCHEMA,
				}),
			});
			await expect(
				orm
					.select('default_bigint_samples')
					.orderBy('id')
					.columns(['shortForm', 'longForm', 'simple'])
					.all(),
			).resolves.toStrictEqual([
				{
					shortForm: -9223372036854775808n,
					longForm: 9223372036854775807n,
					simple: 9007199254740993n,
				},
				{ shortForm: null, longForm: null, simple: 42n },
			]);
			const counted = orm.select('default_bigint_samples').count({ as: 'n' });
			const rows: { readonly n: bigint }[] = await counted.all();
			expect(rows).toStrictEqual([{ n: 2n }]);
			const streamed: unknown[] = [];
			for await (const row of counted.stream({ chunkSize: 1 }))
				streamed.push(row);
			expect(streamed).toStrictEqual([{ n: 2n }]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.default_bigint_samples`);
		}
	});

	it('protects a default bigint before JSON include hydration (#350)', async () => {
		const definition = schema({
			accounts: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			readings: {
				id: { type: 'integer', primaryKey: true },
				accountId: ref('accounts', { inverse: 'readings' }),
				observedAt: 'bigint',
				safeMetric: 'bigint',
			},
		});
		const orm = createOrm({
			schema: definition,
			adapter: createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
				schemaName: SCHEMA,
			}),
		});
		const included = orm
			.select('accounts')
			.where(eq('id', 1))
			.include('readings')
			.columns(['id']);
		await expect(included.execute()).resolves.toStrictEqual([
			{
				id: 1,
				readings: [
					{
						id: 1,
						accountId: 1,
						observedAt: 9007199254740993n,
						safeMetric: 42n,
					},
				],
			},
		]);
		const streamed = [];
		for await (const row of included.stream({ chunkSize: 1 }))
			streamed.push(row);
		expect(streamed).toStrictEqual([
			{
				id: 1,
				readings_json: [
					{
						id: 1,
						accountId: 1,
						observedAt: 9007199254740993n,
						safeMetric: 42n,
					},
				],
			},
		]);
		await expect(
			orm.nql`accounts | where id = 1 | select id, readings.* | flat`.all(),
		).resolves.toStrictEqual([
			{
				id: 1,
				'readings.id': 1,
				'readings.accountId': 1,
				'readings.observedAt': 9007199254740993n,
				'readings.safeMetric': 42n,
			},
		]);
	});

	it('protects exact decimal text in JSON, flat and streamed includes (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.decimal_readings (
				id integer PRIMARY KEY,
				account_id integer NOT NULL REFERENCES ${SCHEMA}.accounts(id),
				amount numeric NOT NULL,
				exact_number numeric NOT NULL
			);
			INSERT INTO ${SCHEMA}.decimal_readings VALUES
				(1, 1, 9007199254740993.125, 0.125),
				(2, 2, 0.1, 0.1);
		`);
		try {
			const definition = schema({
				accounts: { id: { type: 'integer', primaryKey: true }, name: 'string' },
				decimalReadings: {
					id: { type: 'integer', primaryKey: true },
					accountId: ref('accounts', { inverse: 'decimalReadings' }),
					amount: 'decimal',
					exactNumber: { type: 'decimal', js: 'number' },
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, {
					dbCasing: 'snake_case',
					schemaName: SCHEMA,
				}),
			});
			const included = orm
				.select('accounts')
				.where(eq('id', 1))
				.include('decimalReadings')
				.columns(['id']);
			await expect(included.all()).resolves.toStrictEqual([
				{
					id: 1,
					decimalReadings: [
						{
							id: 1,
							accountId: 1,
							amount: '9007199254740993.125',
							exactNumber: 0.125,
						},
					],
				},
			]);
			const streamed = [];
			for await (const row of included.stream({ chunkSize: 1 }))
				streamed.push(row);
			expect(streamed).toStrictEqual([
				{
					id: 1,
					decimalReadings_json: [
						{
							id: 1,
							accountId: 1,
							amount: '9007199254740993.125',
							exactNumber: 0.125,
						},
					],
				},
			]);
			await expect(
				orm.nql`accounts | where id = 1 | select id, decimalReadings.* | flat`.all(),
			).resolves.toStrictEqual([
				{
					id: 1,
					'decimalReadings.id': 1,
					'decimalReadings.accountId': 1,
					'decimalReadings.amount': '9007199254740993.125',
					'decimalReadings.exactNumber': 0.125,
				},
			]);
			await expect(
				orm
					.select('accounts')
					.where(eq('id', 2))
					.include('decimalReadings')
					.columns(['id'])
					.all(),
			).rejects.toThrow(RangeError);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.decimal_readings`);
		}
	});

	it('protects default decimal text in recursive relation includes (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.decimal_nodes (
				id integer PRIMARY KEY,
				parent_id integer REFERENCES ${SCHEMA}.decimal_nodes(id),
				amount numeric NOT NULL
			);
			INSERT INTO ${SCHEMA}.decimal_nodes VALUES
				(1, NULL, 0.125), (2, 1, 9007199254740993.125);
		`);
		try {
			const definition = schema({
				decimal_nodes: {
					id: { type: 'integer', primaryKey: true },
					parentId: ref('decimal_nodes', {
						nullable: true,
						roles: { parent: 'parent', children: 'children' },
					}),
					amount: 'decimal',
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, {
					dbCasing: 'snake_case',
					schemaName: SCHEMA,
				}),
			});
			await expect(
				orm
					.select('decimal_nodes')
					.where(eq('id', 1))
					.include('children', { recursive: true, direction: 'descendants' })
					.all(),
			).resolves.toStrictEqual([
				{
					id: 1,
					parentId: null,
					amount: '0.125',
					children: [
						{
							id: 1,
							parentId: null,
							amount: '0.125',
							children: [
								{
									id: 2,
									parentId: 1,
									amount: '9007199254740993.125',
									children: [],
								},
							],
						},
					],
				},
			]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.decimal_nodes`);
		}
	});

	it('carries a default bigint through NQL and a named CTE (#350)', async () => {
		const definition = schema({
			readings: {
				id: { type: 'integer', primaryKey: true },
				observedAt: 'bigint',
			},
		});
		const orm = createOrm({
			schema: definition,
			adapter: createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
				schemaName: SCHEMA,
			}),
		});
		await expect(
			orm.nql`readings | where id = 1 | select observedAt | bind saved
saved | select observedAt`.all(),
		).resolves.toStrictEqual([{ observedAt: 9007199254740993n }]);
		const cte = orm
			.withCte('saved')
			.as(orm.select('readings').where(eq('id', 1)).columns(['observedAt']))
			.query((q) => q.select('saved').columns(['observedAt']));
		await expect(cte.all()).resolves.toStrictEqual([
			{ observedAt: 9007199254740993n },
		]);
		await expect(
			orm.nql`update readings set id = ${1} where id = ${1} | select observedAt | bind changed
changed | select observedAt`.all(),
		).resolves.toStrictEqual([{ observedAt: 9007199254740993n }]);
	});

	it('retains the declared decimal mode after a materialized NQL write (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${SCHEMA}.nql_decimal_binding (id integer PRIMARY KEY, amount numeric(12,4)); INSERT INTO ${SCHEMA}.nql_decimal_binding VALUES (1, 0.125)`,
		);
		try {
			const definition = schema({
				nql_decimal_binding: {
					id: { type: 'integer', primaryKey: true },
					amount: { type: 'decimal', dbType: 'numeric(12,4)', js: 'number' },
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});
			await expect(
				orm.nql`update nql_decimal_binding set id = ${1} where id = ${1} | select amount | bind changed
changed | select amount`.all(),
			).resolves.toStrictEqual([{ amount: 0.125 }]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.nql_decimal_binding`);
		}
	});

	it('keeps an explicit bigint conversion across an NQL union (#350)', async () => {
		const orm = createOrm({
			schema: bigintReadSchema,
			adapter: createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
				schemaName: SCHEMA,
			}),
		});
		await expect(
			orm.nql`readings | where id = ${1} | select observedAt | bind saved
saved | select observedAt | union all (readings | where id = ${2} | select observedAt)`.all(),
		).resolves.toStrictEqual([
			{ observedAt: WRITTEN_BIGINT },
			{ observedAt: WRITTEN_BIGINT },
		]);
	});

	it('uses each reference declaration for exact and floating reads (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.decimal_parent (id real PRIMARY KEY);
			CREATE TABLE ${SCHEMA}.decimal_child (
				id integer PRIMARY KEY,
				parent_id numeric REFERENCES ${SCHEMA}.decimal_parent(id)
			);
			INSERT INTO ${SCHEMA}.decimal_parent VALUES (1.5);
			INSERT INTO ${SCHEMA}.decimal_child VALUES (1, 1.5);
		`);
		try {
			const definition = schema({
				decimal_parent: {
					id: { type: 'decimal', dbType: 'real', primaryKey: true },
				},
				decimal_child: {
					id: { type: 'integer', primaryKey: true },
					parentId: ref('decimal_parent', { type: 'decimal', as: 'parent' }),
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, {
					dbCasing: 'snake_case',
					schemaName: SCHEMA,
				}),
			});
			await expect(
				orm.select('decimal_parent').columns(['id']).all(),
			).resolves.toStrictEqual([{ id: 1.5 }]);
			await expect(
				orm.select('decimal_child').columns(['parentId']).all(),
			).resolves.toStrictEqual([{ parentId: '1.5' }]);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.decimal_child, ${SCHEMA}.decimal_parent`,
			);
		}
	});

	it('reads an implicit bigint reference through a second reference (#350)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.implicit_bigint_parents (id bigint PRIMARY KEY);
			CREATE TABLE ${SCHEMA}.implicit_bigint_children (
				id integer PRIMARY KEY,
				parent_id bigint UNIQUE REFERENCES ${SCHEMA}.implicit_bigint_parents(id)
			);
			CREATE TABLE ${SCHEMA}.implicit_bigint_links (
				id integer PRIMARY KEY,
				parent_id bigint REFERENCES ${SCHEMA}.implicit_bigint_children(parent_id)
			);
			INSERT INTO ${SCHEMA}.implicit_bigint_parents VALUES (9007199254740993);
			INSERT INTO ${SCHEMA}.implicit_bigint_children VALUES (1, 9007199254740993);
			INSERT INTO ${SCHEMA}.implicit_bigint_links VALUES (1, 9007199254740993);
		`);
		try {
			const definition = schema({
				implicit_bigint_parents: {
					id: { type: 'bigint', primaryKey: true },
				},
				implicit_bigint_children: {
					id: { type: 'integer', primaryKey: true },
					parentId: ref('implicit_bigint_parents', { unique: true }),
				},
				implicit_bigint_links: {
					id: { type: 'integer', primaryKey: true },
					parentId: ref('implicit_bigint_children', {
						references: ['parentId'],
						as: 'linkedParent',
					}),
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, {
					dbCasing: 'snake_case',
					schemaName: SCHEMA,
				}),
			});
			await expect(
				orm.select('implicit_bigint_links').columns(['parentId']).all(),
			).resolves.toStrictEqual([{ parentId: 9007199254740993n }]);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.implicit_bigint_links, ${SCHEMA}.implicit_bigint_children, ${SCHEMA}.implicit_bigint_parents`,
			);
		}
	});

	it('reads an exact decimal string on text and binary clients (#351)', async () => {
		const pool = await getTestPool();
		const binaryConfig = {
			connectionString: process.env.DATABASE_URL,
			binary: true,
		};
		const binaryPool = new pg.Pool(binaryConfig);
		await pool.query(`
			CREATE TABLE ${SCHEMA}.decimal_samples (
				id integer PRIMARY KEY, amount numeric, blob bytea,
				doc jsonb, created timestamptz, tags integer[]
			);
			INSERT INTO ${SCHEMA}.decimal_samples VALUES
				(1, 99999999999999999999999999.1234567890123456789000,
				 decode('4142', 'hex'), '{"label":"ok"}'::jsonb,
				 '2000-01-01T00:00:00+00'::timestamptz, ARRAY[1, 2]);
		`);
		try {
			const definition = schema({
				decimal_samples: {
					id: { type: 'integer', primaryKey: true },
					amount: 'decimal',
					blob: { type: 'text', dbType: 'bytea' },
					doc: 'jsonb',
					created: 'timestamp',
					tags: { type: 'text', dbType: 'integer[]' },
				},
			});
			for (const client of [pool, binaryPool]) {
				const orm = createOrm({
					schema: definition,
					adapter: createPgAdapter(client, { schemaName: SCHEMA }),
				});
				await expect(
					orm
						.select('decimal_samples')
						.where(eq('id', 1))
						.columns(['amount'])
						.all(),
				).resolves.toStrictEqual([
					{ amount: '99999999999999999999999999.1234567890123456789000' },
				]);
				await expect(
					orm
						.select('decimal_samples')
						.where(eq('id', 1))
						.columns(['amount', 'blob', 'doc', 'created', 'tags'])
						.all(),
				).resolves.toStrictEqual([
					{
						amount: '99999999999999999999999999.1234567890123456789000',
						blob: Buffer.from([65, 66]),
						doc: { label: 'ok' },
						created: new Date('2000-01-01T00:00:00.000Z'),
						tags: [1, 2],
					},
				]);
			}
			const preparedClient = await binaryPool.connect();
			const namedQueries = vi.spyOn(preparedClient, 'query');
			try {
				const preparedOrm = createOrm({
					schema: definition,
					adapter: createPgAdapter(preparedClient, {
						borrowedClient: true,
						preparedStatements: true,
						schemaName: SCHEMA,
					}),
				});
				const preparedRead = preparedOrm
					.select('decimal_samples')
					.where(eq('id', 1))
					.columns(['amount']);
				for (let run = 0; run < 3; run++) {
					await expect(preparedRead.all()).resolves.toStrictEqual([
						{ amount: '99999999999999999999999999.1234567890123456789000' },
					]);
				}
				const submitted = namedQueries.mock.calls
					.map(([query]) => query as unknown)
					.filter(
						(
							query,
						): query is pg.Query & {
							text: string;
							name?: string;
							binary?: boolean;
						} =>
							query instanceof pg.Query &&
							'text' in query &&
							typeof query.text === 'string' &&
							query.text === preparedRead.dump().sql,
					);
				expect(submitted).toHaveLength(3);
				expect(submitted[0]?.name).toBeUndefined();
				expect(submitted[1]?.name).toMatch(/^dbsp_ps_/);
				expect(submitted[2]?.name).toBe(submitted[1]?.name);
				expect(submitted.map((query) => query.binary)).toStrictEqual([
					false,
					false,
					false,
				]);
			} finally {
				namedQueries.mockRestore();
				preparedClient.release();
			}
			const raw = await binaryPool.query({
				text: `SELECT amount, blob, doc FROM ${SCHEMA}.decimal_samples WHERE id = $1`,
				values: [1],
			});
			expect(typeof raw.rows[0]?.amount).toBe('number');
			expect(typeof raw.rows[0]?.blob).toBe('string');
			expect(typeof raw.rows[0]?.doc).toBe('string');
			const parserClient = await pool.connect();
			const originalNumericParser = parserClient.getTypeParser(1700, 'text');
			const originalBigintParser = parserClient.getTypeParser(20, 'text');
			try {
				parserClient.setTypeParser(1700, 'text', Number);
				parserClient.setTypeParser(20, 'text', Number);
				const rawNumeric = await parserClient.query(
					`SELECT amount FROM ${SCHEMA}.decimal_samples WHERE id = 1`,
				);
				expect(typeof rawNumeric.rows[0]?.amount).toBe('number');
				const orm = createOrm({
					schema: definition,
					adapter: createPgAdapter(parserClient, {
						schemaName: SCHEMA,
						borrowedClient: true,
					}),
				});
				await expect(
					orm
						.select('decimal_samples')
						.where(eq('id', 1))
						.columns(['amount'])
						.all(),
				).resolves.toStrictEqual([
					{ amount: '99999999999999999999999999.1234567890123456789000' },
				]);
			} finally {
				parserClient.setTypeParser(1700, 'text', originalNumericParser);
				parserClient.setTypeParser(20, 'text', originalBigintParser);
				parserClient.release();
			}
			const writeOrm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});
			const inserted = await writeOrm
				.insert('decimal_samples')
				.values({ id: 2, amount: 0.125 })
				.returning(['amount'])
				.execute();
			expect(inserted).toStrictEqual([{ amount: '0.125' }]);
			const saved = inserted[0]!.amount;
			await writeOrm
				.modify(writeOrm.tables.decimal_samples)
				.set({ amount: saved })
				.where(eq('id', 2))
				.execute();
			await expect(
				writeOrm
					.select('decimal_samples')
					.where({ amount: 0.125 })
					.columns(['amount'])
					.all(),
			).resolves.toContainEqual({ amount: '0.125' });
			await expect(
				writeOrm
					.from(writeOrm.tables.decimal_samples)
					.where(eq(writeOrm.tables.decimal_samples.amount, saved))
					.columns(['amount'])
					.all(),
			).resolves.toContainEqual({ amount: '0.125' });
			await expect(
				writeOrm
					.into(writeOrm.tables.decimal_samples)
					.values({ id: 3, amount: saved })
					.returning(['amount'])
					.execute(),
			).resolves.toStrictEqual([{ amount: '0.125' }]);
		} finally {
			await binaryPool.end();
			await pool.query(`DROP TABLE ${SCHEMA}.decimal_samples`);
		}
	});

	it('uses the selected pool member text parser and never its numeric one (#351)', async () => {
		const setup = await getTestPool();
		await setup.query(`
			CREATE TABLE ${SCHEMA}.decimal_parser_members (
				id integer PRIMARY KEY, amount numeric, marker text, peer numeric
			);
			INSERT INTO ${SCHEMA}.decimal_parser_members VALUES (1, 0.125, 'peer', 7.5);
		`);
		const members = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 2,
		});
		let first: pg.PoolClient | undefined;
		let second: pg.PoolClient | undefined;
		let heldSecond: pg.PoolClient | undefined;
		try {
			const definition = schema({
				decimal_parser_members: {
					id: { type: 'integer', primaryKey: true },
					amount: 'decimal',
					marker: 'text',
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(members, { schemaName: SCHEMA }),
			});
			const read = () => orm.select('decimal_parser_members').all();
			first = await members.connect();
			second = await members.connect();
			first.setTypeParser(25, 'text', (value) => `A:${value}`);
			second.setTypeParser(25, 'text', (value) => `B:${value}`);
			// `bigint` and `numeric` never go through the connection's parsers.
			first.setTypeParser(1700, 'text', (value) => `A:${value}`);
			second.setTypeParser(1700, 'text', (value) => `B:${value}`);
			second.release();
			second = undefined;
			await expect(read()).resolves.toStrictEqual([
				{ id: 1, amount: '0.125', marker: 'B:peer', peer: '7.5' },
			]);
			heldSecond = await members.connect();
			first.release();
			first = undefined;
			await expect(read()).resolves.toStrictEqual([
				{ id: 1, amount: '0.125', marker: 'A:peer', peer: '7.5' },
			]);
			const onRelease = (_error: Error | undefined, client: pg.PoolClient) => {
				client.setTypeParser(25, 'text', (value) => `later:${value}`);
			};
			members.on('release', onRelease);
			try {
				await expect(read()).resolves.toStrictEqual([
					{ id: 1, amount: '0.125', marker: 'A:peer', peer: '7.5' },
				]);
			} finally {
				members.off('release', onRelease);
			}
			const selected = await members.connect();
			selected.setTypeParser(1700, 'text', () => {
				throw new Error('numeric parser called');
			});
			selected.release();
			await expect(read()).resolves.toStrictEqual([
				{ id: 1, amount: '0.125', marker: 'later:peer', peer: '7.5' },
			]);
		} finally {
			first?.release();
			second?.release();
			heldSecond?.release();
			await members.end();
			await setup.query(`DROP TABLE ${SCHEMA}.decimal_parser_members`);
		}
	});

	it.each([
		{
			storage: 'bigint',
			oid: 20,
			declared: { type: 'bigint', js: 'bigint' },
			converted: 21n,
			next: 24n,
			computed: [22n, 23n, 26n],
		},
		{
			storage: 'numeric',
			oid: 1700,
			declared: { type: 'decimal', js: 'number' },
			converted: 21,
			next: 24,
			computed: ['22', '23', '26'],
		},
	] as const)(
		'never runs a pool parser on a $storage result position (#1622)',
		async ({ storage, oid, declared, converted, next, computed }) => {
			const [left, right, last] = computed;
			let selections = 0;
			const pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
				types: {
					getTypeParser: ((requested: number, format: 'text') => {
						if (requested !== oid)
							return pg.types.getTypeParser(requested, format);
						const selection = ++selections;
						return (value: string) => `${selection}:${value}`;
					}) as typeof pg.types.getTypeParser,
				},
			});
			try {
				await pool.query(`
					CREATE TEMP TABLE position_parsers (
						id integer PRIMARY KEY,
						declared ${storage}, "left" ${storage}, "right" ${storage}
					);
					INSERT INTO position_parsers VALUES (1, 21, -22, -23), (2, 24, NULL, -26);
				`);
				const orm = createOrm({
					schema: schema({
						position_parsers: {
							id: { type: 'integer', primaryKey: true },
							declared,
							left: declared,
							right: declared,
						},
					}),
					adapter: createPgAdapter(pool),
				});
				const expressions = [
					fn('abs', exprRef('left')).as('leftAbs'),
					fn('abs', exprRef('right')).as('rightAbs'),
				] as const;
				const mixed = orm
					.select('position_parsers')
					.columns(['id', 'declared', ...expressions])
					.orderBy('id');
				await expect(mixed.all()).resolves.toStrictEqual([
					{ id: 1, declared: converted, leftAbs: left, rightAbs: right },
					{ id: 2, declared: next, leftAbs: null, rightAbs: last },
				]);
				selections = 0;
				const streamed: unknown[] = [];
				for await (const row of mixed.stream({ chunkSize: 1 }))
					streamed.push(row);
				expect(streamed).toStrictEqual([
					{ id: 1, declared: converted, leftAbs: left, rightAbs: right },
					{ id: 2, declared: next, leftAbs: null, rightAbs: last },
				]);
				selections = 0;
				await expect(
					orm
						.select('position_parsers')
						.columns([...expressions])
						.where(eq('id', 1))
						.all(),
				).resolves.toStrictEqual([{ leftAbs: left, rightAbs: right }]);
				expect(selections).toBe(0);
			} finally {
				await pool.end();
			}
		},
	);

	it('reads numeric text past the matchInput prefix (#1622)', async () => {
		let selections = 0;
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			types: {
				getTypeParser: ((requested: number, format: 'text') => {
					if (requested !== 1700)
						return pg.types.getTypeParser(requested, format);
					const selection = ++selections;
					return (value: string) => `${selection}:${value}`;
				}) as typeof pg.types.getTypeParser,
			},
		});
		try {
			await pool.query(
				'CREATE TEMP TABLE matched_parsers (id serial PRIMARY KEY, amount numeric, peer numeric)',
			);
			const orm = createOrm({
				schema: schema({
					matched_parsers: {
						id: { type: 'integer', primaryKey: true, autoIncrement: true },
						amount: { type: 'decimal', js: 'number' },
						peer: { type: 'text', dbType: 'numeric' },
					},
				}),
				adapter: createPgAdapter(pool),
			});
			await expect(
				orm
					.insert('matched_parsers')
					.values([{ amount: 21, peer: '22' }])
					.returning(['amount', 'peer'], { matchInput: true })
					.execute(),
			).resolves.toStrictEqual([{ amount: 21, peer: '22' }]);
		} finally {
			await pool.end();
		}
	});

	it('releases a failed text transport after the first described row (#351)', async () => {
		const binaryConfig = {
			connectionString: process.env.DATABASE_URL,
			binary: true,
			max: 1,
		};
		const pool = new pg.Pool(binaryConfig);
		const removed: pg.PoolClient[] = [];
		pool.on('remove', (client) => removed.push(client));
		let sawFirstRow = false;
		try {
			const first = await pool.connect();
			const originalQuery = first.query.bind(first);
			first.query = ((...args: unknown[]) => {
				const input = args[0];
				const statement = (input as pg.Query & { text?: string })?.text;
				if (
					input instanceof pg.Query &&
					statement?.includes('generate_series')
				) {
					input.once('row', () => {
						sawFirstRow = true;
						const connection = first as unknown as {
							connection: { stream: { destroy(error: Error): void } };
						};
						connection.connection.stream.destroy(new Error('wire interrupted'));
					});
				}
				return Reflect.apply(originalQuery, first, args);
			}) as typeof first.query;
			first.release();

			const adapter = createPgAdapter(pool);
			const compiled = (statement: string) =>
				compiledQueryFromProjection({
					sql: statement,
					parameters: [],
					columnMetadata: new Map(),
					resultProjection: encodeResultProjection(statement, {
						targets: [
							{
								conversion: {
									table: 'numbers',
									column: 'amount',
									js: 'string',
									readFamily: 'decimal',
								},
							},
						],
					}),
				});
			await expect(
				adapter.execute(
					compiled(
						'SELECT n::numeric AS amount FROM generate_series(1, 100000) AS n',
					),
				),
			).rejects.toThrow('wire interrupted');
			expect(sawFirstRow).toBe(true);
			await expect(
				adapter.execute(compiled('SELECT 9::numeric AS amount')),
			).resolves.toStrictEqual([{ amount: '9' }]);
			expect(removed).toContain(first);
		} finally {
			await pool.end();
		}
	});

	it('never looks up a bigint or numeric parser (#351)', async () => {
		const client = await (await getTestPool()).connect();
		const originalGetTypeParser = client.getTypeParser;
		client.getTypeParser = ((oid, format) => {
			if (oid === 20 || oid === 1700)
				throw new Error(`parser of type ${oid} requested`);
			return originalGetTypeParser.call(client, oid, format);
		}) as typeof client.getTypeParser;
		try {
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const statement =
				"SELECT 0.125::numeric AS amount, 2.5::numeric AS peer, 'x'::text AS label";
			const compiled = compiledQueryFromProjection({
				sql: statement,
				parameters: [],
				columnMetadata: new Map(),
				resultProjection: encodeResultProjection(statement, {
					targets: [
						{
							name: 'amount',
							conversion: {
								table: 'numbers',
								column: 'amount',
								js: 'string',
								readFamily: 'decimal',
							},
						},
						{ name: 'peer' },
						{ name: 'label' },
					],
				}),
			});
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ amount: '0.125', peer: '2.5', label: 'x' },
			]);
			const commands = `SELECT 99::numeric, 100::integer; SELECT 88::integer, 89::integer; ${statement}, 3.5::numeric AS other`;
			await expect(
				adapter.execute(
					compiledQueryFromProjection({
						sql: commands,
						parameters: [],
						columnMetadata: new Map(),
						resultProjection: encodeResultProjection(commands, {
							targets: [
								{
									name: 'amount',
									conversion: {
										table: 'numbers',
										column: 'amount',
										js: 'string',
										readFamily: 'decimal',
									},
								},
								{ name: 'peer' },
								{ name: 'label' },
								{ name: 'other' },
							],
						}),
					}),
				),
			).resolves.toStrictEqual([
				{ amount: '0.125', peer: '2.5', label: 'x', other: '3.5' },
			]);
		} finally {
			client.getTypeParser = originalGetTypeParser;
			client.release();
		}
	});

	it('keeps decimal text transport and number refusals on cache hits (#351)', async () => {
		const setup = await getTestPool();
		await setup.query(`
			CREATE TABLE ${SCHEMA}.decimal_cache_readings (id integer PRIMARY KEY, amount numeric);
			INSERT INTO ${SCHEMA}.decimal_cache_readings VALUES (1, 0.125), (2, 0.1);
		`);
		const binaryConfig = {
			connectionString: process.env.DATABASE_URL,
			binary: true,
		};
		const pool = new pg.Pool(binaryConfig);
		try {
			const definition = schema({
				decimal_cache_readings: {
					id: { type: 'integer', primaryKey: true },
					amount: { type: 'decimal', js: 'number' },
				},
			});
			const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
			const orm = createOrm({ schema: definition, adapter });
			const read = (id: number) =>
				orm
					.select('decimal_cache_readings')
					.where(eq('id', id))
					.columns(['amount']);
			const hitsBefore = observeCompileCache().hits;
			for (let run = 0; run < 3; run++) {
				await expect(read(1).all()).resolves.toStrictEqual([{ amount: 0.125 }]);
			}
			const warmError = await read(2)
				.all()
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(warmError).toBeInstanceOf(RangeError);
			expect(observeCompileCache().hits - hitsBefore).toBe(2);
			const coldOrm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
				compileCache: false,
			});
			const coldRead = (id: number) =>
				coldOrm
					.select('decimal_cache_readings')
					.where(eq('id', id))
					.columns(['amount']);
			await expect(coldRead(1).all()).resolves.toStrictEqual([
				{ amount: 0.125 },
			]);
			const coldError = await coldRead(2)
				.all()
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(coldError).toBeInstanceOf(RangeError);
			expect((warmError as Error).message).toBe((coldError as Error).message);
		} finally {
			await pool.end();
			await setup.query(`DROP TABLE ${SCHEMA}.decimal_cache_readings`);
		}
	});

	it('keeps exact numeric and decimal spellings, sentinels and nulls (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.decimal_spellings (
				id integer PRIMARY KEY, numeric_value numeric, decimal_value decimal
			);
			INSERT INTO ${SCHEMA}.decimal_spellings VALUES
				(1, 99999999999999999999999999.1234567890123456789000, 0.1000000000000000000000000000000001),
				(2, -1.000, NULL),
				(3, 'NaN'::numeric, 'Infinity'::numeric),
				(4, '-Infinity'::numeric, NULL);
		`);
		try {
			const definition = schema({
				decimal_spellings: {
					id: { type: 'integer', primaryKey: true },
					numericValue: { type: 'decimal', dbType: 'numeric', nullable: true },
					decimalValue: { type: 'decimal', dbType: 'decimal', nullable: true },
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, {
					dbCasing: 'snake_case',
					schemaName: SCHEMA,
				}),
			});
			await expect(
				orm
					.select('decimal_spellings')
					.orderBy('id')
					.columns(['numericValue', 'decimalValue'])
					.all(),
			).resolves.toStrictEqual([
				{
					numericValue: '99999999999999999999999999.1234567890123456789000',
					decimalValue: '0.1000000000000000000000000000000001',
				},
				{ numericValue: '-1.000', decimalValue: null },
				{ numericValue: 'NaN', decimalValue: 'Infinity' },
				{ numericValue: '-Infinity', decimalValue: null },
			]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.decimal_spellings`);
		}
	});

	it('uses exact policies for lowercase quoted built-in storage names (#350, #351)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.quoted_numeric_storage (id integer PRIMARY KEY, amount numeric, counter bigint);
			INSERT INTO ${SCHEMA}.quoted_numeric_storage VALUES (1, 0.125, 9007199254740993);
		`);
		try {
			const definition = schema({
				quoted_numeric_storage: {
					id: { type: 'integer', primaryKey: true },
					amount: { type: 'decimal', dbType: '"numeric"', js: 'number' },
					counter: { type: 'bigint', dbType: '"int8"' },
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});
			await expect(
				orm
					.select('quoted_numeric_storage')
					.columns(['amount', 'counter'])
					.all(),
			).resolves.toStrictEqual([{ amount: 0.125, counter: 9007199254740993n }]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.quoted_numeric_storage`);
		}
	});

	it('reads a quoted serial declaration from its int8 storage (#350)', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${SCHEMA}.quoted_serial_storage (id bigserial PRIMARY KEY); INSERT INTO ${SCHEMA}.quoted_serial_storage(id) VALUES (42), (9007199254740993)`,
		);
		try {
			const definition = schema({
				quoted_serial_storage: {
					id: {
						type: 'bigint',
						dbType: '"bigserial"',
						js: 'number',
						primaryKey: true,
					},
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});
			const described = await pool.query(
				`SELECT id FROM ${SCHEMA}.quoted_serial_storage WHERE id = 42`,
			);
			expect(described.fields[0]?.dataTypeID).toBe(20);
			await expect(
				orm
					.select('quoted_serial_storage')
					.where(eq('id', 42))
					.columns(['id'])
					.all(),
			).resolves.toStrictEqual([{ id: 42 }]);
			await expect(
				orm.select('quoted_serial_storage').columns(['id']).all(),
			).rejects.toThrow(RangeError);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.quoted_serial_storage`);
		}
	});

	it('accepts only exact decimal numbers whose SQL parameter text preserves the value (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.decimal_number_samples (id integer PRIMARY KEY, amount numeric);
			INSERT INTO ${SCHEMA}.decimal_number_samples VALUES
				(1, 0.125), (2, -1.000), (3, 9007199254740992),
				(4, 0.1), (5, 9007199254740993),
				(6, 1152921504606846976), (7, 'NaN'::numeric), (8, NULL),
				(9, 1e1000), (10, 1e-1000),
				(11, 'Infinity'::numeric), (12, '-Infinity'::numeric);
		`);
		try {
			const definition = schema({
				decimal_number_samples: {
					id: { type: 'integer', primaryKey: true },
					amount: { type: 'decimal', js: 'number', nullable: true },
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});
			const read = (id: number) =>
				orm
					.select('decimal_number_samples')
					.where(eq('id', id))
					.columns(['amount'])
					.all();
			for (const [id, value] of [
				[1, 0.125],
				[2, -1],
				[3, 9007199254740992],
				[8, null],
			] as const) {
				await expect(read(id)).resolves.toStrictEqual([{ amount: value }]);
			}
			for (const id of [4, 5, 6, 7, 9, 10, 11, 12]) {
				await expect(read(id)).rejects.toThrow(RangeError);
			}
			await expect(
				orm.nql`decimal_number_samples | where id = 1 | select amount | bind saved
saved | select amount`.all(),
			).resolves.toStrictEqual([{ amount: 0.125 }]);
			await expect(
				orm.nql`decimal_number_samples | where id = 4 | select amount | bind saved
saved | select amount`.all(),
			).rejects.toThrow(RangeError);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.decimal_number_samples`);
		}
	});

	it('keeps an explicit bigint number read on numeric storage without a union (#350)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.numeric_bigint_override (id integer PRIMARY KEY, amount numeric(20,0));
			INSERT INTO ${SCHEMA}.numeric_bigint_override VALUES (1, 42);
		`);
		try {
			const definition = schema({
				numeric_bigint_override: {
					id: { type: 'integer', primaryKey: true },
					amount: { type: 'bigint', dbType: 'numeric(20,0)', js: 'number' },
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});
			await expect(
				orm.select('numeric_bigint_override').columns(['amount']).all(),
			).resolves.toStrictEqual([{ amount: 42 }]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.numeric_bigint_override`);
		}
	});

	it('reports a completed RETURNING write to error hooks and preserves transaction outcomes (#351)', async () => {
		const pool = await getTestPool();
		const verificationPool = new pg.Pool({ ...pool.options, max: 1 });
		await pool.query(
			`CREATE TABLE ${SCHEMA}.decimal_returning (id integer PRIMARY KEY, amount numeric)`,
		);
		try {
			const definition = schema({
				decimal_returning: {
					id: { type: 'integer', primaryKey: true },
					amount: { type: 'decimal', js: 'number' },
				},
			});
			const errors: Error[] = [];
			const stages: unknown[] = [];
			const successes: unknown[] = [];
			let replaceError = false;
			const replacement = new Error('replacement after executed write');
			const rejections: unknown[] = [];
			const hooks = createHookManager()
				.afterMutation((_context, rows) => {
					successes.push(rows);
					return rows;
				})
				.onError((context) => {
					errors.push(context.error);
					stages.push([context.phase, context.sql]);
					return replaceError ? replacement : undefined;
				});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
				hooks,
			});
			const write = (target: typeof orm, id: number) =>
				target
					.insert('decimal_returning')
					.values({ id, amount: 0.1 })
					.returning(['amount'])
					.execute()
					.catch((error: unknown) => {
						rejections.push(error);
						throw error;
					});
			const readStored = async () =>
				(
					await verificationPool.query(
						`SELECT id, amount::text AS amount FROM ${SCHEMA}.decimal_returning ORDER BY id`,
					)
				).rows;

			await expect(write(orm, 1)).rejects.toThrow(
				/statement executed.*decimal.*amount/,
			);
			expect(errors).toHaveLength(1);
			expect(errors[0]).toBeInstanceOf(RangeError);
			expect(
				(errors[0] as Error & { statementExecuted?: boolean })
					.statementExecuted,
			).toBe(true);
			expect(errors[0]?.message).not.toContain('0.1');
			expect(successes).toEqual([]);
			expect(await readStored()).toStrictEqual([{ id: 1, amount: '0.1' }]);

			await expect(
				orm.transaction((tx) => write(tx as typeof orm, 2)),
			).rejects.toThrow(/statement executed/);
			expect(await readStored()).toStrictEqual([{ id: 1, amount: '0.1' }]);

			await orm.transaction(async (tx) => {
				await expect(write(tx as typeof orm, 3)).rejects.toThrow(
					/statement executed/,
				);
				await tx.sql('SELECT 1').execute();
			});
			expect(await readStored()).toStrictEqual([
				{ id: 1, amount: '0.1' },
				{ id: 3, amount: '0.1' },
			]);

			replaceError = true;
			await expect(write(orm, 4)).rejects.toBe(replacement);
			expect(errors).toHaveLength(4);
			expect(rejections).toHaveLength(4);
			for (const index of [0, 1, 2])
				expect(errors[index]).toBe(rejections[index]);
			expect(errors[3]).not.toBe(replacement);
			expect(
				errors.every((error) => error.message.includes('statement executed')),
			).toBe(true);
			expect(stages).toEqual(
				Array.from({ length: 4 }, () => [
					'execute',
					`INSERT INTO ${SCHEMA}.decimal_returning (id, amount) VALUES ($1, $2) RETURNING decimal_returning.amount AS amount`,
				]),
			);
			expect(successes).toEqual([]);
			expect(await readStored()).toStrictEqual([
				{ id: 1, amount: '0.1' },
				{ id: 3, amount: '0.1' },
				{ id: 4, amount: '0.1' },
			]);
		} finally {
			await verificationPool.end();
			await pool.query(`DROP TABLE ${SCHEMA}.decimal_returning`);
		}
	});

	it('does not disclose a refused bigint value after RETURNING (#350)', async () => {
		const pool = await getTestPool();
		const verifier = new pg.Pool({ ...pool.options, max: 1 });
		await pool.query(
			`CREATE TABLE ${SCHEMA}.bigint_returning (id integer PRIMARY KEY, amount bigint)`,
		);
		try {
			const definition = schema({
				bigint_returning: {
					id: { type: 'integer', primaryKey: true },
					amount: { type: 'bigint', js: 'number' },
				},
			});
			const errors: Error[] = [];
			const hooks = createHookManager().onError(({ error }) => {
				errors.push(error);
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
				hooks,
			});
			await expect(
				orm
					.insert('bigint_returning')
					.values({ id: 1, amount: 9_007_199_254_740_992 })
					.returning(['amount'])
					.execute(),
			).rejects.toThrow(/statement executed.*bigint.*amount/);
			expect(errors).toHaveLength(1);
			expect(errors[0]).toBeInstanceOf(RangeError);
			expect(errors[0]?.message).not.toContain('9007199254740992');
			expect(
				(
					await verifier.query(
						`SELECT amount::text AS amount FROM ${SCHEMA}.bigint_returning WHERE id = 1`,
					)
				).rows,
			).toStrictEqual([{ amount: '9007199254740992' }]);
		} finally {
			await verifier.end();
			await pool.query(`DROP TABLE ${SCHEMA}.bigint_returning`);
		}
	});

	it('refuses incompatible numeric union conversions from the returned type (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.union_integer_number (id integer PRIMARY KEY, amount integer);
			CREATE TABLE ${SCHEMA}.union_bigint_number (id integer PRIMARY KEY, amount bigint);
			CREATE TABLE ${SCHEMA}.union_decimal_number (id integer PRIMARY KEY, amount numeric);
			CREATE TABLE ${SCHEMA}.union_float_number (id integer PRIMARY KEY, amount double precision);
			INSERT INTO ${SCHEMA}.union_integer_number VALUES (0, 7);
			INSERT INTO ${SCHEMA}.union_bigint_number VALUES (1, 42);
			INSERT INTO ${SCHEMA}.union_decimal_number VALUES (2, 0.125);
			INSERT INTO ${SCHEMA}.union_float_number VALUES (3, 0.1);
		`);
		try {
			const definition = schema({
				union_integer_number: { id: 'integer', amount: 'integer' },
				union_bigint_number: {
					id: 'integer',
					amount: { type: 'bigint', js: 'number' },
				},
				union_decimal_number: {
					id: 'integer',
					amount: { type: 'decimal', js: 'number' },
				},
				union_float_number: { id: 'integer', amount: 'number' },
			});
			const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
			const orm = createOrm({ schema: definition, adapter });
			const read = (id: number) =>
				orm
					.select('union_bigint_number')
					.where(eq('id', id))
					.columns(['amount'])
					.unionAll(
						orm
							.select('union_decimal_number')
							.where(eq('id', id + 1))
							.columns(['amount']) as never,
					);
			for (const id of [1, 99]) {
				const query = read(id);
				const dumped = query.dump();
				const described = await pool.query({
					text: dumped.sql,
					values: [...dumped.params],
				});
				expect(described.fields[0]?.dataTypeID).toBe(1700);
				await expect(query.all()).rejects.toThrow(
					/align the set-operation branches or cast both projected values/,
				);
			}
			const reversed = orm
				.select('union_decimal_number')
				.columns(['amount'])
				.unionAll(
					orm.select('union_bigint_number').columns(['amount']) as never,
				);
			await expect(reversed.all()).rejects.toThrow(
				/align the set-operation branches/,
			);
			const threeBranches = orm
				.select('union_integer_number')
				.columns(['amount'])
				.unionAll(
					orm.select('union_bigint_number').columns(['amount']) as never,
				)
				.unionAll(
					orm.select('union_decimal_number').columns(['amount']) as never,
				);
			const describedThreeBranches = await pool.query({
				text: threeBranches.dump().sql,
				values: [...threeBranches.dump().params],
			});
			expect(describedThreeBranches.fields[0]?.dataTypeID).toBe(1700);
			await expect(threeBranches.all()).rejects.toThrow(
				/align the set-operation branches/,
			);
			const floatingUnion = orm
				.select('union_bigint_number')
				.columns(['amount'])
				.unionAll(
					orm.select('union_decimal_number').columns(['amount']) as never,
				)
				.unionAll(
					orm.select('union_float_number').columns(['amount']) as never,
				);
			const floatingDescription = await pool.query(floatingUnion.dump().sql);
			expect(floatingDescription.fields[0]?.dataTypeID).toBe(701);
			await expect(floatingUnion.all()).rejects.toThrow(
				/align the set-operation branches/,
			);
			const recursive = orm
				.recursive('numeric_chain', {
					base: orm
						.select('union_decimal_number')
						.columns(['id', 'amount'])
						.where(eq('id', 2)),
					step: orm
						.select('union_bigint_number')
						.columns(['id', 'amount'])
						.join('numeric_chain', {
							on: eq('union_bigint_number.id', exprRef('numeric_chain.id')),
						}),
					unionAll: false,
				})
				.columns(['amount']);
			const recursiveDescription = await pool.query({
				text: recursive.dump().sql,
				values: [...recursive.dump().params],
			});
			expect(recursiveDescription.fields[0]?.dataTypeID).toBe(1700);
			await expect(recursive.all()).rejects.toThrow(
				/align the set-operation branches/,
			);
			const losslessDefinition = schema({
				union_bigint_number: {
					id: 'integer',
					amount: { type: 'bigint', js: 'string' },
				},
				union_decimal_number: { id: 'integer', amount: 'decimal' },
			});
			const lossless = createOrm({ schema: losslessDefinition, adapter });
			const exactUnion = lossless
				.select('union_bigint_number')
				.columns(['amount'])
				.unionAll(
					lossless.select('union_decimal_number').columns(['amount']) as never,
				);
			expect(
				adapter
					.compileSetOperation(exactUnion.intent, losslessDefinition.model)
					.columnMetadata?.get('amount'),
			).toBeUndefined();
			await expect(exactUnion.all()).resolves.toStrictEqual([
				{ amount: '42' },
				{ amount: '0.125' },
			]);
			const parserClient = await pool.connect();
			const originalNumericParser = parserClient.getTypeParser(1700, 'text');
			try {
				parserClient.setTypeParser(1700, 'text', Number);
				const protectedOrm = createOrm({
					schema: losslessDefinition,
					adapter: createPgAdapter(parserClient, {
						borrowedClient: true,
						schemaName: SCHEMA,
					}),
				});
				const textChain = protectedOrm
					.recursive('text_chain', {
						base: protectedOrm
							.select('union_decimal_number')
							.columns(['id', 'amount'])
							.where(eq('id', 2)),
						step: protectedOrm
							.select('union_bigint_number')
							.columns(['id', 'amount'])
							.join('text_chain', { on: eq('text_chain.id', 2) }),
						unionAll: false,
					})
					.columns(['amount']);
				await expect(textChain.all()).resolves.toStrictEqual([
					{ amount: '0.125' },
					{ amount: '42' },
				]);
			} finally {
				parserClient.setTypeParser(1700, 'text', originalNumericParser);
				parserClient.release();
			}
			const collectEmptyCursor = async () => {
				for await (const _row of adapter.stream(
					adapter.compileSetOperation(read(99).intent, definition.model),
					{ chunkSize: 1 },
				)) {
					throw new Error('The empty union returned a row');
				}
			};
			await expect(collectEmptyCursor()).rejects.toThrow(
				/align the set-operation branches/,
			);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.union_float_number, ${SCHEMA}.union_decimal_number, ${SCHEMA}.union_bigint_number, ${SCHEMA}.union_integer_number`,
			);
		}
	});

	it('keeps distinct public keys for identical SQL labels (#1447)', async () => {
		const adapter = createPgAdapter(await getTestPool(), {
			dbCasing: 'snake_case',
			schemaName: SCHEMA,
		});
		const orm = createOrm({ schema: bigintReadSchema, adapter });
		await expect(
			orm
				.select('readings')
				.where(eq('id', 1))
				.columns(['observedAt', literal(17).as('observed_at')])
				.all(),
		).resolves.toEqual([{ observedAt: 9007199254740993n, observed_at: 17 }]);
	});

	it('keeps physical star order through an NQL binding (#1478)', async () => {
		const pool = await getTestPool();
		const db = schema({
			star_readings: {
				id: 'integer',
				observedAt: { type: 'bigint', js: 'bigint' },
			},
		});
		const adapter = createPgAdapter(pool, {
			dbCasing: 'snake_case',
			schemaName: SCHEMA,
		});
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.star_readings (observed_at bigint, id int4 PRIMARY KEY);
			INSERT INTO ${SCHEMA}.star_readings VALUES (42, 1);
		`);
		try {
			await expect(
				orm.nql`star_readings | select * | bind rr
rr | select *`.all(),
			).resolves.toEqual([{ observedAt: 42n, id: 1 }]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_readings`);
		}
	});

	it('keeps a recursive physical star conversion (#1478)', async () => {
		const pool = await getTestPool();
		const db = schema({
			star_readings: {
				id: 'integer',
				observedAt: { type: 'bigint', js: 'bigint' },
			},
		});
		const adapter = createPgAdapter(pool, {
			dbCasing: 'snake_case',
			schemaName: SCHEMA,
		});
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.star_readings (observed_at bigint, id int4 PRIMARY KEY);
			INSERT INTO ${SCHEMA}.star_readings VALUES (42, 1);
		`);
		try {
			const chain = orm
				.recursive('chain', {
					base: orm.select('star_readings').columns(['*']),
					step: (orm as any).select('chain').columns(['*']).where(eq('id', -1)),
				})
				.columns(['*']);
			await expect(chain.all()).resolves.toEqual([{ observedAt: 42n, id: 1 }]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_readings`);
		}
	});

	it('anchors joined stars around a fixed CTE target (#1478)', async () => {
		const pool = await getTestPool();
		const db = schema({
			star_readings: {
				id: 'integer',
				observedAt: { type: 'bigint', js: 'bigint' },
			},
			star_other: { k: 'integer', payload: 'text' },
		});
		const adapter = createPgAdapter(pool, {
			dbCasing: 'snake_case',
			schemaName: SCHEMA,
		});
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.star_readings (observed_at bigint, id int4 PRIMARY KEY);
			INSERT INTO ${SCHEMA}.star_readings VALUES (42, 1);
			CREATE TABLE ${SCHEMA}.star_other (k int4, payload text);
			INSERT INTO ${SCHEMA}.star_other VALUES (1, 'right');
		`);
		try {
			const read = orm
				.withCte('relay')
				.as(
					orm.select('star_readings').columns(['*', literal(77).as('trailer')]),
				)
				.query((q) =>
					q
						.select('relay')
						.join('star_other', {
							on: eq('relay.id', exprRef('star_other.k')),
						})
						.columns([star()]),
				);
			expect(read.dump().sql).toBe(
				`WITH relay AS (SELECT star_readings.*, 77 AS trailer FROM ${SCHEMA}.star_readings) SELECT * FROM relay JOIN ${SCHEMA}.star_other AS star_other ON relay.id = star_other.k`,
			);
			await expect(read.all()).resolves.toEqual([
				{ observedAt: 42n, id: 1, trailer: 77, k: 1, payload: 'right' },
			]);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.star_other, ${SCHEMA}.star_readings`,
			);
		}
	});

	it('uses server relation boundaries for an unqualified joined star (#1478)', async () => {
		const pool = await getTestPool();
		const db = schema({
			star_roots: {
				id: 'integer',
				observedAt: { type: 'bigint', js: 'bigint' },
			},
			star_kids: { k: 'integer', payload: 'text' },
		});
		const adapter = createPgAdapter(pool, {
			dbCasing: 'snake_case',
			schemaName: SCHEMA,
		});
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.star_roots (id int4, extra text, observed_at bigint);
			INSERT INTO ${SCHEMA}.star_roots VALUES (1, 'extra', 42);
			CREATE TABLE ${SCHEMA}.star_kids (k int4, payload text);
			INSERT INTO ${SCHEMA}.star_kids VALUES (1, 'right');
		`);
		try {
			const read = orm
				.select('star_roots')
				.join('star_kids', {
					on: eq('star_roots.id', exprRef('star_kids.k')),
				})
				.columns([star()]);
			expect(read.dump().sql).toBe(
				`SELECT * FROM ${SCHEMA}.star_roots JOIN ${SCHEMA}.star_kids AS star_kids ON star_roots.id = star_kids.k`,
			);
			const compiled = adapter.compile(read.plan(), { model: db.model });
			expect([...(compiled.columnMetadata ?? [])]).toEqual([
				[
					'observed_at',
					{
						table: 'star_roots',
						column: 'observedAt',
						js: 'bigint',
						readFamily: 'bigint',
					},
				],
			]);
			expect([...(compiled.outputKeyMap ?? [])]).toEqual([
				['id', 'id'],
				['observed_at', 'observedAt'],
				['k', 'k'],
				['payload', 'payload'],
			]);
			await expect(read.all()).resolves.toEqual([
				{ id: 1, extra: 'extra', observedAt: 42n, k: 1, payload: 'right' },
			]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_kids, ${SCHEMA}.star_roots`);
		}
	});

	it('keeps the option of an output beside a joined star (#1733)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.star_left (id int4, extra text);
			INSERT INTO ${SCHEMA}.star_left VALUES (1, 'left');
			CREATE TABLE ${SCHEMA}.star_right (k int4, payload text);
			INSERT INTO ${SCHEMA}.star_right VALUES (1, 'right');
		`);
		const orm = createOrm({
			schema: schema({
				star_left: { id: 'integer' },
				star_right: { k: 'integer', payload: 'text' },
			}),
			adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
		});
		const read = (value: ReturnType<typeof cast>) =>
			orm
				.select('star_left')
				.join('star_right', { on: eq('star_left.id', exprRef('star_right.k')) })
				.columns([star(), value.as('n', { js: 'number' })])
				.all();
		try {
			await expect(read(cast(literal(7), 'bigint'))).resolves.toStrictEqual([
				{ id: 1, extra: 'left', k: 1, payload: 'right', n: 7 },
			]);
			await expect(read(cast(literal('7'), 'text'))).rejects.toThrow(
				/"n" has a js option and its type is neither bigint nor numeric/,
			);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_left, ${SCHEMA}.star_right`);
		}
	});

	it('uses one physical layout for both stars of the same-table union (#1478)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const arm = orm.select('readings').where(eq('id', 1)).columns(['*']);
		const read = arm.unionAll(arm);
		expect(read.dump().sql).toBe(
			`SELECT readings.* FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION ALL SELECT readings.* FROM ${SCHEMA}.readings WHERE readings.id = $2`,
		);
		await expect(read.all()).resolves.toEqual([
			{ id: 1, accountId: 1, observedAt: WRITTEN_BIGINT, safeMetric: 42 },
			{ id: 1, accountId: 1, observedAt: WRITTEN_BIGINT, safeMetric: 42 },
		]);
	});

	it('does not merge different read declarations for one physical union layout (#1478)', async () => {
		const adapter = await getTestAdapter();
		const stringReadSchema = schema({
			accounts: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			readings: {
				id: { type: 'integer', primaryKey: true },
				accountId: ref('accounts', { inverse: 'readings' }),
				observedAt: { type: 'bigint', js: 'string' },
				safeMetric: { type: 'bigint', js: 'number' },
			},
		});
		const typed = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const string = createOrm({ schema: stringReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const read = typed
			.select('readings')
			.where(eq('id', 1))
			.columns(['*'])
			.unionAll(
				string.select('readings').where(eq('id', 1)).columns(['*']) as never,
			);
		expect(read.dump().sql).toBe(
			`SELECT readings.* FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION ALL SELECT readings.* FROM ${SCHEMA}.readings WHERE readings.id = $2`,
		);
		await expect(read.all()).resolves.toEqual([
			{ id: 1, accountId: 1, observedAt: WRITTEN_BIGINT, safeMetric: 42 },
			{ id: 1, accountId: 1, observedAt: WRITTEN_BIGINT, safeMetric: 42 },
		]);
	});

	it('refuses mixed number policies across physical stars from the returned OID (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${SCHEMA}.star_numeric_policy (id integer PRIMARY KEY, amount numeric); INSERT INTO ${SCHEMA}.star_numeric_policy VALUES (1, 0.125)`,
		);
		try {
			const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
			const bigint = createOrm({
				schema: schema({
					star_numeric_policy: {
						id: 'integer',
						amount: { type: 'bigint', dbType: 'numeric', js: 'number' },
					},
				}),
				adapter,
			});
			const decimal = createOrm({
				schema: schema({
					star_numeric_policy: {
						id: 'integer',
						amount: { type: 'decimal', js: 'number' },
					},
				}),
				adapter,
			});
			const read = bigint
				.select('star_numeric_policy')
				.columns(['*'])
				.unionAll(
					decimal.select('star_numeric_policy').columns(['*']) as never,
				);
			const described = await pool.query(read.dump().sql);
			expect(described.fields[1]?.dataTypeID).toBe(1700);
			await expect(read.all()).rejects.toThrow(
				/align the set-operation branches/,
			);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_numeric_policy`);
		}
	});

	it('reads the default when union read modes disagree, whatever the parsers of the client (#350)', async () => {
		const binaryConfig = {
			connectionString: process.env.DATABASE_URL,
			binary: true,
			max: 1,
		};
		const pool = new pg.Pool(binaryConfig);
		const client = await pool.connect();
		try {
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
				schemaName: SCHEMA,
				dbCasing: 'snake_case',
			});
			client.setTypeParser(20, 'binary', () => 'binary bigint');
			client.setTypeParser(20, 'text', () => 'text bigint');
			const explicit = createOrm({
				schema: schema({
					readings: {
						id: 'integer',
						observedAt: { type: 'bigint', js: 'number' },
					},
				}),
				adapter,
			}).withSchema(SCHEMA);
			const implicit = createOrm({
				schema: schema({ readings: { id: 'integer', observedAt: 'bigint' } }),
				adapter,
			}).withSchema(SCHEMA);
			const read = explicit
				.select('readings')
				.where(eq('id', 1))
				.columns(['observedAt'])
				.unionAll(
					implicit
						.select('readings')
						.where(eq('id', 1))
						.columns(['observedAt']) as never,
				);
			for (let run = 0; run < 2; run++) {
				await expect(read.all()).resolves.toStrictEqual([
					{ observedAt: WRITTEN_BIGINT },
					{ observedAt: WRITTEN_BIGINT },
				]);
			}
			await expect(
				read
					.unionAll(
						implicit
							.select('readings')
							.where(eq('id', 1))
							.columns(['observedAt']) as never,
					)
					.all(),
			).resolves.toStrictEqual([
				{ observedAt: WRITTEN_BIGINT },
				{ observedAt: WRITTEN_BIGINT },
				{ observedAt: WRITTEN_BIGINT },
			]);
		} finally {
			client.release();
			await pool.end();
		}
	});

	it('retains the fixed converted suffix across unions with different star counts (#1478)', async () => {
		const pool = await getTestPool();
		const db = schema({
			union_roots: { id: 'integer', amount: { type: 'bigint', js: 'bigint' } },
			union_ids: { id: 'integer' },
			union_metrics: { amount: { type: 'bigint', js: 'bigint' } },
		});
		const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.union_roots (id int4, amount bigint);
			INSERT INTO ${SCHEMA}.union_roots VALUES (1, 42);
			CREATE TABLE ${SCHEMA}.union_ids (id int4);
			INSERT INTO ${SCHEMA}.union_ids VALUES (2);
			CREATE TABLE ${SCHEMA}.union_metrics (amount bigint);
			INSERT INTO ${SCHEMA}.union_metrics VALUES (1);
		`);
		try {
			const left = orm
				.select('union_roots')
				.columns([star(), exprRef('union_roots.amount').as('tail')]);
			const right = orm
				.select('union_ids')
				.join('union_metrics', {
					on: eq('union_ids.id', literal(2)),
				})
				.columns([star(), exprRef('union_metrics.amount').as('tail')]);
			const read = left.unionAll(right as never);
			const compiled = adapter.compileSetOperation(read.intent, db.model);
			expect(compiled.columnMetadata?.get('tail')).toEqual({
				table: 'union_roots',
				column: 'amount',
				js: 'bigint',
				readFamily: 'bigint',
			});
			await expect(read.all()).rejects.toThrow(
				/position of "amount" is ambiguous/,
			);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.union_metrics, ${SCHEMA}.union_ids, ${SCHEMA}.union_roots`,
			);
		}
	});

	it('keeps a fixed suffix only when a fully fixed union arm agrees (#1478)', async () => {
		const pool = await getTestPool();
		const db = schema({
			union_roots: { id: 'integer', amount: { type: 'bigint', js: 'bigint' } },
			union_fixed: {
				id: 'integer',
				legacy: 'bigint',
				amount: { type: 'bigint', js: 'bigint' },
			},
		});
		const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.union_roots (id int4, amount bigint);
			CREATE TABLE ${SCHEMA}.union_fixed (id int4, legacy bigint, amount bigint);
			INSERT INTO ${SCHEMA}.union_roots VALUES (1, 42);
			INSERT INTO ${SCHEMA}.union_fixed VALUES (2, 9, 1);
		`);
		try {
			const left = orm
				.select('union_roots')
				.columns([star(), exprRef('union_roots.amount').as('tail')]);
			for (const [last, expectedMetadata, expectedRows] of [
				[
					'amount',
					{
						table: 'union_roots',
						column: 'amount',
						js: 'bigint',
						readFamily: 'bigint',
					},
					[
						{ id: 1, amount: 42n, tail: 42n },
						{ id: 2, amount: 9n, tail: 1n },
					],
				],
				[
					'legacy',
					{
						table: 'union_roots',
						column: 'amount',
						js: 'bigint',
						readFamily: 'bigint',
					},
					[
						{ id: 1, amount: 42n, tail: 42n },
						{ id: 2, amount: 1n, tail: 9n },
					],
				],
			] as const) {
				const right = orm
					.select('union_fixed')
					.columns([
						exprRef('union_fixed.id'),
						exprRef(`union_fixed.${last === 'amount' ? 'legacy' : 'amount'}`),
						exprRef(`union_fixed.${last}`).as('suffix'),
					]);
				const read = left.unionAll(right as never);
				const compiled = adapter.compileSetOperation(read.intent, db.model);
				expect(compiled.columnMetadata?.get('tail')).toEqual(expectedMetadata);
				await expect(read.all()).resolves.toEqual(expectedRows);
				if (last === 'legacy') {
					const third = orm
						.select('union_fixed')
						.columns([
							exprRef('union_fixed.id'),
							exprRef('union_fixed.amount'),
							exprRef('union_fixed.amount').as('suffix'),
						]);
					const nested = read.unionAll(third as never);
					expect(nested.dump().sql).toBe(
						`(SELECT *, union_roots.amount AS tail FROM ${SCHEMA}.union_roots UNION ALL SELECT union_fixed.id, union_fixed.amount, union_fixed.legacy AS suffix FROM ${SCHEMA}.union_fixed) UNION ALL SELECT union_fixed.id, union_fixed.amount, union_fixed.amount AS suffix FROM ${SCHEMA}.union_fixed`,
					);
					expect(
						adapter
							.compileSetOperation(nested.intent, db.model)
							.columnMetadata?.get('tail'),
					).toEqual({
						table: 'union_roots',
						column: 'amount',
						js: 'bigint',
						readFamily: 'bigint',
					});
					await expect(nested.all()).resolves.toEqual([
						{ id: 1, amount: 42n, tail: 42n },
						{ id: 2, amount: 1n, tail: 9n },
						{ id: 2, amount: 1n, tail: 1n },
					]);
				}
			}
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.union_fixed, ${SCHEMA}.union_roots`,
			);
		}
	});

	it('keeps fields added to a physical star beside a following fixed target', async () => {
		const pool = await getTestPool();
		const db = schema({
			star_readings: {
				id: 'integer',
				amount: { type: 'bigint', js: 'bigint' },
			},
		});
		const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.star_readings (id int4, extra text, amount bigint);
			INSERT INTO ${SCHEMA}.star_readings VALUES (1, 'user extra', 9007199254740993);
		`);
		try {
			const read = orm
				.select('star_readings')
				.columns(['*', literal(7).as('trailer')]);
			expect(read.dump().sql).toBe(
				`SELECT star_readings.*, 7 AS trailer FROM ${SCHEMA}.star_readings`,
			);
			const result = [
				{ id: 1, extra: 'user extra', amount: 9007199254740993n, trailer: 7 },
			];
			await expect(read.all()).resolves.toEqual(result);
			const relay = orm
				.withCte('relay')
				.as(read)
				.query((q) => q.select('relay').columns(['*']));
			expect(relay.dump().sql).toBe(
				`WITH relay AS (SELECT star_readings.*, 7 AS trailer FROM ${SCHEMA}.star_readings) SELECT relay.* FROM relay`,
			);
			await expect(relay.all()).resolves.toEqual(result);
			const reordered = orm
				.withCte('relay')
				.as(read)
				.query((q) =>
					q.select('relay').columns([literal(17).as('lead'), 'amount']),
				);
			expect(reordered.dump().sql).toBe(
				`WITH relay AS (SELECT star_readings.*, 7 AS trailer FROM ${SCHEMA}.star_readings) SELECT 17 AS lead, relay.amount FROM relay`,
			);
			await expect(reordered.all()).resolves.toEqual([
				{ lead: 17, amount: 9007199254740993n },
			]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_readings`);
		}
	});

	it('keeps the fixed tail after an actual zero-column star', async () => {
		const pool = await getTestPool();
		const db = schema({ star_empty: { id: 'integer' } });
		const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.star_empty ();
			INSERT INTO ${SCHEMA}.star_empty DEFAULT VALUES;
		`);
		try {
			const read = orm
				.select('star_empty')
				.columns(['*', literal(17).as('tail')]);
			expect(read.dump().sql).toBe(
				`SELECT star_empty.*, 17 AS tail FROM ${SCHEMA}.star_empty`,
			);
			await expect(read.all()).resolves.toEqual([{ tail: 17 }]);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_empty`);
		}
	});

	it('uses the recursive star’s returned columns when checking collisions', async () => {
		const pool = await getTestPool();
		const db = schema({
			categories: { id: 'integer', name: 'text' },
			walk: { id: 'integer', array: 'text' },
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
		});
		await pool.query(`
			CREATE TABLE ${SCHEMA}.categories (id int4, name text);
			INSERT INTO ${SCHEMA}.categories VALUES (1, 'cat');
		`);
		try {
			const read = () =>
				orm.recursive('walk', {
					base: orm.select('categories'),
					step: orm.select('walk'),
					unionAll: false,
				});
			await expect(
				read()
					.columns(['*', literal('debug').as('array')])
					.all(),
			).resolves.toEqual([{ id: 1, name: 'cat', array: 'debug' }]);
			await expect(
				read()
					.columns(['*', literal('debug').as('name')])
					.all(),
			).rejects.toThrow(/duplicate public key "name"/);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.categories`);
		}
	});

	it('refuses a right branch star whose conversion positions cannot be established', async () => {
		const pool = await getTestPool();
		const db = schema({
			union_left: { amount: { type: 'bigint', js: 'bigint' }, other: 'bigint' },
			union_right: {
				amount: { type: 'bigint', js: 'bigint' },
				other: 'bigint',
			},
		});
		const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
		const orm = createOrm({ schema: db, adapter });
		await pool.query(`
			CREATE TABLE ${SCHEMA}.union_left (amount bigint, other bigint);
			INSERT INTO ${SCHEMA}.union_left VALUES (1, 2);
		`);
		try {
			for (const layout of [
				'amount bigint, other bigint',
				'other bigint, amount bigint',
			]) {
				await pool.query(`
					CREATE TABLE ${SCHEMA}.union_right (${layout});
					INSERT INTO ${SCHEMA}.union_right VALUES (3, 4);
				`);
				const result = orm
					.select('union_left')
					.columns(['*'])
					.unionAll(orm.select('union_right').columns(['*']));
				await expect(result.all()).rejects.toThrow(
					/position of "amount" is ambiguous/,
				);
				await pool.query(`DROP TABLE ${SCHEMA}.union_right`);
			}
		} finally {
			await pool.query(
				`DROP TABLE IF EXISTS ${SCHEMA}.union_right, ${SCHEMA}.union_left`,
			);
		}
	});

	it('reports an open right star as ambiguous before comparing numeric policies (#351)', async () => {
		const pool = await getTestPool();
		const db = schema({
			ambiguous_left: { i: 'decimal', d: 'decimal' },
			ambiguous_right: {
				i: { type: 'bigint', js: 'number' },
				d: { type: 'decimal', js: 'number' },
			},
		});
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
		});
		await pool.query(
			`CREATE TABLE ${SCHEMA}.ambiguous_left (i numeric, d numeric); CREATE TABLE ${SCHEMA}.ambiguous_right (i bigint, d numeric); INSERT INTO ${SCHEMA}.ambiguous_left VALUES (1, 0.125); INSERT INTO ${SCHEMA}.ambiguous_right VALUES (42, 0.125)`,
		);
		try {
			const read = orm
				.select('ambiguous_left')
				.columns(['*'])
				.unionAll(orm.select('ambiguous_right').columns(['*']) as never);
			const fields = (await pool.query(read.dump().sql)).fields;
			expect(fields.map((field) => field.dataTypeID)).toStrictEqual([
				1700, 1700,
			]);
			await expect(read.all()).rejects.toThrow(/position of .* is ambiguous/);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.ambiguous_right, ${SCHEMA}.ambiguous_left`,
			);
		}
	});

	it('keeps exact text across two physical stars with compatible string reads (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE ${SCHEMA}.star_numeric (amount numeric);
			INSERT INTO ${SCHEMA}.star_numeric VALUES (9007199254740993.125)`);
		const client = await pool.connect();
		const numericParser = client.getTypeParser(1700, 'text');
		try {
			client.setTypeParser(1700, 'text', Number);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				schemaName: SCHEMA,
			});
			const bigint = createOrm({
				schema: schema({
					star_numeric: {
						amount: { type: 'bigint', dbType: 'numeric', js: 'string' },
					},
				}),
				adapter,
			});
			const decimal = createOrm({
				schema: schema({ star_numeric: { amount: 'decimal' } }),
				adapter,
			});
			const read = bigint
				.select('star_numeric')
				.columns(['*'])
				.unionAll(decimal.select('star_numeric').columns(['*']) as never);
			const described = await pool.query(read.dump().sql);
			expect(described.fields[0]?.dataTypeID).toBe(1700);
			await expect(read.all()).resolves.toStrictEqual([
				{ amount: '9007199254740993.125' },
				{ amount: '9007199254740993.125' },
			]);
		} finally {
			client.setTypeParser(1700, 'text', numericParser);
			client.release();
			await pool.query(`DROP TABLE ${SCHEMA}.star_numeric`);
		}
	});

	it('reads a returned bigint as bigint when the left union column has no conversion (#351)', async () => {
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE ${SCHEMA}.integer_for_star (amount integer);
			CREATE TABLE ${SCHEMA}.bigint_for_star (amount bigint);
			INSERT INTO ${SCHEMA}.integer_for_star VALUES (7);
			INSERT INTO ${SCHEMA}.bigint_for_star VALUES (42)`);
		try {
			const orm = createOrm({
				schema: schema({
					integer_for_star: { amount: 'integer' },
					bigint_for_star: { amount: 'bigint' },
				}),
				adapter: createPgAdapter(pool, { schemaName: SCHEMA }),
			});
			const read = orm
				.select('integer_for_star')
				.columns(['amount'])
				.unionAll(orm.select('bigint_for_star').columns(['*']) as never);
			const described = await pool.query(read.dump().sql);
			expect(described.fields[0]?.dataTypeID).toBe(20);
			await expect(read.all()).resolves.toStrictEqual([
				{ amount: 7n },
				{ amount: 42n },
			]);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.bigint_for_star, ${SCHEMA}.integer_for_star`,
			);
		}
	});

	it('decodes bigint and JSON at distinct public keys despite equal server labels', async () => {
		const adapter = createPgAdapter(await getTestPool(), {
			dbCasing: 'snake_case',
			schemaName: SCHEMA,
		});
		const orm = createOrm({ schema: bigintReadSchema, adapter });
		const prefix = 'x'.repeat(63);
		const bigintKey = `${prefix}a`;
		const jsonKey = `${prefix}b`;
		const read = () =>
			orm
				.select('readings')
				.where(eq('id', 1))
				.columns([
					exprRef('readings.observedAt').as(bigintKey),
					cast(literal('{"n":7}'), 'jsonb').as(jsonKey),
				]);
		const query = adapter.compile(read().plan(), {
			model: bigintReadSchema.model,
		});
		const result = await adapter.executeWithMeta(query);
		expect(result.rows).toEqual([
			{ [bigintKey]: 9007199254740993n, [jsonKey]: { n: 7 } },
		]);
		expect(result.decodedJsonColumns).toEqual({ [jsonKey]: 'json' });
		await expect(
			read().unionAll(read()).orderBy(bigintKey).all(),
		).rejects.toMatchObject({
			code: '42702',
			message: expect.stringContaining('is ambiguous'),
		});

		await expect(
			orm.selectExpression(literal(17).as(bigintKey)).execute(),
		).resolves.toEqual([{ [prefix]: 17 }]);
		const [proto] = await orm
			.select('readings')
			.where(eq('id', 1))
			.columns([cast(literal('{"n":7}'), 'jsonb').as('__proto__')])
			.all();
		expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(proto, '__proto__')?.value).toEqual({
			n: 7,
		});
		const [numericProto] = await orm
			.select('readings')
			.where(eq('id', 1))
			.columns([exprRef('readings.observedAt').as('__proto__')])
			.all();
		expect(Object.getPrototypeOf(numericProto)).toBe(Object.prototype);
		expect(
			Object.getOwnPropertyDescriptor(numericProto, '__proto__')?.value,
		).toBe(9007199254740993n);
	});

	it('rejects distinct server labels with one public key in a set operation', async () => {
		const adapter = createPgAdapter(await getTestPool(), {
			dbCasing: 'snake_case',
			schemaName: SCHEMA,
		});
		const db = schema({ documents: { filePath: 'text' } });
		const orm = createOrm({ schema: db, adapter });
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${SCHEMA}.documents (file_path text);
			INSERT INTO ${SCHEMA}.documents VALUES ('/document');
		`);
		try {
			const read = () =>
				orm.select('documents').columns([
					// @ts-expect-error the declared name is filePath
					exprRef('documents.file_path'),
					literal(7).as('filePath'),
				]);
			await expect(read().unionAll(read()).all()).rejects.toThrow(
				/statement executed.*duplicate public key "filePath"/,
			);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.documents`);
		}
	});

	it('checks the actual result description on a warm cache hit', async () => {
		const pool = await getTestPool();
		const submissions = observeSubmittedQueries(pool);
		const db = schema({
			cacheReadings: {
				id: { type: 'integer', primaryKey: true },
				observedAt: { type: 'bigint', js: 'bigint' },
			},
		});
		await pool.query(`
			CREATE TABLE ${SCHEMA}.cache_readings (id int4, observed_at bigint);
			INSERT INTO ${SCHEMA}.cache_readings VALUES (1, 9007199254740993), (2, 42);
		`);
		try {
			const freshAdapter = () =>
				createPgAdapter(pool, {
					dbCasing: 'snake_case',
					schemaName: SCHEMA,
				});
			const freshOrm = () => createOrm({ schema: db, adapter: freshAdapter() });
			const orm = freshOrm();
			const read = (id: number) =>
				orm.select('cacheReadings').where(eq('id', id)).columns(['*']);
			await expect(read(1).all()).resolves.toEqual([
				{ id: 1, observedAt: 9007199254740993n },
			]);
			const adapter = freshAdapter();
			const original = adapter.compile(read(1).plan(), { model: db.model });
			const bound = rebuildCompiledQuery(original, {
				sql: original.sql,
				parameters: [2],
			});
			await expect(adapter.execute(bound)).resolves.toEqual([
				{ id: 2, observedAt: 42n },
			]);
			expect(() =>
				rebuildCompiledQuery(original, {
					sql: `${original.sql} LIMIT 1`,
					parameters: [2],
				}),
			).toThrow(/result projection/);
			const numeric = schema({
				cacheReadings: {
					id: { type: 'integer', primaryKey: true },
					observedAt: { type: 'bigint', js: 'number' },
				},
			});
			const other = adapter.compile(read(2).plan(), { model: numeric.model });
			expect(other.sql).toBe(original.sql);
			await expect(adapter.execute(bound)).resolves.toEqual([
				{ id: 2, observedAt: 42n },
			]);
			await expect(adapter.execute(other)).resolves.toEqual([
				{ id: 2, observedAt: 42 },
			]);
			await expect(read(2).all()).resolves.toEqual([
				{ id: 2, observedAt: 42n },
			]);
			await expect(read(1).all()).resolves.toEqual([
				{ id: 1, observedAt: 9007199254740993n },
			]);
			const expectedSql = read(1).dump().sql;
			submissions.clear();
			await pool.query(
				`ALTER TABLE ${SCHEMA}.cache_readings ADD COLUMN "observedAt" bigint DEFAULT 0`,
			);
			const cacheBefore = { ...observeCompileCache() };
			await expect(read(1).all()).rejects.toThrow(
				/duplicate public key "observedAt"/,
			);
			const submittedRead = submissions.calls.filter(
				([input]) => submittedQueryText(input) === expectedSql,
			);
			expect(submittedRead).toHaveLength(1);
			expect(submittedRead[0]?.[0]).toMatchObject({
				text: expectedSql,
				values: [1],
			});
			expect(submittedRowMode(submittedRead[0]?.[0])).toBe('array');
			const cacheAfter = observeCompileCache();
			expect(cacheAfter.hits - cacheBefore.hits).toBe(1);
			expect(cacheAfter.compiles - cacheBefore.compiles).toBe(
				process.env.DBSP_COMPILE_CACHE_RECEIPTS ? 1 : 0,
			);
			const cold = freshOrm()
				.select('cacheReadings')
				.where(eq('id', 1))
				.columns(['*']);
			expect(read(1).dump().sql).toBe(expectedSql);
			expect(cold.dump().sql).toBe(expectedSql);
			await expect(cold.all()).rejects.toThrow(
				/duplicate public key "observedAt"/,
			);
			const readSubmissions = submissions.calls
				.map(([input]) => input)
				.filter((input) => submittedQueryText(input) === expectedSql);
			expect(readSubmissions).toHaveLength(2);
			for (const submission of readSubmissions) {
				expect(submission).toMatchObject({
					text: expectedSql,
					values: [1],
				});
				expect(submittedRowMode(submission)).toBe('array');
				expect((submission as { name?: unknown }).name).toBeUndefined();
			}
		} finally {
			submissions.stop();
			await pool.query(`DROP TABLE ${SCHEMA}.cache_readings`);
		}
	});

	it('rejects a RETURNING star collision after the write (#1426)', async () => {
		const pool = await getTestPool();
		const db = schema({
			returningReadings: {
				id: { type: 'integer', primaryKey: true },
				observedAt: { type: 'bigint', js: 'bigint' },
			},
		});
		await pool.query(`
			CREATE TABLE ${SCHEMA}.returning_readings (id int4, observed_at bigint, "observedAt" bigint);
			INSERT INTO ${SCHEMA}.returning_readings VALUES (1, 9007199254740993, 0)
		`);
		try {
			const adapter = createPgAdapter(pool, {
				dbCasing: 'snake_case',
				schemaName: SCHEMA,
			});
			const orm = createOrm({ schema: db, adapter });
			const submittedSql = (
				calls: readonly (readonly unknown[])[],
				sql: string,
			) => calls.filter(([input]) => submittedQueryText(input) === sql);
			const update = orm
				.update('returningReadings')
				.where(eq('id', 1))
				.set({ observedAt: 9n })
				.returning(['*'] as never);
			const submitted = observeSubmittedQueries(pool);
			try {
				await expect(update.execute()).rejects.toThrow(
					/statement executed.*duplicate public key "observedAt"/,
				);
				const updateSql = update.dump().sql;
				expect(submittedSql(submitted.calls, updateSql)).toHaveLength(1);
			} finally {
				submitted.stop();
			}
			expect(
				(
					await pool.query(
						`SELECT observed_at, "observedAt" FROM ${SCHEMA}.returning_readings`,
					)
				).rows,
			).toEqual([{ observed_at: '9', observedAt: '0' }]);
			const client = await pool.connect();
			const clientQueries = vi.spyOn(client, 'query');
			try {
				const borrowed = createOrm({
					schema: db,
					adapter: createPgAdapter(client, {
						borrowedClient: true,
						managedTransactions: true,
						dbCasing: 'snake_case',
						schemaName: SCHEMA,
					}),
				});
				await expect(
					borrowed.transaction((tx) =>
						tx
							.update('returningReadings')
							.where(eq('id', 1))
							.set({ observedAt: 10n })
							.returning(['*'] as never)
							.execute(),
					),
				).rejects.toThrow(
					/statement executed.*duplicate public key "observedAt"/,
				);
				expect(
					clientQueries.mock.calls.filter(([input]) =>
						submittedQueryText(input)?.startsWith('UPDATE '),
					),
				).toHaveLength(1);
			} finally {
				clientQueries.mockRestore();
				client.release();
			}
			expect(
				(
					await pool.query(
						`SELECT observed_at, "observedAt" FROM ${SCHEMA}.returning_readings`,
					)
				).rows,
			).toEqual([{ observed_at: '9', observedAt: '0' }]);
			const emptyUpdate = orm
				.update('returningReadings')
				.where(eq('id', 0))
				.set({ observedAt: 9n })
				.returning(['*'] as never);
			const emptySubmissions = observeSubmittedQueries(pool);
			try {
				await expect(emptyUpdate.execute()).rejects.toThrow(
					/statement executed.*duplicate public key "observedAt"/,
				);
				expect(
					submittedSql(emptySubmissions.calls, emptyUpdate.dump().sql),
				).toHaveLength(1);
			} finally {
				emptySubmissions.stop();
			}
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.returning_readings`);
		}
	});

	it('round-trips an opted-in bigint top-level and inside a to-many include', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);

		const topLevel = (await orm
			.select('readings')
			.where(eq('id', 1))
			.columns(['id', 'observedAt'])
			.execute()) as Array<{ id: number; observedAt: bigint }>;

		expect(topLevel).toHaveLength(1);
		expect(topLevel[0]?.observedAt).toBe(WRITTEN_BIGINT);
		await expect(
			orm
				.select('readings')
				.where(eq('id', 1))
				.columns([cast(exprRef('observedAt'), 'text')])
				.all(),
		).resolves.toEqual([{ observedAt: '9007199254740993' }]);

		const included = (await orm
			.select('accounts')
			.where(eq('id', 1))
			.include('readings')
			.columns(['id', 'name'])
			.execute()) as Array<{
			id: number;
			name: string;
			readings: Array<{ id: number; observedAt: bigint; safeMetric: number }>;
		}>;

		expect(included).toHaveLength(1);
		expect(
			included[0]?.readings.map((reading) => reading.observedAt),
		).toContain(WRITTEN_BIGINT);
	});

	it('decodes an opted-in bigint on a compiled read hit', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const read = (scope: typeof orm, id: number) =>
			scope
				.select('readings')
				.columns(['id', 'observedAt'])
				.where(eq('id', id));
		expect(await read(orm, 1).all()).toEqual([
			{ id: 1, observedAt: WRITTEN_BIGINT },
		]);
		expect(await read(orm, 999).all()).toEqual([]);
		const counts = observeCompileCache();
		const hits = counts.hits;
		const rollback = new Error('test rollback');
		await expect(
			orm.transaction(async (tx) => {
				await tx
					.sql(`UPDATE ${SCHEMA}.readings SET observed_at = $1 WHERE id = $2`, [
						WRITTEN_BIGINT + 1n,
						1,
					])
					.execute();
				expect(await read(tx, 1).all()).toEqual([
					{ id: 1, observedAt: WRITTEN_BIGINT + 1n },
				]);
				throw rollback;
			}),
		).rejects.toBe(rollback);
		await orm.withPinnedConnection(async (pinned) => {
			expect(await read(pinned, 1).all()).toEqual([
				{ id: 1, observedAt: WRITTEN_BIGINT },
			]);
		});
		expect(counts.hits - hits).toBe(2);
	});

	it('keeps the bigint read type of a column referenced through chained CTEs', async () => {
		const adapter = await getTestAdapter();
		const raw = {
			kind: 'simpleCte' as const,
			name: 'raw',
			query: {
				type: 'select' as const,
				from: 'readings',
				select: { type: 'fields' as const, fields: ['id', 'observedAt'] },
				where: eq('id', 1),
			},
		};
		const read = async (
			columns: readonly Record<string, unknown>[],
			outer: string,
		) => {
			const compiled = adapter.compileCteQuery(
				{
					kind: 'cteQuery',
					ctes: [
						raw,
						{
							kind: 'simpleCte',
							name: 'x',
							query: {
								type: 'select',
								from: 'raw',
								select: { type: 'expressions', columns },
							} as never,
						},
					],
					query: {
						type: 'select',
						from: 'x',
						select: { type: 'fields', fields: [outer] },
					},
				},
				{ model: bigintReadSchema.model, schemaName: SCHEMA },
			);
			return { sql: compiled.sql, rows: await adapter.execute(compiled) };
		};

		const aliased = await read(
			[{ kind: 'ref', column: 'raw.observedAt', as: 'value' }],
			'value',
		);
		expect(aliased.sql).toBe(
			`WITH raw AS (SELECT readings.id, readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1), x AS (SELECT raw.observed_at AS value FROM raw) SELECT x.value FROM x`,
		);
		expect(aliased.rows).toEqual([{ value: WRITTEN_BIGINT }]);

		const unaliased = await read(
			[
				{ kind: 'column', column: 'id' },
				{ kind: 'ref', column: 'raw.observedAt' },
			],
			'observedAt',
		);
		expect(unaliased.sql).toBe(
			`WITH raw AS (SELECT readings.id, readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1), x AS (SELECT raw.id, raw.observed_at FROM raw) SELECT x.observed_at FROM x`,
		);
		expect(unaliased.rows).toEqual([{ observedAt: WRITTEN_BIGINT }]);
	});

	it('reads a column through a join alias with the read type of the aliased table (#1233)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		// `accounts` is the alias of the readings table here; the accounts table
		// itself is joined as `a`.
		const query = orm
			.select('readings')
			.columns(['id', exprRef('accounts.observedAt').as('observed')])
			.join('readings', {
				as: 'accounts',
				on: eq('readings.id', exprRef('accounts.id')),
			})
			.join('accounts', {
				as: 'a',
				on: eq('readings.accountId', exprRef('a.id')),
			})
			.where(eq('readings.id', 1));
		expect(query.dump().sql).toBe(
			`SELECT readings.id, accounts.observed_at AS observed FROM ${SCHEMA}.readings JOIN ${SCHEMA}.readings AS accounts ON readings.id = accounts.id JOIN ${SCHEMA}.accounts AS a ON readings.account_id = a.id WHERE readings.id = $1`,
		);
		expect(await query.execute()).toEqual([
			{ id: 1, observed: WRITTEN_BIGINT },
		]);
	});

	it('converts through UNION when every branch has the same js read type, and reads the default when they differ (#352)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const agree = orm
			.select('readings')
			.columns(['observedAt'])
			.where(eq('id', 1))
			.union(orm.select('readings').columns(['observedAt']).where(eq('id', 2)));
		expect(agree.dump().sql).toBe(
			`SELECT readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION SELECT readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $2`,
		);
		expect(await agree.all()).toEqual([{ observedAt: WRITTEN_BIGINT }]);
		const computed = (value: number) =>
			orm
				.select('readings')
				.columns(['observedAt', cast(literal(value), 'integer')])
				.where(eq('id', 1));
		await expect(computed(17).unionAll(computed(19)).all()).resolves.toEqual([
			{ observedAt: 9007199254740993n, int4: 17 },
			{ observedAt: 9007199254740993n, int4: 19 },
		]);

		const disagree = orm
			.select('readings')
			.columns(['observedAt'])
			.where(eq('id', 1))
			.unionAll(
				// The branches select different columns on purpose.
				orm
					.select('readings')
					.columns(['safeMetric'])
					.where(eq('id', 1)) as never,
			);
		expect(disagree.dump().sql).toBe(
			`SELECT readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION ALL SELECT readings.safe_metric FROM ${SCHEMA}.readings WHERE readings.id = $2`,
		);
		const rows = (await disagree.all()) as unknown as { observedAt: bigint }[];
		expect(
			rows.sort((left, right) => (left.observedAt < right.observedAt ? -1 : 1)),
		).toEqual([{ observedAt: 42n }, { observedAt: WRITTEN_BIGINT }]);
	});

	it('converts through WITH RECURSIVE when anchor and step agree on the js read type (#352)', async () => {
		const adapter = await getTestAdapter();
		// The step reads the CTE, which the schema does not declare.
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		) as any;
		const chain = orm
			.recursive('chain', {
				base: orm
					.select('readings')
					.columns(['id', 'observedAt'])
					.where(eq('id', 1)),
				step: orm
					.select('chain')
					.columns(['id', 'observedAt'])
					.where(eq('id', 0)),
			})
			.columns(['observedAt']);
		expect(chain.dump().sql).toBe(
			`WITH RECURSIVE chain AS (SELECT readings.id, readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION ALL SELECT chain.id, chain.observed_at FROM chain WHERE chain.id = $2) SELECT chain.observed_at FROM chain`,
		);
		expect(await chain.all()).toEqual([{ observedAt: WRITTEN_BIGINT }]);
	});

	it('keeps the merged public key and read type in a recursive wildcard (#1470)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const chain = orm
			.recursive('chain', {
				base: orm.select('readings').columns(['observedAt']).where(eq('id', 1)),
				// The recursive name is defined by this CTE and is not in the model.
				step: (orm as any)
					.select('chain')
					.columns(['observedAt'])
					.where(eq('observedAt', 0n)),
			})
			.columns(['*']);
		expect(chain.dump().sql).toBe(
			`WITH RECURSIVE chain AS (SELECT readings.observed_at FROM ${SCHEMA}.readings WHERE readings.id = $1 UNION ALL SELECT chain.observed_at FROM chain WHERE chain.observed_at = $2) SELECT chain.* FROM chain`,
		);
		expect(await chain.all()).toEqual([{ observedAt: 9007199254740993n }]);
	});

	it('gives an explicit recursive CTE star the same keys as an implicit star (#1478)', async () => {
		const pool = await getTestPool();
		const db = schema({
			star_readings: {
				id: 'integer',
				observedAt: { type: 'bigint', js: 'bigint' },
			},
		});
		const adapter = createPgAdapter(pool, {
			schemaName: SCHEMA,
			dbCasing: 'snake_case',
		});
		await pool.query(`CREATE TABLE ${SCHEMA}.star_readings (id int4, observed_at bigint);
			INSERT INTO ${SCHEMA}.star_readings VALUES (1, 42);`);
		try {
			const ctes = [
				{
					kind: 'rawCte',
					name: 'chain',
					unionAll: true,
					base: {
						type: 'select',
						from: 'star_readings',
						select: {
							type: 'expressions',
							columns: [
								{ kind: 'column', column: '*' },
								{ kind: 'ref', column: 'star_readings.observedAt', as: 'tail' },
							],
						},
						where: eq('id', 1),
					},
					step: {
						type: 'select',
						from: 'chain',
						select: { type: 'fields', fields: ['id', 'observedAt', 'tail'] },
						where: eq('id', 0),
					},
				},
			];
			const compile = (select: { type: string; fields?: string[] }) =>
				adapter.compileCteQuery(
					{
						kind: 'cteQuery',
						ctes,
						query: { type: 'select', from: 'chain', select },
					} as never,
					{ model: db.model, schemaName: SCHEMA },
				);
			const implicit = compile({ type: 'all' });
			const explicit = compile({ type: 'fields', fields: ['*'] });
			expect(explicit.sql).toBe(implicit.sql);
			const expected = [{ id: 1, observedAt: 42n, tail: 42n }];
			await expect(adapter.execute(implicit)).resolves.toEqual(expected);
			await expect(adapter.execute(explicit)).resolves.toEqual(expected);
		} finally {
			await pool.query(`DROP TABLE ${SCHEMA}.star_readings`);
		}
	});

	it('binds an EXISTS target instead of a CTE star source (#1478)', async () => {
		const adapter = createPgAdapter(await getTestPool(), {
			schemaName: SCHEMA,
			dbCasing: 'snake_case',
		});
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'read_source',
						query: {
							type: 'select',
							from: 'readings',
							select: { type: 'all' },
							where: eq('id', 1),
						},
					},
				],
				query: {
					type: 'select',
					from: 'read_source',
					select: { type: 'fields', fields: ['*'] },
					existsWrap: true,
				},
			} as never,
			{ model: bigintReadSchema.model, schemaName: SCHEMA },
		);
		expect(compiled.sql).toBe(
			`WITH read_source AS (SELECT readings.* FROM ${SCHEMA}.readings WHERE readings.id = $1) SELECT EXISTS (SELECT 1 FROM read_source) AS "exists"`,
		);
		expect(compiled.parameters).toEqual([1]);
		await expect(adapter.execute(compiled)).resolves.toEqual([
			{ exists: true },
		]);
	});

	it('keeps converted and driver-owned values through NQL CTE and set leaves', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const cte = orm.nql`with relay as (readings | where id = 1 | select observedAt, 17 as trailer)
relay | select trailer, observedAt`;
		await expect(cte.all()).resolves.toEqual([
			{ trailer: 17, observedAt: 9007199254740993n },
		]);
		const set = orm.nql`readings | where id = 1 | select observedAt, 17 as trailer
| union all (readings | where id = 1 | select observedAt, 17 as trailer)`;
		await expect(set.all()).resolves.toEqual([
			{ observedAt: 9007199254740993n, trailer: 17 },
			{ observedAt: 9007199254740993n, trailer: 17 },
		]);
	});

	it('keeps NQL RETURNING types after a filtered write source rewrite', async () => {
		const pool = await getTestPool();
		const db = schema({
			metric_feed: {
				id: { type: 'integer', primaryKey: true },
				observedAt: { type: 'bigint', js: 'bigint' },
				label: 'text',
			},
			metric_archive: {
				id: { type: 'integer', primaryKey: true },
				observedAt: { type: 'bigint', js: 'bigint' },
				label: 'text',
			},
		});
		await pool.query(`
			CREATE TABLE ${SCHEMA}.metric_feed (id int4 PRIMARY KEY, "observedAt" bigint, label text);
			INSERT INTO ${SCHEMA}.metric_feed VALUES (1, 9007199254740993, 'keep'), (2, 42, 'drop');
			CREATE TABLE ${SCHEMA}.metric_archive (id int4 PRIMARY KEY, "observedAt" bigint, label text);
		`);
		try {
			const parsed = compileNql(
				'insert into metric_archive from metric_feed | select id, observedAt, label',
				db.model,
			);
			expect(parsed.errors).toEqual([]);
			const adapter = createPgAdapter(pool, { schemaName: SCHEMA });
			const compiled = adapter.compile(parsed.ast!, {
				model: db.model,
				defaultFilters: { metric_feed: eq('label', 'keep') },
			});
			await expect(adapter.execute(compiled)).resolves.toEqual([
				{ id: 1, observedAt: 9007199254740993n, label: 'keep' },
			]);
		} finally {
			await pool.query(
				`DROP TABLE ${SCHEMA}.metric_archive, ${SCHEMA}.metric_feed`,
			);
		}
	});

	it('throws when js:number would lose bigint precision', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);

		await expect(
			orm
				.select('readings')
				.where(eq('id', 2))
				.columns(['safeMetric'])
				.execute(),
		).rejects.toThrow(RangeError);
	});
	it('commits writes before and after a caught stream conversion error (#1434)', async () => {
		const pool = await getTestPool();
		const orm = createOrm({
			schema: bigintReadSchema,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const accounts = sql.ref(`${SCHEMA}.accounts`);
		const selectAccounts = sql`
			SELECT id, name FROM ${accounts}
			WHERE id IN (${41}, ${42}) ORDER BY id
		`;
		await sql`
			INSERT INTO ${accounts} (id, name)
			VALUES (${41}, ${'initial'}), (${42}, ${'initial'})
		`.execute(pool);

		const verificationPool = new pg.Pool({ ...pool.options, max: 1 });
		try {
			await orm.transaction(async (tx) => {
				await tx
					.update('accounts')
					.where(eq('id', 41))
					.set({ name: 'before' })
					.execute();

				const rows = tx
					.select('readings')
					.columns(['id', 'safeMetric'])
					.orderBy('id')
					.stream({ chunkSize: 1 });
				await expect(rows.next()).resolves.toEqual({
					done: false,
					value: { id: 1, safeMetric: 42 },
				});
				expect(await tx.sql('SELECT name FROM pg_cursors').all()).toHaveLength(
					1,
				);
				await expect(rows.next()).rejects.toThrow(RangeError);
				expect(await tx.sql('SELECT name FROM pg_cursors').all()).toEqual([]);
				await expect(rows.next()).resolves.toEqual({
					done: true,
					value: undefined,
				});

				await tx
					.update('accounts')
					.where(eq('id', 42))
					.set({ name: 'after' })
					.execute();

				expect((await selectAccounts.execute(pool)).rows).toEqual([
					{ id: 41, name: 'initial' },
					{ id: 42, name: 'initial' },
				]);
			});

			expect((await selectAccounts.execute(verificationPool)).rows).toEqual([
				{ id: 41, name: 'before' },
				{ id: 42, name: 'after' },
			]);
		} finally {
			await verificationPool.end();
			await sql`DELETE FROM ${accounts} WHERE id IN (${41}, ${42})`.execute(
				pool,
			);
		}
	});

	it('closes the failed cursor and preserves the surrounding transaction when caught', async () => {
		const pool = await getTestPool();
		const oneConnection = new pg.Pool({ ...pool.options, max: 1 });
		const orm = createOrm({
			schema: bigintReadSchema,
			adapter: createPgAdapter(oneConnection, {
				dbCasing: 'snake_case',
				schemaName: SCHEMA,
			}),
		});
		const accounts = sql.ref(`${SCHEMA}.accounts`);
		const persisted = sql`SELECT id, name FROM ${accounts} WHERE id IN (43, 45) ORDER BY id`;
		const failure = /duplicate public key "int4"/;
		try {
			await sql`INSERT INTO ${accounts} VALUES (43, 'initial'), (45, 'initial')`.execute(
				pool,
			);
			const conflicting = (root: typeof orm, id: number) =>
				root
					.select('readings')
					.where(eq('id', id))
					.columns([cast(literal(1), 'integer'), cast(literal(2), 'integer')])
					.stream({ chunkSize: 1 });
			const refuse = async (
				stream: ReturnType<typeof conflicting>,
				beforeReturn?: () => Promise<void>,
			) => {
				try {
					await expect(stream.next()).rejects.toThrow(failure);
					await beforeReturn?.();
				} finally {
					await stream.return?.();
				}
			};
			const pid = (
				await oneConnection.query<{ pid: number }>(
					'SELECT pg_backend_pid()::int AS pid',
				)
			).rows[0]?.pid;
			expect(pid).toEqual(expect.any(Number));
			for (const id of [1, 0]) {
				await refuse(conflicting(orm, id));
				const state = (
					await pool.query<{ state: string }>(
						'SELECT state FROM pg_stat_activity WHERE pid = $1',
						[pid],
					)
				).rows[0]?.state;
				expect(state).toBe('idle');
			}
			const unique = orm
				.select('readings')
				.where(eq('id', 1))
				.columns(['observedAt'])
				.stream();
			try {
				await expect(unique.next()).resolves.toEqual({
					done: false,
					value: { observedAt: 9007199254740993n },
				});
			} finally {
				await unique.return?.();
			}

			const observedClient = await oneConnection.connect();
			const cursorQueries = vi.spyOn(observedClient, 'query');
			observedClient.release();
			await orm.transaction(async (tx) => {
				await tx
					.update('accounts')
					.where(eq('id', 43))
					.set({ name: 'before' })
					.execute();
				await refuse(conflicting(tx, 1), async () => {
					expect(
						cursorQueries.mock.calls.some(([input]) =>
							submittedQueryText(input)?.startsWith('FETCH '),
						),
					).toBe(true);
					await expect(
						tx.sql('SELECT name FROM pg_cursors').all(),
					).resolves.toEqual([]);
				});
				expect((await persisted.execute(pool)).rows).toEqual([
					{ id: 43, name: 'initial' },
					{ id: 45, name: 'initial' },
				]);
				await tx
					.update('accounts')
					.where(eq('id', 45))
					.set({ name: 'after' })
					.execute();
			});
			cursorQueries.mockRestore();
			expect((await persisted.execute(pool)).rows).toEqual([
				{ id: 43, name: 'before' },
				{ id: 45, name: 'after' },
			]);
			await expect(
				orm.transaction(async (tx) => {
					await tx
						.update('accounts')
						.where(eq('id', 43))
						.set({ name: 'rolled back' })
						.execute();
					await conflicting(tx, 1).next();
				}),
			).rejects.toThrow(failure);
			expect((await persisted.execute(pool)).rows).toEqual([
				{ id: 43, name: 'before' },
				{ id: 45, name: 'after' },
			]);
		} finally {
			await oneConnection.end();
			await sql`DELETE FROM ${accounts} WHERE id IN (43, 45)`.execute(pool);
		}
	});

	it('keeps a bigint read type on an ordered, capped set operation (#271)', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: bigintReadSchema, adapter }).withSchema(
			SCHEMA,
		);
		const arm = (id: number) =>
			orm.select('readings').where(eq('id', id)).columns(['id', 'observedAt']);
		const rows = (await arm(1)
			.unionAll(arm(2))
			.orderBy('id', 'desc')
			.limit(2)
			.all()) as Array<{ id: number; observedAt: bigint }>;
		expect(rows).toEqual([
			{ id: 2, observedAt: WRITTEN_BIGINT },
			{ id: 1, observedAt: WRITTEN_BIGINT },
		]);
	});

	describe('first() row limits (#1279)', () => {
		const selectSql =
			'SELECT readings.id, readings.observed_at FROM bigint_js_read_type_e2e.readings WHERE readings.id >= $1 ORDER BY readings.id ASC';
		const setSql =
			'SELECT readings.id, readings.observed_at FROM bigint_js_read_type_e2e.readings WHERE readings.id = $1 UNION ALL SELECT readings.id, readings.observed_at FROM bigint_js_read_type_e2e.readings WHERE readings.id = $2 ORDER BY id DESC';
		const row1 = { id: 1, observedAt: 9_007_199_254_740_993n };
		const row2 = { id: 2, observedAt: 9_007_199_254_740_993n };
		class BoundReadLimit {
			readonly value = 6;
			get kind(): 'param' {
				return 'param';
			}
		}

		async function firstReads(hooks?: ReturnType<typeof createHookManager>) {
			const adapter = createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
				schemaName: SCHEMA,
			});
			const execute = vi.spyOn(adapter, 'execute');
			const orm = createOrm({
				schema: bigintReadSchema,
				adapter,
				...(hooks !== undefined && { hooks }),
			});
			const base = orm.select('readings').columns(['id', 'observedAt']);
			return {
				execute,
				select: base.where(gte('id', 1)).orderBy('id'),
				set: base
					.where(eq('id', 1))
					.unionAll(base.where(eq('id', 2)))
					.orderBy('id', 'desc'),
			};
		}

		it.each([
			{
				kind: 'select',
				sql: selectSql,
				params: [1],
				first: row1,
				second: row2,
			},
			{ kind: 'set', sql: setSql, params: [1, 2], first: row2, second: row1 },
		] as const)(
			'caps a $kind read and respects offset and limit zero',
			async (testCase) => {
				const { execute, ...reads } = await firstReads();
				const builder = reads[testCase.kind];
				await expect(builder.first()).resolves.toEqual(testCase.first);
				await expect(builder.limit(6).offset(1).first()).resolves.toEqual(
					testCase.second,
				);
				await expect(builder.limit(0).first()).resolves.toBeUndefined();
				expect(execute).toHaveBeenNthCalledWith(
					1,
					expect.objectContaining({
						sql: `${testCase.sql} LIMIT 1`,
						parameters: testCase.params,
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({
						sql: `${testCase.sql} LIMIT 1 OFFSET 1`,
						parameters: testCase.params,
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					3,
					expect.objectContaining({
						sql: `${testCase.sql} LIMIT 0`,
						parameters: testCase.params,
					}),
				);
			},
		);

		it.each([
			{
				kind: 'numeric',
				limit: 6,
				sql: `${selectSql} LIMIT 1 OFFSET 1`,
				params: [1],
			},
			{
				kind: 'bound',
				limit: new BoundReadLimit(),
				sql: `${selectSql} LIMIT $2 OFFSET 1`,
				params: [1, 1],
			},
		] as const)(
			'caps an effective $kind limit with beforeQuery alone',
			async (testCase) => {
				const readTypes: string[] = [];
				const hooks = createHookManager().beforeQuery((ctx) => {
					readTypes.push(ctx.resultType);
					return ctx.fixed
						? ctx
						: {
								...ctx,
								intent: {
									...ctx.intent,
									limit: testCase.limit,
									offset: 1,
								},
							};
				});
				const { execute, select, set } = await firstReads(hooks);
				await expect(select.first()).resolves.toEqual(row2);
				await expect(set.offset(1).first()).resolves.toEqual(row1);
				expect(readTypes).toEqual(['first', 'first']);
				expect(execute).toHaveBeenNthCalledWith(
					1,
					expect.objectContaining({
						sql: testCase.sql,
						parameters: testCase.params,
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({
						sql: `${setSql} LIMIT 1 OFFSET 1`,
						parameters: [1, 2],
					}),
				);
			},
		);

		it('preserves an opaque bound LIMIT from beforeQuery', async () => {
			const hooks = createHookManager().beforeQuery((ctx) => ({
				...ctx,
				intent: { ...ctx.intent, limit: { kind: 'param', value: '0' } },
			}));
			const { execute, select } = await firstReads(hooks);
			await expect(select.first()).resolves.toBeUndefined();
			expect(execute).toHaveBeenCalledWith(
				expect.objectContaining({
					sql: `${selectSql} LIMIT $2`,
					parameters: [1, '0'],
				}),
			);
		});

		it.each(['observer', 'transformer'] as const)(
			'keeps the full rows for an afterQuery %s',
			async (kind) => {
				const observed: { resultType: string; rows: unknown }[] = [];
				const record = (ctx: QueryHookContext, rows: unknown) => {
					observed.push({ resultType: ctx.resultType, rows });
				};
				const manager = createHookManager();
				const hooks =
					kind === 'observer'
						? manager.observeAfterQuery(record)
						: manager.afterQuery((ctx, rows) => {
								record(ctx, rows);
								return Array.isArray(rows)
									? ([...rows].reverse() as typeof rows)
									: rows;
							});
				const { execute, select, set } = await firstReads(hooks);
				const results = [await select.first(), await set.first()];
				expect(observed).toEqual([
					{ resultType: 'first', rows: [row1, row2] },
					{ resultType: 'first', rows: [row2, row1] },
				]);
				expect(results).toEqual(
					kind === 'observer' ? [row1, row2] : [row2, row1],
				);
				expect(execute).toHaveBeenNthCalledWith(
					1,
					expect.objectContaining({
						sql: selectSql,
						parameters: [1],
					}),
				);
				expect(execute).toHaveBeenNthCalledWith(
					2,
					expect.objectContaining({
						sql: setSql,
						parameters: [1, 2],
					}),
				);
			},
		);
	});
});

// Characterisation: the rows a query over a local relation returns today
// (#1237). A name with an issue number pins a defect that issue fixes.
describe('characterisation: values read through local relations (#1237)', () => {
	const LOCAL = 'local_relation_reads_e2e';
	const localSchema = schema({
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			amount: { type: 'bigint', js: 'bigint' },
			observedAt: { type: 'bigint', js: 'bigint' },
		},
		authors: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			lower: { type: 'bigint', js: 'bigint' },
		},
		author_meta: {
			code: { type: 'text', primaryKey: true },
			authorId: 'integer',
		},
		snake_authors: {
			id: { type: 'integer', primaryKey: true },
			observedAt: { type: 'bigint', js: 'bigint' },
		},
		snake_articles: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('snake_authors', { as: 'author' }),
		},
		articles: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			authorId: ref('authors', { as: 'author' }),
			editorId: ref('authors', { as: 'editor' }),
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'authored' }),
			amount: { type: 'bigint', js: 'bigint' },
		},
	});
	const local = async () => {
		const adapter = createPgAdapter(await getTestPool(), {
			model: localSchema.model,
			schemaName: LOCAL,
		});
		return {
			adapter,
			orm: createOrm({
				schema: localSchema,
				adapter,
			}) as any,
		};
	};
	const modelWithIncludeStrategy = (
		strategy: 'join' | 'lateral' | 'json_agg',
	) =>
		new Proxy(localSchema.model, {
			get(target, property) {
				if (property === 'getRelation')
					return (name: string) => {
						const relation = target.getRelation(name);
						return relation?.name === 'author'
							? { ...relation, includeStrategy: strategy }
							: relation;
					};
				if (property === 'getRelationsFrom')
					return (name: string) =>
						target
							.getRelationsFrom(name)
							.map((relation) =>
								relation.name === 'author'
									? { ...relation, includeStrategy: strategy }
									: relation,
							);
				const value = Reflect.get(target, property, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	const localWithIncludeStrategy = async (
		strategy: 'join' | 'lateral' | 'json_agg',
		dbCasing?: 'snake_case',
	) => {
		const model = modelWithIncludeStrategy(strategy);
		return createOrm({
			model,
			adapter: createPgAdapter(await getTestPool(), {
				model,
				schemaName: LOCAL,
				...(dbCasing !== undefined && { dbCasing }),
			}),
		}) as any;
	};

	beforeAll(async () => {
		await dropSchema(LOCAL);
		await createSchema(LOCAL);
		const pool = await getTestPool();
		await pool.query(`
			CREATE TABLE ${LOCAL}.users (id int PRIMARY KEY, name text, amount bigint, "observedAt" bigint);
			INSERT INTO ${LOCAL}.users VALUES (1, 'ADA', ${WRITTEN_BIGINT}, ${WRITTEN_BIGINT});
			CREATE TABLE ${LOCAL}.authors (id int PRIMARY KEY, name text, lower bigint, extra text);
			INSERT INTO ${LOCAL}.authors VALUES (1, 'ADA', ${WRITTEN_BIGINT}, 'server-extra');
			CREATE TABLE ${LOCAL}.author_meta (code text PRIMARY KEY, "authorId" int, other_extra text);
			INSERT INTO ${LOCAL}.author_meta VALUES ('a', 1, 'other-server-extra');
			CREATE TABLE ${LOCAL}.snake_authors (id int PRIMARY KEY, observed_at bigint, "observedAt" bigint, blob bytea);
			INSERT INTO ${LOCAL}.snake_authors VALUES (1, ${WRITTEN_BIGINT}, 42, decode('00ff', 'hex'));
			CREATE TABLE ${LOCAL}.snake_articles (id int PRIMARY KEY, author_id int);
			INSERT INTO ${LOCAL}.snake_articles VALUES (1, 1);
			CREATE TABLE ${LOCAL}.articles (id int PRIMARY KEY, title text, "authorId" int, "editorId" int);
			INSERT INTO ${LOCAL}.articles VALUES (10, 't', 1, 1);
			CREATE TABLE ${LOCAL}.posts (id int PRIMARY KEY, "authorId" int, amount bigint);
			INSERT INTO ${LOCAL}.posts VALUES (10, 1, 39), (11, 1, 42);
		`);
	});

	afterAll(async () => {
		await dropSchema(LOCAL);
		await closeTestDb();
	});

	it("requires an alias for a body's expression in a star include payload", async () => {
		const { orm } = await local();
		await expect(
			orm.nql`with authors as (authors | select id, lower(name))
articles | select title, author.*`.all(),
		).rejects.toThrow(/unnamed expression/);
		expect(
			await orm.nql`with authors as (authors | select id, lower(name) as nickname)
articles | select title, author.*`.all(),
		).toEqual([{ title: 't', author: { id: 1, nickname: 'ada' } }]);
	});

	it("requires an alias for a body's named relation column", async () => {
		const { orm } = await local();
		await expect(
			orm.nql`with authors as (authors | select id, lower(name))
articles | select title, author.lower`.all(),
		).rejects.toThrow(/does not project 'lower'/);
		expect(
			await orm.nql`with authors as (authors | select id, lower(name))
authors | select *`.all(),
		).toEqual([{ id: 1, lower: 'ada' }]);
	});

	it('preserves undeclared server keys in a local physical-star include (#1499)', async () => {
		const pool = await getTestPool();
		const partialSchema = schema({
			authors: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
			},
			articles: {
				id: { type: 'integer', primaryKey: true },
				title: 'text',
				authorId: ref('authors', { as: 'author' }),
			},
		});
		const adapter = createPgAdapter(pool, {
			model: partialSchema.model,
			schemaName: LOCAL,
		});
		const orm = createOrm({
			schema: partialSchema,
			adapter,
		}) as any;
		const root = await orm.select('authors').columns(['*']).all();
		expect(root[0]).toMatchObject({ extra: 'server-extra' });
		const read = orm.nql`with authors as (authors | select *)
articles | select title, author.*`;
		expect([read.dump().sql, read.dump().params]).toStrictEqual([
			"WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, COALESCE((SELECT json_agg(jsonb_build_array(to_jsonb(__t__.*), jsonb_build_object('id', __t__.id, 'name', __t__.name)) ORDER BY __t__.id ASC NULLS LAST) FROM authors AS __t__ WHERE __t__.id = articles.\"authorId\"), '[]'::json) AS author_json FROM local_relation_reads_e2e.articles",
			[],
		]);
		expect(await read.all()).toEqual([
			{
				title: 't',
				author: {
					id: 1,
					name: 'ADA',
					lower: 9_007_199_254_740_992,
					extra: 'server-extra',
				},
			},
		]);
		await pool.query(`
			ALTER TABLE ${LOCAL}.authors ADD COLUMN __t__ text DEFAULT 'shadow';
			ALTER TABLE ${LOCAL}.authors ADD COLUMN undeclared_time timestamptz DEFAULT '2020-01-02 03:04:05+00';
		`);
		try {
			const rootWithHomonym = await orm.select('authors').columns(['*']).all();
			expect(rootWithHomonym[0]).toMatchObject({ __t__: 'shadow' });
			expect(rootWithHomonym[0].undeclared_time).toEqual(
				new Date('2020-01-02T03:04:05.000Z'),
			);
			expect(
				await orm.nql`with authors as (authors | select *)
articles | select title, author.*`.all(),
			).toEqual([
				{
					title: 't',
					author: {
						id: 1,
						name: 'ADA',
						lower: 9_007_199_254_740_992,
						extra: 'server-extra',
						__t__: 'shadow',
						undeclared_time: '2020-01-02T03:04:05+00:00',
					},
				},
			]);
		} finally {
			await pool.query(`
				ALTER TABLE ${LOCAL}.authors DROP COLUMN undeclared_time;
				ALTER TABLE ${LOCAL}.authors DROP COLUMN __t__;
			`);
		}
	});

	it('keeps a local physical-star include under its relation key (#1517)', async () => {
		const { orm } = await local();
		const rows = await orm.nql`with authors as (authors | select *)
articles | select title, author.*`.all();
		expect(rows).toMatchObject([
			{
				title: 't',
				author: {
					id: 1,
					name: 'ADA',
					lower: WRITTEN_BIGINT,
				},
			},
		]);
		expect(Object.hasOwn(rows[0], 'lower')).toBe(false);
	});

	it('keeps a root alias outside an open local include (#1535)', async () => {
		const { orm } = await local();
		const read = (owner: any) =>
			owner.nql`with authors as (authors | select *)
articles | select title as "author.rootValue", author.*`.all();
		const expected = [
			{
				'author.rootValue': 't',
				author: {
					id: 1,
					name: 'ADA',
					lower: WRITTEN_BIGINT,
					extra: 'server-extra',
				},
			},
		];
		expect(await read(orm)).toEqual(expected);
		for (const strategy of ['join', 'lateral'] as const)
			expect(await read(await localWithIncludeStrategy(strategy))).toEqual(
				expected,
			);
	});

	it('nests a JOIN child inside its open local parent (#1546)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_profiles (id int PRIMARY KEY, label text);
				CREATE TEMP TABLE p03_open_authors (id int PRIMARY KEY, name text, extra text, "profileId" int);
				CREATE TEMP TABLE p03_open_articles (id int PRIMARY KEY, title text, "authorId" int);
				INSERT INTO p03_profiles VALUES (2, 'expert');
				INSERT INTO p03_open_authors VALUES (1, 'ADA', 'server-extra', 2);
				INSERT INTO p03_open_articles VALUES (10, 't', 1);
			`);
			const definition = schema({
				p03_profiles: {
					id: { type: 'integer', primaryKey: true },
					label: 'text',
				},
				p03_open_authors: {
					id: { type: 'integer', primaryKey: true },
					name: 'text',
					profileId: ref('p03_profiles', { as: 'profile' }),
				},
				p03_open_articles: {
					id: { type: 'integer', primaryKey: true },
					title: 'text',
					authorId: ref('p03_open_authors', { as: 'author' }),
				},
			});
			const model = new Proxy(definition.model, {
				get(target, property) {
					if (property === 'getRelation')
						return (name: string) => {
							const relation = target.getRelation(name);
							return relation
								? { ...relation, includeStrategy: 'join' as const }
								: relation;
						};
					if (property === 'getRelationsFrom')
						return (name: string) =>
							target.getRelationsFrom(name).map((relation) => ({
								...relation,
								includeStrategy: 'join' as const,
							}));
					const value = Reflect.get(target, property, target);
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
			const orm = createOrm({
				model,
				adapter: createPgAdapter(client, { borrowedClient: true, model }),
			}) as any;
			const read = orm.nql`with p03_open_authors as (p03_open_authors | select *)
p03_open_articles | select title, author.*, author.profile.*`;
			await expect(read.all()).resolves.toEqual([
				{
					title: 't',
					author: {
						id: 1,
						name: 'ADA',
						extra: 'server-extra',
						profileId: 2,
						profile: { id: 2, label: 'expert' },
					},
				},
			]);
			const openChild = orm.nql`with p03_profiles as (p03_profiles | select *), p03_open_authors as (p03_open_authors | select *)
p03_open_articles | select title, author.*, author.profile.*`;
			expect([openChild.dump().sql, openChild.dump().params]).toStrictEqual([
				'WITH p03_profiles AS (SELECT p03_profiles.* FROM p03_profiles), p03_open_authors AS (SELECT p03_open_authors.* FROM p03_open_authors) SELECT p03_open_articles.title, author.*, author.id AS __dbsp_presence_author, profile.*, profile.id AS "__dbsp_presence_author.profile" FROM p03_open_articles JOIN p03_open_authors AS author ON p03_open_articles."authorId" = author.id JOIN p03_profiles AS profile ON author."profileId" = profile.id',
				[],
			]);
			await expect(openChild.all()).resolves.toEqual([
				{
					title: 't',
					author: {
						id: 1,
						name: 'ADA',
						extra: 'server-extra',
						profileId: 2,
						profile: { id: 2, label: 'expert' },
					},
				},
			]);
		} finally {
			client.release(true);
		}
	});

	it('refuses an unnamed expression through a local star relay (#1536)', async () => {
		const { orm } = await local();
		await expect(
			orm.nql`with raw_authors as (authors | select id, lower(name)), authors as (raw_authors | select *)
articles | select title, author.*`.all(),
		).rejects.toThrow(/cannot enumerate an unnamed expression/);
	});

	it('reads a local homonym from a later NQL CTE body (#1538)', async () => {
		const { orm } = await local();
		const raw = await (await getTestPool()).query(
			`WITH authors AS (SELECT id, lower(name) AS nickname FROM ${LOCAL}.authors), late AS (SELECT authors.id, authors.nickname FROM authors) SELECT late.id, late.nickname FROM late`,
		);
		const query = orm.nql`with authors as (authors | select id, lower(name) as nickname), late as (authors | select id, nickname)
late | select id, nickname`;
		expect(raw.rows).toEqual([{ id: 1, nickname: 'ada' }]);
		expect([query.dump().sql, query.dump().params]).toStrictEqual([
			'WITH authors AS (SELECT authors.id, lower(authors.name) AS nickname FROM local_relation_reads_e2e.authors), late AS (SELECT authors.id, authors.nickname FROM authors) SELECT late.id, late.nickname FROM late',
			[],
		]);
		expect(await query.all()).toEqual([{ id: 1, nickname: 'ada' }]);
		await expect(
			orm.nql`with late as (authors | select id, nickname), authors as (authors | select id, lower(name) as nickname)
late | select id`.all(),
		).rejects.toThrow(/nickname/);
		await expect(
			orm.nql`with late as (authors | where nickname = 'ada' | select id), authors as (authors | select id, lower(name) as nickname)
late | select id`.all(),
		).rejects.toThrow(/nickname/);
		await expect(
			orm.nql`with late as (authors | order by nickname | select id), authors as (authors | select id, lower(name) as nickname)
late | select id`.all(),
		).rejects.toThrow(/nickname/);
	});

	it('refuses a wildcard JSON include over a star mixed with another target (#1502)', async () => {
		const { orm } = await local();
		await expect(
			orm.nql`with authors as (authors | select *, lower(name) as nickname)
articles | select title, author.*`.all(),
		).rejects.toThrow(/mixed or multi-range open star/);
	});

	it('refuses a wildcard JSON include over multiple physical ranges (#1506)', async () => {
		const { orm, adapter } = await local();
		const body = orm
			.select('authors')
			.join('author_meta', {
				as: 'm',
				on: eq('authors.id', exprRef('m.authorId')),
			})
			.columns([star()]);
		const consumer = orm
			.select('articles')
			.columns(['title'])
			.include('author');
		expect(() =>
			adapter.compileCteQuery(
				{
					kind: 'cteQuery',
					ctes: [
						{ kind: 'simpleCte', name: 'authors', query: body.buildIntent() },
					],
					query: consumer.buildIntent(),
				} as never,
				{ model: localSchema.model, schemaName: LOCAL },
			),
		).toThrow(/mixed or multi-range open star/);
	});

	it('retains a star key and an added alias, then refuses a real alias collision (#1500)', async () => {
		const { orm } = await local();
		const read = () =>
			orm.nql`with authors as (authors | select *)
articles | select title, author.*, author.name as display`.all();
		expect(await read()).toEqual([
			{
				title: 't',
				author: {
					id: 1,
					name: 'ADA',
					lower: WRITTEN_BIGINT,
					extra: 'server-extra',
					display: 'ADA',
				},
			},
		]);
		const pool = await getTestPool();
		await pool.query(
			`ALTER TABLE ${LOCAL}.authors ADD COLUMN display text DEFAULT 'physical-display'`,
		);
		try {
			await expect(read()).rejects.toThrow(/conflicting public key 'display'/);
		} finally {
			await pool.query(`ALTER TABLE ${LOCAL}.authors DROP COLUMN display`);
		}
	});

	it('keeps every server position in a terminal flat local star (#1501)', async () => {
		const { orm } = await local();
		expect(
			await orm.nql`with authors as (authors | select *)
articles | select title, author.* | flat`.all(),
		).toEqual([
			{
				title: 't',
				'author.id': 1,
				'author.name': 'ADA',
				'author.lower': WRITTEN_BIGINT,
				'author.extra': 'server-extra',
			},
		]);
		expect(
			await orm.nql`with authors as (authors | select *, lower(name) as nickname)
articles | select title, author.* | flat`.all(),
		).toEqual([
			{
				title: 't',
				'author.id': 1,
				'author.name': 'ADA',
				'author.lower': WRITTEN_BIGINT,
				'author.extra': 'server-extra',
				'author.nickname': 'ada',
			},
		]);
	});

	it('refuses a local JSON key collision after adapter casing (#1511)', async () => {
		const adapter = createPgAdapter(await getTestPool(), {
			model: localSchema.model,
			schemaName: LOCAL,
			dbCasing: 'snake_case',
		});
		const orm = createOrm({
			schema: localSchema,
			adapter,
		}) as any;
		const parsed = compileNql(
			'with snake_authors as (snake_authors | select *)\nsnake_articles | select author.*',
			localSchema.model,
		);
		expect(parsed.errors).toEqual([]);
		const compiled = adapter.compile(parsed.ast!, { model: localSchema.model });
		expect(compiled.sql).toContain('to_jsonb');
		await expect(adapter.execute(compiled)).rejects.toThrow(
			/conflicting public key 'observedAt'/,
		);
		await expect(
			orm.nql`with snake_authors as (snake_authors | select *)
snake_articles | select author.*`.all(),
		).rejects.toThrow(/conflicting public key 'observedAt'/);
	});

	it('deduplicates one local JSON position and preserves an own __proto__ key (#1511)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_proto_authors (id int4 PRIMARY KEY, name text, "__proto__" jsonb);
				CREATE TEMP TABLE p03_proto_articles (id int4 PRIMARY KEY, "authorId" int4);
				INSERT INTO p03_proto_authors VALUES (1, 'ADA', '{"probe":"owned"}');
				INSERT INTO p03_proto_articles VALUES (2, 1);
			`);
			const definition = schema({
				p03_proto_authors: {
					id: { type: 'integer', primaryKey: true },
					name: 'text',
				},
				p03_proto_articles: {
					id: { type: 'integer', primaryKey: true },
					authorId: ref('p03_proto_authors', { as: 'author' }),
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(client, { borrowedClient: true }),
			}) as any;
			const rows =
				await orm.nql`with p03_proto_authors as (p03_proto_authors | select *)
p03_proto_articles | select author.*, author.name`.all();
			expect(rows).toHaveLength(1);
			expect(rows[0].author).toMatchObject({ id: 1, name: 'ADA' });
			expect(Object.hasOwn(rows[0].author, '__proto__')).toBe(true);
			expect(
				Object.getOwnPropertyDescriptor(rows[0].author, '__proto__')?.value,
			).toStrictEqual({ probe: 'owned' });
			expect(Object.getPrototypeOf(rows[0].author)).toBe(Object.prototype);
		} finally {
			await client.query(
				'DROP TABLE IF EXISTS pg_temp.p03_proto_articles, pg_temp.p03_proto_authors',
			);
			client.release();
		}
	});

	it('keeps known casing and an undeclared bytea in a flat local star (#1501)', async () => {
		const pool = await getTestPool();
		await pool.query(
			`ALTER TABLE ${LOCAL}.snake_authors DROP COLUMN "observedAt"`,
		);
		try {
			const adapter = createPgAdapter(pool, {
				model: localSchema.model,
				schemaName: LOCAL,
				dbCasing: 'snake_case',
			});
			const orm = createOrm({
				schema: localSchema,
				adapter,
			}) as any;
			const flatRead = orm.nql`with snake_authors as (snake_authors | select *)
snake_articles | select author.* | flat`;
			expect(await flatRead.all()).toEqual([
				{
					'author.id': 1,
					'author.observedAt': WRITTEN_BIGINT,
					'author.blob': Buffer.from([0, 255]),
				},
			]);
		} finally {
			await pool.query(
				`ALTER TABLE ${LOCAL}.snake_authors ADD COLUMN "observedAt" bigint DEFAULT 42`,
			);
		}
	});

	it('keeps both equal-width open stars from the same local source (#1505)', async () => {
		const { orm } = await local();
		expect(
			await orm.nql`with authors as (authors | select *)
articles | select author.*, editor.* | flat`.all(),
		).toEqual([
			{
				'author.id': 1,
				'author.name': 'ADA',
				'author.lower': WRITTEN_BIGINT,
				'author.extra': 'server-extra',
				'editor.id': 1,
				'editor.name': 'ADA',
				'editor.lower': WRITTEN_BIGINT,
				'editor.extra': 'server-extra',
			},
		]);
	});

	it('uses distinct PostgreSQL table IDs for open flat stars from separate local sources (#1553)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query(`
				CREATE TEMP TABLE p03_join_alpha (id int4 PRIMARY KEY, value text, extra text);
				CREATE TEMP TABLE p03_join_beta (id int4 PRIMARY KEY, value text, extra text, other text);
				CREATE TEMP TABLE p03_join_root (id int4 PRIMARY KEY, "alphaId" int4, "betaId" int4);
				INSERT INTO p03_join_alpha VALUES (1, 'A', 'alpha-extra');
				INSERT INTO p03_join_beta VALUES (2, 'B', 'beta-extra', 'beta-only');
				INSERT INTO p03_join_root VALUES (3, 1, 2);
			`);
			const definition = schema({
				p03_join_alpha: {
					id: { type: 'integer', primaryKey: true },
					value: 'text',
				},
				p03_join_beta: {
					id: { type: 'integer', primaryKey: true },
					value: 'text',
				},
				p03_join_root: {
					id: { type: 'integer', primaryKey: true },
					alphaId: ref('p03_join_alpha', { as: 'alpha' }),
					betaId: ref('p03_join_beta', { as: 'beta' }),
				},
			});
			const orm = createOrm({
				schema: definition,
				adapter: createPgAdapter(client, { borrowedClient: true }),
			}) as any;
			const read = orm.nql`with p03_join_alpha as (p03_join_alpha | select *), p03_join_beta as (p03_join_beta | select *)
p03_join_root | select alpha.*, beta.* | flat`;
			expect([read.dump().sql, read.dump().params]).toStrictEqual([
				'WITH p03_join_alpha AS (SELECT p03_join_alpha.* FROM p03_join_alpha), p03_join_beta AS (SELECT p03_join_beta.* FROM p03_join_beta) SELECT alpha.*, beta.* FROM p03_join_root JOIN p03_join_alpha AS alpha ON p03_join_root."alphaId" = alpha.id JOIN p03_join_beta AS beta ON p03_join_root."betaId" = beta.id',
				[],
			]);
			const described = await client.query({
				text: read.dump().sql,
				rowMode: 'array',
			});
			expect(described.fields.map((field) => field.name)).toEqual([
				'id',
				'value',
				'extra',
				'id',
				'value',
				'extra',
				'other',
			]);
			expect(described.fields[0]?.tableID).toBeGreaterThan(0);
			expect(described.fields[0]?.tableID).toBe(described.fields[2]?.tableID);
			expect(described.fields[3]?.tableID).toBe(described.fields[6]?.tableID);
			expect(described.fields[3]?.tableID).not.toBe(
				described.fields[0]?.tableID,
			);
			expect(await read.all()).toEqual([
				{
					'alpha.id': 1,
					'alpha.value': 'A',
					'alpha.extra': 'alpha-extra',
					'beta.id': 2,
					'beta.value': 'B',
					'beta.extra': 'beta-extra',
					'beta.other': 'beta-only',
				},
			]);
		} finally {
			await client.query(
				'DROP TABLE IF EXISTS pg_temp.p03_join_root, pg_temp.p03_join_alpha, pg_temp.p03_join_beta',
			);
			client.release();
		}
	});

	it('binds two equal-width local stars beside a fixed result (#1543)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			INSERT INTO ${LOCAL}.authors VALUES (2, 'BEA', 42, 'editor-extra');
			UPDATE ${LOCAL}.articles SET "editorId" = 2 WHERE id = 10;
		`);
		try {
			const { orm } = await local();
			await expect(
				orm.nql`with authors as (authors | select *)
articles | select title, author.*, editor.* | flat`.all(),
			).resolves.toEqual([
				{
					title: 't',
					'author.id': 1,
					'author.name': 'ADA',
					'author.lower': WRITTEN_BIGINT,
					'author.extra': 'server-extra',
					'editor.id': 2,
					'editor.name': 'BEA',
					'editor.lower': 42n,
					'editor.extra': 'editor-extra',
				},
			]);
		} finally {
			await pool.query(`
				UPDATE ${LOCAL}.articles SET "editorId" = 1 WHERE id = 10;
				DELETE FROM ${LOCAL}.authors WHERE id = 2;
			`);
		}
	});

	it('keeps undeclared local star fields with JOIN and LATERAL includes (#1510)', async () => {
		for (const strategy of ['join', 'lateral'] as const) {
			const orm = await localWithIncludeStrategy(strategy);
			const nestedRead = orm.nql`with authors as (authors | select *)
articles | select title, author.*`;
			const nestedDump = nestedRead.dump();
			expect([nestedDump.sql, nestedDump.params]).toStrictEqual([
				strategy === 'join'
					? 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, author.*, author.id AS __dbsp_presence_author FROM local_relation_reads_e2e.articles JOIN authors AS author ON articles."authorId" = author.id'
					: 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, authors_lat_0.* FROM local_relation_reads_e2e.articles LEFT JOIN LATERAL (SELECT authors_inner_0.*, authors_inner_0.id AS __dbsp_presence_author FROM authors AS authors_inner_0 WHERE authors_inner_0.id = articles."authorId") AS authors_lat_0 ON true',
				[],
			]);
			const nested = await nestedRead.all();
			expect(nested).toEqual([
				{
					title: 't',
					author: {
						id: 1,
						name: 'ADA',
						lower: WRITTEN_BIGINT,
						extra: 'server-extra',
					},
				},
			]);
			const flattened = await orm.nql`with authors as (authors | select *)
articles | select title, author.* | flat`.all();
			expect(flattened).toEqual([
				{
					title: 't',
					'author.id': 1,
					'author.name': 'ADA',
					'author.lower': WRITTEN_BIGINT,
					'author.extra': 'server-extra',
				},
			]);
		}
	});

	it('reads an included CTE column with its js option, or refuses it inside JSON (#1733)', async () => {
		const pool = await getTestPool();
		// NQL lets a CTE take the name of a declared relation and has no syntax for
		// the option, so the adapter puts it on the body's intent as it compiles.
		const read = async (
			strategy: 'join' | 'lateral' | 'json_agg',
			js?: 'string' | 'number',
			selection: 'author.lower' | 'author.*' = 'author.lower',
		) => {
			const model = modelWithIncludeStrategy(strategy);
			class OptionAdapter extends PgAdapter {
				override compile<T>(
					plan: PlanReport | CompiledNqlQuery,
					options?: CompileOptions,
				): CompiledQuery<T> {
					if (!('cteQuery' in plan) || plan.cteQuery === undefined)
						return super.compile<T>(plan, options);
					const cteQuery = structuredClone(plan.cteQuery);
					(cteQuery.ctes[0] as any).query.select = {
						type: 'expressions',
						columns: [
							{ kind: 'column', column: 'id' },
							{
								kind: 'ref',
								column: 'lower',
								as: 'lower',
								...(js && { js }),
							},
						],
					};
					return super.compile<T>({ ...plan, cteQuery }, options);
				}
			}
			const orm = createOrm({
				model,
				adapter: new OptionAdapter(pool, { model, schemaName: LOCAL }),
			}) as any;
			return selection === 'author.*'
				? orm.nql`with authors as (authors | select id, lower)
articles | select title, author.*`.all()
				: orm.nql`with authors as (authors | select id, lower)
articles | select title, author.lower`.all();
		};
		for (const strategy of ['join', 'lateral'] as const) {
			await expect(read(strategy)).resolves.toStrictEqual([
				{ title: 't', author: { lower: WRITTEN_BIGINT } },
			]);
			await expect(read(strategy, 'string')).resolves.toStrictEqual([
				{ title: 't', author: { lower: WRITTEN_BIGINT.toString() } },
			]);
			await expect(read(strategy, 'string', 'author.*')).resolves.toStrictEqual(
				[{ title: 't', author: { id: 1, lower: WRITTEN_BIGINT.toString() } }],
			);
			await pool.query(`UPDATE ${LOCAL}.authors SET lower = 42 WHERE id = 1`);
			try {
				await expect(read(strategy, 'number')).resolves.toStrictEqual([
					{ title: 't', author: { lower: 42 } },
				]);
			} finally {
				await pool.query(
					`UPDATE ${LOCAL}.authors SET lower = ${WRITTEN_BIGINT} WHERE id = 1`,
				);
			}
		}
		await expect(read('json_agg')).resolves.toStrictEqual([
			{ title: 't', author: { lower: WRITTEN_BIGINT } },
		]);
		const submitted = observeSubmittedQueries(pool);
		try {
			await expect(read('json_agg', 'string')).rejects.toThrow(
				/'lower' of 'authors' has a js option, which cannot apply to a value an include returns inside JSON/,
			);
			expect(submitted.calls).toStrictEqual([]);
		} finally {
			submitted.stop();
		}
	});

	it('keeps explicit local JOIN and LATERAL include selections narrow (#1534)', async () => {
		for (const strategy of ['join', 'lateral'] as const) {
			const orm = await localWithIncludeStrategy(strategy);
			const read = orm.nql`with authors as (authors | select *)
articles | select title, author.name as display`;
			expect({
				sql: read.dump().sql,
				params: read.dump().params,
				rows: await read.all(),
			}).toEqual({
				sql:
					strategy === 'join'
						? 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, author.name AS "author.display", author.id AS __dbsp_presence_author FROM local_relation_reads_e2e.articles JOIN authors AS author ON articles."authorId" = author.id'
						: 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, authors_lat_0.name AS "author.display", authors_lat_0.__dbsp_presence_author AS __dbsp_presence_author FROM local_relation_reads_e2e.articles LEFT JOIN LATERAL (SELECT authors_inner_0.name, authors_inner_0.id AS __dbsp_presence_author FROM authors AS authors_inner_0 WHERE authors_inner_0.id = articles."authorId") AS authors_lat_0 ON true',
				params: [],
				rows: [{ title: 't', author: { display: 'ADA' } }],
			});
		}
	});

	it('uses local CTE column spelling inside a snake_case LATERAL include (#1558)', async () => {
		const orm = await localWithIncludeStrategy('lateral', 'snake_case');
		const read = orm.nql`with snake_authors as (snake_authors | select *)
snake_articles | select id, author.observedAt`;
		expect([read.dump().sql, read.dump().params]).toStrictEqual([
			'WITH snake_authors AS (SELECT snake_authors.* FROM local_relation_reads_e2e.snake_authors) SELECT snake_articles.id, snake_authors_lat_0.observed_at AS "author.observedAt", snake_authors_lat_0.__dbsp_presence_author AS __dbsp_presence_author FROM local_relation_reads_e2e.snake_articles LEFT JOIN LATERAL (SELECT snake_authors_inner_0.observed_at, snake_authors_inner_0.id AS __dbsp_presence_author FROM snake_authors AS snake_authors_inner_0 WHERE snake_authors_inner_0.id = snake_articles.author_id) AS snake_authors_lat_0 ON true',
			[],
		]);
		await expect(read.all()).resolves.toEqual([
			{ id: 1, author: { observedAt: WRITTEN_BIGINT } },
		]);
	});

	it('keeps a local wildcard and an explicit alias as separate include targets (#1547)', async () => {
		for (const strategy of ['join', 'lateral'] as const) {
			const orm = await localWithIncludeStrategy(strategy);
			const read = orm.nql`with authors as (authors | select *)
articles | select title, author.*, author.name as display`;
			await expect(read.all()).resolves.toEqual([
				{
					title: 't',
					author: {
						id: 1,
						name: 'ADA',
						lower: WRITTEN_BIGINT,
						extra: 'server-extra',
						display: 'ADA',
					},
				},
			]);
			const reversed = orm.nql`with authors as (authors | select *)
articles | select title, author.name as display, author.*`;
			expect([reversed.dump().sql, reversed.dump().params]).toStrictEqual([
				strategy === 'join'
					? 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, author.*, author.name AS "author.display", author.id AS __dbsp_presence_author FROM local_relation_reads_e2e.articles JOIN authors AS author ON articles."authorId" = author.id'
					: 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, authors_lat_0.*, authors_lat_0.name AS "author.display" FROM local_relation_reads_e2e.articles LEFT JOIN LATERAL (SELECT authors_inner_0.*, authors_inner_0.id AS __dbsp_presence_author FROM authors AS authors_inner_0 WHERE authors_inner_0.id = articles."authorId") AS authors_lat_0 ON true',
				[],
			]);
			await expect(reversed.all()).resolves.toEqual([
				{
					title: 't',
					author: {
						id: 1,
						name: 'ADA',
						lower: WRITTEN_BIGINT,
						extra: 'server-extra',
						display: 'ADA',
					},
				},
			]);
			await expect(
				orm.nql`with authors as (authors | select *)
articles | select title, author.*, author.name as display | flat`.all(),
			).resolves.toEqual([
				{
					title: 't',
					'author.id': 1,
					'author.name': 'ADA',
					'author.lower': WRITTEN_BIGINT,
					'author.extra': 'server-extra',
					display: 'ADA',
				},
			]);
		}
	});

	it('retains two distinct aliases of one open include column (#1555)', async () => {
		for (const strategy of ['join', 'lateral'] as const) {
			const orm = await localWithIncludeStrategy(strategy);
			const read = orm.nql`with authors as (authors | select *)
articles | select title, author.*, author.name as display, author.name as label`;
			expect([read.dump().sql, read.dump().params]).toStrictEqual([
				strategy === 'join'
					? 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, author.*, author.name AS "author.display", author.name AS "author.label", author.id AS __dbsp_presence_author FROM local_relation_reads_e2e.articles JOIN authors AS author ON articles."authorId" = author.id'
					: 'WITH authors AS (SELECT authors.* FROM local_relation_reads_e2e.authors) SELECT articles.title, authors_lat_0.*, authors_lat_0.name AS "author.display", authors_lat_0.name AS "author.label" FROM local_relation_reads_e2e.articles LEFT JOIN LATERAL (SELECT authors_inner_0.*, authors_inner_0.id AS __dbsp_presence_author FROM authors AS authors_inner_0 WHERE authors_inner_0.id = articles."authorId") AS authors_lat_0 ON true',
				[],
			]);
			await expect(read.all()).resolves.toEqual([
				{
					title: 't',
					author: {
						id: 1,
						name: 'ADA',
						lower: WRITTEN_BIGINT,
						extra: 'server-extra',
						display: 'ADA',
						label: 'ADA',
					},
				},
			]);
		}
	});

	it('lets PostgreSQL resolve a named server-only column of an open include (#1510)', async () => {
		for (const strategy of ['join', 'lateral', 'json_agg'] as const) {
			const orm = await localWithIncludeStrategy(strategy);
			const read = orm.nql`with authors as (authors | select *)
articles | select title, author.extra`;
			expect(await read.all()).toEqual([
				{ title: 't', author: { extra: 'server-extra' } },
			]);
		}
	});

	it('leaves a root physical-star binding open to a server column (#1509)', async () => {
		const { orm } = await local();
		expect(
			await orm.nql`authors | bind a
a | select extra`.all(),
		).toEqual([{ extra: 'server-extra' }]);
		expect(
			await orm.nql`authors | select * | bind b
b | select extra`.all(),
		).toEqual([{ extra: 'server-extra' }]);
		expect(
			await orm.nql`authors | select * | bind a
a | select * | bind b
b | select extra`.all(),
		).toEqual([{ extra: 'server-extra' }]);
		await expect(
			orm.nql`authors | select * | bind b
b | select missing`.all(),
		).rejects.toMatchObject({ code: '42703' });
		await expect(
			orm.nql`authors | select id | bind b
b | select extra`.all(),
		).rejects.toThrow(/not projected by NQL binding 'b'/);
	});

	it('reads an explicitly named local relation output (#1494)', async () => {
		const { orm } = await local();
		expect(
			await orm.nql`with authors as (authors | select id, lower(name) as nickname)
articles | select title, author.nickname`.all(),
		).toEqual([{ title: 't', author: { nickname: 'ada' } }]);
		await expect(
			orm.nql`with authors as (authors | select id, lower(name) as nickname)
articles | select title, author.missing`.all(),
		).rejects.toThrow(/does not project 'missing'/);
	});

	it('retains a unique modeled output from a joined local star (#1552)', async () => {
		const { orm } = await local();
		const read = orm
			.withCte('joined')
			.as(
				orm
					.select('authors')
					.join('users', { as: 'u', on: eq('authors.id', exprRef('u.id')) })
					.columns([star()]),
			)
			.query((q: typeof orm) => q.select('joined').columns(['lower']));
		expect([read.dump().sql, read.dump().params]).toStrictEqual([
			'WITH joined AS (SELECT * FROM local_relation_reads_e2e.authors JOIN local_relation_reads_e2e.users AS u ON authors.id = u.id) SELECT joined.lower FROM joined',
			[],
		]);
		expect(await read.all()).toEqual([{ lower: WRITTEN_BIGINT }]);
	});

	it('refuses an ambiguous local self-join name before SQL (#1265)', async () => {
		const { orm, adapter } = await local();
		const body = orm
			.select('users')
			.join('users', { as: 'u', on: eq('users.id', exprRef('u.id')) })
			.columns([star()]);
		const read = (column: unknown) =>
			orm
				.withCte('b')
				.as(body)
				.query((q: typeof orm) => q.select('b').columns([column]));
		const compile = (column: unknown) =>
			adapter.compileCteQuery(read(column).buildIntent(), {
				model: localSchema.model,
				schemaName: LOCAL,
			});
		expect(() => compile('id')).toThrow(/ambiguous output 'id'/);
		expect(() => compile(exprRef('id'))).toThrow(/ambiguous output 'id'/);
		const named = orm
			.withCte('b')
			.as(
				orm
					.select('users')
					.join('users', { as: 'u', on: eq('users.id', exprRef('u.id')) })
					.columns([
						exprRef('users.id').as('left_id'),
						exprRef('u.id').as('right_id'),
					]),
			)
			.query((q: typeof orm) => q.select('b').columns(['left_id', 'right_id']));
		expect(await named.all()).toEqual([{ left_id: 1, right_id: 1 }]);
	});

	it('uses the server description for unnamed targets relayed through a CTE', async () => {
		const { orm } = await local();
		const expression = caseWhen(eq('id', 1), literal(0)).else('amount');
		const read = (columns: unknown[]) =>
			orm
				.withCte('relay')
				.as(orm.select('users').columns(columns))
				.query((q: typeof orm) => q.select('relay').columns(['*']));
		await expect(read([expression]).all()).resolves.toEqual([{ amount: 0n }]);
		await expect(read(['amount', expression]).all()).rejects.toThrow(
			/duplicate public key "amount"/,
		);
		const count = orm
			.withCte('counts')
			.as(
				orm
					.select('users')
					.columns(['id', fn('count', star())])
					.groupBy(['id']),
			)
			.query((q: typeof orm) => q.select('counts').columns(['count']));
		await expect(count.all()).rejects.toThrow(/does not project.*count/);
		const namedCount = orm
			.withCte('counts')
			.as(
				orm
					.select('users')
					.columns(['id', fn('count', star()).as('count')])
					.groupBy(['id']),
			)
			.query((q: typeof orm) => q.select('counts').columns(['count']));
		await expect(namedCount.all()).resolves.toEqual([{ count: 1n }]);
	});

	it('returns a relayed json_agg cell read as a relation column as an array', async () => {
		const { orm } = await local();
		expect(
			await orm.nql`users | select id | bind u
u | select id, authored.amount as amount | bind users
posts | select id, authorId | bind b
b | select author.amount as seen`.all(),
		).toEqual([{ seen: [39n, 42n] }, { seen: [39n, 42n] }]);
	});

	it('converts a relation column read through a binding root (#1237)', async () => {
		const pool = await getTestPool();
		await pool.query(`
			INSERT INTO ${LOCAL}.users VALUES (2, 'BEA', 42, 42);
			UPDATE ${LOCAL}.posts SET "authorId" = 2 WHERE id = 11;
		`);
		try {
			const { orm } = await local();
			expect(
				(
					await orm.nql`posts | select id, authorId | bind b
b | select id, author.amount`.all()
				).sort((l: { id: number }, r: { id: number }) => l.id - r.id),
			).toEqual([
				{ id: 10, 'author.amount': WRITTEN_BIGINT },
				{ id: 11, 'author.amount': 42n },
			]);
		} finally {
			await pool.query(`
				UPDATE ${LOCAL}.posts SET "authorId" = 1 WHERE id = 11;
				DELETE FROM ${LOCAL}.users WHERE id = 2;
			`);
		}
	});

	it('relays joined target provenance through a CTE body (#1223)', async () => {
		const { orm } = await local();
		const read = (column: unknown[], key: string) =>
			orm
				.withCte('raw')
				.as(orm.select('posts').columns(['id', 'authorId']))
				.withCte('x')
				.as((q: typeof orm) =>
					q
						.select('raw')
						.columns(['id', ...column])
						.join('users', {
							as: 'u',
							on: eq('raw.authorId', exprRef('u.id')),
						}),
				)
				.query((q: typeof orm) => q.select('x').columns([key]));
		expect(
			await read([exprRef('u.amount').as('total')], 'total').execute(),
		).toEqual([{ total: WRITTEN_BIGINT }, { total: WRITTEN_BIGINT }]);
		expect(await read([exprRef('u.amount')], 'amount').execute()).toEqual([
			{ amount: WRITTEN_BIGINT },
			{ amount: WRITTEN_BIGINT },
		]);
	});

	it("relays a recursive CTE's typed column after a star over named targets (#1237)", async () => {
		const { adapter } = await local();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'c',
						query: {
							type: 'select',
							from: 'users',
							select: {
								type: 'expressions',
								columns: [
									{
										kind: 'function',
										name: 'lower',
										args: [{ kind: 'column', column: 'name' }],
										as: 'lower_name',
									},
									{
										kind: 'function',
										name: 'upper',
										args: [{ kind: 'column', column: 'name' }],
										as: 'upper_name',
									},
								],
							},
						},
					},
					{
						kind: 'rawCte',
						name: 'walk',
						unionAll: true,
						base: {
							type: 'select',
							from: 'c',
							select: {
								type: 'expressions',
								columns: [
									{ kind: 'column', column: '*' },
									{ kind: 'ref', column: 'u.amount', as: 'total' },
								],
							},
							joins: [
								{
									table: 'users',
									alias: 'u',
									type: 'inner',
									on: eq('u.id', 1),
								},
							],
						},
						step: {
							type: 'select',
							from: 'walk',
							select: {
								type: 'expressions',
								columns: [
									{ kind: 'ref', column: 'walk.lower_name' },
									{ kind: 'ref', column: 'walk.upper_name' },
									{ kind: 'ref', column: 'walk.total' },
								],
							},
							where: {
								kind: 'comparison',
								field: 'total',
								operator: 'eq',
								value: 0,
							},
						},
					},
				],
				query: {
					type: 'select',
					from: 'walk',
					select: { type: 'fields', fields: ['total'] },
				},
			} as never,
			{ model: localSchema.model, schemaName: LOCAL },
		);
		expect(await adapter.execute(compiled)).toEqual([
			{ total: WRITTEN_BIGINT },
		]);
	});

	it("relays a typed body's bigint beside a declared table's star (#1237)", async () => {
		const { adapter, orm } = await local();
		const compiled = adapter.compileCteQuery(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'x',
						query: orm
							.select('users')
							.columns(['id', exprRef('users.amount').as('total')])
							.buildIntent(),
					},
					{
						kind: 'rawCte',
						name: 'walk',
						unionAll: true,
						base: {
							type: 'select',
							from: 'articles',
							select: {
								type: 'expressions',
								columns: [
									{ kind: 'column', column: '*' },
									{ kind: 'ref', column: 'read.total' },
								],
							},
							joins: [
								{
									table: 'x',
									alias: 'read',
									type: 'inner',
									on: eq('articles.authorId', exprRef('read.id')),
								},
							],
						},
						step: {
							type: 'select',
							from: 'walk',
							select: { type: 'all' },
							where: {
								kind: 'comparison',
								field: 'id',
								operator: 'eq',
								value: 0,
							},
						},
					},
				],
				query: {
					type: 'select',
					from: 'walk',
					select: { type: 'fields', fields: ['id', 'total'] },
				},
			} as never,
			{ model: localSchema.model, schemaName: LOCAL },
		);
		expect(await adapter.execute(compiled)).toEqual([
			{ id: 10, total: WRITTEN_BIGINT },
		]);
	});

	it('rejects a server-named CASE collision without losing the declared bigint (#1261)', async () => {
		const { adapter } = await local();
		const after = vi.fn();
		const orm = createOrm({
			schema: localSchema,
			adapter,
			hooks: createHookManager().observeAfterQuery(after),
		});
		const expression = caseWhen(eq('id', 1), literal(0)).else('observedAt');
		await expect(
			orm.select('users').columns(['observedAt', expression]).execute(),
		).rejects.toThrow(/duplicate public key "observedAt"/);
		expect(after).not.toHaveBeenCalled();
		await expect(
			orm
				.select('users')
				.columns(['observedAt', expression.as('caseValue')])
				.execute(),
		).resolves.toEqual([{ observedAt: 9007199254740993n, caseValue: 0n }]);
		expect(after).toHaveBeenCalledOnce();
		expect(after.mock.calls[0]?.[1]).toEqual([
			{ observedAt: 9007199254740993n, caseValue: 0n },
		]);
	});

	it('rejects two server-named cast outputs with the same public key (#1132)', async () => {
		const { orm } = await local();
		await expect(
			orm
				.select('users')
				.columns([cast(literal(1), 'integer'), cast(literal(2), 'integer')])
				.all(),
		).rejects.toThrow(/duplicate public key "int4"/);
		await expect(
			orm
				.select('users')
				.columns([cast(literal(1), 'integer')])
				.all(),
		).resolves.toEqual([{ int4: 1 }]);
	});

	it('rejects a collision between a batch star and a server-named array (#1147)', async () => {
		const { orm } = await local();
		const batch = batchValues([[1], ['x']], ['id', 'array'], ['int4', 'text']);
		await expect(
			orm
				.from(batch)
				.columns(['*', array(literal(2))])
				.all(),
		).rejects.toThrow(/duplicate public key "array"/);
	});

	it('checks an empty cursor description for duplicate public keys', async () => {
		const { orm } = await local();
		const expression = caseWhen(eq('id', 1), literal(0)).else('observedAt');
		for (const id of [1, 0]) {
			const stream = orm
				.select('users')
				.where(eq('id', id))
				.columns(['observedAt', expression])
				.stream({ chunkSize: 1 });
			try {
				await expect(stream.next()).rejects.toThrow(
					/duplicate public key "observedAt"/,
				);
			} finally {
				await stream.return?.();
			}
		}
		const stream = orm
			.select('users')
			.columns(['observedAt', expression.as('caseValue')])
			.stream({ chunkSize: 1 });
		try {
			await expect(stream.next()).resolves.toEqual({
				done: false,
				value: { observedAt: 9007199254740993n, caseValue: 0n },
			});
		} finally {
			await stream.return?.();
		}
	});
});

describe('read type of expression outputs (#1733)', () => {
	const READS = 'expression_reads_e2e';
	const LARGE = 9_007_199_254_740_993n;
	const readsSchema = schema({
		customers: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
		},
		orders: {
			id: { type: 'integer', primaryKey: true },
			customerId: ref('customers', { as: 'customer', inverse: 'orders' }),
			quantity: 'integer',
			amount: 'bigint',
			ratio: 'decimal',
			label: 'text',
		},
		samples: {
			id: { type: 'integer', primaryKey: true },
			asNumber: { type: 'bigint', js: 'number' },
			asString: { type: 'bigint', js: 'string' },
			plain: 'bigint',
			decimalNumber: { type: 'decimal', js: 'number' },
			exact: 'decimal',
			storedNumeric: { type: 'bigint', dbType: 'numeric', js: 'bigint' },
			small: 'integer',
			wide: { type: 'bigint', js: 'number' },
		},
		returned: { id: { type: 'integer', primaryKey: true } },
		tallies: { id: { type: 'integer', primaryKey: true }, tally: 'text' },
		ledger: {
			id: { type: 'integer', primaryKey: true },
			buyer: 'integer',
			total: 'decimal',
			price: { type: 'decimal', js: 'number' },
			quantity: 'integer',
			status: { type: 'text', nullable: true },
			note: { type: 'text', nullable: true },
		},
		blank: { id: { type: 'integer', primaryKey: true }, total: 'decimal' },
		regions: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		shops: {
			id: { type: 'integer', primaryKey: true },
			region_id: ref('regions', { as: 'region', inverse: 'shops' }),
		},
		sales: {
			id: { type: 'integer', primaryKey: true },
			shop_id: ref('shops', { as: 'shop', inverse: 'sales' }),
		},
	});
	type PoolOptions = pg.PoolConfig & { binary?: boolean };
	type GetParser = typeof pg.types.getTypeParser;

	const withPool = async <T>(
		options: PoolOptions,
		run: (orm: any, pool: pg.Pool) => Promise<T>,
	): Promise<T> => {
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			...options,
		} as pg.PoolConfig);
		try {
			return await run(ormOn(pool), pool);
		} finally {
			await pool.end();
		}
	};
	const ormOn = (connection: pg.Pool): any =>
		createOrm({
			schema: readsSchema,
			adapter: createPgAdapter(connection, {
				model: readsSchema.model,
				schemaName: READS,
			}),
		});
	const orm = async (): Promise<any> => ormOn(await getTestPool());
	/** A pool whose parser lookup is `override`, or the standard one. */
	const parsers = (
		override: (oid: number, format?: string) => unknown,
	): PoolOptions => ({
		types: {
			getTypeParser: ((oid: number, format?: 'text') =>
				override(oid, format) ??
				pg.types.getTypeParser(oid, format)) as GetParser,
		},
	});
	const throwingNumbers = () =>
		parsers((oid) => {
			if (oid === 20 || oid === 1700)
				throw new Error(`parser of type ${oid} requested`);
			return undefined;
		});
	const count = () => fn('count', star());
	const numeric = (value: string) => cast(literal(value), 'numeric');
	const totals = [
		count().as('n'),
		fn('sum', exprRef('quantity')).as('units'),
		fn('sum', exprRef('amount')).as('amount'),
		fn('avg', exprRef('quantity')).as('mean'),
	];
	const totalsRow = {
		n: 3n,
		units: 9n,
		amount: '9007199254741005',
		mean: '3.0000000000000000',
	};

	beforeAll(async () => {
		await dropSchema(READS);
		await createSchema(READS);
		await (await getTestPool()).query(`
			CREATE DOMAIN ${READS}.tally AS bigint;
			CREATE TABLE ${READS}.customers (id int PRIMARY KEY, name text);
			INSERT INTO ${READS}.customers VALUES (1, 'Ada'), (2, 'Lin');
			CREATE TABLE ${READS}.orders (
				id int PRIMARY KEY, "customerId" int, quantity int, amount bigint, ratio numeric, label text
			);
			INSERT INTO ${READS}.orders VALUES
				(1, 1, 2, ${LARGE}, 1.5, 'a'), (2, 1, 3, 5, 2.25, 'b'), (3, 2, 4, 7, 0.25, 'c');
			CREATE TABLE ${READS}.samples (
				id int PRIMARY KEY, "asNumber" bigint, "asString" bigint, plain bigint,
				"decimalNumber" numeric, exact numeric, small int, wide bigint, undeclared bigint,
				"storedNumeric" numeric
			);
			INSERT INTO ${READS}.samples VALUES (1, 42, 43, 44, 1.5, 2.5, 6, ${LARGE}, ${LARGE}, 45);
			CREATE TABLE ${READS}.returned (id int PRIMARY KEY, undeclared bigint DEFAULT ${LARGE});
			INSERT INTO ${READS}.returned VALUES (9, 8);
			CREATE VIEW ${READS}.tallies AS SELECT id, amount::${READS}.tally AS tally FROM ${READS}.orders;
		`);
	});

	afterAll(async () => {
		await dropSchema(READS);
		await closeTestDb();
	});

	describe('default', () => {
		it('reads bigint aggregates as bigint and numeric ones as exact text', async () => {
			const db = await orm();
			await expect(
				db.select('orders').columns(totals).all(),
			).resolves.toStrictEqual([totalsRow]);
		});

		it('reads the arrays of an expression like one value, without the parsers of the pool', async () => {
			const collected = [
				arrayAgg('amount', aggOrderBy('id')).as('amounts'),
				arrayAgg('ratio', aggOrderBy('id')).as('ratios'),
			];
			const options = parsers((oid) => {
				if (oid === 1016 || oid === 1231)
					throw new Error(`parser of type ${oid} requested`);
				return undefined;
			});
			await withPool(options, async (db) => {
				await expect(
					db.select('orders').columns(collected).all(),
				).resolves.toStrictEqual([
					{ amounts: [LARGE, 5n, 7n], ratios: ['1.5', '2.25', '0.25'] },
				]);
				await expect(
					db
						.select('orders')
						.columns([arrayAgg('amount').as('n', { js: 'number' })])
						.all(),
				).rejects.toThrow(
					'output "n" has a js option and its type is neither bigint nor numeric',
				);
			});
		});

		it('names the output or the column whose decimal a number cannot hold', async () => {
			const db = await orm();
			const pool = await getTestPool();
			await expect(
				db
					.selectExpression(
						numeric('0.1234567890123456789').as('n', { js: 'number' }),
					)
					.execute(),
			).rejects.toThrow(
				'Cannot convert decimal output "n" to number: value is not exactly representable as a JavaScript number.',
			);
			await pool.query(
				`INSERT INTO ${READS}.samples (id, "decimalNumber") VALUES (2, 0.1234567890123456789)`,
			);
			try {
				await expect(
					db
						.select('samples')
						.columns(['decimalNumber'])
						.where(eq('id', 2))
						.all(),
				).rejects.toThrow(
					'Cannot convert decimal column "samples.decimalNumber" output key "decimalNumber" to number: value is not exactly representable as a JavaScript number.',
				);
			} finally {
				await pool.query(`DELETE FROM ${READS}.samples WHERE id = 2`);
			}
		});

		it('keeps the type min and max return for their column', async () => {
			const db = await orm();
			await expect(
				db
					.select('orders')
					.columns([
						fn('min', exprRef('amount')).as('least'),
						fn('max', exprRef('amount')).as('most'),
						fn('min', exprRef('quantity')).as('fewest'),
						fn('max', exprRef('quantity')).as('largest'),
					])
					.all(),
			).resolves.toStrictEqual([
				{ least: 5n, most: LARGE, fewest: 2, largest: 4 },
			]);
		});

		it('reads the count of every query shape as bigint', async () => {
			const db = await orm();
			await expect(
				db
					.select('orders')
					.groupBy(['customerId'])
					.count('id', 'n')
					.orderBy('customerId')
					.all(),
			).resolves.toStrictEqual([
				{ customerId: 1, n: 2n },
				{ customerId: 2, n: 1n },
			]);
			await expect(
				db
					.select('orders')
					.columns(['id', wCount().as('n')])
					.orderBy('id')
					.limit(1)
					.all(),
			).resolves.toStrictEqual([{ id: 1, n: 3n }]);
			await expect(
				db
					.select('customers')
					.columns(['id', subquery('orders').count().asExpr('n')])
					.orderBy('id')
					.limit(1)
					.all(),
			).resolves.toStrictEqual([{ id: 1, n: 3n }]);
			await expect(
				db
					.withCte('counted')
					.as(db.select('orders').columns([count().as('n')]))
					.query((q: any) => q.select('counted').columns(['n']))
					.all(),
			).resolves.toStrictEqual([{ n: 3n }]);
			await expect(
				db.nql`orders | select count(*) as n`.all(),
			).resolves.toStrictEqual([{ n: 3n }]);
			await expect(
				db.selectExpression(subquery('orders').count().asExpr('n')).execute(),
			).resolves.toStrictEqual([{ n: 3n }]);
			const streamed: unknown[] = [];
			for await (const row of db
				.select('orders')
				.columns([count().as('n')])
				.stream())
				streamed.push(row);
			expect(streamed).toStrictEqual([{ n: 3n }]);
		});

		it('reads an undeclared bigint column behind a star as bigint', async () => {
			const db = await orm();
			await expect(
				db.select('returned').columns(['*']).where(eq('id', 9)).all(),
			).resolves.toStrictEqual([{ id: 9, undeclared: 8n }]);
			await expect(
				db.insert('returned').values({ id: 1 }).returning(['*']).execute(),
			).resolves.toStrictEqual([{ id: 1, undeclared: LARGE }]);
		});

		it('reads the default when the branches of a union disagree', async () => {
			const db = await orm();
			await expect(
				db
					.select('orders')
					.columns([count().as('n')])
					.unionAll(db.select('samples').columns([exprRef('asNumber').as('n')]))
					.all(),
			).resolves.toStrictEqual([{ n: 3n }, { n: 42n }]);
			await expect(
				db
					.select('samples')
					.columns([exprRef('asNumber').as('n')])
					.unionAll(db.select('samples').columns([exprRef('plain').as('n')]))
					.all(),
			).resolves.toStrictEqual([{ n: 42n }, { n: 44n }]);
		});

		it('keeps null for a sum over no row, with and without an option', async () => {
			const db = await orm();
			const none = db.select('orders').where(eq('id', 0));
			const sum = fn('sum', exprRef('quantity'));
			await expect(none.columns([sum.as('n')]).all()).resolves.toStrictEqual([
				{ n: null },
			]);
			await expect(
				none.columns([sum.as('n', { js: 'number' })]).all(),
			).resolves.toStrictEqual([{ n: null }]);
		});

		it('reads a domain over bigint as bigint', async () => {
			const db = await orm();
			await expect(
				db
					.select('tallies')
					.columns([exprRef('tally').as('n')])
					.where(eq('id', 1))
					.all(),
			).resolves.toStrictEqual([{ n: LARGE }]);
		});

		it('leaves orm.sql() to the driver', async () => {
			const db = await orm();
			const arrays = `SELECT array_agg(id::bigint) AS ids, array_agg(ratio) AS ratios FROM ${READS}.orders WHERE id > $1`;
			await expect(db.sql(arrays, [2]).all()).resolves.toStrictEqual([
				{ ids: ['3'], ratios: [0.25] },
			]);
			await withPool(
				parsers((oid) =>
					oid === 1016
						? () => 'P1016'
						: oid === 1231
							? () => 'P1231'
							: undefined,
				),
				async (custom) => {
					await expect(custom.sql(arrays, [2]).all()).resolves.toStrictEqual([
						{ ids: 'P1016', ratios: 'P1231' },
					]);
				},
			);
			const text = `SELECT count(*) AS n FROM ${READS}.orders WHERE id > $1`;
			await expect(db.sql(text, [0]).all()).resolves.toStrictEqual([
				{ n: '3' },
			]);
			await expect(
				db.sql(text, [0], { bigintReads: { n: 'number' } }).all(),
			).resolves.toStrictEqual([{ n: 3 }]);
		});

		it('gives a hook the converted value and the caller what the hook returns', async () => {
			const seen: unknown[] = [];
			const pool = await getTestPool();
			const hooked = (replace: (rows: unknown) => unknown) =>
				createOrm({
					schema: readsSchema,
					adapter: createPgAdapter(pool, {
						model: readsSchema.model,
						schemaName: READS,
					}),
					hooks: createHookManager().afterQuery(
						<R>(_ctx: unknown, rows: R): R => {
							seen.push(structuredClone(rows));
							return replace(rows) as R;
						},
					),
				}) as any;
			const db = hooked(() => [{ n: 'from the hook' }]);
			await expect(
				db
					.select('orders')
					.columns([count().as('n')])
					.all(),
			).resolves.toStrictEqual([{ n: 'from the hook' }]);
			expect(seen).toStrictEqual([[{ n: 3n }]]);
			seen.length = 0;
			const page = await hooked((rows) =>
				(rows as any[]).map((row) =>
					'_count' in row ? { _count: row._count + 4n } : row,
				),
			)
				.select('orders')
				.columns(['id'])
				.orderBy('id')
				.paginate({ page: 1, perPage: 2, withCount: true });
			expect(page.data).toStrictEqual([{ id: 1 }, { id: 2 }]);
			expect(seen).toContainEqual([{ _count: 3n }]);
			expect(page.pagination.total).toBe(7);
			expect(page.pagination.totalPages).toBe(4);
		});

		it('reads a query built without a projection', async () => {
			await withPool(throwingNumbers(), async (_db, pool) => {
				const text = "SELECT 7::int8 AS n, 1.50::numeric AS d WHERE $1 = 'x'";
				await expect(
					createPgAdapter(pool).execute(
						compiledQueryFromProjection({
							sql: text,
							parameters: ['x'],
							columnMetadata: new Map(),
						}),
					),
				).resolves.toStrictEqual([{ n: 7n, d: '1.50' }]);
			});
		});
	});

	describe('connections', () => {
		it('gives the same rows on a binary pool', async () => {
			await withPool({ binary: true }, async (db, pool) => {
				await expect(
					db.select('orders').columns(totals).where(gt('id', 0)).all(),
				).resolves.toStrictEqual([totalsRow]);
				await expect(
					db
						.select('orders')
						.columns([cast(literal('200'), 'integer').as('small')])
						.where(eq('id', 1))
						.all(),
				).resolves.toStrictEqual([{ small: 200 }]);
				await expect(
					db
						.sql(
							`SELECT 200::int AS small, count(*) AS n FROM ${READS}.orders WHERE id > $1`,
							[0],
						)
						.all(),
				).resolves.toStrictEqual([{ small: 200, n: '3' }]);
				const streamed: unknown[] = [];
				for await (const row of db
					.select('orders')
					.columns([count().as('n')])
					.where(gt('id', 0))
					.stream())
					streamed.push(row);
				expect(streamed).toStrictEqual([{ n: 3n }]);
				await pool.query(
					'CREATE TEMP TABLE many (id int PRIMARY KEY); INSERT INTO many SELECT generate_series(1, 200)',
				);
				const many = createOrm({
					schema: schema({
						many: { id: { type: 'integer', primaryKey: true } },
					}),
					adapter: createPgAdapter(pool),
				}) as any;
				const options = { page: 1, perPage: 1, withCount: true };
				const simple = many.select('many').columns(['id']).where(gt('id', 0));
				expect(
					(await simple.orderBy('id').paginate(options)).pagination.total,
				).toBe(200);
				const grouped = many
					.select('many')
					.columns(['id'])
					.groupBy(['id'])
					.where(gt('id', 0));
				expect(
					(await grouped.orderBy('id').paginate(options)).pagination.total,
				).toBe(200);
			});
		});

		it('gives the text values of other types on a binary pool', async () => {
			await withPool({ binary: true }, async (db) => {
				await expect(
					db
						.select('orders')
						.columns([
							cast(literal('1.5'), 'real').as('real'),
							cast(literal('[-1:-1]={abc}'), 'text[]').as('list'),
							fn('decode', literal('4142'), literal('hex')).as('bytes'),
							cast(literal('{"label":"ok"}'), 'jsonb').as('document'),
						])
						.where(eq('id', 1))
						.all(),
				).resolves.toStrictEqual([
					{
						real: 1.5,
						list: ['abc'],
						bytes: Buffer.from('4142', 'hex'),
						document: { label: 'ok' },
					},
				]);
			});
		});

		it('never asks the pool for a bigint or numeric parser', async () => {
			const asked: number[] = [];
			const options = parsers((oid) => {
				if (oid === 20 || oid === 1700) {
					asked.push(oid);
					throw new Error(`parser of type ${oid} requested`);
				}
				return oid === 25 ? (value: string) => `T${value}` : undefined;
			});
			await withPool(options, async (db) => {
				await expect(
					db
						.select('orders')
						.columns([...totals, fn('max', exprRef('label')).as('label')])
						.all(),
				).resolves.toStrictEqual([{ ...totalsRow, label: 'Tc' }]);
				const read = db
					.select('orders')
					.columns(['id', wCount().as('n'), exprRef('ratio').as('ratio')])
					.orderBy('id');
				const streamed: unknown[] = [];
				for await (const row of read.stream({ chunkSize: 1 }))
					streamed.push(row);
				expect(streamed).toStrictEqual([
					{ id: 1, n: 3n, ratio: '1.5' },
					{ id: 2, n: 3n, ratio: '2.25' },
					{ id: 3, n: 3n, ratio: '0.25' },
				]);
				expect(asked).toStrictEqual([]);
				expect((await read.cursorPaginate({ limit: 1 })).data).toStrictEqual([
					{ id: 1, n: 3n, ratio: '1.5' },
				]);
				expect(asked).toStrictEqual([]);
			});
		});

		it('keeps the pool parser in orm.sql() and a right grouped total beside it', async () => {
			await withPool(
				parsers((oid) =>
					oid === 20 ? (value: string) => `P${value}` : undefined,
				),
				async (db) => {
					await expect(
						db
							.sql(
								`SELECT count(*) AS n FROM ${READS}.orders WHERE id > $1`,
								[0],
							)
							.all(),
					).resolves.toStrictEqual([{ n: 'P3' }]);
					const page = await db
						.select('orders')
						.columns(['id'])
						.groupBy(['id'])
						.orderBy('id')
						.paginate({ page: 1, perPage: 1, withCount: true });
					expect(page.pagination.total).toBe(3);
				},
			);
		});

		it.each([{ binary: false }, { binary: true }])(
			'aligns matchInput rows whatever the boolean parser (binary=$binary)',
			async ({ binary }) => {
				await withPool(
					{
						...parsers((oid) => {
							if (oid === 20) throw new Error('parser of type 20 requested');
							return oid === 16 ? () => 'mark' : undefined;
						}),
						binary,
					},
					async (_db, pool) => {
						await pool.query(
							"CREATE TEMP TABLE flags (id serial PRIMARY KEY, code text UNIQUE, active boolean, ids bigint[] DEFAULT '{7,NULL}', rates numeric[] DEFAULT '{1.10}'); INSERT INTO flags (code, active) VALUES ('b', true)",
						);
						const db = createOrm({
							schema: schema({
								flags: {
									id: {
										type: 'integer',
										primaryKey: true,
										autoIncrement: true,
									},
									code: { type: 'text', unique: true },
									active: 'boolean',
									ids: { type: 'bigint', dbType: 'int8[]', nullable: true },
									rates: {
										type: 'decimal',
										dbType: 'numeric[]',
										nullable: true,
									},
								},
							}),
							adapter: createPgAdapter(pool),
						});
						await expect(
							db
								.upsert('flags')
								.values([
									{ code: 'a', active: true },
									{ code: 'b', active: false },
									{ code: 'c', active: false },
								])
								.onConflict(['code'])
								.doNothing()
								.returning(['code', 'active', 'ids', 'rates'], {
									matchInput: true,
								})
								.execute(),
						).resolves.toStrictEqual([
							{ code: 'a', active: 'mark', ids: [7n, null], rates: ['1.10'] },
							null,
							{ code: 'c', active: 'mark', ids: [7n, null], rates: ['1.10'] },
						]);
					},
				);
			},
		);

		it.each([{ binary: false }, { binary: true }])(
			'exists() refuses a replaced boolean parser (binary=$binary)',
			async ({ binary }) => {
				await withPool(
					{
						...parsers((oid) =>
							oid === 16
								? (value: string) => (value === 't' ? 1 : 0)
								: undefined,
						),
						binary,
					},
					async (db, pool) => {
						const { orders } = db.tables;
						const hooked = createOrm({
							schema: readsSchema,
							adapter: createPgAdapter(pool, { schemaName: READS }),
							hooks: createHookManager().afterQuery((_context, rows) => rows),
						});
						for (const id of [1, 0])
							for (const read of [
								db.select('orders').where(eq('id', id)),
								db.from(orders).where(eq(orders.id, id)),
								hooked.select('orders').where(eq('id', id)),
							])
								await expect(read.exists()).rejects.toThrow(
									/the database returned a boolean and the driver gave a value of type number.*keeps the driver's standard boolean parser/,
								);
					},
				);
				await withPool({ binary }, async (db) => {
					const { orders } = db.tables;
					for (const [id, found] of [
						[1, true],
						[0, false],
					] as const) {
						await expect(
							db.select('orders').where(eq('id', id)).exists(),
						).resolves.toBe(found);
						await expect(
							db.from(orders).where(eq(orders.id, id)).exists(),
						).resolves.toBe(found);
					}
				});
			},
		);
	});

	describe('coalesce', () => {
		it.each([
			[['asString'], '43'],
			[['asNumber'], 42],
			[['plain'], 44n],
			[['asString', 'asNumber'], '43'],
			[['asNumber', 'asString'], '42'],
			[['decimalNumber'], 1.5],
			[['plain', 'decimalNumber'], 44],
			[['small', 'exact'], '6'],
			[['plain', 'asString'], 44n],
			[['storedNumeric'], '45'],
		] as const)(
			'reads coalesce(%j) with the type of its row',
			async (fields, value) => {
				const db = await orm();
				await expect(
					db.select('samples').columns([]).coalesce(fields, 'n').all(),
				).resolves.toStrictEqual([{ n: value }]);
			},
		);

		it('refuses a number above 2^53 and follows its fields in columns()', async () => {
			const db = await orm();
			await expect(
				db.select('samples').columns([]).coalesce(['wide'], 'n').all(),
			).rejects.toThrow(RangeError);
			await expect(
				db
					.select('samples')
					.columns([
						coalesce(['asString', 'asNumber'], 'n'),
						coalesce(['asNumber', 'asString'], 'm'),
					])
					.all(),
			).resolves.toStrictEqual([{ n: '43', m: '42' }]);
		});

		it('reads a wide numeric result as a number it holds exactly', async () => {
			await (await getTestPool()).query(
				`INSERT INTO ${READS}.samples (id, plain) VALUES (2, 18014398509481984)`,
			);
			try {
				await expect(
					(await orm())
						.select('samples')
						.columns([])
						.coalesce(['plain', 'decimalNumber'], 'n')
						.where(eq('id', 2))
						.all(),
				).resolves.toStrictEqual([{ n: 18014398509481984 }]);
			} finally {
				await (await getTestPool()).query(
					`DELETE FROM ${READS}.samples WHERE id = 2`,
				);
			}
		});

		it('leaves a storage it does not recognise to the reported type', async () => {
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE ${READS}.stored (
					id int, quoted int8, tallied ${READS}.tally, short int4, ratio numeric
				);
				INSERT INTO ${READS}.stored VALUES (1, ${LARGE}, ${LARGE}, 5, 1.5);
			`);
			const db = createOrm({
				schema: schema({
					stored: {
						id: 'integer',
						quoted: { type: 'integer', dbType: '"int8"' },
						tallied: { type: 'integer', dbType: `${READS}.tally` },
						short: { type: 'integer', dbType: '"int4"' },
						ratio: { type: 'decimal', js: 'number' },
					},
				}),
				adapter: createPgAdapter(pool, { schemaName: READS }),
			}) as any;
			try {
				for (const field of ['quoted', 'tallied'] as const) {
					await expect(
						db.select('stored').columns([field]).all(),
					).resolves.toStrictEqual([{ [field]: LARGE }]);
					await expect(
						db.select('stored').columns([]).coalesce([field], 'n').all(),
					).resolves.toStrictEqual([{ n: LARGE }]);
				}
				// Quoted, `int4` is still the type the driver reads as a number.
				await expect(
					db
						.select('stored')
						.columns([])
						.coalesce(['short', 'ratio'], 'n')
						.all(),
				).resolves.toStrictEqual([{ n: 5 }]);
			} finally {
				await pool.query(`DROP TABLE ${READS}.stored`);
			}
		});
	});

	describe('js option', () => {
		it('reads a count and an average as asked', async () => {
			const db = await orm();
			await expect(
				db
					.select('orders')
					.columns([
						count().as('n', { js: 'number' }),
						count().as('text', { js: 'string' }),
						fn('avg', numeric('1.5')).as('mean', { js: 'number' }),
					])
					.all(),
			).resolves.toStrictEqual([{ n: 3, text: '3', mean: 1.5 }]);
		});

		it('applies from each entry that names an output', async () => {
			const db = await orm();
			const n = { js: 'number' } as const;
			const big = cast(literal(7), 'bigint');
			await expect(
				db
					.select('orders')
					.columns([
						exprRef('amount').as('ref', n),
						caseWhen(eq('id', 2), big).as('when', n),
						caseWhen(eq('id', 9), big).else(big).as('otherwise', n),
						wCount().as('windowed', n),
						db.select('customers').count('id', 'c').asExpr('query', n),
						subquery('customers')
							.where(eq('id', 1))
							.select('id')
							.max('id')
							.asExpr('largest'),
						subquery('customers').count().asExpr('counted', n),
						subquery('samples').select('plain').asExpr('built', n),
					])
					.where(eq('id', 2))
					.all(),
			).resolves.toStrictEqual([
				{
					ref: 5,
					when: 7,
					otherwise: 7,
					windowed: 1,
					query: 2,
					largest: 1,
					counted: 2,
					built: 44,
				},
			]);
			await expect(
				db.selectExpression(big.as('n', n)).execute(),
			).resolves.toStrictEqual([{ n: 7 }]);
			await expect(
				db
					.selectExpression(subquery('samples').select('plain').asExpr('n', n))
					.execute(),
			).resolves.toStrictEqual([{ n: 44 }]);
		});

		it('leaves the declared read type of the column beside it', async () => {
			const db = await orm();
			await expect(
				db
					.select('samples')
					.columns([
						'asNumber',
						exprRef('asNumber').as('n', { js: 'bigint' }),
						'decimalNumber',
						exprRef('decimalNumber').as('text', { js: 'string' }),
					])
					.all(),
			).resolves.toStrictEqual([
				{ asNumber: 42, n: 42n, decimalNumber: 1.5, text: '1.5' },
			]);
		});

		it('emits the same SQL and parameters as without it', async () => {
			const db = await orm();
			const dump = (options?: { js: 'number' }) => {
				const { sql: text, params } = db
					.select('orders')
					.columns([
						op('+', exprRef('amount'), param(2)).as('n', options),
						subquery('customers')
							.where(eq('id', 1))
							.count()
							.asExpr('c', options),
					])
					.where(eq('id', 3))
					.dump();
				return { sql: text, params };
			};
			const expected = {
				sql: `SELECT amount + $1 AS n, (SELECT count(*) FROM ${READS}.customers WHERE customers.id = $2) AS c FROM ${READS}.orders WHERE orders.id = $3`,
				params: [2, 1, 3],
			};
			expect(dump()).toStrictEqual(expected);
			expect(dump({ js: 'number' })).toStrictEqual(expected);
		});

		it('refuses a value the requested type cannot hold', async () => {
			const db = await orm();
			const read = (expression: ReturnType<typeof cast>, js: string) =>
				db
					.selectExpression(expression.as('n', { js: js as 'number' }))
					.execute();
			await expect(
				read(cast(literal('9007199254740992'), 'bigint'), 'number'),
			).rejects.toThrow(/output "n".*js: ?'bigint'/s);
			for (const value of ['9007199254740992', '-9007199254740992'])
				await expect(
					read(cast(literal(value), 'bigint'), 'number'),
				).rejects.toMatchObject({
					name: 'RangeError',
					message: expect.stringMatching(/output "n".*js: ?'bigint'/s),
					statementExecuted: true,
				});
			for (const value of [
				'0.12345678901234567890',
				'1152921504606846976',
				'NaN',
			])
				await expect(read(numeric(value), 'number')).rejects.toMatchObject({
					name: 'RangeError',
					statementExecuted: true,
				});
		});

		it('refuses an output whose type it does not read, with and without a row', async () => {
			const db = await orm();
			for (const id of [1, 0]) {
				const rows = db.select('orders').where(eq('id', id));
				for (const expression of [
					exprRef('label').as('n', { js: 'number' }),
					boolFn('starts_with', exprRef('label'), literal('a')).as('n', {
						js: 'number',
					}),
				])
					await expect(rows.columns([expression]).all()).rejects.toMatchObject({
						message: expect.stringMatching(
							/"n" has a js option.*applies to bigint and numeric outputs: remove it, or cast the expression/,
						),
						statementExecuted: true,
					});
				await expect(
					rows.columns([exprRef('ratio').as('n', { js: 'bigint' })]).all(),
				).rejects.toMatchObject({
					message: expect.stringMatching(
						/"n" is numeric, which js: 'bigint' cannot read\. Use js: 'string' or js: 'number', or cast the expression to bigint\.$/,
					),
					statementExecuted: true,
				});
			}
		});

		it('marks a refusal after a statement that ran', async () => {
			const db = await orm();
			const wide = db
				.select('orders')
				.columns(['id', exprRef('amount').as('n', { js: 'number' })]);
			await expect(wide.where(eq('id', 1)).all()).rejects.toMatchObject({
				name: 'RangeError',
				statementExecuted: true,
			});
			await withPool({}, async (own, pool) => {
				const submitted = observeSubmittedQueries(pool);
				try {
					const stream = own
						.select('orders')
						.columns([exprRef('label').as('n', { js: 'number' })])
						.stream();
					await expect(stream.next()).rejects.toMatchObject({
						statementExecuted: true,
					});
					const texts = submitted.calls.map(([query]) =>
						typeof query === 'string' ? query : (query as any).text,
					);
					expect(texts.filter((text) => /^FETCH /.test(text))).toHaveLength(1);
				} finally {
					submitted.stop();
				}
			});
			// Only the row read ahead holds the value: rows 3, 2, then 1.
			await expect(
				wide.orderBy('id', 'desc').cursorPaginate({ limit: 2 }),
			).rejects.toMatchObject({ name: 'RangeError', statementExecuted: true });
		});
	});

	describe('js option through CTEs and unions', () => {
		const counted = (db: any, js?: 'number' | 'string') =>
			db.select('orders').columns([count().as('n', js ? { js } : undefined)]);

		/** `left UNION ALL (right)`, which no builder method writes. */
		const nested = (left: any, right: any): SetOperationIntent => ({
			kind: 'setOperation',
			op: 'union',
			all: true,
			left: left.buildIntent(),
			right: right.kind === 'setOperation' ? right : right.buildIntent(),
		});
		const runUnion = async (intent: SetOperationIntent) => {
			const adapter = createPgAdapter(await getTestPool(), {
				model: readsSchema.model,
				schemaName: READS,
			});
			return adapter.execute(
				adapter.compileSetOperation(intent, readsSchema.model),
			);
		};

		it('follows a CTE column at the root and under a join alias', async () => {
			const db = await orm();
			const cte = db.withCte('sums').as(
				db
					.select('orders')
					.columns([
						'customerId',
						fn('sum', exprRef('quantity')).as('n', { js: 'number' }),
					])
					.groupBy(['customerId']),
			);
			await expect(
				cte
					.query((q: any) =>
						q.select('sums').columns(['n']).orderBy('customerId'),
					)
					.all(),
			).resolves.toStrictEqual([{ n: 5 }, { n: 4 }]);
			await expect(
				cte
					.query((q: any) =>
						q
							.select('customers')
							.join('sums', {
								as: 's',
								on: eq('customers.id', exprRef('s.customerId')),
							})
							.columns(['id', exprRef('s.n').as('units')])
							.orderBy('id'),
					)
					.all(),
			).resolves.toStrictEqual([
				{ id: 1, units: 5 },
				{ id: 2, units: 4 },
			]);
		});

		it('ignores an option of a text CTE column that is not selected', async () => {
			const db = await orm();
			await expect(
				db
					.withCte('named')
					.as(
						db
							.select('orders')
							.columns(['id', exprRef('label').as('n', { js: 'number' })]),
					)
					.query((q: any) => q.select('named').columns(['id']).orderBy('id'))
					.all(),
			).resolves.toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
		});

		it('reads every row of a union with the option of its first branch', async () => {
			const db = await orm();
			await expect(
				counted(db, 'number').unionAll(counted(db)).all(),
			).resolves.toStrictEqual([{ n: 3 }, { n: 3 }]);
			await expect(
				counted(db, 'number').unionAll(counted(db, 'number')).all(),
			).resolves.toStrictEqual([{ n: 3 }, { n: 3 }]);
			const fraction = db
				.select('orders')
				.columns([numeric('1.5').as('n', { js: 'number' })])
				.where(eq('id', 1));
			await expect(
				counted(db, 'number').unionAll(fraction).all(),
			).resolves.toStrictEqual([{ n: 3 }, { n: 1.5 }]);
			await expect(
				runUnion(
					nested(
						counted(db, 'number'),
						nested(counted(db), counted(db, 'number')),
					),
				),
			).resolves.toStrictEqual([{ n: 3 }, { n: 3 }, { n: 3 }]);
		});

		it('settles two declared number columns of different families', async () => {
			const db = await orm();
			const branches = (options?: { js: 'number' }) =>
				db
					.select('samples')
					.columns([exprRef('asNumber').as('n', options)])
					.unionAll(
						db.select('samples').columns([exprRef('decimalNumber').as('n')]),
					)
					.all();
			await expect(branches({ js: 'number' })).resolves.toStrictEqual([
				{ n: 42 },
				{ n: 1.5 },
			]);
			await expect(branches()).rejects.toThrow(
				/align the set-operation branches/,
			);
			// The same two columns, one level further down.
			const number = (field: string, options?: { js: 'number' }) =>
				db.select('samples').columns([exprRef(field).as('n', options)]);
			const inner = () => nested(number('asNumber'), number('decimalNumber'));
			// The option on one output settles nothing for the output beside it.
			const pair = (left: any, right: any) =>
				db.select('samples').columns([left.as('n'), right.as('m')]);
			await expect(
				runUnion(
					nested(
						db
							.select('samples')
							.columns([
								exprRef('plain').as('n', { js: 'number' }),
								cast(literal(1), 'bigint').as('m'),
							]),
						nested(
							pair(exprRef('plain'), exprRef('asNumber')),
							pair(exprRef('plain'), exprRef('decimalNumber')),
						),
					),
				),
			).rejects.toThrow(/numeric result for "m".*align the set-operation/);
			await expect(
				runUnion(nested(number('plain', { js: 'number' }), inner())),
			).resolves.toStrictEqual([{ n: 44 }, { n: 42 }, { n: 1.5 }]);
			await expect(runUnion(nested(number('plain'), inner()))).rejects.toThrow(
				/align the set-operation branches/,
			);
		});

		it('settles a recursive CTE of different families where it is selected', async () => {
			const db = await orm();
			const chain = db.recursive('chain', {
				base: db.select('samples').columns([exprRef('asNumber').as('n')]),
				step: db.select('samples').columns([exprRef('decimalNumber').as('n')]),
			});
			await expect(
				chain.columns([exprRef('n').as('n', { js: 'string' })]).all(),
			).resolves.toStrictEqual([{ n: '42' }, { n: '1.5' }]);
			await expect(chain.columns(['n']).all()).rejects.toThrow(
				/align the set-operation branches/,
			);
		});

		it('refuses an option the first branch does not have', async () => {
			const db = await orm();
			const late = /^Output "n" asks for js: .*first branch/s;
			expect(() => counted(db).unionAll(counted(db, 'number')).dump()).toThrow(
				late,
			);
			expect(() =>
				counted(db, 'number').unionAll(counted(db, 'string')).dump(),
			).toThrow(late);
			await expect(
				runUnion(
					nested(counted(db), nested(counted(db), counted(db, 'number'))),
				),
			).rejects.toThrow(late);
			expect(() =>
				db
					.recursive('chain', {
						base: db
							.select('orders')
							.columns(['id', 'amount'])
							.where(eq('id', 2)),
						step: db
							.select('chain')
							.columns([
								'id',
								exprRef('chain.amount').as('amount', { js: 'number' }),
							])
							.where(eq('id', 0)),
					})
					.columns(['amount'])
					.dump(),
			).toThrow(/"?amount"?.*first branch/s);
		});

		it('refuses an option whose position a star leaves open', async () => {
			const db = await orm();
			const star = () => db.select('returned').columns(['*']);
			const named = (js?: 'number') =>
				db
					.select('returned')
					.columns([
						'id',
						cast(literal(8), 'bigint').as('n', js ? { js } : undefined),
					]);
			expect(() => star().unionAll(named('number')).dump()).toThrow(
				/position of output "n", which has a js option, is open in a set operation because of a '\*'\. Name the columns/,
			);
			// After the last star, a position is known from the right.
			const suffixed = (js?: 'number' | 'string') =>
				db
					.select('returned')
					.columns([
						'*',
						cast(literal(8), 'bigint').as('n', js ? { js } : undefined),
					])
					.where(eq('id', 9));
			await expect(
				suffixed('number').unionAll(suffixed('number')).all(),
			).resolves.toStrictEqual([
				{ id: 9, undeclared: 8n, n: 8 },
				{ id: 9, undeclared: 8n, n: 8 },
			]);
			expect(() =>
				suffixed('number').unionAll(suffixed('string')).dump(),
			).toThrow(/"n" asks for js: 'string' in a later branch/);
			// The first branch governs its own position whatever follows it.
			await expect(
				named('number')
					.where(eq('id', 9))
					.unionAll(star().where(eq('id', 9)))
					.all(),
			).resolves.toStrictEqual([
				{ id: 9, n: 8 },
				{ id: 9, n: 8 },
			]);
		});

		it('lets the first branch decide where a nested union would be ambiguous', async () => {
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE ${READS}.single (n bigint);
				INSERT INTO ${READS}.single VALUES (9);
			`);
			const single = schema({
				single: { n: { type: 'bigint', js: 'number' } },
			});
			const adapter = createPgAdapter(pool, {
				model: single.model,
				schemaName: READS,
			});
			const db = createOrm({ schema: single, adapter }) as any;
			const run = (js?: 'string') =>
				adapter.execute(
					adapter.compileSetOperation(
						nested(
							db
								.select('single')
								.columns([exprRef('n').as('n', js ? { js } : undefined)]),
							nested(
								db.select('single').columns(['n']),
								db.select('single').columns(['*']),
							),
						),
						single.model,
					),
				);
			try {
				await expect(run('string')).resolves.toStrictEqual([
					{ n: '9' },
					{ n: '9' },
					{ n: '9' },
				]);
				await expect(run()).rejects.toThrow(/the position of "n" is ambiguous/);
			} finally {
				await pool.query(`DROP TABLE ${READS}.single`);
			}
		});

		it('keeps the option of a recursive anchor whose step selects a star', async () => {
			const pool = await getTestPool();
			await pool.query(`
				CREATE TABLE ${READS}.single (n bigint);
				INSERT INTO ${READS}.single VALUES (9);
			`);
			const db = createOrm({
				schema: schema({ single: { n: 'bigint' } }),
				adapter: createPgAdapter(pool, { schemaName: READS }),
			}) as any;
			const chain = () =>
				db.recursive('chain', {
					base: db
						.select('single')
						.columns([exprRef('n').as('n', { js: 'number' })]),
					step: db.select('single').columns(['*']),
				});
			try {
				await expect(chain().columns(['n']).all()).resolves.toStrictEqual([
					{ n: 9 },
					{ n: 9 },
				]);
				await expect(chain().all()).resolves.toStrictEqual([
					{ n: 9 },
					{ n: 9 },
				]);
				// The anchor's own star, with the option after it.
				const starred = () =>
					db.recursive('chain', {
						base: db
							.select('single')
							.columns([
								'*',
								cast(literal(7), 'bigint').as('m', { js: 'number' }),
							]),
						step: db
							.select('single')
							.columns(['n', cast(literal(8), 'bigint').as('m')]),
					});
				await expect(starred().columns(['m']).all()).resolves.toStrictEqual([
					{ m: 7 },
					{ m: 8 },
				]);
				await expect(starred().all()).resolves.toStrictEqual([
					{ n: 9n, m: 7 },
					{ n: 9n, m: 8 },
				]);
			} finally {
				await pool.query(`DROP TABLE ${READS}.single`);
			}
		});

		it('reads both rows of a recursive CTE with the option of its anchor', async () => {
			const db = await orm();
			const chain = db.recursive('chain', {
				base: db
					.select('orders')
					.columns(['id', exprRef('amount').as('amount', { js: 'number' })])
					.where(eq('id', 2)),
				step: db
					.select('chain')
					.columns([
						op('+', exprRef('chain.id'), literal(1)).as('id'),
						'amount',
					])
					.where(eq('id', 2)),
			});
			const rows = [
				{ id: 2, amount: 5 },
				{ id: 3, amount: 5 },
			];
			await expect(
				chain.columns(['id', 'amount']).orderBy('id').all(),
			).resolves.toStrictEqual(rows);
			// Every column of the CTE, whose body names them.
			await expect(chain.orderBy('id').all()).resolves.toStrictEqual(rows);
		});

		it('takes the option of a CTE column in a union as a declared read type', async () => {
			const db = await orm();
			// The option set on the body of `counted`, which NQL has no syntax for.
			const read = async (
				text: string,
				options: Record<string, 'number' | 'string'> = { counted: 'number' },
			) => {
				const { ast, errors } = compileNql(text, readsSchema.model);
				expect(errors).toEqual([]);
				const bindings = structuredClone(ast!.bindings!);
				for (const [name, body] of bindings)
					for (const column of (body as any).select.columns)
						column.js = options[name];
				const adapter = createPgAdapter(await getTestPool(), {
					model: readsSchema.model,
					schemaName: READS,
				});
				return adapter.execute(
					adapter.compile({ ...ast!, bindings }, { model: readsSchema.model }),
				);
			};
			await expect(
				read(`orders | select count(*) as n | bind counted
orders | select count(*) as n | union all (counted | select n)`),
			).resolves.toStrictEqual([{ n: 3n }, { n: 3n }]);
			await expect(
				read(`orders | select count(*) as n | bind counted
counted | select n | union all (orders | select count(*) as n)`),
			).resolves.toStrictEqual([{ n: 3n }, { n: 3n }]);
			await expect(
				read(`orders | select count(*) as n | bind counted
counted | select n | union all (counted | select n)`),
			).resolves.toStrictEqual([{ n: 3 }, { n: 3 }]);
			await expect(
				read(
					`orders | select count(*) as n | bind counted
orders | select count(*) as n | bind written
counted | select n | union all (written | select n)`,
					{ counted: 'number', written: 'string' },
				),
			).resolves.toStrictEqual([{ n: 3n }, { n: 3n }]);
			await expect(
				db
					.recursive('chain', {
						base: db
							.select('orders')
							.columns([
								'id',
								exprRef('amount').as('left', { js: 'number' }),
								exprRef('amount').as('right'),
							])
							.where(eq('id', 2)),
						step: db
							.select('chain')
							.columns([
								op('+', exprRef('chain.id'), literal(1)).as('id'),
								exprRef('chain.right').as('left'),
								exprRef('chain.left').as('right'),
							])
							.where(eq('id', 2)),
					})
					.columns(['id', 'left', 'right'])
					.orderBy('id')
					.all(),
			).resolves.toStrictEqual([
				{ id: 2, left: 5, right: 5n },
				{ id: 3, left: 5, right: 5n },
			]);
		});
	});

	describe('js option where it is not an output', () => {
		it('is refused before anything is sent', async () => {
			await withPool({}, async (db, pool) => {
				const submitted = observeSubmittedQueries(pool);
				try {
					const counting = (options?: { js: 'number' }) =>
						subquery('customers').count().asExpr('n', options);
					const js = { js: 'number' } as const;
					const cased = (options?: { js: 'number' }) =>
						db.selectExpression(
							caseWhen(gt(counting(options), 1), literal('many'))
								.else(literal('few'))
								.as('size'),
						);
					const places = [
						(options?: typeof js) => cased(options).execute(),
						(options?: typeof js) =>
							db
								.select('orders')
								.columns(['id'])
								.where(gt(counting(options), 1))
								.all(),
						(options?: typeof js) =>
							db
								.select('orders')
								.columns(['id'])
								.orderBy(counting(options))
								.all(),
						(options?: typeof js) => {
							const selected = counting(options);
							return db
								.select('orders')
								.columns(['id', selected])
								.orderBy(selected)
								.all();
						},
					];
					const wholeRow = op(
						'@@@',
						exprRef('orders.*').as('n', js),
						literal('a'),
					);
					const attempts = [
						...places.map((place) => () => place(js)),
						() =>
							db
								.select('orders')
								.columns([wholeRow.as('match')])
								.all(),
						() => db.select('orders').columns(['id']).where(wholeRow).all(),
						() =>
							db
								.selectExpression(
									db
										.select('orders')
										.columns([exprRef('amount').as('n', js)])
										.where(eq('id', 1))
										.asExpr('v'),
								)
								.execute(),
						() =>
							db
								.selectExpression(
									db
										.select('orders')
										.columns([rowNumber().orderBy('id').as('n', js)])
										.where(eq('id', 1))
										.asExpr('v'),
								)
								.execute(),
					];
					for (const attempt of attempts)
						await expect((async () => attempt())()).rejects.toThrow(
							/'n' is (used inside another expression|selected inside a subquery).*not an output/,
						);
					expect(submitted.calls).toStrictEqual([]);
					await expect(cased().execute()).resolves.toStrictEqual([
						{ size: 'many' },
					]);
					expect(submitted.calls).toHaveLength(1);
					for (const [index, place] of places.entries()) {
						submitted.calls.length = 0;
						await expect(place(), `place ${index}`).resolves.toBeDefined();
						expect(submitted.calls).toHaveLength(1);
					}
					await expect(
						db
							.select('orders')
							.columns(['id', exprRef('amount').as('n', { js: 'string' })])
							.orderBy('n')
							.limit(1)
							.all(),
					).resolves.toStrictEqual([{ id: 2, n: '5' }]);
				} finally {
					submitted.stop();
				}
			});
		});

		it.each(['param', 'literal'] as const)(
			'refuses a %s with an option in a branch, a filter and an assigned value',
			async (kind) => {
				await withPool({}, async (db, pool) => {
					const submitted = observeSubmittedQueries(pool);
					try {
						const value = (js: boolean): any => {
							const bare: any = kind === 'param' ? param(5) : literal(5);
							return js ? bare.as('n', { js: 'number' }) : bare;
						};
						const places: ((operand: any) => any)[] = [
							(operand) =>
								db
									.select('orders')
									.columns([
										caseWhen(eq('id', 1), operand).else(literal(0)).as('v'),
									]),
							(operand) =>
								db
									.select('orders')
									.columns([
										caseWhen(eq('id', 1), literal(0)).else(operand).as('v'),
									]),
							(operand) =>
								db.select('orders').columns(['id']).where(eq('id', operand)),
							(operand) =>
								db
									.select('orders')
									.columns(['id'])
									.count('id', 'c')
									.groupBy(['id'])
									.having(gt('c', operand)),
							(operand) =>
								db
									.update('orders')
									.set({ amount: operand })
									.where(eq('id', 99)),
							// A list accepts no other expression than param() (#1064).
							...(kind === 'param'
								? [
										(operand: any) =>
											db
												.select('orders')
												.columns(['id'])
												.where(inArray('id', [operand])),
									]
								: []),
						];
						for (const place of places) {
							await expect(
								(async () => place(value(true)).execute())(),
							).rejects.toThrow(/'n' is used inside another expression/);
						}
						expect(submitted.calls).toStrictEqual([]);
						for (const place of places) await place(value(false)).execute();
						expect(submitted.calls).toHaveLength(places.length);
					} finally {
						submitted.stop();
					}
				});
			},
		);

		it('refuses one alias with two read types and keeps equal ones as one output', async () => {
			const db = await orm();
			const twice = (left?: 'number' | 'string', right?: 'number') =>
				db
					.select('orders')
					.columns([
						exprRef('amount').as('n', left ? { js: left } : undefined),
						exprRef('amount').as('n', right ? { js: right } : undefined),
					])
					.where(eq('id', 2))
					.all();
			await expect((async () => twice(undefined, 'number'))()).rejects.toThrow(
				/conflicting public key 'n'/,
			);
			await expect((async () => twice('number'))()).rejects.toThrow(
				/conflicting public key 'n'/,
			);
			await expect((async () => twice('string', 'number'))()).rejects.toThrow(
				/conflicting public key 'n'/,
			);
			await expect(twice('number', 'number')).resolves.toStrictEqual([
				{ n: 5 },
			]);
		});
	});

	describe('count(), sum(), avg(), min() and max() as expressions (#1920)', () => {
		// `ledger` has duplicates and nulls, so that count(), count(field),
		// count(distinct(field)) and FILTER each give their own number.
		const LEDGER = `FROM ${READS}.ledger`;
		const ORDERS_CUSTOMER = `FROM ${READS}.orders JOIN ${READS}.customers AS customer ON orders."customerId" = customer.id`;
		type Case = {
			readonly label: string;
			readonly query: (db: any) => any;
			readonly sql: string;
			readonly params: readonly unknown[];
			readonly rows: readonly unknown[];
		};
		const cases: readonly Case[] = [
			{
				label: 'count per group',
				query: (db) =>
					db
						.select('ledger')
						.columns(['buyer', countRows().as('n')])
						.groupBy(['buyer'])
						.orderBy('buyer'),
				sql: `SELECT ledger.buyer, count(*) AS n ${LEDGER} GROUP BY ledger.buyer ORDER BY ledger.buyer ASC`,
				params: [],
				rows: [
					{ buyer: 1, n: 3n },
					{ buyer: 2, n: 2n },
				],
			},
			{
				label: 'count per group with fn(), the same SQL and values',
				query: (db) =>
					db
						.select('ledger')
						.columns(['buyer', fn('count', star()).as('n')])
						.groupBy(['buyer'])
						.orderBy('buyer'),
				sql: `SELECT ledger.buyer, count(*) AS n ${LEDGER} GROUP BY ledger.buyer ORDER BY ledger.buyer ASC`,
				params: [],
				rows: [
					{ buyer: 1, n: 3n },
					{ buyer: 2, n: 2n },
				],
			},
			{
				label: 'count distinct qualifies its column',
				query: (db) =>
					db.select('ledger').columns([countRows(distinct('buyer')).as('c')]),
				sql: `SELECT count(DISTINCT ledger.buyer) AS c ${LEDGER}`,
				params: [],
				rows: [{ c: 2n }],
			},
			{
				label: 'count distinct with fn() leaves its column bare',
				query: (db) =>
					db.select('ledger').columns([fn('count', distinct('buyer')).as('c')]),
				sql: `SELECT count(DISTINCT buyer) AS c ${LEDGER}`,
				params: [],
				rows: [{ c: 2n }],
			},
			{
				label: 'sum read as a number',
				query: (db) =>
					db.select('ledger').columns([sum('total').as('s', { js: 'number' })]),
				sql: `SELECT sum(ledger.total) AS s ${LEDGER}`,
				params: [],
				rows: [{ s: 49.5 }],
			},
			{
				label: 'sum read as a number with fn()',
				query: (db) =>
					db
						.select('ledger')
						.columns([fn('sum', exprRef('total')).as('s', { js: 'number' })]),
				sql: `SELECT sum(total) AS s ${LEDGER}`,
				params: [],
				rows: [{ s: 49.5 }],
			},
			{
				label: 'filtered count',
				query: (db) =>
					db
						.select('ledger')
						.columns([countRows().filter(eq('status', 'paid')).as('paid')]),
				sql: `SELECT count(*) FILTER (WHERE ledger.status = $1) AS paid ${LEDGER}`,
				params: ['paid'],
				rows: [{ paid: 3n }],
			},
			{
				label: 'filtered count named first',
				query: (db) =>
					db
						.select('ledger')
						.columns([countRows().as('paid').filter(eq('status', 'paid'))]),
				sql: `SELECT count(*) FILTER (WHERE ledger.status = $1) AS paid ${LEDGER}`,
				params: ['paid'],
				rows: [{ paid: 3n }],
			},
			{
				label: 'filtered count with fn()',
				query: (db) =>
					db
						.select('ledger')
						.columns([
							fn('count', star()).filter(eq('status', 'paid')).as('paid'),
						]),
				sql: `SELECT count(*) FILTER (WHERE ledger.status = $1) AS paid ${LEDGER}`,
				params: ['paid'],
				rows: [{ paid: 3n }],
			},
			{
				label: 'a filtered sum read as a number, in either order',
				query: (db) =>
					db
						.select('ledger')
						.columns([
							sum('total')
								.filter(eq('status', 'paid'))
								.as('first', { js: 'number' }),
							sum('total')
								.as('second', { js: 'number' })
								.filter(eq('status', 'paid')),
						]),
				sql: `SELECT sum(ledger.total) FILTER (WHERE ledger.status = $1) AS first, sum(ledger.total) FILTER (WHERE ledger.status = $2) AS second ${LEDGER}`,
				params: ['paid', 'paid'],
				rows: [{ first: 25.25, second: 25.25 }],
			},
			{
				label: 'each variant gives its own number',
				query: (db) =>
					db
						.select('ledger')
						.columns([
							countRows().as('rows'),
							countRows('note').as('notes'),
							countRows(distinct('note')).as('distinctNotes'),
							sum(distinct('total')).as('distinctSum'),
							avg(distinct('quantity')).as('distinctAvg'),
							sum('total').as('sum'),
							avg('quantity').as('avg'),
						]),
				sql: `SELECT count(*) AS rows, count(ledger.note) AS notes, count(DISTINCT ledger.note) AS "distinctNotes", sum(DISTINCT ledger.total) AS "distinctSum", avg(DISTINCT ledger.quantity) AS "distinctAvg", sum(ledger.total) AS sum, avg(ledger.quantity) AS avg ${LEDGER}`,
				params: [],
				rows: [
					{
						rows: 5n,
						notes: 4n,
						distinctNotes: 2n,
						distinctSum: '34.75',
						distinctAvg: '2.7500000000000000',
						sum: '49.50',
						avg: '3.2000000000000000',
					},
				],
			},
			{
				label: 'min and max read as the builder reads them',
				query: (db) =>
					db
						.select('ledger')
						.columns([
							min('total').as('lo'),
							max('total').as('hi'),
							min('price').as('plo'),
							max('price').as('phi'),
							min('status').as('s'),
						]),
				sql: `SELECT min(ledger.total) AS lo, max(ledger.total) AS hi, min(ledger.price) AS plo, max(ledger.price) AS phi, min(ledger.status) AS s ${LEDGER}`,
				params: [],
				rows: [
					{ lo: '4.25', hi: '20.00', plo: '4.25', phi: '20.00', s: 'open' },
				],
			},
			{
				label: "the builder's min and max of a column read as a number",
				query: (db) =>
					db.select('ledger').min('price', 'plo').max('price', 'phi'),
				sql: `SELECT min(ledger.price) AS plo, max(ledger.price) AS phi ${LEDGER}`,
				params: [],
				rows: [{ plo: '4.25', phi: '20.00' }],
			},
			{
				label: 'an explicit js on each helper',
				query: (db) =>
					db
						.select('ledger')
						.columns([
							countRows().as('n', { js: 'number' }),
							sum('quantity').as('s', { js: 'string' }),
							avg(distinct('quantity')).as('a', { js: 'number' }),
							min('total').as('lo', { js: 'number' }),
							max('total').as('hi', { js: 'number' }),
						]),
				sql: `SELECT count(*) AS n, sum(ledger.quantity) AS s, avg(DISTINCT ledger.quantity) AS a, min(ledger.total) AS lo, max(ledger.total) AS hi ${LEDGER}`,
				params: [],
				rows: [{ n: 5, s: '16', a: 2.75, lo: 4.25, hi: 20 }],
			},
			{
				label: 'an empty table',
				query: (db) =>
					db
						.select('blank')
						.columns([
							countRows().as('n'),
							sum('total').as('s'),
							avg('total').as('a'),
							min('total').as('lo'),
							max('total').as('hi'),
						]),
				sql: `SELECT count(*) AS n, sum(blank.total) AS s, avg(blank.total) AS a, min(blank.total) AS lo, max(blank.total) AS hi FROM ${READS}.blank`,
				params: [],
				rows: [{ n: 0n, s: null, a: null, lo: null, hi: null }],
			},
			{
				label: 'a column of the root after a join where both tables have it',
				query: (db) =>
					db
						.select('orders')
						.join('customer')
						.columns([countRows('id').as('n')]),
				sql: `SELECT count(orders.id) AS n ${ORDERS_CUSTOMER}`,
				params: [],
				rows: [{ n: 3n }],
			},
			{
				label: "the builder's count of the same column after the join",
				query: (db) => db.select('orders').join('customer').count('id', 'n'),
				sql: `SELECT count(orders.id) AS n ${ORDERS_CUSTOMER}`,
				params: [],
				rows: [{ n: 3n }],
			},
			{
				label: 'a relation column',
				query: (db) =>
					db
						.select('orders')
						.join('customer')
						.columns([min('customer.name').as('m')]),
				sql: `SELECT min(customer.name) AS m ${ORDERS_CUSTOMER}`,
				params: [],
				rows: [{ m: 'Ada' }],
			},
			{
				label: 'a ColumnRef reached through the relation',
				query: (db) =>
					db
						.select('orders')
						.join('customer')
						.columns([max(db.tables.orders.customer.name).as('m')]),
				sql: `SELECT max(customer.name) AS m ${ORDERS_CUSTOMER}`,
				params: [],
				rows: [{ m: 'Lin' }],
			},
			{
				label: 'an empty table read through js',
				query: (db) =>
					db
						.select('blank')
						.columns([
							countRows().as('n', { js: 'number' }),
							sum('total').as('s', { js: 'number' }),
							avg('total').as('a', { js: 'number' }),
							min('total').as('lo', { js: 'number' }),
							max('total').as('hi', { js: 'number' }),
						]),
				sql: `SELECT count(*) AS n, sum(blank.total) AS s, avg(blank.total) AS a, min(blank.total) AS lo, max(blank.total) AS hi FROM ${READS}.blank`,
				params: [],
				rows: [{ n: 0, s: null, a: null, lo: null, hi: null }],
			},
			{
				label: 'two equal aggregates, one named, read as one value',
				query: (db) =>
					db
						.select('ledger')
						.columns([countRows(), countRows().as('count')])
						.orderBy('count'),
				sql: `SELECT count(*) AS count FROM ${READS}.ledger ORDER BY count ASC`,
				params: [],
				rows: [{ count: 5n }],
			},
			{
				label: 'ordered by the alias of an aggregate read through js',
				query: (db) =>
					db
						.select('ledger')
						.columns(['buyer', countRows().as('n', { js: 'number' })])
						.groupBy(['buyer'])
						.orderBy('n', 'desc'),
				sql: `SELECT ledger.buyer, count(*) AS n FROM ${READS}.ledger GROUP BY ledger.buyer ORDER BY n DESC`,
				params: [],
				rows: [
					{ buyer: 1, n: 3 },
					{ buyer: 2, n: 2 },
				],
			},
			{
				label: 'an option without js keeps the default read',
				query: (db) =>
					db
						.select('ledger')
						.columns([countRows().as('n', {}), sum('total').as('s', {})]),
				sql: `SELECT count(*) AS n, sum(ledger.total) AS s FROM ${READS}.ledger`,
				params: [],
				rows: [{ n: 5n, s: '49.50' }],
			},
			{
				label: 'an explicit join alias',
				query: (db) =>
					db
						.select('orders')
						.join('customer', { as: 'buyer' })
						.columns([max('buyer.name').as('m')]),
				sql: `SELECT max(buyer.name) AS m FROM ${READS}.orders JOIN ${READS}.customers AS buyer ON orders."customerId" = buyer.id`,
				params: [],
				rows: [{ m: 'Lin' }],
			},
			{
				label: 'two hops through the emitted range alias',
				query: (db) =>
					db
						.select('sales')
						.join('shop.region')
						.columns([min('shop_region.name').as('m'), countRows().as('n')]),
				sql: `SELECT min(shop_region.name) AS m, count(*) AS n FROM ${READS}.sales JOIN ${READS}.shops AS shop ON sales.shop_id = shop.id JOIN ${READS}.regions AS shop_region ON shop.region_id = shop_region.id`,
				params: [],
				rows: [{ m: 'north', n: 3n }],
			},
			{
				label: "count('*')",
				query: (db) => db.select('ledger').columns([countRows('*').as('n')]),
				sql: `SELECT count(*) AS n ${LEDGER}`,
				params: [],
				rows: [{ n: 5n }],
			},
			{
				label: 'having',
				query: (db) =>
					db
						.select('ledger')
						.columns(['buyer'])
						.groupBy(['buyer'])
						.having(countRows().gt(2)),
				sql: `SELECT ledger.buyer ${LEDGER} GROUP BY ledger.buyer HAVING count(*) > $1`,
				params: [2],
				rows: [{ buyer: 1 }],
			},
			{
				label: 'having with a filtered count',
				query: (db) =>
					db
						.select('ledger')
						.columns(['buyer'])
						.groupBy(['buyer'])
						.having(countRows().filter(eq('status', 'open')).gt(0)),
				sql: `SELECT ledger.buyer ${LEDGER} GROUP BY ledger.buyer HAVING count(*) FILTER (WHERE ledger.status = $1) > $2`,
				params: ['open', 0],
				rows: [{ buyer: 2 }],
			},
			{
				label: 'orderBy(count())',
				query: (db) =>
					db
						.select('ledger')
						.columns(['buyer'])
						.groupBy(['buyer'])
						.orderBy(countRows(), 'asc'),
				sql: `SELECT ledger.buyer ${LEDGER} GROUP BY ledger.buyer ORDER BY count(*) ASC`,
				params: [],
				rows: [{ buyer: 2 }, { buyer: 1 }],
			},
			{
				label: 'orderBy with a filtered sum',
				query: (db) =>
					db
						.select('ledger')
						.columns(['buyer'])
						.groupBy(['buyer'])
						.orderBy(sum('total').filter(eq('status', 'open')), 'desc'),
				sql: `SELECT ledger.buyer ${LEDGER} GROUP BY ledger.buyer ORDER BY sum(ledger.total) FILTER (WHERE ledger.status = $1) DESC`,
				params: ['open'],
				rows: [{ buyer: 1 }, { buyer: 2 }],
			},
			{
				label: 'cast of a filtered count',
				query: (db) =>
					db
						.select('ledger')
						.columns([
							cast(countRows().filter(eq('status', 'paid')), 'integer').as(
								'paid',
							),
						]),
				sql: `SELECT CAST(count(*) FILTER (WHERE ledger.status = $1) AS integer) AS paid ${LEDGER}`,
				params: ['paid'],
				rows: [{ paid: 3 }],
			},
			{
				label: 'an unaliased count',
				query: (db) => db.select('ledger').columns([countRows()]),
				sql: `SELECT count(*) ${LEDGER}`,
				params: [],
				rows: [{ count: 5n }],
			},
			{
				label: "the builder's unaliased count",
				query: (db) => db.select('ledger').count(),
				sql: `SELECT count(*) ${LEDGER}`,
				params: [],
				rows: [{ count: 5n }],
			},
		];

		beforeAll(async () => {
			await (await getTestPool()).query(`
				CREATE TABLE ${READS}.ledger (
					id int PRIMARY KEY, buyer int NOT NULL, total numeric NOT NULL, price numeric NOT NULL,
					quantity int NOT NULL, status text, note text
				);
				INSERT INTO ${READS}.ledger VALUES
					(1, 1, 10.50, 10.50, 2, 'paid', 'a'),
					(2, 1, 10.50, 10.50, 3, 'paid', 'a'),
					(3, 2, 4.25, 4.25, 5, 'open', 'b'),
					(4, 1, 20.00, 20.00, 1, NULL, NULL),
					(5, 2, 4.25, 4.25, 5, 'paid', 'b');
				CREATE TABLE ${READS}.blank (id int PRIMARY KEY, total numeric NOT NULL);
				CREATE TABLE ${READS}.regions (id int PRIMARY KEY, name text NOT NULL);
				INSERT INTO ${READS}.regions VALUES (1, 'north'), (2, 'south'), (3, 'east');
				CREATE TABLE ${READS}.shops (id int PRIMARY KEY, region_id int NOT NULL);
				INSERT INTO ${READS}.shops VALUES (1, 2), (2, 1);
				CREATE TABLE ${READS}.sales (id int PRIMARY KEY, shop_id int NOT NULL);
				INSERT INTO ${READS}.sales VALUES (1, 1), (2, 1), (3, 2);
			`);
		});

		it.each(cases)('$label', async (c) => {
			const db = await orm();
			const dump = c.query(db).dump();
			expect({ sql: dump.sql, params: dump.params }).toStrictEqual({
				sql: c.sql,
				params: c.params,
			});
			await expect(c.query(db).all()).resolves.toStrictEqual(c.rows);
		});

		it('refuses a sum that a number cannot hold, read through js', async () => {
			const db = await orm();
			await expect(
				db
					.select('orders')
					.columns([sum('amount').as('s', { js: 'number' })])
					.all(),
			).rejects.toThrow(
				'Cannot convert decimal output "s" to number: value is not exactly representable as a JavaScript number.',
			);
		});

		it('refuses js on an operand, and a missing column, before anything is sent', async () => {
			await withPool({}, async (db, pool) => {
				const submitted = observeSubmittedQueries(pool);
				try {
					const js = { js: 'number' } as const;
					const operand =
						"'n' is used inside another expression, a filter or an ordering, where it is not an output; set `js` on the expression that is selected";
					const refused: readonly [() => any, string][] = [
						[
							() =>
								db
									.select('ledger')
									.columns(['buyer'])
									.groupBy(['buyer'])
									.having(countRows().as('n', js).gt(1)),
							`Invalid js option: ${operand}`,
						],
						[
							() =>
								db
									.select('ledger')
									.columns(['buyer'])
									.groupBy(['buyer'])
									.orderBy(countRows().as('n', js), 'desc'),
							`Invalid js option: ${operand}`,
						],
						[
							() =>
								db
									.select('ledger')
									.columns([cast(countRows().as('n', js), 'integer').as('c')]),
							`Invalid js option: ${operand}`,
						],
						[
							() => db.select('ledger').columns([sum('nope').as('s')]),
							"Table 'ledger' has no column 'nope'.",
						],
					];
					for (const [query, message] of refused) {
						expect(() => query().dump()).toThrow(message);
						await expect((async () => query().all())()).rejects.toThrow(
							message,
						);
					}
					expect(submitted.calls).toStrictEqual([]);
					await expect(
						db
							.select('ledger')
							.columns(['buyer'])
							.groupBy(['buyer'])
							.having(countRows().gt(2))
							.all(),
					).resolves.toStrictEqual([{ buyer: 1 }]);
					expect(submitted.calls).toHaveLength(1);
				} finally {
					submitted.stop();
				}
			});
		});

		it('refuses at the call, before any query', async () => {
			const db = await orm();
			const named: Record<string, (field: string) => unknown> = {
				sum,
				avg,
				min,
				max,
			};
			const refused: readonly [() => unknown, string][] = [
				[
					() => countRows(''),
					'Invalid count: field is empty; write count() for count(*)',
				],
				[
					() => sum(distinct('')),
					'Invalid sum: field is empty; name the column to aggregate',
				],
				[
					() => countRows(distinct('*')),
					"Invalid count: count(distinct('*')) is not valid SQL: PostgreSQL has no DISTINCT over every column; name a column",
				],
				[
					() => sum(distinct('*')),
					"Invalid sum: sum(distinct('*')) is not valid SQL: PostgreSQL has no DISTINCT over every column; name a column",
				],
				[
					() => avg(distinct('*')),
					"Invalid avg: avg(distinct('*')) is not valid SQL: PostgreSQL has no DISTINCT over every column; name a column",
				],
				[
					() => db.select('ledger').having(countRows(distinct('*')).gt(1)),
					"Invalid count: count(distinct('*')) is not valid SQL: PostgreSQL has no DISTINCT over every column; name a column",
				],
				...(['sum', 'avg', 'min', 'max'] as const).flatMap(
					(name): [() => unknown, string][] => [
						[
							() => named[name]?.(''),
							`Invalid ${name}: field is empty; name the column to aggregate`,
						],
						[
							() => named[name]?.('*'),
							`Invalid ${name}: ${name}('*') names no column; name the column to aggregate`,
						],
					],
				),
				[
					() => countRows(distinct('')),
					'Invalid count: field is empty; write count() for count(*)',
				],
				[
					() => avg(distinct('')),
					'Invalid avg: field is empty; name the column to aggregate',
				],
				// @ts-expect-error count(*) is written count()
				[() => countRows(star()), 'Invalid count: count(*) is written count()'],
				[
					// @ts-expect-error max() takes no distinct()
					() => max(distinct('total')),
					'Invalid max: a plain object is not a column; use a column name or a ColumnRef',
				],
			];
			for (const [call, message] of refused) {
				expect(call).toThrow(InvalidOperationError);
				expect(call).toThrow(message);
			}
		});
	});
});
