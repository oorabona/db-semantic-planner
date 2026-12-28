import {
	booleanSearch,
	boost,
	cosineDistance,
	createPgAdapter,
	innerProduct,
	l2Distance,
	parse,
	rawDistance,
	score,
} from '@dbsp/adapter-pgsql';
import {
	type AnyQueryBuilder,
	createOrm,
	type ExpressionRef,
	eq,
	exprRef,
	fn,
	fullTextSearch,
	literal,
	op,
	param,
	ref,
	schema,
	textScore,
	type WhereIntent,
} from '@dbsp/core';
import { compile as compileNql } from '@dbsp/nql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeTestDb, getTestAdapter, getTestPool } from './testkit/db.js';
import {
	createExtensionFeatureIndexes,
	createExtensionFeatureSchema,
	dropExtensionFeatureSchema,
	type ExtensionFeatureCapabilities,
} from './testkit/extension-features.ddl.js';
import { extensionFeaturesModel } from './testkit/extension-features.model.js';
import {
	documentTitles,
	seedExtensionFeatureData,
	vectorLabels,
} from './testkit/extension-features.seed.js';

const SCHEMA = 'extension_features_e2e';
const searchedSchema = schema({
	vectors: { id: ref('documents', { as: 'document' }), label: 'text' },
	documents: {
		id: { type: 'integer', primaryKey: true },
		title: 'text',
		body: 'text',
	},
});
// A plain number[]: the helpers bind it as pgvector's text form (#1120).
const QUERY_VECTOR = [1, 0, 0];

type VectorRow = {
	label: string;
	score?: number | string;
	distance?: number | string;
};

type DocumentRow = {
	title: string;
	score?: number | string;
	rank?: number | string;
};

function asNumber(value: number | string | undefined): number {
	expect(value).not.toBeUndefined();
	const numeric = Number(value);
	expect(Number.isFinite(numeric)).toBe(true);
	return numeric;
}

function valuesStrictlyDesc(values: number[]): boolean {
	for (let i = 1; i < values.length; i++) {
		if (values[i]! >= values[i - 1]!) return false;
	}
	return true;
}

function valuesNonIncreasing(values: number[]): boolean {
	for (let i = 1; i < values.length; i++) {
		if (values[i]! > values[i - 1]!) return false;
	}
	return true;
}

function valuesNonDecreasing(values: number[]): boolean {
	for (let i = 1; i < values.length; i++) {
		if (values[i]! < values[i - 1]!) return false;
	}
	return true;
}

function requireVector(
	capabilities: ExtensionFeatureCapabilities | undefined,
): void {
	if (!capabilities?.vector) {
		throw new Error(
			`pgvector extension is not available: ${capabilities?.vectorError ?? 'CREATE EXTENSION vector did not succeed'}`,
		);
	}
}

function requirePgSearch(
	capabilities: ExtensionFeatureCapabilities | undefined,
): void {
	if (!capabilities?.pgSearch) {
		throw new Error(
			`ParadeDB pg_search extension is not available: ${capabilities?.pgSearchError ?? 'CREATE EXTENSION pg_search did not succeed'}`,
		);
	}
}

function nativeSearchVector() {
	return op(
		'||',
		fn('to_tsvector', literal('english'), exprRef('title')),
		fn('to_tsvector', literal('english'), exprRef('body')),
	);
}

function nativeSearchQuery(query: string) {
	return fn('plainto_tsquery', literal('english'), param(query));
}

function asWhereExpression(expr: ExpressionRef): WhereIntent {
	return { kind: 'expression', expr: expr.intent } as WhereIntent;
}

function boostedSearchExpression(
	table: string,
	query: string,
	fieldBoosts: Record<string, number>,
): ExpressionRef {
	const queryParam = param(query);
	return op(
		'@@@',
		exprRef(table),
		booleanSearch(
			Object.entries(fieldBoosts).map(([field, weight]) =>
				boost(weight, parse(field, queryParam)),
			),
		),
	);
}

describe('extension feature real-DB e2e', () => {
	let capabilities: ExtensionFeatureCapabilities | undefined;

	beforeAll(async () => {
		await dropExtensionFeatureSchema(SCHEMA);
		capabilities = await createExtensionFeatureSchema(SCHEMA);
		await seedExtensionFeatureData(SCHEMA, capabilities);
		await createExtensionFeatureIndexes(SCHEMA, capabilities);
	});

	afterAll(async () => {
		await dropExtensionFeatureSchema(SCHEMA);
		await closeTestDb();
	});

	describe('pgvector distances', () => {
		it('orders nearest neighbours by cosine similarity and raw cosine distance', async () => {
			requireVector(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });

			const cosineRows = (await orm
				.withSchema(SCHEMA)
				.select('vectors')
				.columns([
					'label',
					cosineDistance('embedding', QUERY_VECTOR).as('score'),
				])
				.orderBy(cosineDistance('embedding', QUERY_VECTOR), 'desc')
				.all()) as VectorRow[];

			expect(cosineRows.map((row) => row.label)).toEqual(
				vectorLabels.cosineOrder,
			);
			expect(
				valuesNonIncreasing(cosineRows.map((row) => asNumber(row.score))),
			).toBe(true);

			const rawRows = (await orm
				.withSchema(SCHEMA)
				.select('vectors')
				.columns([
					'label',
					rawDistance('embedding', QUERY_VECTOR).as('distance'),
				])
				.orderBy(rawDistance('embedding', QUERY_VECTOR), 'asc')
				.all()) as VectorRow[];

			expect(rawRows.map((row) => row.label)).toEqual(vectorLabels.cosineOrder);
			expect(rawRows[0]?.label).toBe('unit_x');
			expect(asNumber(rawRows[0]?.distance)).toBeCloseTo(0, 6);
			expect(asNumber(rawRows.at(-1)?.distance)).toBeGreaterThan(1);
		});

		it('orders nearest neighbours by L2 distance', async () => {
			requireVector(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('vectors')
				.columns([
					'label',
					l2Distance('embedding', QUERY_VECTOR).as('distance'),
				])
				.orderBy(l2Distance('embedding', QUERY_VECTOR), 'asc')
				.all()) as VectorRow[];

			expect(rows.map((row) => row.label)).toEqual(vectorLabels.l2Order);
			expect(asNumber(rows[0]?.distance)).toBeCloseTo(0, 6);
			expect(asNumber(rows.at(-1)?.distance)).toBeGreaterThan(9);
		});

		it('orders nearest neighbours by inner product distance', async () => {
			requireVector(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('vectors')
				.columns([
					'label',
					innerProduct('embedding', QUERY_VECTOR).as('distance'),
				])
				.orderBy(innerProduct('embedding', QUERY_VECTOR), 'asc')
				.all()) as VectorRow[];

			expect(rows.map((row) => row.label)).toEqual(
				vectorLabels.innerProductOrder,
			);
			expect(asNumber(rows[0]?.distance)).toBeLessThan(
				asNumber(rows[1]?.distance),
			);
			expect(asNumber(rows.at(-1)?.distance)).toBeGreaterThan(0);
		});
	});

	describe('hnsw vector index', () => {
		it('runs an hnsw-backed distance-ordered query with the same nearest-neighbour order', async () => {
			requireVector(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('vectors')
				.columns([
					'label',
					rawDistance('embedding', QUERY_VECTOR).as('distance'),
				])
				.orderBy(rawDistance('embedding', QUERY_VECTOR), 'asc')
				.limit(3)
				.all()) as VectorRow[];

			expect(rows.map((row) => row.label)).toEqual(
				vectorLabels.cosineOrder.slice(0, 3),
			);
			const distances = rows.map((row) => asNumber(row.distance));
			expect(valuesNonDecreasing(distances)).toBe(true);
			expect(distances[0]!).toBeCloseTo(0, 6);
		});
		it('AC-BE / vector: an inlined vector orders as the bound one (#1082)', async () => {
			requireVector(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('vectors')
				.columns([
					'label',
					cosineDistance('embedding', literal('[1,0,0]')).as('score'),
				])
				.orderBy(cosineDistance('embedding', literal('[1,0,0]')), 'desc')
				.all()) as VectorRow[];

			expect(rows.map((row) => row.label)).toEqual(vectorLabels.cosineOrder);
		});
	});

	describe('ParadeDB BM25', () => {
		it('applies a whole-row search filter on each physical NQL write source', async () => {
			requirePgSearch(capabilities);
			const pool = await getTestPool();
			const client = await pool.connect();
			try {
				await client.query(`
					CREATE TEMP TABLE seed (id int4 PRIMARY KEY, score int4);
					CREATE TEMP TABLE source_rows (id int4 PRIMARY KEY, score int4, extra text);
					CREATE TEMP TABLE mid (id int4 PRIMARY KEY, score int4);
					CREATE TEMP TABLE sink (id int4 PRIMARY KEY, score int4);
					INSERT INTO seed VALUES (1, 0), (2, 0), (3, 0);
					INSERT INTO source_rows VALUES (1, 0, 'keep'), (2, 0, 'drop'), (3, 0, 'keep'), (4, 0, 'keep');
					CREATE INDEX ON source_rows USING bm25 (id, extra) WITH (key_field = 'id');
				`);
				const fields = {
					id: { type: 'integer', primaryKey: true },
					score: 'integer',
				} as const;
				const defaultFilters = {
					sourceRows: asWhereExpression(
						boostedSearchExpression('sourceRows', 'keep', { extra: 1 }),
					),
				};
				const definition = schema(
					{
						seed: fields,
						sourceRows: { ...fields, extra: 'text' },
						mid: fields,
						sink: fields,
					},
					undefined,
					{ defaultFilters },
				);
				const { model } = definition;
				const adapter = createPgAdapter(client, {
					dbCasing: 'snake_case',
					borrowedClient: true,
				});
				const orm = createOrm({ schema: definition, adapter });
				const stored = async (target: 'mid' | 'sink') =>
					(await client.query(`SELECT id, score FROM ${target} ORDER BY id`))
						.rows;
				const kept = [
					{ id: 1, score: 0 },
					{ id: 3, score: 0 },
				];

				const direct = orm.nql`upsert into sink on id from sourceRows where id < ${4} | select id, score`;
				const dump = direct.dump();
				expect(dump).toMatchObject({
					sql: "INSERT INTO sink (id, score) SELECT source_rows.id AS id, source_rows.score AS score FROM source_rows WHERE source_rows.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'extra', query_string => $1))]) AND source_rows.id < $2 ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING sink.id AS id, sink.score AS score",
					params: ['keep', 4],
				});
				await direct.run();
				expect(await stored('sink')).toStrictEqual(kept);
				await client.query('TRUNCATE sink');

				const bundle = compileNql(
					`seed | where id > 0 | select id, score | bind seed_rows
upsert into mid on id from sourceRows where id in (seed_rows | select id) | select id, score | bind written
upsert into sink on id from sourceRows where id in (seed_rows | where id < 9 | select id) | select id, score`,
					model,
				);
				if (!bundle.success || !bundle.ast)
					throw new Error(JSON.stringify(bundle.errors));
				const compiled = adapter.compile(bundle.ast, { model, defaultFilters });
				expect({
					sql: compiled.sql,
					params: compiled.parameters,
				}).toStrictEqual({
					sql: "WITH seed_rows AS (SELECT seed.id, seed.score FROM seed WHERE seed.id > $1), written AS (INSERT INTO mid (id, score) SELECT source_rows.id AS id, source_rows.score AS score FROM source_rows WHERE source_rows.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'extra', query_string => $2))]) AND source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0) ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING mid.id AS id, mid.score AS score) INSERT INTO sink (id, score) SELECT source_rows.id AS id, source_rows.score AS score FROM source_rows WHERE source_rows.* @@@ paradedb.boolean(should => ARRAY[paradedb.boost(1, paradedb.parse(field => 'extra', query_string => $3))]) AND source_rows.id = ANY (SELECT seed_rows_subq_0.id FROM seed_rows AS seed_rows_subq_0 WHERE seed_rows_subq_0.id < $4) ON CONFLICT (id) DO UPDATE SET score = excluded.score RETURNING sink.id AS id, sink.score AS score",
					params: [0, 'keep', 'keep', 9],
				});
				await client.query(compiled.sql, [...compiled.parameters]);
				expect(await stored('mid')).toStrictEqual(kept);
				expect(await stored('sink')).toStrictEqual(kept);

				await client.query('TRUNCATE sink');
				const program = orm.nql`seed | where id > ${0} | select id, score | bind seed_rows
upsert into sink on id from sourceRows where id in (seed_rows | where id < ${9} | select id) | select id, score`;
				const rows = await program.all();
				expect(rows).toHaveLength(2);
				expect(rows).toEqual(expect.arrayContaining(kept));
				expect(await stored('sink')).toStrictEqual(kept);
			} finally {
				try {
					await client.query(
						'DROP TABLE IF EXISTS pg_temp.sink, pg_temp.mid, pg_temp.source_rows, pg_temp.seed',
					);
				} finally {
					client.release();
				}
			}
		});

		it('ranks BM25 search results by term frequency and exposes relative scores', async () => {
			requirePgSearch(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('documents')
				.columns(['title', score('id').as('score')])
				.where(
					asWhereExpression(
						boostedSearchExpression('documents', 'semantic', {
							title: 1,
							body: 1,
						}),
					),
				)
				.orderBy(score('id'), 'desc')
				.all()) as DocumentRow[];

			expect(rows.map((row) => row.title)).toEqual(documentTitles.bm25Order);
			const scores = rows.map((row) => asNumber(row.score));
			expect(valuesStrictlyDesc(scores)).toBe(true);
			expect(scores[0]!).toBeGreaterThan(scores[2]!);
		});

		it('combines parse, boost, and booleanSearch so boosted title matches outrank body-only frequency', async () => {
			requirePgSearch(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });
			const boostedQuery = booleanSearch([
				boost(10, parse('title', 'turbo')),
				boost(1, parse('body', 'planner')),
			]);

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('documents')
				.columns(['title', score('id').as('score')])
				.where(asWhereExpression(op('@@@', exprRef('documents'), boostedQuery)))
				.orderBy(score('id'), 'desc')
				.all()) as DocumentRow[];

			expect(rows.map((row) => row.title)).toEqual(
				documentTitles.boostedBooleanOrder,
			);
			const scores = rows.map((row) => asNumber(row.score));
			expect(scores[0]!).toBeGreaterThan(scores[1]!);
		});

		it('AC-BE / parse: an inlined query returns the rows of the bound form (#1082)', async () => {
			requirePgSearch(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });
			const titles = async (query: unknown) =>
				(
					(await orm
						.withSchema(SCHEMA)
						.select('documents')
						.columns(['title'])
						.where(
							asWhereExpression(
								op('@@@', exprRef('documents'), parse('title', query)),
							),
						)
						.orderBy('title', 'asc')
						.all()) as DocumentRow[]
				).map((row) => row.title);

			const bound = await titles('turbo');
			expect(bound.length).toBeGreaterThan(0);
			expect(await titles(literal('turbo'))).toEqual(bound);
		});

		it('searches the whole row of the table read and of a joined one, by its name (#1729)', async () => {
			requirePgSearch(capabilities);
			requireVector(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ schema: searchedSchema, adapter }).withSchema(
				SCHEMA,
			);
			const turbo = booleanSearch([boost(3, parse('title', 'turbo'))]);
			const ids = async (query: AnyQueryBuilder<{ id: number | string }>) =>
				(await query.all()).map((row) => row.id);
			const vectors = orm.select('vectors').columns(['id']).orderBy('id');
			const on = eq('s.id', exprRef('vectors.id'));

			const found = await ids(
				orm
					.select('documents')
					.columns(['id'])
					.where(op('@@@', exprRef('documents'), turbo))
					.orderBy('id'),
			);
			expect(found).toEqual([5, 6]);
			const joined = [
				vectors
					.join('document', { as: 's' })
					.where(op('@@@', exprRef('s'), turbo)),
				vectors
					.join('documents', { as: 's', on })
					.where(op('@@@', exprRef('s'), turbo)),
				vectors.join('document').where(op('@@@', exprRef('document'), turbo)),
				vectors.join('document').where(op('@@@', exprRef('document.*'), turbo)),
			];
			for (const query of joined) expect(await ids(query)).toEqual([5]);
		});

		it('a qualified column on the left of @@@ searches that field only (#1084)', async () => {
			requirePgSearch(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });
			const titles = async (column: string, term: string) =>
				(
					(await orm
						.withSchema(SCHEMA)
						.select('documents')
						.columns(['title'])
						.where(asWhereExpression(op('@@@', exprRef(column), param(term))))
						.orderBy('title', 'asc')
						.all()) as DocumentRow[]
				).map((row) => row.title);

			expect(await titles('documents.title', 'planner')).toEqual([
				'Planner Body Match',
			]);
			expect(await titles('documents.body', 'turbo')).toEqual([
				'Turbo Reference',
			]);
		});

		it('AC-BE / score: a ColumnRef key orders as the column name (#1082)', async () => {
			requirePgSearch(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });
			const ranked = async (key: Parameters<typeof score>[0]) =>
				(
					(await orm
						.withSchema(SCHEMA)
						.select('documents')
						.columns(['title', score(key).as('score')])
						.where(
							asWhereExpression(
								boostedSearchExpression('documents', 'semantic', {
									title: 1,
									body: 1,
								}),
							),
						)
						.orderBy(score(key), 'desc')
						.all()) as DocumentRow[]
				).map((row) => row.title);

			expect(await ranked(orm.tables.documents!.id!)).toEqual(
				await ranked('id'),
			);
			expect(await ranked('id')).toEqual(documentTitles.bm25Order);
		});

		it('ranks fullTextSearch/textScore results through the high-level BM25 helper', async () => {
			requirePgSearch(capabilities);
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('documents')
				.columns(['title', textScore('id').as('score')])
				.where(
					asWhereExpression(
						fullTextSearch({
							query: 'semantic',
							tableAlias: 'documents',
							fields: [
								{ name: 'title', boost: 1 },
								{ name: 'body', boost: 1 },
							],
						}),
					),
				)
				.orderBy(textScore('id'), 'desc')
				.all()) as DocumentRow[];

			expect(rows.map((row) => row.title)).toEqual(documentTitles.bm25Order);
			expect(valuesStrictlyDesc(rows.map((row) => asNumber(row.score)))).toBe(
				true,
			);
		});
	});

	describe('PostgreSQL native full-text search', () => {
		it('matches rows with to_tsvector @@ plainto_tsquery and orders by ts_rank', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: extensionFeaturesModel, adapter });
			const query = nativeSearchQuery('postgres ranking');
			const rank = fn('ts_rank', nativeSearchVector(), query);

			const rows = (await orm
				.withSchema(SCHEMA)
				.select('documents')
				.columns(['title', rank.as('rank')])
				.where(asWhereExpression(op('@@', nativeSearchVector(), query)))
				.orderBy(rank, 'desc')
				.all()) as DocumentRow[];

			expect(rows.map((row) => row.title)).toEqual(
				documentTitles.nativeFullTextOrder,
			);
			const ranks = rows.map((row) => asNumber(row.rank));
			expect(valuesStrictlyDesc(ranks)).toBe(true);
			expect(rows).toHaveLength(2);
		});
	});
});
