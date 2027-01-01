import {
	and,
	batchValues,
	cast,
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
	planRecursive,
	type QueryBuilder,
	RawCteQueryBuilder,
	ref,
	type SubqueryBuilder,
	SubqueryExpression,
	schema,
	some,
	subquery,
	type WhereIntent,
} from '@dbsp/core';
import { getRelationalReadPolicy } from '@dbsp/core/internal';
import type { RecursiveIntent } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';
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
			sql: 'SELECT nodes.*, COALESCE((WITH RECURSIVE children_walk AS (SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, 1 AS __depth, array_remove(ARRAY[nodes.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM nodes AS __n WHERE __n."parentId" = nodes.id AND __n.id IS DISTINCT FROM nodes.id AND __n.id IS NOT NULL AND __n.hidden IS NULL UNION ALL SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, children_walk.__depth + 1 AS __depth, children_walk.__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM children_walk JOIN nodes AS __n ON __n."parentId" = children_walk.id WHERE children_walk.__depth < 100 AND __n.id <> ALL (children_walk.__visited) AND __n.hidden IS NULL), children_output AS (SELECT children_walk.id, children_walk."parentId", children_walk.hidden, children_walk.__depth, children_walk.__visited, children_walk.__node_text, children_walk.__parent_text FROM children_walk UNION ALL SELECT nodes.id AS id, nodes."parentId" AS "parentId", nodes.hidden AS hidden, 0 AS __depth, array_remove(ARRAY[nodes.id], NULL) AS __visited, CAST(nodes.id AS text) AS __node_text, CAST(nodes."parentId" AS text) AS __parent_text) SELECT json_agg(json_build_object(\'id\', children_walk.id, \'parentId\', children_walk."parentId", \'hidden\', CAST(ROW(CAST(pg_typeof(COALESCE(children_walk.hidden, NULL)) AS oid), children_walk.hidden) AS text), \'__dbsp_node\', children_walk.__node_text, \'__dbsp_parent\', children_walk.__parent_text, \'__dbsp_depth\', children_walk.__depth) ORDER BY children_walk.__depth, children_walk.id) FROM children_output AS children_walk), \'[]\'::json) AS children_json FROM nodes WHERE nodes.hidden IS NULL',
			params: [],
		});
		expect(dumped(build(orm.withoutDefaultFilters()))).toEqual({
			sql: 'SELECT nodes.*, COALESCE((WITH RECURSIVE children_walk AS (SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, 1 AS __depth, array_remove(ARRAY[nodes.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM nodes AS __n WHERE __n."parentId" = nodes.id AND __n.id IS DISTINCT FROM nodes.id AND __n.id IS NOT NULL UNION ALL SELECT __n.id AS id, __n."parentId" AS "parentId", __n.hidden AS hidden, children_walk.__depth + 1 AS __depth, children_walk.__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n."parentId" AS text) AS __parent_text FROM children_walk JOIN nodes AS __n ON __n."parentId" = children_walk.id WHERE children_walk.__depth < 100 AND __n.id <> ALL (children_walk.__visited)), children_output AS (SELECT children_walk.id, children_walk."parentId", children_walk.hidden, children_walk.__depth, children_walk.__visited, children_walk.__node_text, children_walk.__parent_text FROM children_walk UNION ALL SELECT nodes.id AS id, nodes."parentId" AS "parentId", nodes.hidden AS hidden, 0 AS __depth, array_remove(ARRAY[nodes.id], NULL) AS __visited, CAST(nodes.id AS text) AS __node_text, CAST(nodes."parentId" AS text) AS __parent_text) SELECT json_agg(json_build_object(\'id\', children_walk.id, \'parentId\', children_walk."parentId", \'hidden\', CAST(ROW(CAST(pg_typeof(COALESCE(children_walk.hidden, NULL)) AS oid), children_walk.hidden) AS text), \'__dbsp_node\', children_walk.__node_text, \'__dbsp_parent\', children_walk.__parent_text, \'__dbsp_depth\', children_walk.__depth) ORDER BY children_walk.__depth, children_walk.id) FROM children_output AS children_walk), \'[]\'::json) AS children_json FROM nodes',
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
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(o.select('nodes').join('parent'));
		expect(dumped(build(orm))).toEqual({
			sql: 'WITH lookups AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id AND parent.hidden IS NULL WHERE nodes.hidden IS NULL',
			params: [[1]],
		});
		expect(dumped(build(orm.withoutDefaultFilters()))).toEqual({
			sql: 'WITH lookups AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT nodes.* FROM nodes JOIN nodes AS parent ON nodes."parentId" = parent.id',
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
	it('refuses a table named like the recursive CTE anywhere in its base without a schema, and qualifies it with one', () => {
		const inBody = (o: typeof orm) =>
			o.recursive('nodes', {
				base: o
					.select('edges')
					.columns(['id'])
					.where(
						existsSubquery(
							new SubqueryExpression({ type: 'select', from: 'nodes' }),
						),
					),
				step: o.select('nodes').columns(['id']),
			});
		const inJoin = (o: typeof orm) =>
			o.recursive('nodes', {
				base: o
					.select('edges')
					.columns(['id'])
					.join('nodes', { as: 'n', on: eq('edges.id', exprRef('n.id')) }),
				step: o.select('nodes').columns(['id']),
			});
		const refusal = new Error(
			"Declared table 'nodes' emits as 'nodes', which is shadowed by bind or CTE 'nodes' in scope.",
		);
		for (const build of [inBody, inJoin]) {
			expect(() => build(orm).dump()).toThrowError(refusal);
			expect(() => build(orm.withoutDefaultFilters()).dump()).toThrowError(
				refusal,
			);
		}
		expect(dumped(inBody(orm.withSchema('probe')))).toEqual({
			sql: 'WITH RECURSIVE nodes AS (SELECT edges.id FROM probe.edges WHERE EXISTS (SELECT 1 FROM probe.nodes AS nodes_sq WHERE nodes_sq.hidden IS NULL) UNION ALL SELECT nodes.id FROM nodes) SELECT nodes.* FROM nodes',
			params: [],
		});
		expect(dumped(inJoin(orm.withSchema('probe')))).toEqual({
			sql: 'WITH RECURSIVE nodes AS (SELECT edges.id FROM probe.edges JOIN probe.nodes AS n ON edges.id = n.id AND n.hidden IS NULL UNION ALL SELECT nodes.id FROM nodes) SELECT nodes.* FROM nodes',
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
				.fromUnnest(withActive ? { id: [1], active: [false] } : { id: [1] }, {
					id: 'int4',
					...(withActive ? { active: 'bool' } : {}),
				})
				.query(body);
	return { local, query: under(local), under };
}
const USERS_CTE =
	'WITH users AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t)';
const USERS_ACTIVE_CTE =
	'WITH users AS (SELECT t.id AS id, t.active AS active FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS bool[])) AS active) AS t)';

describe('a name reads the visible CTE of that name', () => {
	it('filters a table joined under the name of a CTE, by the column of the table', () => {
		const { local } = shadowedCte();
		expect(
			dumped(
				local
					.withCte('picked')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						local.select('posts').join('users', {
							as: 'picked',
							on: eq('authorId', exprRef('picked.id')),
						}),
					),
			),
		).toEqual({
			sql: 'WITH picked AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.* FROM posts JOIN users AS picked ON posts."authorId" = picked.id AND picked.active = $2',
			params: [[1], true],
		});
	});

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
			"COALESCE((SELECT json_agg(jsonb_build_object('id', CAST(ROW(CAST(pg_typeof(COALESCE(__t__.id, NULL)) AS oid), __t__.id) AS text)) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = posts.\"authorId\"), '[]'::json) AS author_json";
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
							existsSubquery(
								new SubqueryExpression({
									type: 'select',
									from: 'posts',
									where: eq('author.id', 1),
								}),
							),
						),
				),
			),
		).toEqual({
			sql: `${USERS_CTE} SELECT users.id FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts_sq."authorId" = users_exists_0.id AND users_exists_0.id = $2))`,
			params: [[1], 1],
		});
	});

	it('addresses a column of the CTE: refused when not projected, the user predicate alone when projected', () => {
		const { local, under } = shadowedCte();
		const body = local.select('posts').where(eq('author.active', true));
		expect(() => under(local)(body).dump()).toThrowError(
			new Error("CTE 'users' does not project column 'active'."),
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
			const joined = (body: SubqueryBuilder) =>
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
				new Error("CTE 'users' does not project column 'active'."),
			);
		},
	);

	it('reads the declared table in a body beside a VALUES root aliased like it', () => {
		const { local } = shadowedCte();
		expect(
			dumped(
				local
					.withCte('ids')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						local
							.from(batchValues([[2]], ['id'], ['int4'], { alias: 'users' }))
							.where(
								existsSubquery(
									new SubqueryExpression({ type: 'select', from: 'users' }),
								),
							),
					),
			),
		).toEqual({
			sql: 'WITH ids AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.* FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id) AS users WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE users_sq.active = $3)',
			params: [[1], [2], true],
		});
	});

	it.each([
		['with the default filter', false],
		['without it', true],
	])(
		'reads the CTE for a lateral include of the shadowed target, %s',
		(_, off) => {
			const { local, under } = shadowedCte();
			const root = off ? local.withoutDefaultFilters() : local;
			for (const [o, prefix] of [
				[root, ''],
				[root.withSchema('probe'), 'probe.'],
			] as const)
				expect(
					dumped(
						under(
							o,
							true,
						)(
							o
								.select('posts')
								.include('author')
								.withPlanOptions({ defaultIncludeStrategy: 'lateral' }),
						),
					),
				).toEqual({
					sql: `${USERS_ACTIVE_CTE} SELECT posts.*, users_lat_0.id AS "author.id", users_lat_0.active AS "author.active", users_lat_0.__dbsp_presence_author AS __dbsp_presence_author FROM ${prefix}posts LEFT JOIN LATERAL (SELECT users_inner_0.id, users_inner_0.active, users_inner_0.id AS __dbsp_presence_author FROM users AS users_inner_0 WHERE users_inner_0.id = posts."authorId") AS users_lat_0 ON true`,
					params: [[1], [false]],
				});
		},
	);

	it.each([
		['no schema', undefined, ''],
		['a schema', 'probe', 'probe.'],
	])(
		'reads the CTE for a lateral include of a hasOne relation, without the key of the table: %s',
		(_, name, prefix) => {
			const base = createOrm({
				schema: schema(
					{
						users: { id: { type: 'integer', primaryKey: true } },
						posts: {
							id: { type: 'integer', primaryKey: true },
							authorId: ref('users', {
								as: 'author',
								inverse: 'post',
								unique: true,
							}),
							live: 'boolean',
						},
					},
					undefined,
					{ defaultFilters: { posts: eq('live', true) } },
				),
				adapter,
			});
			const o = name ? base.withSchema(name) : base;
			expect(
				dumped(
					o
						.withCte('posts')
						.fromUnnest(
							{ authorId: [1], live: [false] },
							{ authorId: 'int4', live: 'bool' },
						)
						.query(
							o
								.select('users')
								.include('post')
								.withPlanOptions({ defaultIncludeStrategy: 'lateral' }),
						),
				),
			).toEqual({
				sql: `WITH posts AS (SELECT t."authorId" AS "authorId", t.live AS live FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS "authorId", pg_catalog.unnest(CAST($2 AS bool[])) AS live) AS t) SELECT users.*, posts_lat_0."authorId" AS "post.authorId", posts_lat_0.live AS "post.live", posts_lat_0.__dbsp_presence_post AS __dbsp_presence_post FROM ${prefix}users LEFT JOIN LATERAL (SELECT posts_inner_0."authorId", posts_inner_0.live, posts_inner_0."authorId" AS __dbsp_presence_post FROM posts AS posts_inner_0 WHERE posts_inner_0."authorId" = users.id) AS posts_lat_0 ON true`,
				params: [[1], [false]],
			});
		},
	);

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
				.fromUnnest(
					{ id: [1], active: [false] },
					{ id: 'int4', active: 'bool' },
				)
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

describe('default filters planned for reads under a CTE (#1153)', () => {
	// users <- groups.owner, users <- entries.owner, groups <- entries.group.
	const tables = schema(
		{
			users: { id: { type: 'integer', primaryKey: true } },
			groups: {
				id: { type: 'integer', primaryKey: true },
				ownerId: ref('users', { as: 'owner' }),
			},
			entries: {
				id: { type: 'integer', primaryKey: true },
				groupId: ref('groups', { as: 'group' }),
				userId: ref('users', { as: 'owner' }),
			},
			staging: { id: { type: 'integer', primaryKey: true } },
			chain: { id: { type: 'integer', primaryKey: true } },
		},
		undefined,
		{ defaultFilters: { users: eq('id', 7) } },
	);
	const filtered = createOrm({ schema: tables, adapter });
	const off = filtered.withoutDefaultFilters();
	const W =
		'WITH w AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t)';
	const pathBody = () =>
		existsSubquery(
			new SubqueryExpression({
				type: 'select',
				from: 'entries',
				where: eq('entries.group.owner.id', 1),
			}),
		);
	const underCte = (where: WhereIntent, name = 'w') =>
		filtered
			.withCte(name)
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query(
				filtered
					.select(name as never)
					.columns(['id'])
					.where(where),
			);
	const walk = (
		o: typeof filtered,
		name: string,
		stepWhere?: Parameters<ReturnType<typeof filtered.select>['where']>[0],
	) =>
		o.recursive(name, {
			base: o.select('entries').columns(['id']),
			step: stepWhere
				? o
						.select(name as never)
						.columns(['id'])
						.where(stepWhere)
				: o.select(name as never).columns(['id']),
			maxDepth: 2,
		});
	const PATH_EXISTS = (qualifier: string) =>
		`EXISTS (SELECT 1 FROM entries AS entries_sq WHERE EXISTS (SELECT 1 FROM groups AS groups_exists_0 WHERE entries_sq."groupId" = groups_exists_0.id AND EXISTS (SELECT 1 FROM users AS users_exists_1 WHERE groups_exists_0."ownerId" = users_exists_1.id AND users_exists_1.id = ${qualifier})))`;

	it('filters a relation path that starts with the body range', () => {
		expect(dumped(underCte(pathBody()))).toEqual({
			sql: `${W} SELECT w.id FROM w WHERE ${PATH_EXISTS('$3 AND users_exists_1.id = $2')}`,
			params: [[1], 1, 7],
		});
	});

	it('filters the join of an exists() include-map key', () => {
		expect(
			dumped(
				underCte(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'entries',
							where: exists('group', { include: { owner: { join: 'inner' } } }),
						}),
					),
				),
			),
		).toEqual({
			sql: `${W} SELECT w.id FROM w WHERE EXISTS (SELECT 1 FROM entries AS entries_sq WHERE EXISTS (SELECT 1 FROM groups AS groups_exists_0 JOIN users AS owner ON groups_exists_0."ownerId" = owner.id AND owner.id = $2 WHERE entries_sq."groupId" = groups_exists_0.id))`,
			params: [[1], 7],
		});
	});

	it('filters a relation scanned by exists()', () => {
		expect(
			dumped(
				underCte(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'entries',
							where: exists('owner'),
						}),
					),
				),
			),
		).toEqual({
			sql: `${W} SELECT w.id FROM w WHERE EXISTS (SELECT 1 FROM entries AS entries_sq WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE entries_sq."userId" = users_exists_0.id AND users_exists_0.id = $2))`,
			params: [[1], 7],
		});
	});

	it('filters under a CTE named like an unrelated model table', () => {
		expect(dumped(underCte(pathBody(), 'staging'))).toEqual({
			sql: `WITH staging AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT staging.id FROM staging WHERE ${PATH_EXISTS('$3 AND users_exists_1.id = $2')}`,
			params: [[1], 1, 7],
		});
	});

	it('filters a typed quantifier whose origin is an enclosing range, and compiles a vacuous one', () => {
		const typed = createOrm({
			schema: schema(
				{
					users: { id: { type: 'integer', primaryKey: true } },
					posts: {
						id: { type: 'integer', primaryKey: true },
						authorId: ref('users', { as: 'author', inverse: 'posts' }),
					},
					categories: { id: { type: 'integer', primaryKey: true } },
				},
				undefined,
				{ defaultFilters: { posts: eq('id', 7) } },
			),
			adapter,
		});
		const users = typed.tables.users;
		const under = (where: WhereIntent) =>
			typed
				.withCte('w')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(
					typed
						.select('w' as never)
						.columns(['id'])
						.where(where),
				);
		expect(
			dumped(
				under(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'users',
							where: existsSubquery(
								new SubqueryExpression({
									type: 'select',
									from: 'categories',
									where: some(
										/* Keep the runtime relation path in this test. */ Reflect.get(
											users,
											'posts',
										),
										(p) => eq(p.id!, 1),
									),
								}),
							),
						}),
					),
				),
			),
		).toEqual({
			sql: `${W} SELECT w.id FROM w WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE EXISTS (SELECT 1 FROM categories AS categories_sq WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users_sq.id = posts_exists_0."authorId" AND posts_exists_0.id = $3 AND posts_exists_0.id = $2)))`,
			params: [[1], 1, 7],
		});
		expect(
			dumped(
				under(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'users',
							where: every(
								/* Keep the runtime relation path in this test. */ Reflect.get(
									users,
									'posts',
								),
								() => and(),
							),
						}),
					),
				),
			),
		).toEqual({
			sql: `${W} SELECT w.id FROM w WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE true)`,
			params: [[1]],
		});
	});

	it('filters the outer where of a raw recursive CTE', () => {
		const R =
			'WITH RECURSIVE w AS (SELECT entries.id FROM entries UNION ALL SELECT w.id FROM w WHERE w.depth < $1) SELECT w.* FROM w WHERE';
		expect(dumped(walk(filtered, 'w').where(pathBody()))).toEqual({
			sql: `${R} ${PATH_EXISTS('$3 AND users_exists_1.id = $2')}`,
			params: [2, 1, 7],
		});
		expect(
			dumped(
				walk(filtered, 'w').where(
					existsSubquery(
						new SubqueryExpression({
							type: 'select',
							from: 'entries',
							where: exists('owner'),
						}),
					),
				),
			),
		).toEqual({
			sql: `${R} EXISTS (SELECT 1 FROM entries AS entries_sq WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE entries_sq."userId" = users_exists_0.id AND users_exists_0.id = $2))`,
			params: [2, 7],
		});
	});

	it.each(['w', 'chain'])(
		'filters a body in the step of a raw recursive CTE named %s',
		(name) => {
			expect(dumped(walk(filtered, name, pathBody()))).toEqual({
				sql: `WITH RECURSIVE ${name} AS (SELECT entries.id FROM entries UNION ALL SELECT ${name}.id FROM ${name} WHERE ${PATH_EXISTS('$2 AND users_exists_1.id = $1')} AND ${name}.depth < $3) SELECT ${name}.* FROM ${name}`,
				params: [1, 7, 2],
			});
		},
	);

	it('filters an unissued subquery in the columns and ordering of a withCte query', () => {
		const from = () => filtered.select('w' as never);
		const under = (body: QueryBuilder<unknown>) =>
			filtered
				.withCte('w')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(body);
		expect(
			dumped(
				under(from().columns(['id', subquery('users').count().asExpr('n')])),
			),
		).toEqual({
			sql: `${W} SELECT w.id, (SELECT count(*) FROM users WHERE users.id = $2) AS n FROM w`,
			params: [[1], 7],
		});
		expect(dumped(under(from().orderBy(subquery('users').count())))).toEqual({
			sql: `${W} SELECT w.* FROM w ORDER BY (SELECT count(*) FROM users WHERE users.id = $2) ASC`,
			params: [[1], 7],
		});
	});

	it('reads the CTE, unfiltered, in the columns and ordering of a query over a CTE named like the table', () => {
		expect(
			dumped(
				filtered
					.withCte('users')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						filtered
							.select('users')
							.columns(['id', subquery('users').count().asExpr('n')])
							.orderBy(subquery('users').count()),
					),
			),
		).toEqual({
			sql: 'WITH users AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.id, (SELECT count(*) FROM users AS users_1) AS n FROM users ORDER BY (SELECT count(*) FROM users AS users_2) ASC',
			params: [[1]],
		});
	});

	describe('the issuer policy wins over compile options', () => {
		const competing = {
			model: tables.model,
			defaultFilters: tables.defaultFilters,
		};
		it('keeps an opted-out step unfiltered', () => {
			const compiled = adapter.compileCteQuery(
				walk(
					off,
					'w',
					existsSubquery(
						new SubqueryExpression({ type: 'select', from: 'users' }),
					),
				).buildIntent(),
				competing,
			);
			expect([compiled.sql, compiled.parameters]).toEqual([
				'WITH RECURSIVE w AS (SELECT entries.id FROM entries UNION ALL SELECT w.id FROM w WHERE EXISTS (SELECT 1 FROM users AS users_sq) AND w.depth < $1) SELECT w.* FROM w',
				[2],
			]);
		});
		it('keeps an opted-out outer query unfiltered', () => {
			const compiled = adapter.compileCteQuery(
				walk(off, 'w')
					.columns(['id', subquery('users').count().asExpr('n')])
					.buildIntent(),
				competing,
			);
			expect([compiled.sql, compiled.parameters]).toEqual([
				'WITH RECURSIVE w AS (SELECT entries.id FROM entries UNION ALL SELECT w.id FROM w WHERE w.depth < $1) SELECT w.id, (SELECT count(*) FROM users) AS n FROM w',
				[2],
			]);
		});
		it('filters an intent that carries no policy with the compile options', () => {
			const issued = off
				.withCte('w')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(off.select('w' as never))
				.buildIntent();
			// A copy has no issuer: only the compile options can filter it.
			const compiled = adapter.compileCteQuery(
				{
					...issued,
					query: {
						type: 'select',
						from: 'w',
						where: existsSubquery(
							new SubqueryExpression({ type: 'select', from: 'users' }),
						),
					},
				},
				competing,
			);
			expect([compiled.sql, compiled.parameters]).toEqual([
				`${W} SELECT w.* FROM w WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE users_sq.id = $2)`,
				[[1], 7],
			]);
		});
		it('keeps a nested body issued by an opted-out builder unfiltered beside an unissued sibling', () => {
			expect(
				dumped(
					walk(filtered, 'w').where(
						and(
							existsSubquery(off.select('users')),
							existsSubquery(
								new SubqueryExpression({ type: 'select', from: 'users' }),
							),
						),
					),
				),
			).toEqual({
				sql: 'WITH RECURSIVE w AS (SELECT entries.id FROM entries UNION ALL SELECT w.id FROM w WHERE w.depth < $1) SELECT w.* FROM w WHERE EXISTS (SELECT 1 FROM users AS users_sq) AND EXISTS (SELECT 1 FROM users AS users_sq_1 WHERE users_sq_1.id = $2)',
				params: [2, 7],
			});
		});
		it('keeps each set-operation leaf under its own policy', () => {
			const leaf = (o: typeof filtered, id: number) =>
				o
					.from(batchValues([[id]], ['id'], ['int4'], { alias: 'b' }))
					.where(
						existsSubquery(
							new SubqueryExpression({ type: 'select', from: 'users' }),
						),
					);
			const union = leaf(filtered, 1).unionAll(leaf(off, 2));
			const expected = [
				'SELECT b.* FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS b WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE users_sq.id = $2) UNION ALL SELECT b.* FROM (SELECT pg_catalog.unnest(CAST($3 AS int4[])) AS id) AS b WHERE EXISTS (SELECT 1 FROM users AS users_sq)',
				[[1], 7, [2]],
			];
			const dump = union.dump();
			expect([dump.sql, dump.params]).toEqual(expected);
			const compiled = adapter.compileSetOperation(union.intent, tables.model, {
				defaultFilters: { users: eq('id', 99) },
			});
			expect([compiled.sql, compiled.parameters]).toEqual(expected);
		});
	});

	describe('an issued query compiled in another CTE scope', () => {
		const joined = () =>
			filtered
				.withCte('users')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(
					filtered.select('entries').join('users', {
						as: 'u',
						on: eq('userId', exprRef('u.id')),
					}),
				)
				.buildIntent();
		it('filters a join that was planned against a CTE and now reads the table', () => {
			const issued = joined();
			const renamed = adapter.compileCteQuery(
				{ ...issued, ctes: [{ ...issued.ctes[0]!, name: 'ids' }] },
				{ model: tables.model },
			);
			expect([renamed.sql, renamed.parameters]).toEqual([
				'WITH ids AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT entries.* FROM entries JOIN users AS u ON entries."userId" = u.id AND u.id = $2',
				[[1], 7],
			]);
			const bare = adapter.compileCteQuery(
				{ ...issued, ctes: [] },
				{ model: tables.model },
			);
			expect([bare.sql, bare.parameters]).toEqual([
				'SELECT entries.* FROM entries JOIN users AS u ON entries."userId" = u.id AND u.id = $1',
				[7],
			]);
		});
		it('drops the root filter when the root becomes a CTE', () => {
			const issued = filtered
				.withCte('ids')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(filtered.select('users'))
				.buildIntent();
			const compiled = adapter.compileCteQuery(
				{ ...issued, ctes: [{ ...issued.ctes[0]!, name: 'users' }] },
				{ model: tables.model },
			);
			expect([compiled.sql, compiled.parameters]).toEqual([
				'WITH users AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT users.* FROM users',
				[[1]],
			]);
		});
	});
});

describe('a table whose physical name a CTE captures (#1184)', () => {
	const tables = (withFilter: boolean) =>
		schema(
			{
				userProfiles: {
					id: { type: 'integer', primaryKey: true },
					active: 'boolean',
				},
				posts: {
					id: { type: 'integer', primaryKey: true },
					profileId: ref('userProfiles', { as: 'profile' }),
				},
			},
			undefined,
			withFilter
				? { defaultFilters: { userProfiles: eq('active', true) } }
				: undefined,
		);
	const snake = createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });
	const refusal = new Error(
		"Declared table 'userProfiles' emits as 'user_profiles', which is shadowed by bind or CTE 'user_profiles' in scope.",
	);
	const CTE =
		'WITH user_profiles AS (SELECT t.id AS id, t.active AS active FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS bool[])) AS active) AS t)';
	describe.each([false, true])('with a default filter: %s', (withFilter) => {
		const base = createOrm({ schema: tables(withFilter), adapter: snake });
		const forms = (o: typeof base) => {
			const under = (body: ReturnType<typeof o.select>) =>
				o
					.withCte('user_profiles')
					.fromUnnest(
						{ id: [1], active: [false] },
						{ id: 'int4', active: 'bool' },
					)
					.query(body);
			return {
				body: () =>
					under(
						o.select('posts').where(
							existsSubquery(
								new SubqueryExpression({
									type: 'select',
									from: 'userProfiles',
								}),
							),
						),
					),
				explicitJoin: () =>
					under(
						o.select('posts').join('userProfiles', {
							as: 'u',
							on: eq('profileId', exprRef('u.id')),
						}),
					),
				relationJoin: () => under(o.select('posts').join('profile')),
				joinInclude: () =>
					under(o.select('posts').include('profile', { join: 'left' })),
				jsonAggInclude: () =>
					under(
						o
							.select('posts')
							.include('profile')
							.withPlanOptions({ defaultIncludeStrategy: 'json_agg' }),
					),
				scalarComparison: () =>
					under(
						o
							.select('posts')
							.where(
								subquery('userProfiles').max('id').toWhereIntent('id', 'eq'),
							),
					),
				lateralInclude: () =>
					under(
						o
							.select('posts')
							.include('profile')
							.withPlanOptions({ defaultIncludeStrategy: 'lateral' }),
					),
			};
		};
		it.each([
			'body',
			'explicitJoin',
			'relationJoin',
			'joinInclude',
			'jsonAggInclude',
			'scalarComparison',
			'lateralInclude',
		] as const)('refuses %s without a schema', (form) => {
			expect(() => forms(base)[form]().dump()).toThrowError(refusal);
		});
		const filterOn = (qualifier: string) =>
			withFilter ? `${qualifier}.active = $3` : undefined;
		const params = withFilter ? [[1], [false], true] : [[1], [false]];
		it('qualifies every form with a schema', () => {
			const probe = forms(base.withSchema('probe'));
			const and = (text: string | undefined, glue: string) =>
				text ? `${glue}${text}` : '';
			expect(dumped(probe.body())).toEqual({
				sql: `${CTE} SELECT posts.* FROM probe.posts WHERE EXISTS (SELECT 1 FROM probe.user_profiles AS "userProfiles_sq"${and(filterOn('"userProfiles_sq"'), ' WHERE ')})`,
				params,
			});
			expect(dumped(probe.explicitJoin())).toEqual({
				sql: `${CTE} SELECT posts.* FROM probe.posts JOIN probe.user_profiles AS u ON posts.profile_id = u.id${and(filterOn('u'), ' AND ')}`,
				params,
			});
			expect(dumped(probe.relationJoin())).toEqual({
				sql: `${CTE} SELECT posts.* FROM probe.posts JOIN probe.user_profiles AS profile ON posts.profile_id = profile.id${and(filterOn('profile'), ' AND ')}`,
				params,
			});
			expect(dumped(probe.joinInclude())).toEqual({
				sql: `${CTE} SELECT posts.*, profile.id AS "profile.id", profile.active AS "profile.active", profile.id AS __dbsp_presence_profile FROM probe.posts LEFT JOIN probe.user_profiles AS profile ON posts.profile_id = profile.id${and(filterOn('profile'), ' AND ')}`,
				params,
			});
			expect(dumped(probe.jsonAggInclude())).toEqual({
				sql: `${CTE} SELECT posts.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'active', __t__.active) ORDER BY __t__.id ASC NULLS LAST) FROM probe.user_profiles AS __t__ WHERE __t__.id = posts.profile_id${and(filterOn('__t__'), ' AND ')}), '[]'::json) AS profile_json FROM probe.posts`,
				params,
			});
			const filter = filterOn('"userProfiles_inner_0"');
			expect(dumped(probe.lateralInclude())).toEqual({
				sql: `${CTE} SELECT posts.*, "userProfiles_lat_0".id AS "profile.id", "userProfiles_lat_0".active AS "profile.active", "userProfiles_lat_0".__dbsp_presence_profile AS __dbsp_presence_profile FROM probe.posts LEFT JOIN LATERAL (SELECT "userProfiles_inner_0".id, "userProfiles_inner_0".active, "userProfiles_inner_0".id AS __dbsp_presence_profile FROM probe.user_profiles AS "userProfiles_inner_0" WHERE "userProfiles_inner_0".id = posts.profile_id${and(filter, ' AND ')}) AS "userProfiles_lat_0" ON true`,
				params,
			});
			expect(dumped(probe.scalarComparison())).toEqual({
				sql: `${CTE} SELECT posts.* FROM probe.posts WHERE posts.id = (SELECT max("userProfiles_subq_0".id) FROM probe.user_profiles AS "userProfiles_subq_0"${and(filterOn('"userProfiles_subq_0"'), ' WHERE ')})`,
				params,
			});
		});
		it('keeps the refusal of a root and of a scalar projection, with and without a schema', () => {
			for (const o of [base, base.withSchema('probe')]) {
				const under = (body: ReturnType<typeof o.select>) =>
					o
						.withCte('user_profiles')
						.fromUnnest(
							{ id: [1], active: [false] },
							{ id: 'int4', active: 'bool' },
						)
						.query(body);
				expect(() => under(o.select('userProfiles')).dump()).toThrowError(
					refusal,
				);
				expect(() =>
					under(
						o
							.select('posts')
							.columns(['id', subquery('userProfiles').count().asExpr('n')]),
					).dump(),
				).toThrowError(refusal);
			}
		});
	});
	describe('a self-relation whose table a CTE captures', () => {
		const selfRelated = schema({
			userNodes: {
				id: { type: 'integer', primaryKey: true },
				parent_id: ref('userNodes', {
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
			posts: {
				id: { type: 'integer', primaryKey: true },
				nodeId: ref('userNodes', { as: 'node' }),
			},
			lookup: { id: { type: 'integer', primaryKey: true } },
		});
		const base = createOrm({ schema: selfRelated, adapter: snake });
		const probe = base.withSchema('probe');
		const captured = new Error(
			"Declared table 'userNodes' emits as 'user_nodes', which is shadowed by bind or CTE 'user_nodes' in scope.",
		);
		const walk = (o: typeof base) =>
			o
				.from(
					batchValues([[1], [null]], ['id', 'parent_id'], ['int4', 'int4'], {
						alias: 'userNodes',
					}),
				)
				.include('children', { recursive: true, direction: 'descendants' });
		const walkSql = (table: string, first: number) =>
			`SELECT "userNodes".*, COALESCE((WITH RECURSIVE children_walk AS (SELECT __n.id AS id, __n.parent_id AS parent_id, 1 AS __depth, array_remove(ARRAY["userNodes".id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.parent_id AS text) AS __parent_text FROM ${table} AS __n WHERE __n.parent_id = "userNodes".id AND __n.id IS DISTINCT FROM "userNodes".id AND __n.id IS NOT NULL UNION ALL SELECT __n.id AS id, __n.parent_id AS parent_id, children_walk.__depth + 1 AS __depth, children_walk.__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.parent_id AS text) AS __parent_text FROM children_walk JOIN ${table} AS __n ON __n.parent_id = children_walk.id WHERE children_walk.__depth < 100 AND __n.id <> ALL (children_walk.__visited)), children_output AS (SELECT children_walk.id, children_walk.parent_id, children_walk.__depth, children_walk.__visited, children_walk.__node_text, children_walk.__parent_text FROM children_walk UNION ALL SELECT "userNodes".id AS id, "userNodes".parent_id AS parent_id, 0 AS __depth, array_remove(ARRAY["userNodes".id], NULL) AS __visited, CAST("userNodes".id AS text) AS __node_text, CAST("userNodes".parent_id AS text) AS __parent_text) SELECT json_agg(json_build_object('id', children_walk.id, 'parent_id', children_walk.parent_id, '__dbsp_node', children_walk.__node_text, '__dbsp_parent', children_walk.__parent_text, '__dbsp_depth', children_walk.__depth) ORDER BY children_walk.__depth, children_walk.id) FROM children_output AS children_walk), '[]'::json) AS children_json FROM (SELECT pg_catalog.unnest(CAST($${first} AS int4[])) AS id, pg_catalog.unnest(CAST($${first + 1} AS int4[])) AS parent_id WHERE CASE WHEN NOT ((CAST($${first + 1} AS int4[]))[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('batch userNodes: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($${first + 1} AS int4[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END) AS "userNodes"`;
		const under = (o: typeof base, name: string) =>
			o
				.withCte(name)
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(walk(o));
		const ids =
			'AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t)';

		it('refuses a walk from batchValues, and qualifies it with a schema', () => {
			expect(() => under(base, 'user_nodes').dump()).toThrowError(captured);
			expect(dumped(under(probe, 'user_nodes'))).toEqual({
				sql: `WITH user_nodes ${ids} ${walkSql('probe.user_nodes', 2)}`,
				params: [[1], [1], [null]],
			});
		});
		it('walks from batchValues under a CTE of another name', () => {
			expect(dumped(under(base, 'ids'))).toEqual({
				sql: `WITH ids ${ids} ${walkSql('user_nodes', 2)}`,
				params: [[1], [1], [null]],
			});
		});
		it('treats the walk in the base of a recursive CTE of that name alike', () => {
			const inBase = (o: typeof base) =>
				o.recursive('user_nodes', {
					base: walk(o),
					step: o
						.select('posts')
						.columns([
							'id',
							'nodeId',
							cast(literal('[]'), 'json').as('children'),
						]),
				});
			expect(() => inBase(base).dump()).toThrowError(captured);
			expect(dumped(inBase(probe))).toEqual({
				sql: `WITH RECURSIVE user_nodes AS (${walkSql('probe.user_nodes', 1)} UNION ALL SELECT posts.id, posts.node_id, '[]'::json AS children FROM probe.posts) SELECT user_nodes.* FROM user_nodes`,
				params: [[1], [null]],
			});
		});
		it('treats a lateral include in the base of a recursive CTE of that name alike', () => {
			const inBase = (o: typeof base) =>
				o.recursive('user_nodes', {
					base: o
						.select('posts')
						.include('node')
						.withPlanOptions({ defaultIncludeStrategy: 'lateral' }),
					step: o
						.select('posts')
						.columns([
							'id',
							'nodeId',
							exprRef('id').as('a'),
							exprRef('id').as('b'),
							exprRef('id').as('c'),
						]),
				});
			expect(() => inBase(base).dump()).toThrowError(captured);
			expect(dumped(inBase(probe))).toEqual({
				sql: 'WITH RECURSIVE user_nodes AS (SELECT posts.*, "userNodes_lat_0".id AS "node.id", "userNodes_lat_0".parent_id AS "node.parent_id", "userNodes_lat_0".__dbsp_presence_node AS __dbsp_presence_node FROM probe.posts LEFT JOIN LATERAL (SELECT "userNodes_inner_0".id, "userNodes_inner_0".parent_id, "userNodes_inner_0".id AS __dbsp_presence_node FROM probe.user_nodes AS "userNodes_inner_0" WHERE "userNodes_inner_0".id = posts.node_id) AS "userNodes_lat_0" ON true UNION ALL SELECT posts.id, posts.node_id, id AS a, id AS b, id AS c FROM probe.posts) SELECT user_nodes.* FROM user_nodes',
				params: [],
			});
		});
		it('treats a limited NQL include under a bind of that name alike', () => {
			const bound = (
				o: typeof base,
			) => o.nql`posts | select id | bind user_nodes
posts | select id, node.* | limit node 1`;
			expect(() => bound(base).dump()).toThrowError(captured);
			expect(dumped(bound(probe))).toEqual({
				sql: 'WITH user_nodes AS (SELECT posts.id FROM probe.posts) SELECT posts.id, "userNodes_lat_0".id AS "node.id", "userNodes_lat_0".parent_id AS "node.parent_id" FROM probe.posts LEFT JOIN LATERAL (SELECT "userNodes_inner_0".id, "userNodes_inner_0".parent_id FROM probe.user_nodes AS "userNodes_inner_0" WHERE "userNodes_inner_0".id = posts.node_id ORDER BY "userNodes_inner_0".id ASC NULLS LAST LIMIT 1) AS "userNodes_lat_0" ON true',
				params: [],
			});
		});
		it('reads the bind of the logical name for a limited NQL include', () => {
			expect(
				dumped(base.nql`userNodes | select id, parent_id | bind userNodes
posts | select id, node.* | limit node 1`),
			).toEqual({
				sql: 'WITH "userNodes" AS (SELECT user_nodes.id, user_nodes.parent_id FROM user_nodes) SELECT posts.id, "userNodes_lat_0".id AS "node.id", "userNodes_lat_0".parent_id AS "node.parent_id" FROM posts LEFT JOIN LATERAL (SELECT "userNodes_inner_0".id, "userNodes_inner_0".parent_id FROM "userNodes" AS "userNodes_inner_0" WHERE "userNodes_inner_0".id = posts.node_id ORDER BY "userNodes_inner_0".id ASC NULLS LAST LIMIT 1) AS "userNodes_lat_0" ON true',
				params: [],
			});
		});
		it('reads the table for a lateral include beside a join alias of that name', () => {
			expect(
				dumped(
					base
						.select('posts')
						.join('lookup', {
							as: 'user_nodes',
							on: eq('nodeId', exprRef('user_nodes.id')),
						})
						.include('node')
						.withPlanOptions({ defaultIncludeStrategy: 'lateral' }),
				),
			).toEqual({
				sql: 'SELECT posts.*, "userNodes_lat_0".id AS "node.id", "userNodes_lat_0".parent_id AS "node.parent_id", "userNodes_lat_0".__dbsp_presence_node AS __dbsp_presence_node FROM posts JOIN lookup AS user_nodes ON posts.node_id = user_nodes.id LEFT JOIN LATERAL (SELECT "userNodes_inner_0".id, "userNodes_inner_0".parent_id, "userNodes_inner_0".id AS __dbsp_presence_node FROM user_nodes AS "userNodes_inner_0" WHERE "userNodes_inner_0".id = posts.node_id) AS "userNodes_lat_0" ON true',
				params: [],
			});
		});
		it('walks from batchValues whose alias is the SQL name of the table', () => {
			const preserved = createOrm({ schema: selfRelated, adapter });
			expect(dumped(walk(preserved))).toEqual({
				sql: walkSql('"userNodes"', 1),
				params: [[1], [null]],
			});
		});
	});
	it('compiles a recursive CTE whose logical name differs from its base table physical name', () => {
		const base = createOrm({ schema: tables(false), adapter: snake });
		expect(
			dumped(
				base.recursive('userProfiles', {
					base: base.select('userProfiles').columns(['id']),
					step: base.select('userProfiles' as never).columns(['id']),
					unionAll: false,
				}),
			).sql,
		).toBe(
			'WITH RECURSIVE "userProfiles" AS (SELECT user_profiles.id FROM user_profiles UNION SELECT "userProfiles".id FROM "userProfiles") SELECT "userProfiles".* FROM "userProfiles"',
		);
	});
});

describe('an issued query keeps what its builder decided (#1153)', () => {
	const tables = schema(
		{
			users: {
				id: { type: 'integer', primaryKey: true },
				active: 'boolean',
			},
			nodes: {
				id: { type: 'integer', primaryKey: true },
				parentId: ref('nodes', {
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
			posts: {
				id: { type: 'integer', primaryKey: true },
				title: 'text',
				authorId: ref('users', { as: 'author' }),
				editorId: ref('users', { as: 'editor' }),
			},
		},
		undefined,
		{ defaultFilters: { users: eq('active', true) } },
	);
	const local = createOrm({ schema: tables, adapter });
	const IDS =
		'AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t)';

	it('plans an include on a CTE root with the strategy the planner decides', () => {
		expect(
			dumped(
				local
					.withCte('nodes')
					.fromUnnest(
						{ id: [1], parentId: [1] },
						{ id: 'int4', parentId: 'int4' },
					)
					.query(local.select('nodes').include('parent')),
			),
		).toEqual({
			sql: 'WITH nodes AS (SELECT t.id AS id, t."parentId" AS "parentId" FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS int4[])) AS "parentId") AS t) SELECT nodes.*, COALESCE((SELECT json_agg(jsonb_build_object(\'id\', CAST(ROW(CAST(pg_typeof(COALESCE(__t__.id, NULL)) AS oid), __t__.id) AS text), \'parentId\', CAST(ROW(CAST(pg_typeof(COALESCE(__t__."parentId", NULL)) AS oid), __t__."parentId") AS text)) ORDER BY __t__.id ASC NULLS LAST) FROM nodes AS __t__ WHERE __t__.id = nodes."parentId"), \'[]\'::json) AS parent_json FROM nodes',
			params: [[1], [1]],
		});
	});

	it('keeps the include strategy of its plan options when compiled under another CTE', () => {
		const issued = local
			.withCte('ids')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query(
				local
					.select('posts')
					.include('author')
					.withPlanOptions({ defaultIncludeStrategy: 'join' }),
			)
			.buildIntent();
		const compiled = adapter.compileCteQuery(
			{ ...issued, ctes: [{ ...issued.ctes[0]!, name: 'keys' }] },
			{ model: tables.model },
		);
		expect([compiled.sql, compiled.parameters]).toEqual([
			`WITH keys ${IDS} SELECT posts.*, author.id AS "author.id", author.active AS "author.active", author.id AS __dbsp_presence_author FROM posts JOIN users AS author ON posts."authorId" = author.id AND author.active = $2`,
			[[1], true],
		]);
	});

	it('keeps its relation hint on a VALUES root under a CTE', () => {
		expect(
			dumped(
				local
					.withCte('ids')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(
						local
							.from(
								batchValues(
									[[1], [2], [3]],
									['id', 'authorId', 'editorId'],
									['int4', 'int4', 'int4'],
									{ alias: 'posts' },
								),
							)
							.withRelationHint('users', 'author')
							.include('users', { join: 'left' }),
					),
			),
		).toEqual({
			sql: `WITH ids ${IDS} SELECT posts.*, author.id AS "author.id", author.active AS "author.active", author.id AS __dbsp_presence_author FROM (SELECT pg_catalog.unnest(CAST($2 AS int4[])) AS id, pg_catalog.unnest(CAST($3 AS int4[])) AS "authorId", pg_catalog.unnest(CAST($4 AS int4[])) AS "editorId") AS posts LEFT JOIN users AS author ON posts."authorId" = author.id AND author.active = $2`,
			params: [[1], true, [1], [2], [3]],
		});
	});

	it('keeps a condition written with the same object as the default filter', () => {
		const filter = gt('score', fn('random'));
		const scored = createOrm({
			schema: schema(
				{
					users: {
						id: { type: 'integer', primaryKey: true },
						score: 'integer',
					},
				},
				undefined,
				{ defaultFilters: { users: filter } },
			),
			adapter,
		});
		expect(
			dumped(
				scored
					.withCte('ids')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(scored.select('users').where(filter)),
			),
		).toEqual({
			sql: `WITH ids ${IDS} SELECT users.* FROM users WHERE users.score > random() AND users.score > random()`,
			params: [[1]],
		});
	});

	it('reuses the stored plan outside any CTE scope and plans through the issuer inside one', () => {
		const leaf = () => local.select('posts').where(eq('id', 1));
		const calls = (intent: Parameters<typeof getRelationalReadPolicy>[0]) => {
			const entry = getRelationalReadPolicy(intent);
			if (!entry?.planIn) throw new Error('the intent carries no planIn');
			return vi.spyOn(
				entry as { planIn: NonNullable<typeof entry.planIn> },
				'planIn',
			);
		};
		const union = leaf().union(leaf());
		const left = calls(union.intent.left as never);
		union.dump();
		expect(left).not.toHaveBeenCalled();

		const issued = local
			.withCte('ids')
			.fromUnnest({ id: [1] }, { id: 'int4' })
			.query(leaf())
			.buildIntent();
		const inScope = calls(issued.query);
		adapter.compileCteQuery(issued, { model: tables.model });
		expect(inScope).toHaveBeenCalledTimes(1);
	});

	it('warns once about a lock outside a transaction when the query is planned again under a CTE', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			local
				.withCte('ids')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(local.select('posts').forUpdate())
				.dump();
			expect(warn.mock.calls).toEqual([
				[
					'[dbsp] Row-level lock (FOR UPDATE/SHARE) used outside a transaction. Locks are only effective within a transaction.',
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it('registers no policy for a raw CTE builder without a model: the compile options filter it', () => {
		const branches = local
			.recursive('w', {
				base: local.select('posts').columns(['id']),
				step: local.select('w' as never).columns(['id']),
				maxDepth: 2,
			})
			.buildIntent().ctes[0]!;
		const intent = new RawCteQueryBuilder('w', branches as never, adapter)
			.where(
				existsSubquery(
					new SubqueryExpression({ type: 'select', from: 'users' }),
				),
			)
			.buildIntent();
		expect(getRelationalReadPolicy(intent.query)).toBeUndefined();
		const compiled = adapter.compileCteQuery(intent, {
			model: tables.model,
			defaultFilters: tables.defaultFilters,
		});
		expect([compiled.sql, compiled.parameters]).toEqual([
			'WITH RECURSIVE w AS (SELECT posts.id FROM posts UNION ALL SELECT w.id FROM w WHERE w.depth < $1) SELECT w.* FROM w WHERE EXISTS (SELECT 1 FROM users AS users_sq WHERE users_sq.active = $2)',
			[2, true],
		]);
	});

	describe('read bodies nested in an NQL mutation', () => {
		it('reads a binding named in the WHERE', () => {
			const dump = local.nql`posts | select id | bind p
update posts set title = 'x' where id in (p)`.dump();
			expect(dump.sql).toBe(
				'WITH p AS (SELECT posts.id FROM posts) UPDATE posts SET title = $1 WHERE posts.id = ANY (SELECT p_subq_0.id FROM p AS p_subq_0)',
			);
		});
		const snake = createPgCompileOnlyAdapter({ dbCasing: 'snake_case' });
		const profiles = createOrm({
			schema: schema({
				userProfiles: { id: { type: 'integer', primaryKey: true } },
				posts: { id: { type: 'integer', primaryKey: true }, title: 'text' },
			}),
			adapter: snake,
		});
		const update = (o: typeof profiles) =>
			o.nql`posts | select id | bind user_profiles
update posts set title = 'x' where id in (userProfiles | select id)`;
		it('refuses a table whose physical name the binding captures, without a schema', () => {
			expect(() => update(profiles).dump()).toThrowError(
				new Error(
					"Declared table 'userProfiles' emits as 'user_profiles', which is shadowed by bind or CTE 'user_profiles' in scope.",
				),
			);
		});
		it('reads the qualified table with a schema', () => {
			const dump = update(profiles.withSchema('probe')).dump();
			expect(dump.sql).toBe(
				'WITH user_profiles AS (SELECT posts.id FROM probe.posts) UPDATE probe.posts SET title = $1 WHERE posts.id = ANY (SELECT "userProfiles_subq_0".id FROM probe.user_profiles AS "userProfiles_subq_0")',
			);
		});
	});
});

describe('a qualifier that names a CTE shadowing a filtered table (#1153)', () => {
	const local = createOrm({
		schema: schema(
			{
				seeds: {
					id: { type: 'integer', primaryKey: true },
					parentId: { type: 'integer', nullable: true },
				},
				categories: {
					id: { type: 'integer', primaryKey: true },
					parentId: ref('categories', {
						nullable: true,
						roles: { parent: 'parent', children: 'categories' },
					}),
				},
			},
			undefined,
			{ defaultFilters: { categories: eq('id', 9) } },
		),
		adapter,
	});
	const qualified = () =>
		eq('id', subquery('categories').where(eq('categories.id', 2)).max('id'));
	it('compiles in the outer query of a raw recursive CTE, with no filter on the CTE', () => {
		expect(
			dumped(
				local
					.recursive('categories', {
						base: local.select('seeds'),
						step: local.select('categories'),
						unionAll: false,
					})
					.where(qualified()),
			),
		).toEqual({
			sql: 'WITH RECURSIVE categories AS (SELECT seeds.* FROM seeds UNION SELECT categories.* FROM categories) SELECT categories.* FROM categories WHERE categories.id = (SELECT max(categories_1.id) FROM categories AS categories_1 WHERE categories_1.id = $1)',
			params: [2],
		});
	});
	it('compiles under a withCte of that name, with no filter on the CTE', () => {
		expect(
			dumped(
				local
					.withCte('categories')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(local.select('categories').columns(['id']).where(qualified())),
			),
		).toEqual({
			sql: 'WITH categories AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT categories.id FROM categories WHERE categories.id = (SELECT max(categories_1.id) FROM categories AS categories_1 WHERE categories_1.id = $2)',
			params: [[1], 2],
		});
	});
});
