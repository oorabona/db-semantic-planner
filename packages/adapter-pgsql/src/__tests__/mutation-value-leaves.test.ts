/**
 * ADR 0011 delivery 4: the values of `set()`, `values()`, `doUpdate()` and
 * `batchSet().set()` are value leaves. Expressions compile, `param()` binds
 * its content on both INSERT strategies, and a batch whose cells a column
 * array cannot carry takes VALUES.
 */
import {
	type Adapter,
	caseWhen,
	cast,
	createHookManager,
	createOrm,
	eq,
	exprRef,
	fn,
	gt,
	isNull,
	literal,
	lt,
	op,
	outerRef,
	param,
	rawExists,
	ref,
	SubqueryExpression,
	schema,
	sql,
	subquery,
} from '@dbsp/core';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
} from '../pgsql-adapter.js';

const tables = {
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		deleted_at: { type: 'timestamp', nullable: true },
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'text',
		score: 'integer',
		meta: { type: 'jsonb', nullable: true },
		created: { type: 'timestamp', nullable: true },
		data: { type: 'text', dbType: 'bytea', nullable: true },
		flag: { type: 'boolean', nullable: true },
		big: { type: 'bigint', nullable: true },
		user_id: ref('users', { as: 'author' }),
	},
} as const;
const db = schema(tables);
const orm = createOrm({
	schema: db,
	adapter: createPgCompileOnlyAdapter({ model: db.model }),
	suppressDxWarnings: true,
});
const P = orm.tables.posts;
const UNNEST = { batchThreshold: 0 } as const;

const dumped = (d: { sql: string; params: readonly unknown[] }) => ({
	sql: d.sql,
	params: d.params,
});
const expectedNullGuard = (label: string, array: string, mask: string) =>
	`CASE WHEN NOT (EXISTS (SELECT 1 FROM (SELECT pg_catalog.unnest(${array}) AS value, pg_catalog.generate_subscripts(${array}, 1) AS position) AS bound_cells WHERE pg_catalog.get_bit('${mask}'::pg_catalog.varbit, position OPERATOR(pg_catalog.-) 1) OPERATOR(pg_catalog.=) 1 AND value IS DISTINCT FROM NULL)) THEN true ELSE CAST(pg_catalog.concat('${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(${array})) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END`;
const expectedSingleNullGuard = (
	label: string,
	array: string,
	position: number,
) =>
	`CASE WHEN NOT ((${array})[${position}] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(${array})) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END`;
// Expression values are not part of every row type; exercise the runtime contract.
const update = (score: unknown) =>
	dumped(
		orm
			.update('posts')
			.set({ score: score as never })
			.where(eq('id', 1))
			.dump(),
	);
const insert = (
	rows: Record<string, unknown> | Record<string, unknown>[],
	options?: { batchThreshold: number },
) =>
	dumped(
		orm
			.insert('posts')
			.values(rows as never)
			.dump(options),
	);
const CASE = () => caseWhen(eq('score', 1), literal(2)).else(literal(3));

describe('ADR 0011 delivery 4: mutation value leaves', () => {
	it('update set compiles expression values', () => {
		expect(update(op('+', exprRef('score'), 1))).toEqual({
			sql: 'UPDATE posts SET score = posts.score + 1 WHERE posts.id = $1',
			params: [1],
		});
		expect(update(literal(5))).toEqual({
			sql: 'UPDATE posts SET score = 5 WHERE posts.id = $1',
			params: [1],
		});
		expect(update(CASE())).toEqual({
			sql: 'UPDATE posts SET score = CASE WHEN posts.score = $1 THEN 2 ELSE 3 END WHERE posts.id = $2',
			params: [1, 1],
		});
		for (const subqueryValue of [
			subquery('users').count(),
			subquery('users').count().asExpr('n'),
		])
			expect(update(subqueryValue)).toEqual({
				sql: 'UPDATE posts SET score = (SELECT count(*) FROM users) WHERE posts.id = $1',
				params: [1],
			});
		expect(
			update(
				subquery('users')
					.where(eq('id', outerRef('user_id')))
					.count(),
			),
		).toEqual({
			sql: 'UPDATE posts SET score = (SELECT count(*) FROM users WHERE users.id = posts.user_id) WHERE posts.id = $1',
			params: [1],
		});
		expect(update(P.id)).toEqual({
			sql: 'UPDATE posts SET score = posts.id WHERE posts.id = $1',
			params: [1],
		});
		expect(update(op('+', param(2), literal(1)))).toEqual({
			sql: 'UPDATE posts SET score = $1 + 1 WHERE posts.id = $2',
			params: [2, 1],
		});
		expect(update(ref('posts.id'))).toEqual({
			sql: 'UPDATE posts SET score = posts.id WHERE posts.id = $1',
			params: [1],
		});
	});

	it('update set subqueries inherit no default filter', () => {
		const filtered = schema(tables, undefined, {
			defaultFilters: { users: isNull('deleted_at') },
		});
		const o = createOrm({
			schema: filtered,
			adapter: createPgCompileOnlyAdapter({ model: filtered.model }),
			suppressDxWarnings: true,
		});
		expect(
			dumped(
				o
					.update('posts')
					.set({ score: subquery('users').count() as never })
					.where(eq('id', 1))
					.dump(),
			),
		).toEqual({
			sql: 'UPDATE posts SET score = (SELECT count(*) FROM users) WHERE posts.id = $1',
			params: [1],
		});
	});

	it('direct adapter calls coerce ColumnRef and SubqueryExpression values', () => {
		const adapter = createPgCompileOnlyAdapter({ model: db.model });
		const where = {
			kind: 'comparison',
			field: 'id',
			operator: 'eq',
			value: 1,
		} as const;
		const column = adapter.compileUpdate(
			{ type: 'update', table: 'posts', set: { score: P.id }, where },
			{ model: db.model },
		);
		expect(column).toMatchObject({
			sql: 'UPDATE posts SET score = posts.id WHERE posts.id = $1',
			parameters: [1],
		});
		const subqueryValue = adapter.compileUpdate(
			{
				type: 'update',
				table: 'posts',
				set: { score: subquery('users').count() },
				where,
			},
			{ model: db.model },
		);
		expect(subqueryValue).toMatchObject({
			sql: 'UPDATE posts SET score = (SELECT count(*) FROM users) WHERE posts.id = $1',
			parameters: [1],
		});
	});

	it('doUpdate set compiles expression values', () => {
		const upsert = (score: unknown) =>
			dumped(
				orm
					.upsert('posts')
					.values({ id: 1, score: 2 })
					.onConflict(['id'])
					.doUpdate({ score: score as never })
					.dump(),
			);
		expect(upsert(op('+', exprRef('score'), 1))).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET score = posts.score + 1',
			params: [1, 2],
		});
		expect(upsert(CASE())).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET score = CASE WHEN posts.score = $3 THEN 2 ELSE 3 END',
			params: [1, 2, 1],
		});
		expect(
			dumped(
				orm
					.upsert('posts')
					.values([
						{ id: 1, score: 1 },
						{ id: 2, score: 2 },
					])
					.onConflict(['id'])
					.doUpdate({
						score: op('+', exprRef('score'), param(1)) as never,
					})
					.dump(UNNEST),
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS score ON CONFLICT (id) DO UPDATE SET score = posts.score + $3',
			params: [[1, 2], [1, 2], 1],
		});
	});

	it('batchSet scalar set compiles expression values', () => {
		const batch = (score: unknown) =>
			orm
				.update('posts')
				.batchSet('id', [
					{ id: 1, title: 'a' },
					{ id: 2, title: 'b' },
				])
				.set({ score: score as never });
		expect(dumped(batch(op('+', exprRef('score'), 1)).dump())).toEqual({
			sql: 'UPDATE posts SET title = t.title,score = posts.score + 1 FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS title) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id',
			params: [
				[1, 2],
				['a', 'b'],
			],
		});
		expect(dumped(batch(op('+', param(2), literal(1))).dump())).toEqual({
			sql: 'UPDATE posts SET title = t.title,score = $3 + 1 FROM (SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS title) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id',
			params: [[1, 2], ['a', 'b'], 2],
		});
		expect(
			dumped(
				batch(op('+', param(9), literal(1)))
					.where(eq('score', 7))
					.dump(),
			),
		).toEqual({
			sql: 'UPDATE posts SET title = t.title,score = $4 + 1 FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS title) AS t WHERE posts.id OPERATOR(pg_catalog.=) t.id AND posts.score = $1',
			params: [7, [1, 2], ['a', 'b'], 9],
		});
	});

	it('insert values compiles expression cells', () => {
		expect(
			insert([
				{ id: 1, score: op('+', literal(1), literal(2)) },
				{ id: 2, score: 5 },
			]),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, 1 + 2), ($2, $3)',
			params: [1, 2, 5],
		});
		expect(insert({ id: 1, created: fn('now') })).toEqual({
			sql: 'INSERT INTO posts (id, created) VALUES ($1, now())',
			params: [1],
		});
		expect(insert({ id: 1, score: subquery('users').count() })).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, (SELECT count(*) FROM users))',
			params: [1],
		});
		expect(insert({ id: 1, score: cast(param('7'), 'int4') })).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, CAST($2 AS int4))',
			params: [1, '7'],
		});
		expect(insert({ id: 1, score: op('+', param(2), literal(1)) })).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, $2 + 1)',
			params: [1, 2],
		});
		expect(
			insert({
				id: 1,
				score: subquery('users')
					.where(
						eq(
							'id',
							subquery('posts')
								.where(eq('user_id', outerRef('users.id')))
								.max('user_id'),
						),
					)
					.count(),
			}),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, (SELECT count(*) FROM users WHERE users.id = (SELECT max(posts_1.user_id) FROM posts AS posts_1 WHERE posts_1.user_id = users.id)))',
			params: [1],
		});
		// Each value has its own allocator: the second row gets posts_1 again.
		const nested = () =>
			subquery('users')
				.where(
					eq(
						'id',
						subquery('posts')
							.where(eq('user_id', outerRef('users.id')))
							.max('user_id'),
					),
				)
				.count();
		const cell =
			'(SELECT count(*) FROM users WHERE users.id = (SELECT max(posts_1.user_id) FROM posts AS posts_1 WHERE posts_1.user_id = users.id))';
		expect(
			insert([
				{ id: 1, score: nested() },
				{ id: 2, score: nested() },
			]),
		).toEqual({
			sql: `INSERT INTO posts (id, score) VALUES ($1, ${cell}), ($2, ${cell})`,
			params: [1, 2],
		});
		expect(
			insert([{ id: 1, score: op('+', literal(1), literal(2)) }, { id: 2 }]),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, 1 + 2), ($2, DEFAULT)',
			params: [1, 2],
		});
	});

	it('upsert values compiles expression cells', () => {
		expect(
			dumped(
				orm
					.upsert('posts')
					.values({ id: 1, score: op('+', literal(1), literal(2)) as never })
					.onConflict(['id'])
					.doUpdate({ title: 'u' })
					.dump(),
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, 1 + 2) ON CONFLICT (id) DO UPDATE SET title = $2',
			params: [1, 'u'],
		});
	});

	it('unnest-eligible batches take VALUES for uncarried cells', () => {
		expect(
			insert(
				[
					{ id: 1, score: 1 },
					{ id: 2, score: fn('abs', literal(-1)) },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, $2), ($3, abs(-1))',
			params: [1, 1, 2],
		});
		expect(
			insert(
				[
					{ id: 1, created: sql('now()') },
					{ id: 2, created: sql('now()') },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, created) VALUES ($1, now()), ($2, now())',
			params: [1, 2],
		});
		expect(
			insert(
				[
					{ id: 1, meta: [1, 2] },
					{ id: 2, meta: [3] },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, meta) VALUES ($1, $2), ($3, $4)',
			params: [1, '[1,2]', 2, '[3]'],
		});
		expect(
			insert(
				[
					{ id: 1, meta: param([1]) },
					{ id: 2, meta: param([2]) },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, meta) VALUES ($1, $2), ($3, $4)',
			params: [1, '[1]', 2, '[2]'],
		});
		expect(
			dumped(
				orm
					.upsert('posts')
					.values([
						{ id: 1, score: literal(5) as never },
						{ id: 2, score: 6 },
					])
					.onConflict(['id'])
					.doUpdate({ title: 'u' })
					.dump(UNNEST),
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, 5), ($2, $3) ON CONFLICT (id) DO UPDATE SET title = $4',
			params: [1, 2, 6, 'u'],
		});
		const ab = Buffer.from('ab');
		const c = new Uint8Array([99]);
		expect(
			insert(
				[
					{ id: 1, data: ab },
					{ id: 2, data: c },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, data) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS bytea[])) AS data',
			params: [
				[1, 2],
				[ab, c],
			],
		});
		expect(
			insert(
				[
					{ id: 1, score: 1 },
					{ id: 2, score: subquery('users').count().asExpr('n') },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, $2), ($3, (SELECT count(*) FROM users))',
			params: [1, 1, 2],
		});
		const bare = Object.assign(Object.create(null), { a: 1 });
		expect(
			insert(
				[
					{ id: 1, meta: bare },
					{ id: 2, meta: bare },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, meta) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta',
			params: [
				[1, 2],
				[bare, bare],
			],
		});
		class Doc {
			a = 1;
		}
		const doc = new Doc();
		const instance = insert(
			[
				{ id: 1, meta: doc },
				{ id: 2, meta: doc },
			],
			UNNEST,
		);
		expect(instance.sql).toBe(
			'INSERT INTO posts (id, meta) VALUES ($1, $2), ($3, $4)',
		);
		expect(instance.params[1]).toBe(doc);
		expect(instance.params[3]).toBe(doc);
		for (const custom of [
			{ toPostgres: () => null },
			{ toJSON: () => undefined },
		]) {
			const converted = insert(
				[
					{ id: 1, meta: custom },
					{ id: 2, meta: custom },
				],
				UNNEST,
			);
			expect(converted.sql).toBe(
				'INSERT INTO posts (id, meta) VALUES ($1, $2), ($3, $4)',
			);
			expect(converted.params).toEqual([1, custom, 2, custom]);
		}
		const symbolFunction = { a: 1, [Symbol('serialise')]: () => null };
		const viaSymbol = insert(
			[
				{ id: 1, meta: symbolFunction },
				{ id: 2, meta: symbolFunction },
			],
			UNNEST,
		);
		expect(viaSymbol.sql).toBe(
			'INSERT INTO posts (id, meta) VALUES ($1, $2), ($3, $4)',
		);
		expect(viaSymbol.params).toEqual([1, symbolFunction, 2, symbolFunction]);
		let getterCalls = 0;
		const accessor = Object.defineProperty({}, 'toJSON', {
			enumerable: false,
			get() {
				getterCalls++;
				return () => undefined;
			},
		});
		const viaAccessor = insert(
			[
				{ id: 1, meta: accessor },
				{ id: 2, meta: accessor },
			],
			UNNEST,
		);
		expect(viaAccessor.sql).toBe(
			'INSERT INTO posts (id, meta) VALUES ($1, $2), ($3, $4)',
		);
		expect(Object.is(viaAccessor.params[1], accessor)).toBe(false);
		expect(Object.is(viaAccessor.params[3], accessor)).toBe(false);
		expect(viaAccessor.params[1]).toStrictEqual(viaAccessor.params[3]);
		expect(getterCalls).toBe(0);
		const d0 = new Date(0);
		const d1 = new Date(1);
		expect(
			insert(
				[
					{ id: 1, created: d0, flag: true, big: 5n, title: 'a' },
					{ id: 2, created: d1, flag: false, big: 6n, title: 'b' },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, created, flag, big, title) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.timestamptz[])) AS created, pg_catalog.unnest(CAST($3 AS pg_catalog.bool[])) AS flag, pg_catalog.unnest(CAST($4 AS pg_catalog.int8[])) AS big, pg_catalog.unnest(CAST($5 AS pg_catalog.text[])) AS title',
			params: [
				[1, 2],
				[d0, d1],
				[true, false],
				[5n, 6n],
				['a', 'b'],
			],
		});
		expect(
			insert(
				[
					{ id: 1, score: 1 },
					{ id: 2, score: 2 },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS score',
			params: [
				[1, 2],
				[1, 2],
			],
		});
	});

	it('unnest casts keep the physical type of timestamp, json, number and float(1..24) columns', () => {
		const typed = schema({
			c: {
				id: { type: 'integer', primaryKey: true },
				ts: { type: 'timestamp', dbType: 'timestamp', nullable: true },
				j: { type: 'json', dbType: 'json', nullable: true },
				lts: { type: 'timestamp', nullable: true },
				lj: { type: 'json', nullable: true },
				n: { type: 'number', nullable: true },
				f: { type: 'decimal', dbType: 'float(24)', nullable: true },
				d: { type: 'decimal', dbType: 'float(25)', nullable: true },
			},
		});
		const o = createOrm({
			schema: typed,
			adapter: createPgCompileOnlyAdapter({ model: typed.model }),
			suppressDxWarnings: true,
		});
		const row = {
			ts: null,
			j: null,
			lts: null,
			lj: null,
			n: null,
			f: null,
			d: null,
		};
		const sql =
			'INSERT INTO c (id, ts, j, lts, lj, n, f, d) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.timestamp[])) AS ts, pg_catalog.unnest(CAST($3 AS json[])) AS j, pg_catalog.unnest(CAST($4 AS pg_catalog.timestamptz[])) AS lts, pg_catalog.unnest(CAST($5 AS pg_catalog.jsonb[])) AS lj, pg_catalog.unnest(CAST($6 AS pg_catalog.int4[])) AS n, pg_catalog.unnest(CAST($7 AS pg_catalog.float4[])) AS f, pg_catalog.unnest(CAST($8 AS pg_catalog.float8[])) AS d';
		const guards = (label: string) =>
			[
				'CAST($2 AS pg_catalog.timestamp[])',
				'CAST($3 AS json[])',
				'CAST($4 AS pg_catalog.timestamptz[])',
				'CAST($5 AS pg_catalog.jsonb[])',
				'CAST($6 AS pg_catalog.int4[])',
				'CAST($7 AS pg_catalog.float4[])',
				'CAST($8 AS pg_catalog.float8[])',
			]
				.map((array) => expectedNullGuard(label, array, 'xC'))
				.join(' AND ');
		expect(
			dumped(
				o
					.insert('c')
					.values([
						{ id: 1, ...row },
						{ id: 2, ...row },
					])
					.dump(UNNEST),
			),
		).toEqual({
			sql: `${sql} WHERE ${guards('insert into c')}`,
			params: [
				[1, 2],
				[null, null],
				[null, null],
				[null, null],
				[null, null],
				[null, null],
				[null, null],
				[null, null],
			],
		});
		expect(
			o
				.upsert('c')
				.values([
					{ id: 1, ...row },
					{ id: 2, ...row },
				])
				.onConflict(['id'])
				.doNothing()
				.dump(UNNEST).sql,
		).toBe(
			`${sql} WHERE ${guards('upsert into c')} ON CONFLICT (id) DO NOTHING`,
		);
	});

	it('param cells bind their value in unnest arrays', () => {
		const head =
			'INSERT INTO posts (id, score) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS score';
		expect(
			insert(
				[
					{ id: 1, score: param(5) },
					{ id: 2, score: param(5) },
				],
				UNNEST,
			),
		).toEqual({
			sql: head,
			params: [
				[1, 2],
				[5, 5],
			],
		});
		expect(
			insert(
				[
					{ id: 1, score: param(null) },
					{ id: 2, score: param(undefined) },
				],
				UNNEST,
			),
		).toEqual({
			sql: `${head} WHERE ${expectedNullGuard('insert into posts', 'CAST($2 AS pg_catalog.int4[])', 'xC')}`,
			params: [
				[1, 2],
				[null, null],
			],
		});
		expect(
			dumped(
				orm
					.upsert('posts')
					.values([
						{ id: 1, score: param(5) as never },
						{ id: 2, score: param(5) as never },
					])
					.onConflict(['id'])
					.doUpdate({ title: 'u' })
					.dump(UNNEST),
			),
		).toEqual({
			sql: `${head} ON CONFLICT (id) DO UPDATE SET title = $3`,
			params: [[1, 2], [5, 5], 'u'],
		});
	});

	it('keeps scalar SET and column-array parameter positions distinct', () => {
		const definition = schema({
			items: {
				id: { type: 'integer', primaryKey: true },
				label: { type: 'text', nullable: true },
				note: { type: 'text', nullable: true },
				active: 'boolean',
			},
		});
		const db = createOrm({
			schema: definition,
			adapter: createPgCompileOnlyAdapter(),
		});
		const from =
			'FROM (SELECT pg_catalog.unnest(CAST($2 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS label';
		const where =
			'AS t WHERE items.id OPERATOR(pg_catalog.=) t.id AND items.active = $1';
		const plain = db
			.update('items')
			.batchSet('id', [{ id: 1, label: 'a' }])
			.set({ note: null })
			.where(eq('active', true));
		expect(dumped(plain.dump())).toEqual({
			sql: `UPDATE items SET label = t.label,note = NULL ${from}) ${where}`,
			params: [true, [1], ['a']],
		});
		const batch = db
			.update('items')
			.batchSet('id', [
				{ id: 1, label: 'a' },
				{ id: 2, label: null },
			])
			.set({ note: 'x' })
			.where(eq('active', true));
		expect(dumped(batch.dump())).toEqual({
			sql: `UPDATE items SET label = t.label,note = $4 ${from} WHERE ${expectedSingleNullGuard('update items', 'CAST($3 AS pg_catalog.text[])', 2)}) ${where}`,
			params: [true, [1, 2], ['a', null], 'x'],
		});
	});

	it('keeps null-free column arrays and honors an explicit threshold of zero', () => {
		const definition = schema({
			items: {
				id: { type: 'integer', primaryKey: true },
				label: { type: 'text', nullable: true },
			},
		});
		const db = createOrm({
			schema: definition,
			adapter: createPgCompileOnlyAdapter(),
		});
		const head =
			'INSERT INTO items (id, label) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS label';
		const ids = Array.from({ length: 51 }, (_, index) => index + 1);
		const labels = ids.map((id) => `v${id}`);
		const rows = ids.map((id) => ({ id, label: `v${id}` }));
		expect(dumped(db.insert('items').values(rows).dump())).toEqual({
			sql: head,
			params: [ids, labels],
		});
		expect(
			dumped(
				db
					.upsert('items')
					.values(rows)
					.onConflict(['id'])
					.doUpdate({ label: 'set' })
					.dump(),
			),
		).toEqual({
			sql: `${head} ON CONFLICT (id) DO UPDATE SET label = $3`,
			params: [ids, labels, 'set'],
		});
		const one = [{ id: 1, label: null }];
		expect(dumped(db.insert('items').values(one).dump(UNNEST))).toEqual({
			sql: `${head} WHERE ${expectedSingleNullGuard('insert into items', 'CAST($2 AS pg_catalog.text[])', 1)}`,
			params: [[1], [null]],
		});
		expect(
			dumped(
				db
					.upsert('items')
					.values(one)
					.onConflict(['id'])
					.doNothing()
					.dump(UNNEST),
			),
		).toEqual({
			sql: `${head} WHERE ${expectedSingleNullGuard('upsert into items', 'CAST($2 AS pg_catalog.text[])', 1)} ON CONFLICT (id) DO NOTHING`,
			params: [[1], [null]],
		});
	});

	it('checks a distinct position for each nullable column array', () => {
		const definition = schema({
			items: {
				id: { type: 'integer', primaryKey: true },
				label: { type: 'text', nullable: true },
				note: { type: 'text', nullable: true },
			},
		});
		const db = createOrm({
			schema: definition,
			adapter: createPgCompileOnlyAdapter(),
		});
		const ids = Array.from({ length: 60 }, (_, index) => index + 1);
		const write = db.insert('items').values(
			ids.map((id) => ({
				id,
				label: id === 2 ? null : 'a',
				note: id === 4 ? null : 'n',
			})),
		);
		expect(dumped(write.dump())).toEqual({
			sql:
				'INSERT INTO items (id, label, note) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.text[])) AS label, pg_catalog.unnest(CAST($3 AS pg_catalog.text[])) AS note ' +
				`WHERE ${expectedSingleNullGuard('insert into items', 'CAST($2 AS pg_catalog.text[])', 2)} AND ${expectedSingleNullGuard('insert into items', 'CAST($3 AS pg_catalog.text[])', 4)}`,
			params: [
				ids,
				['a', null, ...Array(58).fill('a')],
				['n', 'n', 'n', null, ...Array(56).fill('n')],
			],
		});
	});

	it('sql markers compile in insert and upsert values', () => {
		expect(insert({ id: 1, created: sql('now()') })).toEqual({
			sql: 'INSERT INTO posts (id, created) VALUES ($1, now())',
			params: [1],
		});
		expect(
			dumped(
				orm
					.upsert('posts')
					.values({ id: 1, created: sql('now()') })
					.onConflict(['id'])
					.doUpdate({ title: 'u' })
					.dump(),
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, created) VALUES ($1, now()) ON CONFLICT (id) DO UPDATE SET title = $2',
			params: [1, 'u'],
		});
	});

	it('plain objects with a kind key stay bound values', () => {
		for (const document of [
			{ kind: 'article', title: 'x' },
			{ kind: 'ref', column: 'id' },
		]) {
			expect(
				dumped(
					orm.update('posts').set({ meta: document }).where(eq('id', 1)).dump(),
				),
			).toEqual({
				sql: 'UPDATE posts SET meta = $1 WHERE posts.id = $2',
				params: [document, 1],
			});
			expect(insert({ id: 1, meta: document })).toEqual({
				sql: 'INSERT INTO posts (id, meta) VALUES ($1, $2)',
				params: [1, document],
			});
		}
		const paramShaped = [
			{ id: 1, meta: { kind: 'param', value: 5 } },
			{ id: 2, meta: { kind: 'param', value: 6 } },
		];
		for (const options of [undefined, UNNEST])
			expect(insert(paramShaped, options)).toEqual({
				sql: 'INSERT INTO posts (id, meta) VALUES ($1, $2), ($3, $4)',
				params: [
					1,
					{ kind: 'param', value: 5 },
					2,
					{ kind: 'param', value: 6 },
				],
			});
		const x = { kind: 'literal', value: 'x' };
		const y = { kind: 'literal', value: 'y' };
		expect(
			insert(
				[
					{ id: 1, meta: x },
					{ id: 2, meta: y },
				],
				UNNEST,
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, meta) SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.jsonb[])) AS meta',
			params: [
				[1, 2],
				[x, y],
			],
		});
	});

	it('an NQL insert above the threshold takes VALUES with unwrapped cells', () => {
		const strings = ['insert into posts values '];
		const args: number[] = [];
		const expected: number[] = [];
		for (let i = 0; i < 51; i++) {
			strings[strings.length - 1] += `${i ? ', ' : ''}(id = `;
			args.push(i + 1);
			strings.push(', score = ');
			args.push(7);
			strings.push(')');
			expected.push(i + 1, 7);
		}
		const template = Object.assign([...strings], { raw: [...strings] });
		const d = orm.nql(template as TemplateStringsArray, ...args).dump();
		expect(d.sql).toBe(
			`INSERT INTO posts (id, score) VALUES ${Array.from({ length: 51 }, (_, i) => `($${2 * i + 1}, $${2 * i + 2})`).join(', ')}`,
		);
		expect(d.params).toEqual(expected);
	});
});

describe('builder values keep their filter policy (ADR 0011 delivery 5)', () => {
	const filteredTables = {
		users: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			deleted_at: { type: 'timestamp', nullable: true },
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			score: 'integer',
			user_id: ref('users', { as: 'author' }),
		},
	} as const;
	const filteredDb = schema(filteredTables, undefined, {
		defaultFilters: { users: isNull('deleted_at') },
	});
	const fo = createOrm({
		schema: filteredDb,
		adapter: createPgCompileOnlyAdapter({ model: filteredDb.model }),
		suppressDxWarnings: true,
	});
	const correlated = (o: typeof fo) =>
		o
			.select('users')
			.where(eq('id', outerRef('user_id')))
			.count({ as: 'n' });

	it('a correlated opt-out builder in set() compiles without the filter', () => {
		expect(
			dumped(
				fo
					.update('posts')
					.set({ score: correlated(fo.withoutDefaultFilters()) as never })
					.where(eq('id', 1))
					.dump(),
			),
		).toEqual({
			sql: 'UPDATE posts SET score = (SELECT count(*) AS n FROM users WHERE users.id = posts.user_id) WHERE posts.id = $1',
			params: [1],
		});
	});

	it('a correlated own builder in set() keeps its filter', () => {
		expect(
			dumped(
				fo
					.update('posts')
					.set({ score: correlated(fo) as never })
					.where(eq('id', 1))
					.dump(),
			),
		).toEqual({
			sql: 'UPDATE posts SET score = (SELECT count(*) AS n FROM users WHERE users.deleted_at IS NULL AND users.id = posts.user_id) WHERE posts.id = $1',
			params: [1],
		});
	});

	it('an uncorrelated own builder in values() keeps its filter', () => {
		expect(
			dumped(
				fo
					.insert('posts')
					.values({
						id: 1,
						score: fo.select('users').count({ as: 'n' }) as never,
					})
					.dump(),
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, (SELECT count(*) AS n FROM users WHERE users.deleted_at IS NULL))',
			params: [1],
		});
	});

	it('an opt-out builder in doUpdate() compiles without the filter', () => {
		expect(
			dumped(
				fo
					.upsert('posts')
					.values({ id: 1, score: 0 })
					.onConflict(['id'])
					.doUpdate({
						score: fo
							.withoutDefaultFilters()
							.select('users')
							.count({ as: 'n' }) as never,
					})
					.dump(),
			),
		).toEqual({
			sql: 'INSERT INTO posts (id, score) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET score = (SELECT count(*) AS n FROM users)',
			params: [1, 0],
		});
	});
});

describe('from(): insert and upsert from a batch (#1189)', () => {
	const fromTables = {
		symbols: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		embeddings: {
			symbol_id: { type: 'integer', primaryKey: true },
			model: { type: 'text', primaryKey: true },
			chunk_index: { type: 'integer', primaryKey: true },
			vector: { type: 'text', dbType: 'vector' },
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
		},
		archive: {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			title: 'text',
			period: { type: 'daterange', nullable: true },
		},
		numbered: {
			id: { type: 'integer', primaryKey: true },
			ord: { type: 'bigint', nullable: true },
		},
		docs: {
			id: { type: 'integer', primaryKey: true },
			doc: { type: 'jsonb', nullable: true },
		},
		vecs: {
			id: { type: 'integer', primaryKey: true },
			v: { type: 'text', dbType: 'vector(3)', nullable: true },
			amount: { type: 'text', dbType: 'numeric(12,4)', nullable: true },
			tags: { type: 'text', dbType: 'integer[]', nullable: true },
			shape: { type: 'text', dbType: 'box', nullable: true },
			label: { type: 'text', nullable: true },
		},
		misc: {
			id: { type: 'integer', primaryKey: true },
			code: { type: 'text', dbType: 'character(5)', nullable: true },
			bits: { type: 'text', dbType: 'bit(4)', nullable: true },
			f: { type: 'text', dbType: 'float(24)', nullable: true },
			bin: { type: 'text', dbType: 'bytea', nullable: true },
			doc: { type: 'jsonb', nullable: true },
		},
		ordarr: {
			id: { type: 'integer', primaryKey: true },
			ord: { type: 'text', dbType: 'integer[]', nullable: true },
		},
	} as const;
	const fromDb = schema(fromTables, undefined, {
		defaultFilters: { posts: eq('score', 0) },
	});
	const fromOrm = createOrm({
		schema: fromDb,
		adapter: createPgCompileOnlyAdapter(),
		suppressDxWarnings: true,
	});
	// The runtime contract of `.from()`, exercised without row typing.
	const o = fromOrm as any;
	const batch = o.batchValues(
		[
			[1, 2],
			['m', 'm'],
			[0, 0],
			['[1,2]', '[3,4]'],
		],
		['symbol_id', 'model', 'chunk_index', 'vector'],
		['integer', 'text', 'integer', 'vector'],
	);
	const batchParams = [
		[1, 2],
		['m', 'm'],
		[0, 0],
		['[1,2]', '[3,4]'],
	];
	const ab = o.batchValues(
		[
			[1, 2],
			[5, 6],
			['a', 'b'],
		],
		['id', 'score', 'title'],
		['integer', 'integer', 'text'],
	);
	const P = [
		[1, 2],
		[5, 6],
		['a', 'b'],
	];
	const B =
		'(SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS score, pg_catalog.unnest(CAST($3 AS text[])) AS title) AS batch';
	const BODY = `SELECT batch.id, batch.score, batch.title FROM ${B}`;
	const symbolExists = () =>
		rawExists(
			new SubqueryExpression({
				type: 'select',
				from: 'symbols',
				where: eq('id', outerRef('batch.symbol_id')),
			}),
		);
	const EMBEDDINGS_BODY =
		'INSERT INTO embeddings (symbol_id, model, chunk_index, vector) SELECT batch.symbol_id, batch.model, batch.chunk_index, batch.vector FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS symbol_id, pg_catalog.unnest(CAST($2 AS text[])) AS model, pg_catalog.unnest(CAST($3 AS integer[])) AS chunk_index, pg_catalog.unnest(CAST($4 AS vector[])) AS vector) AS batch';

	it('from(): upserts from a batch with a source-row condition (#1189)', () => {
		const d = o
			.upsert('embeddings')
			.from(batch)
			.where(symbolExists())
			.onConflict(['symbol_id', 'model', 'chunk_index'])
			.doUpdate()
			.returning(['symbol_id'])
			.dump();
		expect(d.sql).toBe(
			`${EMBEDDINGS_BODY} WHERE EXISTS (SELECT 1 FROM symbols AS symbols_sq WHERE symbols_sq.id = batch.symbol_id) ON CONFLICT (symbol_id, model, chunk_index) DO UPDATE SET vector = excluded.vector RETURNING embeddings.symbol_id AS symbol_id`,
		);
		expect(d.params).toEqual(batchParams);
	});

	it('from(): inserts from a batch', () => {
		const d = o
			.insert('embeddings')
			.from(batch)
			.returning(['symbol_id'])
			.dump();
		expect(d.sql).toBe(
			`${EMBEDDINGS_BODY} RETURNING embeddings.symbol_id AS symbol_id`,
		);
		expect(d.params).toEqual(batchParams);
	});

	it('from(): issues the batch read through every entry', async () => {
		const insertSql = `INSERT INTO archive (id, score, title) ${BODY}`;
		const into = o.into(o.tables.archive).from(ab).dump();
		expect([into.sql, into.params]).toEqual([insertSql, P]);
		const upsertInto = o
			.upsertInto(o.tables.archive)
			.from(ab)
			.onConflict(['id'])
			.doNothing()
			.dump();
		expect([upsertInto.sql, upsertInto.params]).toEqual([
			`${insertSql} ON CONFLICT (id) DO NOTHING`,
			P,
		]);
		const unfiltered = o
			.withoutDefaultFilters()
			.insert('archive')
			.from(ab)
			.dump();
		expect([unfiltered.sql, unfiltered.params]).toEqual([insertSql, P]);
		const scoped = o.withSchema('s1').insert('archive').from(ab).dump();
		expect([scoped.sql, scoped.params]).toEqual([
			`INSERT INTO s1.archive (id, score, title) ${BODY}`,
			P,
		]);
		const { orm: recorded, sent } = recordingOrm();
		await recorded.transaction(async (tx: typeof o) => {
			await tx.into(tx.tables.archive).from(ab).execute();
		});
		expect(sent.filter((q) => q.sql.startsWith('INSERT'))).toEqual([
			{ sql: insertSql, params: P },
		]);
	});

	it('from(): combines where() calls with AND', () => {
		const d = o
			.insert('archive')
			.from(ab)
			.where(gt('score', 1))
			.where(lt('id', 9))
			.dump();
		expect([d.sql, d.params]).toEqual([
			`INSERT INTO archive (id, score, title) ${BODY} WHERE batch.score > $4 AND batch.id < $5`,
			[...P, 1, 9],
		]);
		const filter: Record<string, unknown> = { title: 'a' };
		const objectForm = o.insert('archive').from(ab).where(filter);
		filter.title = 'b';
		const od = objectForm.dump();
		expect([od.sql, od.params]).toEqual([
			`INSERT INTO archive (id, score, title) ${BODY} WHERE batch.title = $4`,
			[...P, 'a'],
		]);
		const base = o.insert('archive').from(ab);
		expect(base.where(eq('title', 'a')).dump().params).toEqual([...P, 'a']);
		expect(base.where(eq('title', 'b')).dump().params).toEqual([...P, 'b']);
		expect(base.dump().sql).toBe(
			`INSERT INTO archive (id, score, title) ${BODY}`,
		);
		const b0 = o.insert('archive');
		const ab2 = o.batchValues(
			[[3], [7], ['c']],
			['id', 'score', 'title'],
			['integer', 'integer', 'text'],
		);
		expect(b0.from(ab).dump().params).toEqual(P);
		expect(b0.from(ab2).dump().params).toEqual([[3], [7], ['c']]);
	});

	it('from(): reads a condition subquery under its default filter', () => {
		const ib = o.batchValues([[1, 2]], ['id'], ['integer']);
		const condition = () =>
			rawExists(
				new SubqueryExpression({
					type: 'select',
					from: 'posts',
					where: eq('score', 1),
				}),
			);
		const sqlText =
			'INSERT INTO archive (id) SELECT batch.id FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS batch WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = $2';
		const filtered = o.insert('archive').from(ib).where(condition()).dump();
		expect([filtered.sql, filtered.params]).toEqual([
			`${sqlText} AND posts_sq.score = $3)`,
			[[1, 2], 1, 0],
		]);
		const optOut = o
			.withoutDefaultFilters()
			.insert('archive')
			.from(ib)
			.where(condition())
			.dump();
		expect([optOut.sql, optOut.params]).toEqual([`${sqlText})`, [[1, 2], 1]]);
	});

	it('from(): keeps conflict and returning given before from()', () => {
		const before = o
			.upsert('archive')
			.onConflict(['id'])
			.doNothing()
			.returning(['id'])
			.from(ab)
			.dump();
		const after = o
			.upsert('archive')
			.from(ab)
			.onConflict(['id'])
			.doNothing()
			.returning(['id'])
			.dump();
		expect(before.sql).toBe(after.sql);
		expect(before.sql).toBe(
			`INSERT INTO archive (id, score, title) ${BODY} ON CONFLICT (id) DO NOTHING RETURNING archive.id AS id`,
		);
	});

	it('from(): inserts the listed columns of a batch by name', () => {
		const sb = o.batchValues(
			[
				[5, 6],
				[1, 2],
			],
			['score', 'id'],
			['integer', 'integer'],
			{
				ordinality: true,
			},
		);
		const columns = ['id', 'score'];
		const builder = o.insert('archive').from(sb, { columns });
		columns.reverse();
		const d = builder.dump();
		expect([d.sql, d.params]).toEqual([
			'INSERT INTO archive (id, score) SELECT batch.id, batch.score FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS score, pg_catalog.unnest(CAST($2 AS integer[])) AS id, pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS integer[])), pg_catalog.cardinality(CAST($2 AS integer[])))) AS g ORDER BY g)) AS ord) AS batch',
			[
				[5, 6],
				[1, 2],
			],
		]);
	});

	it('from(): names batch columns logically and target columns physically', () => {
		const snakeDb = schema({
			archive_rows: {
				id: { type: 'integer', primaryKey: true },
				someValue: 'integer',
			},
		});
		const snake = createOrm({
			schema: snakeDb,
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
			suppressDxWarnings: true,
		}) as typeof o;
		const sb = snake.batchValues(
			[[1], [7]],
			['id', 'someValue'],
			['integer', 'integer'],
		);
		expect(snake.insert('archive_rows').from(sb).dump().sql).toBe(
			'INSERT INTO archive_rows (id, some_value) SELECT batch.id, batch."someValue" FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS "someValue") AS batch',
		);
	});

	it('from(): inserts ord from an ordinality batch', () => {
		const nb = o.batchValues([[1, 2]], ['id'], ['integer'], {
			ordinality: true,
		});
		expect(o.insert('numbered').from(nb).dump().sql).toBe(
			'INSERT INTO numbered (id, ord) SELECT batch.id, batch.ord FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(ARRAY(SELECT g FROM pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS integer[])))) AS g ORDER BY g)) AS ord) AS batch',
		);
	});

	it('from(): accepts an array cell in a json column', () => {
		const jb = o.batchValues(
			[[1], [[1, 2]]],
			['id', 'doc'],
			['integer', 'pg_catalog.jsonb'],
		);
		expect(o.insert('docs').from(jb).dump().params).toEqual([[1], ['[1,2]']]);
	});

	it('from(): compiles each conflict action as values() does', () => {
		const base = () => o.upsert('archive').from(ab).where(eq('title', 't'));
		const head = `INSERT INTO archive (id, score, title) ${BODY} WHERE batch.title = $4`;
		const cases: [unknown, string, unknown[]][] = [
			[
				base().onConflict(['id']).doNothing().returning(['id']),
				' ON CONFLICT (id) DO NOTHING RETURNING archive.id AS id',
				[...P, 't'],
			],
			[
				base().onConflict(['id']).doUpdate({ score: 9 }, eq('title', 'x')),
				' ON CONFLICT (id) DO UPDATE SET score = $5 WHERE archive.title = $6',
				[...P, 't', 9, 'x'],
			],
			[
				base().onConflict(['id']).doUpdate(),
				' ON CONFLICT (id) DO UPDATE SET score = excluded.score, title = excluded.title',
				[...P, 't'],
			],
			[
				base().onConflict(['id']).doUpdate(undefined, eq('title', 'x')),
				' ON CONFLICT (id) DO UPDATE SET score = excluded.score, title = excluded.title WHERE archive.title = $5',
				[...P, 't', 'x'],
			],
			[
				base()
					.onConflict(['id'])
					.doUpdate({ score: op('+', ref('score'), param(1)) }),
				' ON CONFLICT (id) DO UPDATE SET score = archive.score + $5',
				[...P, 't', 1],
			],
			[
				base()
					.onConflict(['id'])
					.doUpdate({ score: sql('excluded.score + 1') }),
				' ON CONFLICT (id) DO UPDATE SET score = excluded.score + 1',
				[...P, 't'],
			],
			[
				base()
					.onConflict(['id'])
					.doUpdate({ period: '[2024-01-01,2024-02-01)' }),
				' ON CONFLICT (id) DO UPDATE SET period = $5',
				[...P, 't', '[2024-01-01,2024-02-01)'],
			],
			[
				base().onConflictConstraint('pk_archive').doUpdate({ score: 1 }),
				' ON CONFLICT ON CONSTRAINT pk_archive DO UPDATE SET score = $5',
				[...P, 't', 1],
			],
			[
				base().onConflictConstraint('pk_archive').doUpdate(),
				' ON CONFLICT ON CONSTRAINT pk_archive DO UPDATE SET id = excluded.id, score = excluded.score, title = excluded.title',
				[...P, 't'],
			],
			[
				base().onConflict([]).doNothing(),
				' ON CONFLICT DO NOTHING',
				[...P, 't'],
			],
		];
		for (const [builder, tail, params] of cases) {
			const d = (
				builder as { dump(): { sql: string; params: readonly unknown[] } }
			).dump();
			expect([d.sql, d.params]).toEqual([head + tail, params]);
		}
		const idOnly = o.batchValues([[1, 2]], ['id'], ['integer']);
		expect(
			o.upsert('archive').from(idOnly).onConflict(['id']).doNothing().dump()
				.sql,
		).toBe(
			'INSERT INTO archive (id) SELECT batch.id FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id) AS batch ON CONFLICT (id) DO NOTHING',
		);
	});

	it('from(): refuses conflict clauses as values() does', () => {
		const base = () => o.upsert('archive').from(ab);
		expect(() => base().doNothing().dump()).toThrow(
			'Invalid upsert: No conflict target specified. Use onConflict() or onConflictConstraint().',
		);
		expect(() => base().onConflict(['id']).dump()).toThrow(
			'Invalid upsert: No conflict action specified. Use doUpdate() or doNothing().',
		);
		expect(() => base().onConflict([]).doUpdate({ score: 1 }).dump()).toThrow(
			'Invalid upsert: ON CONFLICT DO UPDATE needs a conflict target: name the conflict columns or a constraint, or use doNothing()',
		);
		expect(() =>
			base().onConflictConstraint('missing_pkey').doUpdate({ score: 1 }).dump(),
		).toThrow(
			"Declared constraint 'archive.missing_pkey' is absent from the physical model.",
		);
		const idOnly = o.batchValues([[1, 2]], ['id'], ['integer']);
		expect(() =>
			o.upsert('archive').from(idOnly).onConflict(['id']).doUpdate().dump(),
		).toThrow(
			'Invalid upsert: ON CONFLICT DO UPDATE has nothing to assign: the explicit set is empty, or every column this statement inserts is a conflict column; use doNothing() or name a column to update',
		);
		expect(() => base().onConflict(['nope']).doNothing().dump()).toThrow(
			"Declared column 'archive.nope' is missing from the physical inventory.",
		);
	});

	it('from(): keeps the conflict action on the mutation contract', () => {
		const head = `INSERT INTO archive (id, score, title) ${BODY} ON CONFLICT (id) DO UPDATE SET score = $4 WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE posts_sq.score = $5`;
		const plain = o
			.upsert('archive')
			.from(ab)
			.onConflict(['id'])
			.doUpdate(
				{ score: 9 },
				rawExists(
					new SubqueryExpression({
						type: 'select',
						from: 'posts',
						where: eq('score', 1),
					}),
				),
			)
			.dump();
		expect([plain.sql, plain.params]).toEqual([`${head})`, [...P, 9, 1]]);
		const issued = o
			.upsert('archive')
			.from(ab)
			.onConflict(['id'])
			.doUpdate(
				{ score: 9 },
				rawExists(o.select('posts').where(eq('score', 1))),
			)
			.dump();
		expect([issued.sql, issued.params]).toEqual([
			`${head} AND posts_sq.score = $6)`,
			[...P, 9, 1, 0],
		]);
	});

	it('from(): exposes the select intent', () => {
		const builder = o
			.upsert('embeddings')
			.from(batch)
			.where(symbolExists())
			.onConflict(['symbol_id', 'model', 'chunk_index'])
			.doUpdate()
			.returning(['symbol_id']);
		const first = builder.dump();
		const second = builder.dump();
		expect(first.intent).toMatchObject({
			type: 'upsert_select',
			table: 'embeddings',
			select: { from: 'batch' },
			columns: ['symbol_id', 'model', 'chunk_index', 'vector'],
			onConflict: { columns: ['symbol_id', 'model', 'chunk_index'] },
			action: { type: 'doUpdate' },
		});
		expect('source' in first.intent).toBe(false);
		expect(first.intent.select).not.toBe(second.intent.select);
		const updating = o
			.upsert('archive')
			.from(ab)
			.where(eq('title', 't'))
			.onConflict(['id'])
			.doUpdate({ score: 1 })
			.returning(['id']);
		const run = updating.dump();
		run.intent.action.set.score = 2;
		run.intent.returning.push('score');
		const again = updating.dump();
		expect([again.sql, again.params]).toEqual([
			`INSERT INTO archive (id, score, title) ${BODY} WHERE batch.title = $4 ON CONFLICT (id) DO UPDATE SET score = $5 RETURNING archive.id AS id`,
			[...P, 't', 1],
		]);
		const { orm: recorded, compiled } = recordingOrm();
		const dumpedIntent = recorded.insert('archive').from(ab).dump().intent;
		expect(compiled.at(-1)).toBe(dumpedIntent);
	});

	it('from(): runs the mutation hooks', async () => {
		const seen: {
			operation: string;
			cardinality: string;
			data: unknown;
			frozen: boolean;
			set?: unknown;
			select?: unknown;
		}[] = [];
		let queries = 0;
		const hooks = createHookManager()
			.beforeQuery((ctx) => {
				queries += 1;
				return ctx;
			})
			.beforeMutation((ctx) => {
				const intent = ctx.intent;
				seen.push({
					operation: ctx.operation,
					cardinality: ctx.cardinality,
					data: ctx.data,
					frozen: Object.isFrozen(intent),
					...(intent.type === 'upsert_select' && {
						set:
							intent.action.type === 'doUpdate' ? intent.action.set : undefined,
						select: intent.select.from,
					}),
					...(intent.type === 'insert_select' && {
						select: intent.select.from,
					}),
					...((intent.type === 'insert_select' ||
						intent.type === 'upsert_select') &&
						intent.ctes !== undefined && { ctes: intent.ctes.length }),
				});
				return ctx;
			});
		const { orm: recorded, sent } = recordingOrm(hooks);
		await recorded
			.upsert('archive')
			.from(ab)
			.onConflict(['id'])
			.doUpdate({ score: 1 })
			.execute();
		await recorded.insert('archive').from(ab).execute();
		expect(queries).toBe(0);
		expect(seen).toEqual([
			{
				operation: 'upsert_select',
				cardinality: 'bulk',
				data: undefined,
				frozen: true,
				set: { score: 1 },
				select: 'batch',
			},
			{
				operation: 'insert_select',
				cardinality: 'bulk',
				data: undefined,
				frozen: true,
				select: 'batch',
			},
		]);
		expect(sent).toHaveLength(2);

		// A CTE source (#1212), from a builder captured in a callback that
		// returns a read: the hook sees the chain; the builder executes.
		seen.length = 0;
		sent.length = 0;
		let captured: { execute(): Promise<unknown> } | undefined;
		recorded
			.withCte('c')
			.fromUnnest({ id: [1], score: [2] }, { id: 'int4', score: 'int4' })
			.query((db: any) => {
				captured = db.insert('archive').from('c', { columns: ['id', 'score'] });
				return db.select('c');
			});
		await captured?.execute();
		expect(seen).toEqual([
			{
				operation: 'insert_select',
				cardinality: 'bulk',
				data: undefined,
				frozen: true,
				select: 'c',
				ctes: 1,
			},
		]);
		expect(sent).toEqual([
			{
				sql: 'INSERT INTO archive (id, score) WITH c AS (SELECT t.id AS id, t.score AS score FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS score) AS t) SELECT c.id, c.score FROM c',
				params: [[1], [2]],
			},
		]);

		// A change to the caller's arrays while a hook awaits does not reach the
		// statement, and a hook cannot replace what is compiled.
		const ids = [1];
		const waiting = recordingOrm(
			createHookManager().beforeMutation(async (ctx) => {
				ids[0] = 99;
				await Promise.resolve();
				return ctx;
			}),
		);
		await waiting.orm
			.withCte('c')
			.fromUnnest({ id: ids, score: [2] }, { id: 'int4', score: 'int4' })
			.query((db: any) =>
				db.insert('archive').from('c', { columns: ['id', 'score'] }),
			)
			.execute();
		expect(waiting.sent.map((statement) => statement.params)).toEqual([
			[[1], [2]],
		]);
		const edits: ((intent: any) => void)[] = [
			(intent) => {
				intent.ctes[0] = {
					kind: 'unnestCte',
					name: 'c',
					columns: { id: [9], score: [9] },
					types: { id: 'int4', score: 'int4' },
				};
			},
			(intent) => {
				intent.ctes[0].columns.id = [9];
			},
			(intent) => {
				intent.ctes[0].columns.id[0] = 9;
			},
		];
		for (const edit of edits) {
			const editing = recordingOrm(
				createHookManager().beforeMutation((ctx) => {
					edit(ctx.intent);
					return ctx;
				}),
			);
			await expect(
				editing.orm
					.withCte('c')
					.fromUnnest({ id: [1], score: [2] }, { id: 'int4', score: 'int4' })
					.query((db: any) =>
						db.insert('archive').from('c', { columns: ['id', 'score'] }),
					)
					.execute(),
			).rejects.toThrow(TypeError);
			expect(editing.sent).toEqual([]);
		}
		const bodyEditing = recordingOrm(
			createHookManager().beforeMutation((ctx) => {
				(ctx.intent as any).ctes[0].query = undefined;
				return ctx;
			}),
		);
		await expect(
			bodyEditing.orm
				.withCte('r')
				.as(bodyEditing.orm.select('posts').columns(['id']))
				.query((db: any) => db.insert('archive').from('r', { columns: ['id'] }))
				.execute(),
		).rejects.toThrow("Cannot assign to read only property 'query'");
		expect(bodyEditing.sent).toEqual([]);
		const tampering = recordingOrm(
			createHookManager().beforeMutation((ctx) => {
				const intent = ctx.intent as unknown as {
					select: { batchValuesSource: { columns: string[] } };
				};
				intent.select.batchValuesSource.columns = ['score', 'id', 'title'];
				return ctx;
			}),
		);
		await expect(
			tampering.orm.insert('archive').from(ab).execute(),
		).rejects.toThrow(TypeError);
		expect(tampering.sent).toHaveLength(0);
		const refusing = (change: Record<string, unknown>) =>
			recordingOrm(
				createHookManager().beforeMutation((ctx) => ({ ...ctx, ...change })),
			);
		const runs = [
			[
				'insert_select',
				(r: { orm: typeof o }) => r.orm.insert('archive').from(ab).execute(),
			],
			[
				'upsert_select',
				(r: { orm: typeof o }) =>
					r.orm
						.upsert('archive')
						.from(ab)
						.onConflict(['id'])
						.doNothing()
						.execute(),
			],
		] as const;
		for (const [op, run] of runs)
			for (const [key, change] of [
				['table', { table: 'posts' }],
				['data', { data: [{ id: 1 }] }],
			] as const) {
				const r = refusing(change);
				await expect(run(r)).rejects.toThrow(
					`Invalid ${op}: beforeMutation hook changed '${key}'; a beforeMutation hook may change only data and correlationId`,
				);
				expect(r.sent).toHaveLength(0);
			}
		const { isMutationIntent } = await import('@dbsp/types');
		expect(isMutationIntent(o.insert('archive').from(ab).dump().intent)).toBe(
			true,
		);
		expect(
			isMutationIntent(
				o.upsert('archive').from(ab).onConflict(['id']).doNothing().dump()
					.intent,
			),
		).toBe(true);
	});

	it('from(): needs an adapter with the select methods', () => {
		const base = createPgCompileOnlyAdapter();
		const bare = Object.create(base) as Adapter;
		Object.defineProperty(bare, 'compileInsertSelect', { value: undefined });
		Object.defineProperty(bare, 'compileUpsertSelect', { value: undefined });
		const plain = createOrm({
			schema: fromDb,
			adapter: bare,
			suppressDxWarnings: true,
		}) as any;
		expect(() => plain.insert('archive').from(ab).dump()).toThrow(
			'Invalid insert: from() is not supported by this adapter; it has no compileInsertSelect',
		);
		expect(() =>
			plain.upsert('archive').from(ab).onConflict(['id']).doNothing().dump(),
		).toThrow(
			'Invalid upsert: from() is not supported by this adapter; it has no compileUpsertSelect',
		);
		expect(typeof base.compileInsertSelect).toBe('function');
		expect(typeof base.compileUpsertSelect).toBe('function');
	});

	it('from(): applies maxBatchSize as values() does', () => {
		expect(() =>
			o.insert('archive').from(ab).dump({ maxBatchSize: 1 }),
		).toThrow('Invalid insert: Batch size 2 exceeds maxBatchSize 1');
		expect(() =>
			o
				.upsert('archive')
				.from(ab)
				.onConflict(['id'])
				.doNothing()
				.dump({ maxBatchSize: 1 }),
		).toThrow('Invalid upsert: Batch size 2 exceeds maxBatchSize 1');
		expect(
			o.insert('archive').from(ab).dump({ maxBatchSize: 2 }).params,
		).toEqual(P);
	});

	it('from(): refuses an invalid source statement', () => {
		for (const op of ['insert', 'upsert'] as const) {
			const prefix = op === 'insert' ? 'Invalid insert: ' : 'Invalid upsert: ';
			const start = () =>
				op === 'insert'
					? o.insert('archive')
					: o.upsert('archive').onConflict(['id']).doNothing();
			const refuses = (f: () => unknown, text: string) =>
				expect(f).toThrow(prefix + text);
			// RF-1
			refuses(
				() =>
					start()
						.values([{ id: 1, score: 1, title: 'a' }])
						.from(ab),
				'values() and from() cannot both be given',
			);
			refuses(
				() =>
					start()
						.from(ab)
						.values([{ id: 1, score: 1, title: 'a' }]),
				'values() and from() cannot both be given',
			);
			refuses(
				() => start().values([]).from(ab),
				'values() and from() cannot both be given',
			);
			refuses(
				() => start().from(ab).values([]),
				'values() and from() cannot both be given',
			);
			refuses(() => start().from(ab).from(ab), 'from() is already given');
			// RF-2
			refuses(
				() => start().where(eq('title', 'a')),
				'where() filters the batch rows of from(); call from() first',
			);
			// RF-3
			for (const source of [
				'posts',
				o.tables.posts,
				o.tables.posts.id,
				o.select('posts'),
				subquery('posts'),
				o.nql`posts`,
				o.insert('posts'),
			])
				refuses(
					() => start().from(source),
					'from() takes orm.batchValues(...) or a CTE name of its withCte() chain; a table or a query is not an insert source: name a query with withCte(name).as(query)',
				);
			const builder =
				op === 'insert'
					? new (o.insert('archive').constructor)({
							table: 'archive',
							model: fromDb.model,
							adapter: createPgCompileOnlyAdapter(),
						})
					: new (o.upsert('archive').constructor)({
							table: 'archive',
							model: fromDb.model,
							adapter: createPgCompileOnlyAdapter(),
						})
							.onConflict(['id'])
							.doNothing();
			refuses(
				() => builder.from(ab).dump(),
				'from() needs a builder created by an ORM',
			);
			// RF-4
			const nope = o.batchValues(
				[[1], [2]],
				['id', 'nope'],
				['integer', 'integer'],
			);
			refuses(
				() => start().from(nope).dump(),
				"batch column 'nope' is not a column of 'archive'; build the batch with the inserted columns only",
			);
			// RF-5 / columns
			refuses(
				() => start().from(ab, { columns: ['nope'] }),
				"column 'nope' is not a column of the batch 'batch'",
			);
			refuses(
				() => start().from(ab, { columns: [] }),
				'from() columns must name at least one column',
			);
			refuses(
				() => start().from(ab, { columns: ['id', 'id'] }),
				"from() columns name 'id' twice",
			);
			// A caller can supply a descriptor without going through batchValues().
			refuses(
				() =>
					start()
						.from({ ...ab, columns: ['id', 'score', 'ord'], ordinality: true })
						.dump(),
				"the batch 'batch' has two columns named 'ord'",
			);
			refuses(
				() =>
					start()
						.from({ ...ab, columns: ['id', 'score', 'score'] })
						.dump(),
				"the batch 'batch' has two columns named 'score'",
			);
			refuses(
				() =>
					start()
						.from(ab, { columns: ['id', 'score'] })
						.dump(),
				"the batch column 'title' is not inserted; an insert batch holds only the inserted columns",
			);
			const bigScore = o.batchValues(
				[[1], [2]],
				['id', 'score'],
				['integer', 'bigint'],
			);
			refuses(
				() => start().from(bigScore).dump(),
				"the batch column 'score' has type bigint, but archive.score is integer",
			);
			for (const accepted of ['integer', 'int4', 'pg_catalog.int4'])
				expect(() =>
					start()
						.from(
							o.batchValues([[1], [2]], ['id', 'score'], ['integer', accepted]),
						)
						.dump(),
				).not.toThrow();
			// RF-5 / batch-geometry
			const bad = (data: unknown[][], types = ['integer', 'integer', 'text']) =>
				o.batchValues(data, ['id', 'score', 'title'], types);
			refuses(
				() =>
					start()
						.from(bad([[], [], []]))
						.dump(),
				"the batch 'batch' has no rows",
			);
			refuses(
				() =>
					start()
						.from(bad([[1, 2], [3], ['a', 'b']]))
						.dump(),
				"the batch 'batch' has arrays of unequal length (2, 1, 2)",
			);
			refuses(
				() =>
					start()
						.from(
							bad([
								[
									[1, 2],
									[3, 4],
								],
								[5, 6],
								['a', 'b'],
							]),
						)
						.dump(),
				"the batch column 'id' holds an array cell; unnest would flatten it, give one value per row",
			);
			// RF-6
			for (const alias of ['posts', 'archive'])
				refuses(
					() =>
						start()
							.from(
								o.batchValues(
									[[1], [2], ['a']],
									['id', 'score', 'title'],
									['integer', 'integer', 'text'],
									{ alias },
								),
							)
							.dump(),
					`the batch alias '${alias}' names a model table; give the batch another alias`,
				);
		}
		// Implicit widths, float precision, catalog names and pseudo-types.
		const misc = (column: string, type: string, cells: unknown[]) =>
			o
				.insert('misc')
				.from(o.batchValues([[1], cells], ['id', column], ['integer', type]));
		const refusedType = (
			column: string,
			type: string,
			target: string,
			cells: unknown[],
		) =>
			expect(() => misc(column, type, cells).dump()).toThrow(
				`Invalid insert: the batch column '${column}' has type ${type}, but misc.${column} is ${target}`,
			);
		// A declared length is refused with the unbounded type to declare,
		// whatever its width; pg_catalog.char is the single-byte "char" type.
		const refusedLength = (column: string, type: string, unbounded: string) =>
			expect(() => misc(column, type, ['1']).dump()).toThrow(
				`Invalid insert: the batch column '${column}' is declared ${type}, whose length would shorten a value before misc.${column} receives it; declare it ${unbounded} to pass the value whole`,
			);
		refusedLength('code', 'char', 'pg_catalog.bpchar');
		refusedLength('code', 'char(4)', 'pg_catalog.bpchar');
		refusedLength('code', 'char(05)', 'pg_catalog.bpchar');
		refusedLength('code', 'char(5)[]', 'pg_catalog.bpchar');
		refusedLength('bits', 'bit', 'pg_catalog.bit');
		refusedType('code', 'pg_catalog.char', 'char(5)', ['ABCDE']);
		refusedType('f', 'float8', 'real', [1.5]);
		expect(() => misc('code', 'character(5)', ['ABCDE']).dump()).toThrow(
			"Invalid insert: the batch column 'code' is declared character(5), whose length would shorten a value before misc.code receives it; declare it pg_catalog.bpchar to pass the value whole",
		);
		expect(() => misc('code', 'bpchar', ['ABCDE']).dump()).not.toThrow();
		expect(() => misc('f', 'real', [1.5]).dump()).not.toThrow();
		expect(() =>
			o
				.insert('misc')
				.from(o.batchValues([[1]], ['id'], ['pg_catalog.integer']))
				.dump(),
		).toThrow(
			"Invalid insert: the batch column 'id' has type pg_catalog.integer, but misc.id is integer",
		);
		expect(() =>
			o
				.insert('misc')
				.from(o.batchValues([[1]], ['id'], ['serial']))
				.dump(),
		).toThrow(
			"Invalid insert: the batch column 'id' has type serial, but misc.id is integer",
		);
		expect(() =>
			o
				.insert('misc')
				.from(o.batchValues([[1]], ['id'], ['int4[]']))
				.dump(),
		).not.toThrow();
		expect(() =>
			o
				.insert('ordarr')
				.from(o.batchValues([[1]], ['id'], ['integer'], { ordinality: true }))
				.dump(),
		).toThrow(
			"Invalid insert: the target column 'ord' is an array type; a batch cannot insert into it",
		);
		const cannotCarry = (column: string) =>
			`Invalid insert: the batch column '${column}' holds a cell an array cannot carry; use values() for it`;
		const accessorArray = [1, 2];
		Object.defineProperty(accessorArray, 0, { get: () => 9, enumerable: true });
		const tamperedBuffer = Object.assign(Buffer.from([0x16]), {
			toString: () => 'ff',
		});
		for (const [column, type, cell] of [
			['doc', 'jsonb', accessorArray],
			['doc', 'jsonb', [{ toJSON: () => 9 }]],
			['doc', 'jsonb', { nested: { toJSON: () => 9 } }],
			['doc', 'jsonb', outerRef('t.id')],
			['doc', 'jsonb', ref('symbols')],
			['bin', 'bytea', tamperedBuffer],
		] as const)
			expect(() => misc(column, type, [cell]).dump()).toThrow(
				cannotCarry(column),
			);
		expect(() => misc('bin', 'bytea', [Buffer.from('a')]).dump()).not.toThrow();
		expect(() =>
			misc('doc', 'jsonb', [{ a: [1, { b: 2 }] }]).dump(),
		).not.toThrow();

		// RF-5 / declared-type, array target, transport (vecs)
		const vec = (column: string, type: string, cells: unknown[]) =>
			o
				.insert('vecs')
				.from(o.batchValues([[1], cells], ['id', column], ['integer', type]));
		expect(() => vec('v', 'vector', ['[1,2,3]']).dump()).not.toThrow();
		expect(() => vec('v', 'vector(3)', ['[1,2,3]']).dump()).not.toThrow();
		expect(() => vec('v', 'vector(4)', ['[1,2,3]']).dump()).toThrow(
			"Invalid insert: the batch column 'v' has type vector(4), but vecs.v is vector(3)",
		);
		expect(() => vec('amount', 'numeric(12,2)', ['1.5']).dump()).toThrow(
			"Invalid insert: the batch column 'amount' has type numeric(12,2), but vecs.amount is numeric(12,4)",
		);
		expect(() => vec('tags', 'integer', [1]).dump()).toThrow(
			"Invalid insert: the target column 'tags' is an array type; a batch cannot insert into it",
		);
		expect(() => vec('shape', 'box', ['(1,1),(2,2)']).dump()).toThrow(
			"Invalid insert: the batch column 'shape' has type box, whose array literal unnest cannot carry",
		);
		expect(() => vec('label', 'text', [Buffer.from('a')]).dump()).toThrow(
			"Invalid insert: the batch column 'label' holds a binary cell outside a bytea column",
		);
		for (const cell of [{ toPostgres: () => null }, param(5)])
			expect(() => vec('label', 'text', [cell]).dump()).toThrow(
				"Invalid insert: the batch column 'label' holds a cell an array cannot carry; use values() for it",
			);
		expect(() =>
			o
				.insert('docs')
				.from(
					o.batchValues(
						[[1], [Object.assign([1, 2], { toJSON: () => [9] })]],
						['id', 'doc'],
						['integer', 'jsonb'],
					),
				)
				.dump(),
		).toThrow(
			"Invalid insert: the batch column 'doc' holds a cell an array cannot carry; use values() for it",
		);
	});

	it('gives a bare batch type the public type of its column', () => {
		const typed = schema({
			typed: {
				id: 'integer',
				v: { type: 'string', dbType: 'public.vector(3)' },
				flag: { type: 'string', dbType: 'public.bit' },
				shape: { type: 'string', dbType: 'public.box' },
				doc: { type: 'string', dbType: 'public.jsonb' },
				raw: { type: 'string', dbType: 'public.bytea' },
				other: { type: 'string', dbType: 'tenant.status' },
			},
		});
		const db = createOrm({
			schema: typed,
			adapter: createPgCompileOnlyAdapter({ model: typed.model }),
			suppressDxWarnings: true,
		});
		const dump = (column: string, type: string, cell: unknown = 'x') =>
			db
				.insert('typed')
				.from(db.batchValues([[1], [cell]], ['id', column], ['integer', type]))
				.dump();
		const cast = (column: string, type: string) =>
			`INSERT INTO typed (id, ${column}) SELECT batch.id, batch.${column} FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS ${type}[])) AS ${column}) AS batch`;
		for (const [column, type, written] of [
			['v', 'vector', 'public.vector'],
			['v', 'VECTOR', 'public.vector'],
			['v', 'vector(3)', 'public.vector(3)'],
			['flag', 'bit', 'public.bit'],
			['shape', 'box', 'public.box'],
			['doc', 'jsonb', 'public.jsonb'],
		] as const)
			expect(dump(column, type).sql, type).toBe(cast(column, written));
		for (const [column, type, target] of [
			['v', 'vector(4)', 'public.vector(3)'],
			['flag', 'pg_catalog.bit', 'public.bit'],
			['shape', 'pg_catalog.box', 'public.box'],
			['other', 'status', 'tenant.status'],
		] as const)
			expect(() => dump(column, type), type).toThrow(
				`Invalid insert: the batch column '${column}' has type ${type}, but typed.${column} is ${target}`,
			);
		// The cells are checked for the custom type, not its built-in homonym.
		expect(() => dump('doc', 'jsonb', ['a'])).toThrow(
			"the batch column 'doc' holds an array cell; unnest would flatten it, give one value per row",
		);
		expect(() => dump('raw', 'bytea', Buffer.from('a'))).toThrow(
			"the batch column 'raw' holds a binary cell outside a bytea column",
		);
		for (const quoted of ['"status"', '"public".status'])
			expect(() => db.batchValues([['x']], ['doc'], [quoted])).toThrow(
				`batchValues: invalid type name '${quoted}'`,
			);
	});

	it('sends nothing for a refused declared length, one statement for an unbounded one (#1280)', async () => {
		const { orm: recorded, sent } = recordingOrm();
		const write = (type: string) =>
			recorded
				.insert('misc')
				.from(
					recorded.batchValues(
						[[1], ['AB']],
						['id', 'code'],
						['integer', type],
					),
				)
				.execute();
		await expect(write('character(5)')).rejects.toThrow(
			"the batch column 'code' is declared character(5)",
		);
		await expect(
			recorded
				.upsert('misc')
				.from(
					recorded.batchValues(
						[[1], ['AB']],
						['id', 'code'],
						['integer', 'character(5)'],
					),
				)
				.onConflict(['id'])
				.doNothing()
				.execute(),
		).rejects.toThrow("the batch column 'code' is declared character(5)");
		expect(sent).toEqual([]);
		await write('bpchar');
		expect(sent.map((statement) => statement.sql)).toEqual([
			'INSERT INTO misc (id, code) SELECT batch.id, batch.code FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS bpchar[])) AS code) AS batch',
		]);
	});

	/** An ORM over a PostgreSQL adapter whose pool records each statement. */
	function recordingOrm(hooks?: ReturnType<typeof createHookManager>) {
		const sent: { sql: string; params: readonly unknown[] }[] = [];
		const query = vi.fn(async (input: unknown, values?: readonly unknown[]) => {
			const text =
				typeof input === 'string' ? input : (input as { text: string }).text;
			const params =
				values ?? (input as { values?: readonly unknown[] }).values ?? [];
			if (!/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/.test(text))
				sent.push({ sql: text, params });
			return { rows: [], rowCount: 0, command: text.split(' ')[0], fields: [] };
		});
		const client = { query, release: vi.fn() };
		const pool = { query, connect: vi.fn(async () => client), end: vi.fn() };
		const adapter = createPgAdapter(pool as unknown as Pool);
		const compiled: unknown[] = [];
		for (const method of [
			'compileInsertSelect',
			'compileUpsertSelect',
		] as const) {
			const original = adapter[method].bind(adapter);
			Object.defineProperty(adapter, method, {
				value: (intent: never, options?: never) => {
					compiled.push(intent);
					return original(intent, options);
				},
			});
		}
		return {
			orm: createOrm({
				schema: fromDb,
				adapter,
				suppressDxWarnings: true,
				...(hooks && { hooks }),
			}) as any,
			sent,
			compiled,
		};
	}
});

describe('an insert or upsert from a batch refuses a declared length (#1280)', () => {
	const bounded = schema({
		t: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			k: { type: 'integer', unique: true },
			vc: { type: 'string', dbType: 'varchar(3)', nullable: true },
			ch: { type: 'string', dbType: 'char(2)', nullable: true },
			nc: { type: 'string', dbType: 'nchar(2)', nullable: true },
			c1: { type: 'string', dbType: 'char(1)', nullable: true },
			bt: { type: 'string', dbType: 'bit(3)', nullable: true },
			b1: { type: 'string', dbType: 'bit(1)', nullable: true },
			vb: { type: 'string', dbType: 'varbit(3)', nullable: true },
			nm: { type: 'decimal', dbType: 'numeric(5,2)', nullable: true },
			ts: { type: 'timestamp', dbType: 'timestamp(0)', nullable: true },
			ve: { type: 'string', dbType: 'vector(3)', nullable: true },
			vu: { type: 'string', dbType: 'varchar', nullable: true },
		},
	});
	const o = createOrm({
		schema: bounded,
		adapter: createPgCompileOnlyAdapter({ model: bounded.model }),
	});
	const one = (column: string, declared: string) =>
		o.batchValues([[1], ['1']], ['k', column], ['int4', declared]);
	const writes = {
		insert: (column: string, declared: string) =>
			o.insert('t').from(one(column, declared)),
		upsert: (column: string, declared: string) =>
			o.upsert('t').from(one(column, declared)).onConflict(['k']).doNothing(),
	};

	it.each([
		['vc', 'varchar(3)', 'pg_catalog.varchar'],
		['vc', 'character varying(3)', 'pg_catalog.varchar'],
		['vc', 'pg_catalog.varchar(3)', 'pg_catalog.varchar'],
		['vc', 'PG_CATALOG.VARCHAR(3)', 'pg_catalog.varchar'],
		['ch', 'char(2)', 'pg_catalog.bpchar'],
		['ch', 'character(2)', 'pg_catalog.bpchar'],
		['ch', 'bpchar(2)', 'pg_catalog.bpchar'],
		['ch', 'pg_catalog.bpchar(2)', 'pg_catalog.bpchar'],
		['nc', 'nchar(2)', 'pg_catalog.bpchar'],
		['ch', 'nchar(2)', 'pg_catalog.bpchar'],
		['nc', 'char(2)', 'pg_catalog.bpchar'],
		['nc', 'nchar', 'pg_catalog.bpchar'],
		['c1', 'char', 'pg_catalog.bpchar'],
		['c1', 'character', 'pg_catalog.bpchar'],
		['bt', 'bit(3)', 'pg_catalog.bit'],
		['bt', 'pg_catalog.bit(3)', 'pg_catalog.bit'],
		['b1', 'bit', 'pg_catalog.bit'],
		['vb', 'varbit(3)', 'pg_catalog.varbit'],
		['vb', 'bit varying(3)', 'pg_catalog.varbit'],
		['vb', 'pg_catalog.varbit(3)', 'pg_catalog.varbit'],
		// The declaration decides, not the target: an unbounded column too.
		['vu', 'varchar(3)', 'pg_catalog.varchar'],
	])('refuses %s declared %s, naming %s', (column, declared, unbounded) => {
		for (const write of ['insert', 'upsert'] as const)
			expect(() => writes[write](column, declared).dump()).toThrow(
				`Invalid ${write}: the batch column '${column}' is declared ${declared}, whose length would shorten a value before t.${column} receives it; declare it ${unbounded} to pass the value whole`,
			);
	});

	it('reports another family as a type mismatch, not a length', () => {
		expect(() => writes.insert('ch', 'varchar(3)').dump()).toThrow(
			"Invalid insert: the batch column 'ch' has type varchar(3), but t.ch is char(2)",
		);
	});

	it('casts an unbounded declaration as declared, and keeps other modifiers', () => {
		const batch = () =>
			o.batchValues(
				[
					[1],
					['abc'],
					['ab'],
					['101'],
					['101'],
					['1.25'],
					['2024-01-01'],
					['[1,2,3]'],
				],
				['k', 'vc', 'ch', 'bt', 'vb', 'nm', 'ts', 've'],
				[
					'int4',
					'varchar',
					'bpchar',
					'pg_catalog.bit',
					'varbit',
					'numeric(5,2)',
					'timestamp(0)',
					'vector(3)',
				],
			);
		const insert =
			'INSERT INTO t (k, vc, ch, bt, vb, nm, ts, ve) SELECT batch.k, batch.vc, batch.ch, batch.bt, batch.vb, batch.nm, batch.ts, batch.ve FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS k, pg_catalog.unnest(CAST($2 AS varchar[])) AS vc, pg_catalog.unnest(CAST($3 AS bpchar[])) AS ch, pg_catalog.unnest(CAST($4 AS pg_catalog.bit[])) AS bt, pg_catalog.unnest(CAST($5 AS varbit[])) AS vb, pg_catalog.unnest(CAST($6 AS numeric(5,2)[])) AS nm, pg_catalog.unnest(CAST($7 AS timestamp(0)[])) AS ts, pg_catalog.unnest(CAST($8 AS vector(3)[])) AS ve) AS batch';
		expect(o.insert('t').from(batch()).dump().sql).toBe(insert);
		expect(
			o.upsert('t').from(batch()).onConflict(['k']).doNothing().dump().sql,
		).toBe(`${insert} ON CONFLICT (k) DO NOTHING`);
	});

	it('keeps a declared length on a batch read', () => {
		expect(
			o.from(o.batchValues([['abc']], ['vc'], ['varchar(3)'])).dump().sql,
		).toBe(
			'SELECT batch.* FROM (SELECT pg_catalog.unnest(CAST($1 AS varchar(3)[])) AS vc) AS batch',
		);
	});
});

describe('batchTransportType reads identifiers as PostgreSQL does (#1280)', () => {
	it('drops the length only for the catalog types, whatever their spelling', async () => {
		const { batchTransportType } = await import('../db-type.js');
		expect(
			[
				'varchar(3)',
				'character varying(3)',
				'char',
				'character(5)',
				'bit',
				'bit varying(3)',
				'pg_catalog.varchar(3)',
				'PG_CATALOG.VARCHAR(3)',
				'pg_catalog."varchar"(3)',
				'"PG_CATALOG".varchar(3)',
				'"VARCHAR"(3)',
				'app.varchar(3)',
				'numeric(5,2)',
				'vector(3)',
				'nchar(2)',
				'nchar',
				'varchar',
				'bpchar',
				'varbit',
				'pg_catalog.varbit',
			].map(batchTransportType),
		).toEqual([
			'pg_catalog.varchar',
			'pg_catalog.varchar',
			'pg_catalog.bpchar',
			'pg_catalog.bpchar',
			'pg_catalog.bit',
			'pg_catalog.varbit',
			'pg_catalog.varchar',
			'pg_catalog.varchar',
			'pg_catalog.varchar',
			'"PG_CATALOG".varchar(3)',
			'"VARCHAR"(3)',
			'app.varchar(3)',
			'numeric(5,2)',
			'vector(3)',
			'pg_catalog.bpchar',
			'pg_catalog.bpchar',
			'varchar',
			'bpchar',
			'varbit',
			'pg_catalog.varbit',
		]);
	});
});
