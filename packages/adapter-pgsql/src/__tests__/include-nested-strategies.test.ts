const plan = nativePlan;

import { createOrm, eq, plan as nativePlan, or, ref, schema } from '@dbsp/core';
import { selectIncludeStrategy } from '@dbsp/core/internal';
import type { PlanReport, ResolvedIncludeStrategy } from '@dbsp/types';
import { NotYetSupportedError } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const db = schema({
	users: { id: { type: 'integer', primaryKey: true } },
	posts: {
		id: { type: 'integer', primaryKey: true },
		authorId: ref('users', { unique: true, as: 'author', inverse: 'posts' }),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		postId: ref('posts', { unique: true, as: 'post', inverse: 'comments' }),
	},
	tags: {
		id: { type: 'integer', primaryKey: true },
		postId: ref('posts', { as: 'post', inverse: 'tags' }),
	},
	categories: {
		id: { type: 'integer', primaryKey: true },
		parentId: ref('categories', {
			roles: {
				parent: 'parent',
				children: 'children',
				ancestors: 'ancestors',
			},
		}),
	},
} as const);
const adapter = createPgCompileOnlyAdapter({ model: db.model });
const orm = createOrm({ schema: db, adapter });
const strategies = ['join', 'json_agg', 'lateral', 'cte'] as const;
const path = /include\[0\]\(posts\)\.include\[0\]\(comments\)/;

describe('ordinary include strategy authority', () => {
	const jsonSql = `SELECT posts.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.users AS __t__ WHERE __t__.id = posts."authorId"), '[]'::json) AS author_json FROM pg_temp.posts WHERE posts.id = $1`;
	const joinSql =
		'SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id WHERE posts.id = $1';

	it.each([true, false])(
		'uses one compiler for planning and emission (captured policy: %s)',
		(hasCapturedPolicy) => {
			const live = createPgCompileOnlyAdapter({
				model: db.model,
				schemaName: 'pg_temp',
			});
			const snapshot = live.captureCompiler(() => db.model);
			if (!snapshot) throw new Error('Expected to capture the compiler');
			const capturedChoice = vi.fn(() => ({
				strategy: 'join' as const,
				reason: 'compiler preference',
				alternatives: ['json_agg', 'lateral'] as const,
			}));
			const liveChoice = vi.spyOn(live, 'resolveIncludeStrategy');
			const liveCompile = vi.spyOn(live, 'compile');
			const capturedCompile = vi.fn(snapshot.compile.bind(snapshot));
			live.captureCompiler = () =>
				Object.create(snapshot, {
					compile: { value: capturedCompile },
					resolveIncludeStrategy: {
						value: hasCapturedPolicy ? capturedChoice : undefined,
					},
				});
			const scoped = createOrm({ schema: db, adapter: live });
			const dump = scoped
				.select('posts')
				.include('author')
				.where(eq('id', 10))
				.dump();
			expect([dump.sql, dump.params]).toEqual([
				hasCapturedPolicy ? joinSql : jsonSql,
				[10],
			]);
			expect(
				dump.plan?.decisions.find((entry) => entry.type === 'include-strategy'),
			).toEqual({
				id: 'includestrategy-001',
				type: 'include-strategy',
				choice: hasCapturedPolicy ? 'join' : 'json_agg',
				reasoning: hasCapturedPolicy
					? 'Relation posts.author (belongsTo, cardinality: one) - using join selected by compiler preference'
					: 'Relation posts.author (belongsTo, cardinality: one) - using json_agg selected by nested output',
				alternatives: hasCapturedPolicy
					? ['json_agg', 'lateral']
					: ['join', 'lateral'],
				context: { intentPath: 'include[0]', nodeId: 'include[0]' },
			});
			expect([
				capturedChoice.mock.calls.length,
				capturedCompile.mock.calls.length,
			]).toEqual(hasCapturedPolicy ? [1, 1] : [0, 0]);
			expect([
				liveChoice.mock.calls.length,
				liveCompile.mock.calls.length,
			]).toEqual(hasCapturedPolicy ? [0, 0] : [1, 1]);
		},
	);

	const withoutMethod = () =>
		new Proxy(
			createPgCompileOnlyAdapter({ model: db.model, schemaName: 'pg_temp' }),
			{
				get(target, member, receiver) {
					if (member === 'resolveIncludeStrategy') return undefined;
					return Reflect.get(target, member, receiver);
				},
			},
		);

	it('keeps the filter that the options of plan() take from a class', () => {
		class TenantOptions {
			get defaultFilters() {
				return { posts: eq('authorId', 7) };
			}
		}
		const read = createPgCompileOnlyAdapter({ schemaName: 'pg_temp' }).compile(
			plan({ type: 'select', from: 'posts' }, db.model, new TenantOptions()),
			{ model: db.model },
		);
		expect([read.sql, read.parameters]).toEqual([
			'SELECT posts.* FROM pg_temp.posts WHERE posts."authorId" = $1',
			[7],
		]);
	});

	it('without the method, keeps the parent of a filtered row unless the author asks for the join', () => {
		const query = createOrm({
			schema: schema(db.definition, undefined, {
				defaultFilters: { users: eq('id', 2) },
			}),
			adapter: withoutMethod(),
		})
			.select('posts')
			.include('author');
		for (const [read, join] of [
			[query, 'LEFT JOIN'],
			[query.withPlanOptions({ defaultIncludeStrategy: 'join' }), 'JOIN'],
		] as const) {
			const dump = read.dump();
			expect([dump.sql, dump.params]).toEqual([
				`SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts ${join} pg_temp.users AS author ON posts."authorId" = author.id AND author.id = $1`,
				[2],
			]);
		}
	});

	it('without the method, refuses what a join cannot give', () => {
		const many = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author', inverse: 'posts' }),
			},
		});
		const orm = createOrm({ schema: many, adapter: withoutMethod() });
		expect(() => orm.select('users').include('posts').dump()).toThrow(
			"Include include[0](posts) cannot use 'join' for a to-many relation.",
		);
		expect(() =>
			orm.nql`users | select id, posts.id | limit posts 1 | flat`.dump(),
		).toThrow(
			"Flat output for relation 'posts' needs a lateral join, and so an adapter with resolveIncludeStrategy().",
		);
	});

	it('plans a join when the adapter has no strategy method', () => {
		const legacy = withoutMethod();
		const dump = createOrm({ schema: db, adapter: legacy })
			.select('posts')
			.include('author')
			.where(eq('id', 10))
			.dump();
		expect([dump.sql, dump.params]).toEqual([joinSql, [10]]);
		expect(
			dump.plan?.decisions.find((entry) => entry.type === 'include-strategy'),
		).toEqual({
			id: 'includestrategy-001',
			type: 'include-strategy',
			choice: 'join',
			reasoning:
				'Relation posts.author (belongsTo, cardinality: one) - using join selected by nested output',
			alternatives: [],
			context: { intentPath: 'include[0]', nodeId: 'include[0]' },
		});
	});

	it('asks the adapter once for an include of a program with a bind', () => {
		const live = createPgCompileOnlyAdapter({
			model: db.model,
			schemaName: 'pg_temp',
		});
		const choose = vi
			.spyOn(live, 'resolveIncludeStrategy')
			.mockImplementation(() => ({
				strategy: 'join',
				reason: 'compiler preference',
				alternatives: [],
			}));
		const program = createOrm({ schema: db, adapter: live })
			.nql`posts | where id = 10 | select id | bind picked
posts | where id in (picked | select id) | select id, author.id`;
		const plan = program.plan();
		expect(choose).toHaveBeenCalledTimes(1);
		const decision = plan.decisions.find((d) => d.type === 'include-strategy');
		expect([decision?.choice, decision?.reasoning]).toEqual([
			'join',
			'Relation posts.author (belongsTo, cardinality: one) - using join selected by compiler preference',
		]);
		// dump() makes its own plan, and the compiler does not ask again.
		expect(program.dump()).toMatchObject({
			sql: 'WITH picked AS (SELECT posts.id FROM pg_temp.posts WHERE posts.id = $1) SELECT posts.id, author.id AS "author.id", author.id AS __dbsp_presence_author FROM pg_temp.posts JOIN pg_temp.users AS author ON posts."authorId" = author.id WHERE posts.id = ANY (SELECT picked_subq_1.id FROM picked AS picked_subq_1)',
			params: [10],
		});
		expect(choose).toHaveBeenCalledTimes(2);
	});

	it('asks the adapter for a flat include of a program with a bind', () => {
		const live = createPgCompileOnlyAdapter({ schemaName: 'pg_temp' });
		const choose = vi.spyOn(live, 'resolveIncludeStrategy').mockReturnValue({
			strategy: 'lateral',
			reason: 'compiler preference',
			alternatives: [],
		});
		const dump = createOrm({ schema: db, adapter: live })
			.nql`posts | select id | bind picked
posts | where id in (picked | select id) | select id, author.id | flat`.dump();
		expect(choose.mock.calls.map(([{ output }]) => output)).toEqual(['flat']);
		expect(dump).toMatchObject({
			sql: 'WITH picked AS (SELECT posts.id FROM pg_temp.posts) SELECT posts.id, users_lat_0.id AS "author.id" FROM pg_temp.posts LEFT JOIN LATERAL (SELECT users_inner_0.id FROM pg_temp.users AS users_inner_0 WHERE users_inner_0.id = posts."authorId") AS users_lat_0 ON true WHERE posts.id = ANY (SELECT picked_subq_0.id FROM picked AS picked_subq_0)',
			params: [],
		});
	});

	it('reads a relation of a bound name with json_agg, and a column without a decision', () => {
		const live = createPgCompileOnlyAdapter({
			model: db.model,
			schemaName: 'pg_temp',
		});
		const choose = vi.spyOn(live, 'resolveIncludeStrategy');
		const orm = createOrm({ schema: db, adapter: live });
		const strategies = (dump: object) => {
			if (!('plan' in dump)) throw new Error('Expected a planned read');
			return (dump.plan as PlanReport).decisions
				.filter(({ type }) => type === 'include-strategy')
				.map(({ choice }) => choice);
		};
		const whole = orm.nql`posts | bind p
p | select id, author.*`.dump();
		expect(whole.sql).toBe(
			`WITH p AS (SELECT posts.* FROM pg_temp.posts) SELECT p.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.users AS __t__ WHERE __t__.id = p."authorId"), '[]'::json) AS author_json FROM p`,
		);
		expect(strategies(whole)).toEqual(['json_agg']);
		const list = orm.nql`posts | bind p
p | select id, tags.*`.dump();
		expect(list.sql).toBe(
			`WITH p AS (SELECT posts.* FROM pg_temp.posts) SELECT p.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'postId', __t__."postId") ORDER BY __t__.id ASC NULLS LAST) FROM pg_temp.tags AS __t__ WHERE __t__."postId" = p.id), '[]'::json) AS tags_json FROM p`,
		);
		expect(strategies(list)).toEqual(['json_agg']);
		for (const [root, column, sql] of [
			[
				'posts',
				'author.id',
				'WITH p AS (SELECT posts.* FROM pg_temp.posts) SELECT p.id, (SELECT rc_0.id FROM pg_temp.users AS rc_0 WHERE rc_0.id = p."authorId") AS "author.id" FROM p',
			],
			[
				'posts',
				'tags.id',
				`WITH p AS (SELECT posts.* FROM pg_temp.posts) SELECT p.id, (SELECT COALESCE(json_agg(rc_0.id ORDER BY CAST(rc_0.id AS text) NULLS LAST), '[]'::json) FROM pg_temp.tags AS rc_0 WHERE rc_0."postId" = p.id) AS "tags.id" FROM p`,
			],
			[
				'categories',
				'ancestors.id',
				`WITH p AS (SELECT categories.* FROM pg_temp.categories) SELECT p.id, (WITH RECURSIVE __rc_0 AS (SELECT __n.*, 1 AS __depth, ARRAY[__n.id] AS __visited FROM pg_temp.categories AS __n WHERE __n.id = p."parentId" UNION ALL SELECT __n.*, __rc_0.__depth + 1 AS __depth, __rc_0.__visited || __n.id AS __visited FROM __rc_0 JOIN pg_temp.categories AS __n ON __n.id = __rc_0."parentId" WHERE __rc_0.__depth < 10 AND __n.id <> ALL (__rc_0.__visited)) SELECT COALESCE(json_agg(__rc_0.id ORDER BY __rc_0.__depth), '[]'::json) FROM __rc_0) AS "ancestors.id" FROM p`,
			],
		]) {
			const read = orm.nql([
				`${root} | bind p\np | select id, ${column}`,
			] as unknown as TemplateStringsArray);
			const dump = read.dump();
			expect(dump.sql).toBe(sql);
			expect(strategies(dump)).toEqual([]);
			expect(strategies({ plan: read.plan() })).toEqual([]);
		}
		expect(choose).not.toHaveBeenCalled();
	});

	it('passes an explicit join to the compiler and refuses a different strategy', () => {
		const live = createPgCompileOnlyAdapter({
			model: db.model,
			schemaName: 'pg_temp',
		});
		const choose = vi.spyOn(live, 'resolveIncludeStrategy').mockReturnValue({
			strategy: 'json_agg',
			reason: 'compiler preference',
			alternatives: ['join'],
		});
		const scoped = createOrm({ schema: db, adapter: live });
		const query = scoped
			.select('posts')
			.include('author', { join: 'inner' })
			.where(eq('id', 10));
		expect(() => query.dump()).toThrow(
			expect.objectContaining({
				name: 'UnsupportedStrategyError',
				message:
					"Include at include[0](author) requires strategy 'join' selected by explicit join, but the adapter chose 'json_agg'.",
			}),
		);
		expect(choose.mock.calls.map(([request]) => request.requested)).toEqual([
			{ strategy: 'join', reason: 'explicit join' },
		]);
		choose.mockReturnValue({
			strategy: 'join',
			reason: 'compiler preference',
			alternatives: [],
		});
		const dump = query.dump();
		expect([dump.sql, dump.params]).toEqual([joinSql, [10]]);
		expect(
			dump.plan?.decisions.find((entry) => entry.type === 'include-strategy')
				?.reasoning,
		).toBe(
			'Relation posts.author (belongsTo, cardinality: one) - using join selected by explicit join',
		);
	});

	it('refuses a free lateral strategy that would repeat a nested parent', () => {
		const schemaWithMany = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author', inverse: 'posts' }),
			},
		});
		const live = createPgCompileOnlyAdapter({ model: schemaWithMany.model });
		const choose = vi.spyOn(live, 'resolveIncludeStrategy').mockReturnValue({
			strategy: 'lateral',
			reason: 'compiler preference',
			alternatives: [],
		});
		const emit = vi.spyOn(live, 'compile');
		const query = createOrm({ schema: schemaWithMany, adapter: live })
			.select('users')
			.include('posts');
		expect(() => query.dump()).toThrow(
			expect.objectContaining({
				name: 'InvalidOperationError',
				message:
					"Invalid include: Include include[0](posts) cannot use 'lateral' for a nested to-many relation. Use NQL | flat or choose a strategy that returns one array per parent.",
			}),
		);
		expect(choose).toHaveBeenCalledTimes(1);
		expect(emit).not.toHaveBeenCalled();
	});
});

function refuses(compile: () => unknown, parent: string, child: string) {
	let returned: unknown;
	expect(() => {
		returned = compile();
	}).toThrow(
		new RegExp(`parent strategy ${parent}.*child strategy ${child}.*#894`),
	);
	expect(() => compile()).toThrow(path);
	expect(returned).toBeUndefined();
}
function nestedPlan(
	parent: ResolvedIncludeStrategy,
	child: ResolvedIncludeStrategy,
) {
	const intent = {
		type: 'select' as const,
		from: 'users',
		include: [{ relation: 'posts', include: [{ relation: 'comments' }] }],
	};
	if (parent === child && parent !== 'cte')
		return plan(intent, db.model, { defaultIncludeStrategy: parent });
	const p = plan(intent, db.model);
	return {
		...p,
		decisions: p.decisions.map((d) =>
			d.type === 'include-strategy'
				? {
						...d,
						choice: d.context.intentPath === 'include[0]' ? parent : child,
					}
				: d,
		),
	} as PlanReport;
}
describe('#894 nested strategy refusal', () => {
	for (const parent of strategies)
		for (const child of strategies) {
			if (parent === child && parent !== 'cte') continue;
			it(`refuses external ${parent}→${child} before returning SQL`, () =>
				expect(() => adapter.compile(nestedPlan(parent, child))).toThrow(
					new Error(
						'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
					),
				));
		}
	for (const [parent, child] of [
		['join', 'json_agg'],
		['json_agg', 'join'],
	] as const) {
		it(`refuses public ${parent}→${child} before returning SQL`, () =>
			refuses(
				() =>
					orm
						.select('users')
						.withPlanOptions({
							defaultIncludeStrategy: parent === 'join' ? child : parent,
						})
						.include('posts', {
							...(parent === 'join' && { join: 'inner' }),
							include: [
								{
									relation: 'comments',
									...(child === 'join' && { join: 'inner' }),
								},
							],
						})
						.dump(),
				parent,
				child,
			));
	}
	it('refuses recursive + join before returning SQL', () => {
		let returned: unknown;
		expect(() => {
			returned = orm
				.select('categories')
				.include('children', {
					recursive: true,
					direction: 'descendants',
					join: 'inner',
				})
				.dump();
		}).toThrow(
			/include\[0\]\(children\).*recursive includes compile as a CTE.*#894/,
		);
		expect(returned).toBeUndefined();
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'categories',
					include: [
						{
							relation: 'children',
							recursive: {},
							join: 'inner',
						},
					],
				},
				db.model,
			),
		).toThrow(
			/include\[0\]\(children\).*recursive includes compile as a CTE.*#894/,
		);
	});
});
const sameSql: Record<string, string> = {
	join: 'SELECT users.*, posts.id AS "posts.id", posts."authorId" AS "posts.authorId", posts.id AS __dbsp_presence_posts, comments.id AS "posts.comments.id", comments."postId" AS "posts.comments.postId", comments.id AS "__dbsp_presence_posts.comments" FROM users LEFT JOIN posts AS posts ON users.id = posts."authorId" LEFT JOIN comments AS comments ON posts.id = comments."postId"',
	json_agg:
		"SELECT users.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'authorId', __t__.\"authorId\") || jsonb_build_object('comments', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id, 'postId', __t1__.\"postId\") ORDER BY __t1__.id ASC NULLS LAST) FROM comments AS __t1__ WHERE __t1__.\"postId\" = __t__.id), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM posts AS __t__ WHERE __t__.\"authorId\" = users.id), '[]'::json) AS posts_json FROM users",
	lateral:
		'SELECT users.*, posts_lat_0.id AS "posts.id", posts_lat_0."authorId" AS "posts.authorId", posts_lat_0.__dbsp_presence_posts AS __dbsp_presence_posts, comments_lat_1.id AS "posts.comments.id", comments_lat_1."postId" AS "posts.comments.postId", comments_lat_1."__dbsp_presence_posts.comments" AS "__dbsp_presence_posts.comments" FROM users LEFT JOIN LATERAL (SELECT posts_inner_0.id, posts_inner_0."authorId", posts_inner_0.id AS __dbsp_presence_posts FROM posts AS posts_inner_0 WHERE posts_inner_0."authorId" = users.id) AS posts_lat_0 ON true LEFT JOIN LATERAL (SELECT comments_inner_1.id, comments_inner_1."postId", comments_inner_1.id AS "__dbsp_presence_posts.comments" FROM comments AS comments_inner_1 WHERE comments_inner_1."postId" = posts_lat_0.id) AS comments_lat_1 ON true',
};
describe('#894 supported SQL', () => {
	for (const strategy of ['join', 'json_agg', 'lateral'] as const) {
		it(`${strategy}→${strategy} preserves SQL and params`, () => {
			const result = adapter.compile(nestedPlan(strategy, strategy));
			expect(result.sql).toBe(sameSql[strategy]);
			expect(result.parameters).toEqual([]);
		});
	}
	it('object-form join→join preserves both inner joins', () => {
		const result = orm
			.select('users')
			.include('posts', {
				join: 'inner',
				include: [{ relation: 'comments', join: 'inner' }],
			})
			.dump();
		expect(result.sql).toBe(
			'SELECT users.*, posts.id AS "posts.id", posts."authorId" AS "posts.authorId", posts.id AS __dbsp_presence_posts, comments.id AS "posts.comments.id", comments."postId" AS "posts.comments.postId", comments.id AS "__dbsp_presence_posts.comments" FROM users JOIN posts AS posts ON users.id = posts."authorId" JOIN comments AS comments ON posts.id = comments."postId"',
		);
		expect(result.params).toEqual([]);
	});
});
it.each([10, 20])(
	'#895 external refusal does not read %s decision choices',
	(count) => {
		const issued = plan(
			{
				type: 'select',
				from: 'users',
				include: Array.from({ length: count }, () => ({ relation: 'posts' })),
			},
			db.model,
		);
		let reads = 0;
		const external = {
			...issued,
			decisions: issued.decisions.map((decision) => ({
				...decision,
				get choice() {
					reads++;
					return decision.choice;
				},
			})),
		};
		expect(() => adapter.compile(external)).toThrow(
			new Error(
				'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
			),
		);
		expect(reads).toBe(0);
	},
);

describe('#894 pathless include assignments', () => {
	const pathless = (p: PlanReport): PlanReport => ({
		...p,
		decisions: p.decisions.map((d) => {
			if (d.type !== 'include-strategy') return d;
			const context = { ...d.context };
			delete context.intentPath;
			return { ...d, context };
		}),
	});
	it('refuses nested same-name json_agg→join before extraction', () => {
		const repeated = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', {
					unique: true,
					as: 'author',
					inverse: 'children',
				}),
			},
			comments: {
				id: { type: 'integer', primaryKey: true },
				postId: ref('posts', { unique: true, as: 'post', inverse: 'children' }),
			},
		} as const);
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'users',
					include: [
						{
							relation: 'children',
							include: [{ relation: 'children', join: 'inner' }],
						},
					],
				},
				repeated.model,
				{ defaultIncludeStrategy: 'json_agg' },
			),
		).toThrow(
			new Error(
				'Nested include at include[0](children).include[0](children) has parent strategy json_agg and child strategy join; mixed strategies and includes under cte are refused (oorabona/db-semantic-planner#894).',
			),
		);
		const coherent = plan(
			{
				type: 'select',
				from: 'users',
				include: [
					{ relation: 'children', include: [{ relation: 'children' }] },
				],
			},
			repeated.model,
			{ defaultIncludeStrategy: 'json_agg' },
		);
		expect(() =>
			createPgCompileOnlyAdapter({ model: repeated.model }).compile(
				pathless(coherent),
			),
		).toThrow(
			'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
		);
	});
	it('refuses sibling same-name includes sharing one pathless decision', () => {
		const p = pathless(nestedPlan('join', 'join'));
		const decision = p.decisions.find((d) => d.type === 'include-strategy');
		expect(decision).toBeDefined();
		expect(() =>
			adapter.compile({
				...p,
				intent: {
					type: 'select',
					from: 'users',
					include: [{ relation: 'posts' }, { relation: 'posts' }],
				},
				decisions: [decision!],
			}),
		).toThrow(
			'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
		);
	});
	it('refuses reusing one decision through its relation and alias', () => {
		const p = pathless(nestedPlan('join', 'join'));
		const decision = p.decisions.find((d) => d.type === 'include-strategy');
		expect(decision).toBeDefined();
		expect(() =>
			adapter.compile({
				...p,
				decisions: [
					{
						...decision!,
						context: { ...decision!.context, includeAlias: 'comments' },
					},
				],
			}),
		).toThrow(
			'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
		);
	});
	it('refuses unique pathless external assignments', () => {
		expect(() => adapter.compile(pathless(nestedPlan('join', 'join')))).toThrow(
			new Error(
				'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
			),
		);
	});
});

describe('#900 flat strategy precedence', () => {
	it('compiles lateral default throughout a limit-free nested flat chain', () => {
		const p = plan(
			{
				type: 'select',
				from: 'users',
				include: [
					{
						relation: 'posts',
						strategy: 'flat',
						include: [{ relation: 'comments', strategy: 'flat' }],
					},
				],
			},
			db.model,
			{
				defaultIncludeStrategy: 'lateral',
				adapter: { resolveIncludeStrategy: selectIncludeStrategy },
			},
		);
		const result = adapter.compile(p);
		expect(result.sql).toBe(
			'SELECT users.*, posts_lat_0.id AS "posts.id", posts_lat_0."authorId" AS "posts.authorId", comments_lat_1.id AS "posts.comments.id", comments_lat_1."postId" AS "posts.comments.postId" FROM users LEFT JOIN LATERAL (SELECT posts_inner_0.id, posts_inner_0."authorId" FROM posts AS posts_inner_0 WHERE posts_inner_0."authorId" = users.id) AS posts_lat_0 ON true LEFT JOIN LATERAL (SELECT comments_inner_1.id, comments_inner_1."postId" FROM comments AS comments_inner_1 WHERE comments_inner_1."postId" = posts_lat_0.id) AS comments_lat_1 ON true',
		);
		expect(result.parameters).toEqual([]);
	});
	it('preserves include.where refusal with applicable lateral default', () => {
		expect(() =>
			plan(
				{
					type: 'select',
					from: 'users',
					include: [{ relation: 'posts', strategy: 'flat', where: or() }],
				},
				db.model,
				{
					defaultIncludeStrategy: 'lateral',
					adapter: { resolveIncludeStrategy: selectIncludeStrategy },
				},
			),
		).toThrow(
			new NotYetSupportedError(
				'include where',
				'lateral include at include[0](posts)',
				892,
			),
		);
	});
});
