import {
	type AnyQueryBuilder,
	array,
	batchValues,
	cast,
	col,
	createOrm,
	eq,
	exprRef,
	fn,
	literal,
	ModelIRImpl,
	op,
	POSTGRESQL_CAPABILITIES,
	param,
	plan,
	ResultHydrator,
	ref,
	relationColumn,
	rowNumber,
	schema,
	star,
	unary,
} from '@dbsp/core';
import type { IncludeIntent, IncludePayloadShape } from '@dbsp/types';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
	createPgAdapter,
	createPgCompileOnlyAdapter,
} from '../pgsql-adapter.js';
import { unreadIncludes } from './helpers/unread-includes.js';

function payloadModel(toOne = false) {
	return schema({
		roots: { id: { type: 'integer', primaryKey: true } },
		authors: {
			id: { type: 'integer', primaryKey: true },
			rootId: ref('roots', { unique: toOne, inverse: 'authors' }),
			firstName: 'text',
			amount: { type: 'bigint', js: 'bigint' },
		},
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('authors', { unique: toOne, inverse: 'posts' }),
			firstName: 'text',
			amount: { type: 'bigint', js: 'bigint' },
		},
		comments: {
			id: { type: 'integer', primaryKey: true },
			postId: ref('posts', { unique: toOne, inverse: 'comments' }),
			firstName: 'text',
			amount: { type: 'bigint', js: 'bigint' },
		},
	}).model;
}
const model = payloadModel();

function compile(
	strategy: 'json_agg' | 'lateral' | 'join',
	casing: 'preserve' | 'snake_case',
	projection: readonly ReturnType<typeof relationColumn>[],
	include: IncludeIntent = {
		relation: 'authors',
		include: [{ relation: 'posts', include: [{ relation: 'comments' }] }],
	},
) {
	const model = payloadModel(strategy !== 'json_agg');
	const adapter = createPgCompileOnlyAdapter({ model, dbCasing: casing });
	const report = createOrm({ model, adapter })
		.select('roots')
		.withPlanOptions({ defaultIncludeStrategy: strategy })
		.include(include.relation, {
			...(include.include && {
				include: include.include.map((child) => ({
					relation: child.relation,
					...(child.include && {
						include: child.include.map((leaf) => ({ relation: leaf.relation })),
					}),
				})),
			}),
		})
		.columns([...projection])
		.plan();
	return { report, query: adapter.compile(report, { model }) };
}

for (const strategy of ['json_agg', 'lateral', 'join'] as const)
	for (const casing of ['preserve', 'snake_case'] as const) {
		describe(`${strategy} ${casing}`, () => {
			it('owns exact keys and aliased bigint reads at depths 1-3', () => {
				const projection = [
					'authors',
					'authors.posts',
					'authors.posts.comments',
				].flatMap((path) => [
					relationColumn(path, 'firstName', 'first_name'),
					relationColumn(path, 'amount', 'value'),
				]);
				const { report, query } = compile(strategy, casing, projection);
				const shapes = query.hydrationPlan?.includePayloads;
				expect(shapes).toHaveLength(1);
				const leaf = { first_name: 'C', value: 9007199254740993n };
				const post = {
					first_name: 'P',
					value: 9007199254740993n,
					comments: strategy === 'json_agg' ? [leaf] : leaf,
				};
				const author = {
					first_name: 'A',
					value: 9007199254740993n,
					posts: strategy === 'json_agg' ? [post] : post,
				};
				const rows: Record<string, unknown>[] = [{}];
				if (strategy === 'json_agg')
					rows[0]!.authors_json = [
						{
							first_name: 'A',
							value: '9007199254740993',
							posts: [
								{
									first_name: 'P',
									value: '9007199254740993',
									comments: [{ first_name: 'C', value: '9007199254740993' }],
								},
							],
						},
					];
				else {
					const populate = (shape: IncludePayloadShape, name: string): void => {
						if (shape.presence) rows[0]![shape.presence.outputLabel] = 1;
						for (const column of shape.columns)
							rows[0]![column.outputLabel] =
								column.publicKey === 'value' ? '9007199254740993' : name;
						for (const child of shape.children)
							populate(child, name === 'A' ? 'P' : 'C');
					};
					populate(shapes![0]!, 'A');
				}
				const hydrator = new ResultHydrator(model, 'roots');
				hydrator.hydrateJsonAggIncludes(rows, report, unreadIncludes(query));
				hydrator.hydrateJoinIncludes(rows, report, unreadIncludes(query));
				expect(rows).toEqual([
					{ authors: strategy === 'json_agg' ? [author] : author },
				]);
				expect(query.sql).not.toContain('_lat_0.*');
				expect(shapes![0]!.columns.map((column) => column.publicKey)).toEqual([
					'first_name',
					'value',
				]);
			});
			for (const path of ['authors', 'authors.posts']) {
				for (const [name, columns, key] of [
					[
						'two aliases',
						[
							relationColumn(path, 'firstName', 'x'),
							relationColumn(path, 'amount', 'x'),
						],
						'x',
					],
					[
						'alias vs declared',
						[
							relationColumn(path, 'firstName', 'amount'),
							relationColumn(path, 'amount', 'amount'),
						],
						'amount',
					],
					[
						'alias vs child',
						[
							relationColumn(
								path,
								'firstName',
								path === 'authors' ? 'posts' : 'comments',
							),
						],
						path === 'authors' ? 'posts' : 'comments',
					],
				] as const)
					it(`refuses ${name} at ${path}`, () => {
						expect(() => compile(strategy, casing, columns)).toThrow(
							`Include payload '${path}' has conflicting public key '${key}'`,
						);
					});
			}
			it('deduplicates an exact source/key request', () => {
				const col = relationColumn('authors', 'firstName', 'label');
				const { query } = compile(strategy, casing, [col, col], {
					relation: 'authors',
				});
				expect(query.hydrationPlan?.includePayloads?.[0]?.columns).toHaveLength(
					1,
				);
			});
		});
	}
it('refuses a wildcard include compiled without a model before SQL', () => {
	const report = plan(
		{ type: 'select', from: 'roots', include: [{ relation: 'authors' }] },
		model,
		{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
	);
	expect(() => createPgCompileOnlyAdapter().compile(report)).toThrow(
		new Error(
			'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
		),
	);
});
it('refuses a root scalar alias owned by an include', () => {
	const adapter = createPgCompileOnlyAdapter({ model });
	expect(() =>
		createOrm({ model, adapter })
			.select('roots')
			.columns([col('id', 'authors')])
			.include('authors')
			.dump(),
	).toThrow("Include payload '$' has conflicting public key 'authors'");
});

for (const casing of ['preserve', 'snake_case'] as const)
	for (const strategy of ['json_agg', 'lateral', 'join'] as const) {
		it(`emits exact aliased SQL for ${strategy} ${casing}`, () => {
			const { query } = compile(
				strategy,
				casing,
				[relationColumn('authors', 'firstName', 'first_name')],
				{ relation: 'authors' },
			);
			const field = casing === 'preserve' ? '"firstName"' : 'first_name';
			const fk = casing === 'preserve' ? '"rootId"' : 'root_id';
			const expected =
				strategy === 'json_agg'
					? `SELECT COALESCE((SELECT json_agg(jsonb_build_object('first_name', __t__.${field}) ORDER BY __t__.id ASC NULLS LAST) FROM authors AS __t__ WHERE __t__.${fk} = roots.id), '[]'::json) AS authors_json FROM roots`
					: strategy === 'lateral'
						? `SELECT authors_lat_0.${field} AS "authors.first_name", authors_lat_0.__dbsp_presence_authors AS __dbsp_presence_authors FROM roots LEFT JOIN LATERAL (SELECT authors_inner_0.${field}, authors_inner_0.id AS __dbsp_presence_authors FROM authors AS authors_inner_0 WHERE authors_inner_0.${fk} = roots.id) AS authors_lat_0 ON true`
						: `SELECT authors.${field} AS "authors.first_name", authors.id AS __dbsp_presence_authors FROM roots LEFT JOIN authors AS authors ON roots.id = authors.${fk}`;
			expect(query.sql).toBe(expected);
		});
	}
it('deduplicates a root scalar source/key request', () => {
	const adapter = createPgCompileOnlyAdapter({ model });
	const report = plan(
		{
			type: 'select',
			from: 'roots',
			select: {
				type: 'expressions',
				columns: [
					{ kind: 'columnAlias', column: 'id', alias: 'value' },
					{ kind: 'columnAlias', column: 'id', alias: 'value' },
				],
			},
		},
		model,
		{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
	);
	expect(adapter.compile(report, { model }).sql).toBe(
		'SELECT roots.id AS value FROM roots',
	);
});
it('refuses a root scalar alias owned by a generated JSON field', () => {
	const adapter = createPgCompileOnlyAdapter({ model });
	expect(() =>
		createOrm({ model, adapter })
			.select('roots')
			.columns([col('id', 'authors_json')])
			.include('authors')
			.dump(),
	).toThrow("Include payload '$' has conflicting public key 'authors_json'");
});

it('907 defers unnamed root keys and refuses a declared star conflict', () => {
	const base = schema({
		roots: { id: { type: 'integer', primaryKey: true }, now: 'text' },
		events: {
			id: { type: 'integer', primaryKey: true },
			rootId: ref('roots', { inverse: 'history' }),
		},
	}).model;
	const labelModel = new ModelIRImpl(
		new Map(base.tables),
		new Map(
			Array.from(base.relations, ([key, relation]) =>
				key === 'roots.history'
					? ['roots.now', { ...relation, name: 'now' }]
					: [key, relation],
			),
		),
	);
	const adapter = createPgCompileOnlyAdapter({ model: labelModel });
	const orm = createOrm({ model: labelModel, adapter });
	expect(
		orm
			.select('roots')
			.columns([fn('now')])
			.include('now')
			.dump().sql,
	).toMatch(/^SELECT now\(\), /);
	expect(() =>
		orm.select('roots').columns([star()]).include('now').dump(),
	).toThrow("Include payload '$' has conflicting public key 'now'");
	expect(() =>
		orm
			.select('roots')
			.columns([cast(exprRef('now'), 'text')])
			.include('now')
			.dump(),
	).toThrow("Include payload '$' has conflicting public key 'now'");
	expect(
		orm
			.select('roots')
			.columns([literal(1)])
			.include('now')
			.dump().sql,
	).toMatch(/^SELECT 1, /);
	const report = orm
		.select('roots')
		.columns([fn('now').as('ts')])
		.include('now')
		.plan();
	const query = adapter.compile(report, { model: labelModel });
	expect(query.sql).toContain('now() AS ts');
	const rows = [{ ts: 'timestamp', now_json: [{ id: 1, rootId: 2 }] }];
	new ResultHydrator(labelModel, 'roots').hydrateJsonAggIncludes(
		rows,
		report,
		query,
	);
	expect(rows).toEqual([{ ts: 'timestamp', now: [{ id: 1, rootId: 2 }] }]);
});

it('907 collapses exact aggregate requests and refuses different owners', () => {
	const model = payloadModel(true);
	const adapter = createPgCompileOnlyAdapter({ model });
	const orm = createOrm({ model, adapter });
	const query = orm
		.select('authors')
		.join('posts', { type: 'left' })
		.count('id', 'n')
		.count('id', 'n')
		.dump();
	expect(query.sql).toBe(
		'SELECT count(authors.id) AS n FROM authors LEFT JOIN posts AS posts ON authors.id = posts."authorId"',
	);
	expect(query.sql.match(/count\(/g)).toHaveLength(1);
	expect(query.sql).toContain('AS n');
	expect(() =>
		orm
			.select('authors')
			.join('posts', { type: 'left' })
			.count('id', 'n')
			.count('amount', 'n')
			.dump(),
	).toThrow("Include payload '$' has conflicting public key 'n'");
});

for (const strategy of ['json_agg', 'join'] as const)
	it(`907 stages every ${strategy} read before changing a row`, () => {
		const atomicModel = schema({
			roots: { id: { type: 'integer', primaryKey: true } },
			children: {
				id: { type: 'integer', primaryKey: true },
				rootId: ref('roots', {
					unique: strategy === 'join',
					inverse: 'children',
				}),
				good: { type: 'bigint', js: 'bigint' },
				bad: { type: 'bigint', js: 'number' },
			},
		}).model;
		const adapter = createPgCompileOnlyAdapter({ model: atomicModel });
		const report = createOrm({ model: atomicModel, adapter })
			.select('roots')
			.withPlanOptions({ defaultIncludeStrategy: strategy })
			.include('children')
			.columns([
				col('id', 'id'),
				...['id', 'rootId', 'good', 'bad'].map((name) =>
					relationColumn('children', name, name),
				),
			])
			.plan();
		const query = adapter.compile(report, { model: atomicModel });
		const rows =
			strategy === 'json_agg'
				? [
						{
							id: 1,
							children_json: [
								{ id: 2, rootId: 1, good: '1', bad: '9007199254740993' },
							],
						},
					]
				: [
						{
							id: 1,
							'children.id': 2,
							'children.rootId': 1,
							'children.good': '1',
							'children.bad': '9007199254740993',
						},
					];
		const before = structuredClone(rows);
		const hydrator = new ResultHydrator(atomicModel, 'roots');
		expect(() =>
			strategy === 'json_agg'
				? hydrator.hydrateJsonAggIncludes(rows, report, unreadIncludes(query))
				: hydrator.hydrateJoinIncludes(rows, report, unreadIncludes(query)),
		).toThrow(
			new RangeError(
				'Cannot convert PostgreSQL bigint column "children.bad" output key "bad" to number: outside Number.MAX_SAFE_INTEGER; use js:\'bigint\' or omit js.',
			),
		);
		expect(rows).toEqual(before);
	});

it('907k resolves window and NQL scalar function labels', () => {
	const model = payloadModel(true);
	const orm = createOrm({
		model,
		adapter: createPgCompileOnlyAdapter({ model }),
	});
	expect(
		orm
			.select('roots')
			.columns([rowNumber().orderBy('id').as('rn')])
			.include('authors')
			.dump().sql,
	).toBe(
		"SELECT row_number() OVER (ORDER BY roots.id ASC) AS rn, COALESCE((SELECT json_agg(jsonb_build_object('id', __t__.id, 'rootId', __t__.\"rootId\", 'firstName', __t__.\"firstName\", 'amount', CAST(__t__.amount AS text)) ORDER BY __t__.id ASC NULLS LAST) FROM authors AS __t__ WHERE __t__.\"rootId\" = roots.id), '[]'::json) AS authors_json FROM roots",
	);
	expect(orm.nql`roots | select now(), authors.*`.dump().sql).toContain(
		'now()',
	);
	const collisionModel = schema({
		roots: { id: { type: 'integer', primaryKey: true } },
		events: {
			id: { type: 'integer', primaryKey: true },
			rootId: ref('roots', { inverse: 'now', unique: true }),
		},
	}).model;
	const collisionOrm = createOrm({
		model: collisionModel,
		adapter: createPgCompileOnlyAdapter({ model: collisionModel }),
	});
	expect(collisionOrm.nql`roots | select now(), now.*`.dump().sql).toMatch(
		/^SELECT now\(\), /,
	);
});

it('907k diagnostics never expose bound values', () => {
	const orm = createOrm({
		model,
		adapter: createPgCompileOnlyAdapter({ model }),
	});
	const secret = 'sk_live_DO_NOT_LOG';
	const message = (run: () => unknown) => {
		try {
			run();
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error('Expected refusal');
	};
	const unlabeled = orm
		.select('roots')
		.columns([param(secret)])
		.include('authors')
		.dump().sql;
	expect(unlabeled).not.toContain(secret);
	expect(unlabeled).toMatch(/^SELECT \$1, /);
	const collision = message(() =>
		orm
			.select('roots')
			.columns([param(secret).as('authors')])
			.include('authors')
			.dump(),
	);
	expect(collision).toBe(
		"Include payload '$' has conflicting public key 'authors' (param:authors and relation:authors).",
	);
	expect(collision).not.toContain(secret);
});

it('907k normalizes aggregate source and output key', () => {
	const model = payloadModel(true);
	const orm = createOrm({
		model,
		adapter: createPgCompileOnlyAdapter({ model }),
	});
	const joined = () => orm.select('authors').join('posts', { type: 'left' });
	const functions = ['count', 'sum', 'avg', 'min', 'max'] as const;
	const aggregate = (
		q: AnyQueryBuilder,
		fn: (typeof functions)[number],
		field: string,
		as?: string,
	) => (fn === 'count' ? q.count(field, as) : q[fn](field, as));
	for (const fn of functions) {
		const query = aggregate(aggregate(joined(), fn, 'id'), fn, 'id', fn).dump();
		expect(query.sql).toBe(
			`SELECT ${fn}(authors.id) AS ${fn} FROM authors LEFT JOIN posts AS posts ON authors.id = posts."authorId"`,
		);
		expect(() =>
			aggregate(aggregate(joined(), fn, 'id'), fn, 'amount', fn).dump(),
		).toThrow(
			`Include payload '$' has conflicting public key '${fn}' (aggregate:${fn} and aggregate:${fn}).`,
		);
	}
});

describe('returned-name collisions of nameless projections (#1075)', () => {
	const db = schema({
		posts: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			title: 'text',
			score: 'integer',
			meta: 'jsonb',
		},
	});
	const query = vi.fn();
	const pool = { query, connect: vi.fn() } as unknown as Pool;
	const o = createOrm({
		schema: db,
		adapter: createPgAdapter(pool, { model: db.model }),
	});
	const refuseResult = async (
		execute: () => Promise<unknown>,
		names: readonly string[],
		key: string,
	) => {
		const submissions = query.mock.calls.length;
		query.mockResolvedValueOnce({
			rows: [],
			rowCount: 0,
			fields: names.map((name) => ({ name })),
		});
		await expect(execute()).rejects.toThrow(
			`PostgreSQL statement executed, but its result projection cannot be decoded: duplicate public key ${JSON.stringify(key)}`,
		);
		expect(query.mock.calls.length).toBe(submissions + 1);
		expect(query.mock.lastCall?.[0]).toMatchObject({ rowMode: 'array' });
	};
	const nql = (source: string) =>
		o.nql(
			Object.assign([source], {
				raw: [source],
			}) as unknown as TemplateStringsArray,
		);

	it('refuses two unaliased literals after inspecting the description', async () => {
		const read = o.select('posts').columns(['id', literal(1), literal(2)]);
		expect(read.dump().sql).toBe('SELECT posts.id, 1, 2 FROM posts');
		await refuseResult(
			() => read.all(),
			['id', '?column?', '?column?'],
			'?column?',
		);
	});
	it('refuses an unaliased literal beside a competing public alias', async () => {
		await refuseResult(
			() =>
				o
					.select('posts')
					.columns(['id', literal(1), literal('a').as('?column?')])
					.all(),
			['id', '?column?', '?column?'],
			'?column?',
		);
	});
	it.each([
		[
			'nql arithmetic',
			() => nql('posts | select id, score + 1, score * 2').all(),
			'?column?',
		],
		[
			'nql jsonExtract',
			() => nql("posts | select id, meta->'a', meta->'b'").all(),
			'?column?',
		],
		[
			'nql jsonPathExtract',
			() =>
				nql(
					"posts | select id, json_path(meta, 'a'), json_path_text(meta, 'b')",
				).all(),
			'?column?',
		],
		['nql literals', () => nql('posts | select id, 1, 2').all(), '?column?'],
		[
			'params',
			() =>
				o
					.select('posts')
					.columns(['id', param(1), param(2)])
					.all(),
			'?column?',
		],
		[
			'op and unary',
			() =>
				o
					.select('posts')
					.columns([
						'id',
						op('+', exprRef('score'), literal(1)),
						unary('-', exprRef('score')),
					])
					.all(),
			'?column?',
		],
		[
			'unary NOT and a boolean literal',
			() =>
				o
					.select('posts')
					.columns([
						'id',
						unary('NOT', op('=', exprRef('score'), literal(1))),
						literal(true),
					])
					.all(),
			'?column?',
		],
		[
			'arrays',
			() =>
				o
					.select('posts')
					.columns(['id', array(literal(1)), array(literal(2))])
					.all(),
			'array',
		],
	] as const)(
		'refuses nameless projections PostgreSQL names alike: %s',
		async (_name, run, name) => {
			await refuseResult(run, ['id', name, name], name);
		},
	);
	it('compares public keys after physical naming', async () => {
		const cased = schema({
			posts: { id: { type: 'integer', primaryKey: true }, Array: 'text' },
		});
		const c = createOrm({
			schema: cased,
			adapter: createPgAdapter(pool, {
				model: cased.model,
				dbCasing: 'snake_case',
			}),
		});
		query.mockResolvedValueOnce({
			rows: [['root', [1]]],
			rowCount: 1,
			fields: [{ name: 'array' }, { name: 'array' }],
		});
		await expect(
			c
				.select('posts')
				.columns(['Array', array(literal(1))])
				.all(),
		).resolves.toEqual([{ Array: 'root', array: [1] }]);
	});
	it("accepts PostgreSQL's labels for casts without predicting them", async () => {
		await refuseResult(
			() =>
				o
					.select('posts')
					.columns([cast(array(literal(1)), 'integer[]'), array(literal(2))])
					.all(),
			['array', 'array'],
			'array',
		);
		const cased = schema({
			posts: {
				id: { type: 'integer', primaryKey: true },
				Lower: 'text',
				title: 'text',
			},
		});
		const c = createOrm({
			schema: cased,
			adapter: createPgAdapter(pool, {
				model: cased.model,
				dbCasing: 'snake_case',
			}),
		});
		query.mockResolvedValueOnce({
			rows: [['root', 'text']],
			rowCount: 1,
			fields: [{ name: 'lower' }, { name: 'lower' }],
		});
		await expect(
			c
				.select('posts')
				.columns(['Lower', cast(fn('lower', exprRef('title')), 'text')])
				.all(),
		).resolves.toEqual([{ Lower: 'root', lower: 'text' }]);
	});
	it("keeps today's check over a query-local source", () => {
		const local = schema({
			categories: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			walk: { id: { type: 'integer', primaryKey: true }, array: 'text' },
		});
		const l = createOrm({
			schema: local,
			adapter: createPgCompileOnlyAdapter({ model: local.model }),
		});
		expect(
			l
				.recursive('walk', {
					base: l.select('categories'),
					step: l.select('walk'),
					unionAll: false,
				})
				.columns(['*', array(literal(2))])
				.dump().sql,
		).toBe(
			'WITH RECURSIVE walk AS (SELECT categories.* FROM categories UNION SELECT walk.* FROM walk) SELECT walk.*, ARRAY[2] FROM walk',
		);
	});
	it('keeps a join to a query-local CTE on the carve-out', () => {
		expect(
			o
				.withCte('walk')
				.fromUnnest({ id: [1] }, { id: 'int4' })
				.query(
					o
						.select('posts')
						.join('walk', {
							as: 'w',
							on: eq('posts.id', exprRef('w.id')),
						})
						.columns(['id', literal(1), literal(2)]),
				)
				.dump().sql,
		).toBe(
			'WITH walk AS (SELECT t.id AS id FROM (SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id) AS t) SELECT posts.id, 1, 2 FROM posts JOIN walk AS w ON posts.id = w.id',
		);
	});
	it('keeps a batchValues source, at the root or joined, on the carve-out', () => {
		const batch = () =>
			batchValues([[1], ['x']], ['id', 'array'], ['int4', 'text']);
		const unnest =
			'(SELECT pg_catalog.unnest(CAST($1 AS int4[])) AS id, pg_catalog.unnest(CAST($2 AS text[])) AS "array") AS batch';
		expect(
			o
				.from(batch())
				.columns(['*', array(literal(2))])
				.dump().sql,
		).toBe(`SELECT batch.*, ARRAY[2] FROM ${unnest}`);
		expect(
			o
				.from(batch())
				.columns(['id', literal(1), literal(2)])
				.dump().sql,
		).toBe(`SELECT batch.id, 1, 2 FROM ${unnest}`);
		expect(
			o
				.select('posts')
				.join(batch(), { on: eq('posts.id', exprRef('batch.id')) })
				.columns(['id', literal(1), literal(2)])
				.dump().sql,
		).toBe(
			`SELECT posts.id, 1, 2 FROM posts JOIN ${unnest} ON posts.id = batch.id`,
		);
	});
	it('checks the server description of a set operation and the outer recursive query', async () => {
		const named = o
			.select('posts')
			.columns(['id', literal(3).as('low'), literal(4).as('high')]);
		const nameless = () =>
			o.select('posts').columns(['id', literal(1), literal(2)]);
		expect(named.unionAll(nameless()).dump().sql).toBe(
			'SELECT posts.id, 3 AS low, 4 AS high FROM posts UNION ALL SELECT posts.id, 1, 2 FROM posts',
		);
		await refuseResult(
			() => nameless().unionAll(named).all(),
			['id', '?column?', '?column?'],
			'?column?',
		);
		await refuseResult(
			() =>
				nameless()
					.union(named)
					.union(
						o
							.select('posts')
							.columns(['id', literal(5).as('low'), literal(6).as('high')]),
					)
					.all(),
			['id', '?column?', '?column?'],
			'?column?',
		);
		expect(
			o
				.recursive('walk', {
					base: nameless(),
					step: o
						.select('posts')
						.columns(['id', literal(3).as('a'), literal(4).as('b')]),
					unionAll: false,
				})
				.columns(['id'])
				.dump().sql,
		).toBe(
			'WITH RECURSIVE walk AS (SELECT posts.id, 1, 2 FROM posts UNION SELECT posts.id, 3 AS a, 4 AS b FROM posts) SELECT walk.id FROM walk',
		);
		expect(
			o
				.recursive('walk', {
					base: named,
					step: nameless(),
					unionAll: false,
				})
				.columns(['id'])
				.dump().sql,
		).toBe(
			'WITH RECURSIVE walk AS (SELECT posts.id, 3 AS low, 4 AS high FROM posts UNION SELECT posts.id, 1, 2 FROM posts) SELECT walk.id FROM walk',
		);
		expect(
			nql(
				'posts | select id, 3 as low, 4 as high | union (posts | select id, 1, 2 | union (posts | select id, 5 as low, 6 as high))',
			).dump().sql,
		).toBe(
			'SELECT posts.id, 3 AS low, 4 AS high FROM posts UNION (SELECT posts.id, 1, 2 FROM posts UNION SELECT posts.id, 5 AS low, 6 AS high FROM posts)',
		);
	});
	it('checks the returned fields of an NQL program with a binding', async () => {
		await refuseResult(
			() =>
				nql(
					'posts | select id | bind sel\nposts | where id in (sel) | select id, 1, 2',
				).all(),
			['id', '?column?', '?column?'],
			'?column?',
		);
		expect(
			nql(
				'posts | select id | bind sel\nposts | where id in (sel) | select id, 1 as a, 2 as b',
			).dump().sql,
		).toBe(
			'WITH sel AS (SELECT posts.id FROM posts) SELECT posts.id, 1 AS a, 2 AS b FROM posts WHERE posts.id = ANY (SELECT sel_subq_0.id FROM sel AS sel_subq_0)',
		);
	});
	it('keeps a CTE body and a mutation source out of the check', () => {
		expect(
			nql('with x as (posts | select id, 1, 2) x | select id').dump().sql,
		).toBe('WITH x AS (SELECT posts.id, 1, 2 FROM posts) SELECT x.id FROM x');
		const withThings = schema({
			posts: { id: { type: 'integer', primaryKey: true }, title: 'text' },
			things: { id: { type: 'integer', primaryKey: true } },
		});
		expect(
			createPgCompileOnlyAdapter({ model: withThings.model }).compileInsertFrom(
				{
					type: 'insert_from',
					table: 'things',
					source: 'ids',
					sourceQuery: {
						type: 'select',
						from: 'posts',
						select: {
							type: 'expressions',
							columns: [
								{ kind: 'column', column: 'id' },
								{ kind: 'literal', value: 1 },
								{ kind: 'literal', value: 2 },
							],
						},
					},
					columns: ['id'],
				},
			).sql,
		).toBe(
			'WITH __dbsp_write_source_1 AS (SELECT posts.id, 1, 2 FROM posts) INSERT INTO things (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
		);
	});
	it('checks the outer returned fields whether or not a visible CTE is read', async () => {
		await refuseResult(
			() =>
				o
					.withCte('unused')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query(o.select('posts').columns(['id', literal(1), literal(2)]))
					.all(),
			['id', '?column?', '?column?'],
			'?column?',
		);
	});
	it('keeps one nameless projection, a cast of a constant beside it and identical expressions', () => {
		const sql = (
			cols: Parameters<typeof o.select>[0] extends never ? never : unknown[],
		) =>
			o
				.select('posts')
				.columns(cols as never)
				.dump().sql;
		expect(sql(['id', literal(1)])).toBe('SELECT posts.id, 1 FROM posts');
		expect(sql([cast(literal(1), 'integer')])).toBe(
			'SELECT CAST(1 AS integer) FROM posts',
		);
		expect(sql(['id', cast(literal(1), 'integer'), literal(2)])).toBe(
			'SELECT posts.id, CAST(1 AS integer), 2 FROM posts',
		);
		expect(sql(['id', literal(1), literal(1)])).toBe(
			'SELECT posts.id, 1 FROM posts',
		);
	});
});

describe('characterisation: include payloads over a CTE named like their target (#1237)', () => {
	const db = schema({
		authors: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			lower: { type: 'bigint', js: 'bigint' },
		},
		articles: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			authorId: ref('authors', { as: 'author' }),
		},
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter(),
	});
	it("refuses a body's unaliased expression in a star payload", () => {
		expect(() =>
			orm.nql`with authors as (authors | select id, lower(name))
articles | select title, author.*`.dump(),
		).toThrow(/cannot enumerate an unnamed expression/);
	});

	it("refuses a body's unaliased expression by its guessed name", () => {
		expect(() =>
			orm.nql`with authors as (authors | select id, lower(name))
articles | select title, author.lower`.dump(),
		).toThrow(
			"Relation 'author' target 'authors' resolves to the CTE 'authors', which does not project 'lower' (selected column). Available: id",
		);
	});
});

describe('the text that carries a value of an included row', () => {
	const db = schema({
		shops: { id: { type: 'integer', primaryKey: true } },
		sales: {
			id: { type: 'integer', primaryKey: true },
			shopId: ref('shops', { inverse: 'sales' }),
			note: { type: 'string', dbType: 'text[]' },
		},
	});
	const read = (cell: unknown) => {
		const query = vi.fn().mockResolvedValue({
			rows: [[1, [{ note: cell }]]],
			rowCount: 1,
			fields: [{ name: 'id' }, { name: 'sales_json' }],
		});
		const pool = { query, connect: vi.fn() } as unknown as Pool;
		return createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { model: db.model }),
		})
			.select('shops')
			.include('sales', { select: { type: 'fields', fields: ['note'] } })
			.all();
	};
	it.each([
		['(1009,)', null],
		['(25,"")', ''],
		['(25,plain)', 'plain'],
		['(25,"a ""b"" \\\\ (c), d")', 'a "b" \\ (c), d'],
		['(25,"(1082,2026-01-02)")', '(1082,2026-01-02)'],
	])('reads %s', async (cell, note) => {
		expect(await read(cell)).toEqual([{ id: 1, sales: [{ note }] }]);
	});
	it.each([
		'secret',
		'(secret,x)',
		'(25,secret',
		'(25,se,cret)',
		'(25,"secret)',
		'(25,"se"cret")',
		'(25,"secret\\")',
		7,
		null,
	])('refuses %s and names the column without its content', async (cell) => {
		await expect(read(cell)).rejects.toMatchObject({
			message:
				"PostgreSQL statement executed, but Include 'sales' returned column 'note' in an unexpected form.",
			statementExecuted: true,
		});
	});
	it('leaves a text that looks like a typed value', async () => {
		const db = schema({
			shops: { id: { type: 'integer', primaryKey: true } },
			sales: {
				id: { type: 'integer', primaryKey: true },
				shopId: ref('shops', { inverse: 'sales' }),
				label: 'text',
				note: { type: 'string', dbType: 'text[]' },
			},
		});
		const query = vi.fn().mockResolvedValue({
			rows: [[1, [{ label: '(1082,2026-01-02)', note: '(1009,{plain})' }]]],
			rowCount: 1,
			fields: [{ name: 'id' }, { name: 'sales_json' }],
		});
		const pool = { query, connect: vi.fn() } as unknown as Pool;
		const rows = await createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { model: db.model }),
		})
			.select('shops')
			.include('sales', {
				select: { type: 'fields', fields: ['label', 'note'] },
			})
			.all();
		expect(rows).toEqual([
			{ id: 1, sales: [{ label: '(1082,2026-01-02)', note: ['plain'] }] },
		]);
	});
	it('names the whole path of a nested include', async () => {
		const nested = schema({
			regions: { id: { type: 'integer', primaryKey: true } },
			shops: {
				id: { type: 'integer', primaryKey: true },
				regionId: ref('regions', { inverse: 'shops' }),
			},
			sales: {
				id: { type: 'integer', primaryKey: true },
				shopId: ref('shops', { inverse: 'sales' }),
				note: { type: 'string', dbType: 'text[]' },
			},
		});
		const query = vi.fn().mockResolvedValue({
			rows: [
				[1, [{ id: 1, regionId: 1, sales: [{ id: 1, shopId: 1, note: 'x' }] }]],
			],
			rowCount: 1,
			fields: [{ name: 'id' }, { name: 'shops_json' }],
		});
		const pool = { query, connect: vi.fn() } as unknown as Pool;
		await expect(
			createOrm({
				schema: nested,
				adapter: createPgAdapter(pool, { model: nested.model }),
			})
				.select('regions')
				.include('shops')
				.include('shops.sales')
				.all(),
		).rejects.toMatchObject({
			message:
				"PostgreSQL statement executed, but Include 'shops.sales' returned column 'note' in an unexpected form.",
		});
	});
});
