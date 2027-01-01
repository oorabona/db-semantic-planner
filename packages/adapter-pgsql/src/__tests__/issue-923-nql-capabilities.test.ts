import {
	createOrm,
	InvalidJsonAggPayloadError,
	InvalidOperationError,
	nqlRaw,
	ResultHydrator,
	ref,
	schema,
} from '@dbsp/core';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import {
	createPgAdapter as createAdapter,
	createPgCompileOnlyAdapter,
} from '../pgsql-adapter.js';
import { driverQueryText, withMockDriverRows } from './pg-driver-fixture.js';

const createPgAdapter = withMockDriverRows(createAdapter);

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
const orm = createOrm({
	model: db.model,
	adapter: createPgCompileOnlyAdapter({ model: db.model }),
});
it.each(cases)('tag plans %s with adapter capabilities', (text, sql) => {
	const query = orm.nql`${nqlRaw(text)}`;
	expect(query.dump().sql).toBe(sql);
	const dump = query.dump();
	expect('params' in dump && dump.params).toEqual([]);
	expect(query.plan().decisions).toEqual(
		'plan' in dump && dump.plan?.decisions,
	);
});

it('hydrates JSON strings from non-binding all()', async () => {
	const pool = {
		query: vi.fn().mockResolvedValue({
			rows: [
				{
					id: 1,
					name: 'Ada',
					fileId: null,
					posts_json: '[{"title":"First"},{"title":"Second"}]',
				},
				{ id: 2, name: 'Grace', fileId: null, posts_json: '[]' },
			],
		}),
	} as unknown as Pool;
	const executingOrm = createOrm({
		model: db.model,
		adapter: createPgAdapter(pool, { model: db.model }),
	});
	expect(await executingOrm.nql`users | select *, posts.title`.all()).toEqual([
		{
			id: 1,
			name: 'Ada',
			fileId: null,
			posts: [{ title: 'First' }, { title: 'Second' }],
		},
		{ id: 2, name: 'Grace', fileId: null, posts: [] },
	]);
});

it.each(cases)(
	'program-sequence dump plans %s with adapter capabilities',
	(text, sql) => {
		const query = orm.nql`insert into users set id = 3, name = 'New' | select id | bind created
${nqlRaw(text)}`;
		const dump = query.dump();
		expect('sequence' in dump && dump.sequence?.at(-1)?.sql).toBe(sql);
		expect('sequence' in dump && dump.sequence?.at(-1)?.params).toEqual([]);
		expect('plan' in dump && dump.plan?.decisions).toEqual(
			query.plan().decisions,
		);
	},
);

const nestedRead = 'users | select id, posts.title';
const programRead =
	"insert into users set id = 3, name = 'New' | select id | bind created\nusers | select id, posts.title";
const cteRead =
	'with enriched as (users | select id, posts.title)\nenriched | select *';

it.each([nestedRead, programRead])(
	'hydrates final read all() and first(): %s',
	async (text) => {
		const query = vi.fn(async (input: string | { text: string }) => ({
			rows: /^(SELECT|WITH)/.test(driverQueryText(input))
				? [{ id: 1, posts_json: '[{"title":"First"}]' }]
				: [{ id: 3 }],
		}));
		const client = { query, release: vi.fn() };
		const pool = {
			query,
			connect: vi.fn(async () => client),
		} as unknown as Pool;
		const executingOrm = createOrm({
			model: db.model,
			adapter: createPgAdapter(pool, { model: db.model }),
		});
		expect(await executingOrm.nql`${nqlRaw(text)}`.all()).toEqual([
			{ id: 1, posts: [{ title: 'First' }] },
		]);
		expect(await executingOrm.nql`${nqlRaw(text)}`.first()).toEqual({
			id: 1,
			posts: [{ title: 'First' }],
		});
	},
);

it('run discards program read rows without parsing JSON', async () => {
	const query = vi.fn(async (input: string | { text: string }) => ({
		rows: driverQueryText(input).startsWith('SELECT')
			? [{ id: 1, posts_json: 'invalid JSON' }]
			: [{ id: 3 }],
	}));
	const client = { query, release: vi.fn() };
	const pool = { query, connect: vi.fn(async () => client) } as unknown as Pool;
	const executingOrm = createOrm({
		model: db.model,
		adapter: createPgAdapter(pool, { model: db.model }),
	});
	await expect(
		executingOrm.nql`${nqlRaw(programRead)}`.run(),
	).resolves.toBeUndefined();
});

function hintedModel(
	strategy: 'auto' | 'join' | 'lateral' | 'json_agg' | 'cte',
	base = db.model,
) {
	const hints = {
		getRelation: (name: string) => {
			const relation = base.getRelation(name);
			return relation ? { ...relation, includeStrategy: strategy } : relation;
		},
		getRelationsFrom: (name: string) =>
			base
				.getRelationsFrom(name)
				?.map((relation) => ({ ...relation, includeStrategy: strategy })),
	};
	return new Proxy(base, {
		get(target, property) {
			if (property === 'getRelation') return hints.getRelation;
			if (property === 'getRelationsFrom') return hints.getRelationsFrom;
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}
const operators = [
	'union',
	'union all',
	'intersect',
	'intersect all',
	'except',
	'except all',
];
const cteRefusal = (relation: string) =>
	new InvalidOperationError(
		'include',
		`Include include[0](${relation}) cannot use 'cte', the includeStrategy hint of relation '${relation}': only a recursive include reads its relation through a CTE. Change that hint.`,
	);
for (const text of [
	'posts | select id, author.name',
	'posts | select id | bind source\nposts | select id, author.name',
])
	it(`refuses a cte hint in a standalone read: ${text}`, () => {
		const model = hintedModel('cte');
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model }),
		});
		expect(() => orm.nql`${nqlRaw(text)}`.dump()).toThrow(cteRefusal('author'));
	});
const ada = { id: 2, name: 'Ada', fileId: 7 };
const boundReads = [
	{
		path: 'author.file.*',
		nested: 1,
		sql: "WITH p AS (SELECT posts.id, posts.\"authorId\" FROM posts) SELECT p.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'fileId', __t__.\"fileId\") || jsonb_build_object('file', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id, 'path', __t1__.path) ORDER BY __t1__.id ASC NULLS LAST) FROM files AS __t1__ WHERE __t1__.id = __t__.\"fileId\"), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = p.\"authorId\"), '[]'::json) AS author_json FROM p",
		sent: { file: [{ id: 7, path: 'ada.png' }] },
		read: { file: { id: 7, path: 'ada.png' } },
	},
	{
		path: 'author.posts.*',
		nested: 1,
		sql: "WITH p AS (SELECT posts.id, posts.\"authorId\" FROM posts) SELECT p.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'fileId', __t__.\"fileId\") || jsonb_build_object('posts', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id, 'authorId', __t1__.\"authorId\", 'title', __t1__.title) ORDER BY __t1__.id ASC NULLS LAST) FROM posts AS __t1__ WHERE __t1__.\"authorId\" = __t__.id), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = p.\"authorId\"), '[]'::json) AS author_json FROM p",
		sent: {
			posts: [
				{ id: 10, authorId: 2, title: 'Notes' },
				{ id: 11, authorId: 2, title: 'Sketch' },
			],
		},
		read: {
			posts: [
				{ id: 10, authorId: 2, title: 'Notes' },
				{ id: 11, authorId: 2, title: 'Sketch' },
			],
		},
	},
	{
		path: 'author.posts.author.*',
		nested: 2,
		sql: "WITH p AS (SELECT posts.id, posts.\"authorId\" FROM posts) SELECT p.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'fileId', __t__.\"fileId\") || jsonb_build_object('posts', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id, 'authorId', __t1__.\"authorId\", 'title', __t1__.title) || jsonb_build_object('author', COALESCE((SELECT json_agg(jsonb_build_object('id', __t2__.id, 'name', __t2__.name, 'fileId', __t2__.\"fileId\") ORDER BY __t2__.id ASC NULLS LAST) FROM users AS __t2__ WHERE __t2__.id = __t1__.\"authorId\"), '[]'::json)) ORDER BY __t1__.id ASC NULLS LAST) FROM posts AS __t1__ WHERE __t1__.\"authorId\" = __t__.id), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = p.\"authorId\"), '[]'::json) AS author_json FROM p",
		sent: {
			posts: [
				{
					id: 10,
					authorId: 2,
					title: 'Notes',
					author: [{ id: 2, name: 'Ada', fileId: 7 }],
				},
			],
		},
		read: {
			posts: [
				{
					id: 10,
					authorId: 2,
					title: 'Notes',
					author: { id: 2, name: 'Ada', fileId: 7 },
				},
			],
		},
	},
	{
		path: 'author.file.*, author.posts.*',
		nested: 2,
		sql: "WITH p AS (SELECT posts.id, posts.\"authorId\" FROM posts) SELECT p.*, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name, 'fileId', __t__.\"fileId\") || jsonb_build_object('file', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id, 'path', __t1__.path) ORDER BY __t1__.id ASC NULLS LAST) FROM files AS __t1__ WHERE __t1__.id = __t__.\"fileId\"), '[]'::json), 'posts', COALESCE((SELECT json_agg(jsonb_build_object('id', __t1__.id, 'authorId', __t1__.\"authorId\", 'title', __t1__.title) ORDER BY __t1__.id ASC NULLS LAST) FROM posts AS __t1__ WHERE __t1__.\"authorId\" = __t__.id), '[]'::json)) ORDER BY __t__.id ASC NULLS LAST) FROM users AS __t__ WHERE __t__.id = p.\"authorId\"), '[]'::json) AS author_json FROM p",
		sent: {
			file: [{ id: 7, path: 'ada.png' }],
			posts: [{ id: 10, authorId: 2, title: 'Notes' }],
		},
		read: {
			file: { id: 7, path: 'ada.png' },
			posts: [{ id: 10, authorId: 2, title: 'Notes' }],
		},
	},
];
for (const strategy of [
	'auto',
	'join',
	'lateral',
	'json_agg',
	'cte',
] as const) {
	it.each(boundReads)(
		`nests $path after a binding with json_agg, whatever the hint: ${strategy}`,
		async ({ path, nested, sql, sent, read }) => {
			const model = hintedModel(strategy);
			const pool = {
				query: vi.fn().mockResolvedValue({
					rows: [
						{
							id: 10,
							authorId: 2,
							author_json: JSON.stringify([{ ...ada, ...sent }]),
						},
					],
				}),
			} as unknown as Pool;
			const query = createOrm({
				model,
				adapter: createPgAdapter(pool, { model }),
			})
				.nql`${nqlRaw(`posts | select id, authorId | bind p\np | select *, ${path}`)}`;
			expect(query.dump().sql).toBe(sql);
			expect(
				query
					.plan()
					.decisions.filter(({ type }) => type === 'include-strategy')
					.map(({ choice, alternatives }) => [choice, alternatives]),
			).toEqual(Array.from({ length: nested + 1 }, () => ['json_agg', []]));
			expect(await query.all()).toEqual([
				{ id: 10, authorId: 2, author: { ...ada, ...read } },
			]);
			expect(
				vi
					.mocked(pool.query)
					.mock.calls.map(([text]) =>
						driverQueryText(text as unknown as string),
					),
			).toEqual([sql]);
		},
	);
}
it('takes a lateral hint of a to-many relation in flat output alone', () => {
	const model = hintedModel('lateral');
	const hinted = createOrm({
		model,
		adapter: createPgCompileOnlyAdapter({ model }),
	});
	expect(hinted.nql`users | select id, posts.id | flat`.dump().sql).toBe(
		'SELECT users.id, posts_lat_0.id AS "posts.id" FROM users LEFT JOIN LATERAL (SELECT posts_inner_0.id FROM posts AS posts_inner_0 WHERE posts_inner_0."authorId" = users.id) AS posts_lat_0 ON true',
	);
	expect(() => hinted.nql`users | select id, posts.id`.dump()).toThrow(
		new InvalidOperationError(
			'include',
			"Include include[0](posts) cannot use 'lateral', the includeStrategy hint of relation 'posts', for a to-many relation: a lateral join gives flat rows, not the list that nested output needs. Change that hint.",
		),
	);
});
const refusal =
	"Set operations with nested relation output are not supported; use | flat in every branch. A relation with includeStrategy hint 'json_agg' or 'cte' cannot be flattened; change that hint or select from the joined table.";
for (const strategy of ['join', 'lateral', 'json_agg', 'cte'] as const) {
	for (const flat of [false, true]) {
		if (strategy === 'cte' || (flat && strategy === 'json_agg')) continue;
		const read = `posts | select id, author.name${flat ? ' | flat' : ''}`;
		for (const text of [
			read,
			...(flat ? [`with enriched as (${read})\nenriched | select *`] : []),
			`posts | select id | bind source\n${read}`,
			...(flat ? [`${read} | bind source\nsource | select *`] : []),
			`insert into users set id = 3, name = 'New' | select id | bind created\n${read}`,
		]) {
			it(`hydrates requested shape ${strategy} flat=${flat}: ${text}`, async () => {
				const query = vi.fn(async (input: string | { text: string }) => ({
					rows: /^(SELECT|WITH)/.test(driverQueryText(input))
						? [
								strategy === 'json_agg'
									? { id: 10, author_json: '[{"name":"Ada"}]' }
									: {
											id: 10,
											'author.name': 'Ada',
											...(!flat ? { __dbsp_presence_author: 1 } : {}),
										},
							]
						: [{ id: 3 }],
				}));
				const pool = {
					query,
					connect: vi.fn(async () => ({ query, release: vi.fn() })),
				} as unknown as Pool;
				const model = hintedModel(strategy);
				const orm = createOrm({
					model,
					adapter: createPgAdapter(pool, { model }),
				});
				if (!flat && strategy !== 'json_agg')
					expect(orm.nql`${nqlRaw(text)}`.dump().sql).toContain(
						'AS __dbsp_presence_author',
					);
				const expected = flat
					? { id: 10, 'author.name': 'Ada' }
					: { id: 10, author: { name: 'Ada' } };
				expect(await orm.nql`${nqlRaw(text)}`.all()).toEqual([expected]);
				expect(await orm.nql`${nqlRaw(text)}`.first()).toEqual(expected);
			});
		}
	}
	for (const op of operators) {
		for (const text of [
			`posts | select id, author.name | ${op} (posts | select id, title)`,
			`posts | select id, title | ${op} (posts | select id, author.name)`,
			`posts | select id, title | ${op} (posts | select id, title | union (posts | select id, author.name))`,
		]) {
			it(`refuses nested ${strategy}: ${text}`, () => {
				const model = hintedModel(strategy);
				const orm = createOrm({
					model,
					adapter: createPgCompileOnlyAdapter({ model }),
				});
				expect(() => orm.nql`${nqlRaw(text)}`.dump()).toThrow(
					strategy === 'cte' ? cteRefusal('author') : new Error(refusal),
				);
			});
		}
		if (strategy !== 'json_agg' && strategy !== 'cte')
			it(`allows flat ${strategy} ${op}`, () => {
				const model = hintedModel(strategy);
				const orm = createOrm({
					model,
					adapter: createPgCompileOnlyAdapter({ model }),
				});
				const dump =
					orm.nql`${nqlRaw(`posts | select id, author.name | flat | ${op} (posts | select id, author.name | flat)`)}`.dump();
				expect(dump.sql).toContain(op.toUpperCase());
				expect('params' in dump && dump.params).toEqual([]);
			});
	}
}

const bodyRefusal = refusal.replace('Set operations', 'Relational bodies');
for (const strategy of ['join', 'lateral', 'json_agg', 'cte'] as const) {
	it.each([
		cteRead,
		'with enriched as (posts | select id, author.name)\nenriched | select id, "author.name"',
		'posts | select id, author.name | bind enriched\nenriched | select *',
	])(`refuses relational body ${strategy}: %s`, (text) => {
		const model = hintedModel(strategy);
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model }),
		});
		expect(() => orm.nql`${nqlRaw(text)}`.dump()).toThrow(
			strategy === 'join' && text === cteRead
				? new InvalidOperationError(
						'include',
						"Include include[0](posts) cannot use 'join' for a to-many relation. Use .join(), NQL | flat, or a json_agg include.",
					)
				: strategy === 'cte'
					? cteRefusal(text === cteRead ? 'posts' : 'author')
					: strategy === 'lateral' && text === cteRead
						? new InvalidOperationError(
								'include',
								"Include include[0](posts) cannot use 'lateral', the includeStrategy hint of relation 'posts', for a to-many relation: a lateral join gives flat rows, not the list that nested output needs. Change that hint.",
							)
						: new Error(bodyRefusal),
		);
	});
}
it('refuses left branch before compiling the right subtree', () => {
	const adapter = createPgCompileOnlyAdapter({ model: db.model });
	const left = orm.nql`posts | select id, author.name`.plan().intent;
	if (left === undefined) throw new Error('the left operand has no intent');
	// Compiling this right operand alone fails with its own error, so a
	// refusal that names the left operand proves the right one never compiled.
	const right = { type: 'select', from: 'missing_table' } as const;
	expect(() =>
		adapter.compileSetOperation(
			{ kind: 'setOperation', op: 'union', all: false, left: right, right },
			db.model,
		),
	).toThrow('Unknown table: missing_table');
	expect(() =>
		adapter.compileSetOperation(
			{ kind: 'setOperation', op: 'union', all: false, left, right },
			db.model,
		),
	).toThrow(new Error(refusal));
});
it.each([nestedRead, programRead])(
	'malformed JSON throws a named read error: %s',
	async (text) => {
		const query = vi.fn(async (input: string | { text: string }) => ({
			rows: driverQueryText(input).startsWith('SELECT')
				? [{ id: 1, posts_json: 'invalid' }]
				: [{ id: 3 }],
		}));
		const pool = {
			query,
			connect: vi.fn(async () => ({ query, release: vi.fn() })),
		} as unknown as Pool;
		const orm = createOrm({
			model: db.model,
			adapter: createPgAdapter(pool, { model: db.model }),
		});
		await expect(orm.nql`${nqlRaw(text)}`.all()).rejects.toBeInstanceOf(
			InvalidJsonAggPayloadError,
		);
		await expect(orm.nql`${nqlRaw(text)}`.all()).rejects.toMatchObject({
			name: 'InvalidJsonAggPayloadError',
			message: "Invalid JSON in json_agg payload 'posts'.",
		});
		await expect(orm.nql`${nqlRaw(text)}`.first()).rejects.toMatchObject({
			name: 'InvalidJsonAggPayloadError',
		});
	},
);

it('skips hydration entirely when compiled read has no payload', async () => {
	const json = vi.spyOn(ResultHydrator.prototype, 'hydrateJsonAggIncludes');
	const join = vi.spyOn(ResultHydrator.prototype, 'hydrateJoinIncludes');
	try {
		const pool = {
			query: vi.fn(async () => ({ rows: [{ id: 1 }] })),
		} as unknown as Pool;
		const orm = createOrm({
			model: db.model,
			adapter: createPgAdapter(pool, { model: db.model }),
		});
		expect(await orm.nql`users | select id`.all()).toEqual([{ id: 1 }]);
		expect(json).not.toHaveBeenCalled();
		expect(join).not.toHaveBeenCalled();
		vi.mocked(pool.query).mockResolvedValueOnce({
			rows: [{ id: 1, posts_json: '[{"title":"First"}]' }],
		} as never);
		expect(await orm.nql`users | select id, posts.title`.all()).toEqual([
			{ id: 1, posts: [{ title: 'First' }] },
		]);
		expect(json).toHaveBeenCalledTimes(1);
		expect(join).not.toHaveBeenCalled();
		json.mockClear();
		const model = hintedModel('join');
		const joinOrm = createOrm({
			model,
			adapter: createPgAdapter(pool, { model }),
		});
		vi.mocked(pool.query).mockResolvedValueOnce({
			rows: [{ id: 1, 'author.name': 'Ada', __dbsp_presence_author: 2 }],
		} as never);
		await joinOrm.nql`posts | select id, author.name`.all();
		expect(json).not.toHaveBeenCalled();
		expect(join).toHaveBeenCalledTimes(1);
	} finally {
		json.mockRestore();
		join.mockRestore();
	}
});

for (const relations of [
	['r'.repeat(62)],
	[`${'r'.repeat(63)}a`, `${'r'.repeat(63)}b`],
]) {
	const [first, second] = relations;
	const model = schema({
		roots: { id: { type: 'integer', primaryKey: true } },
		children: {
			id: { type: 'integer', primaryKey: true },
			rootId: ref('roots', { inverse: first! }),
		},
		...(second
			? {
					siblings: {
						id: { type: 'integer', primaryKey: true },
						rootId: ref('roots', { inverse: second }),
					},
				}
			: {}),
	}).model;
	const read = `roots | where id = 1 | select id, ${relations.map((r) => `${r}.id`).join(', ')}`;
	const expected = {
		id: 1,
		...Object.fromEntries(relations.map((r) => [r, [{ id: 2 }]])),
	};
	for (const program of [false, true]) {
		const text = `${program ? 'insert into roots set id = 3 | select id | bind created\n' : ''}${read}`;
		it(`terminal label all/first program=${program} relations=${relations.length}`, async () => {
			const adapter = createPgCompileOnlyAdapter({ model });
			const compileOrm = createOrm({ model, adapter });
			const compiled = adapter.compile(compileOrm.nql`${nqlRaw(read)}`.plan(), {
				model,
			});
			const shapes = compiled.hydrationPlan!.includePayloads!;
			expect(Buffer.byteLength(shapes[0]!.outputLabel)).toBe(63);
			if (second) expect(shapes[1]!.outputLabel).toBe(`${'r'.repeat(61)}_1`);
			const raw = Object.fromEntries(
				shapes.map((shape) => [shape.outputLabel, '[{"id":2}]']),
			);
			const query = vi.fn(async (input: string | { text: string }) => ({
				rows: driverQueryText(input).startsWith('SELECT')
					? [{ id: 1, ...raw }]
					: [{ id: 3 }],
			}));
			const pool = {
				query,
				connect: vi.fn(async () => ({ query, release: vi.fn() })),
			} as unknown as Pool;
			const orm = createOrm({
				model,
				adapter: createPgAdapter(pool, { model }),
			});
			expect(await orm.nql`${nqlRaw(text)}`.all()).toEqual([expected]);
			expect(await orm.nql`${nqlRaw(text)}`.first()).toEqual(expected);
		});
	}
	for (const body of [
		`with enriched as (${read})\nenriched | select *`,
		`${read} | bind enriched\nenriched | select *`,
	]) {
		it(`refuses long/collision body ${relations.length}: ${body}`, () => {
			const orm = createOrm({
				model,
				adapter: createPgCompileOnlyAdapter({ model }),
			});
			expect(() => orm.nql`${nqlRaw(body)}`.dump()).toThrow(
				new Error(bodyRefusal),
			);
		});
	}
}

it.each([
	[
		'a key that no table declares',
		false,
		'lookup | bind badges\n',
		'badge.*',
		'WITH badges AS (SELECT lookup.* FROM lookup) SELECT users.id AS root_id, badge.*, badge."userId" AS __dbsp_presence_badge FROM users LEFT JOIN badges AS badge ON users.id = badge."userId"',
		'WITH badges AS (SELECT lookup.* FROM lookup) SELECT users.id AS root_id, badges_lat_0.* FROM users LEFT JOIN LATERAL (SELECT badges_inner_0.*, badges_inner_0."userId" AS __dbsp_presence_badge FROM badges AS badges_inner_0 WHERE badges_inner_0."userId" = users.id) AS badges_lat_0 ON true',
	],
	[
		'the same, and one column selected',
		false,
		'lookup | bind badges\n',
		'badge.id',
		'WITH badges AS (SELECT lookup.* FROM lookup) SELECT users.id AS root_id, badge.id AS "badge.id", badge."userId" AS __dbsp_presence_badge FROM users LEFT JOIN badges AS badge ON users.id = badge."userId"',
		'WITH badges AS (SELECT lookup.* FROM lookup) SELECT users.id AS root_id, badges_lat_0.id AS "badge.id", badges_lat_0.__dbsp_presence_badge AS __dbsp_presence_badge FROM users LEFT JOIN LATERAL (SELECT badges_inner_0.id, badges_inner_0."userId" AS __dbsp_presence_badge FROM badges AS badges_inner_0 WHERE badges_inner_0."userId" = users.id) AS badges_lat_0 ON true',
	],
	[
		'a key that the table declares',
		true,
		'lookup | bind badges\n',
		'badge.id',
		'WITH badges AS (SELECT lookup.* FROM lookup) SELECT users.id AS root_id, badge.id AS "badge.id", badge.user_id AS __dbsp_presence_badge FROM users LEFT JOIN badges AS badge ON users.id = badge.user_id',
		'WITH badges AS (SELECT lookup.* FROM lookup) SELECT users.id AS root_id, badges_lat_0.id AS "badge.id", badges_lat_0.__dbsp_presence_badge AS __dbsp_presence_badge FROM users LEFT JOIN LATERAL (SELECT badges_inner_0.id, badges_inner_0.user_id AS __dbsp_presence_badge FROM badges AS badges_inner_0 WHERE badges_inner_0.user_id = users.id) AS badges_lat_0 ON true',
	],
	[
		'a declared table',
		true,
		'',
		'badge.id',
		'SELECT users.id AS root_id, badge.id AS "badge.id", badge.badge_key AS __dbsp_presence_badge FROM users LEFT JOIN badges AS badge ON users.id = badge.user_id',
		'SELECT users.id AS root_id, badges_lat_0.id AS "badge.id", badges_lat_0.__dbsp_presence_badge AS __dbsp_presence_badge FROM users LEFT JOIN LATERAL (SELECT badges_inner_0.id, badges_inner_0.badge_key AS __dbsp_presence_badge FROM badges AS badges_inner_0 WHERE badges_inner_0.user_id = users.id) AS badges_lat_0 ON true',
	],
] as const)(
	'marks an included row by a column that its source has: %s',
	(_, declared, bind, read, join, lateral) => {
		// `lookup | bind badges` returns every column of `lookup`, also those that
		// the model does not declare. Only a declared column has a known SQL name.
		const { model } = schema({
			users: { id: { type: 'integer', primaryKey: true } },
			lookup: {
				id: { type: 'integer', primaryKey: true },
				...(declared && { userId: 'integer' }),
			},
			badges: {
				badgeKey: { type: 'integer', primaryKey: true },
				id: 'integer',
				userId: ref('users', { as: 'user', inverse: 'badge', unique: true }),
			},
		});
		for (const [strategy, sql] of [
			['join', join],
			['lateral', lateral],
		] as const) {
			const hinted = hintedModel(strategy, model);
			const orm = createOrm({
				model: hinted,
				adapter: createPgCompileOnlyAdapter({
					model: hinted,
					dbCasing: 'snake_case',
				}),
			});
			expect(
				orm.nql`${nqlRaw(`${bind}users | select id as root_id, ${read}`)}`.dump()
					.sql,
			).toBe(sql);
		}
	},
);

it.each(['json_agg', 'cte'] as const)(
	'terminal flat refuses %s hint',
	(strategy) => {
		const model = new Proxy(db.model, {
			get(target, property) {
				if (property === 'getRelation')
					return (name: string) => {
						const r = target.getRelation(name);
						return r ? { ...r, includeStrategy: strategy } : r;
					};
				if (property === 'getRelationsFrom')
					return (name: string) =>
						target
							.getRelationsFrom(name)
							.map((r) => ({ ...r, includeStrategy: strategy }));
				const value = Reflect.get(target, property, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const orm = createOrm({
			model,
			adapter: createPgCompileOnlyAdapter({ model }),
		});
		const message = `Flat output for relation 'author' cannot use relation includeStrategy hint '${strategy}'. Use 'auto', 'join', or 'lateral'.`;
		for (const prefix of [
			'',
			"insert into users set id = 3, name = 'New' | select id | bind created\n",
		]) {
			expect(() =>
				orm.nql`${nqlRaw(`${prefix}posts | select id, author.name | flat`)}`.dump(),
			).toThrow(message);
		}
	},
);

it('keeps fluent recursive CTE include root rows unchanged', async () => {
	const db = schema({
		categories: {
			id: { type: 'integer', primaryKey: true },
			parent_id: ref('categories', {
				roles: { parent: 'parent', children: 'children' },
				nullable: true,
			}),
		},
	});
	const roots = [
		{ id: 1, parent_id: null },
		{ id: 2, parent_id: null },
	];
	const query = vi.fn(async () => ({
		rows: roots.map((row) => ({ ...row, children_json: [] })),
	}));
	const orm = createOrm({
		schema: db,
		adapter: createPgAdapter({ query } as unknown as Pool, { model: db.model }),
	});
	const read = orm.select('categories').include('children', {
		recursive: true,
		direction: 'descendants',
		omitSelf: true,
	});
	expect(
		read
			.plan()
			.decisions.filter((d) => d.type === 'include-strategy')
			.map((d) => d.choice),
	).toEqual(['cte']);
	expect(read.dump().sql).toBe(
		"SELECT categories.*, COALESCE((WITH RECURSIVE children_walk AS (SELECT __n.id AS id, __n.parent_id AS parent_id, 1 AS __depth, array_remove(ARRAY[categories.id, __n.id], NULL) AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.parent_id AS text) AS __parent_text FROM categories AS __n WHERE __n.parent_id = categories.id AND __n.id IS DISTINCT FROM categories.id AND __n.id IS NOT NULL UNION ALL SELECT __n.id AS id, __n.parent_id AS parent_id, children_walk.__depth + 1 AS __depth, children_walk.__visited || __n.id AS __visited, CAST(__n.id AS text) AS __node_text, CAST(__n.parent_id AS text) AS __parent_text FROM children_walk JOIN categories AS __n ON __n.parent_id = children_walk.id WHERE children_walk.__depth < 100 AND __n.id <> ALL (children_walk.__visited)) SELECT json_agg(json_build_object('id', children_walk.id, 'parent_id', children_walk.parent_id, '__dbsp_node', children_walk.__node_text, '__dbsp_parent', children_walk.__parent_text, '__dbsp_depth', children_walk.__depth) ORDER BY children_walk.__depth, children_walk.id) FROM children_walk), '[]'::json) AS children_json FROM categories",
	);
	expect(await read.execute()).toEqual(
		roots.map((row) => ({ ...row, children: [] })),
	);
	expect(query).toHaveBeenCalledTimes(1);
});

for (const strategy of ['join', 'lateral'] as const) {
	it(`nested aliases own their object keys with ${strategy}`, async () => {
		const base = schema({
			users: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			editors: { id: { type: 'integer', primaryKey: true }, name: 'string' },
			posts: {
				id: { type: 'integer', primaryKey: true },
				title: 'string',
				authorId: ref('users', { as: 'author' }),
				editorId: ref(strategy === 'join' ? 'users' : 'editors', {
					as: 'editor',
				}),
			},
		}).model;
		const model = hintedModel(strategy, base);
		const pool = {
			query: vi.fn(async () => ({
				rows: [
					{
						id: 1,
						'author.n': 'Ada',
						__dbsp_presence_author: 2,
						'editor.n': 'Grace',
						__dbsp_presence_editor: 3,
					},
				],
			})),
		} as unknown as Pool;
		const orm = createOrm({ model, adapter: createPgAdapter(pool, { model }) });
		const read = orm.nql`posts | select id, author.name as n, editor.name as n`;
		if (strategy === 'join')
			expect(read.dump().sql).toBe(
				'SELECT posts.id, author.name AS "author.n", author.id AS __dbsp_presence_author, editor.name AS "editor.n", editor.id AS __dbsp_presence_editor FROM posts JOIN users AS author ON posts."authorId" = author.id JOIN users AS editor ON posts."editorId" = editor.id',
			);
		else
			expect(read.dump().sql).toBe(
				'SELECT posts.id, users_lat_0.name AS "author.n", users_lat_0.__dbsp_presence_author AS __dbsp_presence_author, editors_lat_0.name AS "editor.n", editors_lat_0.__dbsp_presence_editor AS __dbsp_presence_editor FROM posts LEFT JOIN LATERAL (SELECT users_inner_0.name, users_inner_0.id AS __dbsp_presence_author FROM users AS users_inner_0 WHERE users_inner_0.id = posts."authorId") AS users_lat_0 ON true LEFT JOIN LATERAL (SELECT editors_inner_0.name, editors_inner_0.id AS __dbsp_presence_editor FROM editors AS editors_inner_0 WHERE editors_inner_0.id = posts."editorId") AS editors_lat_0 ON true',
			);
		expect(await read.all()).toEqual([
			{ id: 1, author: { n: 'Ada' }, editor: { n: 'Grace' } },
		]);
		expect(() =>
			orm.nql`posts | select id, author.name as n, editor.name as n | flat`.dump(),
		).toThrow(
			"Include payload '$' has conflicting public key 'n' (generated:author:name and generated:editor:name).",
		);
		const root = orm.nql`posts | select id, author.name as n, title as n`;
		expect(root.dump().sql).toContain('AS "author.n"');
		vi.mocked(pool.query).mockResolvedValueOnce({
			rows: [
				{ id: 1, n: 'Title', 'author.n': 'Ada', __dbsp_presence_author: 2 },
			],
		} as never);
		expect(await root.all()).toEqual([
			{ id: 1, n: 'Title', author: { n: 'Ada' } },
		]);
		expect(() =>
			orm.nql`posts | select id, author.name as n, title as n | flat`.dump(),
		).toThrow(
			"Include payload '$' has conflicting public key 'n' (column:title and generated:author:name).",
		);
		const alias = orm.nql`posts | select id, author.name as a`;
		expect(alias.dump().sql).toContain('AS "author.a"');
		vi.mocked(pool.query).mockResolvedValueOnce({
			rows: [{ id: 1, 'author.a': 'Ada', __dbsp_presence_author: 2 }],
		} as never);
		expect(await alias.all()).toEqual([{ id: 1, author: { a: 'Ada' } }]);
	});
}
