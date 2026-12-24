/**
 * One relation name means one declared relation at every entry point (#1688,
 * #1679, #1811, #1820, #1575). A name no relation of the table bears is refused
 * before SQL, and the error names the relation to write.
 */
import {
	caseWhen,
	col,
	createOrm,
	eq,
	every,
	exists,
	existsSubquery,
	literal,
	manyToMany,
	none,
	not,
	notExists,
	plan,
	RelationNotFoundError,
	ref,
	schema,
	some,
} from '@dbsp/core';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
} from '../pgsql-adapter.js';

const id = { type: 'integer', primaryKey: true } as const;
/** Untyped: the fixtures differ in shape, and a refused name has no type. */
const ormOf = (db: any): any =>
	createOrm({ schema: db, adapter: createPgCompileOnlyAdapter() });

const one = schema({
	users: { id, name: 'text' },
	posts: {
		id,
		title: 'text',
		writer_id: ref('users', { as: 'author', inverse: 'written' }),
	},
	comments: {
		id,
		body: 'text',
		post_id: ref('posts', { as: 'post', inverse: 'remarks' }),
	},
});
const two = schema({
	users: { id, name: 'text' },
	posts: {
		id,
		title: 'text',
		writer_id: ref('users', { as: 'author', inverse: 'written' }),
		editor_id: ref('users', { as: 'editor', inverse: 'edited' }),
	},
	comments: {
		id,
		body: 'text',
		post_id: ref('posts', { as: 'post', inverse: 'remarks' }),
	},
});
const tree = schema({
	nodes: {
		id,
		parent_id: ref('nodes', {
			roles: {
				parent: 'manager',
				children: 'reports',
				ancestors: 'up',
				descendants: 'down',
			},
		}),
	},
	labels: { id, node_id: ref('nodes', { as: 'node', inverse: 'labels' }) },
});

function errorOf(run: () => unknown): Error & Record<string, unknown> {
	try {
		run();
	} catch (error) {
		return error as Error & Record<string, unknown>;
	}
	throw new Error('Expected a refusal');
}

const EXISTS_ADVICE =
	' Use existsSubquery(orm.select(...)) with a projection-free body for an EXISTS over an undeclared or uncorrelated subquery.';
const NOT_EXISTS_ADVICE =
	' Use notExistsSubquery(orm.select(...)) with a projection-free body for a NOT EXISTS over an undeclared or uncorrelated subquery.';

/** A table and its relation to `at`, to write a name one hop further. */
const parents: Record<string, [string, string]> = {
	posts: ['comments', 'post'],
	nodes: ['labels', 'node'],
};

/** Every way a caller writes a relation name as text; `at` is the table read. */
type Entry = [string, (orm: any, at: string, name: string) => unknown];
const entries: Entry[] = [
	['include', (orm, at, n) => orm.select(at).include(n).dump()],
	['include plan()', (orm, at, n) => orm.select(at).include(n).plan()],
	[
		'include join',
		(orm, at, n) => orm.select(at).include(n, { join: 'left' }).dump(),
	],
	['via', (orm, at, n) => orm.select(at).include('x', { via: n }).dump()],
	[
		'hint',
		(orm, at, n) => orm.select(at).withRelationHint('x', n).include('x').dump(),
	],
	['join', (orm, at, n) => orm.select(at).join(n).dump()],
	[
		'nested include',
		(orm, at, n) => {
			const [table, relation] = parents[at]!;
			const include = [{ relation: n, join: 'left' }];
			return orm
				.select(table)
				.include(relation, { join: 'left', include })
				.dump();
		},
	],
	[
		'predicate include',
		(orm, at, n) => {
			const [table, relation] = parents[at]!;
			const include = { [n]: { join: 'inner' as const } };
			return orm.select(table).where(exists(relation, { include })).dump();
		},
	],
	['exists', (orm, at, n) => orm.select(at).where(exists(n)).dump()],
	['exists plan()', (orm, at, n) => orm.select(at).where(exists(n)).plan()],
	['notExists', (orm, at, n) => orm.select(at).where(notExists(n)).dump()],
	[
		'dotted condition',
		(orm, at, n) =>
			orm
				.select(at)
				.where(eq(`${n}.id`, 1))
				.dump(),
	],
	[
		'UPDATE',
		(orm, at, n) => orm.update(at).set({ id: 2 }).where(exists(n)).dump(),
	],
	['DELETE', (orm, at, n) => orm.delete(at).where(exists(n)).dump()],
	[
		'doUpdate',
		(orm, at, n) =>
			orm
				.upsert(at)
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate({ id: 2 }, exists(n))
				.dump(),
	],
	[
		'NQL dotted condition',
		(orm, at, n) => orm.nql([`${at} | where ${n}.id = 1`]).dump(),
	],
	['NQL select *', (orm, at, n) => orm.nql([`${at} | select ${n}.*`]).dump()],
	[
		'NQL some()',
		(orm, at, n) => orm.nql([`${at} | where some(${n}, id = 1)`]).dump(),
	],
];

describe('a name no relation of the table bears', () => {
	const names: [string, unknown, string, string, string, string[]][] = [
		[
			'the target table of one relation',
			one,
			'posts',
			'users',
			"'users' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'remarks' (comments.post_id).",
			['author', 'remarks'],
		],
		[
			'the target table of two relations',
			two,
			'posts',
			'users',
			"'users' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users), 'remarks' (comments.post_id).",
			['author', 'editor', 'remarks'],
		],
		[
			'a camelCase spelling',
			schema({
				users: { id },
				posts: { id, a: ref('users', { as: 'main_author' }) },
				comments: { id, b: ref('posts', { as: 'post', inverse: 'remarks' }) },
			}),
			'posts',
			'mainAuthor',
			"'mainAuthor' is not a relation of table 'posts'. One of its relations may be meant: 'main_author' (a -> users), 'remarks' (comments.b).",
			['main_author', 'remarks'],
		],
		[
			'a default role name the schema renamed',
			tree,
			'nodes',
			'ancestors',
			"'ancestors' is not a relation of table 'nodes'. One of its relations may be meant: 'manager' (parent_id -> nodes), 'reports' (nodes.parent_id), 'up' (nodes.parent_id), 'down' (nodes.parent_id), 'labels' (labels.node_id).",
			['manager', 'reports', 'up', 'down', 'labels'],
		],
		[
			'the other default role name the schema renamed',
			tree,
			'nodes',
			'descendants',
			"'descendants' is not a relation of table 'nodes'. One of its relations may be meant: 'manager' (parent_id -> nodes), 'reports' (nodes.parent_id), 'up' (nodes.parent_id), 'down' (nodes.parent_id), 'labels' (labels.node_id).",
			['manager', 'reports', 'up', 'down', 'labels'],
		],
		[
			'an unknown name',
			two,
			'posts',
			'missing',
			"'missing' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users), 'remarks' (comments.post_id).",
			['author', 'editor', 'remarks'],
		],
		[
			'a foreign key column',
			one,
			'posts',
			'writer_id',
			"'writer_id' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'remarks' (comments.post_id).",
			['author', 'remarks'],
		],
	];
	for (const [label, db, at, name, text, available] of names)
		it.each(entries)(`${label} is refused by %s`, (entry, run) => {
			const error = errorOf(() => run(ormOf(db), at, name));
			expect(error.message).toContain(`: ${text}`);
			// The NQL compiler refuses a quantifier itself, in its own error.
			if (entry === 'NQL some()')
				expect(error.message).toBe(
					`NQL compilation failed: some('${name}'): ${text}`,
				);
			else
				expect(error).toMatchObject({
					name: 'RelationNotFoundError',
					code: 'DBSP_E004',
					table: at,
					requested: name,
					available,
				});
		});

	it('is refused at the second hop, under the path the caller wrote', () => {
		const orm = ormOf(one);
		const text =
			"'users' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'remarks' (comments.post_id).";
		for (const run of [
			() => orm.select('comments').include('post.users').dump(),
			() =>
				orm
					.select('comments')
					.include('post', { include: [{ relation: 'users' }] })
					.dump(),
		])
			expect(errorOf(run).message).toBe(`include('post.users'): ${text}`);
		// The parent keeps the name written, whichever relation it selects.
		for (const query of [
			orm
				.select('comments')
				.include('label', { via: 'post', include: [{ relation: 'users' }] }),
			orm
				.select('comments')
				.withRelationHint('label', 'post')
				.include('label', { include: [{ relation: 'users' }] }),
		])
			expect(errorOf(() => query.dump()).message).toBe(
				`include('label.users'): ${text}`,
			);
		expect(
			errorOf(() =>
				orm
					.select('comments')
					.withRelationHint('x', 'users')
					.include('post', { include: [{ relation: 'x' }] })
					.dump(),
			).message,
		).toBe(`include('post.users'): ${text}`);
		expect(
			errorOf(() => orm.select('comments').where(exists('post.users')).dump())
				.message,
		).toBe(`exists('post.users'): ${text}${EXISTS_ADVICE}`);
		expect(
			errorOf(() => orm.select('comments').join('post.users').dump()).message,
		).toBe(`join('post.users'): ${text}`);
		expect(
			errorOf(() =>
				orm
					.select('comments')
					.where(exists('post', { include: { users: { join: 'inner' } } }))
					.dump(),
			).message,
		).toBe(`include('users'): ${text}`);
	});

	it('is refused by the planner function, a passed `disambiguate` included', () => {
		const intent = {
			type: 'select',
			from: 'posts',
			include: [{ relation: 'users' }],
		} as const;
		const options = { disambiguate: { 'posts.users': 'author' } } as object;
		for (const run of [
			() => plan(intent, two.model),
			() => plan(intent, two.model, options),
		])
			expect(errorOf(run).message).toBe(
				"include('users'): 'users' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users), 'remarks' (comments.post_id).",
			);
		const nested = {
			type: 'select',
			from: 'comments',
			include: [{ relation: 'post', include: [{ relation: 'users' }] }],
		} as const;
		expect(errorOf(() => plan(nested, two.model)).message).toBe(
			"include('post.users'): 'users' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'editor' (editor_id -> users), 'remarks' (comments.post_id).",
		);
	});

	it('sends no statement when a write is refused', async () => {
		const sent: string[] = [];
		const queryBy =
			(sender: string) =>
			async (q: string | { text: string; rowMode?: string }) => {
				const text = typeof q === 'string' ? q : q.text;
				sent.push(`${sender}${text}`);
				const returning = text.includes('RETURNING');
				const row =
					typeof q !== 'string' && q.rowMode === 'array' ? [1] : { id: 1 };
				return {
					rows: returning ? [row] : [],
					rowCount: 1,
					fields: returning ? [{ name: 'id', dataTypeID: 23 }] : [],
				};
			};
		let clients = 0;
		const pool = {
			query: queryBy(''),
			connect: async () => ({
				query: queryBy(`client ${++clients}: `),
				release() {},
				on() {},
				off() {},
				removeListener() {},
				_txStatus: 'I',
			}),
			on() {},
		} as unknown as Pool;
		const orm = createOrm({ schema: one, adapter: createPgAdapter(pool) });
		const refused = "'users' is not a relation of table 'posts'.";
		await expect(
			(async () => orm.delete('posts').where(exists('users')).execute())(),
		).rejects.toThrow(refused);
		await expect(
			(async () =>
				orm
					.update('posts')
					.set({ title: 'x' })
					.where(exists('users'))
					.execute())(),
		).rejects.toThrow(refused);
		await expect(
			(async () =>
				orm
					.upsert('posts')
					.values({ id: 1, title: 'a' })
					.onConflict(['id'])
					.doUpdate({ title: 'b' }, exists('users'))
					.execute())(),
		).rejects.toThrow(refused);
		expect(sent).toEqual([]);

		await orm.delete('posts').where(exists('author')).execute();
		expect(sent).toEqual([
			'DELETE FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id)',
		]);

		sent.length = 0;
		await expect(
			orm
				.nql([
					"insert into users set name = 'A' | select id | bind added\ndelete from posts where missing.name = 'A'",
				] as unknown as TemplateStringsArray)
				.run(),
		).rejects.toThrow("'missing' is not a relation of table 'posts'.");
		expect(sent).toEqual([
			'client 1: BEGIN',
			'client 1: INSERT INTO users (name) VALUES ($1) RETURNING users.id AS id',
			'client 1: ROLLBACK',
		]);

		// The NQL compiler refuses a quantifier before the program starts.
		sent.length = 0;
		await expect(
			orm
				.nql([
					"insert into users set name = 'A' | select id | bind added\ndelete from posts where some(missing, id = 1)",
				] as unknown as TemplateStringsArray)
				.run(),
		).rejects.toThrow("'missing' is not a relation of table 'posts'.");
		expect(sent).toEqual([]);
	});

	it('is not found by a joined table.name key', () => {
		const orm = ormOf(
			schema({
				a: { id },
				c: { id },
				'a.b': { id, c_id: ref('c', { as: 'c', inverse: 'abs' }) },
			}),
		);
		for (const run of [
			() => orm.select('a').include('label', { via: 'b.c' }).plan(),
			() =>
				orm.select('a').include('label', {
					via: 'b.c',
					recursive: true,
					direction: 'descendants',
				}),
		])
			expect(errorOf(run)).toMatchObject({
				message:
					"include('b.c'): 'b.c' is not a relation of table 'a'. Table 'a' has no relation.",
				table: 'a',
				requested: 'b.c',
				available: [],
			});
	});

	it.each([
		['a relation', true],
		['no relation', false],
	])(
		'is refused for the ref a quantifier callback receives, %s bearing the name of its table',
		(_label, homonym) => {
			const orm = ormOf(
				schema({
					users: { id },
					posts: {
						id,
						writer_id: ref('users', { as: 'author', inverse: 'written' }),
						...(homonym && {
							parent_id: ref('posts', {
								roles: { parent: 'parent', children: 'posts' },
							}),
						}),
					},
				}),
			);
			for (const [mode, quantifier] of Object.entries({ some, none, every }))
				expect(
					errorOf(() =>
						some(orm.tables.users.written, (w: any) =>
							quantifier(w, () => eq('id', 1)),
						),
					).message,
				).toBe(
					`Invalid ${mode}: ${mode}() expects a declared to-many relation. This reference names the current rows of table 'posts', as a quantifier's callback receives them, not a relation.`,
				);
		},
	);
});

describe('the declared name', () => {
	const from = (table: string, predicate: string) =>
		`SELECT ${table}.* FROM ${table} WHERE ${predicate}`;
	const authorExists =
		'EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id)';
	const joined =
		'SELECT posts.*, author.id AS "author.id", author.name AS "author.name", author.id AS __dbsp_presence_author FROM posts LEFT JOIN users AS author ON posts.writer_id = author.id';
	const json =
		"SELECT posts.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = posts.writer_id), '[]'::json) AS author_json FROM posts";
	const byId =
		'EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND users_exists_0.id = $1)';
	const expected: Record<string, [string, unknown[]]> = {
		include: [json, []],
		'include join': [joined, []],
		via: [json, []],
		hint: [json, []],
		join: [
			'SELECT posts.* FROM posts JOIN users AS author ON posts.writer_id = author.id',
			[],
		],
		exists: [from('posts', authorExists), []],
		notExists: [from('posts', `NOT (${authorExists})`), []],
		'dotted condition': [from('posts', byId), [1]],
		UPDATE: [`UPDATE posts SET id = $1 WHERE ${authorExists}`, [2]],
		DELETE: [`DELETE FROM posts WHERE ${authorExists}`, []],
		doUpdate: [
			`INSERT INTO posts (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET id = $2 WHERE ${authorExists}`,
			[1, 2],
		],
		'NQL dotted condition': [from('posts', byId), [1]],
		'NQL some()': [from('posts', byId), [1]],
		'nested include': [
			'SELECT comments.*, post.id AS "post.id", post.title AS "post.title", post.writer_id AS "post.writer_id", post.id AS __dbsp_presence_post, author.id AS "post.author.id", author.name AS "post.author.name", author.id AS "__dbsp_presence_post.author" FROM comments LEFT JOIN posts AS post ON comments.post_id = post.id LEFT JOIN users AS author ON post.writer_id = author.id',
			[],
		],
		'predicate include': [
			'SELECT comments.* FROM comments WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 JOIN users AS author ON posts_exists_0.writer_id = author.id WHERE comments.post_id = posts_exists_0.id)',
			[],
		],
		'NQL select *': [
			"SELECT COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = posts.writer_id), '[]'::json) AS author_json FROM posts",
			[],
		],
	};
	it('covers every entry point', () => {
		expect(Object.keys(expected).sort()).toEqual(
			[...entries.map(([entry]) => entry)]
				.filter((entry) => !entry.endsWith('plan()'))
				.sort(),
		);
	});
	it.each(entries.filter(([entry]) => entry in expected))(
		'keeps its SQL and parameters through %s',
		(entry, run) => {
			const { sql, params } = run(ormOf(one), 'posts', 'author') as {
				sql: string;
				params: unknown[];
			};
			expect([sql, params]).toEqual(expected[entry]);
		},
	);

	it('compiles from an NQL binding of its table', () => {
		const orm = ormOf(one);
		const dump = (name: string) =>
			orm
				.nql([
					`posts | select id, writer_id | bind p\np | where some(${name}).name = 'Alice' | select id`,
				])
				.dump();
		expect(dump('author').params).toEqual(['Alice']);
		expect(dump('author').sql).toBe(
			'WITH p AS (SELECT posts.id, posts.writer_id FROM posts) SELECT p.id FROM p WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE p.writer_id = users_exists_0.id AND users_exists_0.name = $1)',
		);
		expect(errorOf(() => dump('users')).message).toBe(
			"NQL compilation failed: Query 'p' reads from an NQL binding and cannot use relation filters (users) under A-lite (ref-#182): relation 'users' is not declared on source table 'posts'.",
		);
	});

	it('crosses two hops without a warning', () => {
		const query = ormOf(one).select('posts').where(exists('author.written'));
		expect(query.plan().warnings).toEqual([]);
		const { sql, params } = query.dump();
		expect(sql).toBe(
			from(
				'posts',
				'EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts.writer_id = users_exists_0.id AND EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1.writer_id))',
			),
		);
		expect(params).toEqual([]);
	});

	it('reads its own foreign key when it is also a table name', () => {
		const orm = ormOf(
			schema({
				users: { id, name: 'text' },
				posts: {
					id,
					editor_id: ref('users', { as: 'editor', inverse: 'edited' }),
					writer_id: ref('users', { as: 'users', inverse: 'written' }),
				},
			}),
		);
		expect(orm.select('posts').where(exists('users')).dump().sql).toBe(
			from('posts', authorExists),
		);
		expect(
			orm.select('posts').include('users', { join: 'left' }).dump().sql,
		).toContain('LEFT JOIN users AS users ON posts.writer_id = users.id');
	});

	it('is read, not refused, when it is `constructor` and a hint names another', () => {
		const orm = ormOf(
			schema({
				users: { id },
				posts: { id, constructor_id: ref('users', { inverse: 'built' }) },
			}),
		);
		expect(
			orm
				.select('posts')
				.withRelationHint('editors', 'editor')
				.include('constructor', { join: 'left' })
				.dump().sql,
		).toBe(
			'SELECT posts.*, constructor.id AS "constructor.id", constructor.id AS __dbsp_presence_constructor FROM posts LEFT JOIN users AS constructor ON posts.constructor_id = constructor.id',
		);
	});

	it('leaves a manual join on a table as written', () => {
		const on = eq('users.name', 'x');
		const expected = {
			sql: 'SELECT users.* FROM users JOIN posts AS p ON users.name = $1',
			params: ['x'],
		};
		expect(
			ormOf(one).select('users').join('posts', { on, as: 'p' }).dump(),
		).toMatchObject(expected);
		const homonym = ormOf(
			schema({
				users: { id, name: 'text' },
				posts: { id, writer_id: ref('users', { inverse: 'posts' }) },
			}),
		);
		expect(
			homonym.select('users').join('posts', { on, as: 'p' }).dump(),
		).toMatchObject(expected);
	});
});

describe('the refusal', () => {
	const messageOf = (db: unknown, at: string, name: string) =>
		errorOf(() => ormOf(db).select(at).include(name).dump()).message;

	it('never says to write the only relation left', () => {
		const derived = schema({
			users: { id },
			posts: { id, userId: ref('users') },
		});
		expect(messageOf(derived, 'users', 'posts')).toBe(
			"include('posts'): 'posts' is not a relation of table 'users'. Its only relation is 'user_posts' (posts.userId).",
		);
		expect(messageOf(derived, 'posts', 'users')).toBe(
			"include('users'): 'users' is not a relation of table 'posts'. Its only relation is 'user' (userId -> users).",
		);
		// schema() always derives a pair of roles; a model may hold only one.
		const single = Object.assign(Object.create(tree.model), {
			getRelationsFrom: (table: string) =>
				tree.model.getRelationsFrom(table).slice(0, 1),
		});
		const orm = createOrm({
			model: single,
			adapter: createPgCompileOnlyAdapter({ model: single }),
		});
		expect(
			errorOf(() =>
				orm
					.select('nodes')
					.include('nodes' as never)
					.dump(),
			).message,
		).toBe(
			"include('nodes'): 'nodes' is not a relation of table 'nodes'. Its only relation is 'manager' (parent_id -> nodes).",
		);
	});

	it('gives the junction columns of a manyToMany relation', () => {
		const db = schema(
			{
				posts: { id },
				tags: { id },
				post_tags: { post_id: ref('posts'), tag_id: ref('tags') },
			},
			undefined,
			{
				relations: {
					posts: {
						labels: manyToMany('tags', {
							through: 'post_tags',
							sourceForeignKey: ['post_id'],
							targetForeignKey: ['tag_id'],
							inverse: 'labelled',
						}),
					},
				},
			},
		);
		expect(messageOf(db, 'posts', 'tags')).toBe(
			"include('tags'): 'tags' is not a relation of table 'posts'. One of its relations may be meant: 'labels' (post_tags.post_id, post_tags.tag_id -> tags), 'post_post_tags' (post_tags.post_id).",
		);
	});

	it('lists the relations that resemble the name first', () => {
		const db = schema({
			users: { id },
			fooBAr: { id },
			posts: {
				id,
				a: ref('users', { as: 'foo_b_ar' }),
				b: ref('users', { as: 'foo_bAr' }),
				c: ref('fooBAr', { as: 'target' }),
			},
		});
		expect(messageOf(db, 'posts', 'fooBAr')).toBe(
			"include('fooBAr'): 'fooBAr' is not a relation of table 'posts'. One of its relations may be meant: 'foo_b_ar' (a -> users), 'foo_bAr' (b -> users), 'target' (c -> fooBAr).",
		);
		const noTable = schema({
			users: { id },
			posts: {
				id,
				a: ref('users', { as: 'foo_b_ar' }),
				b: ref('users', { as: 'foo_bAr' }),
			},
		});
		expect(messageOf(noTable, 'posts', 'fooBAr')).toBe(
			"include('fooBAr'): 'fooBAr' is not a relation of table 'posts'. One of its relations may be meant: 'foo_b_ar' (a -> users), 'foo_bAr' (b -> users).",
		);
	});

	it('escapes a name in the text and keeps it in the fields', () => {
		const requested = "o'neil\n";
		const error = errorOf(() =>
			ormOf(one).select('posts').include(requested).dump(),
		);
		expect(error).toMatchObject({
			message:
				"include('o'neil\\n'): 'o'neil\\n' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'remarks' (comments.post_id).",
			table: 'posts',
			requested,
			available: ['author', 'remarks'],
		});
		expect(error.publicMessage).toBe('Relation not found');
		const column = schema({
			users: { id },
			posts: { id, 'writer\nid': ref('users', { as: 'writer' }) },
		});
		expect(messageOf(column, 'posts', 'nope')).toBe(
			"include('nope'): 'nope' is not a relation of table 'posts'. Its only relation is 'writer' (writer\\nid -> users).",
		);
		const backslash = schema({
			users: { id },
			posts: { id, a_id: ref('users', { as: 'a\\b', inverse: 'w' }) },
		});
		expect(
			errorOf(() => ormOf(backslash).select('posts').include('nope').dump()),
		).toMatchObject({
			message:
				"include('nope'): 'nope' is not a relation of table 'posts'. Its only relation is 'a\\\\b' (a_id -> users).",
			available: ['a\\b'],
		});
	});

	it('advises a raw subquery of the polarity written, for exists and notExists only', () => {
		const orm = ormOf(one);
		const refused = (condition: unknown) =>
			errorOf(() => orm.select('posts').where(condition).dump()).message;
		const text =
			"'missing' is not a relation of table 'posts'. One of its relations may be meant: 'author' (writer_id -> users), 'remarks' (comments.post_id).";
		expect(refused(exists('missing'))).toBe(
			`exists('missing'): ${text}${EXISTS_ADVICE}`,
		);
		expect(refused(notExists('missing'))).toBe(
			`notExists('missing'): ${text}${NOT_EXISTS_ADVICE}`,
		);
		expect(refused(eq('missing.name', 'x'))).toBe(
			`condition 'missing.name': ${text}`,
		);
	});
});

describe('via and withRelationHint', () => {
	const users = 'LEFT JOIN users AS';
	const sqlOf = (query: { dump(): { sql: string } }) => query.dump().sql;
	const posts = () => ormOf(two).select('posts');
	const left = { join: 'left' } as const;

	it('select a declared relation, `via` first, then the hint', () => {
		expect(sqlOf(posts().include('users', { ...left, via: 'author' }))).toBe(
			`SELECT posts.*, author.id AS "author.id", author.name AS "author.name", author.id AS __dbsp_presence_author FROM posts ${users} author ON posts.writer_id = author.id`,
		);
		const hinted = posts().withRelationHint('author', 'editor');
		expect(sqlOf(hinted.include('author', left))).toBe(
			`SELECT posts.*, editor.id AS "editor.id", editor.name AS "editor.name", editor.id AS __dbsp_presence_editor FROM posts ${users} editor ON posts.editor_id = editor.id`,
		);
		for (const query of [
			hinted.include('author', { ...left, via: 'author' }),
			posts().include('', { ...left, via: 'author' }),
		])
			expect(sqlOf(query)).toBe(
				`SELECT posts.*, author.id AS "author.id", author.name AS "author.name", author.id AS __dbsp_presence_author FROM posts ${users} author ON posts.writer_id = author.id`,
			);
	});

	it('read a hint written for `__proto__`', () => {
		expect(
			sqlOf(
				posts()
					.withRelationHint('__proto__', 'editor')
					.include('__proto__', left),
			),
		).toContain(`${users} editor ON posts.editor_id = editor.id`);
	});

	it.each(['nobody', 'users', ''])('refuse %j', (name) => {
		for (const query of [
			() => posts().withRelationHint('author', name).include('author'),
			() => posts().include('author', { via: name }),
		])
			expect(errorOf(() => query().dump())).toMatchObject({
				name: 'RelationNotFoundError',
				requested: name,
			});
	});

	it('check a recursive include at the call for `via`, at planning for a hint', () => {
		const nodes = ormOf(tree).select('nodes');
		const wrong = { recursive: true, direction: 'descendants' } as const;
		expect(() => nodes.include('x', { ...wrong, via: 'manager' })).toThrow(
			'direction',
		);
		const hinted = nodes.withRelationHint('x', 'manager').include('x', wrong);
		expect(() => hinted.plan()).toThrow('direction');
	});

	it('keep the two keys of one recursive relation', () => {
		const down = { via: 'reports', recursive: true, direction: 'descendants' };
		const { sql } = ormOf(tree)
			.select('nodes')
			.include('tree', down)
			.include('list', down)
			.dump();
		expect(sql).toMatch(/ AS tree\w*/);
		expect(sql).toMatch(/ AS list\w*/);
	});
});

describe('table references', () => {
	const fk = (name?: string) => (name ? { name } : {});
	it.each([
		['one key', false, undefined],
		['one key with a declared constraint name', false, 'fk'],
		['two keys', true, undefined],
		['two keys with declared constraint names', true, 'fk'],
	] as const)('offer no key for a table name: %s', (_label, second, name) => {
		const db = schema({
			users: { id },
			posts: {
				id,
				writer_id: ref('users', {
					as: 'author',
					inverse: 'written',
					...fk(name && `${name}_writer`),
				}),
				...(second && {
					editor_id: ref('users', {
						as: 'editor',
						inverse: 'edited',
						...fk(name && `${name}_editor`),
					}),
				}),
			},
		});
		for (const tables of [db.tables, ormOf(db).tables] as any[]) {
			for (const [table, absent, relation] of [
				[tables.posts, 'users', 'author'],
				[tables.users, 'posts', 'written'],
				[tables.users.written, 'users', 'author'],
				[tables.posts.author, 'posts', 'written'],
			]) {
				expect(table[absent]).toBeUndefined();
				expect(absent in table).toBe(false);
				expect(Object.keys(table)).not.toContain(absent);
				expect(table[relation]).toBeDefined();
			}
			expect('author' in tables.posts).toBe(true);
		}
	});

	it('offer a derived relation, at the root and after a relation', () => {
		const db = schema({ users: { id }, posts: { id, userId: ref('users') } });
		const orm = ormOf(db);
		for (const tables of [db.tables, orm.tables] as any[]) {
			const sqlOf = (table: string, relation: unknown) =>
				orm
					.select(table)
					.where(some(relation as never, () => eq('id', 1)))
					.dump().sql;
			expect(sqlOf('users', tables.users.user_posts)).toBe(
				'SELECT users.* FROM users WHERE EXISTS (SELECT 1 FROM posts AS posts_exists_0 WHERE users.id = posts_exists_0."userId" AND posts_exists_0.id = $1)',
			);
			expect(sqlOf('posts', tables.posts.user.user_posts)).toBe(
				'SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM users AS users_exists_0 WHERE posts."userId" = users_exists_0.id AND EXISTS (SELECT 1 FROM posts AS posts_exists_1 WHERE users_exists_0.id = posts_exists_1."userId" AND posts_exists_1.id = $1))',
			);
		}
	});

	it('keep a column named like a table, and the DDL method over both', () => {
		const db = schema({
			users: { id },
			posts: {
				id,
				users: ref('users', { as: 'author', inverse: 'written' }),
				truncate: 'text',
			},
		});
		const orm = ormOf(db);
		for (const posts of [orm.tables.posts, (db as any).tables.posts])
			expect(orm.from(posts).where(eq(posts.users, 1)).dump()).toMatchObject({
				sql: 'SELECT posts.* FROM posts WHERE posts.users = $1',
				params: [1],
			});
		expect(orm.tables.posts.truncate).toBeTypeOf('function');
		const relation = ormOf(
			schema({
				users: { id },
				posts: { id, truncate_id: ref('users', { inverse: 'cut' }) },
			}),
		);
		expect(relation.tables.posts.truncate).toBeTypeOf('function');
	});
});

const org = schema({
	departments: { id, name: 'text' },
	employees: {
		id,
		name: 'text',
		department_id: ref('departments', { as: 'department', inverse: 'staff' }),
	},
	projects: {
		id,
		owner_id: ref('employees', { as: 'owner', inverse: 'owned' }),
		reviewer_id: ref('employees', { as: 'reviewer', inverse: 'reviewed' }),
		sponsor_id: ref('departments', { as: 'sponsor', inverse: 'sponsored' }),
	},
	tasks: {
		id,
		project_id: ref('projects', { as: 'project', inverse: 'tasks' }),
	},
});

describe('a typed path in an include condition', () => {
	const orm = ormOf(org);
	const department = { relation: 'department', join: 'left' };
	const nested = { join: 'left', include: [department] };
	const condition = eq(orm.tables.employees.department.name, 'Sales');
	const sponsored = (query: { include(...args: unknown[]): unknown }) =>
		(
			query.include('sponsor', { join: 'left', where: condition }) as any
		).dump();

	it.each([
		['owner', 'reviewer'],
		['reviewer', 'owner'],
	])('is refused when it matches the branches %s and %s', (first, second) => {
		const error = errorOf(() =>
			sponsored(
				orm.select('projects').include(first, nested).include(second, nested),
			),
		);
		expect(error).toMatchObject({
			name: 'InvalidOperationError',
			message: `Invalid include where: the path from 'employees' to 'department' matches several includes: '${first}.department', '${second}.department'. None is on the path of the filtered include 'sponsor'.`,
		});
	});

	it('names a repeated include once', () => {
		const error = errorOf(() =>
			sponsored(
				orm
					.select('projects')
					.include('owner', nested)
					.include('owner', nested)
					.include('reviewer', nested),
			),
		);
		expect(error).toMatchObject({
			message: expect.stringContaining(
				"includes: 'owner.department', 'reviewer.department'.",
			),
		});
	});

	it('reads the only branch it matches', () => {
		expect(
			sponsored(orm.select('projects').include('owner', nested)).sql,
		).toMatch(
			/ LEFT JOIN departments AS department ON owner\.department_id = department\.id LEFT JOIN departments AS sponsor ON projects\.sponsor_id = sponsor\.id WHERE department\.name = \$1$/,
		);
	});

	describe('when another table is named like the relation', () => {
		const homonym = ormOf(
			schema({
				department: { id, name: 'text' },
				departments: { id, name: 'text' },
				employees: {
					id,
					name: 'text',
					department_id: ref('departments', {
						as: 'department',
						inverse: 'staff',
					}),
				},
				projects: {
					id,
					office_id: ref('department', { as: 'office', inverse: 'housed' }),
					owner_id: ref('employees', { as: 'owner', inverse: 'owned' }),
					reviewer_id: ref('employees', {
						as: 'reviewer',
						inverse: 'reviewed',
					}),
					sponsor_id: ref('employees', {
						as: 'sponsor',
						inverse: 'sponsored',
					}),
				},
			}),
		);
		const typed = eq(homonym.tables.employees.department.name, 'Sales');
		const text = eq('department.name', 'Sales');
		const left = { join: 'left' };
		// `office` reads the table `department`, so `department` gets another alias.
		const fromOffice = (branches: string[], sponsor: object) =>
			branches
				.reduce(
					(query, branch) => query.include(branch, nested),
					homonym.select('projects').columns(['id']).include('office', left),
				)
				.include('sponsor', { ...left, ...sponsor })
				.dump();
		const tail = ({ sql }: { sql: string }) => sql.slice(sql.indexOf(' FROM '));
		const OFFICE =
			' FROM projects LEFT JOIN department AS office ON projects.office_id = office.id';
		const SPONSOR =
			' LEFT JOIN employees AS sponsor ON projects.sponsor_id = sponsor.id';

		it('reads its only branch, and is refused for two', () => {
			const dump = fromOffice(['owner'], { where: typed });
			expect(dump.sql).toBe(
				`SELECT projects.id, office.id AS "office.id", office.name AS "office.name", office.id AS __dbsp_presence_office, owner.id AS "owner.id", owner.name AS "owner.name", owner.department_id AS "owner.department_id", owner.id AS __dbsp_presence_owner, department_1.id AS "owner.department.id", department_1.name AS "owner.department.name", department_1.id AS "__dbsp_presence_owner.department", sponsor.id AS "sponsor.id", sponsor.name AS "sponsor.name", sponsor.department_id AS "sponsor.department_id", sponsor.id AS __dbsp_presence_sponsor${OFFICE} LEFT JOIN employees AS owner ON projects.owner_id = owner.id LEFT JOIN departments AS department_1 ON owner.department_id = department_1.id${SPONSOR} WHERE department_1.name = $1`,
			);
			expect(dump.params).toEqual(['Sales']);
			expect(
				errorOf(() => fromOffice(['owner', 'reviewer'], { where: typed })),
			).toMatchObject({
				name: 'InvalidOperationError',
				message:
					"Invalid include where: the path from 'employees' to 'department' matches several includes: 'owner.department', 'reviewer.department'. None is on the path of the filtered include 'sponsor'.",
			});
		});

		it.each([
			[
				'typed, on the relation',
				{ include: [{ ...department, where: typed }] },
			],
			['text, on the relation', { include: [{ ...department, where: text }] }],
		])(
			'reads the relation under the filtered include: %s',
			(_label, sponsor) => {
				expect(tail(fromOffice([], sponsor))).toBe(
					`${OFFICE}${SPONSOR} LEFT JOIN departments AS department_1 ON sponsor.department_id = department_1.id WHERE department_1.name = $1`,
				);
			},
		);

		it('reads the branch on its own path when both have another alias', () => {
			const sponsored = homonym
				.select('projects')
				.columns(['id'])
				.include('office', left)
				.include('owner', nested)
				.include('reviewer', {
					join: 'left',
					include: [{ ...department, where: typed }],
				})
				.dump();
			expect(tail(sponsored)).toBe(
				`${OFFICE} LEFT JOIN employees AS owner ON projects.owner_id = owner.id LEFT JOIN departments AS department_1 ON owner.department_id = department_1.id LEFT JOIN employees AS reviewer ON projects.reviewer_id = reviewer.id LEFT JOIN departments AS department_2 ON reviewer.department_id = department_2.id WHERE department_2.name = $1`,
			);
			expect(sponsored.params).toEqual(['Sales']);
		});

		it('reads the branch, not a `.join()` on that table', () => {
			const dump = homonym
				.select('projects')
				.columns(['id'])
				.join('department', { as: 'd', on: eq('d.id', 1) })
				.include('owner', nested)
				.include('sponsor', { ...left, where: typed })
				.dump();
			expect(tail(dump)).toBe(
				` FROM projects JOIN department AS d ON d.id = $2 LEFT JOIN employees AS owner ON projects.owner_id = owner.id LEFT JOIN departments AS department_1 ON owner.department_id = department_1.id${SPONSOR} WHERE department_1.name = $1`,
			);
			expect(dump.params).toEqual(['Sales', 1]);
		});

		it.each([
			['a table', (query: any) => query.include('office', left)],
			['a table joined', (query: any) => query.join('office', { as: 'd' })],
			[
				'the alias of a join',
				(query: any) => query.join('office', { as: 'department' }),
			],
		])('is refused when only %s has its name', (_label, add) => {
			for (const sponsors of [['sponsor'], ['sponsor', 'reviewer']])
				expect(
					errorOf(() =>
						sponsors
							.reduce(
								(query, sponsor) =>
									query.include(sponsor, { ...left, where: typed }),
								add(homonym.select('projects')),
							)
							.dump(),
					).message,
				).toBe("WHERE qualifier 'department' is not visible in this query.");
		});

		it.each([
			['a comparison', typed],
			['a negation', not(typed)],
			[
				'a CASE',
				{
					kind: 'expression',
					expr: caseWhen(typed, literal(true)).else(literal(false)).intent,
				},
			],
		])(
			'never reads the filtered include for the name of its table: %s',
			(label, where) => {
				const office = (query: any) =>
					query.include('office', { ...left, where }).dump();
				const projects = homonym.select('projects').columns(['id']);
				expect(errorOf(() => office(projects)).message).toBe(
					"WHERE qualifier 'department' is not visible in this query.",
				);
				expect(
					errorOf(() => office(projects.join('owner', { as: 'department' })))
						.message,
				).toBe("WHERE qualifier 'department' is not visible in this query.");
				const read = office(projects.include('owner', nested));
				const test = 'department.name = $1';
				const filters: Record<string, string> = {
					'a comparison': test,
					'a negation': `NOT (${test})`,
					'a CASE': `CASE WHEN ${test} THEN true ELSE false END`,
				};
				expect(read).toMatchObject({
					sql: `SELECT projects.id, owner.id AS "owner.id", owner.name AS "owner.name", owner.department_id AS "owner.department_id", owner.id AS __dbsp_presence_owner, department.id AS "owner.department.id", department.name AS "owner.department.name", department.id AS "__dbsp_presence_owner.department", office.id AS "office.id", office.name AS "office.name", office.id AS __dbsp_presence_office FROM projects LEFT JOIN employees AS owner ON projects.owner_id = owner.id LEFT JOIN departments AS department ON owner.department_id = department.id LEFT JOIN department AS office ON projects.office_id = office.id WHERE ${filters[label]}`,
					params: ['Sales'],
				});
			},
		);

		it('is refused when only an include of another table has its alias', () => {
			const db = ormOf(
				schema({
					department: { id, name: 'text' },
					departments: { id, name: 'text' },
					companies: {
						id,
						dept_id: ref('department', { as: 'department', inverse: 'firms' }),
					},
					employees: {
						id,
						department_id: ref('departments', {
							as: 'department',
							inverse: 'staff',
						}),
						company_id: ref('companies', { as: 'company', inverse: 'workers' }),
					},
				}),
			);
			const read = (table: string) =>
				db
					.select('employees')
					.columns(['id'])
					.include('company', {
						...nested,
						where: eq(db.tables[table].department.name, 'Sales'),
					})
					.dump();
			expect(errorOf(() => read('employees')).message).toBe(
				"WHERE qualifier 'department' is not visible in this query.",
			);
			expect(tail(read('companies'))).toBe(
				' FROM employees LEFT JOIN companies AS company ON employees.company_id = company.id LEFT JOIN department AS department ON company.dept_id = department.id WHERE department.name = $1',
			);
		});

		it('reads the first branch beside a `.join()` of the same relation', () => {
			const self = (parent: string) =>
				ref('employees', {
					nullable: true,
					roles: {
						parent,
						children: `${parent}_of`,
						ancestors: `${parent}_up`,
						descendants: `${parent}_down`,
					},
				});
			const staff = ormOf(
				schema({
					department: { id, name: 'text' },
					departments: { id, name: 'text' },
					employees: {
						id,
						department_id: ref('departments', { as: 'department' }),
						site_id: ref('department', { as: 'site', inverse: 'based' }),
						boss_id: self('boss'),
						mentor_id: self('mentor'),
						buddy_id: self('buddy'),
					},
				}),
			);
			const dump = staff
				.select('employees')
				.columns(['id'])
				.join('department', { as: 'dep' })
				.include('site', left)
				.include('boss', nested)
				.include('mentor', nested)
				.include('buddy', {
					...left,
					where: eq(staff.tables.employees.department.name, 'Sales'),
				})
				.dump();
			expect(tail(dump)).toBe(
				' FROM employees JOIN departments AS dep ON employees.department_id = dep.id LEFT JOIN department AS site ON employees.site_id = site.id LEFT JOIN employees AS boss ON employees.boss_id = boss.id LEFT JOIN departments AS department_1 ON boss.department_id = department_1.id LEFT JOIN employees AS mentor ON employees.mentor_id = mentor.id LEFT JOIN departments AS department_2 ON mentor.department_id = department_2.id LEFT JOIN employees AS buddy ON employees.buddy_id = buddy.id WHERE department_1.name = $1',
			);
			expect(dump.params).toEqual(['Sales']);
		});
	});

	it.each([
		['the relation', 'department', {}, 'employees.department_id = d.id'],
		[
			'its table',
			'department',
			{ on: eq('employees.name', 'x') },
			'employees.name = $2',
		],
	])(
		'reads a `.join()` on %s under its alias',
		(_label, target, on, condition) => {
			const staff = ormOf(
				schema({
					department: { id, name: 'text' },
					employees: {
						id,
						name: 'text',
						department_id: ref('department', { as: 'department' }),
						site_id: ref('department', { as: 'site', inverse: 'based' }),
						boss_id: ref('employees', {
							roles: { parent: 'boss', children: 'reports' },
						}),
					},
				}),
			);
			const dump = staff
				.select('employees')
				.columns(['id'])
				.join(target, { as: 'd', ...on })
				.join('site', { as: 's' })
				.include('boss', {
					join: 'left',
					where: eq(staff.tables.employees.department.name, 'Sales'),
				})
				.dump();
			expect(dump.sql.slice(dump.sql.indexOf(' FROM '))).toBe(
				` FROM employees JOIN department AS d ON ${condition} JOIN department AS s ON employees.site_id = s.id LEFT JOIN employees AS boss ON employees.boss_id = boss.id WHERE d.name = $1`,
			);
		},
	);

	it('keeps its SQL when `.join()` also reads the relation', () => {
		const self = (parent: string) =>
			ref('employees', {
				nullable: true,
				roles: {
					parent,
					children: `${parent}_of`,
					ancestors: `${parent}_up`,
					descendants: `${parent}_down`,
				},
			});
		const staff = ormOf(
			schema({
				departments: { id, name: 'text' },
				employees: {
					id,
					department_id: ref('departments', { as: 'department' }),
					boss_id: self('boss'),
					mentor_id: self('mentor'),
					buddy_id: self('buddy'),
				},
			}),
		);
		const joined = (relation: string) =>
			staff
				.select('employees')
				.columns(['id'])
				.join(relation, { as: 'dep' })
				.include('boss', nested)
				.include('mentor', nested)
				.include('buddy', {
					join: 'left',
					where: eq(staff.tables.employees.department.name, 'Sales'),
				})
				.dump();
		// A join on another relation changes nothing to the ambiguity.
		expect(errorOf(() => joined('boss')).message).toContain(
			"matches several includes: 'boss.department', 'mentor.department'.",
		);
		const { sql, params } = joined('department');
		expect(params).toEqual(['Sales']);
		expect(sql).toBe(
			'SELECT employees.id, boss.id AS "boss.id", boss.department_id AS "boss.department_id", boss.boss_id AS "boss.boss_id", boss.mentor_id AS "boss.mentor_id", boss.buddy_id AS "boss.buddy_id", boss.id AS __dbsp_presence_boss, department.id AS "boss.department.id", department.name AS "boss.department.name", department.id AS "__dbsp_presence_boss.department", mentor.id AS "mentor.id", mentor.department_id AS "mentor.department_id", mentor.boss_id AS "mentor.boss_id", mentor.mentor_id AS "mentor.mentor_id", mentor.buddy_id AS "mentor.buddy_id", mentor.id AS __dbsp_presence_mentor, department_1.id AS "mentor.department.id", department_1.name AS "mentor.department.name", department_1.id AS "__dbsp_presence_mentor.department", buddy.id AS "buddy.id", buddy.department_id AS "buddy.department_id", buddy.boss_id AS "buddy.boss_id", buddy.mentor_id AS "buddy.mentor_id", buddy.buddy_id AS "buddy.buddy_id", buddy.id AS __dbsp_presence_buddy FROM employees JOIN departments AS dep ON employees.department_id = dep.id LEFT JOIN employees AS boss ON employees.boss_id = boss.id LEFT JOIN departments AS department ON boss.department_id = department.id LEFT JOIN employees AS mentor ON employees.mentor_id = mentor.id LEFT JOIN departments AS department_1 ON mentor.department_id = department_1.id LEFT JOIN employees AS buddy ON employees.buddy_id = buddy.id WHERE department.name = $1',
		);
	});
});

describe('a key of a predicate include', () => {
	const inner = { join: 'inner' } as const;
	const orm = ormOf(org);
	const tasks = (
		quantifier: typeof exists | typeof notExists,
		include: Record<string, unknown>,
	) =>
		orm
			.select('tasks')
			.where(quantifier('project', { include, where: eq('id', 1) } as never))
			.dump();

	it.each([
		['exists', exists],
		['notExists', notExists],
	] as const)(
		'is refused when two includes declare it, in %s',
		(_l, quantifier) => {
			expect(
				errorOf(() =>
					tasks(quantifier, {
						owner: inner,
						reviewer: inner,
						department: inner,
					}),
				),
			).toMatchObject({
				name: 'InvalidOperationError',
				message:
					"Invalid predicate include: 'department' is a relation of 'owner' and of 'reviewer'.",
			});
			expect(
				errorOf(() =>
					tasks(quantifier, {
						reviewer: inner,
						owner: inner,
						department: inner,
					}),
				).message,
			).toBe(
				"Invalid predicate include: 'department' is a relation of 'reviewer' and of 'owner'.",
			);
		},
	);

	it("is refused when the predicate's table and an include declare it", () => {
		const both = ormOf(
			schema({
				departments: { id },
				employees: {
					id,
					department_id: ref('departments', {
						as: 'department',
						inverse: 'staff',
					}),
				},
				projects: {
					id,
					owner_id: ref('employees', { as: 'owner', inverse: 'owned' }),
					department_id: ref('departments', {
						as: 'department',
						inverse: 'projects',
					}),
				},
				tasks: {
					id,
					project_id: ref('projects', { as: 'project', inverse: 'tasks' }),
				},
			}),
		);
		const dump = (
			include: Record<string, unknown>,
			quantifier: typeof exists | typeof notExists = exists,
		) =>
			both
				.select('tasks')
				.where(quantifier('project', { include } as never))
				.dump();
		for (const quantifier of [exists, notExists])
			expect(
				errorOf(() => dump({ owner: inner, department: inner }, quantifier))
					.message,
			).toBe(
				"Invalid predicate include: 'department' is a relation of 'projects' and of 'owner'.",
			);
		const own =
			'EXISTS (SELECT 1 FROM projects AS projects_exists_0 JOIN departments AS department ON projects_exists_0.department_id = department.id WHERE tasks.project_id = projects_exists_0.id)';
		expect(dump({ department: inner })).toMatchObject({
			sql: `SELECT tasks.* FROM tasks WHERE ${own}`,
			params: [],
		});
		expect(dump({ department: inner }, notExists)).toMatchObject({
			sql: `SELECT tasks.* FROM tasks WHERE NOT (${own})`,
			params: [],
		});
	});

	it('tells an include from the table that has its name', () => {
		const homonym = ormOf(
			schema({
				departments: { id },
				employees: {
					id,
					department_id: ref('departments', {
						as: 'department',
						inverse: 'staff',
					}),
				},
				projects: {
					id,
					lead_id: ref('employees', { as: 'projects', inverse: 'led' }),
					department_id: ref('departments', {
						as: 'department',
						inverse: 'runs',
					}),
				},
				tasks: {
					id,
					project_id: ref('projects', { as: 'project', inverse: 'tasks' }),
				},
			}),
		);
		const refused = (key: string) =>
			errorOf(() =>
				homonym
					.select('tasks')
					.where(
						exists('project', {
							include: {
								projects: { join: 'inner' },
								[key]: { join: 'inner' },
							},
						} as never),
					)
					.dump(),
			).message;
		expect(refused('department')).toBe(
			"Invalid predicate include: 'department' is a relation of table 'projects' and of include 'projects'.",
		);
		expect(refused('missing')).toBe(
			"include('missing'): 'missing' is not a relation of table 'projects' or include 'projects'. Relations of table 'projects': 'projects', 'department', 'tasks'. Relations of include 'projects': 'department', 'led'.",
		);
	});

	it('starts from the one earlier include that declares it', () => {
		const body =
			'EXISTS (SELECT 1 FROM projects AS projects_exists_0 JOIN employees AS owner ON projects_exists_0.owner_id = owner.id JOIN departments AS department ON owner.department_id = department.id WHERE tasks.project_id = projects_exists_0.id AND projects_exists_0.id = $1)';
		const include = { owner: inner, department: inner };
		expect(tasks(exists, include)).toMatchObject({
			sql: `SELECT tasks.* FROM tasks WHERE ${body}`,
			params: [1],
		});
		expect(tasks(notExists, include)).toMatchObject({
			sql: `SELECT tasks.* FROM tasks WHERE NOT (${body})`,
			params: [1],
		});
	});

	it('follows the schema of the body it is written in', () => {
		const tables = (key: string) =>
			schema({
				departments: { id, name: 'text' },
				employees: {
					id,
					home_id:
						key === 'home_id'
							? ref('departments', { as: 'department' })
							: 'integer',
					work_id:
						key === 'work_id'
							? ref('departments', { as: 'department' })
							: 'integer',
				},
				tasks: { id, owner_id: ref('employees', { as: 'owner' }) },
				teams: {
					id,
					task_id: ref('tasks', { as: 'task' }),
				},
			} as any);
		const inTasks = (include: Record<string, typeof inner>) =>
			ormOf(tables('work_id'))
				.select('tasks')
				.where(
					exists('owner', { include, where: eq('department.name', 'Sales') }),
				);
		const body = inTasks({ department: inner });
		// The source of a later key is chosen in the body's schema as well.
		const second = ormOf(tables('work_id'))
			.select('teams')
			.where(
				exists('task', {
					include: { owner: inner, department: inner },
					where: eq('department.name', 'Sales'),
				}),
			);
		for (const key of ['home_id', 'none'])
			expect(
				ormOf(tables(key))
					.select('departments')
					.where(existsSubquery(second))
					.dump().sql,
			).toBe(
				'SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM teams AS teams_sq WHERE EXISTS (SELECT 1 FROM tasks AS tasks_exists_0 JOIN employees AS owner ON tasks_exists_0.owner_id = owner.id JOIN departments AS department ON owner.work_id = department.id WHERE teams_sq.task_id = tasks_exists_0.id AND department.name = $1))',
			);
		const outer = ormOf(tables('home_id'));
		expect(
			outer.delete('departments').where(existsSubquery(body)).dump(),
		).toMatchObject({
			sql: 'DELETE FROM departments WHERE EXISTS (SELECT 1 FROM tasks AS tasks_sq WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 JOIN departments AS department ON employees_exists_0.work_id = department.id WHERE tasks_sq.owner_id = employees_exists_0.id AND department.name = $1))',
			params: ['Sales'],
		});
		expect(
			outer.select('departments').where(existsSubquery(body)).dump().sql,
		).toBe(
			'SELECT departments.* FROM departments WHERE EXISTS (SELECT 1 FROM tasks AS tasks_sq WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 JOIN departments AS department ON employees_exists_0.work_id = department.id WHERE tasks_sq.owner_id = employees_exists_0.id AND department.name = $1))',
		);
	});

	it.each([
		['exists', exists],
		['notExists', notExists],
	] as const)(
		'is refused with the relations of each range when none declares it, in %s',
		(_l, quantifier) => {
			const one = errorOf(() => tasks(quantifier, { departmnt: inner }));
			expect(one).toBeInstanceOf(RelationNotFoundError);
			expect(one).toMatchObject({
				message:
					"include('departmnt'): 'departmnt' is not a relation of table 'projects'. One of its relations may be meant: 'owner' (owner_id -> employees), 'reviewer' (reviewer_id -> employees), 'sponsor' (sponsor_id -> departments), 'tasks' (tasks.project_id).",
				code: 'DBSP_E004',
				table: 'projects',
				requested: 'departmnt',
				available: ['owner', 'reviewer', 'sponsor', 'tasks'],
			});
			const several = errorOf(() =>
				tasks(quantifier, { owner: inner, departmnt: inner }),
			);
			expect(several).toBeInstanceOf(RelationNotFoundError);
			expect(several).toMatchObject({
				message:
					"include('departmnt'): 'departmnt' is not a relation of 'projects' or 'owner'. Relations of 'projects': 'owner', 'reviewer', 'sponsor', 'tasks'. Relations of 'owner': 'department', 'owned', 'reviewed'.",
				code: 'DBSP_E004',
				table: 'projects',
				requested: 'departmnt',
				available: ['owner', 'reviewer', 'sponsor', 'tasks'],
			});
		},
	);
});

describe('paths', () => {
	it.each(['owner..department', '.owner', 'owner.', '.'])(
		'include(%j) is refused for its empty segment',
		(path) => {
			expect(() => ormOf(org).select('projects').include(path)).toThrow(
				'Invalid include path: empty segment',
			);
		},
	);

	const blog = ormOf(
		schema({
			users: { id },
			posts: { id, user_id: ref('users', { as: 'author', inverse: 'posts' }) },
			reviews: {
				id,
				post_id: ref('posts', { as: 'post', inverse: 'comments' }),
			},
			notes: { id, post_id: ref('posts', { as: 'post', inverse: 'notes' }) },
		}),
	);
	const limited = (path: string, flat = '') =>
		blog
			.nql([
				`users | select id, posts.id, posts.comments.id | limit ${path} 3${flat}`,
			])
			.dump();

	it('an NQL limit applies to the include it names', () => {
		const { sql, params } = limited('posts.comments');
		expect([sql, params]).toEqual([
			'SELECT users.id, posts_lat_0.id AS "posts.id", reviews_lat_1.id AS "posts.comments.id" FROM users LEFT JOIN LATERAL (SELECT posts_inner_0.id FROM posts AS posts_inner_0 WHERE posts_inner_0.user_id = users.id) AS posts_lat_0 ON true LEFT JOIN LATERAL (SELECT reviews_inner_1.id FROM reviews AS reviews_inner_1 WHERE reviews_inner_1.post_id = posts_lat_0.id ORDER BY reviews_inner_1.id ASC NULLS LAST LIMIT 3) AS reviews_lat_1 ON true',
			[],
		]);
	});

	it.each(['', ' | flat'])(
		'an NQL limit names an include of the query%s',
		(flat) => {
			for (const [path, segment] of [
				['posts.missing', 'missing'],
				['posts.notes', 'notes'],
				['missing', 'missing'],
			] as const)
				expect(errorOf(() => limited(path, flat)).message).toBe(
					`NQL compilation failed: limit for relation '${path}' specified but '${segment}' is not included in the query`,
				);
		},
	);

	it('of a recursive include is not read on the first table', () => {
		const jobs = ormOf(
			schema({
				users: { id },
				nodes: {
					id,
					parent_id: ref('nodes', {
						roles: {
							parent: 'manager',
							children: 'reports',
							descendants: 'down',
						},
					}),
				},
				jobs: {
					id,
					node_id: ref('nodes', { as: 'node', inverse: 'jobs' }),
					down_id: ref('users', { as: 'down', inverse: 'uses' }),
				},
			}),
		).select('jobs');
		const down = { via: 'down', recursive: true, direction: 'descendants' };
		expect(errorOf(() => jobs.include('node.', down)).message).toBe(
			'Invalid include path: empty segment',
		);
		const nested = jobs.include('node.branch', down);
		expect(errorOf(() => nested.plan()).message).toBe(
			'Recursive include option include does not support nested recursive includes is not supported',
		);
	});
});

describe('a public key taken by a column', () => {
	const role = (columns: Record<string, unknown>) =>
		ormOf(
			schema({
				nodes: {
					id,
					...columns,
					parent_id: ref('nodes', {
						roles: {
							parent: 'manager',
							children: 'reports',
							descendants: 'allReports',
						},
					}),
				},
			} as never),
		).select('nodes');
	const down = { recursive: true, direction: 'descendants' };
	const RENAME =
		' Give the relation another name in the schema (roles, as or inverse).';
	const KEY =
		" Choose another key for this include, with `via` set to the relation's current name.";

	it('is freed by renaming the relation, or by another key for a recursive one', () => {
		expect(
			errorOf(() => role({ ancestors: 'text' }).include('ancestors').dump())
				.message,
		).toBe(
			`Include payload 'ancestors' has conflicting public key 'ancestors' (column:ancestors and relation:ancestors).${RENAME} Or choose another key for this include, with \`via\` set to the relation's current name.`,
		);
		const derived = ormOf(
			schema({
				users: { id },
				posts: { id, user: 'text', userId: ref('users') },
			}),
		);
		expect(
			errorOf(() => derived.select('posts').include('user').dump()).message,
		).toBe(
			`Include payload '$' has conflicting public key 'user' (column:user and relation:user).${RENAME}`,
		);
	});

	it('is freed by another key alone when the caller wrote it', () => {
		const nodes = role({ tree: 'text' });
		expect(
			errorOf(() =>
				nodes.include('tree', { ...down, via: 'allReports' }).dump(),
			).message,
		).toBe(
			`Include payload 'tree' has conflicting public key 'tree' (column:tree and relation:tree).${KEY}`,
		);
		// A hint is written for the taken key: it does not follow another one.
		expect(
			errorOf(() =>
				nodes
					.withRelationHint('tree', 'allReports')
					.include('tree', down)
					.dump(),
			).message,
		).toBe(
			`Include payload 'tree' has conflicting public key 'tree' (column:tree and relation:tree).${KEY}`,
		);
		expect(
			nodes.include('forest', { ...down, via: 'allReports' }).dump().sql,
		).toBe(
			`SELECT nodes.*, COALESCE((WITH RECURSIVE "allReports_walk" AS (SELECT __n.id AS id, __n.tree AS tree, __n.parent_id AS parent_id, 1 AS __depth, array_remove(ARRAY[nodes.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.parent_id AS text) AS __parent_text FROM nodes AS __n WHERE __n.parent_id = nodes.id AND __n.id IS DISTINCT FROM nodes.id AND __n.id IS NOT NULL UNION ALL SELECT __n.id AS id, __n.tree AS tree, __n.parent_id AS parent_id, "allReports_walk".__depth + 1 AS __depth, "allReports_walk".__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.parent_id AS text) AS __parent_text FROM "allReports_walk" JOIN nodes AS __n ON __n.parent_id = "allReports_walk".id WHERE "allReports_walk".__depth < 10 AND __n.id <> ALL ("allReports_walk".__visited)), "allReports_output" AS (SELECT "allReports_walk".id, "allReports_walk".tree, "allReports_walk".parent_id, "allReports_walk".__depth, "allReports_walk".__visited, "allReports_walk".__node_text, "allReports_walk".__parent_text FROM "allReports_walk" UNION ALL SELECT nodes.id AS id, nodes.tree AS tree, nodes.parent_id AS parent_id, 0 AS __depth, array_remove(ARRAY[nodes.id], NULL) AS __visited, CAST(nodes.id AS text) AS __node_text, CAST(nodes.parent_id AS text) AS __parent_text) SELECT json_agg(json_build_object('id', "allReports_walk".id, 'tree', "allReports_walk".tree, 'parent_id', "allReports_walk".parent_id, '__dbsp_node', "allReports_walk".__node_text, '__dbsp_parent', "allReports_walk".__parent_text, '__dbsp_depth', "allReports_walk".__depth) ORDER BY "allReports_walk".__depth, "allReports_walk".id) FROM "allReports_output" AS "allReports_walk"), '[]'::json) AS forest_json FROM nodes`,
		);
		// The key is the caller's, also when it equals the relation's name.
		const up = { via: 'ancestors', recursive: true, direction: 'ancestors' };
		const taken = role({ ancestors: 'text' });
		expect(errorOf(() => taken.include('ancestors', up).dump()).message).toBe(
			`Include payload 'ancestors' has conflicting public key 'ancestors' (column:ancestors and relation:ancestors).${KEY}`,
		);
		expect(taken.include('free', up).dump().sql).toMatch(/ AS free/);
	});

	it('gets no advice when a projection alias holds the key', () => {
		const nodes = ormOf(tree).select('nodes');
		expect(
			errorOf(() =>
				nodes
					.columns([col('id', 'reports')])
					.include('reports')
					.dump(),
			).message,
		).toBe(
			"Include payload '$' has conflicting public key 'reports' (column:id and relation:reports).",
		);
	});
});
