/**
 * ADR 0011 delivery 4 on real PostgreSQL: mutation values store the same rows
 * whether an INSERT takes VALUES (2 rows) or the unnest strategy (51 rows,
 * above the default batchThreshold of 50), and expression values compile.
 */

import {
	createOrm,
	eq,
	exprRef,
	fn,
	op,
	param,
	sql as rawSql,
	schema,
} from '@dbsp/core';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPgAdapter } from '../../packages/adapter-pgsql/src/pgsql-adapter.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	getTestPool,
} from './testkit/index.js';
import { sql } from './testkit/sql.js';

const SCHEMA = 'mutation_value_leaves_e2e';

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
	ev2: {
		id: { type: 'integer', primaryKey: true },
		ts: { type: 'timestamp', dbType: 'timestamp', nullable: true },
		j: { type: 'json', dbType: 'json', nullable: true },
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

type Rows = Record<string, unknown>[];
const rows = (n: number, cell: (id: number) => Record<string, unknown>): Rows =>
	Array.from({ length: n }, (_, i) => ({ id: i + 1, ...cell(i + 1) }));

const makeOrm = (pool: Awaited<ReturnType<typeof getTestPool>>) =>
	createOrm({
		schema: db,
		adapter: createPgAdapter(pool, { model: db.model, schemaName: SCHEMA }),
		suppressDxWarnings: true,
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
		await sql`CREATE TABLE ${s}.ev2 (id int4 PRIMARY KEY, ts timestamp, j json)`.execute(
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
				suppressDxWarnings: true,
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
				.fromUnnest({ k: [1, 2], meta: [[1, 2], []] })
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
		await orm.nql`src3 | where score > 1 | select id, title | bind picked
insert into archive3 from picked`.run();
		expect(
			await query(
				`SELECT id, title, score FROM ${SCHEMA}.archive3 ORDER BY id`,
			),
		).toEqual([
			{ id: 2, title: 'b', score: null },
			{ id: 3, title: 'c', score: null },
		]);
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
});
