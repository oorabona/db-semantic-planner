import {
	batchValues,
	createOrm,
	eq,
	exists,
	exprRef,
	inSubquery,
	isNull,
	planRecursive,
	rawExists,
	ref,
	schema,
	subquery,
} from '@dbsp/core';
import type { RecursiveIntent } from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const db = schema(
	{
		nodes: {
			id: { type: 'integer', primaryKey: true },
			parentId: ref('nodes', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
			hidden: { type: 'timestamp', nullable: true },
		},
		edges: {
			id: { type: 'integer', primaryKey: true },
			fromId: 'integer',
			toId: 'integer',
			hidden: { type: 'timestamp', nullable: true },
		},
	},
	undefined,
	{ defaultFilters: { nodes: isNull('hidden') } },
);
const adapter = createPgCompileOnlyAdapter();
const orm = createOrm({ schema: db, adapter });
const standalone: RecursiveIntent = {
	type: 'recursive',
	cteName: 'walk',
	start: {
		from: 'nodes',
		nodeIdExpr: { kind: 'column', name: 'id' },
		where: eq('id', 1),
	},
	traversal: {
		kind: 'adjacency',
		nodeTable: 'nodes',
		nodeId: 'id',
		parentId: 'parentId',
		direction: 'descendants',
	},
	maxDepth: 3,
};
function compile(intent: RecursiveIntent, filters: typeof db.defaultFilters) {
	const result = adapter.compileRecursive(
		planRecursive(intent, db.model, {
			...(filters && { defaultFilters: filters }),
		}),
		db.model,
	);
	return { sql: result.sql, params: result.parameters };
}
function dumped(query: {
	dump(): { sql: string; params: readonly unknown[] };
}) {
	const { sql, params } = query.dump();
	return { sql, params };
}

describe('default filters in composed reads', () => {
	it('filters recursive include anchor and step with a complete builder opt-out', () => {
		const build = (o: typeof orm) =>
			o.select('nodes').include('children', {
				recursive: true,
				direction: 'descendants',
				flat: true,
			});
		expect(dumped(build(orm))).toEqual({
			sql: 'SELECT nodes.*, COALESCE((WITH RECURSIVE children_walk AS (SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, 1 AS __depth, array_remove(ARRAY[nodes.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM nodes AS __n WHERE __n."parentId" = nodes.id AND __n.id IS DISTINCT FROM nodes.id AND __n.id IS NOT NULL AND __n.hidden IS NULL UNION ALL SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, children_walk.__depth + 1 AS __depth, children_walk.__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM children_walk JOIN nodes AS __n ON __n."parentId" = children_walk.id WHERE children_walk.__depth < 100 AND __n.id <> ALL (children_walk.__visited) AND __n.hidden IS NULL), children_output AS (SELECT children_walk.id, children_walk."parentId", children_walk.hidden, children_walk.__depth, children_walk.__visited, children_walk.__node_text, children_walk.__parent_text FROM children_walk UNION ALL SELECT nodes.id AS id, nodes."parentId" AS "parentId", nodes.hidden AS hidden, 0 AS __depth, array_remove(ARRAY[nodes.id], NULL) AS __visited, CAST(nodes.id AS text) AS __node_text, CAST(nodes."parentId" AS text) AS __parent_text) SELECT json_agg(json_build_object(\'id\', children_walk.id, \'parentId\', children_walk."parentId", \'hidden\', children_walk.hidden, \'__dbsp_node\', children_walk.__node_text, \'__dbsp_parent\', children_walk.__parent_text, \'__dbsp_depth\', children_walk.__depth) ORDER BY children_walk.__depth, children_walk.id) FROM children_output AS children_walk), \'[]\'::json) AS children_json FROM nodes WHERE nodes.hidden IS NULL',
			params: [],
		});
		expect(dumped(build(orm.withoutDefaultFilters()))).toEqual({
			sql: 'SELECT nodes.*, COALESCE((WITH RECURSIVE children_walk AS (SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, 1 AS __depth, array_remove(ARRAY[nodes.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM nodes AS __n WHERE __n."parentId" = nodes.id AND __n.id IS DISTINCT FROM nodes.id AND __n.id IS NOT NULL UNION ALL SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, children_walk.__depth + 1 AS __depth, children_walk.__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM children_walk JOIN nodes AS __n ON __n."parentId" = children_walk.id WHERE children_walk.__depth < 100 AND __n.id <> ALL (children_walk.__visited)), children_output AS (SELECT children_walk.id, children_walk."parentId", children_walk.hidden, children_walk.__depth, children_walk.__visited, children_walk.__node_text, children_walk.__parent_text FROM children_walk UNION ALL SELECT nodes.id AS id, nodes."parentId" AS "parentId", nodes.hidden AS hidden, 0 AS __depth, array_remove(ARRAY[nodes.id], NULL) AS __visited, CAST(nodes.id AS text) AS __node_text, CAST(nodes."parentId" AS text) AS __parent_text) SELECT json_agg(json_build_object(\'id\', children_walk.id, \'parentId\', children_walk."parentId", \'hidden\', children_walk.hidden, \'__dbsp_node\', children_walk.__node_text, \'__dbsp_parent\', children_walk.__parent_text, \'__dbsp_depth\', children_walk.__depth) ORDER BY children_walk.__depth, children_walk.id) FROM children_output AS children_walk), \'[]\'::json) AS children_json FROM nodes',
			params: [],
		});
	});
	it('preserves the policy of every leaf in a mixed union', () => {
		const build = (o: typeof orm) =>
			o
				.select('nodes')
				.join('parent')
				.unionAll(o.select('nodes').withoutDefaultFilters());
		expect(dumped(build(orm))).toEqual({
			sql: 'SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id AND parent.hidden IS NULL WHERE nodes.hidden IS NULL UNION ALL SELECT nodes.* FROM nodes',
			params: [],
		});
		expect(dumped(build(orm.withoutDefaultFilters()))).toEqual({
			sql: 'SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id UNION ALL SELECT nodes.* FROM nodes',
			params: [],
		});
	});
	it('filters the fluent CTE outer body and allows its opt-out', () => {
		const build = (o: typeof orm) =>
			o
				.withCte('lookups')
				.fromUnnest({ id: [1] })
				.query(o.select('nodes').join('parent'));
		expect(dumped(build(orm))).toEqual({
			sql: 'WITH lookups AS (SELECT t.id AS id FROM unnest(CAST($1 AS int4[])) AS t(id)) SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id AND parent.hidden IS NULL WHERE nodes.hidden IS NULL',
			params: [[1]],
		});
		expect(dumped(build(orm.withoutDefaultFilters()))).toEqual({
			sql: 'WITH lookups AS (SELECT t.id AS id FROM unnest(CAST($1 AS int4[])) AS t(id)) SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id',
			params: [[1]],
		});
	});
	it('preserves independent policies for recursive CTE anchor and step bodies', () => {
		const build = (o: typeof orm) =>
			o.recursive('walk', {
				base: o.select('nodes').join('parent'),
				step: o.select('nodes').join('parent').withoutDefaultFilters(),
			});
		expect(dumped(build(orm))).toEqual({
			sql: 'WITH RECURSIVE walk AS (SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id AND parent.hidden IS NULL WHERE nodes.hidden IS NULL UNION ALL SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id) SELECT walk.* FROM walk',
			params: [],
		});
		expect(dumped(build(orm.withoutDefaultFilters()))).toEqual({
			sql: 'WITH RECURSIVE walk AS (SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id UNION ALL SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id) SELECT walk.* FROM walk',
			params: [],
		});
	});
	it('filters standalone recursive anchor and step scans', () => {
		expect(compile(standalone, db.defaultFilters)).toEqual({
			sql: 'WITH RECURSIVE walk AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM nodes AS __n WHERE __n.id = $1 AND __n.hidden IS NULL UNION ALL SELECT __n.id AS id, walk.__depth + 1 AS __depth, walk.__visited || __n.id AS __visited FROM walk JOIN nodes AS __n ON __n."parentId" = walk.id WHERE walk.__depth < 3 AND __n.id <> ALL (walk.__visited) AND __n.hidden IS NULL) SELECT walk.id AS id FROM walk',
			params: [1],
		});
		expect(compile(standalone, undefined)).toEqual({
			sql: 'WITH RECURSIVE walk AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM nodes AS __n WHERE __n.id = $1 UNION ALL SELECT __n.id AS id, walk.__depth + 1 AS __depth, walk.__visited || __n.id AS __visited FROM walk JOIN nodes AS __n ON __n."parentId" = walk.id WHERE walk.__depth < 3 AND __n.id <> ALL (walk.__visited)) SELECT walk.id AS id FROM walk',
			params: [1],
		});
	});
	it('refuses a filtered junction by name while filtering edge traversal nodes', () => {
		const edge: RecursiveIntent = {
			...standalone,
			traversal: {
				kind: 'edge-table',
				nodeTable: 'nodes',
				nodeId: 'id',
				edgeTable: 'edges',
				edgeFrom: 'fromId',
				edgeTo: 'toId',
				direction: 'out',
			},
		};
		expect(() => compile(edge, { edges: isNull('hidden') })).toThrowError(
			new Error(
				"Default filter for table 'edges' is not supported at recursive.traversal.edgeTable.",
			),
		);
		expect(compile(edge, db.defaultFilters)).toEqual({
			sql: 'WITH RECURSIVE walk AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM nodes AS __n WHERE __n.id = $1 AND __n.hidden IS NULL UNION ALL SELECT __n.id AS id, walk.__depth + 1 AS __depth, walk.__visited || __n.id AS __visited FROM walk JOIN edges AS __e ON __e."fromId" = walk.id JOIN nodes AS __n ON __n.id = __e."toId" WHERE walk.__depth < 3 AND __n.id <> ALL (walk.__visited) AND __n.hidden IS NULL) SELECT walk.id AS id FROM walk',
			params: [1],
		});
		expect(compile(edge, undefined)).toEqual({
			sql: 'WITH RECURSIVE walk AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM nodes AS __n WHERE __n.id = $1 UNION ALL SELECT __n.id AS id, walk.__depth + 1 AS __depth, walk.__visited || __n.id AS __visited FROM walk JOIN edges AS __e ON __e."fromId" = walk.id JOIN nodes AS __n ON __n.id = __e."toId" WHERE walk.__depth < 3 AND __n.id <> ALL (walk.__visited)) SELECT walk.id AS id FROM walk',
			params: [1],
		});
	});
	it('resolves recursive predicates with only the current node scan visible', () => {
		expect(() =>
			compile(standalone, { nodes: eq('parent.hidden', null) }),
		).toThrow(
			/Default filter for table 'nodes' must reference only its own scan/,
		);
		expect(compile(standalone, undefined)).toEqual({
			sql: 'WITH RECURSIVE walk AS (SELECT __n.id AS id, 1 AS __depth, ARRAY[__n.id] AS __visited FROM nodes AS __n WHERE __n.id = $1 UNION ALL SELECT __n.id AS id, walk.__depth + 1 AS __depth, walk.__visited || __n.id AS __visited FROM walk JOIN nodes AS __n ON __n."parentId" = walk.id WHERE walk.__depth < 3 AND __n.id <> ALL (walk.__visited)) SELECT walk.id AS id FROM walk',
			params: [1],
		});
		const includes = orm
			.select('nodes')
			.include('children', { recursive: true, direction: 'descendants' })
			.plan().execution?.includes;
		const scans = includes?.[0]?.recursiveRanges;
		expect(scans?.anchorDefaultFilter).toBeDefined();
		expect(scans?.stepDefaultFilter).toBeDefined();
		expect(scans?.next.id).not.toBe(includes?.[0]?.targetRange.id);
	});
	it('keeps appended set leaves filtered after a mixed union', () => {
		const query = orm
			.select('nodes')
			.unionAll(orm.select('nodes').withoutDefaultFilters())
			.except(orm.select('nodes').join('parent'));
		expect(dumped(query)).toEqual({
			sql: '(SELECT nodes.* FROM nodes WHERE nodes.hidden IS NULL UNION ALL SELECT nodes.* FROM nodes) EXCEPT SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id AND parent.hidden IS NULL WHERE nodes.hidden IS NULL',
			params: [],
		});
	});
	it('refuses a recursive CTE named like its base table without a schema, and qualifies the base with one', () => {
		const build = (o: typeof orm) =>
			o.recursive('nodes', {
				base: o.select('nodes'),
				step: o.select('nodes'),
			});
		const refusal = new Error(
			"Declared table 'nodes' emits as 'nodes', which is shadowed by bind or CTE 'nodes' in scope.",
		);
		expect(() => build(orm).dump()).toThrowError(refusal);
		expect(() => build(orm.withoutDefaultFilters()).dump()).toThrowError(
			refusal,
		);
		expect(dumped(build(orm.withSchema('probe')))).toEqual({
			sql: 'WITH RECURSIVE nodes AS (SELECT nodes.* FROM probe.nodes WHERE nodes.hidden IS NULL UNION ALL SELECT nodes.* FROM nodes) SELECT nodes.* FROM nodes',
			params: [],
		});
		expect(
			dumped(build(orm.withoutDefaultFilters().withSchema('probe'))),
		).toEqual({
			sql: 'WITH RECURSIVE nodes AS (SELECT nodes.* FROM probe.nodes UNION ALL SELECT nodes.* FROM nodes) SELECT nodes.* FROM nodes',
			params: [],
		});
	});
});

function shadowedCte() {
	const local = createOrm({
		schema: schema(
			{
				users: { id: { type: 'integer', primaryKey: true }, active: 'boolean' },
				lookup: { id: { type: 'integer', primaryKey: true } },
				posts: {
					id: { type: 'integer', primaryKey: true },
					authorId: ref('users', { as: 'author' }),
				},
			},
			undefined,
			{ defaultFilters: { users: eq('active', true) } },
		),
		adapter,
	});
	// The CTE `users` shadows the model table; `withActive` makes it project
	// the filter's column too.
	const under =
		(o: typeof local, withActive = false) =>
		(body: ReturnType<typeof local.select>) =>
			o
				.withCte('users')
				.fromUnnest(withActive ? { id: [1], active: [false] } : { id: [1] })
				.query(body);
	return { local, query: under(local), under };
}
const USERS_CTE =
	'WITH users AS (SELECT t.id AS id FROM unnest(CAST($1 AS int4[])) AS t(id))';
const USERS_ACTIVE_CTE =
	'WITH users AS (SELECT t.id AS id, t.active AS active FROM unnest(CAST($1 AS int4[]), CAST($2 AS bool[])) AS t(id, active))';

describe('a name reads the visible CTE of that name', () => {
	it('does not filter an explicit join to a CTE-shadowed table', () => {
		const { local, query } = shadowedCte();
		expect(
			dumped(
				query(
					local.select('posts').join('users', {
						as: 'u',
						type: 'left',
						on: eq('authorId', exprRef('u.id')),
					}),
				),
			),
		).toEqual({
			sql: `${USERS_CTE} SELECT posts.* FROM posts LEFT JOIN users AS u ON posts."authorId" = u.id`,
			params: [[1]],
		});
	});

	it('reads the CTE for a join include of the shadowed target, with and without a schema', () => {
		const { local, under } = shadowedCte();
		const body = (o: typeof local) =>
			o.select('posts').include('author', { join: 'left' });
		expect(dumped(under(local)(body(local)))).toEqual({
			sql: `${USERS_CTE} SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM posts LEFT JOIN users AS author ON posts."authorId" = author.id`,
			params: [[1]],
		});
		const probe = local.withSchema('probe');
		expect(dumped(under(probe)(body(probe)))).toEqual({
			sql: `${USERS_CTE} SELECT posts.*, author.id AS "author.id", author.id AS __dbsp_presence_author FROM probe.posts LEFT JOIN users AS author ON posts."authorId" = author.id`,
			params: [[1]],
		});
	});

	it('reads the CTE for a json_agg include of the shadowed target, with and without a schema', () => {
		const { local, under } = shadowedCte();
		const body = (o: typeof local) =>
			o
				.select('posts')
				.include('author')
				.withPlanOptions({ defaultIncludeStrategy: 'json_agg' });
		const aggregate =
			"COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = posts.\"authorId\"), '[]'::json) AS author_json";
		expect(dumped(under(local)(body(local)))).toEqual({
			sql: `${USERS_CTE} SELECT posts.*, ${aggregate} FROM posts`,
			params: [[1]],
		});
		const probe = local.withSchema('probe');
		expect(dumped(under(probe)(body(probe)))).toEqual({
			sql: `${USERS_CTE} SELECT posts.*, ${aggregate} FROM probe.posts`,
			params: [[1]],
		});
	});

	it('reads the CTE at the root, unqualified and unfiltered', () => {
		const { local, under } = shadowedCte();
		const expected = {
			sql: `${USERS_CTE} SELECT users.* FROM users`,
			params: [[1]],
		};
		expect(dumped(under(local)(local.select('users')))).toEqual(expected);
		const probe = local.withSchema('probe');
		expect(dumped(under(probe)(probe.select('users')))).toEqual(expected);
	});

	it('reads the CTE through a relation predicate, a relation path and a scalar body', () => {
		const { local, query } = shadowedCte();
		expect(
			dumped(query(local.select('posts').where(exists('author')))),
		).toEqual({
			sql: `${USERS_CTE} SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts."authorId" = users_exists_0.id)`,
			params: [[1]],
		});
		expect(
			dumped(
				query(
					local
						.select('posts')
						.where(
							subquery('posts')
								.select('id')
								.where(exists('author'))
								.build()
								.toWhereIntent('id', 'eq'),
						),
				),
			),
		).toEqual({
			sql: `${USERS_CTE} SELECT posts.* FROM posts WHERE posts.id = (SELECT posts_subq_0.id FROM posts AS posts_subq_0 WHERE EXISTS (SELECT 1 FROM users AS users_exists_1 WHERE posts_subq_0."authorId" = users_exists_1.id))`,
			params: [[1]],
		});
		expect(
			dumped(
				query(
					local
						.select('users')
						.columns(['id'])
						.where(
							rawExists(
								subquery('posts').select('id').where(eq('author.id', 1)),
							),
						),
				),
			),
		).toEqual({
			sql: `${USERS_CTE} SELECT users.id FROM users WHERE EXISTS (SELECT posts_sq.id FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts_sq."authorId" = users_exists_0.id AND users_exists_0.id = $2))`,
			params: [[1], 1],
		});
	});

	it('addresses a column of the CTE: refused when not projected, the user predicate alone when projected', () => {
		const { local, under } = shadowedCte();
		const body = local.select('posts').where(eq('author.active', true));
		expect(() => under(local)(body).dump()).toThrowError(
			new Error(
				"Local relation 'users_exists_0' does not project expression column 'active'.",
			),
		);
		expect(dumped(under(local, true)(body))).toEqual({
			sql: `${USERS_ACTIVE_CTE} SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts."authorId" = users_exists_0.id AND users_exists_0.active = $3)`,
			params: [[1], [false], true],
		});
	});

	it.each(['users', 'l'])(
		'reads the CTE in a body beside a join aliased %s',
		(as) => {
			const { local, under } = shadowedCte();
			const probe = local.withSchema('probe');
			const joined = (body: ReturnType<typeof subquery>) =>
				under(probe)(
					probe.select('posts').join('lookup', {
						as,
						on: inSubquery(`${as}.id`, body),
					}),
				);
			expect(dumped(joined(subquery('users').select('id')))).toEqual({
				sql: `${USERS_CTE} SELECT posts.* FROM probe.posts JOIN probe.lookup AS ${as} ON ${as}.id = ANY (SELECT users_subq_0.id FROM users AS users_subq_0)`,
				params: [[1]],
			});
			expect(() =>
				joined(subquery('users').select('id').where(eq('active', true))).dump(),
			).toThrowError(
				new Error(
					"Local relation 'users_subq_0' does not project expression column 'active'.",
				),
			);
		},
	);

	it('reads the declared table in a body beside a VALUES root aliased like it', () => {
		const { local } = shadowedCte();
		expect(
			dumped(
				local
					.withCte('ids')
					.fromUnnest({ id: [1] })
					.query(
						local
							.from(batchValues([[2]], ['id'], ['int4'], { alias: 'users' }))
							.where(rawExists(subquery('users').select('id'))),
					),
			),
		).toEqual({
			sql: 'WITH ids AS (SELECT t.id AS id FROM unnest(CAST($1 AS int4[])) AS t(id)) SELECT users.* FROM unnest(CAST($2 AS int4[])) AS users(id) WHERE EXISTS (SELECT users_sq.id FROM users AS users_sq WHERE users_sq.active = $3)',
			params: [[1], [2], true],
		});
	});

	it.each(['cte', 'lateral'] as const)(
		'refuses a filtered %s include of the shadowed target until #1196, by role and by table name',
		(strategy) => {
			const { local, under } = shadowedCte();
			const refusal =
				'a default-filtered include of a CTE-shadowed target with the cte or lateral strategy in an include is not supported yet (#1196).';
			for (const o of [local, local.withSchema('probe')])
				for (const relation of ['author', 'users'])
					expect(() =>
						under(
							o,
							true,
						)(
							o
								.select('posts')
								.include(relation)
								.withPlanOptions({ defaultIncludeStrategy: strategy }),
						).dump(),
					).toThrowError(refusal);
		},
	);

	it('keeps the SQL of an opted-out cte or lateral include of the shadowed target', () => {
		const { local, under } = shadowedCte();
		const off = local.withoutDefaultFilters().withSchema('probe');
		const body = (strategy: 'cte' | 'lateral') =>
			under(
				off,
				true,
			)(
				off
					.select('posts')
					.include('author')
					.withPlanOptions({ defaultIncludeStrategy: strategy }),
			);
		expect(dumped(body('cte'))).toEqual({
			sql: `${USERS_ACTIVE_CTE}, author_cte AS (SELECT users_inner_0.* FROM probe.users AS users_inner_0) SELECT posts.* FROM probe.posts LEFT JOIN author_cte AS author_ref_0 ON posts."authorId" = author_ref_0.id`,
			params: [[1], [false]],
		});
		expect(dumped(body('lateral'))).toEqual({
			sql: `${USERS_ACTIVE_CTE} SELECT posts.*, users_lat_0.id AS "author.id", users_lat_0.active AS "author.active", users_lat_0.__dbsp_presence_author AS __dbsp_presence_author FROM probe.posts LEFT JOIN LATERAL (SELECT users_inner_0.id, users_inner_0.active, users_inner_0.id AS __dbsp_presence_author FROM probe.users AS users_inner_0 WHERE users_inner_0.id = posts."authorId") AS users_lat_0 ON true`,
			params: [[1], [false]],
		});
	});

	it('takes no model filter in an ORM-issued body that reads the CTE (#1182)', () => {
		const local = createOrm({
			schema: schema(
				{
					users: {
						id: { type: 'integer', primaryKey: true },
						active: 'boolean',
					},
					posts: {
						id: { type: 'integer', primaryKey: true },
						authorId: ref('users', { as: 'author' }),
					},
					notes: {
						id: { type: 'integer', primaryKey: true },
						postId: ref('posts', { as: 'post' }),
					},
				},
				undefined,
				{ defaultFilters: { users: eq('active', true) } },
			),
			adapter,
		});
		const include = (body: Parameters<typeof inSubquery>[1]) =>
			local
				.withCte('users')
				.fromUnnest({ id: [1], active: [false] })
				.query(
					local.select('notes').include('post', {
						join: 'left',
						where: inSubquery('authorId', body),
					}),
				);
		const expected = {
			sql: `${USERS_ACTIVE_CTE} SELECT notes.*, post.id AS "post.id", post."authorId" AS "post.authorId", post.id AS __dbsp_presence_post FROM notes LEFT JOIN posts AS post ON notes."postId" = post.id WHERE post."authorId" = ANY (SELECT users_subq_1.id FROM users AS users_subq_1)`,
			params: [[1], [false]],
		};
		// Issued by the ORM: its own policy no longer filters the CTE.
		expect(dumped(include(local.select('users').columns(['id'])))).toEqual(
			expected,
		);
		// Not issued: unfiltered, as before.
		expect(dumped(include(subquery('users').select('id')))).toEqual(expected);
	});
});

describe('a recursive branch named like a model table', () => {
	const seeded = createOrm({
		schema: schema(
			{
				seeds: {
					id: { type: 'integer', primaryKey: true },
					hidden: { type: 'timestamp', nullable: true },
				},
				nodes: {
					id: { type: 'integer', primaryKey: true },
					hidden: { type: 'timestamp', nullable: true },
				},
			},
			undefined,
			{ defaultFilters: { seeds: isNull('hidden'), nodes: isNull('hidden') } },
		),
		adapter,
	});
	const walk = (o: typeof seeded) =>
		o.recursive('nodes', {
			base: o.select('seeds'),
			step: o.select('nodes'),
			unionAll: false,
		});
	it('filters the base table and reads the CTE in the step', () => {
		expect(dumped(walk(seeded))).toEqual({
			sql: 'WITH RECURSIVE nodes AS (SELECT seeds.* FROM seeds WHERE seeds.hidden IS NULL UNION SELECT nodes.* FROM nodes) SELECT nodes.* FROM nodes',
			params: [],
		});
		expect(dumped(walk(seeded.withSchema('probe')))).toEqual({
			sql: 'WITH RECURSIVE nodes AS (SELECT seeds.* FROM probe.seeds WHERE seeds.hidden IS NULL UNION SELECT nodes.* FROM nodes) SELECT nodes.* FROM nodes',
			params: [],
		});
	});
	it('carries neither filter after an opt-out', () => {
		expect(dumped(walk(seeded.withoutDefaultFilters()))).toEqual({
			sql: 'WITH RECURSIVE nodes AS (SELECT seeds.* FROM seeds UNION SELECT nodes.* FROM nodes) SELECT nodes.* FROM nodes',
			params: [],
		});
	});
});
