/**
 * Composed statements on a real database (ADR 0012): a set operation keeps
 * its grouping, and an orm.recursive depth guard cuts the walk where it says.
 */
import { readFile } from 'node:fs/promises';
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
} from '@dbsp/adapter-pgsql';
import {
	and,
	any,
	batchValues,
	caseWhen,
	cast,
	col,
	createHookManager,
	createOrm,
	ExpressionRef,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	gte,
	inSubquery,
	isNull,
	literal,
	lt,
	lte,
	not,
	op,
	or,
	outerRef,
	param,
	planRecursive,
	type QueryHookContext,
	rangeOverlaps,
	ref,
	SubqueryExpression,
	schema,
	star,
	subquery,
	type WhereIntent,
} from '@dbsp/core';
import { compile as compileNql } from '@dbsp/nql';
import type {
	CompiledNqlQuery,
	CteQueryIntent,
	QueryIntent,
} from '@dbsp/types';
import { issueValue, PARAM_INTENT_IDENTITY } from '@dbsp/types/internal';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SQLITE_CAPABILITIES } from '../../packages/core/src/dialects/index.js';
import { createMockAdapter } from '../../packages/core/src/dx/test-utils.js';
import {
	closeTestDb,
	createSchema,
	dropSchema,
	execInSchema,
	getTestAdapter,
	getTestPool,
} from './testkit/index.js';

const SCHEMA = 'one_ast_composition_e2e';

const compositionSchema = schema({
	a_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	b_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	c_values: { id: { type: 'integer', primaryKey: true }, v: 'integer' },
	nodes: {
		id: { type: 'integer', primaryKey: true },
		parentId: { type: 'integer', nullable: true },
	},
} as const);

const nodeRelations = schema({
	nodes: {
		id: { type: 'integer', primaryKey: true },
		parentId: ref('nodes', {
			nullable: true,
			roles: { parent: 'parent', children: 'children' },
		}),
	},
});

describe('compiler choices for ordinary relation reads', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const model = schema({
		users: { id },
		posts: {
			id,
			authorId: ref('users', { unique: true, as: 'author', inverse: 'posts' }),
		},
		comments: {
			id,
			postId: ref('posts', { unique: true, as: 'post', inverse: 'comments' }),
		},
		notes: { id: 'integer', authorId: 'integer' },
		incoming: { id: 'integer' },
	});
	let client: PoolClient;
	beforeAll(async () => {
		client = await (await getTestPool()).connect();
		await client.query(`BEGIN;
			CREATE TEMP TABLE users (id integer primary key);
			CREATE TEMP TABLE posts (id integer primary key, "authorId" integer);
			CREATE TEMP TABLE comments (id integer primary key, "postId" integer);
			CREATE TEMP TABLE notes (id integer, author_id integer);
			CREATE TEMP TABLE incoming (id integer);
			INSERT INTO users VALUES (1), (2);
			INSERT INTO posts VALUES (10, 1), (11, 2);
			INSERT INTO comments VALUES (20, 10);
			INSERT INTO notes VALUES (30, 2);`);
	});
	afterAll(async () => {
		if (client) {
			try {
				await client.query('ROLLBACK');
			} finally {
				client.release();
			}
		}
	});

	const adapter = () =>
		createPgAdapter(client, { borrowedClient: true, schemaName: 'pg_temp' });
	const preferJoin = (pg: ReturnType<typeof adapter>) =>
		vi
			.spyOn(pg, 'resolveIncludeStrategy')
			.mockImplementation(({ requested }) => ({
				strategy: requested?.strategy ?? 'join',
				reason: requested?.reason ?? 'compiler preference',
				alternatives: ['json_agg', 'lateral', 'join'],
			}));
	const jsonAuthor = `SELECT posts.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.users AS __t__ WHERE __t__.id = posts."authorId"), '[]'::json) AS author_json FROM pg_temp.posts WHERE posts.id = $1`;
	const joinAuthor =
		'SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id WHERE posts.id = $1';
	const authoredRow = [{ id: 10, authorId: 1, author: { id: 1 } }];

	it('keeps the root when an automatically joined author is filtered out', async () => {
		const pg = adapter();
		const answer = preferJoin(pg);
		const orm = createOrm({
			schema: schema(model.definition, undefined, {
				defaultFilters: { users: eq('id', 2) },
			}),
			adapter: pg,
		});
		const query = orm
			.select('posts')
			.include('author', {
				select: { type: 'fields', fields: ['id'] },
			})
			.orderBy('id');
		const dump = query.dump();
		expect([dump.sql, dump.params]).toEqual([
			'SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts LEFT JOIN pg_temp.users AS author ON posts."authorId" = author.id AND author.id = $1 ORDER BY posts.id ASC',
			[2],
		]);
		expect(answer).toHaveBeenCalledTimes(1);
		expect(answer.mock.calls[0]?.[0]).toMatchObject({
			relation: {
				source: 'posts',
				target: 'users',
				type: 'belongsTo',
				cardinality: 'one',
				foreignKey: 'authorId',
				targetKey: ['id'],
			},
			include: {
				relation: 'author',
				select: { type: 'fields', fields: ['id'] },
			},
			output: 'nested',
			defaultFilter: {
				kind: 'comparison',
				field: 'id',
				operator: 'eq',
				value: 2,
			},
		});
		expect(await query.all()).toEqual([
			{ id: 10, authorId: 1, author: null },
			{ id: 11, authorId: 2, author: { id: 2 } },
		]);
		const imposed = query.withPlanOptions({ defaultIncludeStrategy: 'join' });
		const authored = imposed.dump();
		expect([authored.sql, authored.params]).toEqual([
			'SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id AND author.id = $1 ORDER BY posts.id ASC',
			[2],
		]);
		expect(await imposed.all()).toEqual([
			{ id: 11, authorId: 2, author: { id: 2 } },
		]);

		answer.mockClear();
		answer.mockImplementation(({ hasPerParentLimit }) => ({
			strategy: hasPerParentLimit ? 'json_agg' : 'join',
			reason: 'limited read',
			alternatives: [],
		}));
		const limited = orm
			.select('posts')
			.include('author', {
				select: { type: 'fields', fields: ['id'] },
				include: [
					{
						relation: 'posts',
						limit: 1,
						orderBy: [{ field: 'id', direction: 'desc' }],
						select: { type: 'fields', fields: ['id'] },
					},
				],
			})
			.orderBy('id');
		const limitedDump = limited.dump();
		expect([limitedDump.sql, limitedDump.params]).toEqual([
			`SELECT posts.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) || jsonb_build_object('posts', COALESCE((SELECT json_agg(__lim.__row ORDER BY __lim.__key0 DESC) FROM (SELECT jsonb_build_object('id', __t1__.id) AS __row, __t1__.id AS __key0 FROM pg_temp.posts AS __t1__ WHERE __t1__."authorId" = __t__.id ORDER BY __t1__.id DESC LIMIT 1) AS __lim), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.users AS __t__ WHERE __t__.id = posts."authorId" AND __t__.id = $1), '[]'::json) AS author_json FROM pg_temp.posts ORDER BY posts.id ASC`,
			[2],
		]);
		expect(
			answer.mock.calls.map(([request]) => ({
				path: request.relationPath,
				limited: request.hasPerParentLimit,
				limit: request.include.limit,
				orderBy: request.include.orderBy,
			})),
		).toEqual([
			{ path: 'author', limited: true, limit: undefined, orderBy: undefined },
			{
				path: 'author.posts',
				limited: true,
				limit: 1,
				orderBy: [{ field: 'id', direction: 'desc' }],
			},
		]);
		expect(await limited.all()).toEqual([
			{ id: 10, authorId: 1, author: null },
			{ id: 11, authorId: 2, author: { id: 2, posts: { id: 11 } } },
		]);
	});

	it('preserves filtered roots under an override that leaves the strategy free', async () => {
		const filtered = schema(model.definition, undefined, {
			defaultFilters: { users: eq('id', 2) },
		});
		const select = (pg: ReturnType<typeof adapter>) =>
			createOrm({ schema: filtered, adapter: pg })
				.select('posts')
				.include('author', { select: { type: 'fields', fields: ['id'] } })
				.orderBy('id');
		const stock = adapter();
		const imposed = select(stock).withPlanOptions({
			dialectCapabilities: {
				...stock.dialectCapabilities,
				supportsJsonAgg: false,
			},
		});
		const authored = imposed.dump();
		expect([authored.sql, authored.params]).toEqual([
			'SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id AND author.id = $1 ORDER BY posts.id ASC',
			[2],
		]);
		expect(await imposed.all()).toEqual([
			{ id: 11, authorId: 2, author: { id: 2 } },
		]);

		const pg = adapter();
		preferJoin(pg);
		const query = select(pg).withPlanOptions({
			dialectCapabilities: { ...pg.dialectCapabilities },
		});
		expect(await query.all()).toEqual([
			{ id: 10, authorId: 1, author: null },
			{ id: 11, authorId: 2, author: { id: 2 } },
		]);
		const free = query.dump();
		expect([free.sql, free.params]).toEqual([
			'SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts LEFT JOIN pg_temp.users AS author ON posts."authorId" = author.id AND author.id = $1 ORDER BY posts.id ASC',
			[2],
		]);
	});

	it('explains the LEFT JOIN cascade when a required target has a default filter', async () => {
		const pg = adapter();
		preferJoin(pg);
		const orm = createOrm({
			schema: schema(model.definition, undefined, {
				defaultFilters: { posts: eq('id', 11) },
			}),
			adapter: pg,
		});
		const query = orm.select('comments').include('post.author').orderBy('id');
		const dump = query.dump();
		expect([dump.sql, dump.params]).toEqual([
			'SELECT comments.*, post.id AS "post.id", post."authorId" AS "post.authorId", post.id AS __dbsp_presence_post, author.id AS "post.author.id", author.id AS "__dbsp_presence_post.author" FROM pg_temp.comments LEFT JOIN pg_temp.posts AS post ON comments."postId" = post.id AND post.id = $1 LEFT JOIN pg_temp.users AS author ON post."authorId" = author.id ORDER BY comments.id ASC',
			[11],
		]);
		expect(await query.all()).toEqual([{ id: 20, postId: 10, post: null }]);
		expect(
			dump.plan?.decisions
				.filter((decision) => decision.type === 'join-type')
				.map((decision) => decision.reasoning),
		).toEqual([
			'Relation comments.post has a default filter - using LEFT JOIN to preserve parent rows without matches',
			'Relation posts.author inherits a LEFT JOIN from a default-filtered ancestor to preserve parent rows without matches',
		]);
	});

	it('keeps inherited flat output through three includes', async () => {
		const pg = adapter();
		const answer = vi
			.spyOn(pg, 'resolveIncludeStrategy')
			.mockImplementation(({ output }) => ({
				strategy: output === 'flat' ? 'join' : 'json_agg',
				reason: 'requested output',
				alternatives: [],
			}));
		const query: QueryIntent = {
			type: 'select',
			from: 'users',
			orderBy: [{ field: 'id', direction: 'asc' }],
			include: [
				{
					relation: 'posts',
					strategy: 'flat',
					include: [{ relation: 'comments', include: [{ relation: 'post' }] }],
				},
			],
		};
		const read = pg.compile({ query }, { model: model.model });
		expect([read.sql, read.parameters]).toEqual([
			'SELECT users.*, posts.id AS "posts.id", comments.id AS "posts.comments.id", post.id AS "posts.comments.post.id" FROM pg_temp.users LEFT JOIN pg_temp.posts AS posts ON users.id = posts."authorId" LEFT JOIN pg_temp.comments AS comments ON posts.id = comments."postId" LEFT JOIN pg_temp.posts AS post ON comments."postId" = post.id ORDER BY users.id ASC',
			[],
		]);
		expect((await client.query(read.sql)).rows).toEqual([
			{
				id: 1,
				'posts.id': 10,
				'posts.comments.id': 20,
				'posts.comments.post.id': 10,
			},
			{
				id: 2,
				'posts.id': 11,
				'posts.comments.id': null,
				'posts.comments.post.id': null,
			},
		]);
		expect(
			answer.mock.calls.map(([request]) => [
				request.output,
				request.parent?.output,
			]),
		).toEqual([
			['flat', undefined],
			['flat', 'flat'],
			['flat', 'flat'],
		]);
	});

	it('uses the strategy in an ordinary NQL plan, dump and execution', async () => {
		const pg = adapter();
		const answer = preferJoin(pg);
		const orm = createOrm({ schema: model, adapter: pg });
		const query = orm.nql`posts | select *, author.* | order by id`;
		expect(
			query.plan().decisions.find((entry) => entry.type === 'include-strategy')
				?.choice,
		).toBe('join');
		const dump = query.dump();
		expect([dump.sql, dump.params]).toEqual([
			'SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id ORDER BY posts.id ASC',
			[],
		]);
		expect(await query.all()).toEqual([
			{ id: 10, authorId: 1, author: { id: 1 } },
			{ id: 11, authorId: 2, author: { id: 2 } },
		]);
		expect(answer.mock.calls.map(([request]) => request.relationPath)).toEqual([
			'author',
			'author',
			'author',
		]);
	});

	it('uses the strategy once per nested include in a dump and a hooked read', async () => {
		const pg = adapter();
		const answer = preferJoin(pg);
		const observed = vi.fn();
		const orm = createOrm({
			schema: model,
			adapter: pg,
			hooks: createHookManager().afterQuery(({ sql, parameters }) =>
				observed(sql, parameters),
			),
		});
		const query = orm.select('users').include('posts.comments').orderBy('id');
		const expectedSql =
			'SELECT users.*, posts.id AS "posts.id", posts."authorId" AS "posts.authorId", posts.id AS __dbsp_presence_posts, comments.id AS "posts.comments.id", comments."postId" AS "posts.comments.postId", comments.id AS "__dbsp_presence_posts.comments" FROM pg_temp.users LEFT JOIN pg_temp.posts AS posts ON users.id = posts."authorId" LEFT JOIN pg_temp.comments AS comments ON posts.id = comments."postId" ORDER BY users.id ASC';
		const expectedRequests = [
			['include[0]', 'posts', undefined],
			[
				'include[0].include[0]',
				'posts.comments',
				{ strategy: 'join', output: 'nested' },
			],
		];
		const requests = () =>
			answer.mock.calls.map(([request]) => [
				request.intentPath,
				request.relationPath,
				request.parent,
			]);
		const dump = query.dump();
		expect([dump.sql, dump.params]).toEqual([expectedSql, []]);
		expect(
			dump.plan?.decisions.filter((entry) => entry.type === 'include-strategy'),
		).toEqual([
			{
				id: 'includestrategy-001',
				type: 'include-strategy',
				choice: 'join',
				reasoning:
					'Relation users.posts (hasOne, cardinality: one) - using join selected by compiler preference',
				alternatives: [],
				context: { intentPath: 'include[0]', nodeId: 'include[0]' },
			},
			{
				id: 'includestrategy-002',
				type: 'include-strategy',
				choice: 'join',
				reasoning:
					'Relation posts.comments (hasOne, cardinality: one) - using join selected by compiler preference',
				alternatives: [],
				context: {
					intentPath: 'include[0].include[0]',
					nodeId: 'include[0].include[0]',
				},
			},
		]);
		expect(requests()).toEqual(expectedRequests);
		answer.mockClear();
		expect(await query.all()).toEqual([
			{
				id: 1,
				posts: { id: 10, authorId: 1, comments: { id: 20, postId: 10 } },
			},
			{ id: 2, posts: { id: 11, authorId: 2, comments: null } },
		]);
		expect(observed.mock.calls).toEqual([[expectedSql, []]]);
		expect(requests()).toEqual(expectedRequests);
	});

	it('reuses a supplied plan and asks the receiving compiler in a CTE scope', async () => {
		const issuer = adapter();
		const issuingOrm = createOrm({ schema: model, adapter: issuer });
		const receiver = adapter();
		const answer = preferJoin(receiver);
		const receivingOrm = createOrm({ schema: model, adapter: receiver });
		const read = issuingOrm
			.select('posts')
			.include('author')
			.where(eq('id', 10));
		const plan = read.plan();
		const stored = receiver.compile(plan, { model: model.model });
		expect([stored.sql, stored.parameters]).toEqual([jsonAuthor, [10]]);
		expect(answer).not.toHaveBeenCalled();
		const dialectCapabilities = {
			...issuer.dialectCapabilities,
			supportsJsonAgg: false,
		};
		expect(() =>
			receiver.compile(plan, { model: model.model, dialectCapabilities }),
		).toThrow(
			new Error(
				'JSON aggregation for relation includes not supported by this adapter',
			),
		);
		expect(answer).not.toHaveBeenCalled();
		expect(await read.all()).toEqual(authoredRow);

		const cte = receivingOrm
			.withCte('ids')
			.fromUnnest({ id: [10] }, { id: 'int4' })
			.query(read);
		const expectedSql =
			'WITH ids AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id WHERE posts.id = $2';
		const dump = cte.dump();
		expect([dump.sql, dump.params]).toEqual([expectedSql, [[10], 10]]);
		expect(answer).toHaveBeenCalledTimes(1);
		answer.mockClear();
		expect(await cte.execute()).toEqual(authoredRow);
		expect(answer).toHaveBeenCalledTimes(1);

		const override = read.withPlanOptions({ dialectCapabilities });
		const overridden = override.dump();
		expect([overridden.sql, overridden.params]).toEqual([joinAuthor, [10]]);
		expect(await override.all()).toEqual(authoredRow);

		if (!plan.intent) throw new Error('Expected the authored read');
		answer.mockClear();
		const direct = receiver.compile(
			{ query: plan.intent },
			{ model: model.model },
		);
		expect([direct.sql, direct.parameters]).toEqual([joinAuthor, [10]]);
		const directWithOverride = receiver.compile(
			{ query: plan.intent },
			{ model: model.model, dialectCapabilities },
		);
		expect([directWithOverride.sql, directWithOverride.parameters]).toEqual([
			joinAuthor,
			[10],
		]);
		expect(answer.mock.calls.map(([, override]) => override)).toEqual([
			undefined,
			dialectCapabilities,
		]);
	});

	it('asks for strategies in flat set operands and a write source compiled from an intent', async () => {
		const pg = adapter();
		const answer = preferJoin(pg);
		answer.mockReturnValueOnce({
			strategy: 'lateral',
			reason: 'compiler preference',
			alternatives: [],
		});
		const flat = (id: number): QueryIntent => ({
			type: 'select',
			from: 'posts',
			select: { type: 'fields', fields: ['id', 'authorId'] },
			include: [{ relation: 'author', strategy: 'flat' }],
			where: eq('id', id),
		});
		const set = pg.compileSetOperation(
			{
				kind: 'setOperation',
				op: 'union',
				all: true,
				left: flat(10),
				right: flat(11),
				orderBy: [{ field: 'id', direction: 'asc' }],
			},
			model.model,
		);
		expect([set.sql, set.parameters]).toEqual([
			'SELECT posts.id, posts."authorId", users_lat_0.id AS "author.id" FROM pg_temp.posts LEFT JOIN LATERAL (SELECT users_inner_0.id FROM pg_temp.users AS users_inner_0 WHERE users_inner_0.id = posts."authorId") AS users_lat_0 ON true WHERE posts.id = $1 UNION ALL SELECT posts.id, posts."authorId", author.id AS "author.id" FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id WHERE posts.id = $2 ORDER BY id ASC',
			[10, 11],
		]);
		expect((await client.query(set.sql, [...set.parameters])).rows).toEqual([
			{ id: 10, authorId: 1, 'author.id': 1 },
			{ id: 11, authorId: 2, 'author.id': 2 },
		]);
		expect(
			answer.mock.calls.map(([request]) => request.include.strategy),
		).toEqual(['flat', 'flat']);
		answer.mockClear();
		const source: QueryIntent = {
			...flat(10),
			select: { type: 'fields', fields: ['id'] },
			include: [{ relation: 'author' }],
		};
		const write = pg.compileInsertFrom(
			{
				type: 'insert_from',
				table: 'incoming',
				source: 'picked',
				columns: ['id'],
				sourceQuery: source,
			},
			{ model: model.model },
		);
		expect([write.sql, write.parameters]).toEqual([
			'WITH __dbsp_write_source_1 AS (SELECT posts.id, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id WHERE posts.id = $1) INSERT INTO pg_temp.incoming (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
			[10],
		]);
		await client.query(write.sql, [...write.parameters]);
		expect((await client.query('SELECT id FROM incoming')).rows).toEqual([
			{ id: 10 },
		]);
		expect(answer).toHaveBeenCalledTimes(1);
	});

	it('uses the issuing compiler casing in a composed read regardless of the dialect name', async () => {
		const pg = createPgAdapter(client, {
			borrowedClient: true,
			schemaName: 'pg_temp',
			dbCasing: 'snake_case',
		});
		Object.defineProperty(pg, 'dialectCapabilities', {
			value: { ...pg.dialectCapabilities, name: 'another-dialect' },
		});
		const issuer = createOrm({ model: model.model, adapter: pg });
		const receiver = createOrm({ model: model.model, adapter: adapter() });
		const condition = existsSubquery(
			issuer.select('notes').where(eq('authorId', 2)),
		);
		const read = (orm: typeof issuer) =>
			orm.select('users').columns(['id']).where(condition).orderBy('id');
		const query = read(issuer);
		const dump = query.dump();
		expect([dump.sql, dump.params]).toEqual([
			'SELECT users.id FROM pg_temp.users WHERE EXISTS (SELECT 1 FROM pg_temp.notes AS notes_sq WHERE notes_sq.author_id = $1) ORDER BY users.id ASC',
			[2],
		]);
		expect(await query.all()).toEqual([{ id: 1 }, { id: 2 }]);
		expect(() => read(receiver).dump()).toThrow(
			expect.objectContaining({
				name: 'InvalidOperationError',
				message:
					'Invalid query composition: the issued builder adapter casing must match the statement adapter casing',
			}),
		);
	});
});

it('keeps the issuing composite type through an NQL binding (#1441)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TYPE pg_temp.pm_blue AS (n int4, label numeric);
			CREATE TYPE pg_temp.pm_red AS (n int4, label numeric(3,0));
			CREATE TEMP TABLE pm_pair_source (id integer PRIMARY KEY, pair pg_temp.pm_blue);
			CREATE TEMP TABLE pm_widgets (id integer PRIMARY KEY);
			INSERT INTO pm_pair_source VALUES (1, '(7,1.4)'), (2, '(7,1.4)');
			INSERT INTO pm_widgets VALUES (8), (9);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const pairModel = (dbType: string) =>
			schema({
				pm_pair_source: {
					id,
					pair: { type: 'text', dbType, dbTypeKind: 'composite' },
				},
				pm_widgets: { id },
			});
		const blue = pairModel('pg_temp.pm_blue');
		const red = pairModel('pg_temp.pm_red');
		const adapter = createPgAdapter(client, { borrowedClient: true });
		const issuer = createOrm({ schema: blue, adapter });
		const consumer = createOrm({
			schema: red,
			adapter: createPgCompileOnlyAdapter(),
		});
		const { intent } = issuer
			.withCte('pm_bound')
			.as(issuer.select('pm_pair_source').columns(['pair']))
			.query((db) => db.select('pm_bound'))
			.dump();
		const firstCte = intent.ctes[0];
		if (firstCte?.kind !== 'simpleCte')
			throw new Error('Expected a simple source CTE');
		const body = firstCte.query;
		const queryBuilder = consumer
			.select('pm_widgets')
			.columns(['id'])
			.where(
				existsSubquery(
					consumer
						.select('pm_bound' as never)
						.where(eq('pair', param('(7,1.4)'))),
				),
			)
			.orderBy('id');
		const query = (
			queryBuilder as unknown as { buildIntent(): QueryIntent }
		).buildIntent();
		for (const withSchema of [false, true]) {
			const bundle = {
				bindings: new Map([['pm_bound', body]]),
				query,
				...(withSchema && {
					bindingOutputSchemas: new Map([
						[
							'pm_bound',
							{
								columns: ['pair'],
								declaredOutputs: [
									{
										outputKey: 'pair',
										source: {
											kind: 'modelColumn',
											table: 'pm_pair_source',
											column: 'pair',
										},
										shape: { kind: 'scalar', cardinality: 'one' },
									},
								],
							},
						],
					]),
				}),
			};
			const compiled = adapter.compile(bundle as never, { model: red.model });
			expect({
				sql: compiled.sql,
				parameters: compiled.parameters,
			}).toStrictEqual({
				sql: 'WITH pm_bound AS (SELECT pm_pair_source.pair FROM pm_pair_source) SELECT pm_widgets.id FROM pm_widgets WHERE EXISTS (SELECT 1 FROM pm_bound AS pm_bound_sq WHERE pm_bound_sq.pair = CAST($1 AS pg_temp.pm_blue)) ORDER BY pm_widgets.id ASC',
				parameters: ['(7,1.4)'],
			});
			await expect(adapter.execute(compiled)).resolves.toStrictEqual([
				{ id: 8 },
				{ id: 9 },
			]);
		}
	} finally {
		await client.query(
			'DROP TABLE IF EXISTS pg_temp.pm_widgets, pg_temp.pm_pair_source; DROP TYPE IF EXISTS pg_temp.pm_blue, pg_temp.pm_red',
		);
		client.release();
	}
});

it('reads the column types of the model that issued a nested query (#2044)', async () => {
	const client = await (await getTestPool()).connect();
	try {
		await client.query(`
			CREATE TYPE pg_temp.nq_price AS (n int4, amount numeric);
			CREATE TYPE pg_temp.nq_rounded AS (n int4, amount numeric(3,0));
			CREATE TEMP TABLE nq_docs (id integer PRIMARY KEY, tags text[]);
			CREATE TEMP TABLE nq_notes (
				id integer PRIMARY KEY, doc_id integer, span int4range, price pg_temp.nq_price
			);
			INSERT INTO nq_docs VALUES (1, ARRAY['blue', NULL]), (2, ARRAY['red']), (3, NULL);
			INSERT INTO nq_notes VALUES
				(1, 1, '[1,5)', '(7,1.4)'), (2, 2, '[8,9)', '(7,1)'), (3, 3, NULL, NULL);
		`);
		const id = { type: 'integer', primaryKey: true } as const;
		const notes = (span: 'int4range' | 'daterange', dbType: string) => ({
			id,
			doc_id: 'integer' as const,
			span,
			price: { type: 'text', dbType, dbTypeKind: 'composite' } as const,
		});
		const adapter = createPgAdapter(client, { borrowedClient: true });
		const issuer = createOrm({
			schema: schema({ nq_notes: notes('int4range', 'pg_temp.nq_price') }),
			adapter,
		});
		const lacking = createOrm({ schema: schema({ nq_docs: { id } }), adapter });
		const differing = createOrm({
			schema: schema({
				nq_docs: { id },
				nq_notes: notes('daterange', 'pg_temp.nq_rounded'),
			}),
			adapter,
		});
		const correlated = () =>
			issuer.select('nq_notes').where(eq('doc_id', outerRef('id')));
		// numeric(3,0) reads 1.4 as 1, which is the price of the second note.
		const priced = () => correlated().where(eq('price', '(7,1.4)'));
		const overlapping = () =>
			correlated().where(rangeOverlaps('span', { lower: 1, upper: 3 }));
		for (const read of [
			(where: WhereIntent) =>
				lacking
					.select('nq_docs')
					.columns(['id'])
					.where(where)
					.orderBy('id')
					.all(),
			(where: WhereIntent) =>
				differing
					.select('nq_docs')
					.columns(['id'])
					.where(where)
					.orderBy('id')
					.all(),
		]) {
			expect(await read(existsSubquery(overlapping()))).toStrictEqual([
				{ id: 1 },
			]);
			expect(await read(existsSubquery(priced()))).toStrictEqual([{ id: 1 }]);
		}
		// 'blue' is no integer: a cast to the type of the inner model would fail.
		const tagged = (dbType: 'text[]' | 'int4[]') => ({
			id,
			tags: { type: 'text', dbType } as const,
		});
		const inner = createOrm({
			schema: schema({
				nq_docs: tagged('int4[]'),
				nq_notes: notes('int4range', 'pg_temp.nq_price'),
			}),
			adapter,
		});
		const same = op('=', exprRef('nq_docs.tags'), param(['blue', null]));
		expect(
			await createOrm({
				schema: schema({ nq_docs: tagged('text[]') }),
				adapter,
			})
				.select('nq_docs')
				.columns([
					'id',
					inner
						.select('nq_notes')
						.columns([same.as('v')])
						.where(eq('id', 1))
						.asExpr('found'),
				])
				.orderBy('id')
				.all(),
		).toStrictEqual([
			{ id: 1, found: true },
			{ id: 2, found: false },
			{ id: 3, found: null },
		]);
	} finally {
		try {
			await client.query(
				'DROP TABLE IF EXISTS pg_temp.nq_docs, pg_temp.nq_notes; DROP TYPE IF EXISTS pg_temp.nq_price, pg_temp.nq_rounded',
			);
		} finally {
			client.release();
		}
	}
});

beforeAll(async () => {
	await dropSchema(SCHEMA);
	await createSchema(SCHEMA);
	await execInSchema(
		SCHEMA,
		`CREATE TABLE a_values (id integer PRIMARY KEY, v integer NOT NULL);
		 CREATE TABLE b_values (id integer PRIMARY KEY, v integer NOT NULL);
		 CREATE TABLE c_values (id integer PRIMARY KEY, v integer NOT NULL);
		 INSERT INTO a_values (id, v) VALUES (1, 1);
		 INSERT INTO b_values (id, v) VALUES (1, 1);
		 INSERT INTO c_values (id, v) VALUES (1, 2);
		 CREATE TABLE nodes (id integer PRIMARY KEY, parent_id integer, hidden timestamp);
		 INSERT INTO nodes (id, parent_id) VALUES
		   (1, NULL), (2, 1), (3, 2), (4, 3), (5, 4), (6, 5);
		 CREATE TABLE chain (id integer PRIMARY KEY, hidden timestamp);
		 CREATE TABLE categories (id integer PRIMARY KEY, title text);
		 INSERT INTO categories VALUES (1, 'warm'), (2, 'cool');
		 CREATE TABLE widgets (id integer PRIMARY KEY, label text, description text, size_id integer, color_id integer);
		 INSERT INTO widgets VALUES (8, 'label-8', 'description-8', 1, 2),
		   (9, 'label-9', 'description-9', 2, 1);
		 CREATE TABLE widget_edges (from_id integer PRIMARY KEY, to_id integer, note text);
		 INSERT INTO widget_edges VALUES (9, 8, 'edge-8');
		 CREATE TABLE widget_archive (id integer PRIMARY KEY);
		 CREATE TABLE visible_categories (category_id integer PRIMARY KEY);
		 INSERT INTO visible_categories VALUES (1);
		 CREATE TABLE p05_targets (id integer PRIMARY KEY, score integer);
		 CREATE TABLE p05_scores (id integer PRIMARY KEY, score integer, rank integer, rank2 integer, visible boolean);
		 INSERT INTO p05_targets VALUES (1, 10), (2, 20), (3, NULL);
		 INSERT INTO p05_scores VALUES (1, 10, NULL, NULL, true), (2, 20, NULL, 2, true), (3, NULL, 1, 0, false);
		 CREATE TABLE range_widgets (id integer PRIMARY KEY, period daterange);
		 INSERT INTO range_widgets VALUES (8, daterange('2026-01-03', '2026-01-09'));
		 CREATE TABLE casing_values (id integer PRIMARY KEY, value_key text, "valueKey" text);
		 INSERT INTO casing_values VALUES (1, 'snake value', 'camel value');`,
	);
});

afterAll(async () => {
	await dropSchema(SCHEMA);
	await closeTestDb();
});

describe('composed statements on PostgreSQL (ADR 0012)', () => {
	it('hydrates matched and missing join includes under a fluent CTE (#1203)', async () => {
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const outer = orm
			.select('nodes')
			.columns(['id'])
			.where(lte('id', 2))
			.orderBy('id')
			.include('parent', {
				join: 'left',
				select: { type: 'fields', fields: ['parentId'] },
			});
		const expected = [
			{ id: 1, parent: null },
			{ id: 2, parent: { parentId: null } },
		];
		const query = orm
			.withCte('seed')
			.fromUnnest({ id: [7] }, { id: 'int4' })
			.query(outer);
		await expect.soft(outer.all()).resolves.toStrictEqual(expected);
		await expect.soft(query.all()).resolves.toStrictEqual(expected);
		await expect(query.execute()).resolves.toStrictEqual(expected);
	});

	it('hydrates a JSON include without a joined payload under a fluent CTE (#1591)', async () => {
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const outer = orm
			.select('nodes')
			.columns(['id'])
			.where(lte('id', 2))
			.orderBy('id')
			.include('children');
		await expect(
			orm
				.withCte('seed')
				.fromUnnest({ id: [7] }, { id: 'int4' })
				.query(outer)
				.all(),
		).resolves.toStrictEqual([
			{ id: 1, children: [{ id: 2, parentId: 1 }] },
			{ id: 2, children: [{ id: 3, parentId: 2 }] },
		]);
	});

	it('hydrates JSON and join includes before the fixed CTE hooks (#1591)', async () => {
		const observed: unknown[] = [];
		const transformed: unknown[] = [];
		const hooks = createHookManager()
			.observeAfterQuery((_context, rows) => {
				observed.push(structuredClone(rows));
			})
			.afterQuery((context, rows) => {
				transformed.push({
					fixed: context.fixed,
					sql: context.sql,
					params: context.parameters,
					rows: structuredClone(rows),
				});
				return rows;
			});
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
			hooks,
		}).withSchema(SCHEMA);
		const outer = orm
			.select('nodes')
			.columns(['id'])
			.where(lte('id', 2))
			.orderBy('id')
			.include('parent', { join: 'left' })
			.include('children');
		const expected = [
			{ id: 1, parent: null, children: [{ id: 2, parentId: 1 }] },
			{
				id: 2,
				parent: { id: 1, parentId: null },
				children: [{ id: 3, parentId: 2 }],
			},
		];
		const rows = await orm
			.withCte('seed')
			.fromUnnest({ id: [7] }, { id: 'int4' })
			.query(outer)
			.all();
		expect.soft(rows).toStrictEqual(expected);
		expect.soft(observed).toStrictEqual([expected]);
		expect(transformed).toStrictEqual([
			{
				fixed: true,
				sql: `WITH seed AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT nodes.id, parent.id AS "parent.id", parent.parent_id AS "parent.parentId", parent.id AS __dbsp_presence_parent, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'parentId', __t__.parent_id) ORDER BY __t__.id ASC NULLS LAST) FROM ${SCHEMA}.nodes AS __t__ WHERE __t__.parent_id = nodes.id), '[]'::json) AS children_json FROM ${SCHEMA}.nodes LEFT JOIN ${SCHEMA}.nodes AS parent ON nodes.parent_id = parent.id WHERE nodes.id <= $2 ORDER BY nodes.id ASC`,
				params: [[7], 2],
				rows: expected,
			},
		]);
	});

	describe('structural predicate subqueries', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const score = { type: 'integer', nullable: true } as const;
		const tables = {
			p05_targets: { id, score },
			p05_scores: { id, score, rank: score, rank2: score, visible: 'boolean' },
		} as const;
		const model = schema(tables);
		const filteredModel = schema(tables, undefined, {
			defaultFilters: { p05_scores: eq('visible', true) },
		});
		const comparisons = [
			['=', (body: SubqueryExpression) => body.toWhereIntent('score', 'eq')],
			['= ANY', (body: SubqueryExpression) => inSubquery('score', body)],
		] as const;
		const readOrm = async () =>
			createOrm({
				schema: model,
				adapter: createPgAdapter(await getTestPool()),
			}).withSchema(SCHEMA);
		const withRollback = async (
			test: (client: PoolClient) => Promise<void>,
		) => {
			const client = await (await getTestPool()).connect();
			try {
				await client.query('BEGIN');
				await test(client);
			} finally {
				try {
					await client.query('ROLLBACK');
				} finally {
					client.release();
				}
			}
		};
		const sorted = (
			direction: 'asc' | 'desc',
			nulls: 'first' | 'last',
			limit: QueryIntent['limit'] = 1,
		) =>
			new SubqueryExpression({
				type: 'select',
				from: 'p05_scores',
				select: { type: 'fields', fields: ['score'] },
				where: gt('id', 0),
				orderBy: [{ field: 'score', direction, nulls }],
				limit,
			});

		it('uses the requested NULL ordering to select the scalar and IN rows (#1143)', async () => {
			const orm = await readOrm();
			const ranked = new SubqueryExpression({
				type: 'select',
				from: 'p05_scores',
				select: { type: 'fields', fields: ['score'] },
				where: gt('id', 0),
				orderBy: [
					{ field: 'rank', direction: 'asc', nulls: 'first' },
					{ field: 'rank2', direction: 'asc', nulls: 'last' },
				],
				limit: 1,
			});
			for (const [operator, compare] of comparisons) {
				for (const [body, order, rows] of [
					[
						sorted('asc', 'first'),
						'p05_scores_subq_0.score ASC NULLS FIRST',
						[],
					],
					[
						sorted('asc', 'last'),
						'p05_scores_subq_0.score ASC NULLS LAST',
						[{ id: 1 }],
					],
					[
						sorted('desc', 'first'),
						'p05_scores_subq_0.score DESC NULLS FIRST',
						[],
					],
					[
						sorted('desc', 'last'),
						'p05_scores_subq_0.score DESC NULLS LAST',
						[{ id: 2 }],
					],
					[
						ranked,
						'p05_scores_subq_0.rank ASC NULLS FIRST, p05_scores_subq_0.rank2 ASC NULLS LAST',
						[{ id: 2 }],
					],
				] as const) {
					const query = orm
						.select('p05_targets')
						.columns(['id'])
						.where(compare(body));
					expect(query.dump()).toMatchObject({
						sql: `SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score ${operator} (SELECT p05_scores_subq_0.score FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0 WHERE p05_scores_subq_0.id > $1 ORDER BY ${order} LIMIT 1)`,
						params: [0],
					});
					await expect(query.all()).resolves.toEqual(rows);
				}
			}
		});

		it('binds NQL and structural LIMIT values inside a predicate (#1477)', async () => {
			const orm = await readOrm();
			const nqlLimit = compileNql(
				'p05_scores | limit :take',
				model.model,
				undefined,
				{
					params: { take: 1 },
				},
			).ast?.query?.limit;
			expect(nqlLimit).toEqual({ kind: 'param', value: 1 });
			const jsonLimit = JSON.parse(
				JSON.stringify(nqlLimit),
			) as QueryIntent['limit'];
			const markedLimit = issueValue(
				{ kind: 'param', value: 1 } as const,
				PARAM_INTENT_IDENTITY,
			);
			for (const limit of [nqlLimit, markedLimit, jsonLimit]) {
				const body = sorted('desc', 'last', limit);
				for (const [predicate, sql] of [
					[
						body.toWhereIntent('score', 'eq'),
						'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score = (SELECT p05_scores_subq_0.score FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0 WHERE p05_scores_subq_0.id > $1 ORDER BY p05_scores_subq_0.score DESC NULLS LAST LIMIT $2)',
					],
					[
						inSubquery('score', body),
						'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score = ANY (SELECT p05_scores_subq_0.score FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0 WHERE p05_scores_subq_0.id > $1 ORDER BY p05_scores_subq_0.score DESC NULLS LAST LIMIT $2)',
					],
				] as const) {
					const query = orm
						.select('p05_targets')
						.columns(['id'])
						.where(predicate);
					const dumped = query.dump();
					expect(dumped.params).toEqual([0, 1]);
					expect(dumped.sql).toBe(sql);
					await expect(query.all()).resolves.toEqual([{ id: 2 }]);
				}
			}
		});

		it('preserves numeric zero and the parameter order around bound predicate LIMIT', async () => {
			const orm = createOrm({
				schema: filteredModel,
				adapter: createPgAdapter(await getTestPool()),
			}).withSchema(SCHEMA);
			for (const [operator, compare] of comparisons) {
				const scalar = operator === '=';
				for (const [limit, sqlLimit, params, rows] of scalar
					? ([
							[0, '0) AND p05_targets.id < $5', [1, -6, 2, true, 9], []],
							[
								{ kind: 'param', value: 0 },
								'$5) AND p05_targets.id < $6',
								[1, -6, 2, true, 0, 9],
								[],
							],
							[
								{ kind: 'param', value: 2 },
								'$5) AND p05_targets.id < $6',
								[1, -6, 2, true, 2, 9],
								[{ id: 2 }],
							],
						] as const)
					: ([
							[0, '0) AND p05_targets.id < $4', [1, -6, true, 9], []],
							[
								{ kind: 'param', value: 0 },
								'$4) AND p05_targets.id < $5',
								[1, -6, true, 0, 9],
								[],
							],
							[
								{ kind: 'param', value: 2 },
								'$4) AND p05_targets.id < $5',
								[1, -6, true, 2, 9],
								[{ id: 1 }, { id: 2 }],
							],
						] as const)) {
					const body = new SubqueryExpression({
						type: 'select',
						from: 'p05_scores',
						select: { type: 'fields', fields: ['score'] },
						where: scalar ? and(gt('id', -6), eq('id', 2)) : gt('id', -6),
						orderBy: [{ field: 'score', direction: 'asc', nulls: 'last' }],
						limit,
					});
					const query = orm
						.select('p05_targets')
						.columns(['id'])
						.where(and(gte('id', 1), compare(body), lt('id', 9)))
						.orderBy('id');
					const bodyFilter = scalar
						? 'p05_scores_subq_0.id > $2 AND p05_scores_subq_0.id = $3 AND p05_scores_subq_0.visible = $4'
						: 'p05_scores_subq_0.id > $2 AND p05_scores_subq_0.visible = $3';
					expect(query.dump()).toMatchObject({
						sql: `SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.id >= $1 AND p05_targets.score ${operator} (SELECT p05_scores_subq_0.score FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0 WHERE ${bodyFilter} ORDER BY p05_scores_subq_0.score ASC NULLS LAST LIMIT ${sqlLimit} ORDER BY p05_targets.id ASC`,
						params,
					});
					await expect(query.all()).resolves.toEqual(rows);
				}
			}
		});

		it('refuses invalid bound predicate LIMIT before transport in scalar, IN and writes', async () => {
			await withRollback(async (client) => {
				const orm = createOrm({
					schema: model,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const query = vi.spyOn(client, 'query');
				const diagnostic = 'limit must be a non-negative safe integer';
				try {
					for (const value of [
						null,
						'0',
						-1,
						1.5,
						Number.MAX_SAFE_INTEGER + 1,
					]) {
						const body = sorted('asc', 'last', { kind: 'param', value });
						for (const [, compare] of comparisons) {
							await expect(
								orm.select('p05_targets').where(compare(body)).all(),
							).rejects.toThrow(diagnostic);
						}
					}
					await expect(
						orm
							.update('p05_targets')
							.set({ score: 99 })
							.where(
								inSubquery(
									'score',
									sorted('asc', 'last', { kind: 'param', value: null }),
								),
							)
							.execute(),
					).rejects.toThrow(diagnostic);
					expect(query).not.toHaveBeenCalled();
				} finally {
					query.mockRestore();
				}
			});
		});

		it('executes both qualified field projections with or without the legacy all key', async () => {
			const orm = await readOrm();
			for (const all of [{}, { all: true }]) {
				const body = new SubqueryExpression({
					type: 'select',
					from: 'p05_scores',
					select: { type: 'fields', fields: ['p05_scores.score'], ...all },
					where: eq('score', 20),
				});
				for (const [where, sql] of [
					[
						body.toWhereIntent('score', 'eq'),
						'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score = (SELECT p05_scores_subq_0.score FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0 WHERE p05_scores_subq_0.score = $1)',
					],
					[
						inSubquery('score', body),
						'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score = ANY (SELECT p05_scores_subq_0.score FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0 WHERE p05_scores_subq_0.score = $1)',
					],
				] as const) {
					const query = orm.select('p05_targets').columns(['id']).where(where);
					expect(query.dump()).toMatchObject({ sql, params: [20] });
					await expect(query.all()).resolves.toStrictEqual([{ id: 2 }]);
				}
			}
		});

		it('keeps scalar COUNT star, qualified operands and DISTINCT semantics (#1174)', async () => {
			await withRollback(async (client) => {
				await client.query(
					'INSERT INTO one_ast_composition_e2e.p05_targets VALUES (4, 3)',
				);
				const orm = createOrm({
					schema: model,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const read = () => orm.select('p05_targets').columns(['id']);
				const count = (field?: string, distinct = false) =>
					new SubqueryExpression({
						type: 'select',
						from: 'p05_scores',
						select: {
							type: 'aggregate',
							aggregates: [
								{
									function: 'count',
									...(field !== undefined && { field }),
									distinct,
								},
							],
						},
					});
				for (const field of [undefined, '*']) {
					const query = read().where(count(field).toWhereIntent('score', 'eq'));
					expect(query.dump()).toMatchObject({
						sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score = (SELECT count(*) FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0)',
						params: [],
					});
					await expect(query.all()).resolves.toEqual([{ id: 4 }]);
					await expect(
						read().where(count(field, true).toWhereIntent('id', 'eq')).all(),
					).rejects.toThrow('count(DISTINCT *) is not valid SQL');
				}
				await client.query(
					'INSERT INTO one_ast_composition_e2e.p05_scores (id, score) VALUES (5, 20)',
				);
				const distinct = read().where(
					count('score', true).toWhereIntent('id', 'eq'),
				);
				expect(distinct.dump()).toMatchObject({
					sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.id = (SELECT count(DISTINCT p05_scores_subq_0.score) FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0)',
					params: [],
				});
				await expect(distinct.all()).resolves.toEqual([{ id: 2 }]);
				await expect(
					read().where(count('score').toWhereIntent('id', 'eq')).all(),
				).resolves.toEqual([{ id: 3 }]);
				const maximum = subquery('p05_scores')
					.where(eq('id', 2))
					.max('p05_scores.score');
				const qualified = read().where(maximum.toWhereIntent('score', 'eq'));
				expect(qualified.dump()).toMatchObject({
					sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score = (SELECT max(p05_scores_subq_0.score) FROM one_ast_composition_e2e.p05_scores AS p05_scores_subq_0 WHERE p05_scores_subq_0.id = $1)',
					params: [2],
				});
				await expect(qualified.all()).resolves.toEqual([{ id: 2 }]);
				const computed = read().where(
					eq(
						'score',
						orm
							.select('p05_scores')
							.columns([literal(20).as('score')])
							.where(eq('id', 2)),
					),
				);
				expect(computed.dump()).toMatchObject({
					sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.score = (SELECT 20 AS score FROM one_ast_composition_e2e.p05_scores WHERE p05_scores.id = $1)',
					params: [2],
				});
				await expect(computed.all()).resolves.toEqual([{ id: 2 }]);

				await client.query(
					'CREATE TABLE one_ast_composition_e2e.p05_values_one (v int); INSERT INTO one_ast_composition_e2e.p05_values_one VALUES (2);',
				);
				const oneColumn = createOrm({
					schema: schema({
						p05_targets: { id, score },
						p05_values_one: { v: 'integer' },
					}),
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const projectedCount = new SubqueryExpression({
					type: 'select',
					from: 'p05_values_one',
					select: {
						type: 'aggregate',
						aggregates: [{ function: 'count' }],
						...{ all: true },
					},
				});
				const countQuery = oneColumn
					.select('p05_targets')
					.columns(['id'])
					.where(projectedCount.toWhereIntent('id', 'eq'));
				expect(countQuery.dump()).toMatchObject({
					sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE p05_targets.id = (SELECT count(*) FROM one_ast_composition_e2e.p05_values_one AS p05_values_one_subq_0)',
					params: [],
				});
				await expect(countQuery.all()).resolves.toEqual([{ id: 1 }]);
			});
		});

		it('tests filtered input in projection-free EXISTS and structural NOT EXISTS', async () => {
			const orm = await readOrm();
			const read = () =>
				orm.select('p05_targets').columns(['id']).orderBy('id');
			const positive = read().where(
				existsSubquery(orm.select('p05_scores').where(eq('score', 10))),
			);
			const absent = {
				type: 'select',
				from: 'p05_scores',
				where: eq('score', -1),
			} as const;
			const negative = read().where({
				kind: 'notExistsSubquery',
				subquery: absent,
			});
			expect(positive.dump()).toMatchObject({
				sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE EXISTS (SELECT 1 FROM one_ast_composition_e2e.p05_scores AS p05_scores_sq WHERE p05_scores_sq.score = $1) ORDER BY p05_targets.id ASC',
				params: [10],
			});
			expect(negative.dump()).toMatchObject({
				sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE NOT (EXISTS (SELECT 1 FROM one_ast_composition_e2e.p05_scores AS p05_scores_sq WHERE p05_scores_sq.score = $1)) ORDER BY p05_targets.id ASC',
				params: [-1],
			});
			await expect(positive.all()).resolves.toEqual([
				{ id: 1 },
				{ id: 2 },
				{ id: 3 },
			]);
			await expect(negative.all()).resolves.toEqual([
				{ id: 1 },
				{ id: 2 },
				{ id: 3 },
			]);
			await expect(
				read()
					.where(existsSubquery(orm.select('p05_scores').where(absent.where)))
					.all(),
			).resolves.toEqual([]);
		});

		it('reads the rows an unprojected subquery() body matches (#1734)', async () => {
			const orm = await readOrm();
			const scored = existsSubquery(
				subquery('p05_scores').where(
					eq('score', outerRef('p05_targets.score')),
				),
			);
			const read = () =>
				orm.select('p05_targets').columns(['id']).orderBy('id');
			expect({
				exists: await read().where(scored).all(),
				absent: await read().where(not(scored)).all(),
			}).toStrictEqual({ exists: [{ id: 1 }, { id: 2 }], absent: [{ id: 3 }] });
		});

		it('distinguishes filtered input and COUNT output in both EXISTS polarities', async () => {
			await withRollback(async (client) => {
				await client.query(`
				UPDATE one_ast_composition_e2e.p05_scores SET visible = false WHERE id = 2;
				UPDATE one_ast_composition_e2e.p05_scores SET score = 30, visible = true WHERE id = 3;
				UPDATE one_ast_composition_e2e.p05_targets SET score = 30 WHERE id = 3;
			`);
				const orm = createOrm({
					schema: filteredModel,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const empty = orm.select('p05_scores').where(eq('score', 20));
				const read = () =>
					orm.select('p05_targets').columns(['id']).orderBy('id');
				const input = existsSubquery(empty);
				const projected = (negated: boolean) =>
					orm
						.withCte('counted')
						.as(empty.count())
						.query((db) => {
							const output = existsSubquery(db.select('counted'));
							return db
								.select('p05_targets')
								.columns(['id'])
								.orderBy('id')
								.where(negated ? not(output) : output);
						});
				expect(projected(false).dump()).toMatchObject({
					sql: 'WITH counted AS (SELECT count(*) FROM one_ast_composition_e2e.p05_scores WHERE p05_scores.visible = $1 AND p05_scores.score = $2) SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE EXISTS (SELECT 1 FROM counted AS counted_sq) ORDER BY p05_targets.id ASC',
					params: [true, 20],
				});
				expect(read().where(not(input)).dump()).toMatchObject({
					sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE NOT (EXISTS (SELECT 1 FROM one_ast_composition_e2e.p05_scores AS p05_scores_sq WHERE p05_scores_sq.score = $1 AND p05_scores_sq.visible = $2)) ORDER BY p05_targets.id ASC',
					params: [20, true],
				});
				await expect(read().where(input).all()).resolves.toEqual([]);
				await expect(read().where(not(input)).all()).resolves.toEqual([
					{ id: 1 },
					{ id: 2 },
					{ id: 3 },
				]);
				await expect(projected(false).all()).resolves.toEqual([
					{ id: 1 },
					{ id: 2 },
					{ id: 3 },
				]);
				await expect(projected(true).all()).resolves.toEqual([]);

				const guide = await readFile(
					new URL(
						'../../packages/docs/guide/exists-vs-exists-subquery.md',
						import.meta.url,
					),
					'utf8',
				);
				const migration = guide
					.split(/^## /m)
					.find((section) =>
						/^Migrate a projected existence body\r?\n/.test(section),
					);
				const sql = migration?.match(/^```sql\r?\n([\s\S]+?)^```\r?$/m)?.[1];
				if (!sql)
					throw new Error(
						'Missing correlated UPDATE in the EXISTS migration guide',
					);
				await client.query(`
					CREATE TEMP TABLE targets ON COMMIT DROP AS
					SELECT id, score FROM one_ast_composition_e2e.p05_targets;
					CREATE TEMP TABLE scores ON COMMIT DROP AS
					SELECT score, visible FROM one_ast_composition_e2e.p05_scores;
					SET LOCAL search_path TO pg_temp;
				`);
				const result = await client.query<{ id: number }>(sql);
				expect(result.rows.sort((a, b) => a.id - b.id)).toStrictEqual([
					{ id: 1 },
					{ id: 3 },
				]);
			});
		});

		it('refuses invalid structural projections before reaching PostgreSQL (#1174)', async () => {
			await withRollback(async (client) => {
				const orm = createOrm({
					schema: model,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const query = vi.spyOn(client, 'query');
				try {
					const malformed = new SubqueryExpression({
						type: 'select',
						from: 'p05_scores',
						select: { type: 'fields', fields: 'score' } as never,
					});
					const projected = (select: unknown) =>
						new SubqueryExpression({
							type: 'select',
							from: 'p05_scores',
							select: select as NonNullable<QueryIntent['select']>,
						}).toWhereIntent('score', 'eq');
					for (const [where, expected] of [
						[
							subquery('p05_scores').max('*').toWhereIntent('score', 'eq'),
							'star aggregate operand for a function other than COUNT',
						],
						[
							subquery('p05_scores')
								.count('p05_scores.*')
								.toWhereIntent('score', 'eq'),
							'qualified star aggregate operand',
						],
						[malformed.toWhereIntent('score', 'eq'), 'non-array fields list'],
						[inSubquery('score', malformed), 'non-array fields list'],
						[projected({ type: 'unknown' }), 'unrecognized projection kind'],
						[
							projected({
								type: 'aggregate',
								aggregates: { 0: { function: 'count' }, length: 1 },
							}),
							'an invalid aggregate projection',
						],
						[
							projected({
								type: 'aggregate',
								aggregates: [{ function: 'count' }],
								fields: 'score',
							}),
							'an invalid aggregate projection',
						],
						[
							projected({
								type: 'aggregate',
								aggregates: [{ function: 'count', field: 0 }],
							}),
							'an invalid aggregate operand',
						],
					] as const) {
						await expect(
							orm.select('p05_targets').where(where).all(),
						).rejects.toThrow(expected);
						expect(query).not.toHaveBeenCalled();
					}
				} finally {
					query.mockRestore();
				}
			});
		});

		it('refuses both projected EXISTS polarities before writing', async () => {
			await withRollback(async (client) => {
				const orm = createOrm({
					schema: model,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const query = vi.spyOn(client, 'query');
				try {
					for (const negated of [false, true]) {
						const projected = orm
							.select('p05_scores')
							.columns(['score'])
							.where(negated ? or() : eq('score', 20));
						const where = negated
							? not(existsSubquery(projected))
							: existsSubquery(projected);
						const onlyFirst = and(eq('id', 1), where);
						for (const write of [
							() =>
								orm
									.update('p05_targets')
									.set({ score: 99 })
									.where(onlyFirst)
									.execute(),
							() => orm.delete('p05_targets').where(onlyFirst).execute(),
							() =>
								orm
									.upsert('p05_targets')
									.values({ id: 1, score: 99 })
									.onConflict(['id'])
									.doUpdate({ score: 99 }, where)
									.execute(),
						]) {
							await expect(write()).rejects.toThrow(
								'cannot have an explicit projection',
							);
						}
					}
					expect(query).not.toHaveBeenCalled();
				} finally {
					query.mockRestore();
				}
				const retained = await client.query(
					'SELECT score FROM one_ast_composition_e2e.p05_targets WHERE id = 1',
				);
				expect(retained.rows).toEqual([{ score: 10 }]);
			});
		});

		it.each(['#1010', '#1141'] as const)(
			'refuses projected EXISTS before reaching the PostgreSQL client (%s)',
			async (issue) => {
				const client = await (await getTestPool()).connect();
				try {
					await client.query('BEGIN');
					const orm = createOrm({
						schema: model,
						adapter: createPgAdapter(client, { borrowedClient: true }),
					}).withSchema(SCHEMA);
					const query = vi.spyOn(client, 'query');
					const source = () => orm.select('p05_scores').where(or());
					const diagnostic =
						'An EXISTS or NOT EXISTS body cannot have an explicit projection. Remove the projection to test source rows with the same filters. To test rows produced by the projection, put it in a separate source and use a projection-free body to read it. Verify the matched rows before writing.';
					const projections =
						issue === '#1010'
							? [
									source().columns([fn('count', star()).as('n')]),
									source().count(),
									source().count().max('score'),
									source().columns([fn('generate_series', 1, 0).as('n')]),
									source().columns([fn('lower', literal('A')).as('n')]),
									source().columns([literal(40).as('n')]),
									source().coalesce(['score', 'id'], 'n'),
								]
							: [
									source().columns(['id', 'score']),
									source().columns(['score']),
									source().columns([]),
									new SubqueryExpression({
										type: 'select',
										from: 'p05_scores',
										select: { type: 'all' } as NonNullable<
											QueryIntent['select']
										>,
									}),
									new SubqueryExpression({
										type: 'select',
										from: 'p05_scores',
										select: { type: 'all', all: true } as NonNullable<
											QueryIntent['select']
										>,
									}),
									source().columns(['*']),
								];
					for (const projected of projections) {
						const predicate = existsSubquery(projected);
						for (const where of [
							predicate,
							not(predicate),
							{
								kind: 'notExistsSubquery',
								subquery: predicate.subquery,
							} as const,
						]) {
							const read = orm.select('p05_targets').where(where);
							await expect(read.all()).rejects.toThrow(diagnostic);
							expect(() => read.dump()).toThrow(diagnostic);
						}
					}
					if (issue === '#1010')
						await expect(
							orm
								.update('p05_targets')
								.set({ score: 99 })
								.where(existsSubquery(source().count()))
								.returning(['id'])
								.execute(),
						).rejects.toThrow(diagnostic);
					expect(query).not.toHaveBeenCalled();
				} finally {
					vi.restoreAllMocks();
					try {
						await client.query('ROLLBACK');
					} finally {
						client.release();
					}
				}
			},
		);

		it('refuses a narrowing hook on a fixed union before PostgreSQL execution', async () => {
			const client = await (await getTestPool()).connect();
			try {
				const adapter = createPgAdapter(client, { borrowedClient: true });
				const unhooked = createOrm({ schema: model, adapter }).withSchema(
					SCHEMA,
				);
				const hooked = createOrm({
					schema: model,
					adapter,
					hooks: createHookManager().beforeQuery((ctx) => ({
						...ctx,
						intent: { ...ctx.intent, where: eq('id', 1) },
					})),
				}).withSchema(SCHEMA);
				const union = (orm: typeof unhooked) =>
					orm
						.select('p05_targets')
						.columns(['id'])
						.where(eq('id', 2))
						.union(orm.select('p05_targets').columns(['id']).where(eq('id', 1)))
						.orderBy('id');
				await expect(union(unhooked).all()).resolves.toEqual([
					{ id: 1 },
					{ id: 2 },
				]);
				const submitted = vi.spyOn(client, 'query');
				await expect(union(hooked).all()).rejects.toThrow(
					'beforeQuery cannot replace intent on a fixed set-operation read.',
				);
				expect(submitted).not.toHaveBeenCalled();
			} finally {
				vi.restoreAllMocks();
				client.release();
			}
		});

		it('checks effective predicates and refuses changes to a fixed CTE read', async () => {
			const client = await (await getTestPool()).connect();
			try {
				const adapter = createPgAdapter(client, { borrowedClient: true });
				const issuer = createOrm({ schema: model, adapter }).withSchema(SCHEMA);
				const projected = existsSubquery(
					issuer.select('p05_scores').columns(['score']).where(eq('score', 20)),
				);
				const noMatch = existsSubquery(
					issuer.select('p05_scores').where(eq('score', -1)),
				);
				const match = existsSubquery(
					issuer
						.select('p05_scores')
						.where(
							and(eq('score', 20), eq('score', outerRef('p05_targets.score'))),
						),
				);
				let replacement: WhereIntent = projected;
				let guardFixed = false;
				const hook = vi.fn((context: QueryHookContext) =>
					guardFixed && context.fixed
						? context
						: { ...context, intent: { ...context.intent, where: replacement } },
				);
				const after = vi.fn((context: QueryHookContext) => ({
					sql: context.sql,
					params: context.parameters,
				}));
				const orm = createOrm({
					schema: model,
					adapter,
					hooks: createHookManager()
						.beforeQuery(hook)
						.afterQuery((context, rows) => {
							after(context);
							return rows;
						}),
				}).withSchema(SCHEMA);
				const submitted = vi.spyOn(client, 'query');

				await expect(
					orm.select('p05_targets').where(noMatch).all(),
				).rejects.toThrow(/EXISTS.*explicit projection/);
				expect(hook).toHaveBeenCalledTimes(1);
				expect(submitted).not.toHaveBeenCalled();

				const source = () =>
					orm.withCte('one_id').fromUnnest({ id: [1] }, { id: 'int4' });
				const fixed = source().query((db) =>
					db.select('p05_targets').columns(['id']).where(noMatch),
				);
				await expect(fixed.all()).rejects.toThrow(
					'beforeQuery cannot replace intent on a fixed CTE read.',
				);
				expect(hook).toHaveBeenCalledTimes(2);
				expect(submitted).not.toHaveBeenCalled();
				guardFixed = true;
				await expect(fixed.all()).resolves.toEqual([]);
				expect(hook).toHaveBeenCalledTimes(3);
				expect(submitted).toHaveBeenCalled();
				expect(after.mock.results[0]?.value).toEqual({
					sql: 'WITH one_id AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE EXISTS (SELECT 1 FROM one_ast_composition_e2e.p05_scores AS p05_scores_sq WHERE p05_scores_sq.score = $2)',
					params: [[1], -1],
				});

				replacement = match;
				const mutable = orm
					.select('p05_targets')
					.columns(['id'])
					.where(projected)
					.orderBy('id');
				await expect(mutable.all()).resolves.toEqual([{ id: 2 }]);
				expect(hook).toHaveBeenCalledTimes(4);
				expect(after.mock.results[1]?.value).toEqual({
					sql: 'SELECT p05_targets.id FROM one_ast_composition_e2e.p05_targets WHERE EXISTS (SELECT 1 FROM one_ast_composition_e2e.p05_scores AS p05_scores_sq WHERE p05_scores_sq.score = $1 AND p05_scores_sq.score = p05_targets.score) ORDER BY p05_targets.id ASC',
					params: [20],
				});

				submitted.mockClear();
				const applicable = existsSubquery(
					issuer.select('p05_scores').where(eq('score', 20)),
				);
				replacement = applicable;
				const localControl = source().query((db) =>
					db.select('one_id').columns(['id']).where(applicable),
				);
				await expect(localControl.all()).resolves.toStrictEqual([{ id: 1 }]);
				expect(hook).toHaveBeenCalledTimes(5);
				expect(submitted).toHaveBeenCalled();
				submitted.mockClear();
				const invalidFixed = source().query((db) =>
					db.select('one_id').columns(['id']).where(projected),
				);
				await expect(invalidFixed.all()).rejects.toThrow(
					/EXISTS.*explicit projection/,
				);
				expect(hook).toHaveBeenCalledTimes(6);
				expect(submitted).not.toHaveBeenCalled();
				const modeledInvalidFixed = source().query((db) =>
					db.select('p05_targets').columns(['id']).where(projected),
				);
				await expect(modeledInvalidFixed.all()).rejects.toThrow(
					/EXISTS.*explicit projection/,
				);
				expect(submitted).not.toHaveBeenCalled();
			} finally {
				vi.restoreAllMocks();
				client.release();
			}
		});
	});

	describe('builder issuing context', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const labels = schema({ widgets: { id, label: 'text' } });
		const descriptions = schema({ widgets: { id, description: 'text' } });
		const edges = schema({
			widget_edges: { from_id: id, to_id: 'integer', note: 'text' },
		});
		const categoryModel = (column: 'size_id' | 'color_id') =>
			schema({
				widgets: {
					id,
					size_id:
						column === 'size_id'
							? ref('categories', { as: 'category' })
							: 'integer',
					color_id:
						column === 'color_id'
							? ref('categories', { as: 'category' })
							: 'integer',
				},
				categories: { id, title: 'text' },
			});
		const compileOnly = () =>
			createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });

		function arrayNullGuard(
			bind: string,
			type: string,
			operation: string,
		): string {
			return `CASE WHEN CASE WHEN NOT ((CAST(${bind} AS ${type}))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('${operation}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST(${bind} AS ${type}))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN ${bind} ELSE NULL END`;
		}

		async function withBorrowed(
			run: (
				client: PoolClient,
				adapter: ReturnType<typeof createPgAdapter>,
			) => Promise<void>,
		): Promise<void> {
			const client = await (await getTestPool()).connect();
			try {
				await client.query('BEGIN');
				await run(
					client,
					createPgAdapter(client, {
						borrowedClient: true,
						dbCasing: 'snake_case',
					}),
				);
			} finally {
				try {
					await client.query('ROLLBACK');
				} finally {
					client.release();
				}
			}
		}

		it('refuses to assign the surrounding schema to an unqualified body (#1078)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({ schema: labels, adapter: compileOnly() });
			const body = source.select('widgets').where(eq('id', -1));
			expect(() =>
				target.select('widgets').where(existsSubquery(body)).dump(),
			).toThrow(/schema scope/);
		});

		it('compares constructor schemas with explicit builder scopes', async () => {
			const definition = schema({ widgets: { id }, categories: { id } });
			const root = createOrm({
				schema: definition,
				adapter: await getTestAdapter(),
			});
			const scoped = root.withSchema(SCHEMA);
			const configured = (schemaName: string) =>
				createOrm({
					schema: definition,
					adapter: createPgCompileOnlyAdapter({
						schemaName,
						dbCasing: 'snake_case',
					}),
				});
			const condition = (source: typeof root) =>
				existsSubquery(source.select('categories').where(eq('id', 1)));
			const query = scoped
				.select('widgets')
				.columns(['id'])
				.where(condition(configured(SCHEMA)))
				.orderBy('id');
			expect(query.dump()).toMatchObject({
				sql: 'SELECT widgets.id FROM one_ast_composition_e2e.widgets WHERE EXISTS (SELECT 1 FROM one_ast_composition_e2e.categories AS categories_sq WHERE categories_sq.id = $1) ORDER BY widgets.id ASC',
				params: [1],
			});
			expect(await query.all()).toStrictEqual([{ id: 8 }, { id: 9 }]);
			expect(() =>
				scoped
					.select('widgets')
					.where(condition(configured('pg_temp')))
					.dump(),
			).toThrow(/schema scope/);
			expect(() =>
				root
					.select('widgets')
					.where(condition(configured(SCHEMA)))
					.dump(),
			).toThrow(/schema scope/);
		});

		it('uses the configured scope after an empty preview override and refuses an invalid configured scope', () => {
			const definition = schema({
				widgets: { id, size_id: 'integer' },
				categories: { id },
			});
			const configured = (schemaName: string) =>
				createOrm({
					schema: definition,
					adapter: createPgCompileOnlyAdapter({ schemaName }),
				});
			const root = configured(SCHEMA);
			const body = root.select('categories').columns(['id']).where(eq('id', 1));
			const update = root
				.update('widgets')
				.set({ size_id: body.asExpr('new_size') })
				.where(eq('id', 8));
			expect(update.dump({ schemaName: '' })).toMatchObject({
				sql: 'UPDATE one_ast_composition_e2e.widgets SET size_id = (SELECT categories.id FROM one_ast_composition_e2e.categories WHERE categories.id = $1) WHERE widgets.id = $2',
				params: [1, 8],
			});
			expect(() =>
				configured('').select('categories').columns(['id']).dump(),
			).toThrow('PgPhysicalModel schema must be a non-empty string.');
		});

		it('uses the issuing relation in a JOIN predicate (#1388)', async () => {
			const target = createOrm({
				schema: categoryModel('size_id'),
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: categoryModel('color_id'),
				adapter: compileOnly(),
			});
			const joined = (issuer: typeof source) =>
				target
					.select('widgets')
					.columns(['id'])
					.join('categories', {
						as: 'joined',
						on: inSubquery(
							'widgets.id',
							issuer
								.select('widgets')
								.columns(['id'])
								.where(exists('category', { where: eq('title', 'warm') })),
						),
					});
			expect(await joined(source.withSchema(SCHEMA)).all()).toStrictEqual([
				{ id: 9 },
				{ id: 9 },
			]);
			expect(() => joined(source).dump()).toThrow(/schema scope/);
		});

		it('uses the issuing relation in UPDATE SET and DELETE WHERE (#1388)', async () => {
			await withBorrowed(async (client, adapter) => {
				const target = createOrm({
					schema: categoryModel('size_id'),
					adapter,
				}).withSchema(SCHEMA);
				const source = createOrm({
					schema: categoryModel('color_id'),
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const body = source
					.select('widgets')
					.columns(['id'])
					.where(exists('category', { where: eq('title', 'warm') }));
				const update = target
					.update('widgets')
					.set({ size_id: body.limit(1) })
					.where(eq('id', 8))
					.returning(['id', 'size_id']);
				const deleteRows = target
					.delete('widgets')
					.where(inSubquery('id', body))
					.returning(['id']);
				const submitted = vi.spyOn(client, 'query');
				try {
					expect
						.soft(await update.execute())
						.toStrictEqual([{ id: 8, size_id: 9 }]);
					expect.soft(await deleteRows.execute()).toStrictEqual([{ id: 9 }]);
					const statements = submitted.mock.calls.map(
						([request]: readonly unknown[]) =>
							typeof request === 'string'
								? request
								: (request as { text: string }).text,
					);
					expect(statements).toEqual(
						expect.arrayContaining([
							expect.stringMatching(/^UPDATE /),
							expect.stringMatching(/^DELETE /),
						]),
					);
				} finally {
					submitted.mockRestore();
				}
			});
		});

		it('renders a scalar field declared only by the issuing model (#963)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const body = source
				.select('widgets')
				.columns(['description'])
				.where(eq('id', 9));
			expect(
				await target
					.select('widgets')
					.columns([body.asExpr('copy')])
					.where(eq('id', 8))
					.all(),
			).toStrictEqual([{ copy: 'description-9' }]);
			expect(await target.selectExpression(body).execute()).toStrictEqual([
				{ description: 'description-9' },
			]);
		});

		it('reads a range column that only the issuing model declares', async () => {
			const outer = schema({ range_widgets: { id } });
			const inner = schema({
				range_widgets: { id, period: { type: 'daterange' } },
			});
			const target = createOrm({
				schema: outer,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: inner,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const body = source
				.select('range_widgets')
				.where(
					rangeOverlaps('period', { lower: '2026-01-05', upper: '2026-01-06' }),
				);
			const query = target
				.select('range_widgets')
				.columns(['id'])
				.where(eq('id', 8))
				.where(existsSubquery(body));
			expect(await query.all()).toStrictEqual([{ id: 8 }]);
		});

		it.each(['missing field', 'scalar star'] as const)(
			'checks %s against the issuer before submission',
			async (form) => {
				await withBorrowed(async (client, adapter) => {
					const source = createOrm({
						schema: descriptions,
						adapter: compileOnly(),
					}).withSchema(SCHEMA);
					const missing = source
						.select('widgets')
						// @ts-expect-error label is not a column of this schema's widgets
						.where(eq('label', 'label-9'));
					const diagnostic =
						form === 'missing field'
							? "Table 'widgets' has no column 'label'."
							: 'scalar subquery body projects 2 columns; a scalar subquery yields one value.';
					const query =
						form === 'missing field'
							? createOrm({ schema: labels, adapter })
									.withSchema(SCHEMA)
									.select('widgets')
									.where(existsSubquery(missing))
							: createOrm({ schema: schema({ widgets: { id } }), adapter })
									.withSchema(SCHEMA)
									.select('widgets')
									.columns([source.select('widgets').limit(1).asExpr('copy')]);
					if (form === 'missing field')
						expect.soft(() => missing.dump()).toThrow(diagnostic);
					const submitted = vi.spyOn(client, 'query');
					try {
						await expect.soft(query.all()).rejects.toThrow(diagnostic);
						expect(submitted).not.toHaveBeenCalled();
					} finally {
						submitted.mockRestore();
					}
				});
			},
		);

		it('uses an issuer-only projection in a supported include filter', async () => {
			const issuingModel = schema({ visible_categories: { category_id: id } });
			const source = createOrm({
				schema: issuingModel,
				adapter: compileOnly(),
			});
			const target = createOrm({
				schema: categoryModel('size_id'),
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const query = (issuer: typeof source) =>
				target
					.select('widgets')
					.columns(['id'])
					.orderBy('id')
					.include('category', {
						join: 'left',
						where: inSubquery(
							'id',
							issuer.select('visible_categories').columns(['category_id']),
						),
					});
			expect(await query(source.withSchema(SCHEMA)).all()).toStrictEqual([
				{ id: 8, category: { id: 1, title: 'warm' } },
			]);
			expect(
				await target
					.select('widgets')
					.columns(['id'])
					.orderBy('id')
					.include('category', { join: 'left' })
					.all(),
			).toStrictEqual([
				{ id: 8, category: { id: 1, title: 'warm' } },
				{ id: 9, category: { id: 2, title: 'cool' } },
			]);
			expect(() => query(source).dump()).toThrow(/schema scope/);
		});

		it('uses the issuing model and scope in a FROM-less SELECT without compiler capture', async () => {
			const executing = createPgAdapter(await getTestPool(), {
				dbCasing: 'snake_case',
				deriveFkColumnName: (table) => `${table}_id`,
			});
			const target = createOrm({
				schema: labels,
				adapter: executing,
			}).withSchema(SCHEMA);
			const issuer = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			});
			const scalar = (o: typeof issuer) =>
				o.select('widgets').columns(['description']).where(eq('id', 9));
			expect(
				await target
					.selectExpression(scalar(issuer.withSchema(SCHEMA)))
					.execute(),
			).toStrictEqual([{ description: 'description-9' }]);
			expect(() => target.selectExpression(scalar(issuer))).toThrow(
				/schema scope/,
			);
		});

		it('checks the context of a builder below another issued scalar', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const issuer = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			});
			const query = (o: typeof issuer) => {
				const inner = o
					.select('widgets')
					.columns(['description'])
					.where(eq('id', 9));
				const middle = target
					.select('widgets')
					.columns([inner.asExpr('description')])
					.where(eq('id', 8));
				return target
					.select('widgets')
					.columns([middle.asExpr('copy')])
					.where(eq('id', 8));
			};
			expect(await query(issuer.withSchema(SCHEMA)).all()).toStrictEqual([
				{ copy: 'description-9' },
			]);
			expect(() => query(issuer).dump()).toThrow(/schema scope/);
		});

		it('preserves the issuing context when the planner rewrites a scalar body', async () => {
			const model = categoryModel('size_id');
			const target = createOrm({
				schema: model,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const issuerModel = schema(
				{
					widgets: { id, size_id: ref('categories', { as: 'category' }) },
					categories: { id, title: 'text' },
				},
				undefined,
				{
					defaultFilters: { categories: eq('title', 'cool') },
				},
			);
			const issuer = createOrm({ schema: issuerModel, adapter: compileOnly() });
			const body = (o: typeof issuer) =>
				o
					.select('categories')
					.columns(['title'])
					.where(
						inSubquery(
							'id',
							subquery('widgets').select('size_id').where(eq('id', 8)),
						),
					)
					.limit(1);
			const control = target.selectExpression(body(issuer.withSchema(SCHEMA)));
			expect(control).toMatchObject({
				sql: 'SELECT (SELECT categories.title FROM one_ast_composition_e2e.categories WHERE categories.title = $1 AND EXISTS (SELECT 1 FROM one_ast_composition_e2e.widgets AS widgets_exists_0 WHERE categories.id = widgets_exists_0.size_id AND widgets_exists_0.id = $2) LIMIT 1)',
				parameters: ['cool', 8],
			});
			expect(await control.execute()).toStrictEqual([{ title: null }]);
			expect(() => target.selectExpression(body(issuer))).toThrow(
				/schema scope/,
			);
		});

		it('keeps an outer reference on the containing model and local fields on the issuing model', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(
					'UPDATE one_ast_composition_e2e.widgets SET label = $1 WHERE id = $2',
					['description-9', 8],
				);
				const target = createOrm({ schema: labels, adapter }).withSchema(
					SCHEMA,
				);
				const source = createOrm({
					schema: descriptions,
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const body = source
					.select('widgets')
					.columns(['description'])
					.where(eq('description', outerRef('label')));
				const query = target
					.select('widgets')
					.columns(['id', body.asExpr('copy')])
					.orderBy('id');
				expect(await query.all()).toStrictEqual([
					{ id: 8, copy: 'description-9' },
					{ id: 9, copy: null },
				]);
			});
		});

		it.each([true, false])(
			'checks the body accepted by the update hook (matching scope: %s)',
			async (compatible) => {
				await withBorrowed(async (client, adapter) => {
					const model = categoryModel('size_id');
					const issuer = createOrm({ schema: model, adapter: compileOnly() });
					const scopedIssuer = issuer.withSchema(SCHEMA);
					const body = (source: typeof issuer, id: number) =>
						source.select('widgets').columns(['id']).where(eq('id', id));
					const hook = vi.fn();
					const target = createOrm({
						schema: model,
						adapter,
						hooks: createHookManager().beforeMutation((context) => {
							hook(context);
							return {
								...context,
								data: { size_id: body(compatible ? scopedIssuer : issuer, 9) },
							} as typeof context;
						}),
					}).withSchema(SCHEMA);
					const candidate = target
						.update('widgets')
						.set({ size_id: body(compatible ? issuer : scopedIssuer, 8) })
						.where(eq('id', 8))
						.returning(['id', 'size_id']);
					const submitted = vi.spyOn(client, 'query');
					try {
						if (compatible) {
							expect(await candidate.execute()).toStrictEqual([
								{ id: 8, size_id: 9 },
							]);
							expect(submitted).toHaveBeenCalledWith(
								expect.objectContaining({
									text: `UPDATE ${SCHEMA}.widgets SET size_id = (SELECT widgets_1.id FROM ${SCHEMA}.widgets AS widgets_1 WHERE widgets_1.id = $1) WHERE widgets.id = $2 RETURNING widgets.id AS id, widgets.size_id AS size_id`,
									values: [9, 8],
									rowMode: 'array',
								}),
							);
						} else {
							await expect(candidate.execute()).rejects.toThrow(/schema scope/);
							expect(submitted).not.toHaveBeenCalled();
						}
						expect(hook).toHaveBeenCalledTimes(1);
					} finally {
						submitted.mockRestore();
					}
				});
			},
		);

		it.each([true, false])(
			'checks the body accepted by the read hook (matching scope: %s)',
			async (compatible) => {
				await withBorrowed(async (client, adapter) => {
					const issuer = createOrm({ schema: labels, adapter: compileOnly() });
					const unqualified = existsSubquery(
						issuer.select('widgets').where(eq('id', -1)),
					);
					const matching = existsSubquery(
						issuer.withSchema(SCHEMA).select('widgets').where(eq('id', 8)),
					);
					const hook = vi.fn((context: QueryHookContext) => ({
						...context,
						intent: {
							...context.intent,
							where: compatible ? matching : unqualified,
						},
					}));
					const target = createOrm({
						schema: labels,
						adapter,
						hooks: createHookManager().beforeQuery(hook),
					}).withSchema(SCHEMA);
					const candidate = target
						.select('widgets')
						.columns(['id'])
						.where(compatible ? unqualified : matching)
						.where(eq('id', 8))
						.orderBy('id');
					const submitted = vi.spyOn(client, 'query');
					try {
						if (compatible) {
							expect(await candidate.all()).toStrictEqual([
								{ id: 8 },
								{ id: 9 },
							]);
						} else {
							await expect(candidate.all()).rejects.toThrow(/schema scope/);
							expect(submitted).not.toHaveBeenCalled();
						}
						expect(hook).toHaveBeenCalledTimes(1);
					} finally {
						submitted.mockRestore();
					}
				});
			},
		);

		it.each([true, false])(
			'keeps policy only for an issued body retained by the hook (shallow copy: %s)',
			async (shallow) => {
				const tables = {
					widgets: { id },
					categories: { id, title: 'text' },
				} as const;
				const source = createOrm({
					schema: schema(tables, undefined, {
						defaultFilters: { categories: eq('title', 'warm') },
					}),
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const hook = vi.fn((context: QueryHookContext) => ({
					...context,
					intent: shallow
						? { ...context.intent }
						: structuredClone(context.intent),
				}));
				const target = createOrm({
					schema: schema(tables, undefined, {
						defaultFilters: { categories: eq('title', 'cool') },
					}),
					adapter: await getTestAdapter(),
					hooks: createHookManager().beforeQuery(hook),
				}).withSchema(SCHEMA);
				const body = source.select('categories').where(eq('id', 1));
				const rows = await target
					.select('widgets')
					.columns(['id'])
					.where(eq('id', 8))
					.where(existsSubquery(body))
					.all();
				expect(rows).toStrictEqual(shallow ? [{ id: 8 }] : []);
				expect(hook).toHaveBeenCalledTimes(1);
			},
		);

		it('lets a CTE choose whether PostgreSQL keeps it apart (#1735)', async () => {
			await withBorrowed(async (client, adapter) => {
				const orm = createOrm({
					schema: schema({ nodes: { id, parent_id: 'integer' } }),
					adapter,
				}).withSchema(SCHEMA);
				const run = async (reads: 1 | 2, materialized?: boolean) => {
					const query = orm
						.withCte('picked', { materialized })
						.as(orm.select('nodes').columns(['id', 'parent_id']))
						.query((db) => {
							const once = db
								.select('picked')
								.columns(['id', 'parent_id'])
								.where(gte('id', 5))
								.orderBy('id');
							return reads === 1
								? once
								: once.join('picked', {
										as: 'again',
										on: eq('picked.id', exprRef('again.id')),
									});
						});
					const submitted = vi.spyOn(client, 'query');
					let statement: { text: string; values: unknown[] };
					try {
						expect(await query.all()).toStrictEqual([
							{ id: 5, parent_id: 4 },
							{ id: 6, parent_id: 5 },
						]);
						const statements = submitted.mock.calls
							.map(([config]) => config as unknown as typeof statement)
							.filter(({ text }) => text?.startsWith('WITH picked AS '));
						expect(statements).toHaveLength(1);
						statement = statements[0] as typeof statement;
					} finally {
						submitted.mockRestore();
					}
					const { rows } = await client.query(
						`EXPLAIN (FORMAT JSON) ${statement.text}`,
						statement.values,
					);
					const keptApart = (node: {
						'Node Type': string;
						'CTE Name'?: string;
						Plans?: never[];
					}): boolean =>
						(node['Node Type'] === 'CTE Scan' &&
							node['CTE Name'] === 'picked') ||
						(node.Plans ?? []).some(keptApart);
					return keptApart(rows[0]['QUERY PLAN'][0].Plan);
				};
				expect({
					onceDefault: await run(1),
					onceKept: await run(1, true),
					twiceDefault: await run(2),
					twiceMerged: await run(2, false),
				}).toStrictEqual({
					onceDefault: false,
					onceKept: true,
					twiceDefault: true,
					twiceMerged: false,
				});
			});
		});

		it('executes an INSERT that ends a chain with the choice of its CTE (#1735)', async () => {
			await withBorrowed(async (client, adapter) => {
				const orm = createOrm({
					schema: schema({ widgets: { id }, widget_archive: { id } }),
					adapter,
				}).withSchema(SCHEMA);
				const submitted = vi.spyOn(client, 'query');
				try {
					expect(
						await orm
							.withCte('candidate', { materialized: true })
							.as(orm.select('widgets').columns(['id']).where(eq('id', 8)))
							.query((db) =>
								db
									.insert('widget_archive')
									.from('candidate', { columns: ['id'] })
									.returning(['id']),
							)
							.execute(),
					).toStrictEqual([{ id: 8 }]);
					expect(submitted).toHaveBeenCalledWith(
						expect.objectContaining({
							text: `INSERT INTO ${SCHEMA}.widget_archive (id) WITH candidate AS MATERIALIZED (SELECT widgets.id FROM ${SCHEMA}.widgets WHERE widgets.id = $1) SELECT candidate.id FROM candidate RETURNING widget_archive.id AS id`,
							values: [8],
						}),
					);
				} finally {
					submitted.mockRestore();
				}
			});
		});

		it.each([false, true])(
			'checks the CTE body of a chain that closes with an INSERT (matching scope: %s)',
			async (compatible) => {
				await withBorrowed(async (client, adapter) => {
					const model = schema({ widgets: { id }, widget_archive: { id } });
					const issuer = createOrm({ schema: model, adapter: compileOnly() });
					const target = createOrm({ schema: model, adapter }).withSchema(
						SCHEMA,
					);
					const body = (compatible ? issuer.withSchema(SCHEMA) : issuer)
						.select('widgets')
						.columns(['id'])
						.where(eq('id', 8));
					const mutation = target
						.withCte('candidate')
						.as(body)
						.query((db) =>
							db
								.insert('widget_archive')
								.from('candidate', { columns: ['id'] })
								.returning(['id']),
						);
					const submitted = vi.spyOn(client, 'query');
					try {
						if (compatible) {
							expect(await mutation.execute()).toStrictEqual([{ id: 8 }]);
							expect(submitted).toHaveBeenCalledWith(
								expect.objectContaining({
									text: `INSERT INTO ${SCHEMA}.widget_archive (id) WITH candidate AS (SELECT widgets.id FROM ${SCHEMA}.widgets WHERE widgets.id = $1) SELECT candidate.id FROM candidate RETURNING widget_archive.id AS id`,
									values: [8],
									rowMode: 'array',
								}),
							);
						} else {
							await expect(mutation.execute()).rejects.toThrow(/schema scope/);
							expect(submitted).not.toHaveBeenCalled();
						}
					} finally {
						submitted.mockRestore();
					}
				});
			},
		);

		it('uses each recursive arm’s issuing model (#1134)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const anchor = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const step = createOrm({
				schema: edges,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const query = target
				.recursive('tree', {
					base: anchor
						.select('widgets')
						.columns(['id', 'description'])
						.where(eq('id', 9)),
					step: step
						.select('widget_edges')
						.columns([
							exprRef('widget_edges.to_id').as('id'),
							exprRef('widget_edges.note').as('description'),
						])
						.join('tree', {
							on: eq('widget_edges.from_id', exprRef('tree.id')),
						}),
				})
				.orderBy('id');
			expect(await query.all()).toStrictEqual([
				{ id: 8, description: 'edge-8' },
				{ id: 9, description: 'description-9' },
			]);
		});

		it('uses the issuing relation in a planned recursive start predicate', async () => {
			await withBorrowed(async (_, adapter) => {
				const model = categoryModel('size_id').model;
				const source = createOrm({
					schema: categoryModel('color_id'),
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const body = source
					.select('widgets')
					.columns(['id'])
					.where(exists('category', { where: eq('title', 'warm') }));
				const report = planRecursive(
					{
						type: 'recursive',
						cteName: 'tree',
						start: {
							from: 'widgets',
							nodeIdExpr: { kind: 'column', name: 'id' },
							where: inSubquery('id', body),
						},
						traversal: {
							kind: 'adjacency',
							nodeTable: 'widgets',
							nodeId: 'id',
							parentId: 'size_id',
							direction: 'descendants',
						},
						maxDepth: 1,
					},
					model,
				);
				const compiled = adapter.compileRecursive(report, model, {
					schemaName: SCHEMA,
				});
				expect(await adapter.execute(compiled)).toStrictEqual([{ id: 9 }]);
			});
		});

		it('compiles an issued binding under its own declared model', async () => {
			const issuer = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const { intent } = issuer
				.withCte('body')
				.as(issuer.select('widgets').columns(['description']))
				.query((db) => db.select('body'))
				.dump();
			const body = intent.ctes[0];
			if (body?.kind !== 'simpleCte')
				throw new Error('Expected the issued CTE body.');
			const adapter = await getTestAdapter();
			const program: CompiledNqlQuery = {
				bindings: new Map([['body', body.query]]),
				query: {
					type: 'select',
					from: 'body',
					select: { type: 'fields', fields: ['description'] },
					orderBy: [{ field: 'description', direction: 'asc' }],
				},
			};
			expect(() =>
				adapter.compile(program, {
					model: labels.model,
					schemaName: 'pg_temp',
				}),
			).toThrow(
				'the issued builder schema scope must match the statement schema scope',
			);
			const compiled = adapter.compile(program, {
				model: labels.model,
				schemaName: SCHEMA,
			});
			expect(await adapter.execute(compiled)).toStrictEqual([
				{ description: 'description-8' },
				{ description: 'description-9' },
			]);
		});

		it('guards a native array with the type of the issuing model', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TEMP TABLE native_seed (id int4, tags text[]) ON COMMIT DROP;
					INSERT INTO native_seed VALUES (1, NULL);
				`);
				const definition = schema({
					native_seed: { id, tags: { type: 'text', dbType: 'text[]' } },
				});
				const containing = schema({
					native_seed: { id, tags: { type: 'integer', dbType: 'int4[]' } },
				});
				const issuer = createOrm({
					schema: definition,
					adapter: compileOnly(),
				});
				const parsed = compileNql(
					'native_seed | select coalesce(tags, :fallback) as v',
					definition.model,
					undefined,
					{ params: { fallback: ['fallback', null] } },
				);
				const selection = parsed.ast?.query?.select;
				if (
					selection?.type !== 'expressions' ||
					selection.columns[0] === undefined
				)
					throw new Error(JSON.stringify(parsed.errors));
				const issued = issuer
					.select('native_seed')
					.columns([new ExpressionRef(selection.columns[0])])
					.asExpr('read').intent;
				if (issued.kind !== 'subquery')
					throw new Error('Expected the issued read.');
				const compiled = adapter.compile(
					{
						bindings: new Map([['early', issued.query]]),
						query: {
							type: 'select',
							from: 'early',
							select: { type: 'fields', fields: ['v'] },
						},
					},
					{ model: containing.model },
				);
				expect(compiled.sql).toContain(
					arrayNullGuard('$1', 'text[]', 'coalesce'),
				);
				expect(compiled.parameters).toStrictEqual([['fallback', null]]);
				expect(await adapter.execute(compiled)).toStrictEqual([
					{ v: ['fallback', null] },
				]);
				await client.query('SET LOCAL array_nulls = off');
				await expect(adapter.execute(compiled)).rejects.toMatchObject({
					code: '22P02',
					message: expect.stringContaining(
						'coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
					),
				});
			});
		});

		it.each(['issuing', 'containing'] as const)(
			'compares an enum with the declaration of the issuing model when the %s one lists it',
			async (listed) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TYPE ${SCHEMA}.stage AS ENUM ('ready', 'deleted');
					CREATE TABLE ${SCHEMA}.jobs (id int4, stage ${SCHEMA}.stage);
					INSERT INTO ${SCHEMA}.jobs VALUES (1, 'ready'), (2, 'deleted');
				`);
					const tables = {
						jobs: { id, stage: { type: 'text', dbType: `${SCHEMA}.stage` } },
					} as const;
					const issuing = schema(tables);
					const containing = schema(tables);
					const [right, wrong] =
						listed === 'issuing'
							? [issuing, containing]
							: [containing, issuing];
					Object.assign(right.model, {
						enums: new Map([
							[
								'stage',
								{ schema: SCHEMA, name: 'stage', values: ['ready', 'deleted'] },
							],
						]),
					});
					Object.assign(wrong.model, {
						enums: new Map([
							['stage', { schema: 'other', name: 'stage', values: ['ready'] }],
						]),
					});
					const issuer = createOrm({
						schema: issuing,
						adapter: compileOnly(),
					}).withSchema(SCHEMA);
					const issued = issuer
						.select('jobs')
						.columns(['id'])
						.where(eq('stage', 'ready'))
						.asExpr('read').intent;
					if (issued.kind !== 'subquery')
						throw new Error('Expected the issued read.');
					const compiled = adapter.compile(
						{
							bindings: new Map([['early', issued.query]]),
							query: {
								type: 'select',
								from: 'early',
								select: { type: 'fields', fields: ['id'] },
							},
						},
						{ model: containing.model, schemaName: SCHEMA },
					);
					expect(compiled.sql).toBe(
						`WITH early AS (SELECT jobs.id FROM one_ast_composition_e2e.jobs WHERE jobs.stage = ${listed === 'issuing' ? '$1' : 'CASE WHEN false THEN jobs.stage ELSE $1 END'}) SELECT early.id FROM early`,
					);
					expect(compiled.parameters).toStrictEqual(['ready']);
					expect(await adapter.execute(compiled)).toStrictEqual([{ id: 1 }]);
				});
			},
		);

		it.each(['immediate', 'deferred'] as const)(
			'keeps main’s %s UUID proof on a conflicting issued source',
			async (proof) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
						CREATE TEMP TABLE token_seed (id int4, token uuid) ON COMMIT DROP;
						CREATE TEMP TABLE token_audit (id int4 PRIMARY KEY, token uuid) ON COMMIT DROP;
						INSERT INTO token_seed VALUES
							(3, '00000000-0000-0000-0000-000000000003'),
							(4, '00000000-0000-0000-0000-000000000004');
					`);
					const text = { id, token: { type: 'text', dbType: 'text' } } as const;
					const definition = schema({
						token_seed: text,
						token_audit: {
							id,
							token: { type: 'uuid', dbType: 'pg_catalog.uuid' },
						},
						s: text,
					});
					const issuer = createOrm({
						schema: schema({
							token_seed: {
								id,
								token: { type: 'uuid', dbType: 'pg_catalog.uuid' },
							},
						}),
						adapter: compileOnly(),
					});
					const source = issuer
						.select('token_seed')
						.columns(['id', 'token'])
						.asExpr('read').intent;
					if (source.kind !== 'subquery')
						throw new Error('Expected the issued read.');
					const read = (from: string): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields: ['id'] },
					});
					const mutation = {
						type: 'insert_from' as const,
						table: 'token_audit',
						source: 's',
						sourceQuery: source.query,
						columns: ['id', 'token'],
						returning: ['id'],
						where: any('token', ['00000000-0000-0000-0000-000000000003']),
					};
					const program: CompiledNqlQuery =
						proof === 'immediate'
							? { mutation }
							: {
									bindings: new Map([['written', read('token_audit')]]),
									mutationBindings: new Map([['written', mutation]]),
									cteQuery: {
										kind: 'cteQuery',
										ctes: [
											{
												kind: 'rawCte',
												name: 'walk',
												base: read('token_seed'),
												step: read('walk'),
												unionAll: false,
											},
										],
										query: read('written'),
									},
								};
					const compiled = adapter.compile(program, {
						model: definition.model,
					});
					expect(compiled.sql).toContain(
						'WHERE __dbsp_write_source_1.token = ANY (CAST($1 AS pg_catalog.uuid[])) RETURNING token_audit.id AS id',
					);
					expect(compiled.parameters).toStrictEqual([
						['00000000-0000-0000-0000-000000000003'],
					]);
					expect(await adapter.execute(compiled)).toStrictEqual([{ id: 3 }]);
					expect(
						(await client.query('SELECT id, token FROM token_audit')).rows,
					).toStrictEqual([
						{ id: 3, token: '00000000-0000-0000-0000-000000000003' },
					]);
				});
			},
		);

		it.each([
			{ layout: 'binding', issue: '#1450' },
			{ layout: 'final CTE', issue: '#1455' },
			{ layout: 'positional relay', issue: '#1455' },
		] as const)(
			'keeps main’s guard through a forward $layout ($issue)',
			async ({ layout }) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TEMP TABLE visible_rows (id int4, tags text[]) ON COMMIT DROP;
					INSERT INTO visible_rows VALUES (1, ARRAY['blue', NULL]), (2, NULL);
				`);
					const cols = {
						id,
						tags: { type: 'text', dbType: 'text[]' },
					} as const;
					const definition = schema({
						visible_rows: cols,
						later: cols,
						early: cols,
						merged: cols,
					});
					const issuer = createOrm({
						schema: definition,
						adapter: compileOnly(),
					});
					const reproject = issuer.select('later').columns(['id', 'tags']);
					const early = reproject.asExpr('read');
					const earlierPredicate = reproject
						.where(eq('tags', param(['blue', null])))
						.asExpr('read');
					const later = issuer
						.select('visible_rows')
						.columns([exprRef('id').as('id'), exprRef('tags').as('tags')])
						.asExpr('read');
					if (
						early.intent.kind !== 'subquery' ||
						later.intent.kind !== 'subquery' ||
						earlierPredicate.intent.kind !== 'subquery'
					)
						throw new Error('Expected the issued reads.');
					const parsed = compileNql(
						`${layout === 'positional relay' ? 'merged' : 'early'} | select id, coalesce(tags, :fallback) as v | order by id`,
						definition.model,
						undefined,
						{ params: { fallback: ['fallback', null] } },
					);
					if (!parsed.success || parsed.ast?.query === undefined)
						throw new Error(JSON.stringify(parsed.errors));
					const ids = (from: string): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields: ['id'] },
					});
					const ctes = [
						{
							kind: 'rawCte',
							name: 'walk',
							base: ids('visible_rows'),
							step: ids('walk'),
							unionAll: false,
						},
					] as const;
					const finalCtes =
						layout === 'binding'
							? ctes
							: [
									...ctes,
									...(layout === 'positional relay'
										? [
												{
													kind: 'rawCte' as const,
													name: 'merged',
													base: {
														type: 'select' as const,
														from: 'early',
														select: {
															type: 'fields' as const,
															fields: ['id', 'tags'],
														},
													},
													step: { ...later.intent.query, where: eq('id', -1) },
													unionAll: true,
												},
											]
										: []),
									{
										kind: 'simpleCte' as const,
										name: 'later',
										query: later.intent.query,
									},
								];
					const compiled = adapter.compile(
						{
							bindings: new Map([
								['early', early.intent.query],
								...(layout === 'binding'
									? [['later', later.intent.query] as const]
									: []),
							]),
							cteQuery: {
								kind: 'cteQuery',
								ctes: finalCtes,
								query: parsed.ast.query,
							},
						},
						{ model: definition.model },
					);
					expect(compiled.parameters).toStrictEqual(
						layout === 'positional relay'
							? [-1, ['fallback', null]]
							: [['fallback', null]],
					);
					const earlySql = 'early AS (SELECT later.id, later.tags FROM later)';
					const laterSql =
						'later AS (SELECT id AS id, tags AS tags FROM visible_rows)';
					const walkSql =
						'walk AS (SELECT visible_rows.id FROM visible_rows UNION SELECT walk.id FROM walk)';
					const mergeSql =
						'merged AS (SELECT early.id, early.tags FROM early UNION ALL SELECT id AS id, tags AS tags FROM visible_rows WHERE visible_rows.id = $1)';
					const expectedCtes = {
						binding: [earlySql, laterSql, walkSql],
						'final CTE': [earlySql, walkSql, laterSql],
						'positional relay': [earlySql, walkSql, mergeSql, laterSql],
					}[layout];
					const relation = layout === 'positional relay' ? 'merged' : 'early';
					const coalesceGuard = arrayNullGuard(
						layout === 'positional relay' ? '$2' : '$1',
						'text[]',
						'coalesce',
					);
					expect(compiled.sql).toBe(
						`WITH RECURSIVE ${expectedCtes.join(', ')} SELECT ${relation}.id, COALESCE(${relation}.tags, ${coalesceGuard}) AS v FROM ${relation} ORDER BY ${relation}.id ASC`,
					);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ id: 1, v: ['blue', null] },
						{ id: 2, v: ['fallback', null] },
					]);
					const first = ['early', earlierPredicate.intent.query] as const;
					const second = ['later', later.intent.query] as const;
					const equality =
						layout === 'binding'
							? [
									[first, second],
									[second, first],
								].map((bindings) =>
									adapter.compile(
										{
											bindings: new Map(bindings),
											cteQuery: { kind: 'cteQuery', ctes, query: ids('early') },
										},
										{ model: definition.model },
									),
								)
							: [];
					const equalityGuard = arrayNullGuard('$1', 'text[]', 'comparison');
					const equalitySql = `early AS (SELECT later.id, later.tags FROM later WHERE later.tags = ${equalityGuard})`;
					for (const [index, query] of equality.entries()) {
						expect(query.parameters).toStrictEqual([['blue', null]]);
						const bindingSql =
							index === 0 ? [equalitySql, laterSql] : [laterSql, equalitySql];
						expect(query.sql).toBe(
							`WITH RECURSIVE ${bindingSql.join(', ')}, ${walkSql} SELECT early.id FROM early`,
						);
						expect(await adapter.execute(query)).toStrictEqual([{ id: 1 }]);
					}
					await client.query('SET LOCAL array_nulls = off');
					await expect(adapter.execute(compiled)).rejects.toMatchObject({
						code: '22P02',
						message: expect.stringContaining(
							'coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
						),
					});
					for (const query of equality) {
						await expect(adapter.execute(query)).rejects.toMatchObject({
							code: '22P02',
							message: expect.stringContaining(
								'comparison: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
							),
						});
					}
				});
			},
		);

		it.each([
			{
				leftType: 'text[]',
				rightType: 'TEXT[]',
				guardType: 'text[]',
				issue: '#1451',
			},
			{
				leftType: 'pg_catalog.text[]',
				rightType: 'pg_catalog._text',
				guardType: 'pg_catalog.text[]',
				issue: '#1456',
			},
			{
				leftType: 'varchar(8)[]',
				rightType: 'varchar(32)[]',
				guardType: 'pg_catalog.varchar[]',
				issue: '#1457',
			},
		])(
			'guards local positional arrays for $leftType and $rightType ($issue)',
			async ({ leftType, rightType, guardType }) => {
				await withBorrowed(async (client, adapter) => {
					if (guardType === 'pg_catalog.varchar[]') {
						await client.query(`
						CREATE TEMP TABLE review_left (id int4, tags varchar(8)[]) ON COMMIT DROP;
						CREATE TEMP TABLE review_right (id int4, tags varchar(32)[]) ON COMMIT DROP;
						INSERT INTO review_left VALUES (1, ARRAY['blue', NULL]);
					`);
					} else {
						await client.query(`
						CREATE TEMP TABLE review_left (id int4, tags text[]) ON COMMIT DROP;
						CREATE TEMP TABLE review_right (id int4, tags text[]) ON COMMIT DROP;
						INSERT INTO review_left VALUES (1, ARRAY['blue', NULL]);
					`);
					}
					await client.query('INSERT INTO review_right VALUES (2, NULL)');
					const definition = schema({
						review_left: { id, tags: { type: 'text', dbType: leftType } },
						review_right: { id, tags: { type: 'text', dbType: rightType } },
						merged: { id, tags: { type: 'text', dbType: 'text[]' } },
					});
					const issuer = createOrm({
						schema: definition,
						adapter: compileOnly(),
					});
					const left = issuer
						.select('review_left')
						.columns(['id', 'tags'])
						.asExpr('read');
					const right = issuer
						.select('review_right')
						.columns(['id', 'tags'])
						.asExpr('read');
					if (
						left.intent.kind !== 'subquery' ||
						right.intent.kind !== 'subquery'
					)
						throw new Error('Expected the issued arms.');
					const parsed = compileNql(
						'merged | select id, coalesce(tags, :fallback) as v | order by id',
						definition.model,
						undefined,
						{ params: { fallback: ['fallback', null] } },
					);
					if (!parsed.success || parsed.ast?.query === undefined)
						throw new Error(JSON.stringify(parsed.errors));
					const compiled = adapter.compile(
						{
							cteQuery: {
								kind: 'cteQuery',
								ctes: [
									{
										kind: 'rawCte',
										name: 'merged',
										base: left.intent.query,
										step: right.intent.query,
										unionAll: true,
									},
								],
								query: parsed.ast.query,
							},
						},
						{ model: definition.model },
					);
					expect(compiled.parameters).toStrictEqual([['fallback', null]]);
					expect(compiled.sql).toBe(
						"WITH RECURSIVE merged AS (SELECT review_left.id, review_left.tags FROM review_left UNION ALL SELECT review_right.id, review_right.tags FROM review_right) SELECT merged.id, (SELECT __dbsp_array_result.value FROM (SELECT COALESCE(merged.tags, $1) AS value) AS __dbsp_array_result WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS v FROM merged ORDER BY merged.id ASC",
					);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ id: 1, v: ['blue', null] },
						{ id: 2, v: ['fallback', null] },
					]);
					await client.query('SET LOCAL array_nulls = off');
					await expect(adapter.execute(compiled)).rejects.toMatchObject({
						code: '22P02',
						message: expect.stringContaining(
							'coalesce: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
						),
					});
				});
			},
		);

		it.each([
			{ explicit: false, scenario: 'rejects unknown aliases (#1454)' },
			{ explicit: true, scenario: 'reads explicit SQL aliases (#1461)' },
		])(
			'$scenario in a forward recursive binding',
			async ({ explicit: isExplicit }) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TEMP TABLE named_seed (id int4, value_key text, tags text[]) ON COMMIT DROP;
					INSERT INTO named_seed VALUES (1, 'blue', ARRAY['blue']), (2, 'red', ARRAY['red']);
				`);
					const cols = {
						id,
						valueKey: 'text',
						tags: { type: 'text', dbType: 'text[]' },
					} as const;
					const definition = schema({
						named_seed: cols,
						later: cols,
						early: cols,
					});
					const issuer = createOrm({
						schema: definition,
						adapter: compileOnly(),
					});
					const candidate = (forward: boolean, predicate = false) => {
						const select = issuer.select('later').columns(['id', 'valueKey']);
						const early = (
							predicate
								? select
										.columns(['id'])
										.where(eq('tags', param(['blue', null])))
								: select
						).asExpr('read').intent;
						const base = issuer.select('named_seed');
						const later = (
							isExplicit
								? base.columns([
										exprRef('id').as('id'),
										exprRef('valueKey').as('valueKey'),
									])
								: base.columns([
										exprRef('id').as('id'),
										exprRef('valueKey'),
										...(predicate ? [exprRef('tags')] : []),
									])
						).asExpr('read').intent;
						if (early.kind !== 'subquery' || later.kind !== 'subquery')
							throw new Error('Expected the issued reads.');
						const bindings = new Map<string, QueryIntent>(
							forward
								? [
										['early', early.query],
										['later', later.query],
									]
								: [
										['later', later.query],
										['early', early.query],
									],
						);
						const ids = (from: string): QueryIntent => ({
							type: 'select',
							from,
							select: { type: 'fields', fields: ['id'] },
						});
						return adapter.compile(
							{
								bindings,
								cteQuery: {
									kind: 'cteQuery',
									ctes: [
										{
											kind: 'rawCte',
											name: 'walk',
											base: ids('named_seed'),
											step: ids('walk'),
											unionAll: false,
										},
									],
									query: {
										type: 'select',
										from: 'early',
										select: {
											type: 'fields',
											fields: predicate ? ['id'] : ['id', 'valueKey'],
										},
										orderBy: [{ field: 'id', direction: 'asc' }],
									},
								},
							},
							{ model: definition.model },
						);
					};
					let sql: string;
					if (isExplicit) {
						sql =
							'WITH RECURSIVE early AS (SELECT later.id, later."valueKey" FROM later), later AS (SELECT id AS id, value_key AS "valueKey" FROM named_seed), walk AS (SELECT named_seed.id FROM named_seed UNION SELECT walk.id FROM walk) SELECT early.id, early."valueKey" FROM early ORDER BY early.id ASC';
					} else {
						const sent = vi.spyOn(client, 'query');
						try {
							expect(() => candidate(true)).toThrow(
								"The emitted name of recursive binding 'later.valueKey' is unavailable",
							);
							expect(() => candidate(true, true)).toThrow(
								"The emitted name of recursive binding 'later.tags' is unavailable",
							);
							expect(sent).not.toHaveBeenCalled();
						} finally {
							sent.mockRestore();
						}
						sql =
							'WITH RECURSIVE later AS (SELECT id AS id, value_key FROM named_seed), early AS (SELECT later.id, later.value_key FROM later), walk AS (SELECT named_seed.id FROM named_seed UNION SELECT walk.id FROM walk) SELECT early.id, early.value_key FROM early ORDER BY early.id ASC';
					}
					const compiled = candidate(isExplicit);
					expect(compiled.sql).toBe(sql);
					expect(compiled.parameters).toStrictEqual([]);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ id: 1, valueKey: 'blue' },
						{ id: 2, valueKey: 'red' },
					]);
				});
			},
		);

		it('reads a later final CTE instead of its physical homonym (#1466)', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TABLE ${SCHEMA}.forward_seed (id int4);
					CREATE TABLE ${SCHEMA}.later (id int4);
					INSERT INTO ${SCHEMA}.forward_seed VALUES (1);
					INSERT INTO ${SCHEMA}.later VALUES (2);
				`);
				const definition = schema({ forward_seed: { id }, later: { id } });
				const issuer = createOrm({
					schema: definition,
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const first = issuer
					.select('later')
					.columns(['id'])
					.asExpr('read').intent;
				const second = issuer
					.select('forward_seed')
					.columns([exprRef('id').as('id')])
					.asExpr('read').intent;
				if (first.kind !== 'subquery' || second.kind !== 'subquery')
					throw new Error('Expected the issued reads.');
				const read = (from: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: ['id'] },
				});
				const compile = (recursive: boolean) =>
					adapter.compileCteQuery(
						{
							kind: 'cteQuery',
							ctes: [
								{ kind: 'simpleCte', name: 'early', query: first.query },
								{ kind: 'simpleCte', name: 'later', query: second.query },
								...(recursive
									? [
											{
												kind: 'rawCte' as const,
												name: 'walk',
												base: read('forward_seed'),
												step: read('walk'),
												unionAll: false,
											},
										]
									: []),
							],
							query: read('early'),
						},
						{ model: definition.model, schemaName: SCHEMA },
					);
				const ordered = compile(false);
				expect(ordered.sql).toBe(
					'WITH early AS (SELECT later.id FROM one_ast_composition_e2e.later), later AS (SELECT id AS id FROM one_ast_composition_e2e.forward_seed) SELECT early.id FROM early',
				);
				expect(ordered.parameters).toStrictEqual([]);
				expect(await adapter.execute(ordered)).toStrictEqual([{ id: 2 }]);
				const recursive = compile(true);
				expect(recursive.sql).toBe(
					'WITH RECURSIVE early AS (SELECT later.id FROM later), later AS (SELECT id AS id FROM one_ast_composition_e2e.forward_seed), walk AS (SELECT forward_seed.id FROM one_ast_composition_e2e.forward_seed UNION SELECT walk.id FROM walk) SELECT early.id FROM early',
				);
				expect(recursive.parameters).toStrictEqual([]);
				expect(await adapter.execute(recursive)).toStrictEqual([{ id: 1 }]);
			});
		});

		it('keeps final recursive names in a copied parent around an issued scalar (#1468)', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TABLE ${SCHEMA}.seed (id int4, value_key int4);
					CREATE TABLE ${SCHEMA}.later (id int4, value_key int4);
					INSERT INTO ${SCHEMA}.seed VALUES (1, 11);
					INSERT INTO ${SCHEMA}.later VALUES (2, 22);
				`);
				const cols = { id, valueKey: id };
				const definition = schema({ seed: cols, later: cols });
				const issuer = createOrm({
					schema: definition,
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const scalar = issuer
					.select('later')
					.columns(['valueKey'])
					.limit(1)
					.asExpr('copy');
				const parent = issuer
					.select('seed')
					.columns([scalar])
					.asExpr('read').intent;
				const later = issuer
					.select('seed')
					.columns([exprRef('valueKey').as('valueKey')])
					.asExpr('read').intent;
				if (parent.kind !== 'subquery' || later.kind !== 'subquery')
					throw new Error('Expected the issued reads.');
				const read = (from: string, field: string): QueryIntent => ({
					type: 'select',
					from,
					select: { type: 'fields', fields: [field] },
				});
				for (const first of [parent.query, { ...parent.query }]) {
					const compiled = adapter.compileCteQuery(
						{
							kind: 'cteQuery',
							ctes: [
								{ kind: 'simpleCte', name: 'early', query: first },
								{ kind: 'simpleCte', name: 'later', query: later.query },
								{
									kind: 'rawCte',
									name: 'walk',
									base: read('seed', 'id'),
									step: read('walk', 'id'),
									unionAll: false,
								},
							],
							query: read('early', 'copy'),
						},
						{ model: definition.model, schemaName: SCHEMA },
					);
					expect(compiled.sql).toBe(
						'WITH RECURSIVE early AS (SELECT (SELECT later."valueKey" FROM later LIMIT 1) AS copy FROM one_ast_composition_e2e.seed), later AS (SELECT value_key AS "valueKey" FROM one_ast_composition_e2e.seed), walk AS (SELECT seed.id FROM one_ast_composition_e2e.seed UNION SELECT walk.id FROM walk) SELECT early.copy FROM early',
					);
					expect(compiled.parameters).toStrictEqual([]);
					expect(await adapter.execute(compiled)).toStrictEqual([{ copy: 11 }]);
				}
			});
		});

		it.each([
			{ layout: 'simple', params: [], rows: [{ valueKey: 11 }] },
			{ layout: 'anchor', params: [], rows: [{ valueKey: 11 }] },
			{ layout: 'step', params: [], rows: [{ valueKey: 1 }, { valueKey: 11 }] },
			{ layout: 'positional producer', params: [-1], rows: [{ valueKey: 11 }] },
			{
				layout: 'unnest producer',
				params: [[11]],
				rows: [{ valueKey: 11, rowIndex: 0n }],
			},
			{
				layout: 'aggregate alias (#1467)',
				params: [],
				rows: [{ valueKey: 1n }],
			},
			{
				layout: 'retained duplicate alias (#1467)',
				params: [],
				rows: [{ valueKey: 11 }],
			},
		] as const)(
			'uses the explicit SQL spelling in the forward $layout CTE layout',
			async ({ layout, params, rows }) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TABLE ${SCHEMA}.seed (id int4, value_key int4);
					CREATE TABLE ${SCHEMA}.later (id int4, value_key int4);
					INSERT INTO ${SCHEMA}.seed VALUES (1, 11);
					INSERT INTO ${SCHEMA}.later VALUES (2, 22);
				`);
					const fields = { id, valueKey: id, rowIndex: id };
					const definition = schema({
						seed: fields,
						later: fields,
						walk: fields,
					});
					const issuer = createOrm({
						schema: definition,
						adapter: compileOnly(),
					}).withSchema(SCHEMA);
					const issued = (
						builder: ReturnType<typeof issuer.select>,
					): QueryIntent => {
						const body = builder.asExpr('read').intent;
						if (body.kind !== 'subquery')
							throw new Error('Expected the issued read.');
						return body.query;
					};
					const read = (from: string, fields: string[]): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields },
					});
					const keys: ('valueKey' | 'rowIndex')[] =
						layout === 'unnest producer'
							? ['valueKey', 'rowIndex']
							: ['valueKey'];
					const reader = issued(issuer.select('later').columns(keys));
					const seed = issuer.select('seed');
					const aliased = issued(
						seed.columns([exprRef('valueKey').as('valueKey')]),
					);
					const simple = (name: string, query: QueryIntent) => ({
						kind: 'simpleCte' as const,
						name,
						query,
					});
					const walk = {
						kind: 'rawCte' as const,
						name: 'walk',
						base: read('seed', ['id']),
						step: read('walk', ['id']),
						unionAll: false,
					};
					const options = { model: definition.model, schemaName: SCHEMA };
					const compile = (producer: QueryIntent) => {
						const later = simple('later', producer);
						return adapter.compileCteQuery(
							{
								kind: 'cteQuery',
								ctes: [simple('early', reader), later, walk],
								query: read('early', keys),
							},
							options,
						);
					};
					let ctes: CteQueryIntent['ctes'];
					let outer = read('early', keys);
					let expectedSql: string;
					const tail =
						'walk AS (SELECT seed.id FROM one_ast_composition_e2e.seed UNION SELECT walk.id FROM walk) SELECT early."valueKey" FROM early';
					switch (layout) {
						case 'anchor':
						case 'step': {
							const anchor = layout === 'anchor';
							ctes = [
								{
									...walk,
									base: anchor
										? reader
										: issued(seed.columns([exprRef('id').as('valueKey')])),
									step: anchor
										? issued(issuer.select('walk').columns(keys))
										: reader,
								},
								simple('later', aliased),
							];
							outer = {
								...read('walk', keys),
								orderBy: [{ field: 'valueKey', direction: 'asc' }],
							};
							const arms = anchor
								? 'SELECT later."valueKey" FROM later UNION SELECT walk."valueKey" FROM walk'
								: 'SELECT id AS "valueKey" FROM one_ast_composition_e2e.seed UNION SELECT later."valueKey" FROM later';
							expectedSql =
								'WITH RECURSIVE walk AS (' +
								arms +
								'), later AS (SELECT value_key AS "valueKey" FROM one_ast_composition_e2e.seed) SELECT walk."valueKey" FROM walk ORDER BY walk."valueKey" ASC';
							break;
						}
						case 'positional producer':
							ctes = [
								simple('early', reader),
								{
									...walk,
									name: 'later',
									base: aliased,
									step: issued(
										seed
											.where(eq('id', -1))
											.columns([exprRef('valueKey').as('otherKey')]),
									),
								},
							];
							expectedSql =
								'WITH RECURSIVE early AS (SELECT later."valueKey" FROM later), later AS (SELECT value_key AS "valueKey" FROM one_ast_composition_e2e.seed UNION SELECT value_key AS "otherKey" FROM one_ast_composition_e2e.seed WHERE seed.id = $1) SELECT early."valueKey" FROM early';
							break;
						case 'unnest producer':
							ctes = [
								simple('early', reader),
								{
									kind: 'unnestCte',
									name: 'later',
									columns: { valueKey: [11] },
									types: { valueKey: 'int4' },
									indexColumn: 'rowIndex',
								},
								walk,
							];
							expectedSql =
								'WITH RECURSIVE early AS (SELECT later."valueKey", later."rowIndex" FROM later), later AS (SELECT t."valueKey" AS "valueKey", t.ordinality - 1 AS "rowIndex" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS "valueKey", pg_catalog.generate_series(CAST(1 AS bigint), GREATEST(pg_catalog.cardinality(CAST($1 AS int4[])))) AS ordinality) AS t), walk AS (SELECT seed.id FROM one_ast_composition_e2e.seed UNION SELECT walk.id FROM walk) SELECT early."valueKey", early."rowIndex" FROM early';
							break;
						default: {
							const aggregate = layout === 'aggregate alias (#1467)';
							const duplicates = layout === 'retained duplicate alias (#1467)';
							if (!aggregate) {
								const unknown = duplicates
									? issued(
											seed.columns(['valueKey', col('valueKey', 'valueKey')]),
										)
									: issued(seed.columns([exprRef('valueKey')]));
								const sent = vi.spyOn(client, 'query');
								try {
									expect(() => compile(unknown)).toThrow(
										"The emitted name of recursive binding 'later.valueKey' is unavailable",
									);
									expect(sent).not.toHaveBeenCalled();
								} finally {
									sent.mockRestore();
								}
							}
							const producer = aggregate
								? issued(seed.count({ as: 'valueKey' }))
								: duplicates
									? issued(
											seed.columns([col('valueKey', 'valueKey'), 'valueKey']),
										)
									: aliased;
							ctes = [simple('early', reader), simple('later', producer), walk];
							const output = aggregate
								? 'count(*)'
								: duplicates
									? 'seed.value_key'
									: 'value_key';
							expectedSql =
								'WITH RECURSIVE early AS (SELECT later."valueKey" FROM later), later AS (SELECT ' +
								output +
								' AS "valueKey" FROM one_ast_composition_e2e.seed), ' +
								tail;
						}
					}
					const compiled = adapter.compileCteQuery(
						{ kind: 'cteQuery', ctes, query: outer },
						options,
					);
					expect(compiled.sql).toBe(expectedSql);
					expect(compiled.parameters).toStrictEqual(params);
					expect(await adapter.execute(compiled)).toStrictEqual(rows);
				});
			},
		);

		it.each([
			{
				producer: 'RETURNING (#1465)',
				sql: 'WITH RECURSIVE seen AS (SELECT written."valueKey" FROM written), written AS (INSERT INTO audit (id) VALUES ($1) RETURNING audit.id AS "valueKey"), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT seen."valueKey" FROM seen',
			},
			{
				producer: 'materialized',
				sql: 'WITH RECURSIVE seen AS (SELECT written."valueKey" FROM written), written("valueKey") AS (SELECT NULL::integer AS "valueKey" WHERE false UNION ALL VALUES (CAST($1 AS integer))), walk AS (SELECT seed.id FROM seed UNION SELECT walk.id FROM walk) SELECT seen."valueKey" FROM seen',
			},
		] as const)(
			'reads an explicit alias from a later $producer binding',
			async ({ producer, sql }) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TEMP TABLE seed (id int4) ON COMMIT DROP;
					CREATE TEMP TABLE audit (id int4 PRIMARY KEY) ON COMMIT DROP;
				`);
					const definition = schema({
						audit: { id },
						seed: { id },
						written: { valueKey: id },
						seen: { valueKey: id },
					});
					const orm = createOrm({ schema: definition, adapter: compileOnly() });
					const reader = orm
						.select('written')
						.columns(['valueKey'])
						.asExpr('read').intent;
					if (reader.kind !== 'subquery')
						throw new Error('Expected the issued read.');
					const read = (from: string, field: string): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields: [field] },
					});
					const bindings = new Map([['seen', reader.query]]);
					const source: CompiledNqlQuery =
						producer === 'materialized'
							? {
									runtimeBindings: new Map([
										[
											'written',
											{
												columns: ['valueKey'],
												rows: [{ valueKey: 8 }],
												columnTypes: {
													valueKey: {
														kind: 'column',
														type: 'integer',
														originalDbType: 'integer',
													},
												},
											},
										],
									]),
								}
							: {
									mutationBindings: new Map([
										[
											'written',
											{
												type: 'insert',
												table: 'audit',
												values: [{ id: 8 }],
												returning: ['valueKey'],
												returningItems: [{ source: 'id', output: 'valueKey' }],
											},
										],
									]),
								};
					if (producer !== 'materialized')
						bindings.set('written', read('audit', 'id'));
					const compiled = adapter.compile(
						{
							...source,
							bindings,
							cteQuery: {
								kind: 'cteQuery',
								ctes: [
									{
										kind: 'rawCte',
										name: 'walk',
										base: read('seed', 'id'),
										step: read('walk', 'id'),
										unionAll: false,
									},
								],
								query: read('seen', 'valueKey'),
							},
						},
						{ model: definition.model },
					);
					expect(compiled.sql).toBe(sql);
					expect(compiled.parameters).toStrictEqual([8]);
					expect(await adapter.execute(compiled)).toStrictEqual([
						{ valueKey: 8 },
					]);
				});
			},
		);

		it.each(['insert_from', 'upsert_from'] as const)(
			'keeps main’s recursive %s array guard (#1453)',
			async (operation) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TEMP TABLE array_seed (id int4, tags text[]) ON COMMIT DROP;
					CREATE TEMP TABLE array_fallback (id int4, tags text[]) ON COMMIT DROP;
					CREATE TEMP TABLE array_audit (id int4 PRIMARY KEY, tags text[]) ON COMMIT DROP;
					INSERT INTO array_seed VALUES (1, ARRAY['blue', NULL]), (2, ARRAY['red', NULL]);
					INSERT INTO array_fallback VALUES (3, ARRAY['blue', NULL]);
				`);
					const cols = {
						id,
						tags: { type: 'text', dbType: 'text[]' },
					} as const;
					const definition = schema({
						array_seed: cols,
						array_fallback: cols,
						array_audit: cols,
						later: cols,
					});
					const issuer = createOrm({
						schema: definition,
						adapter: compileOnly(),
					});
					const later = issuer
						.select('array_seed')
						.columns([exprRef('id').as('id'), exprRef('tags').as('tags')])
						.asExpr('read').intent;
					const fallback = issuer
						.select('array_fallback')
						.columns(['id', 'tags'])
						.asExpr('read').intent;
					const unknown = issuer
						.select('array_seed')
						.columns([exprRef('id').as('id'), exprRef('tags')])
						.asExpr('read').intent;
					if (
						later.kind !== 'subquery' ||
						fallback.kind !== 'subquery' ||
						unknown.kind !== 'subquery'
					)
						throw new Error('Expected the issued sources.');
					const ids = (from: string): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields: ['id'] },
					});
					for (const forward of [true, false]) {
						await client.query('DELETE FROM array_audit');
						if (operation === 'upsert_from')
							await client.query(
								"INSERT INTO array_audit VALUES (1, ARRAY['old'])",
							);
						const written = ['written', ids('array_audit')] as const;
						const compile = (producer: QueryIntent) => {
							const selected = ['later', producer] as const;
							return adapter.compile(
								{
									bindings: new Map(
										forward ? [written, selected] : [selected, written],
									),
									mutationBindings: new Map([
										[
											'written',
											{
												type: operation,
												table: 'array_audit',
												source: 'later',
												sourceQuery: fallback.query,
												columns: ['id', 'tags'],
												conflictColumns: ['id'],
												returning: ['id'],
												where: eq('tags', param(['blue', null])),
											},
										],
									]),
									cteQuery: {
										kind: 'cteQuery',
										ctes: [
											{
												kind: 'rawCte',
												name: 'walk',
												base: ids('array_seed'),
												step: ids('walk'),
												unionAll: false,
											},
										],
										query: ids('written'),
									},
								},
								{ model: definition.model },
							);
						};
						if (forward) {
							const sent = vi.spyOn(client, 'query');
							try {
								expect(() => compile(unknown.query)).toThrow(
									"The emitted name of recursive binding 'later.tags' is unavailable",
								);
								expect(sent).not.toHaveBeenCalled();
							} finally {
								sent.mockRestore();
							}
						}
						const compiled = compile(later.query);
						expect(compiled.parameters).toStrictEqual([['blue', null]]);
						const guard = arrayNullGuard('$1', 'text[]', 'comparison');
						const conflict =
							operation === 'upsert_from'
								? ' ON CONFLICT (id) DO UPDATE SET tags = excluded.tags'
								: '';
						const write = `written AS (INSERT INTO array_audit (id, tags) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.tags AS tags FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.tags = ${guard}${conflict} RETURNING array_audit.id AS id)`;
						const source =
							'__dbsp_write_source_1 AS (SELECT id AS id, tags AS tags FROM array_seed)';
						const ctes = forward ? [write, source] : [source, write];
						expect(compiled.sql).toBe(
							`WITH RECURSIVE ${ctes.join(', ')}, walk AS (SELECT array_seed.id FROM array_seed UNION SELECT walk.id FROM walk) SELECT written.id FROM written`,
						);
						await client.query('SET LOCAL array_nulls = off');
						await expect(adapter.execute(compiled)).rejects.toMatchObject({
							code: '22P02',
							message: expect.stringContaining(
								'comparison: SQL NULL cells were bound as text; array_nulls must be on; array length 2',
							),
						});
						await client.query('SET LOCAL array_nulls = on');
						expect(await adapter.execute(compiled)).toStrictEqual([{ id: 1 }]);
						expect(
							(await client.query('SELECT id, tags FROM array_audit')).rows,
						).toStrictEqual([{ id: 1, tags: ['blue', null] }]);
					}
				});
			},
		);

		it.each(['insert_from', 'upsert_from'] as const)(
			'uses the chosen %s source in final WITH scope (#1442)',
			async (operation) => {
				await withBorrowed(async (client, adapter) => {
					await client.query(`
					CREATE TEMP TABLE eligible_items (id int4, title text) ON COMMIT DROP;
					CREATE TEMP TABLE scope_seeds (id int4, title text) ON COMMIT DROP;
					CREATE TEMP TABLE scope_audit (id int4 PRIMARY KEY, title text) ON COMMIT DROP;
					INSERT INTO eligible_items VALUES (1, 'other physical'), (8, 'physical'), (9, 'filtered physical');
					INSERT INTO scope_seeds VALUES (1, 'local one'), (2, 'local two');
				`);
					const consumerTables = {
						scope_seeds: { id, title: 'text' },
						scope_audit: { id, title: 'text' },
					} as const;
					const consumer = schema({
						...consumerTables,
						eligibleItems: { id, title: 'text' },
					});
					const consumerWithoutTitle = schema({
						...consumerTables,
						eligibleItems: { id },
					});
					const read = (from: string, fields: string[]): QueryIntent => ({
						type: 'select',
						from,
						select: { type: 'fields', fields },
					});
					const ids = ['id'];
					const cols: ('id' | 'title')[] = ['id', 'title'];
					const local = [
						{ id: 1, title: 'local one' },
						{ id: 2, title: 'local two' },
					];
					const physical = [{ id: 8, title: 'physical' }];
					const modes = [
						{
							binding: 'eligibleItems',
							early: true,
							recursive: false,
							rows: local,
							params: [],
						},
						{
							binding: 'eligibleItems',
							early: false,
							recursive: true,
							rows: local,
							params: [],
						},
						{
							binding: 'eligibleItems',
							early: false,
							recursive: false,
							rows: physical,
							params: [8],
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							filterId: 1,
							rows: [{ id: 1, title: 'other physical' }],
							params: [1],
						},
						{
							binding: 'bridge',
							early: true,
							recursive: false,
							incompatible: true,
							rows: [{ id: 2, title: 'local two' }],
							params: ['local two'],
						},
						{
							binding: 'bridge',
							early: false,
							recursive: true,
							finalSource: true,
							incompatible: true,
						},
						{
							binding: 'bridge',
							early: false,
							recursive: true,
							finalSource: true,
							badProjection: true,
						},
						{
							binding: 'bridge',
							early: false,
							recursive: true,
							finalSource: true,
							rows: physical,
							params: [8, 2],
						},
						{
							binding: undefined,
							early: false,
							recursive: true,
							badProjection: true,
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							incompatible: true,
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							optOut: true,
							rows: [
								{ id: 1, title: 'other physical' },
								...physical,
								{ id: 9, title: 'filtered physical' },
							],
							params: [],
						},
						{
							binding: 'eligible_items',
							early: true,
							recursive: true,
							refused: true,
						},
						{
							binding: 'eligible_items',
							early: false,
							recursive: true,
							refused: true,
						},
						{
							binding: 'eligible_items',
							early: false,
							recursive: true,
							schemaName: 'pg_temp',
							rows: physical,
							params: [8],
						},
						{
							binding: undefined,
							early: false,
							recursive: false,
							issuerOnly: true,
							rows: physical,
							params: [8],
						},
					];
					for (const {
						binding,
						early,
						recursive,
						rows,
						params,
						optOut,
						schemaName,
						refused,
						issuerOnly,
						incompatible,
						filterId,
						finalSource,
						badProjection,
					} of modes) {
						await client.query('DELETE FROM scope_audit');
						if (operation === 'upsert_from')
							await client.query(
								"INSERT INTO scope_audit VALUES (1, 'old'), (8, 'old')",
							);
						const scopeName = incompatible ? 'pg_temp' : schemaName;
						const issuer = createOrm({
							schema: schema(
								{ eligibleItems: { id, title: 'text' } },
								undefined,
								{ defaultFilters: { eligibleItems: eq('id', filterId ?? 8) } },
							),
							adapter: compileOnly(),
						});
						const scoped =
							scopeName === undefined ? issuer : issuer.withSchema(scopeName);
						const builder = scoped
							.select('eligibleItems')
							.columns(
								(badProjection ? ['id', 'missingTitle'] : cols) as typeof cols,
							);
						const source = (
							optOut ? builder.withoutDefaultFilters() : builder
						).asExpr('read');
						if (source.intent.kind !== 'subquery')
							throw new Error('Expected the issued read.');
						const write: [string, QueryIntent] = [
							'logged',
							source.intent.query,
						];
						const inputs = new Map<string, QueryIntent>([write]);
						if (binding !== undefined && !finalSource) {
							const bindingRead: [string, QueryIntent] = [
								binding,
								{
									type: 'select',
									from: 'scope_seeds',
									select: {
										type: 'expressions',
										columns: cols.map((column) => ({
											kind: 'columnAlias',
											column,
											alias: column,
										})),
									},
								},
							];
							if (early) {
								inputs.delete(write[0]);
								inputs.set(...bindingRead);
								inputs.set(...write);
							} else inputs.set(...bindingRead);
						}
						const mutation = {
							table: 'scope_audit',
							source: 'bridge',
							sourceQuery: source.intent.query,
							columns: cols,
							returning: ids,
							...(incompatible &&
								!finalSource && { where: eq('title', 'local two') }),
						};
						const finalCtes = [];
						if (finalSource) {
							const localIssuer = createOrm({
								schema: schema(
									{ scope_seeds: { id, title: 'text' } },
									undefined,
									{ defaultFilters: { scope_seeds: eq('id', 2) } },
								),
								adapter: compileOnly(),
							});
							const body = localIssuer
								.select('scope_seeds')
								.columns([exprRef('id').as('id'), exprRef('title').as('title')])
								.asExpr('read').intent;
							if (body.kind !== 'subquery')
								throw new Error('Expected the issued read.');
							finalCtes.push({
								kind: 'simpleCte' as const,
								name: 'bridge',
								query: body.query,
							});
						}
						const program: CompiledNqlQuery = {
							bindings: inputs,
							mutationBindings: new Map([
								[
									'logged',
									operation === 'insert_from'
										? { ...mutation, type: 'insert_from' }
										: {
												...mutation,
												type: 'upsert_from',
												conflictColumns: ids,
											},
								],
							]),
							...(recursive
								? {
										cteQuery: {
											kind: 'cteQuery',
											ctes: [
												{
													kind: 'rawCte',
													name: 'walk',
													base: read('scope_seeds', ids),
													step: read('walk', ids),
													unionAll: false,
												},
												...finalCtes,
											],
											query: read('logged', ids),
										},
									}
								: { query: read('logged', ids) }),
						};
						const compile = () =>
							adapter.compile<{ id: number }>(program, {
								model: (issuerOnly ? consumerWithoutTitle : consumer).model,
								...(schemaName !== undefined && { schemaName }),
							});
						if (refused) {
							expect
								.soft(compile)
								.toThrow(
									"Declared table 'eligibleItems' emits as 'eligible_items', which is shadowed by bind or CTE 'eligible_items' in scope.",
								);
							continue;
						}
						if (incompatible && (binding === undefined || finalSource)) {
							expect
								.soft(compile)
								.toThrow(
									'the issued builder schema scope must match the statement schema scope',
								);
							continue;
						}
						if (badProjection && (binding === undefined || finalSource)) {
							expect.soft(compile).toThrow(/missingTitle/);
							continue;
						}
						const compiled = compile();
						expect.soft(compiled.parameters).toStrictEqual(params);
						const expectedRows = rows ?? [];
						expect
							.soft(
								(await adapter.execute(compiled)).sort((a, b) => a.id - b.id),
							)
							.toStrictEqual(expectedRows.map(({ id }) => ({ id })));
						const preexisting =
							operation === 'upsert_from'
								? [
										{ id: 1, title: 'old' },
										{ id: 8, title: 'old' },
									]
								: [];
						const untouched = preexisting.filter(
							({ id }) => !expectedRows.some((row) => row.id === id),
						);
						expect
							.soft(
								(
									await client.query(
										'SELECT id, title FROM scope_audit ORDER BY id',
									)
								).rows,
							)
							.toStrictEqual(
								[...expectedRows, ...untouched].sort((a, b) => a.id - b.id),
							);
					}
				});
			},
		);

		it('refuses a foreign model in the direct CTE closer (#1270)', async () => {
			const target = createOrm({
				schema: labels,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
			const source = createOrm({
				schema: descriptions,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const chain = target
				.withCte('body')
				.as(target.select('widgets').columns(['id']));
			expect(() =>
				chain.query(source.select('widgets').columns(['id'])).dump(),
			).toThrow(
				"withCte() takes builders from an ORM on the chain's schema() model",
			);
		});

		it('renders each UNION arm’s projected field using its own model (#1378)', async () => {
			const executing = await getTestAdapter();
			const arm = (column: string, adapter: typeof executing, scope = SCHEMA) =>
				createOrm({
					schema: schema({ widgets: { id, [column]: 'text' } }),
					adapter,
				})
					.withSchema(scope)
					.select('widgets')
					.columns([column]);
			const query = arm('label', executing)
				.unionAll(arm('description', compileOnly()))
				.orderBy('label');
			expect(() =>
				arm('label', executing)
					.unionAll(arm('description', compileOnly(), 'pg_temp'))
					.dump(),
			).toThrow(/schema scope/);
			expect(await query.all()).toStrictEqual([
				{ label: 'description-8' },
				{ label: 'description-9' },
				{ label: 'label-8' },
				{ label: 'label-9' },
			]);
		});

		it('rejects a recursive include declared only by the right UNION arm', () => {
			const left = createOrm({
				schema: schema({ nodes: { id, parent_id: 'integer' } }),
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const right = createOrm({
				schema: nodeRelations,
				adapter: compileOnly(),
			}).withSchema(SCHEMA);
			const body = right.select('nodes').columns(['id']).include('children', {
				recursive: true,
				direction: 'descendants',
			});
			expect(() =>
				left.select('nodes').columns(['id']).unionAll(body).dump(),
			).toThrow('Recursive include option set operations is not supported');
		});

		it('refuses differing adapter casing even with the same model and schema (#1425)', async () => {
			await withBorrowed(async (client, adapter) => {
				const model = schema({ casing_values: { id, valueKey: 'text' } });
				const source = createOrm({
					schema: model,
					adapter: compileOnly(),
				}).withSchema(SCHEMA);
				const compatible = createOrm({ schema: model, adapter }).withSchema(
					SCHEMA,
				);
				const preserve = createOrm({
					schema: model,
					adapter: createPgAdapter(client, { borrowedClient: true }),
				}).withSchema(SCHEMA);
				const otherDialect = createOrm({
					schema: model,
					adapter: createMockAdapter({
						dbCasing: 'snake_case',
						dialectCapabilities: {
							...SQLITE_CAPABILITIES,
							supportsSchemas: true,
						},
					}),
				}).withSchema(SCHEMA);
				const body = (issuer: typeof source) =>
					issuer
						.select('casing_values')
						.columns(['valueKey'])
						.where(eq('id', 1));
				const select = (statement: typeof source, issuer: typeof source) =>
					statement
						.select('casing_values')
						.columns([body(issuer).asExpr('copy')])
						.where(eq('id', 1));

				const scalar = select(compatible, source);
				expect(scalar.dump()).toMatchObject({
					sql: 'SELECT (SELECT casing_values_1.value_key FROM one_ast_composition_e2e.casing_values AS casing_values_1 WHERE casing_values_1.id = $1) AS copy FROM one_ast_composition_e2e.casing_values WHERE casing_values.id = $2',
					params: [1, 1],
				});
				expect(await scalar.all()).toStrictEqual([{ copy: 'snake value' }]);
				expect(await select(compatible, otherDialect).all()).toStrictEqual([
					{ copy: 'snake value' },
				]);

				const submitted = vi.spyOn(client, 'query');
				try {
					await expect(select(preserve, source).all()).rejects.toThrow(
						/casing/,
					);
					expect(submitted).not.toHaveBeenCalled();
				} finally {
					submitted.mockRestore();
				}
			});
		});

		it('keeps both unqualified scans on the executing connection search path', async () => {
			await withBorrowed(async (client, adapter) => {
				await client.query(`
					CREATE TEMP TABLE widgets (id integer PRIMARY KEY) ON COMMIT DROP;
					CREATE TEMP TABLE categories (id integer PRIMARY KEY) ON COMMIT DROP;
					INSERT INTO pg_temp.widgets VALUES (82);
					INSERT INTO pg_temp.categories VALUES (91);
					SET LOCAL search_path TO pg_temp, one_ast_composition_e2e
				`);
				const definition = schema({ widgets: { id }, categories: { id } });
				const target = createOrm({ schema: definition, adapter });
				const source = createOrm({
					schema: definition,
					adapter: compileOnly(),
				});
				const body = source.select('categories').where(eq('id', 91));
				const query = target
					.select('widgets')
					.columns(['id'])
					.where(existsSubquery(body));
				expect(query.dump()).toMatchObject({
					sql: 'SELECT widgets.id FROM widgets WHERE EXISTS (SELECT 1 FROM categories AS categories_sq WHERE categories_sq.id = $1)',
					params: [91],
				});
				expect(await query.all()).toStrictEqual([{ id: 82 }]);
			});
		});
	});

	it('AC8 real-db-union: A UNION ALL (B UNION C) keeps the duplicate the grouping keeps', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: compositionSchema, adapter }).withSchema(
			SCHEMA,
		);

		const rows = await orm.nql<{
			v: number;
		}>`a_values | select v | union all (b_values | select v | union (c_values | select v))`.all();

		expect(rows.map((row) => row.v).sort((x, y) => x - y)).toEqual([1, 1, 2]);
	});

	it('AC8 real-db-recursive: an orm.recursive walk longer than maxDepth stops at the cut-off', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({
			model: compositionSchema.model,
			adapter,
		}).withSchema(SCHEMA) as any;

		const rows = await orm
			.recursive('chain', {
				base: orm
					.select('nodes')
					.columns(['id', literal(1).as('depth')])
					.where(eq('id', 1)),
				step: orm
					.select('nodes')
					.join('chain', {
						on: eq('nodes.parentId', exprRef('chain.id')),
						as: 'chain',
					})
					.columns([
						'id',
						op('+', exprRef('chain.depth'), literal(1)).as('depth'),
					]),
				maxDepth: 3,
			})
			.orderBy('id')
			.all();

		expect(rows).toEqual([
			{ id: 1, depth: 1 },
			{ id: 2, depth: 2 },
			{ id: 3, depth: 3 },
		]);
	});

	it('filters the completed recursive walk with an outer comparison predicate', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ schema: compositionSchema, adapter }).withSchema(
			SCHEMA,
		);
		const query = orm
			.recursive('chain', {
				base: orm.select('nodes').columns(['id']).where(eq('id', 1)),
				step: orm
					.select('nodes')
					.join('chain', {
						on: eq('nodes.parentId', exprRef('chain.id')),
						as: 'chain',
					})
					.columns(['id']),
			})
			.where(op('>', exprRef('id'), param(4)))
			.orderBy('id');

		const { sql, params } = query.dump();
		expect({ sql, params }).toEqual({
			sql: 'WITH RECURSIVE chain AS (SELECT nodes.id FROM one_ast_composition_e2e.nodes WHERE nodes.id = $1 UNION ALL SELECT nodes.id FROM one_ast_composition_e2e.nodes JOIN chain AS chain ON nodes.parent_id = chain.id) SELECT chain.* FROM chain WHERE chain.id > $2 ORDER BY chain.id ASC',
			params: [1, 4],
		});
		expect(await query.all()).toEqual([{ id: 5 }, { id: 6 }]);
	});

	it('bounds the recursive range when the joined table also has a depth column', async () => {
		await execInSchema(
			SCHEMA,
			`CREATE TABLE depth_nodes (id integer PRIMARY KEY, parent_id integer, depth integer);
			 INSERT INTO depth_nodes VALUES (1, NULL, -1), (2, 1, -1), (3, 2, -1), (4, 3, -1);`,
		);
		const definition = schema({
			depthNodes: {
				id: { type: 'integer', primaryKey: true },
				parentId: { type: 'integer', nullable: true },
				depth: 'integer',
			},
		});
		const orm = createOrm({
			schema: definition,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);
		const query = orm
			.recursive('walk', {
				base: orm
					.select('depthNodes')
					.columns(['id', literal(0).as('depth')])
					.where(eq('id', 1)),
				step: orm
					.select('depthNodes')
					.join('walk', {
						as: 'r',
						on: eq('depthNodes.parentId', exprRef('r.id')),
					})
					.columns(['id', op('+', exprRef('r.depth'), literal(1)).as('depth')]),
				maxDepth: 2,
			})
			.columns(['id', 'depth'])
			.orderBy('depth');
		expect.soft(query.dump()).toMatchObject({
			sql: 'WITH RECURSIVE walk AS (SELECT depth_nodes.id, 0 AS depth FROM one_ast_composition_e2e.depth_nodes WHERE depth_nodes.id = $1 UNION ALL SELECT depth_nodes.id, r.depth + 1 AS depth FROM one_ast_composition_e2e.depth_nodes JOIN walk AS r ON depth_nodes.parent_id = r.id WHERE r.depth < $2) SELECT walk.id, walk.depth FROM walk ORDER BY walk.depth ASC',
			params: [1, 2],
		});
		expect(await query.all()).toStrictEqual([
			{ id: 1, depth: 0 },
			{ id: 2, depth: 1 },
			{ id: 3, depth: 2 },
		]);
	});

	describe('resolved recursive depth bounds', () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const depth = 'd'.repeat(63);
		const longDepth = `${depth}_long`;
		const definition = schema({
			boundedNodes: {
				id,
				parentId: ref('walk', { as: 'parent' }),
				depth: 'integer',
			},
			boundedEdges: {
				id,
				parentId: 'integer',
				markerId: ref('boundedMarkers', { as: 'markerRow' }),
			},
			boundedMarkers: { id, depth: 'integer' },
			boundedLongNodes: { id, parentId: 'integer', [depth]: 'integer' },
			walk: { id, depth: 'integer' },
		});
		const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
		const depthOrm = async () =>
			createOrm({
				schema: definition,
				adapter: await getTestAdapter(),
			}).withSchema(SCHEMA);
		beforeAll(async () => {
			await execInSchema(
				SCHEMA,
				`CREATE TABLE bounded_nodes(id INT PRIMARY KEY, parent_id INT, depth INT);
				INSERT INTO bounded_nodes VALUES(1,0,-1),(2,1,-1),(3,2,-1),(4,3,-1);
				CREATE TABLE bounded_markers(id INT PRIMARY KEY, depth INT);
				INSERT INTO bounded_markers VALUES(1,-1);
				CREATE TABLE bounded_edges(id INT PRIMARY KEY, parent_id INT, marker_id INT);
				INSERT INTO bounded_edges VALUES(1,0,1),(2,1,1),(3,2,1),(4,3,1);
				CREATE TABLE walk(id INT PRIMARY KEY, depth INT);
				INSERT INTO walk VALUES(0,0);
				CREATE TABLE bounded_long_nodes(id INT PRIMARY KEY, parent_id INT, "${depth}" INT);
				INSERT INTO bounded_long_nodes VALUES(1,0,-1),(2,1,-1),(3,2,-1),(4,3,-1);`,
			);
		});

		it('uses the recursive binding when a batch has the same name', async () => {
			const orm = await depthOrm();
			const batch = batchValues(
				[
					[2, 3, 4],
					[-1, -1, -1],
				],
				['key', 'depth'],
				['int4', 'int4'],
				{ alias: 'walk' },
			);
			const query = orm
				.recursive('walk', {
					base: orm
						.select('boundedNodes')
						.columns(['id', literal(0).as('depth')])
						.where(eq('id', 1)),
					step: orm
						.select('boundedNodes')
						.join(batch, { on: eq('boundedNodes.id', exprRef('walk.key')) })
						.join('walk', {
							as: 'r',
							on: eq('boundedNodes.parentId', exprRef('r.id')),
						})
						.columns([
							'id',
							op('+', exprRef('r.depth'), literal(1)).as('depth'),
						]),
					maxDepth: 2,
				})
				.columns(['id'])
				.orderBy('id');
			expect.soft(query.dump()).toMatchObject({
				sql: 'WITH RECURSIVE walk AS (SELECT bounded_nodes.id, 0 AS depth FROM one_ast_composition_e2e.bounded_nodes WHERE bounded_nodes.id = $1 UNION ALL SELECT bounded_nodes.id, r.depth + 1 AS depth FROM one_ast_composition_e2e.bounded_nodes JOIN (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS key, pg_catalog.unnest(CAST($3 AS int4[])) AS depth) AS walk ON bounded_nodes.id = walk.key JOIN walk AS r ON bounded_nodes.parent_id = r.id WHERE r.depth < $4) SELECT walk.id FROM walk ORDER BY walk.id ASC',
				params: [1, [2, 3, 4], [-1, -1, -1], 2],
			});
			expect(await query.all()).toStrictEqual(rows);
		});

		it('qualifies the bound when a joined include exposes a depth column', async () => {
			const orm = await depthOrm();
			const query = orm
				.recursive('walk', {
					base: orm
						.select('boundedEdges')
						.columns(['id', literal(0).as('depth')])
						.where(eq('id', 1))
						.include('markerRow', { join: 'left' }),
					step: orm
						.select('boundedEdges')
						.join('walk', {
							as: 'r',
							on: eq('boundedEdges.parentId', exprRef('r.id')),
						})
						.columns([
							'id',
							op('+', exprRef('r.depth'), literal(1)).as('depth'),
						])
						.include('markerRow', { join: 'left' }),
					maxDepth: 2,
				})
				.columns(['id'])
				.orderBy('id');
			expect.soft(query.dump()).toMatchObject({
				sql: 'WITH RECURSIVE walk AS (SELECT bounded_edges.id, 0 AS depth, "markerRow".id AS "markerRow.id", "markerRow".depth AS "markerRow.depth", "markerRow".id AS "__dbsp_presence_markerRow" FROM one_ast_composition_e2e.bounded_edges LEFT JOIN one_ast_composition_e2e.bounded_markers AS "markerRow" ON bounded_edges.marker_id = "markerRow".id WHERE bounded_edges.id = $1 UNION ALL SELECT bounded_edges.id, r.depth + 1 AS depth, "markerRow".id AS "markerRow.id", "markerRow".depth AS "markerRow.depth", "markerRow".id AS "__dbsp_presence_markerRow" FROM one_ast_composition_e2e.bounded_edges JOIN walk AS r ON bounded_edges.parent_id = r.id LEFT JOIN one_ast_composition_e2e.bounded_markers AS "markerRow" ON bounded_edges.marker_id = "markerRow".id WHERE r.depth < $2) SELECT walk.id FROM walk ORDER BY walk.id ASC',
				params: [1, 2],
			});
			expect(await query.all()).toStrictEqual(rows);
		});

		it('uses the alias of a recursive binding reached through a joined include', async () => {
			const orm = await depthOrm();
			const include = {
				join: 'inner',
				select: { type: 'fields', fields: ['id', 'depth'] },
			} as const;
			const query = orm
				.recursive('walk', {
					base: orm
						.select('boundedNodes')
						.columns(['id', literal(0).as('depth')])
						.include('parent', include)
						.where(eq('id', 1)),
					step: orm
						.select('boundedNodes')
						.columns([
							'id',
							op('+', exprRef('parent.depth'), literal(1)).as('depth'),
						])
						.include('parent', include),
					maxDepth: 2,
				})
				.columns(['id'])
				.orderBy('id');
			expect.soft(query.dump()).toMatchObject({
				sql: 'WITH RECURSIVE walk AS (SELECT bounded_nodes.id, 0 AS depth, parent.id AS "parent.id", parent.depth AS "parent.depth", parent.id AS __dbsp_presence_parent FROM one_ast_composition_e2e.bounded_nodes JOIN one_ast_composition_e2e.walk AS parent ON bounded_nodes.parent_id = parent.id WHERE bounded_nodes.id = $1 UNION ALL SELECT bounded_nodes.id, parent.depth + 1 AS depth, parent.id AS "parent.id", parent.depth AS "parent.depth", parent.id AS __dbsp_presence_parent_1 FROM one_ast_composition_e2e.bounded_nodes JOIN walk AS parent ON bounded_nodes.parent_id = parent.id WHERE parent.depth < $2) SELECT walk.id FROM walk ORDER BY walk.id ASC',
				params: [1, 2],
			});
			expect(await query.all()).toStrictEqual(rows);
		});

		it('qualifies a depth alias that PostgreSQL truncates to a declared column name', async () => {
			const orm = await depthOrm();
			const query = orm
				.recursive('long_walk', {
					base: orm
						.select('boundedLongNodes')
						.columns(['id', literal(0).as(longDepth)])
						.where(eq('id', 1)),
					step: orm
						.select('boundedLongNodes')
						.join('long_walk', {
							as: 'r',
							on: eq('boundedLongNodes.parentId', exprRef('r.id')),
						})
						.columns([
							'id',
							op('+', exprRef(`r.${longDepth}`), literal(1)).as(longDepth),
						]),
					maxDepth: 2,
					depthColumn: longDepth,
				})
				.columns(['id'])
				.orderBy('id');
			expect.soft(query.dump()).toMatchObject({
				sql: `WITH RECURSIVE long_walk AS (SELECT bounded_long_nodes.id, 0 AS ${longDepth} FROM one_ast_composition_e2e.bounded_long_nodes WHERE bounded_long_nodes.id = $1 UNION ALL SELECT bounded_long_nodes.id, r.${longDepth} + 1 AS ${longDepth} FROM one_ast_composition_e2e.bounded_long_nodes JOIN long_walk AS r ON bounded_long_nodes.parent_id = r.id WHERE r.${longDepth} < $2) SELECT long_walk.id FROM long_walk ORDER BY long_walk.id ASC`,
				params: [1, 2],
			});
			expect(await query.all()).toStrictEqual(rows);
		});
	});

	it('filters the root row after a beforeQuery hook copies the include predicate', async () => {
		let copies = 0;
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
			hooks: createHookManager().beforeQuery((context) => {
				copies++;
				return {
					...context,
					intent: { ...structuredClone(context.intent), limit: 2 },
				};
			}),
		}).withSchema(SCHEMA);

		const rows = await orm
			.select('nodes')
			.include('parent', {
				join: 'left',
				where: op('=', exprRef('nodes.id'), param(2)),
			})
			.all();

		expect(copies).toBe(1);
		expect(rows.map((row) => row.id)).toEqual([2]);
	});

	it('filters a self-join by the written root qualifier in an include comparison', async () => {
		const orm = createOrm({
			schema: nodeRelations,
			adapter: await getTestAdapter(),
		}).withSchema(SCHEMA);

		const rows = await orm
			.select('nodes')
			.columns(['id'])
			.include('parent', {
				join: 'left',
				select: { type: 'fields', fields: ['id'] },
				where: fn('abs', exprRef('nodes.id')).eq(2),
			})
			.all();

		expect(rows).toEqual([{ id: 2, parent: { id: 1 } }]);
	});

	it('a step that joins its own CTE filters the table it scans, not the CTE named like a filtered table', async () => {
		const adapter = await getTestAdapter();
		const hidden = { type: 'timestamp', nullable: true } as const;
		const filtered = schema(
			{
				nodes: {
					id: { type: 'integer', primaryKey: true },
					parentId: { type: 'integer', nullable: true },
					hidden,
				},
				chain: { id: { type: 'integer', primaryKey: true }, hidden },
			},
			undefined,
			{ defaultFilters: { nodes: isNull('hidden'), chain: isNull('hidden') } },
		);
		const orm = createOrm({ schema: filtered, adapter }).withSchema(SCHEMA);
		const walk = (o: typeof orm) =>
			o
				.recursive('chain', {
					base: o.select('nodes').columns(['id']).where(eq('id', 1)),
					step: o
						.select('nodes')
						.join('chain', {
							on: eq('nodes.parentId', exprRef('chain.id')),
							as: 'chain',
						})
						.columns(['id']),
					unionAll: false,
				})
				.orderBy('id');
		expect(walk(orm).dump().sql).toBe(
			`WITH RECURSIVE chain AS (SELECT nodes.id FROM ${SCHEMA}.nodes WHERE nodes.hidden IS NULL AND nodes.id = $1 UNION SELECT nodes.id FROM ${SCHEMA}.nodes JOIN chain AS chain ON nodes.parent_id = chain.id WHERE nodes.hidden IS NULL) SELECT chain.* FROM chain ORDER BY chain.id ASC`,
		);
		await execInSchema(
			SCHEMA,
			"UPDATE nodes SET hidden = '2026-01-01' WHERE id = 3",
		);
		try {
			expect(
				(await walk(orm).all()).map((row) => (row as { id: number }).id),
			).toEqual([1, 2]);
			expect(
				(await walk(orm.withoutDefaultFilters() as typeof orm).all()).map(
					(row) => (row as { id: number }).id,
				),
			).toEqual([1, 2, 3, 4, 5, 6]);
		} finally {
			await execInSchema(SCHEMA, 'UPDATE nodes SET hidden = NULL WHERE id = 3');
		}
	});
});

describe('ordering, limiting and offsetting a set operation on PostgreSQL (#271)', () => {
	const setopSchema = schema({
		setop_calls: {
			id: { type: 'integer', primaryKey: true },
			path: 'text',
			line: 'integer',
			verified: 'boolean',
		},
		setop_ranked: {
			id: { type: 'integer', primaryKey: true },
			path: 'text',
			line: 'integer',
			verified: 'boolean',
		},
	} as const);

	beforeAll(async () => {
		await execInSchema(
			SCHEMA,
			`CREATE TABLE setop_calls (id integer PRIMARY KEY, path text NOT NULL, line integer NOT NULL, verified boolean NOT NULL);
			 INSERT INTO setop_calls VALUES (1,'p1',2,true),(3,'p1',2,true),(5,'p2',1,true),(2,'p1',2,false),(4,'p0',5,false),(6,'p2',9,false);
			 CREATE TABLE setop_ranked (id integer PRIMARY KEY, path text NOT NULL, line integer NOT NULL, verified boolean NOT NULL);
			 INSERT INTO setop_ranked VALUES (1,'p1',2,true),(3,'p1',2,true),(8,'p1',5,true),(2,'p1',2,false),(4,'p0',5,false);`,
		);
	});

	const ormWith = async (hooks?: ReturnType<typeof createHookManager>) =>
		createOrm({
			schema: setopSchema,
			adapter: await getTestAdapter(),
			...(hooks !== undefined && { hooks }),
		}).withSchema(SCHEMA);
	type Orm = Awaited<ReturnType<typeof ormWith>>;
	const arm = (orm: Orm, verified: boolean) =>
		orm
			.select('setop_calls')
			.where(eq('verified', verified))
			.columns(['id', 'path', 'line']);

	it('orders, caps and offsets the combined rows of a set operation (#271)', async () => {
		const orm = await ormWith();
		const capped = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.all();
		expect(capped.map((row) => row.line)).toEqual([9, 5]);
		const offset = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('id')
			.limit(2)
			.offset(1)
			.all();
		expect(offset.map((row) => row.id)).toEqual([2, 3]);
	});

	it('first() returns the first row of an ordered set operation (#271)', async () => {
		const sqls: string[] = [];
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			if (ctx.sql !== undefined) sqls.push(ctx.sql);
			return rows;
		});
		const orm = await ormWith(hooks);
		const lowest = await arm(orm, false)
			.unionAll(arm(orm, true))
			.orderBy('line')
			.first();
		expect(lowest).toEqual({ id: 5, path: 'p2', line: 1 });
		const highest = await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.first();
		expect(highest).toEqual({ id: 6, path: 'p2', line: 9 });
		expect(sqls).toHaveLength(2);
		expect(sqls[1]?.endsWith('ORDER BY line DESC')).toBe(true);
		// first() reads the ordered rows as asked: no LIMIT in either arm.
		for (const sql of sqls) expect(sql).not.toContain('LIMIT');
	});

	it("passes the ordered set operation's SQL to afterQuery (#271)", async () => {
		const sqls: string[] = [];
		const hooks = createHookManager().afterQuery((ctx, rows) => {
			if (ctx.sql !== undefined) sqls.push(ctx.sql);
			return rows;
		});
		const orm = await ormWith(hooks);
		await arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.all();
		expect(sqls).toHaveLength(1);
		expect(sqls[0]?.endsWith('ORDER BY line DESC LIMIT 2')).toBe(true);
		const paged = arm(orm, true)
			.unionAll(arm(orm, false))
			.orderBy('line', 'desc')
			.limit(2)
			.offset(1);
		expect((await paged.all()).map((row) => row.line)).toEqual([5, 2]);
		expect((await paged.first())?.line).toBe(5);
		expect(sqls).toHaveLength(3);
		for (const sql of sqls.slice(1))
			expect(sql.endsWith('ORDER BY line DESC LIMIT 2 OFFSET 1')).toBe(true);
	});

	it('orders by an aliased expression of the first arm, whatever the second arm calls that column (#271)', async () => {
		const orm = await ormWith();
		const first = () =>
			orm
				.select('setop_ranked')
				.columns([
					caseWhen(eq('verified', true), literal(0))
						.else(literal(1))
						.as('rank'),
					'path',
					'line',
					'id',
				]);
		const second = (rank: unknown) =>
			orm
				.select('setop_ranked')
				.where(eq('id', 2))
				.columns([rank, 'path', 'line', 'id'] as never);
		const order = [
			{ column: 'rank' },
			{ column: 'path' },
			{ column: 'line' },
			{ column: 'id', direction: 'desc' as const },
		];
		for (const rank of [
			literal(0).as('rank'),
			literal(0).as('other'),
			literal(0),
		]) {
			const query = first().unionAll(second(rank)).orderBy(order);
			expect(
				query
					.dump()
					.sql.endsWith('ORDER BY rank ASC, path ASC, line ASC, id DESC'),
			).toBe(true);
			expect((await query.all()).map((row) => row.id)).toEqual([
				3, 2, 1, 8, 4, 2,
			]);
		}
	});

	it('leaves an ambiguous ORDER BY name to PostgreSQL (#271)', async () => {
		const orm = await ormWith();
		const query = orm
			.select('setop_calls')
			.columns([
				exprRef('setop_calls.id').as('int4'),
				cast(param(7), 'integer'),
			])
			.unionAll(orm.select('setop_calls').columns(['id', 'line'] as never))
			.orderBy('int4');
		expect(query.dump().sql.endsWith('ORDER BY int4 ASC')).toBe(true);
		await expect(query.all()).rejects.toThrow('ORDER BY "int4" is ambiguous');
	});
});

describe('outer clauses on a recursive caller walk (#1319)', () => {
	const graph = schema({
		symbols: { id: { type: 'bigint', js: 'bigint', primaryKey: true } },
		calls: {
			callerId: { type: 'bigint', js: 'bigint', primaryKey: true },
			calleeId: { type: 'bigint', js: 'bigint', primaryKey: true },
		},
	} as const);

	beforeAll(async () => {
		await execInSchema(
			SCHEMA,
			`
			CREATE TABLE symbols (id bigint PRIMARY KEY);
			CREATE TABLE calls (
				caller_id bigint NOT NULL,
				callee_id bigint NOT NULL,
				PRIMARY KEY (caller_id, callee_id)
			);
			INSERT INTO symbols (id) VALUES (1), (3), (4), (5), (42);
			INSERT INTO calls (caller_id, callee_id) VALUES
				(1, 42), (3, 42), (3, 1), (4, 3), (5, 4);
		`,
		);
	});

	async function walkFactory(hooks?: ReturnType<typeof createHookManager>) {
		const orm = createOrm({
			schema: graph,
			adapter: await getTestAdapter(),
			...(hooks !== undefined && { hooks }),
		}).withSchema(SCHEMA);
		return () =>
			orm.recursive<{ id: bigint; depth?: number }>('walk', {
				base: orm
					.select('symbols')
					.where(eq('id', 42n))
					.columns(['id', literal(0).as('depth')]),
				step: orm
					.select('calls')
					.join('walk', {
						as: 'walk',
						on: eq('calls.calleeId', exprRef('walk.id')),
					})
					.columns([
						'callerId',
						op('+', exprRef('walk.depth'), literal(1)).as('depth'),
					]),
				maxDepth: 3,
				unionAll: false,
			});
	}

	async function withStatementCount(
		run: (count: () => number) => Promise<void>,
	) {
		const { default: pg } = await import('pg');
		const { vi } = await import('vitest');
		// Count statements sent through a real client, including clients leased from the pool.
		const send = vi.spyOn(pg.Client.prototype, 'query');
		try {
			await run(() => send.mock.calls.length);
		} finally {
			send.mockRestore();
		}
	}

	it('AC10 real-db-recursive-distinct: an orm.recursive walk returns each reached id once', async () => {
		const walk = await walkFactory();
		expect(await walk().columns(['id']).orderBy('id').all()).toEqual([
			{ id: 1n },
			{ id: 3n },
			{ id: 3n },
			{ id: 4n },
			{ id: 4n },
			{ id: 5n },
			{ id: 42n },
		]);
		expect(await walk().columns(['id']).orderBy('id').distinct().all()).toEqual(
			[{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }],
		);
		expect(
			await walk()
				.columns(['id', 'depth'])
				.orderBy('id')
				.orderBy('depth')
				.distinctOn('id')
				.all(),
		).toEqual([
			{ id: 1n, depth: 1 },
			{ id: 3n, depth: 1 },
			{ id: 4n, depth: 2 },
			{ id: 5n, depth: 3 },
			{ id: 42n, depth: 0 },
		]);
		expect(
			await walk().columns(['id']).orderBy('id').groupBy(['id']).all(),
		).toEqual([{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
		expect(
			await walk()
				.columns(['id'])
				.orderBy('id')
				.limit(2)
				.offset(1)
				.distinct()
				.all(),
		).toEqual([{ id: 3n }, { id: 4n }]);
	});

	it('AC9 real-db-recursive-distinct: a read started before a builder change keeps its keys', async () => {
		const { setImmediate } = await import('node:timers/promises');
		let reportEntry!: (event: 'entered') => void;
		const entered = new Promise<'entered'>((resolve) => {
			reportEntry = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const before: (boolean | undefined)[] = [];
		const after: (readonly string[] | undefined)[] = [];
		const hooks = createHookManager()
			.beforeQuery(async (context) => {
				before.push(context.intent.distinct);
				reportEntry('entered');
				await gate;
				return context;
			})
			.afterQuery(({ intent }, rows) => {
				after.push(intent.distinctOn);
				return intent.distinctOn && Array.isArray(rows)
					? (rows.slice(1) as typeof rows)
					: rows;
			});
		const walk = await walkFactory(hooks);
		const builder = walk().columns(['id']).orderBy('id');
		await withStatementCount(async (count) => {
			const pending = builder.all();
			let settled = false;
			const finished = pending.then(
				() => {
					settled = true;
					return 'completed before hook';
				},
				() => {
					settled = true;
					return 'failed before hook';
				},
			);
			try {
				expect(await Promise.race([entered, finished])).toBe('entered');
				builder.distinct();
				await setImmediate();
				expect(count()).toBe(0);
				expect(settled).toBe(false);
			} finally {
				release();
				await finished;
			}
			expect(await pending).toEqual([
				{ id: 1n },
				{ id: 3n },
				{ id: 3n },
				{ id: 4n },
				{ id: 4n },
				{ id: 5n },
				{ id: 42n },
			]);
		});
		expect(await builder.all()).toEqual([
			{ id: 1n },
			{ id: 3n },
			{ id: 4n },
			{ id: 5n },
			{ id: 42n },
		]);
		expect(
			await walk().columns(['id']).orderBy('id').distinctOn('id').execute(),
		).toEqual([{ id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
		expect(before).toEqual([undefined, true, undefined]);
		expect(after).toEqual([undefined, undefined, ['id']]);
	});

	it.each([false, true])(
		'AC9 real-db-recursive-distinct: waits for a paused hook before sending SQL (distinct: %s)',
		async (distinct) => {
			const { setImmediate } = await import('node:timers/promises');
			let reportEntry!: (event: 'entered') => void;
			const entered = new Promise<'entered'>((resolve) => {
				reportEntry = resolve;
			});
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const failure = new Error('hook refused after release');
			const walk = await walkFactory(
				createHookManager().beforeQuery(async () => {
					reportEntry('entered');
					await gate;
					throw failure;
				}),
			);
			await withStatementCount(async (count) => {
				const builder = walk().columns(['id']);
				if (distinct) builder.distinct();
				const outcome = builder.all().then(
					() => 'completed before hook',
					(error: unknown) => error,
				);
				try {
					expect(await Promise.race([entered, outcome])).toBe('entered');
					await setImmediate();
					expect(count()).toBe(0);
				} finally {
					release();
					await outcome;
				}
				expect(await outcome).toBe(failure);
				expect(count()).toBe(0);
			});
		},
	);

	it('RT4b real-db-recursive-distinct: a refused name does not send the recursive statement', async () => {
		const { default: pg } = await import('pg');
		const walk = await walkFactory();
		const withRefusingHook = await walkFactory(
			createHookManager().beforeQuery(() => {
				throw new Error('hook refused first');
			}),
		);
		const originalQuery = pg.Client.prototype.query;
		await withStatementCount(async (count) => {
			const message = "CTE 'walk' does not project column 'nope'.";
			await expect(
				walk().columns(['id']).distinctOn('nope').all(),
			).rejects.toMatchObject({ message });
			expect(count()).toBe(0);
			await expect(
				walk().columns(['id']).groupBy(['nope']).all(),
			).rejects.toMatchObject({ message });
			expect(count()).toBe(0);
			await expect(
				withRefusingHook().columns(['id']).distinctOn('nope').all(),
			).rejects.toThrow(/^hook refused first$/);
			expect(count()).toBe(0);
			expect(
				await walk().columns(['id']).orderBy('id').distinct().all(),
			).toEqual([{ id: 1n }, { id: 3n }, { id: 4n }, { id: 5n }, { id: 42n }]);
			expect(count()).toBe(1);
		});
		expect(pg.Client.prototype.query).toBe(originalQuery);
	});

	it('RT4b restores the client when the statement count check throws', async () => {
		const { default: pg } = await import('pg');
		const originalQuery = pg.Client.prototype.query;
		const failure = new Error('statement count check failed');
		await expect(
			withStatementCount(async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(pg.Client.prototype.query).toBe(originalQuery);
	});
});
