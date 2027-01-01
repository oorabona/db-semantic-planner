import { createPgAdapter } from '@dbsp/adapter-pgsql';
import {
	and,
	batchValues,
	caseWhen,
	createHookManager,
	createOrm,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	inSubquery,
	isNull,
	literal,
	lt,
	op,
	outerRef,
	plan,
	planRecursive,
	type QueryIntent,
	type RecursiveIntent,
	ref,
	SubqueryExpression,
	schema,
	some,
	star,
	subquery,
	type WhereIntent,
} from '@dbsp/core';
import { issueValue, NQL_EXPRESSION_IDENTITY } from '@dbsp/types/internal';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
	getTestAdapter,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'default_filter_scans_e2e';
const SCHEMA_5C = 'having_case_filter_roots_e2e';
// Both tables carry a `name` column, so a bare `name` over the join is ambiguous in SQL.
const roots = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		score: 'integer',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		score: 'integer',
		authorId: ref('users', { as: 'author', inverse: 'authored' }),
	},
});
const db = schema(
	{
		users: {
			id: { type: 'integer', primaryKey: true },
			deletedAt: { type: 'timestamp', nullable: true },
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			deletedAt: { type: 'timestamp', nullable: true },
			authorId: ref('users', { as: 'author', inverse: 'authored' }),
		},
	},
	undefined,
	{
		defaultFilters: { users: isNull('deletedAt'), posts: isNull('deletedAt') },
	},
);

beforeAll(async () => {
	await dropSchema(SCHEMA_5C);
	await createSchema(SCHEMA_5C);
	await execInSchema(
		SCHEMA_5C,
		`CREATE TABLE users (id integer PRIMARY KEY, name text, score integer);
 CREATE TABLE posts (id integer PRIMARY KEY, name text, score integer, author_id integer REFERENCES users(id));
 INSERT INTO users VALUES (1,'alice',5),(2,'bo',6);
 INSERT INTO posts VALUES (10,'abc',1,1),(11,'x',2,2);`,
	);
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`CREATE TABLE users (id integer PRIMARY KEY, deleted_at timestamp);
 CREATE TABLE posts (id integer PRIMARY KEY, title text, deleted_at timestamp, author_id integer REFERENCES users(id));
 INSERT INTO users (id, deleted_at) VALUES (1,NULL),(2,'2026-01-01'),(3,NULL),(4,NULL);
 INSERT INTO posts (id, title, deleted_at, author_id) VALUES (10,'hidden','2026-01-01',1),(11,'live',NULL,1),(12,'live',NULL,2),(13,'hidden','2026-01-01',3);`,
	);
});
afterAll(async () => {
	await dropSchema(SCHEMA_5C);
	await dropSchema(SCHEMA);
	await closeTestDb();
});

async function makeOrm() {
	return createOrm({ schema: db, adapter: await getTestAdapter() }).withSchema(
		SCHEMA,
	);
}

describe('default filters on physical read scans', () => {
	it('does not apply the homonymous table filter to a batch root (#1192)', async () => {
		const filtered = schema(
			{ users: { id: 'integer', score: 'integer' } },
			undefined,
			{ defaultFilters: { users: eq('score', 5) } },
		);
		const orm = createOrm({
			schema: filtered,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA_5C);
		const source = batchValues(
			[[21], [9]],
			['id', 'score'],
			['integer', 'integer'],
			{ alias: 'users' },
		);
		const read = orm.from(source).columns(['id']);

		expect.soft(await read.all()).toEqual([{ id: 21 }]);
		expect(read.dump()).toMatchObject({
			sql: 'SELECT users.id FROM (SELECT pg_catalog.unnest(CAST($1 AS integer[])) AS id, pg_catalog.unnest(CAST($2 AS integer[])) AS score) AS users',
			params: [[21], [9]],
		});
	});

	it('applies the destination table filter after a hook redirects the read (#1277)', async () => {
		const filtered = schema(
			{
				users: { id: 'integer', score: 'integer' },
				posts: { id: 'integer', score: 'integer' },
			},
			undefined,
			{ defaultFilters: { users: eq('score', 5), posts: eq('score', 2) } },
		);
		const seenSources: string[] = [];
		const executions: {
			sql: string | undefined;
			params: readonly unknown[] | undefined;
		}[] = [];
		const orm = createOrm({
			schema: filtered,
			adapter: await getTestAdapter(),
			hooks: createHookManager()
				.beforeQuery((ctx) => {
					seenSources.push(ctx.intent.from);
					return { ...ctx, intent: { ...ctx.intent, from: 'posts' } };
				})
				.afterQuery((ctx, rows) => {
					executions.push({ sql: ctx.sql, params: ctx.parameters });
					return rows;
				}),
		}).withSchema(SCHEMA_5C);
		const rows = await orm
			.select('users')
			.columns(['id'])
			.where(eq('id', 11))
			.all();

		expect(seenSources).toEqual(['users']);
		expect.soft(rows).toEqual([{ id: 11 }]);
		expect(executions).toEqual([
			{
				sql: 'SELECT posts.id FROM having_case_filter_roots_e2e.posts WHERE posts.score = $1 AND posts.id = $2',
				params: [2, 11],
			},
		]);
	});

	it('keeps an authored occurrence of a volatile default in a nested SELECT (#1479)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query('BEGIN');
			await client.query(`
				CREATE TABLE default_filter_scans_e2e.targets (id integer PRIMARY KEY, score integer);
				CREATE TABLE default_filter_scans_e2e.scores (id integer PRIMARY KEY, score integer);
				INSERT INTO default_filter_scans_e2e.targets VALUES (1, 1);
				INSERT INTO default_filter_scans_e2e.scores VALUES (1, 1);
			`);
			const id = { type: 'integer', primaryKey: true } as const;
			const tables = {
				targets: { id, score: 'integer' },
				scores: { id, score: 'integer' },
			} as const;
			const shared = eq('score', fn('round', fn('random')));
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const orm = createOrm({
				schema: schema(tables, undefined, {
					defaultFilters: { scores: shared },
				}),
				adapter,
			}).withSchema(SCHEMA);
			const read = () => orm.select('targets').columns(['id']);
			const scores = () => orm.select('scores').columns(['score']);
			const comparison = read().where(eq('score', scores().where(shared)));
			await client.query('SELECT setseed(0.42)');
			await expect(comparison.all()).resolves.toEqual([]);
			expect(comparison.dump()).toMatchObject({
				sql: 'SELECT targets.id FROM default_filter_scans_e2e.targets WHERE targets.score = (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score = round(random()) AND scores.score = round(random()))',
				params: [],
			});

			const projection = orm
				.select('targets')
				.columns([scores().where(shared).asExpr('value')]);
			await client.query('SELECT setseed(0.42)');
			await expect(projection.all()).resolves.toEqual([{ value: null }]);
			expect(projection.dump()).toMatchObject({
				sql: 'SELECT (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score = round(random()) AND scores.score = round(random())) AS value FROM default_filter_scans_e2e.targets',
				params: [],
			});

			const grouped = read().where(
				eq('score', scores().where(and(shared, eq('id', 1)))),
			);
			await client.query('SELECT setseed(0.42)');
			await expect(grouped.all()).resolves.toEqual([]);
			expect(grouped.dump()).toMatchObject({
				sql: 'SELECT targets.id FROM default_filter_scans_e2e.targets WHERE targets.score = (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score = round(random()) AND scores.score = round(random()) AND scores.id = $1)',
				params: [1],
			});

			const planned = new SubqueryExpression(scores().plan().intent!);
			const reused = orm.select('targets').columns([planned.asExpr('value')]);
			await client.query('SELECT setseed(0.42)');
			await expect(reused.all()).resolves.toEqual([{ value: 1 }]);
			expect(reused.dump()).toMatchObject({
				sql: 'SELECT (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score = round(random())) AS value FROM default_filter_scans_e2e.targets',
				params: [],
			});

			const unissued = read().where(
				eq('score', subquery('scores').select('score').where(shared)),
			);
			await client.query('SELECT setseed(0.42)');
			await expect(unissued.all()).resolves.toEqual([]);
			expect(unissued.dump()).toMatchObject({
				sql: 'SELECT targets.id FROM default_filter_scans_e2e.targets WHERE targets.score = (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score = round(random()) AND scores.score = round(random()))',
				params: [],
			});

			const optedOut = orm
				.withoutDefaultFilters()
				.select('scores')
				.columns(['score'])
				.where(shared);
			const rootWithWhere = orm.select('scores').columns(['id']).where(shared);
			expect(rootWithWhere.dump()).toMatchObject({
				sql: 'SELECT scores.id FROM default_filter_scans_e2e.scores WHERE scores.score = round(random()) AND scores.score = round(random())',
				params: [],
			});
			await client.query('SELECT setseed(0.42)');
			await expect(rootWithWhere.all()).resolves.toEqual([]);

			const bound = gt('score', 0);
			const boundOrm = createOrm({
				schema: schema(tables, undefined, {
					defaultFilters: { scores: bound },
				}),
				adapter,
			}).withSchema(SCHEMA);
			for (const [where, sql, params] of [
				[
					and(eq('id', 1), gt('score', -1)),
					'SELECT targets.id FROM default_filter_scans_e2e.targets WHERE targets.score = (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score > $1 AND scores.id = $2 AND scores.score > $3)',
					[0, 1, -1],
				],
				[
					and(bound, eq('id', 1)),
					'SELECT targets.id FROM default_filter_scans_e2e.targets WHERE targets.score = (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score > $1 AND scores.score > $2 AND scores.id = $3)',
					[0, 0, 1],
				],
			] as const) {
				const body = boundOrm.select('scores').columns(['score']).where(where);
				const query = boundOrm
					.select('targets')
					.columns(['id'])
					.where(eq('score', body));
				expect(query.dump()).toMatchObject({ sql, params });
				await expect(query.all()).resolves.toEqual([{ id: 1 }]);
			}

			await client.query(
				'UPDATE default_filter_scans_e2e.scores SET score = 2; UPDATE default_filter_scans_e2e.targets SET score = 2;',
			);
			for (const control of [
				read().where(eq('score', scores())),
				read().where(eq('score', optedOut)),
			]) {
				expect(control.dump()).toMatchObject({
					sql: 'SELECT targets.id FROM default_filter_scans_e2e.targets WHERE targets.score = (SELECT scores.score FROM default_filter_scans_e2e.scores WHERE scores.score = round(random()))',
					params: [],
				});
				await client.query('SELECT setseed(0.42)');
				await expect(control.all()).resolves.toEqual([]);
			}
		} finally {
			try {
				await client.query('ROLLBACK');
			} finally {
				client.release();
			}
		}
	});

	it('keeps an authored occurrence of a volatile default in a direct root plan (#1514)', async () => {
		const client = await (await getTestPool()).connect();
		try {
			await client.query('BEGIN');
			await client.query(`
				CREATE TABLE default_filter_scans_e2e.scores (id integer PRIMARY KEY, score integer);
				INSERT INTO default_filter_scans_e2e.scores VALUES (1, 1);
			`);
			const shared = eq('score', fn('round', fn('random')));
			const { model } = schema({
				scores: {
					id: { type: 'integer', primaryKey: true },
					score: 'integer',
				},
			});
			const adapter = createPgAdapter(client, { borrowedClient: true });
			const read = async (where?: WhereIntent) => {
				const report = plan(
					{
						type: 'select',
						from: 'scores',
						select: { type: 'fields', fields: ['id'] },
						...(where && { where }),
					},
					model,
					{ defaultFilters: { scores: shared } },
				);
				const compiled = adapter.compile<{ id: number }>(report, {
					model,
					schemaName: SCHEMA,
				});
				await client.query('SELECT setseed(0.42)');
				return { sql: compiled.sql, rows: await adapter.execute(compiled) };
			};
			expect(await read()).toEqual({
				sql: 'SELECT scores.id FROM default_filter_scans_e2e.scores WHERE scores.score = round(random())',
				rows: [{ id: 1 }],
			});
			expect(await read(shared)).toEqual({
				sql: 'SELECT scores.id FROM default_filter_scans_e2e.scores WHERE scores.score = round(random()) AND scores.score = round(random())',
				rows: [],
			});
		} finally {
			try {
				await client.query('ROLLBACK');
			} finally {
				client.release();
			}
		}
	});

	it('filters a relation read whose target table names a binding the final statement does not emit (#1194)', async () => {
		const orm = await makeOrm();
		// User 4 is already visible: the update changes nothing. Its result is bound as `users` and the
		// final statement does not read it, so `author` reads the table.
		const program = (o: typeof orm) =>
			o.nql`update users set deletedAt = null where id = 4 | select id | bind users
posts | select id, authorId | bind p
p | select *, author.*`.all();
		const authors = (rows: readonly unknown[]) =>
			rows
				.map((row) => {
					const entry = row as { id: number; author: { id: number } | null };
					return [entry.id, entry.author?.id ?? null];
				})
				.sort();
		expect(authors(await program(orm))).toEqual([
			[11, 1],
			[12, null],
		]);
		expect(
			authors(await program(orm.withoutDefaultFilters() as typeof orm)),
		).toEqual([
			[10, 1],
			[11, 1],
			[12, 2],
			[13, 3],
		]);
	});
	it('counts only visible rows in a selectExpression body (#891)', async () => {
		const orm = await makeOrm();
		const count = subquery('posts').count().asExpr('n');
		const rows = await orm.selectExpression(count).execute();
		expect(rows).toHaveLength(1);
		expect(Object.values(rows[0] as object)).toEqual([2n]);
		const unfiltered = await orm
			.withoutDefaultFilters()
			.selectExpression(count)
			.execute();
		expect(Object.values(unfiltered[0] as object)).toEqual([4n]);
	});
	it('applies default filters to CASE and FILTER bodies of selectExpression', async () => {
		const orm = await makeOrm();
		const value = async (expr: unknown) =>
			Object.values(
				(await orm.selectExpression(expr as never).execute())[0] as object,
			);
		const flag = (condition: unknown) =>
			caseWhen(condition as never, literal(1))
				.else(literal(0))
				.as('f');
		// Two visible posts (titled 'live'), two filtered ones (titled 'hidden').
		expect(
			await value(flag(gt(subquery('posts').count().asExpr('n'), 1))),
		).toEqual([1]);
		expect(
			await value(
				flag(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'posts',
							where: eq('title', 'hidden'),
						}),
					),
				),
			),
		).toEqual([0]);
		expect(await value(subquery('posts').count().asExpr('n'))).toEqual([2n]);
		// A FROM-less aggregate aggregates its one implicit row.
		expect(
			await value(
				fn('count', star())
					.filter(
						existsSubquery(
							new SubqueryExpression({ type: 'select', from: 'posts' }),
						),
					)
					.as('n'),
			),
		).toEqual([1n]);
	});
	it('preserves a left-joined parent when its author is filtered out', async () => {
		const orm = await makeOrm();
		const rows = await orm
			.select('posts')
			.include('author', { join: 'left' })
			.orderBy('id')
			.all();
		expect(rows).toEqual([
			expect.objectContaining({ id: 11, author: { id: 1, deletedAt: null } }),
			expect.objectContaining({ id: 12, author: null }),
		]);
		const unfiltered = await orm
			.withoutDefaultFilters()
			.select('posts')
			.include('author', { join: 'left' })
			.orderBy('id')
			.all();
		expect(unfiltered.map((row) => row.id)).toEqual([10, 11, 12, 13]);
	});
	it('omits filtered children and preserves empty parents with json_agg', async () => {
		const orm = await makeOrm();
		const rows = await orm
			.select('users')
			.include('authored')
			.withPlanOptions({ defaultIncludeStrategy: 'json_agg' })
			.orderBy('id')
			.all();
		expect(rows).toEqual([
			expect.objectContaining({
				id: 1,
				authored: [expect.objectContaining({ id: 11 })],
			}),
			expect.objectContaining({ id: 3, authored: [] }),
			expect.objectContaining({ id: 4, authored: [] }),
		]);
	});
	it('gives null for a filtered author with lateral', async () => {
		const orm = await makeOrm();
		const rows = await orm
			.select('posts')
			.include('author')
			.withPlanOptions({ defaultIncludeStrategy: 'lateral' })
			.orderBy('id')
			.all();
		expect(rows).toEqual([
			expect.objectContaining({ id: 11, author: { id: 1, deletedAt: null } }),
			expect.objectContaining({ id: 12, author: null }),
		]);
	});
	it('makes exists false and every true when all children are filtered out', async () => {
		const orm = await makeOrm();
		const some = await orm
			.select('users')
			.where(exists('authored'))
			.orderBy('id')
			.all();
		expect(some.map((row) => row.id)).toEqual([1]);
		const all = await orm
			.select('users')
			.where({
				kind: 'relationFilter',
				relation: 'authored',
				mode: 'every',
				where: eq('title', 'live'),
			})
			.orderBy('id')
			.all();
		expect(all.map((row) => row.id)).toEqual([1, 3, 4]);
		const unfiltered = await orm
			.withoutDefaultFilters()
			.select('users')
			.where(exists('authored'))
			.orderBy('id')
			.all();
		expect(unfiltered.map((row) => row.id)).toEqual([1, 2, 3]);
	});

	it('the where of an update or a delete tests the filtered children too', async () => {
		// User 3 has one post, filtered out and not 'live': a read keeps the
		// user, a write does not reach it. User 4 has no post.
		const pool = await getTestPool();
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			const orm = createOrm({
				schema: db,
				adapter: createPgAdapter(client, {
					borrowedClient: true,
					dbCasing: 'snake_case',
				}),
			}).withSchema(SCHEMA);
			const live = {
				kind: 'relationFilter',
				relation: 'authored',
				mode: 'every',
				where: eq('title', 'live'),
			} as const;
			const ids = (rows: readonly unknown[]) =>
				rows.map((row) => (row as { id: number }).id).sort();
			expect(ids(await orm.select('users').where(live).all())).toEqual([
				1, 3, 4,
			]);
			expect(
				ids(
					await orm
						.update('users')
						.set({ deletedAt: null })
						.where(live)
						.returning(['id'])
						.execute(),
				),
			).toEqual([2, 4]);
			expect(
				ids(
					await orm
						.delete('users')
						.where(and(live, gt('id', 2)))
						.returning(['id'])
						.execute(),
				),
			).toEqual([4]);
		} finally {
			await client.query('ROLLBACK');
			client.release();
		}
	});
});

describe('scalar subquery bodies select the rows a hand-written query selects (#891 slice 5b)', () => {
	type Orm = Awaited<ReturnType<typeof makeOrm>>;
	// buildIntent() is a builder internal, absent from the public QueryBuilder type.
	const body = (q: unknown) =>
		new SubqueryExpression((q as { buildIntent(): QueryIntent }).buildIntent());
	const authored = (o: Orm) =>
		o.select('posts').where(eq('authorId', outerRef('id')));
	const rowsOf = async (o: Orm, b: SubqueryExpression) =>
		(
			await o
				.select('users')
				.columns(['id', b.asExpr('v')])
				.orderBy('id')
				.all()
		).map((row) => ({ ...row }));
	const oracle = async (text: string) =>
		(await (await getTestPool()).query(text)).rows.map((row) => ({ ...row }));
	const grouped = (o: Orm) =>
		body(
			authored(o)
				.columns([])
				.groupBy(['authorId'])
				.count('id', 'n')
				.having(gt('n', 0)),
		);

	it('AC8 e2e-groupby: a correlated GROUP BY body', async () => {
		const orm = (await makeOrm()).withoutDefaultFilters();
		const expected = await oracle(
			`SELECT u.id, (SELECT count(p.id) FROM ${SCHEMA}.posts p WHERE p.author_id = u.id GROUP BY p.author_id HAVING count(p.id) > 0) AS v FROM ${SCHEMA}.users u ORDER BY u.id`,
		);
		expect(expected).toEqual([
			{ id: 1, v: '2' },
			{ id: 2, v: '1' },
			{ id: 3, v: '1' },
			{ id: 4, v: null },
		]);
		expect(await rowsOf(orm, grouped(orm))).toEqual([
			{ id: 1, v: 2n },
			{ id: 2, v: 1n },
			{ id: 3, v: 1n },
			{ id: 4, v: null },
		]);
	});

	it('AC8 e2e-offset: the n-th item of each parent', async () => {
		const orm = (await makeOrm()).withoutDefaultFilters();
		const nth = body(
			authored(orm).columns(['id']).orderBy('id').limit(1).offset(1),
		);
		const expected = await oracle(
			`SELECT u.id, (SELECT p.id FROM ${SCHEMA}.posts p WHERE p.author_id = u.id ORDER BY p.id LIMIT 1 OFFSET 1) AS v FROM ${SCHEMA}.users u ORDER BY u.id`,
		);
		expect(expected).toEqual([
			{ id: 1, v: 11 },
			{ id: 2, v: null },
			{ id: 3, v: null },
			{ id: 4, v: null },
		]);
		expect(await rowsOf(orm, nth)).toEqual(expected);
	});

	it('AC8 e2e-groupby-filtered: the GROUP BY body under default filters', async () => {
		const orm = await makeOrm();
		const expected = await oracle(
			`SELECT u.id, (SELECT count(p.id) FROM ${SCHEMA}.posts p WHERE p.deleted_at IS NULL AND p.author_id = u.id GROUP BY p.author_id HAVING count(p.id) > 0) AS v FROM ${SCHEMA}.users u WHERE u.deleted_at IS NULL ORDER BY u.id`,
		);
		expect(expected).toEqual([
			{ id: 1, v: '1' },
			{ id: 3, v: null },
			{ id: 4, v: null },
		]);
		expect(await rowsOf(orm, grouped(orm))).toEqual([
			{ id: 1, v: 1n },
			{ id: 3, v: null },
			{ id: 4, v: null },
		]);
	});
});

describe('HAVING, CASE WHEN and FILTER roots select the rows a hand-written query selects (#891 slice 5c)', () => {
	const rootsOrm = async () =>
		createOrm({ schema: roots, adapter: await getTestAdapter() }).withSchema(
			SCHEMA_5C,
		);
	const plain = async (rows: readonly object[]) =>
		rows.map((row) => ({ ...row }));
	const longName = () => fn('length', exprRef('name')).gt(2);

	it('AC2 e2e-rows: a bare operand column over a join binds the root range', async () => {
		const orm = await rootsOrm();
		const joined = () => orm.select('posts').join('author');
		expect(
			await plain(
				await joined()
					.columns([
						'id',
						caseWhen(longName(), literal(1)).else(literal(0)).as('c'),
					])
					.orderBy('id')
					.all(),
			),
		).toEqual([
			{ id: 10, c: 1 },
			{ id: 11, c: 0 },
		]);
		expect(
			await plain(
				await joined()
					.columns([fn('count', star()).filter(longName()).as('n')])
					.all(),
			),
		).toEqual([{ n: 1n }]);
		expect(
			await plain(
				await joined().columns(['id']).groupBy(['id']).having(longName()).all(),
			),
		).toEqual([{ id: 10 }]);
	});

	it('AC8 e2e-rows: an aggregate FILTER inside a function argument counts the filtered rows', async () => {
		const adapter = await getTestAdapter();
		const report = plan(
			{
				type: 'select',
				from: 'posts',
				select: {
					type: 'expressions',
					columns: [
						{
							kind: 'function',
							name: 'coalesce',
							args: [
								issueValue(
									{
										kind: 'aggregate',
										function: 'count',
										field: '*',
										filter: eq('score', 1),
									},
									NQL_EXPRESSION_IDENTITY,
								),
								0,
							],
							as: 'n',
						},
					],
				},
			} as QueryIntent,
			roots.model,
		);
		const compiled = adapter.compile(report, {
			model: roots.model,
			schemaName: SCHEMA_5C,
		});
		expect(compiled.sql).toBe(
			`SELECT COALESCE(count(*) FILTER (WHERE posts.score = $1), $2) AS n FROM ${SCHEMA_5C}.posts`,
		);
		expect(compiled.parameters).toEqual([1, 0]);
		const rows = (
			await (await getTestPool()).query(compiled.sql, [...compiled.parameters])
		).rows;
		expect(rows).toEqual([{ n: '1' }]);
	});
});

// ---------------------------------------------------------------------------
// Default filters under CTE scopes (#1153): rows on PostgreSQL.
//
// entries 1 and 2 differ only in their owner: user 1 is kept by the filter,
// user 2 is soft-deleted. A body that reaches the owner returns entry 1 under
// the filter and both entries after an opt-out.
// ---------------------------------------------------------------------------
describe('default filters under a CTE scope select the filtered rows (#1153)', () => {
	const SCOPED = 'default_filter_cte_scopes_e2e';
	const scopedTables = {
		users: {
			id: { type: 'integer', primaryKey: true },
			parentId: ref('users', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
			deletedAt: { type: 'timestamp', nullable: true },
		},
		groups: {
			id: { type: 'integer', primaryKey: true },
			ownerId: ref('users', { as: 'owner' }),
		},
		entries: {
			id: { type: 'integer', primaryKey: true },
			parentId: ref('entries', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
			groupId: ref('groups', { as: 'group' }),
			userId: ref('users', { as: 'owner' }),
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
			deletedAt: { type: 'timestamp', nullable: true },
		},
		categories: { id: { type: 'integer', primaryKey: true } },
		staging: { id: { type: 'integer', primaryKey: true } },
		chain: { id: { type: 'integer', primaryKey: true } },
		userProfiles: { id: { type: 'integer', primaryKey: true } },
		// No table of this name exists: only a CTE provides its rows.
		badges: {
			id: { type: 'integer', primaryKey: true },
			userId: ref('users', { as: 'holder', inverse: 'badge', unique: true }),
		},
	} as const;
	const scoped = schema(scopedTables, undefined, {
		defaultFilters: { users: isNull('deletedAt') },
	});
	// S1 and S3 filter `posts` only: their bodies scan `users` unfiltered.
	const postsFiltered = schema(scopedTables, undefined, {
		defaultFilters: { posts: isNull('deletedAt') },
	});

	beforeAll(async () => {
		await dropSchema(SCOPED);
		await createSchema(SCOPED);
		await execInSchema(
			SCOPED,
			`CREATE TABLE users (id integer PRIMARY KEY, parent_id integer, deleted_at timestamp);
 CREATE TABLE groups (id integer PRIMARY KEY, owner_id integer REFERENCES users(id));
 CREATE TABLE entries (id integer PRIMARY KEY, parent_id integer, group_id integer REFERENCES groups(id), user_id integer REFERENCES users(id));
 CREATE TABLE posts (id integer PRIMARY KEY, author_id integer REFERENCES users(id), deleted_at timestamp);
 CREATE TABLE categories (id integer PRIMARY KEY);
 CREATE TABLE staging (id integer PRIMARY KEY);
 CREATE TABLE chain (id integer PRIMARY KEY);
 CREATE TABLE user_profiles (id integer PRIMARY KEY);
 INSERT INTO users (id, deleted_at) VALUES (1,NULL),(2,'2026-01-01');
 INSERT INTO groups VALUES (1,1),(2,2);
 INSERT INTO entries (id, group_id, user_id) VALUES (1,1,1),(2,2,2);
 INSERT INTO posts VALUES (10,1,NULL),(11,2,'2026-01-01');
 INSERT INTO categories VALUES (1);
 INSERT INTO staging VALUES (2);
 INSERT INTO user_profiles VALUES (1);`,
		);
	});
	afterAll(async () => {
		await dropSchema(SCOPED);
	});

	type Orm = Awaited<ReturnType<typeof scopedOrm>>;
	async function scopedOrm(model = scoped) {
		return createOrm({
			schema: model,
			adapter: await getTestAdapter(),
		}).withSchema(SCOPED);
	}
	const ids = (rows: readonly unknown[]) =>
		rows.map((row) => (row as { id: number }).id).sort((a, b) => a - b);

	// The four missed-read shapes, as a condition over an `entries` (or, for
	// S1, a `users`) body. Each is true for the row whose owner (or author) the
	// filter keeps, and for both rows without the filter.
	type Shape = {
		readonly name: string;
		readonly model: typeof scoped;
		/** The ids the outer rows are drawn from. */
		readonly bodyTable: 'entries' | 'users';
		readonly condition: (o: Orm) => WhereIntent;
	};
	const shapes: readonly Shape[] = [
		{
			name: 'B1 range-qualified path',
			model: scoped,
			bodyTable: 'entries',
			condition: () => gt('entries.group.owner.id', 0),
		},
		{
			name: 'B2 exists() include-map key',
			model: scoped,
			bodyTable: 'entries',
			condition: () =>
				exists('group', { include: { owner: { join: 'inner' } } }),
		},
		{
			name: 'C1 exists() on a relation',
			model: scoped,
			bodyTable: 'entries',
			condition: () => exists('owner'),
		},
		{
			name: 'S1 some() over an enclosing range',
			model: postsFiltered,
			bodyTable: 'users',
			condition: (o) =>
				existsSubquery(
					new SubqueryExpression({
						type: 'select',
						from: 'categories',
						where: some(
							/* Keep the runtime relation path in this test. */ Reflect.get(
								o.tables.users,
								'posts',
							),
							(p) => gt(p.id!, 0),
						),
					}),
				),
		},
	];
	const body = (shape: Shape, o: Orm) =>
		subquery(shape.bodyTable).select('id').where(shape.condition(o));

	// One entry form per site of #1153: how the body is placed under a CTE.
	type Form = {
		readonly name: string;
		readonly run: (o: Orm, shape: Shape) => Promise<readonly unknown[]>;
		/** What the kept and the excluded witness become in the result. */
		readonly ids: (id: number) => number;
	};
	const underCte = (cte: string) => (o: Orm, shape: Shape) =>
		o
			.withCte(cte)
			.fromUnnest({ id: [1, 2] }, { id: 'int4' })
			.query(
				o
					.select(cte as never)
					.columns(['id'])
					.where(inSubquery('id', body(shape, o))),
			)
			.all();
	// The step emits `id + 10` for the rows of the anchor that the body keeps:
	// its rows are apart from the anchor's, and `id < 10` ends the recursion.
	const inStep = (cte: string) => async (o: Orm, shape: Shape) =>
		(
			await o
				.recursive(cte, {
					base: o
						.select(shape.bodyTable)
						.columns(['id'])
						.withoutDefaultFilters(),
					step: o
						.select(cte as never)
						.columns([op('+', exprRef('id'), literal(10)).as('id')])
						.where(and(lt('id', 10), inSubquery('id', body(shape, o)))),
				})
				.all()
		).filter((row) => (row as { id: number }).id >= 10);
	const forms: readonly Form[] = [
		{ name: 'W1 withCte over a new name', run: underCte('w'), ids: (id) => id },
		{
			name: 'W2 withCte named like a model table',
			run: underCte('staging'),
			ids: (id) => id,
		},
		{
			name: 'R raw CTE outer query',
			run: (o, shape) =>
				o
					.recursive('w', {
						base: o
							.select(shape.bodyTable)
							.columns(['id'])
							.withoutDefaultFilters(),
						step: o
							.select('w' as never)
							.columns(['id'])
							.where(lt('id', 0)),
					})
					.where(inSubquery('id', body(shape, o)))
					.all(),
			ids: (id) => id,
		},
		{
			name: 'P1 raw CTE step over a new name',
			run: inStep('w'),
			ids: (id) => id + 10,
		},
		{
			name: 'P2 raw CTE step named like a model table',
			run: inStep('chain'),
			ids: (id) => id + 10,
		},
	];

	describe.each(forms)('$name', (form) => {
		it.each(shapes)(
			'$name: the excluded row is absent, and present after an opt-out',
			async (shape) => {
				const filtered = await scopedOrm(shape.model);
				expect(ids(await form.run(filtered, shape))).toEqual([form.ids(1)]);
				const off = filtered.withoutDefaultFilters() as Orm;
				expect(ids(await form.run(off, shape))).toEqual([
					form.ids(1),
					form.ids(2),
				]);
			},
		);
		it('S3 a vacuous every(): the same rows with the filter and after an opt-out', async () => {
			const vacuous: Shape = {
				name: 'S3',
				model: postsFiltered,
				bodyTable: 'users',
				condition: (o) =>
					every(
						/* Keep the runtime relation path in this test. */ Reflect.get(
							o.tables.users,
							'posts',
						),
						() => and(),
					),
			};
			const filtered = await scopedOrm(postsFiltered);
			const expected = [form.ids(1), form.ids(2)];
			expect(ids(await form.run(filtered, vacuous))).toEqual(expected);
			expect(
				ids(await form.run(filtered.withoutDefaultFilters() as Orm, vacuous)),
			).toEqual(expected);
		});
	});

	describe('ST recursive start.where (already planned: protects it)', () => {
		const walk = async (shape: Shape, filtered: boolean) => {
			const adapter = await getTestAdapter();
			const o = await scopedOrm(shape.model);
			const intent: RecursiveIntent = {
				type: 'recursive',
				cteName: 'walk',
				start: {
					from: shape.bodyTable,
					nodeIdExpr: { kind: 'column', name: 'id' },
					where: shape.condition(o),
				},
				traversal: {
					kind: 'adjacency',
					nodeTable: shape.bodyTable,
					nodeId: 'id',
					parentId: 'parentId',
					direction: 'descendants',
				},
				maxDepth: 2,
			};
			const compiled = adapter.compileRecursive<{ id: number }>(
				planRecursive(
					intent,
					shape.model.model,
					filtered ? { defaultFilters: shape.model.defaultFilters } : {},
				),
				shape.model.model,
				{ schemaName: SCOPED },
			);
			return ids(await adapter.execute(compiled));
		};
		it.each(shapes)('$name', async (shape) => {
			expect(await walk(shape, true)).toEqual([1]);
			expect(await walk(shape, false)).toEqual([1, 2]);
		});
	});

	describe('a CTE that shadows a filtered table is read as the CTE', () => {
		// The CTE provides user 2, which the model filter on `users` excludes.
		const shadow = (o: Orm, bodyOf: (o: Orm) => ReturnType<Orm['select']>) =>
			o
				.withCte('users')
				.fromUnnest({ id: [2] }, { id: 'int4' })
				.query(bodyOf(o))
				.all();
		it('K1 a qualifier naming the CTE, under withCte and in a raw CTE outer query', async () => {
			const o = await scopedOrm();
			const qualified = eq(
				'id',
				subquery('users').where(eq('users.id', 2)).max('id'),
			);
			expect(
				ids(
					await shadow(o, (x) =>
						x.select('users').columns(['id']).where(qualified),
					),
				),
			).toEqual([2]);
			expect(
				ids(
					await o
						.recursive('users', {
							base: o.select('staging').columns(['id']),
							step: o.select('users').columns(['id']).where(lt('id', 0)),
						})
						.where(qualified)
						.all(),
				),
			).toEqual([2]);
		});
		it('S2 a relation hop whose target the CTE shadows', async () => {
			const o = await scopedOrm();
			// Post 11's author is user 2: read from the CTE, it is found.
			expect(
				ids(
					await shadow(o, (x) =>
						x
							.select('users')
							.columns(['id'])
							.where(
								existsSubquery(
									new SubqueryExpression({
										type: 'select',
										from: 'posts',
										where: eq('author.id', 2),
									}),
								),
							),
					),
				),
			).toEqual([2]);
			// The same hop in the outer query of a raw CTE named `users`, whose
			// only row is staging's id 2.
			expect(
				ids(
					await o
						.recursive('users', {
							base: o.select('staging').columns(['id']),
							step: o.select('users').columns(['id']).where(lt('id', 0)),
						})
						.where(
							existsSubquery(
								new SubqueryExpression({
									type: 'select',
									from: 'posts',
									where: eq('author.id', 2),
								}),
							),
						)
						.all(),
				),
			).toEqual([2]);
		});
		it('a lateral include whose target the CTE shadows', async () => {
			const o = await scopedOrm();
			// Group 2's owner is user 2: the CTE holds it, the filtered table
			// does not. Group 1's owner is in the table alone.
			expect(
				await shadow(o, (x) =>
					x
						.select('groups')
						.columns(['id'])
						.include('owner')
						.orderBy('id')
						.withPlanOptions({ defaultIncludeStrategy: 'lateral' }),
				),
			).toEqual([
				{ id: 1, owner: null },
				{ id: 2, owner: { id: 2 } },
			]);
		});
		it.each(['lateral', 'join'] as const)(
			'a %s include keeps the rows of a CTE whose key is null or absent',
			async (strategy) => {
				const o = await scopedOrm(postsFiltered);
				const body = o
					.select('users')
					.columns(['id'])
					.include('badge')
					.orderBy('id')
					.withPlanOptions({ defaultIncludeStrategy: strategy });
				expect(
					await o
						.withCte('badges')
						.fromUnnest(
							{ id: [null], userId: [1] },
							{ id: 'int4', userId: 'int4' },
						)
						.query(body)
						.all(),
				).toEqual([
					{ id: 1, badge: { id: null, userId: 1 } },
					{ id: 2, badge: null },
				]);
				expect(
					await o
						.withCte('badges')
						.fromUnnest({ userId: [1] }, { userId: 'int4' })
						.query(body)
						.all(),
				).toEqual([
					{ id: 1, badge: { userId: 1 } },
					{ id: 2, badge: null },
				]);
			},
		);
		it('a join include keeps a CTE row whose only selected column is null', async () => {
			const o = await scopedOrm(postsFiltered);
			expect(
				await o
					.withCte('badges')
					.fromUnnest(
						{ id: [null], userId: [1] },
						{ id: 'int4', userId: 'int4' },
					)
					.query(
						o
							.select('users')
							.columns(['id'])
							.include('badge', {
								join: 'left',
								select: { type: 'fields', fields: ['id'] },
							})
							.orderBy('id'),
					)
					.all(),
			).toEqual([
				{ id: 1, badge: { id: null } },
				{ id: 2, badge: null },
			]);
		});
		it('an ORM-issued body in an include filter reads the CTE (#1182)', async () => {
			const o = await scopedOrm();
			// Group 2's owner is user 2: the CTE holds it, the filtered table
			// does not. The include filter is a WHERE of the query, so entry 1,
			// whose group's owner the CTE lacks, is absent.
			const rows = await o
				.withCte('users')
				.fromUnnest({ id: [2] }, { id: 'int4' })
				.query(
					o
						.select('entries')
						.columns(['id'])
						.include('group', {
							join: 'left',
							where: inSubquery('ownerId', o.select('users').columns(['id'])),
						}),
				)
				.all();
			expect(ids(rows)).toEqual([2]);
		});
		it('returns the same CTE rows with a neutral query hook', async () => {
			const read = (o: Orm) =>
				o
					.withCte('users')
					.fromUnnest({ id: [2] }, { id: 'int4' })
					.query(
						o
							.select('entries')
							.columns(['id'])
							.include('group', { join: 'left' }),
					)
					.all();
			const calls: string[] = [];
			const hooked = createOrm({
				schema: scoped,
				adapter: await getTestAdapter(),
				hooks: createHookManager()
					.beforeQuery((ctx) => {
						calls.push('before');
						return ctx;
					})
					.afterQuery((_ctx, rows) => {
						calls.push('after');
						return rows;
					}),
			}).withSchema(SCOPED);
			// The read has no ORDER BY: compare the rows by id.
			const byId = (rows: readonly unknown[]) =>
				[...rows].sort(
					(a, b) => (a as { id: number }).id - (b as { id: number }).id,
				);
			const rows = byId(await read(hooked));
			// The neutral hooks ran around the read.
			expect(calls).toEqual(['before', 'after']);
			expect(rows).toEqual(byId(await read(await scopedOrm())));
			expect(rows).toEqual([
				{ id: 1, group: { id: 1, ownerId: 1 } },
				{ id: 2, group: { id: 2, ownerId: 2 } },
			]);
		});
	});

	it('reads the schema-qualified table past a CTE named like its physical name (#1184)', async () => {
		const o = await scopedOrm();
		// The CTE `user_profiles` holds id 7; the table holds id 1.
		const rows = await o
			.withCte('user_profiles')
			.fromUnnest({ id: [7] }, { id: 'int4' })
			.query(
				o
					.select('entries')
					.columns(['id'])
					.where(inSubquery('id', subquery('userProfiles').select('id'))),
			)
			.all();
		expect(ids(rows)).toEqual([1]);
	});
});

describe('a query body CTE (#1190) returns the filtered rows', () => {
	const CTE_SCHEMA = 'query_body_cte_e2e';
	const model = schema(
		{
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				score: 'integer',
				authorId: ref('users', { as: 'author' }),
			},
		},
		undefined,
		{ defaultFilters: { posts: eq('score', 0) } },
	);

	beforeAll(async () => {
		await dropSchema(CTE_SCHEMA);
		await createSchema(CTE_SCHEMA);
		await execInSchema(
			CTE_SCHEMA,
			`CREATE TABLE users (id integer PRIMARY KEY);
 CREATE TABLE posts (id integer PRIMARY KEY, score integer, author_id integer REFERENCES users(id));
 INSERT INTO users VALUES (1),(2),(3);
 INSERT INTO posts VALUES (1,0,1),(2,0,1),(3,9,3),(4,0,2),(5,0,1),(6,0,2),(7,0,3);`,
		);
	});
	afterAll(async () => {
		await dropSchema(CTE_SCHEMA);
	});

	it('deduplicates the first five visible posts and counts them', async () => {
		const filtered = createOrm({
			schema: model,
			adapter: await getTestAdapter(),
		}).withSchema(CTE_SCHEMA);
		const statement = (o: typeof filtered) =>
			o
				.withCte('raw')
				.as(
					o.select('posts').columns(['id', 'authorId']).orderBy('id').limit(5),
				)
				.withCte('deduped')
				.as((db) =>
					db.select('raw').columns(['authorId']).distinctOn('authorId'),
				)
				.query((db) =>
					db
						.select('deduped')
						.columns(['authorId', subquery('raw').count().asExpr('n')]),
				)
				.all();
		const sorted = (rows: readonly unknown[]) =>
			[...(rows as { authorId: number; n: string }[])].sort(
				(a, b) => a.authorId - b.authorId,
			);
		// Visible posts by id: 1, 2, 4, 5, 6 (post 3 is filtered, post 7 is past
		// the limit), written by users 1 and 2.
		expect(sorted(await statement(filtered))).toEqual([
			{ authorId: 1, n: 5n },
			{ authorId: 2, n: 5n },
		]);
		// Unfiltered, the first five posts are 1 to 5, written by users 1, 2, 3.
		expect(
			sorted(
				await statement(filtered.withoutDefaultFilters() as typeof filtered),
			),
		).toEqual([
			{ authorId: 1, n: 5n },
			{ authorId: 2, n: 5n },
			{ authorId: 3, n: 5n },
		]);
	});
});
