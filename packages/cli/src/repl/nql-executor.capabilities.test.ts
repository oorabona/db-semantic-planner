import { createPgCompileOnlyAdapter } from '@dbsp/adapter-pgsql';
import { createOrm, nqlRaw, ref, schema } from '@dbsp/core';
import { expect, it, vi } from 'vitest';
import { compileNqlToSql } from './nql-executor.js';

const db = schema({
	files: { id: { type: 'integer', primaryKey: true }, path: 'string' },
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		fileId: ref('files', { as: 'file' }),
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
		title: 'string',
	},
});
const cases = [
	[
		'users | select *, posts.title',
		"SELECT users.*, COALESCE((SELECT json_agg(jsonb_build_object('title', __t__.title) ORDER BY __t__.id ASC NULLS LAST) FROM posts AS __t__ WHERE __t__.\"authorId\" = users.id), '[]'::json) AS posts_json FROM users",
	],
	[
		'users | select *, posts.title | flat',
		'SELECT users.*, posts.title AS "posts.title" FROM users LEFT JOIN posts AS posts ON users.id = posts."authorId"',
	],
	[
		'posts | select *, author.name',
		"SELECT posts.*, COALESCE((SELECT json_agg(jsonb_build_object('name', __t__.name) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = posts.\"authorId\"), '[]'::json) AS author_json FROM posts",
	],
	[
		'posts | select *, author.name | flat',
		'SELECT posts.*, author.name AS "author.name" FROM posts JOIN users AS author ON posts."authorId" = author.id',
	],
	[
		'posts | select *, author.file.path as fp',
		"SELECT posts.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'fileId', __t__.\"fileId\") || jsonb_build_object('file', COALESCE((SELECT json_agg(jsonb_build_object('fp', __t1__.path) ORDER BY __t1__.id ASC NULLS LAST) FROM files AS __t1__ WHERE __t1__.id = __t__.\"fileId\"), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = posts.\"authorId\"), '[]'::json) AS author_json FROM posts",
	],
	[
		'posts | select *, author.file.path as fp | flat',
		'SELECT posts.*, file.path AS fp FROM posts JOIN users AS author ON posts."authorId" = author.id JOIN files AS file ON author."fileId" = file.id',
	],
] as const;
it.each(cases)('CLI and tag agree for %s', async (text, sql) => {
	const cli = await compileNqlToSql(text, db.model);
	const orm = createOrm({
		model: db.model,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const tag = orm.nql`${nqlRaw(text)}`.dump();
	expect(cli.sql).toBe(sql);
	expect(cli.params).toEqual([]);
	expect(tag.sql).toBe(cli.sql);
	expect(!('intent' in tag) && tag.params).toEqual(cli.params);
});

it('reads an include as its adapter chooses', async (test) => {
	const choose = vi
		.spyOn(
			Object.getPrototypeOf(createPgCompileOnlyAdapter()),
			'resolveIncludeStrategy',
		)
		.mockReturnValue({ strategy: 'join', reason: 'own', alternatives: [] });
	test.onTestFinished(() => choose.mockRestore());
	expect(
		(await compileNqlToSql('posts | select id, author.name', db.model)).sql,
	).toBe(
		'SELECT posts.id, author.name AS "author.name", author.id AS __dbsp_presence_author FROM posts JOIN users AS author ON posts."authorId" = author.id',
	);
	expect(choose).toHaveBeenCalledTimes(1);
});

const refusal =
	"Set operations with nested relation output are not supported; use | flat in every branch. A relation with includeStrategy hint 'json_agg' or 'cte' cannot be flattened; change that hint or select from the joined table.";
const nested = 'users | select id, posts.title';
const flat = 'users | select id, posts.title | flat';
const setCases = [
	...[
		'union',
		'union all',
		'intersect',
		'intersect all',
		'except',
		'except all',
	].map((op) => `${nested} | ${op} (${nested})`),
	`${nested} | union (users | select id, name)`,
	`users | select id, name | union (${nested})`,
	`${nested} | union (posts | select id, author.name)`,
	`users | select id, name | union (${nested} | except (${nested}))`,
];
it.each(setCases)('CLI and tag refuse nested set output: %s', async (text) => {
	const orm = createOrm({
		model: db.model,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	await expect(compileNqlToSql(text, db.model)).rejects.toThrow(refusal);
	expect(() => orm.nql`${nqlRaw(text)}`.dump()).toThrow(refusal);
});
it.each([
	'union',
	'union all',
	'intersect',
	'intersect all',
	'except',
	'except all',
])('CLI and tag compile flat %s', async (op) => {
	const text = `${flat} | ${op} (${flat})`;
	const cli = await compileNqlToSql(text, db.model);
	const orm = createOrm({
		model: db.model,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	expect(orm.nql`${nqlRaw(text)}`.dump().sql).toBe(cli.sql);
	const branch =
		'SELECT users.id, posts.title AS "posts.title" FROM users LEFT JOIN posts AS posts ON users.id = posts."authorId"';
	expect(cli.sql).toBe(`${branch} ${op.toUpperCase()} ${branch}`);
	expect(cli.params).toEqual([]);
});

it.each([
	'with enriched as (posts | select id, author.name)\nenriched | select *',
	'posts | select id, author.name | bind enriched\nenriched | select *',
])('CLI and tag refuse relational body: %s', async (text) => {
	const message = refusal.replace('Set operations', 'Relational bodies');
	await expect(compileNqlToSql(text, db.model)).rejects.toThrow(
		new Error(message),
	);
	const orm = createOrm({
		model: db.model,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	expect(() => orm.nql`${nqlRaw(text)}`.dump()).toThrow(new Error(message));
});

it.each([
	[
		'with enriched as (posts | select id, author.name | flat)\nenriched | select *',
		'AS',
	],
	[
		'posts | select id, author.name | flat | bind enriched\nenriched | select *',
		'AS',
	],
])('CLI and tag preserve flat body SQL: %s', async (text, keyword) => {
	const cli = await compileNqlToSql(text!, db.model);
	const orm = createOrm({
		model: db.model,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const expected = `WITH enriched ${keyword} (SELECT posts.id, author.name AS "author.name" FROM posts JOIN users AS author ON posts."authorId" = author.id) SELECT enriched.* FROM enriched`;
	expect(cli.sql).toBe(expected);
	expect(orm.nql`${nqlRaw(text!)}`.dump().sql).toBe(expected);
	expect(cli.params).toEqual([]);
});

it('binding read exposes the same plan as the tag', async () => {
	const text = 'users | select id | bind u\nu | select *';
	const cli = await compileNqlToSql(text, db.model);
	const orm = createOrm({
		model: db.model,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const dump = orm.nql`${nqlRaw(text)}`.dump();
	expect(cli.planReport).toMatchObject({
		rootTable: 'u',
		decisions: [],
		ctes: [],
	});
	expect(cli.planReport).toEqual('plan' in dump && dump.plan);
	expect(cli.sql).toBe(dump.sql);
});

const bindingDb = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		active: 'boolean',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
	},
});

function withoutTiming(plan: import('@dbsp/core').PlanReport | undefined) {
	if (!plan) return undefined;
	const { planningTimeMs, ...metadata } = plan.metadata;
	return { ...plan, metadata };
}

const expectedBindingSql = new Map([
	[
		'users',
		'WITH u AS (SELECT users.id FROM users WHERE users.active = $1) SELECT users.id FROM users WHERE users.id = ANY (SELECT u_subq_0.id FROM u AS u_subq_0)',
	],
	[
		'active_users',
		`WITH active_users AS (SELECT users.id, users.name FROM users) SELECT active_users.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'title', __t__.title, 'authorId', __t__."authorId") ORDER BY __t__.id ASC NULLS LAST) FROM posts AS __t__ WHERE __t__."authorId" = active_users.id), '[]'::json) AS posts_json FROM active_users`,
	],
	['u', 'WITH u AS (SELECT users.id FROM users) SELECT u.* FROM u'],
]);

it.each([
	[
		'users | where active = true | select id | bind u\nusers | where id in (u) | select id',
		'users',
		0,
	],
	[
		'users | select id, name | bind active_users\nactive_users | select *, posts.*',
		'active_users',
		1,
	],
	['users | select id | bind u\nu | select *', 'u', 0],
	[
		'users | select id, name | bind active_users\nactive_users | select *, posts.author.*',
		'active_users',
		2,
	],
] as const)('binding query parity: %s', async (text, rootTable, decisions) => {
	const cli = await compileNqlToSql(text, bindingDb.model);
	const orm = createOrm({
		model: bindingDb.model,
		adapter: createPgCompileOnlyAdapter({ model: bindingDb.model }),
	});
	const tag = orm.nql`${nqlRaw(text)}`.dump();
	if ('intent' in tag) throw new Error('Expected a read dump');
	expect(cli.sql).toBe(tag.sql);
	expect(cli.params).toEqual(tag.params);
	expect(withoutTiming(cli.planReport)).toEqual(withoutTiming(tag.plan));
	if (decisions < 2) {
		expect(cli.sql).toBe(expectedBindingSql.get(rootTable));
		expect(cli.params).toEqual(rootTable === 'users' ? [true] : []);
	}
	expect(cli.planReport?.rootTable).toBe(rootTable);
	expect(cli.planReport?.decisions).toHaveLength(decisions);
	for (const decision of cli.planReport?.decisions ?? []) {
		expect(decision).toMatchObject({
			type: 'include-strategy',
			choice: 'json_agg',
		});
	}
});

it.each([
	"users | where active = true | select id, name | bind active_users\nactive_users | select id, name | union (users | where name = 'Ada' | select id, name)",
	'users | select id | bind u\nwith selected as (u | select id)\nselected | select *',
])('unplanned binding read parity: %s', async (text) => {
	const cli = await compileNqlToSql(text, bindingDb.model);
	const orm = createOrm({
		model: bindingDb.model,
		adapter: createPgCompileOnlyAdapter({ model: bindingDb.model }),
	});
	const tag = orm.nql`${nqlRaw(text)}`.dump();
	if ('intent' in tag) throw new Error('Expected a read dump');
	expect(cli.sql).toBe(tag.sql);
	expect(cli.params).toEqual(tag.params);
	expect(cli.planReport).toBeUndefined();
	expect(tag.plan).toBeUndefined();
});

it.each([
	[
		'with q as (w | select id) q | select id',
		'WITH w(id) AS (SELECT NULL::integer AS id WHERE false), q AS (SELECT w.id FROM w) SELECT q.id FROM q',
	],
	[
		'users | select id | except w',
		'WITH w(id) AS (SELECT NULL::integer AS id WHERE false) SELECT users.id FROM users EXCEPT SELECT w.id FROM w',
	],
])('compiles a write followed by %s', async (final, sql) => {
	const cli = await compileNqlToSql(
		`update users set name = 'Ada' where id = 2 | select id | bind w\n${final}`,
		bindingDb.model,
	);
	expect([cli.sql, cli.params]).toEqual([sql, []]);
	expect(cli.sequence).toEqual([
		{
			kind: 'mutation',
			bindName: 'w',
			sql: 'UPDATE users SET name = $1 WHERE users.id = $2 RETURNING users.id AS id',
			params: ['Ada', 2],
		},
		{ kind: 'query', sql, params: [] },
	]);
});

it('reads the relation of a binding after a write', async () => {
	const cli = await compileNqlToSql(
		"users | select id | bind u\ninsert into posts set id = 9, title = 'x' | select id | bind w\nu | select id, posts.*",
		bindingDb.model,
	);
	expect(cli.sequence?.map(({ sql }) => sql)).toEqual([
		'SELECT users.id FROM users',
		'INSERT INTO posts (id, title) VALUES ($1, $2) RETURNING posts.id AS id',
		`WITH u(id) AS (SELECT NULL::integer AS id WHERE false) SELECT u.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'title', __t__.title, 'authorId', __t__."authorId") ORDER BY __t__.id ASC NULLS LAST) FROM posts AS __t__ WHERE __t__."authorId" = u.id), '[]'::json) AS posts_json FROM u`,
	]);
});

it('reads a relation of a binding after a with', async () => {
	const text =
		'users | select id | bind u\nwith selected as (posts | select id) u | select id, posts.*';
	const cli = await compileNqlToSql(text, bindingDb.model);
	expect(cli.sql).toBe(
		`WITH u AS (SELECT users.id FROM users), selected AS (SELECT posts.id FROM posts) SELECT u.id, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'title', __t__.title, 'authorId', __t__."authorId") ORDER BY __t__.id ASC NULLS LAST) FROM posts AS __t__ WHERE __t__."authorId" = u.id), '[]'::json) AS posts_json FROM u`,
	);
	expect(cli.params).toEqual([]);
	expect(cli.includePayloads).toMatchObject([
		{ path: 'posts', table: 'posts', outputLabel: 'posts_json' },
	]);
});

it('binding include parity preserves adapter schema and casing options', async () => {
	const options = { schemaName: 'tenant', dbCasing: 'snake_case' } as const;
	const text =
		'users | select id, name | bind active_users\nactive_users | select *, posts.*';
	const cli = await compileNqlToSql(text, bindingDb.model, options);
	const orm = createOrm({
		model: bindingDb.model,
		adapter: createPgCompileOnlyAdapter({ model: bindingDb.model, ...options }),
	});
	const tag = orm.nql`${nqlRaw(text)}`.dump();
	if ('intent' in tag) throw new Error('Expected a read dump');
	expect(cli.sql).toBe(tag.sql);
	expect(cli.sql).toContain('tenant');
	expect(cli.sql).toContain('author_id');
	expect(cli.params).toEqual(tag.params);
	expect(withoutTiming(cli.planReport)).toEqual(withoutTiming(tag.plan));
});
