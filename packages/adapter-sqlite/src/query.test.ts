import { constants, DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import {
	aggOrderBy,
	and,
	array,
	avg,
	batchValues,
	caseWhen,
	cast,
	col,
	count,
	createHookManager,
	createOrm,
	denseRank,
	distinct,
	type ExpressionRef,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	fullTextSearch,
	gt,
	InvalidOperationError,
	inArray,
	inSubquery,
	isDistinctFrom,
	isNotNull,
	isNull,
	lag,
	lead,
	like,
	literal,
	lt,
	ModelIRImpl,
	max,
	min,
	NotYetSupportedError,
	not,
	nqlRaw,
	op,
	or,
	outerRef,
	param,
	plan,
	rangeContainedBy,
	rangeContains,
	rangeOverlaps,
	rank,
	ref,
	rowNumber,
	schema,
	star,
	subquery,
	sum,
	textScore,
	wAvg,
	wCount,
	wMax,
	wMin,
	wSum,
} from '@dbsp/core';
import type {
	Adapter,
	CompileOptions,
	QueryIntent,
	SetOperationIntent,
} from '@dbsp/types';
import { issueValue, NQL_QUERY_NAMES } from '@dbsp/types/internal';
import { getLoadablePath } from 'sqlite-vec';
import { expect, test, vi } from 'vitest';
import {
	cosineDistance,
	createSqliteAdapter,
	type Fts5SearchOptions,
	fts5Match,
	fts5Score,
	generateDDL,
	l2Distance,
	openSqliteDatabase,
	rawDistance,
} from './index.js';
import { borrowedIntegerReadModes } from './test-support.js';

const nativeArrayRefusal = expect.objectContaining({
	constructor: InvalidOperationError,
	message:
		'Invalid array(): Native array expressions are not supported by this adapter. Use a list value for an assignment or a scalar membership filter.',
});

const fts5Schema = schema({
	documents: {
		id: { type: 'integer', primaryKey: true },
		body: 'text',
		rowid: 'integer',
	},
	folders: {
		id: { type: 'integer', primaryKey: true },
		documentId: ref('documents', { as: 'document', nullable: true }),
		enabled: 'integer',
	},
});

const vectorSchema = schema({
	documents: {
		id: { type: 'integer', primaryKey: true },
		team: 'text',
		embedding: { type: 'json', dbType: 'vector(2)', nullable: true },
	},
	notes: {
		id: { type: 'integer', primaryKey: true },
		documentId: ref('documents', { as: 'document', inverse: 'notes' }),
		embedding: { type: 'json', dbType: 'vector(2)' },
	},
	wider: {
		id: { type: 'integer', primaryKey: true },
		team: 'text',
		embedding: { type: 'json', dbType: 'vector(3)' },
	},
});

function vectorFixture(
	test: { onTestFinished(callback: () => void): void },
	extension = false,
) {
	const database = new DatabaseSync(':memory:', { allowExtension: extension });
	test.onTestFinished(() => database.close());
	if (extension) {
		database.loadExtension(getLoadablePath());
		database.enableLoadExtension(false);
	}
	for (const sql of generateDDL(vectorSchema.model)) database.exec(sql);
	return {
		database,
		orm: createOrm({
			schema: vectorSchema,
			adapter: createSqliteAdapter(database),
		}),
	};
}

function invalidOperation(message: string) {
	return expect.objectContaining({
		name: 'InvalidOperationError',
		message: expect.stringContaining(message),
	});
}

test('preserves SQLite vector bytes through assignments, batch writes and nested reads', async (test) => {
	const { database, orm } = vectorFixture(test);
	const exact = [0.12345679104328156, -0.5];
	expect(
		await orm
			.insert('documents')
			.values({ id: 1, team: 'a', embedding: [0.123456789, -0.5] })
			.returning(['id', 'embedding'])
			.execute(),
	).toStrictEqual([{ id: 1, embedding: exact }]);
	await orm
		.insert('notes')
		.values({ id: 1, documentId: 1, embedding: [0.123456789, -0.5] })
		.execute();
	expect(await orm.select('documents').include('notes').all()).toStrictEqual([
		{
			id: 1,
			team: 'a',
			embedding: exact,
			notes: [{ id: 1, documentId: 1, embedding: exact }],
		},
	]);
	expect(
		await orm
			.update('documents')
			.set({ embedding: [1, 0] })
			.where(eq('id', 1))
			.returning(['id', 'embedding'])
			.execute(),
	).toStrictEqual([{ id: 1, embedding: [1, 0] }]);
	await orm
		.update('documents')
		.batchSet('id', [{ id: 1, embedding: [0.123456789, -0.5] }])
		.execute();
	expect(
		database
			.prepare(
				'SELECT typeof(embedding) AS storage, hex(embedding) AS bytes FROM documents',
			)
			.get(),
	).toEqual({ storage: 'blob', bytes: 'EAD6FC3D000000BF' });
	const ownSource = orm
		.select('documents')
		.columns([orm.tables.documents.embedding]);
	await orm.delete('notes').where(eq('id', 1)).execute();
	const copied = await orm
		.withCte('selected')
		.as(
			orm
				.select('documents')
				.columns(['id', orm.tables.documents.id.as('documentId'), 'embedding'])
				.where(eq('id', 1)),
		)
		.query((ctx) =>
			ctx
				.insert('notes')
				.from('selected', { columns: ['id', 'documentId', 'embedding'] })
				.returning(['id', 'embedding']),
		)
		.execute();
	expect(copied).toStrictEqual([{ id: 1, embedding: exact }]);
	await expect(
		orm
			.withCte('selected')
			.as(orm.select('wider').columns(['id', 'team', 'embedding']))
			.query((ctx) =>
				ctx
					.insert('documents')
					.from('selected', { columns: ['id', 'team', 'embedding'] }),
			)
			.execute(),
	).rejects.toThrow('expects vector(2)');
	await expect(
		orm
			.update('documents')
			.batchSet('embedding', [{ embedding: [0.123456789, -0.5], team: 'b' }])
			.execute(),
	).rejects.toThrow(/match on a scalar column/i);
	for (const invalid of [
		[1],
		[1e39, 0],
		[Infinity, 0],
		[Number.NaN, 0],
		['1', 0],
		new Array<number>(2),
	]) {
		await expect(
			orm
				.update('documents')
				.set({ embedding: invalid })
				.where(eq('id', 1))
				.execute(),
		).rejects.toThrow('vector(2) assignment');
	}
	expect(await ownSource.all()).toStrictEqual([{ embedding: exact }]);
	database.exec(
		"UPDATE documents SET embedding = X'0000C07F00000000' WHERE id = 1",
	);
	await expect(ownSource.all()).rejects.toThrow(
		'Invalid SQLite vector storage',
	);
});

test('orders exact SQLite vector distances with bound float32 values and defined null ordering', async (test) => {
	const { orm } = vectorFixture(test, true);
	await orm
		.insert('documents')
		.values([
			{ id: 1, team: 'a', embedding: [1, 0] },
			{ id: 2, team: 'a', embedding: [1, 1] },
			{ id: 3, team: 'a', embedding: [3, 1] },
			{ id: 4, team: 'a', embedding: null },
			{ id: 5, team: 'a', embedding: [0, 0] },
			{ id: 6, team: 'huge', embedding: [0, 1e30] },
			{ id: 7, team: 'tiny', embedding: [1e-30, 0] },
			{ id: 8, team: 'tiny', embedding: [-1e-30, 0] },
		])
		.execute();
	const finiteCosine =
		'"nullif"("nullif"("vec_distance_cosine"("documents"."embedding", $1), 1e999), -1e999)';
	const expected = [
		[
			l2Distance,
			'asc',
			'"vec_distance_l2"("documents"."embedding", $1)',
			[
				{ id: 1, score: 0 },
				{ id: 2, score: 1 },
				{ id: 5, score: 1 },
				{ id: 3, score: 2.2360680103302 },
				{ id: 4, score: null },
			],
		],
		[
			rawDistance,
			'asc',
			finiteCosine,
			[
				{ id: 1, score: 0 },
				{ id: 3, score: 0.051316700875759125 },
				{ id: 2, score: 0.2928932309150696 },
				{ id: 4, score: null },
				{ id: 5, score: null },
			],
		],
		[
			cosineDistance,
			'desc',
			`1 - ${finiteCosine}`,
			[
				{ id: 1, score: 1 },
				{ id: 3, score: 0.9486832991242409 },
				{ id: 2, score: 0.7071067690849304 },
				{ id: 4, score: null },
				{ id: 5, score: null },
			],
		],
	] as const;
	const base = orm.select('documents');
	for (const [helper, direction, expression, rows] of expected) {
		const input = [1, 0];
		const score = helper(orm.tables.documents.embedding, input);
		input[0] = 0;
		input[1] = 1;
		const read = base
			.columns(['id', score.as('score')])
			.where(eq('team', 'a'))
			.orderBy([{ column: 'score', direction, nulls: 'last' }])
			.orderBy('id')
			.limit(6);
		const { sql, params } = read.dump();
		expect({ sql, params }).toStrictEqual({
			sql: `SELECT "documents"."id", CASE WHEN "documents"."embedding" IS NOT NULL THEN ${expression} ELSE NULL END AS "score" FROM "main"."documents" WHERE "documents"."team" = $2 ORDER BY "score" ${direction.toUpperCase()} NULLS LAST, "documents"."id" ASC NULLS LAST LIMIT 6`,
			params: [Buffer.from('0000803f00000000', 'hex'), 'a'],
		});
		expect(await read.all()).toStrictEqual(rows);
		const direct = base
			.columns(['id'])
			.where(eq('team', 'a'))
			.orderBy([{ column: score, direction, nulls: 'last' }])
			.orderBy('id')
			.limit(6);
		const directDump = direct.dump();
		expect({ sql: directDump.sql, params: directDump.params }).toStrictEqual({
			sql: `SELECT "documents"."id" FROM "main"."documents" WHERE "documents"."team" = $1 ORDER BY CASE WHEN "documents"."embedding" IS NOT NULL THEN ${expression.replace('$1', '$2')} ELSE NULL END ${direction.toUpperCase()} NULLS LAST, "documents"."id" ASC NULLS LAST LIMIT 6`,
			params: ['a', Buffer.from('0000803f00000000', 'hex')],
		});
		expect(await direct.all()).toStrictEqual(rows.map(({ id }) => ({ id })));
	}
	for (const [helper, direction, first] of [
		[rawDistance, 'asc', 0],
		[cosineDistance, 'desc', 1],
	] as const) {
		const score = helper('embedding', [1, 0]);
		const candidates = base.where(inArray('id', [1, 7, 8]));
		const read = candidates
			.columns(['id', score.as('score')])
			.orderBy([{ column: 'score', direction, nulls: 'last' }])
			.orderBy('id');
		await expect(read.limit(1).all()).resolves.toStrictEqual([
			{ id: 1, score: first },
		]);
		await expect(read.limit(2).offset(1).all()).resolves.toStrictEqual([
			{ id: 7, score: null },
			{ id: 8, score: null },
		]);
		const direct = candidates
			.columns(['id'])
			.orderBy([{ column: score, direction, nulls: 'last' }])
			.orderBy('id');
		await expect(direct.limit(1).all()).resolves.toStrictEqual([{ id: 1 }]);
		await expect(direct.limit(2).offset(1).all()).resolves.toStrictEqual([
			{ id: 7 },
			{ id: 8 },
		]);
	}
	expect(
		await base
			.columns([l2Distance('embedding', [1e30, 0]).as('score')])
			.where(eq('id', 6))
			.all(),
	).toStrictEqual([{ score: Infinity }]);
	const dual = base
		.columns([
			l2Distance('embedding', [1, 0]).as('near'),
			l2Distance('embedding', [0, 1]).as('far'),
		])
		.where(eq('id', 1));
	expect(dual.dump().params).toStrictEqual([
		Buffer.from('0000803f00000000', 'hex'),
		Buffer.from('000000000000803f', 'hex'),
		1n,
	]);
	expect(await dual.all()).toStrictEqual([
		{ near: 0, far: 1.4142135381698608 },
	]);
});

test('projects SQLite vector scores on an ordinary cursor keyed by id', async (test) => {
	const { orm } = vectorFixture(test, true);
	await orm
		.insert('documents')
		.values([
			{ id: 1, team: 'a', embedding: [1, 0] },
			{ id: 2, team: 'a', embedding: [1, 1] },
			{ id: 3, team: 'a', embedding: [3, 1] },
			{ id: 4, team: 'a', embedding: null },
		])
		.execute();
	const base = orm.select('documents');
	const distance = l2Distance('embedding', [1, 0]);
	const byId = base.columns(['id', distance.as('score')]).orderBy('id');
	const page = await byId.cursorPaginate({ limit: 2 });
	expect(page.data).toStrictEqual([
		{ id: 1, score: 0 },
		{ id: 2, score: 1 },
	]);
	await expect(
		byId.cursorPaginate({ limit: 2, cursor: page.nextCursor }),
	).resolves.toMatchObject({
		data: [
			{ id: 3, score: 2.2360680103302 },
			{ id: 4, score: null },
		],
	});
	await expect(
		base
			.columns(['id'])
			.orderBy(distance)
			.orderBy('id')
			.cursorPaginate({ limit: 2 }),
	).rejects.toThrow('requires a source column order');
	await expect(
		base
			.columns(['id', distance.as('team')])
			.orderBy('team')
			.orderBy('id')
			.cursorPaginate({ limit: 2 }),
	).rejects.toThrow(
		"ORDER BY 'team' does not sort the requested source column",
	);
});

test('resolves SQLite vector distances to the requested joined range and guards scores from wildcard aliases', async (test) => {
	const { database, orm } = vectorFixture(test, true);
	await orm
		.insert('documents')
		.values([
			{ id: 1, team: 'a', embedding: [1, 0] },
			{ id: 2, team: 'a', embedding: [3, 1] },
		])
		.execute();
	await orm
		.insert('notes')
		.values([
			{ id: 1, documentId: 1, embedding: [3, 1] },
			{ id: 2, documentId: 2, embedding: [1, 0] },
		])
		.execute();
	const joined = orm
		.select('notes')
		.join('document', { as: 'documents' })
		.limit(1);
	expect(
		await joined
			.columns(['id', l2Distance('embedding', [1, 0]).as('rank')])
			.orderBy('rank')
			.all(),
	).toStrictEqual([{ id: 2, rank: 0 }]);
	for (const key of ['documents.embedding', orm.tables.documents.embedding])
		expect(
			await joined
				.columns(['id', l2Distance(key, [1, 0]).as('rank')])
				.orderBy('rank')
				.all(),
		).toStrictEqual([{ id: 1, rank: 0 }]);
	const shadowed = orm
		.select('notes')
		.join('document', { as: 'parent' })
		.join('notes', {
			as: 'documents',
			on: eq('notes.id', exprRef('documents.id')),
		});
	const issuedRank = shadowed
		.columns([
			'id',
			l2Distance(orm.tables.documents.embedding, [1, 0]).as('rank'),
		])
		.orderBy('rank')
		.limit(1);
	const { sql, params } = issuedRank.dump();
	expect({ sql, params }).toStrictEqual({
		sql: 'SELECT "notes"."id", CASE WHEN "parent"."embedding" IS NOT NULL THEN "vec_distance_l2"("parent"."embedding", $1) ELSE NULL END AS "rank" FROM "main"."notes" JOIN "main"."documents" AS "parent" ON "notes"."documentId" = "parent"."id" JOIN "main"."notes" AS "documents" ON "notes"."id" = "documents"."id" ORDER BY "rank" ASC NULLS LAST LIMIT 1',
		params: [Buffer.from('0000803f00000000', 'hex')],
	});
	await expect(issuedRank.all()).resolves.toStrictEqual([{ id: 1, rank: 0 }]);
	await expect(
		shadowed
			.columns(['id', l2Distance('documents.embedding', [1, 0]).as('rank')])
			.orderBy('rank')
			.limit(1)
			.all(),
	).resolves.toStrictEqual([{ id: 2, rank: 0 }]);
	database.exec(
		'ALTER TABLE documents ADD COLUMN "Rank" INTEGER; UPDATE documents SET "Rank" = -id',
	);
	const ranked = orm
		.select('documents')
		.columns(['*', l2Distance('embedding', [1, 0]).as('rank')])
		.orderBy('rank')
		.limit(1);
	await expect(ranked.all()).rejects.toThrow(
		'distinct output alias for the vector distance',
	);
});

test('refuses unsupported typed SQLite vector distances and preserves native raw errors', async (test) => {
	const { database, orm } = vectorFixture(test);
	await orm
		.insert('documents')
		.values([
			{ id: 1, team: 'a', embedding: [1, 0] },
			{ id: 2, team: 'b', embedding: null },
		])
		.execute();
	const documents = orm.select('documents');
	const score = l2Distance('embedding', [1, 0]);
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		documents.columns([l2Distance('id', [1, 0]).as('rank')]).all(),
	).rejects.toThrow('declared vector column');
	await expect(
		documents.columns([l2Distance('embedding', [1]).as('rank')]).all(),
	).rejects.toThrow('2 finite float32');
	await expect(
		documents
			.columns([
				op('<#>', 'embedding', cast(param('[1,0]'), 'vector')).as('rank'),
			])
			.all(),
	).rejects.toThrow('innerProduct()');
	await expect(documents.where(score.lt(0.5)).all()).rejects.toThrow(
		'Vector distance in this filter',
	);
	await expect(
		documents.columns([count('id').as('n'), score.as('rank')]).all(),
	).rejects.toThrow('grouped or aggregate read');
	await expect(
		documents
			.columns(['id', score.as('rank')])
			.distinct()
			.orderBy('rank')
			.all(),
	).rejects.toThrow('Computed ordering with DISTINCT');
	await expect(
		documents
			.columns([
				'id',
				rowNumber().partitionBy('embedding').orderBy('id').as('position'),
			])
			.all(),
	).rejects.toThrow('Partition by a scalar column with supported equality');
	await expect(
		orm
			.withCte('given')
			.as(documents.columns(['id']))
			.query((ctx) => ctx.select('documents').columns([score.as('rank')]))
			.all(),
	).rejects.toThrow('standalone typed read');
	expect(prepare).not.toHaveBeenCalled();
	const read = documents.columns([score.as('rank')]);
	const missing = {
		message: expect.stringContaining('Load sqlite-vec'),
		cause: expect.objectContaining({
			code: 'ERR_SQLITE_ERROR',
			message: expect.stringContaining('no such function: vec_distance_l2'),
		}),
	};
	await expect(read.all()).rejects.toMatchObject(missing);
	await expect(read.stream().next()).rejects.toMatchObject(missing);
	await expect(
		orm.sql('SELECT vec_distance_l2(NULL, NULL)').all(),
	).rejects.toMatchObject({
		code: 'ERR_SQLITE_ERROR',
		message: 'no such function: vec_distance_l2',
	});
	expect(
		await documents.columns(['id']).where(isNull('embedding')).all(),
	).toStrictEqual([{ id: 2 }]);
});

function fts5Fixture(test: { onTestFinished(callback: () => void): void }) {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`
		CREATE TABLE documents (id INTEGER PRIMARY KEY, body TEXT NOT NULL, rowid INTEGER NOT NULL);
		CREATE TABLE folders (id INTEGER PRIMARY KEY, documentId INTEGER, enabled INTEGER NOT NULL);
		INSERT INTO documents VALUES
			(1001, 'ridge trail trail', 1001), (1002, 'lake shore', 1002), (1003, 'trail along mountain road', 1003),
			(1004, 'trails only', 1004), (1005, 'closed trail', 1005);
		INSERT INTO folders VALUES (1, 1001, 1), (2, NULL, 1), (3, 1002, 1),
			(4, 1003, 1), (5, 1005, 0), (6, 1004, 1);
		CREATE VIRTUAL TABLE "docs.search" USING fts5(body, content='documents', content_rowid='id');
		INSERT INTO "docs.search"("docs.search") VALUES ('rebuild');
	`);
	return database;
}

test('matches and ranks FTS5 rows through a declared join with an ordinary total', async (test) => {
	const database = fts5Fixture(test);
	const orm = createOrm({
		schema: fts5Schema,
		adapter: createSqliteAdapter(database),
	});
	const options = {
		table: 'docs.search',
		key: 'document.id',
		query: 'trail',
	} as const;
	const joined = orm.select('folders').join('document', { type: 'left' });
	const scoreSql = (parameter: number) =>
		[
			'(WITH "dbsp_fts5_scores" AS MATERIALIZED',
			`(SELECT "docs.search"."rowid" AS "rowid", "bm25"("docs.search") AS "score" FROM "main"."docs.search" WHERE "docs.search" MATCH $${parameter})`,
			'SELECT "dbsp_fts5_scores"."score" FROM "dbsp_fts5_scores" WHERE "dbsp_fts5_scores"."rowid" = "document"."id")',
		].join(' ');
	const matchSql = (parameter: number) =>
		[
			'"document"."id" IS NOT NULL AND "document"."id" IN',
			`(SELECT "docs.search"."rowid" AS "rowid" FROM "main"."docs.search" WHERE "docs.search" MATCH $${parameter})`,
		].join(' ');
	const projectionSql = `SELECT "folders"."id", ${scoreSql(1)} AS "score"`;
	const sourceSql =
		'FROM "main"."folders" LEFT JOIN "main"."documents" AS "document" ON "folders"."documentId" = "document"."id"';
	const selectionSql = `${projectionSql} ${sourceSql} WHERE "folders"."enabled" = $2 AND (${matchSql(3)} OR "folders"."id" = $4)`;
	const expectedSql = `${selectionSql} ORDER BY "score" ASC NULLS LAST, "folders"."id" ASC NULLS LAST`;
	const search = joined
		.columns(['id', fts5Score(options).as('score')])
		.where(
			and(
				eq('folders.enabled', 1),
				or(fts5Match(options), eq('folders.id', 2)),
			),
		)
		.orderBy('score')
		.orderBy('id');
	const expectedRows = [
		{ id: 1, score: -0.000001317972350230415 },
		{ id: 4, score: -8.194842406876792e-7 },
		{ id: 2, score: null },
	];
	expect(search.dump()).toMatchObject({
		sql: expectedSql,
		params: ['trail', 1n, 'trail', 2n],
	});
	expect(await search.all()).toStrictEqual(expectedRows);
	expect(await search.limit(1).all()).toStrictEqual([
		{ id: 1, score: -0.000001317972350230415 },
	]);
	const prepare = database.prepare.bind(database);
	const pageStatements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
	const prepareSpy = vi.spyOn(database, 'prepare').mockImplementation((sql) => {
		const statement = prepare(sql);
		if (
			sql.startsWith('SELECT "folders".') ||
			sql.startsWith('SELECT "count"(*) AS "_count"')
		) {
			vi.spyOn(statement, 'all');
			pageStatements.set(sql, statement);
		}
		return statement;
	});
	const countSql = `SELECT "count"(*) AS "_count" FROM (${selectionSql}) AS "_count_subq"`;
	expect(await search.limit(1).paginate({ page: 1, perPage: 2 })).toStrictEqual(
		{
			data: [
				{ id: 1, score: -0.000001317972350230415 },
				{ id: 4, score: -8.194842406876792e-7 },
			],
			pagination: {
				page: 1,
				perPage: 2,
				total: 3,
				totalPages: 2,
				hasNextPage: true,
				hasPrevPage: false,
			},
		},
	);
	const pageSql = `${expectedSql} LIMIT 2 OFFSET 0`;
	expect([...pageStatements.keys()]).toStrictEqual([pageSql, countSql]);
	for (const statement of pageStatements.values())
		expect(statement.all).toHaveBeenCalledExactlyOnceWith({
			$1: 'trail',
			$2: 1n,
			$3: 'trail',
			$4: 2n,
		});
	pageStatements.clear();
	const directlySorted = search.orderBy(
		fts5Score({ ...options, query: 'ridge' }),
	);
	const directlySortedPage = await directlySorted
		.limit(1)
		.paginate({ page: 1, perPage: 2 });
	expect(directlySortedPage.data).toStrictEqual([
		{ id: 1, score: -0.000001317972350230415 },
		{ id: 4, score: -8.194842406876792e-7 },
	]);
	expect(directlySortedPage.pagination.total).toBe(3);
	const directPageSql = `${expectedSql}, ${scoreSql(5)} ASC NULLS LAST LIMIT 2 OFFSET 0`;
	expect([...pageStatements.keys()]).toStrictEqual([directPageSql, countSql]);
	expect(
		pageStatements.get(directPageSql)?.all,
	).toHaveBeenCalledExactlyOnceWith({
		$1: 'trail',
		$2: 1n,
		$3: 'trail',
		$4: 2n,
		$5: 'ridge',
	});
	expect(pageStatements.get(countSql)?.all).toHaveBeenCalledExactlyOnceWith({
		$1: 'trail',
		$2: 1n,
		$3: 'trail',
		$4: 2n,
	});
	prepareSpy.mockRestore();
	const narrowerScore = fts5Score({ ...options, query: 'trail AND ridge' });
	const separate = joined
		.columns(['id', narrowerScore.as('score')])
		.where(or(fts5Match(options), fts5Match({ ...options, query: 'lake' })))
		.orderBy(fts5Score({ ...options, query: 'trail OR ridge' }))
		.orderBy('id');
	expect(separate.dump()).toMatchObject({
		sql: `${projectionSql} ${sourceSql} WHERE ${matchSql(2)} OR ${matchSql(3)} ORDER BY ${scoreSql(4)} ASC NULLS LAST, "folders"."id" ASC NULLS LAST`,
		params: ['trail AND ridge', 'trail', 'lake', 'trail OR ridge'],
	});
	expect(await separate.all()).toStrictEqual([
		{ id: 1, score: -1.0335641948114274 },
		{ id: 5, score: null },
		{ id: 4, score: null },
		{ id: 3, score: null },
	]);
});

test('matches native FTS5 ranking with and without a keyed score lookup', async (test) => {
	const database = fts5Fixture(test);
	const orm = createOrm({
		schema: fts5Schema,
		adapter: createSqliteAdapter(database),
	});
	for (const term of ['lake', 'trail']) {
		const options = { table: 'docs.search', key: 'id', query: term };
		const search = orm
			.select('documents')
			.columns(['id', fts5Score(options)])
			.where(fts5Match(options))
			.orderBy('score')
			.orderBy('id')
			.limit(2);
		const native = database
			.prepare(
				'SELECT rowid AS id, bm25("docs.search") AS score FROM main."docs.search" WHERE "docs.search" MATCH ? ORDER BY score, id LIMIT 2',
			)
			.all(term)
			.map((row) => ({ ...row }));
		const indexed = await search.explain();
		expect(indexed).toMatch(
			/SEARCH (?:main\.)?documents USING INTEGER PRIMARY KEY/,
		);
		expect(indexed.match(/docs\.search VIRTUAL TABLE/g)).toHaveLength(2);
		expect(indexed).toMatch(
			/SEARCH dbsp_fts5_scores USING AUTOMATIC COVERING INDEX/,
		);
		expect(await search.all()).toStrictEqual(native);
		database.exec('PRAGMA automatic_index=OFF');
		const scanned = await search.explain();
		expect(scanned).toMatch(/SCAN dbsp_fts5_scores/);
		expect(await search.all()).toStrictEqual(native);
		database.exec('PRAGMA automatic_index=ON');
	}
});

test('negates FTS5 membership independently of unrelated matches', async (test) => {
	const database = fts5Fixture(test);
	const orm = createOrm({
		schema: fts5Schema,
		adapter: createSqliteAdapter(database),
	});
	const joined = orm
		.select('folders')
		.join('document', { type: 'left' })
		.columns(['id'])
		.orderBy('id');
	for (const [query, expected] of [
		['trail', [{ id: 2 }, { id: 3 }, { id: 6 }]],
		[
			'absent',
			[{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }],
		],
	] as const) {
		expect(
			await joined
				.where(
					not(fts5Match({ table: 'docs.search', key: 'document.id', query })),
				)
				.all(),
		).toStrictEqual(expected);
	}
});

test('keeps FTS5 lookups in main and preserves the declared source key under SQLite name folding', async (test) => {
	const database = fts5Fixture(test);
	database.exec(`
		CREATE VIRTUAL TABLE docs_search USING fts5(body, content='documents', content_rowid='id');
		INSERT INTO docs_search(docs_search) VALUES ('rebuild');
	`);
	const orm = createOrm({
		schema: fts5Schema,
		adapter: createSqliteAdapter(database),
	});
	const name = 'DBSP_FTS5_SCORES';
	const options = {
		table: 'docs_search',
		key: `${name}.rowid`,
		query: 'trail',
	} as const;
	const scoped = orm
		.withCte('DOCS_SEARCH')
		.as(orm.select('documents').columns(['body']).limit(1))
		.query((ctx) =>
			ctx
				.select('folders')
				.join('document', { as: name, type: 'left' })
				.columns([
					exprRef('folders.id').as('id'),
					fts5Score(options).as('rank'),
				])
				.where(or(fts5Match(options), eq('folders.id', 2)))
				.orderBy(exprRef('folders.id')),
		);
	expect(await scoped.all()).toStrictEqual([
		{ id: 1, rank: -0.000001317972350230415 },
		{ id: 2, rank: null },
		{ id: 4, rank: -8.194842406876792e-7 },
		{ id: 5, rank: -0.0000011042471042471042 },
	]);
});

test('refuses invalid FTS5 inputs and legacy search expressions before preparing SQLite', async (test) => {
	const database = fts5Fixture(test);
	const orm = createOrm({
		schema: fts5Schema,
		adapter: createSqliteAdapter(database),
	});
	const documents = orm.select('documents');
	const options = { table: 'docs.search', key: 'documents.id', query: 'trail' };
	const prepare = vi.spyOn(database, 'prepare');
	expect(() => fts5Match({ ...options, query: 'trail\0 OR' })).toThrow(
		'without NUL',
	);
	expect(() => fts5Match({ ...options, query: '\ud800' })).toThrow(
		'well-formed',
	);
	expect(() =>
		fts5Score({ ...options, query: 42 as unknown as string }),
	).toThrow('well-formed');
	expect(() => fts5Score({ ...options, table: 'RoWiD' })).toThrow(
		'other than rowid',
	);
	for (const table of ['', 'docs\0search'])
		expect(() => fts5Match({ ...options, table })).toThrow('other than rowid');
	await expect(
		documents.where(fts5Match({ ...options, key: 'documents.body' })).all(),
	).rejects.toThrow('integer column');
	await expect(
		documents
			.columns([fts5Score(options).as('rank')])
			.groupBy(['body'])
			.all(),
	).rejects.toThrow('grouped or aggregate read');
	await expect(
		documents
			.columns([fts5Score(options).filter(eq('id', 1002)).as('rank')])
			.all(),
	).rejects.toThrow('plain scalar call');
	await expect(
		documents
			.columns([
				fn(
					'dbsp_fts5_score',
					literal('docs.search'),
					literal(null),
					literal('id'),
					param('trail'),
					param(1),
				).as('rank'),
			])
			.all(),
	).rejects.toThrow('Use the FTS5 helper');
	await expect(
		documents
			.columns([count('id').as('n'), fts5Score(options).as('rank')])
			.all(),
	).rejects.toThrow('grouped or aggregate read');
	await expect(
		documents
			.columns([count('id').as('n')])
			.orderBy(fts5Score(options))
			.all(),
	).rejects.toThrow('grouped or aggregate read');
	await expect(
		documents
			.columns(['body', fts5Score(options).as('rank')])
			.distinct()
			.orderBy('rank')
			.all(),
	).rejects.toThrow('Computed ordering with DISTINCT');
	await expect(
		documents
			.columns(['body', fts5Score(options).as('rank')])
			.distinctOn('body')
			.orderBy('body')
			.orderBy('rank')
			.all(),
	).rejects.toThrow('Computed ordering with DISTINCT ON');
	await expect(
		documents.columns(['body']).distinct().orderBy(fts5Score(options)).all(),
	).rejects.toThrow('Computed ordering with DISTINCT');
	await expect(
		documents
			.columns(['body'])
			.distinctOn('body')
			.orderBy('body')
			.orderBy(fts5Score(options))
			.all(),
	).rejects.toThrow('Computed ordering with DISTINCT ON');
	await expect(
		documents
			.columns(['body'])
			.groupBy(['body'])
			.orderBy(fts5Score(options))
			.all(),
	).rejects.toThrow('grouped or aggregate read');
	await expect(
		orm.delete('documents').where(fts5Match(options)).execute(),
	).rejects.toThrow('standalone typed read');
	await expect(
		orm
			.update('documents')
			.set({ body: fts5Score(options) })
			.where(eq('id', 1001))
			.execute(),
	).rejects.toThrow('standalone typed read');
	await expect(
		orm
			.withCte('saved')
			.as(documents.columns(['id']).where(fts5Match(options)))
			.query((ctx) => ctx.insert('folders').from('saved', { columns: ['id'] }))
			.execute(),
	).rejects.toThrow('standalone typed read');
	await expect(
		orm
			.withCte('saved')
			.as(documents.columns([fts5Score(options).as('id')]))
			.query((ctx) => ctx.insert('folders').from('saved', { columns: ['id'] }))
			.execute(),
	).rejects.toThrow('standalone typed read');
	await expect(
		orm
			.withCte('saved')
			.as(documents.columns(['id']))
			.query((ctx) =>
				ctx.select('saved').where(fts5Match({ ...options, key: 'saved.id' })),
			)
			.all(),
	).rejects.toThrow('declared integer column');
	await expect(
		orm
			.withCte('saved')
			.as(documents.columns(['id']))
			.query((ctx) =>
				ctx
					.select('saved')
					.columns([fts5Score({ ...options, key: 'saved.id' })]),
			)
			.all(),
	).rejects.toThrow('declared integer column');
	await expect(
		orm
			.withCte('saved')
			.as(documents.columns(['id']).where(fts5Match(options)))
			.query((ctx) => ctx.select('saved'))
			.all(),
	).rejects.toThrow('standalone typed read');
	await expect(
		documents.columns(['id', fts5Score(options).as('ID')]).all(),
	).rejects.toThrow('Use a distinct output alias');
	await expect(
		documents
			.columns([
				exprRef('id').as('rank\ud800'),
				fts5Score(options).as('rank\ufffd'),
			])
			.orderBy('rank\ufffd')
			.all(),
	).rejects.toThrow('well-formed Unicode output names');
	await expect(
		documents.columns([fts5Score(options).as('bad\0name')]).all(),
	).rejects.toThrow('well-formed Unicode output names');
	await expect(
		documents
			.where(
				fullTextSearch({
					tableAlias: 'documents',
					query: 'trail',
					fields: [{ name: 'body', boost: 1 }],
				}),
			)
			.all(),
	).rejects.toThrow('Use fts5Match()');
	await expect(
		documents.columns([textScore().as('rank')]).all(),
	).rejects.toThrow('Use fts5Score()');
	expect(prepare).not.toHaveBeenCalled();

	await expect(
		documents
			.columns(['id'])
			.where(fts5Match({ ...options, query: 'trail OR' }))
			.all(),
	).rejects.toMatchObject({
		message: expect.stringContaining('fts5: syntax error'),
		code: 'ERR_SQLITE_ERROR',
		errcode: 1,
	});
	expect(prepare).toHaveBeenCalledWith(
		'SELECT "documents"."id" FROM "main"."documents" WHERE "documents"."id" IS NOT NULL AND "documents"."id" IN (SELECT "docs.search"."rowid" AS "rowid" FROM "main"."docs.search" WHERE "docs.search" MATCH $1)',
	);
	expect(
		await documents
			.columns(['id'])
			.where(fts5Match({ ...options, key: orm.tables.documents.id }))
			.orderBy('id')
			.all(),
	).toStrictEqual([{ id: 1001 }, { id: 1003 }, { id: 1005 }]);
	expect(
		await documents
			.columns(['*', fts5Score(options).as('rank')])
			.where(eq('id', 1002))
			.all(),
	).toStrictEqual([{ id: 1002, body: 'lake shore', rowid: 1002, rank: null }]);
	await expect(
		documents.columns(['*', fts5Score(options).as('BODY')]).all(),
	).rejects.toThrow('Use a distinct output alias');
});

const operationTables = {
	users: { id: { type: 'integer', primaryKey: true } },
	posts: {
		id: { type: 'integer', primaryKey: true },
		body: { type: 'text', nullable: true },
		span: { type: 'text', nullable: true },
		hit: { type: 'integer', nullable: true },
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
	},
} as const;
const operationDb = schema(operationTables);
const operationOrm = (database: DatabaseSync) =>
	createOrm({
		schema: operationDb,
		adapter: createSqliteAdapter(database),
	});
const is = (expression: ExpressionRef) => expression.eq(1);

// The refusal of a range is that of any expression SQLite does not compute there.
test.each<
	[
		string,
		(
			orm: ReturnType<typeof operationOrm>,
			expression: ExpressionRef,
		) => { dump(): unknown },
		new (...args: never[]) => Error,
		string,
	]
>([
	[
		'where',
		(orm, x) => orm.select('posts').columns(['id']).where(is(x)),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'where, under not() and or()',
		(orm, x) =>
			orm
				.select('posts')
				.columns(['id'])
				.where(or(eq('id', 1), not(is(x)))),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'select list',
		(orm, x) => orm.select('posts').columns(['id', x.as('m')]),
		NotYetSupportedError,
		'Computed projection in a SQLite read is not supported yet (#2341).',
	],
	[
		'order by',
		(orm, x) => orm.select('posts').columns(['id']).orderBy(x),
		NotYetSupportedError,
		'Expression ordering in a SQLite read is not supported yet (#2341).',
	],
	[
		'CASE condition',
		(orm, x) =>
			orm
				.select('posts')
				.columns(['id', caseWhen(is(x), literal(1)).else(literal(0)).as('m')]),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'CASE result',
		(orm, x) =>
			orm
				.select('posts')
				.columns(['id', caseWhen(eq('id', 1), x).else(literal(null)).as('m')]),
		InvalidOperationError,
		'Invalid SQLite computed read: Read the input columns and compute this expression in your application. Apply any resulting filters or sorting before pagination.',
	],
	[
		'FILTER of an aggregate',
		(orm, x) =>
			orm.select('posts').columns([fn('count', star()).filter(is(x)).as('m')]),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'HAVING',
		(orm, x) =>
			orm
				.select('posts')
				.columns(['id'])
				.groupBy(['id', 'span'])
				.count('*', 'n')
				.having(is(x)),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'argument of a function',
		(orm, x) =>
			orm
				.select('posts')
				.columns(['id', fn('coalesce', x, literal(0)).as('m')]),
		InvalidOperationError,
		'Invalid SQLite computed read: Read the input columns and compute this expression in your application. Apply any resulting filters or sorting before pagination.',
	],
	[
		'ON of a join',
		(orm, x) =>
			orm
				.select('posts')
				.columns(['id'])
				.join('users', {
					as: 'u',
					on: and(eq('posts.authorId', exprRef('u.id')), is(x)),
				}),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'exists() over a relation',
		(orm, x) =>
			orm
				.select('users')
				.columns(['id'])
				.where(exists('posts', { where: is(x) })),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'inSubquery()',
		(orm, x) =>
			orm
				.select('users')
				.columns(['id'])
				.where(
					inSubquery(
						'id',
						orm.select('posts').columns(['authorId']).where(is(x)),
					),
				),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'scalar subquery',
		(orm, x) =>
			orm
				.select('users')
				.columns([
					'id',
					orm.select('posts').columns(['id']).where(is(x)).limit(1).asExpr('m'),
				]),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'CTE',
		(orm, x) =>
			orm
				.withCte('c')
				.as(orm.select('posts').columns(['id']).where(is(x)))
				.query(orm.select('c' as never)),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'set operation',
		(orm, x) =>
			orm
				.select('posts')
				.columns(['id'])
				.unionAll(orm.select('posts').columns(['id']).where(is(x))),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'where of an update',
		(orm, x) => orm.update('posts').set({ body: 'a' }).where(is(x)),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'value of an update',
		(orm, x) => orm.update('posts').set({ hit: x }).where(eq('id', 1)),
		InvalidOperationError,
		'Invalid SQLite computed read: Read the input columns and compute this expression in your application. Apply any resulting filters or sorting before pagination.',
	],
	[
		'where of a delete',
		(orm, x) => orm.delete('posts').where(is(x)),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'value of an upsert',
		(orm, x) =>
			orm
				.upsert('posts')
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate({ hit: x }),
		InvalidOperationError,
		"Invalid SQLite assignment: Supply a value or use fn('now') for a timestamp column.",
	],
	[
		'condition of an upsert',
		(orm, x) =>
			orm
				.upsert('posts')
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate({ body: 'b' }, is(x)),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
])(
	'refuses a text search, a score and a range in %s',
	(_position, build, rangeRefusal, rangeMessage) => {
		using database = openSqliteDatabase();
		const orm = operationOrm(database);
		const refusal = (expression: ExpressionRef): unknown => {
			try {
				build(orm, expression).dump();
			} catch (error) {
				return error;
			}
			return undefined;
		};
		const search = refusal(
			fullTextSearch({
				query: 'trail',
				tableAlias: 'posts',
				fields: [{ name: 'body', boost: 1 }],
			}),
		);
		expect(search).toBeInstanceOf(InvalidOperationError);
		expect(search).toHaveProperty(
			'message',
			'Invalid fullTextSearch(): Use fts5Match() with a SQLite FTS5 table.',
		);
		const score = refusal(textScore());
		expect(score).toBeInstanceOf(InvalidOperationError);
		expect(score).toHaveProperty(
			'message',
			'Invalid textScore(): Use fts5Score() with a SQLite FTS5 table.',
		);
		const range = refusal(rangeOverlaps('span', ['a', 'b']));
		expect(range).toBeInstanceOf(rangeRefusal);
		expect(range).toHaveProperty('message', rangeMessage);
	},
);

test('refuses the PostgreSQL spelling of a search like any other unknown expression', () => {
	using database = openSqliteDatabase();
	const orm = operationOrm(database);
	for (const condition of [
		op('@@@', exprRef('posts.*'), param('trail')),
		fn('paradedb.score', exprRef('id')).gt(0),
	]) {
		let refusal: unknown;
		try {
			orm.select('posts').where(condition).dump();
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(NotYetSupportedError);
		expect(refusal).toHaveProperty(
			'message',
			'expression condition in a SQLite read is not supported yet (#2341).',
		);
	}
});

test.each([
	[
		'a text search',
		fullTextSearch({
			query: 'trail',
			tableAlias: 'posts',
			fields: [{ name: 'body', boost: 1 }],
		}),
		InvalidOperationError,
		'Invalid fullTextSearch(): Use fts5Match() with a SQLite FTS5 table.',
	],
	[
		'a score',
		textScore().gt(0),
		InvalidOperationError,
		'Invalid textScore(): Use fts5Score() with a SQLite FTS5 table.',
	],
	[
		'@@@',
		op('@@@', exprRef('posts.*'), param('trail')),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
	[
		'paradedb.score',
		fn('paradedb.score', exprRef('id')).gt(0),
		NotYetSupportedError,
		'expression condition in a SQLite read is not supported yet (#2341).',
	],
])(
	'refuses %s in a default filter before preparing SQLite',
	async (_name, condition, refusal, message) => {
		using database = openSqliteDatabase();
		const prepare = vi.spyOn(database, 'prepare');
		const orm = createOrm({
			schema: schema(operationTables, undefined, {
				defaultFilters: { posts: and(condition) },
			}),
			adapter: createSqliteAdapter(database),
		});
		prepare.mockClear();
		const error = await orm
			.select('posts')
			.all()
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(refusal);
		expect(error).toHaveProperty('message', message);
		expect(prepare).not.toHaveBeenCalled();
	},
);

test.each([
	['rangeOverlaps', rangeOverlaps],
	['rangeContains', rangeContains],
	['rangeContainedBy', rangeContainedBy],
] as const)(
	'reads a bound list and refuses a tuple on a list column with %s',
	async (_name, helper) => {
		using database = openSqliteDatabase();
		database.exec(
			`CREATE TABLE notes (id INTEGER PRIMARY KEY, tags TEXT); INSERT INTO notes VALUES (1, '["a","b"]'), (2, '["c"]')`,
		);
		const orm = createOrm({
			schema: schema({
				notes: {
					id: { type: 'integer', primaryKey: true },
					tags: { type: 'text', dbType: 'text[]' },
				},
			}),
			adapter: createSqliteAdapter(database),
		});
		const notes = orm.select('notes').columns(['id']);
		expect(
			await notes.where(and(helper('tags', param(['a', 'b'])))).all(),
		).toStrictEqual([{ id: 1 }]);
		expect(() => notes.where(helper('tags', ['a', 'b'])).dump()).toThrow(
			new InvalidOperationError(
				'SQLite list predicate',
				'Use a related table for predicates on stored lists.',
			),
		);
	},
);

test('rejects a physical wildcard column that would shadow an FTS5 score alias', async (test) => {
	const database = fts5Fixture(test);
	database.exec(
		'ALTER TABLE documents ADD COLUMN "Rank" INTEGER; UPDATE documents SET "Rank" = -id;',
	);
	const orm = createOrm({
		schema: fts5Schema,
		adapter: createSqliteAdapter(database),
	});
	const options = { table: 'docs.search', key: 'id', query: 'trail' };
	const matches = orm.select('documents').where(fts5Match(options)).limit(1);
	const prepare = database.prepare.bind(database);
	const step = vi.fn();
	const prepareSpy = vi.spyOn(database, 'prepare').mockImplementation((sql) => {
		const statement = prepare(sql);
		if (sql.startsWith('SELECT "documents".*')) {
			const all = statement.all.bind(statement);
			vi.spyOn(statement, 'all').mockImplementation((...bindings) => {
				step();
				return all(...bindings);
			});
		}
		return statement;
	});
	await expect(
		matches
			.columns(['*', fts5Score(options).as('rank')])
			.orderBy('rank')
			.all(),
	).rejects.toThrow('Use a distinct output alias for the FTS5 score');
	expect(step).not.toHaveBeenCalled();
	prepareSpy.mockRestore();
	expect(
		await matches
			.columns(['*', fts5Score(options).as('relevance')])
			.orderBy('relevance')
			.all(),
	).toStrictEqual([
		{
			id: 1001,
			body: 'ridge trail trail',
			rowid: 1001,
			Rank: -1001n,
			relevance: -0.000001317972350230415,
		},
	]);
});

test('orders a projected FTS5 score under its implicit alias before a source column', async (test) => {
	const database = fts5Fixture(test);
	database.exec(
		'ALTER TABLE documents ADD COLUMN score INTEGER NOT NULL DEFAULT 0; UPDATE documents SET score = -id;',
	);
	const definition = schema({
		documents: { ...fts5Schema.definition.documents, score: 'integer' },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const options = { table: 'docs.search', key: 'id', query: 'trail' };
	const matches = orm
		.select('documents')
		.columns(['id', fts5Score(options)])
		.where(fts5Match(options))
		.limit(1);
	expect(await matches.orderBy('score').all()).toStrictEqual([
		{ id: 1001, score: -0.000001317972350230415 },
	]);
	expect(await matches.orderBy(exprRef('documents.score')).all()).toStrictEqual(
		[{ id: 1005, score: -0.0000011042471042471042 }],
	);
});

test('uses smallint and exact bigint FTS5 keys from declared columns', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`
		CREATE TABLE readings (id INTEGER PRIMARY KEY, "smallKey" SMALLINT NOT NULL, "largeKey" BIGINT NOT NULL);
		INSERT INTO readings VALUES (1, 1001, 9007199254740992), (2, 1002, 9007199254740993);
		CREATE VIRTUAL TABLE readings_search USING fts5(body);
		INSERT INTO readings_search(rowid, body) VALUES (1001, 'lake'), (9007199254740993, 'trail');
	`);
	const definition = schema({
		readings: {
			id: { type: 'integer', primaryKey: true },
			smallKey: { type: 'integer', dbType: 'smallint' },
			largeKey: 'bigint',
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const small = {
		table: 'readings_search',
		key: orm.tables.readings.smallKey,
		query: 'lake',
	};
	const large = {
		table: 'readings_search',
		key: orm.tables.readings.largeKey,
		query: 'trail',
	};
	const readings = orm.select('readings');
	expect(
		await readings
			.columns(['id', fts5Score(small)])
			.where(fts5Match(small))
			.all(),
	).toStrictEqual([{ id: 1, score: -0.000001 }]);
	expect(
		await readings.columns(['id']).where(fts5Match(large)).all(),
	).toStrictEqual([{ id: 2 }]);
	expect(
		await readings
			.columns(['id', fts5Score(large)])
			.orderBy('id')
			.all(),
	).toStrictEqual([
		{ id: 1, score: null },
		{ id: 2, score: -0.000001 },
	]);
});

test('keeps an issued FTS5 key on its declared table when a join can also parse the name', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`
		CREATE TABLE "app.documents" (id INTEGER PRIMARY KEY, categoryId INTEGER NOT NULL, body TEXT NOT NULL);
		CREATE TABLE categories (id INTEGER PRIMARY KEY, "documents.id" INTEGER NOT NULL);
		INSERT INTO "app.documents" VALUES (1, 1, 'ridge trail'), (2, 2, 'lake shore');
		INSERT INTO categories VALUES (1, 2), (2, 1);
		CREATE VIRTUAL TABLE idx USING fts5(body, content='app.documents', content_rowid='id');
		INSERT INTO idx(idx) VALUES ('rebuild');
	`);
	const definition = schema({
		'app.documents': {
			id: { type: 'integer', primaryKey: true },
			categoryId: ref('categories', { as: 'category' }),
			body: 'text',
		},
		categories: {
			id: { type: 'integer', primaryKey: true },
			'documents.id': 'integer',
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const options = {
		table: 'idx',
		key: orm.tables['app.documents'].id,
		query: 'trail',
	};
	const root = orm.select('app.documents').columns(['id']);
	const joined = orm
		.select('app.documents')
		.join('category', { as: 'app' })
		.columns(['id']);
	const match = joined.where(fts5Match(options));
	expect(match.dump()).toMatchObject({
		sql: 'SELECT "app.documents"."id" FROM "main"."app.documents" JOIN "main"."categories" AS "app" ON "app.documents"."categoryId" = "app"."id" WHERE "app.documents"."id" IS NOT NULL AND "app.documents"."id" IN (SELECT "idx"."rowid" AS "rowid" FROM "main"."idx" WHERE "idx" MATCH $1)',
		params: ['trail'],
	});
	expect(await match.all()).toStrictEqual([{ id: 1 }]);
	expect(
		await joined
			.columns(['id', fts5Score(options)])
			.orderBy('id')
			.all(),
	).toStrictEqual([
		{ id: 1, score: -0.000001 },
		{ id: 2, score: null },
	]);
	expect(await root.where(fts5Match(options)).all()).toStrictEqual([{ id: 1 }]);
	expect(
		await root.where(fts5Match({ ...options, key: 'id' })).all(),
	).toStrictEqual([{ id: 1 }]);
	await expect(
		joined.where(fts5Match({ ...options, key: 'app.documents.id' })).all(),
	).rejects.toThrow(/documents.*(relation|categories)|relation.*documents/i);
});

test('resolves FTS5 qualifiers and joined paths as ordinary WHERE fields', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`
		CREATE TABLE documents (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
		CREATE TABLE folders (id INTEGER PRIMARY KEY, docId INTEGER, tagId INTEGER, tagMirror INTEGER, "app.id" INTEGER);
		CREATE TABLE tags (id INTEGER PRIMARY KEY, docId INTEGER);
		CREATE TABLE labels (code INTEGER PRIMARY KEY);
		INSERT INTO documents VALUES (1, 'trail'), (2, 'lake');
		INSERT INTO folders VALUES (10, 1, 2, 2, 2), (20, 2, 1, 1, 1), (30, NULL, 1, 1, 1);
		INSERT INTO tags VALUES (1, 2), (2, 1);
		INSERT INTO labels VALUES (1), (2);
		CREATE VIRTUAL TABLE idx USING fts5(body, content='documents', content_rowid='id');
		INSERT INTO idx(idx) VALUES ('rebuild');
	`);
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		documents: { id, body: 'text' },
		folders: {
			id,
			docId: ref('documents', { as: 'document', nullable: true }),
			tagId: ref('tags', { as: 'tag' }),
			tagMirror: ref('tags', { as: 'documents' }),
			'app.id': 'integer',
		},
		tags: { id, docId: ref('documents', { as: 'document' }) },
		labels: { code: id },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const folders = orm.select('folders');
	const joined = folders.join('document', { as: 'doc', type: 'left' });
	const twice = folders
		.join('document', { as: 'documents' })
		.join('documents', {
			as: 'second',
			on: eq('folders.tagId', exprRef('second.id')),
		});
	const direct = orm.tables.documents.id;
	const table = 'idx';
	const query = 'trail';
	const nested = folders.join('tag.document', { as: 'nested' });
	const collision = joined.join('documents', { as: 'tag' });
	const literalDot = folders
		.join('document', { as: 'app', type: 'left' })
		.join('document', { as: 'other', type: 'left' });
	const firstDocumentScores = [
		{ id: 10, score: -0.000001 },
		{ id: 20, score: null },
		{ id: 30, score: null },
	];
	type SearchRead = {
		all(): Promise<unknown>;
		where(filter: ReturnType<typeof fts5Match>): SearchRead;
		orderBy(column: 'id'): SearchRead;
	};
	type SearchSource = {
		columns(
			fields: readonly ['id'] | readonly ['id', ReturnType<typeof fts5Score>],
		): SearchRead;
	};
	const cases: {
		source: SearchSource;
		key: Fts5SearchOptions['key'];
		ordinary: () => Promise<unknown>;
		matchingIds: { id: number }[];
		scored: { id: number; score: number | null }[];
	}[] = [
		{
			source: joined,
			key: 'document.id',
			ordinary: () =>
				joined.columns(['id']).where(eq('document.id', 1)).orderBy('id').all(),
			matchingIds: [{ id: 10 }],
			scored: firstDocumentScores,
		},
		{
			source: nested,
			key: 'tag.document.id',
			ordinary: () =>
				nested
					.columns(['id'])
					.where(eq('tag.document.id', 1))
					.orderBy('id')
					.all(),
			matchingIds: [{ id: 10 }],
			scored: firstDocumentScores,
		},
		{
			source: collision,
			key: 'documents.id',
			ordinary: () =>
				collision
					.columns(['id'])
					.where(eq('documents.id', 1))
					.orderBy('id')
					.all(),
			matchingIds: [{ id: 10 }],
			scored: firstDocumentScores,
		},
		{
			source: twice,
			key: direct,
			ordinary: () =>
				twice.columns(['id']).where(eq(direct, 1)).orderBy('id').all(),
			matchingIds: [{ id: 10 }],
			scored: [
				{ id: 10, score: -0.000001 },
				{ id: 20, score: null },
			],
		},
		{
			source: twice,
			key: 'second.id',
			ordinary: () =>
				twice.columns(['id']).where(eq('second.id', 1)).orderBy('id').all(),
			matchingIds: [{ id: 20 }],
			scored: [
				{ id: 10, score: null },
				{ id: 20, score: -0.000001 },
			],
		},
		{
			source: literalDot,
			key: 'app.id',
			ordinary: () =>
				literalDot.columns(['id']).where(eq('app.id', 1)).orderBy('id').all(),
			matchingIds: [{ id: 10 }],
			scored: firstDocumentScores,
		},
	];
	for (const { source, key, ordinary, matchingIds, scored } of cases) {
		expect(await ordinary()).toStrictEqual(matchingIds);
		expect(
			await source
				.columns(['id'])
				.where(fts5Match({ table, key, query }))
				.orderBy('id')
				.all(),
		).toStrictEqual(matchingIds);
		expect(
			await source
				.columns(['id', fts5Score({ table, key, query })])
				.orderBy('id')
				.all(),
		).toStrictEqual(scored);
	}

	const shadowed = joined.join('labels', {
		as: 'documents',
		on: eq('folders.tagId', exprRef('documents.code')),
	});
	const values = batchValues(
		[
			[10, 20, 30],
			[2, 1, 1],
		],
		['fid', 'id'],
		['integer', 'integer'],
		{ alias: 'documents' },
	);
	const local = joined.join(values, {
		on: eq('folders.id', exprRef('documents.fid')),
	});
	const key = 'documents.id';
	// @ts-expect-error An untyped caller can name a column the alias does not own.
	const missingColumn = shadowed.where(eq(key, 1));
	await expect(missingColumn.all()).rejects.toThrow(
		'outside the declared columns of "labels"',
	);
	expect(
		await local.columns(['id']).where(eq(key, 1)).orderBy('id').all(),
	).toStrictEqual([{ id: 20 }, { id: 30 }]);
	const invalid: readonly SearchSource[] = [shadowed, local];
	for (const source of invalid) {
		await expect(
			source.columns(['id']).where(fts5Match({ table, key, query })).all(),
		).rejects.toThrow('visible declared integer column');
		await expect(
			source.columns(['id', fts5Score({ table, key, query })]).all(),
		).rejects.toThrow('visible declared integer column');
	}
});

test('runs FTS5 through query hooks and the native authorizer', async (test) => {
	const database = fts5Fixture(test);
	const options = { table: 'docs.search', key: 'documents.id', query: 'trail' };
	const before = vi.fn();
	const hooks = createHookManager().beforeQuery((context) => {
		before(context.intent.from);
		return {
			...context,
			intent: {
				...context.intent,
				where: {
					kind: 'expression',
					expr: fts5Match({ ...options, query: 'lake' }).intent,
				},
			},
		};
	});
	const adapter = createSqliteAdapter(database);
	const hooked = createOrm({ schema: fts5Schema, adapter, hooks });
	expect(
		await hooked
			.select('documents')
			.columns(['id'])
			.where(fts5Match(options))
			.all(),
	).toStrictEqual([{ id: 1002 }]);
	expect(before).toHaveBeenCalledExactlyOnceWith('documents');
	const orm = createOrm({ schema: fts5Schema, adapter });
	const receipt = vi.fn();
	database.setAuthorizer((action, name) => {
		if (action === constants.SQLITE_READ && name === 'docs.search') {
			receipt(name);
			return constants.SQLITE_DENY;
		}
		return constants.SQLITE_OK;
	});
	await expect(
		orm.select('documents').where(fts5Match(options)).all(),
	).rejects.toThrow(/prohibited|authorized/i);
	expect(receipt).toHaveBeenCalledWith('docs.search');
	expect(
		await orm.select('documents').columns(['id']).where(eq('id', 1002)).all(),
	).toStrictEqual([{ id: 1002 }]);
});

test('validates nominal enum predicates and uses rank to select written rows', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const definition = schema(
		{
			tasks: {
				id: { type: 'integer', primaryKey: true },
				phase: { type: 'text', dbType: { enum: 'status' } },
				other: { type: 'text', dbType: { enum: 'other_status' } },
				caption: 'text',
			},
		},
		undefined,
		undefined,
		{
			enums: {
				status: ['queued', 'active', 'done'],
				other_status: ['queued', 'active', 'done'],
			},
		},
	);
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	database.exec(`INSERT INTO tasks VALUES
		(1, 'active', 'active', 'active'),
		(2, 'done', 'done', 'done'),
		(3, 'queued', 'queued', 'queued')`);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
		unsupportedFeatures: 'error',
	});
	const prepare = vi.spyOn(database, 'prepare');
	const tasks = orm.select('tasks');
	await expect(tasks.where(eq('phase', 'Active')).all()).rejects.toThrow(
		'a label declared by the enum',
	);
	await expect(
		orm
			.insert('tasks')
			.values({ id: 4, phase: 'Active', other: 'active', caption: 'active' })
			.execute(),
	).rejects.toThrow('a label declared by the enum');
	await expect(tasks.where(eq('phase', ref('other'))).all()).rejects.toThrow(
		'different SQLite value types',
	);
	await expect(tasks.where(eq('caption', ref('phase'))).all()).rejects.toThrow(
		'different SQLite value types',
	);
	await expect(tasks.where(inArray('phase', ['active'])).all()).rejects.toThrow(
		'Enum membership',
	);
	await expect(
		tasks.orderBy('phase').cursorPaginate({ limit: 1 }),
	).rejects.toThrow('Cursor order by an enum');
	const phases = tasks.columns(['phase']);
	await expect(phases.unionAll(phases).orderBy('phase').all()).rejects.toThrow(
		'Compound ordering of a declared enum',
	);
	await expect(
		phases.distinctOn('phase').orderBy('phase').all(),
	).rejects.toThrow('DISTINCT ON ordered by a declared enum');
	expect(prepare).not.toHaveBeenCalled();
	const literalComparison = tasks
		.columns(['id'])
		.where(gt('phase', literal('active')));
	expect(await literalComparison.all()).toStrictEqual([{ id: 2 }]);
	expect(literalComparison.dump()).toMatchObject({
		sql: `SELECT "tasks"."id" FROM "main"."tasks" WHERE CASE "tasks"."phase" WHEN 'queued' THEN 0 WHEN 'active' THEN 1 WHEN 'done' THEN 2 END > CASE 'active' WHEN 'queued' THEN 0 WHEN 'active' THEN 1 WHEN 'done' THEN 2 END`,
		params: [],
	});
	prepare.mockClear();
	await expect(
		tasks.where(gt('phase', literal('Active'))).all(),
	).rejects.toThrow('a label declared by the enum');
	expect(prepare).not.toHaveBeenCalled();

	expect(
		await tasks
			.columns(['phase', count().as('n')])
			.groupBy(['phase'])
			.orderBy('phase')
			.all(),
	).toStrictEqual([
		{ phase: 'queued', n: 1n },
		{ phase: 'active', n: 1n },
		{ phase: 'done', n: 1n },
	]);

	const update = orm
		.update('tasks')
		.set({ caption: 'selected' })
		.where(gt('phase', 'active'))
		.returning(['id']);
	const dump = update.dump();
	expect([dump.sql, dump.params]).toStrictEqual([
		`UPDATE "main"."tasks" SET "caption" = $1 WHERE CASE "tasks"."phase" WHEN 'queued' THEN 0 WHEN 'active' THEN 1 WHEN 'done' THEN 2 END > CASE $2 WHEN 'queued' THEN 0 WHEN 'active' THEN 1 WHEN 'done' THEN 2 END RETURNING "tasks"."id" AS "id"`,
		['selected', 'active'],
	]);
	expect(await update.execute()).toStrictEqual([{ id: 2 }]);
	expect(
		await tasks.columns(['id', 'caption']).orderBy('id').all(),
	).toStrictEqual([
		{ id: 1, caption: 'active' },
		{ id: 2, caption: 'selected' },
		{ id: 3, caption: 'queued' },
	]);
	const inserted = await orm
		.insert('tasks')
		.values([
			{ id: 4, phase: 'done', other: 'active', caption: 'queued' },
			{ id: 5, phase: 'queued', other: 'queued', caption: 'done' },
		])
		.returning(['id', 'phase'])
		.execute();
	expect(inserted.sort((a, b) => a.id - b.id)).toStrictEqual([
		{ id: 4, phase: 'done' },
		{ id: 5, phase: 'queued' },
	]);
});

test('preserves ordinary scopes and captured labels in a model with a declared enum', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema(
		{
			nodes: { id, parent: { type: 'integer', nullable: true } },
			tasks: {
				phase: { type: 'text', dbType: { enum: 'status' }, primaryKey: true },
				caption: 'text',
			},
		},
		undefined,
		undefined,
		{ enums: { status: ['queued', 'active', 'done'] } },
	);
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	database.exec(`
		INSERT INTO nodes VALUES (1, NULL), (2, 1);
		INSERT INTO tasks VALUES ('queued', 'first'), ('done', 'later');
	`);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const nodes = orm.select('nodes');
	expect(
		await nodes
			.columns(['id'])
			.where(existsSubquery(nodes.where(eq('id', 1))))
			.orderBy('id')
			.all(),
	).toStrictEqual([{ id: 1 }, { id: 2 }]);
	expect(
		await orm
			.recursive('walk', {
				base: nodes.where(eq('id', 1)).columns(['id']),
				step: nodes
					.join('walk', {
						as: 'previous',
						on: eq('nodes.parent', exprRef('previous.id')),
					})
					.columns([exprRef('nodes.id').as('id')]),
			})
			.columns(['id'])
			.orderBy('id')
			.all(),
	).toStrictEqual([{ id: 1 }, { id: 2 }]);

	expect(
		await orm.nql`
		tasks | select phase, caption | order by phase | bind saved
		update tasks set phase = 'active' where phase = 'done' | select phase | bind written
		saved | select phase, caption
	`.all(),
	).toStrictEqual([
		{ phase: 'queued', caption: 'first' },
		{ phase: 'done', caption: 'later' },
	]);
	await orm
		.upsert('tasks')
		.values([
			{ phase: 'queued', caption: 'next' },
			{ phase: 'active', caption: 'now' },
		])
		.onConflict(['phase'])
		.doUpdate()
		.execute();
	expect(await orm.select('tasks').orderBy('phase').all()).toStrictEqual([
		{ phase: 'queued', caption: 'next' },
		{ phase: 'active', caption: 'now' },
	]);
});

test('uses the declaring enum model for issued reads and write predicates', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const archive = `archived_tasks_${'n'.repeat(60)}` as const;
	const shortArchive = archive.slice(0, 63);
	const id = { type: 'integer', primaryKey: true } as const;
	const phase = { type: 'text', dbType: { enum: 'status' } } as const;
	const definition = schema(
		{ tasks: { id, phase }, history: { id, phase }, [archive]: { id } },
		undefined,
		undefined,
		{ enums: { status: ['queued', 'active', 'held', 'done'] } },
	);
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	database.exec(`
		CREATE TABLE "${shortArchive}" (id INTEGER PRIMARY KEY);
		INSERT INTO "${shortArchive}" VALUES (1);
		INSERT INTO tasks VALUES (1, 'active');
		INSERT INTO history VALUES (1, 'held'), (2, 'queued');
	`);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const update = orm
		.update('tasks')
		.set({ phase: 'done' })
		.where(existsSubquery(orm.select(archive).where(eq('id', 1))))
		.returning(['id', 'phase']);
	expect(await update.execute()).toStrictEqual([]);
	expect(await orm.select('tasks').all()).toStrictEqual([
		{ id: 1, phase: 'active' },
	]);
	const alias =
		'archived_tasks_nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn_sq';
	expect(update.dump()).toMatchObject({
		sql: `UPDATE "main"."tasks" SET "phase" = $1 WHERE EXISTS (SELECT 1 FROM "main"."${archive}" AS "${alias}" WHERE "${alias}"."id" = $2) RETURNING "tasks"."id" AS "id", "tasks"."phase" AS "phase"`,
		params: ['done', 1n],
	});

	const history = orm.select('history').where(gt('phase', 'active'));
	const cte = orm
		.withCte('picked')
		.as(history.columns(['phase']))
		.query((base) => base.select('picked').columns(['phase']));
	const rank = {
		column: `CASE "history"."phase" WHEN 'queued' THEN 0 WHEN 'active' THEN 1 WHEN 'held' THEN 2 WHEN 'done' THEN 3 END`,
		value: `CASE $1 WHEN 'queued' THEN 0 WHEN 'active' THEN 1 WHEN 'held' THEN 2 WHEN 'done' THEN 3 END`,
	};
	expect(await cte.all()).toStrictEqual([{ phase: 'held' }]);
	expect(cte.dump()).toMatchObject({
		sql: `WITH "picked" AS (SELECT "history"."phase" FROM "main"."history" WHERE ${rank.column} > ${rank.value}) SELECT "picked"."phase" FROM "picked"`,
		params: ['active'],
	});
	const scalar = orm
		.select('tasks')
		.columns([history.columns(['id']).limit(1).asExpr('found')]);
	expect(await scalar.all()).toStrictEqual([{ found: 1 }]);
	expect(scalar.dump()).toMatchObject({
		sql: `SELECT (SELECT "history"."id" FROM "main"."history" WHERE ${rank.column} > ${rank.value} LIMIT 1) AS "found" FROM "main"."tasks"`,
		params: ['active'],
	});
});

test('plans issued reads through SQLite with their captured binding values', async (test) => {
	const database = new DatabaseSync(':memory:', { readBigInts: true });
	test.onTestFinished(() => database.close());
	database.exec('CREATE TABLE employees (id INTEGER PRIMARY KEY, data BLOB)');
	const definition = schema({
		employees: {
			id: { type: 'integer', primaryKey: true },
			data: { type: 'string', dbType: 'bytea' },
		},
	});
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: definition, adapter });
	const first = orm.select('employees').columns(['id']).where(eq('id', 1));
	const other = orm.select('employees').columns(['id']).where(eq('id', 2));
	const sql =
		'EXPLAIN QUERY PLAN SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1';
	const compoundSql = `${sql} UNION ALL SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $2`;
	const cteSql = `EXPLAIN QUERY PLAN WITH "picked" AS (${sql.slice('EXPLAIN QUERY PLAN '.length)}) SELECT "picked"."id" FROM "picked"`;
	const blobSql =
		'EXPLAIN QUERY PLAN SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."data" = $1';
	const bindings: unknown[] = [];
	const nativePrepare = database.prepare.bind(database);
	const prepare = vi.spyOn(database, 'prepare').mockImplementation((text) => {
		const native = nativePrepare(text);
		if (text.startsWith('EXPLAIN QUERY PLAN ')) {
			const all = native.all.bind(native);
			vi.spyOn(native, 'all').mockImplementation((...params) => {
				bindings.push([text, ...params]);
				return all(...params);
			});
		}
		return native;
	});
	function nativePlan(
		text: string,
		params: Record<string, bigint | Uint8Array>,
	) {
		const statement = nativePrepare(text);
		statement.setReadBigInts(false);
		return statement.all(params);
	}
	const lookup = nativePlan(sql, { $1: 1n });
	expect(await first.explain({ format: 'json' })).toEqual(lookup);
	const compound = first.unionAll(other);
	const compoundPlan = nativePlan(compoundSql, { $1: 1n, $2: 2n });
	expect(await compound.explain()).toBe(
		compoundPlan.map(({ detail }) => detail).join('\n'),
	);
	expect(await compound.explain({ format: 'json' })).toEqual(compoundPlan);
	const cte = orm
		.withCte('picked')
		.as(first)
		.query((from) => from.select('picked').columns(['id']));
	const compiledCte = adapter.compileCteQuery(cte.buildIntent(), {
		model: definition.model,
	});
	expect(await adapter.explain?.(compiledCte, { format: 'json' })).toEqual(
		nativePlan(cteSql, { $1: 1n }),
	);
	const binary = orm
		.select('employees')
		.columns(['id'])
		.where(eq('data', param(Uint8Array.of(1, 2))));
	const compiled = adapter.compile(binary.plan(), { model: definition.model });
	const publicBytes = compiled.parameters[0];
	if (!(publicBytes instanceof Uint8Array))
		throw new Error('Expected published bytes.');
	publicBytes.fill(9);
	expect(await adapter.explain?.(compiled)).toBe(
		nativePlan(blobSql, { $1: Uint8Array.of(1, 2) })
			.map(({ detail }) => detail)
			.join('\n'),
	);
	expect(
		prepare.mock.calls.filter(([text]) => text !== 'PRAGMA encoding'),
	).toStrictEqual([[sql], [compoundSql], [compoundSql], [cteSql], [blobSql]]);
	expect(bindings).toStrictEqual([
		[sql, { $1: 1n }],
		[compoundSql, { $1: 1n, $2: 2n }],
		[compoundSql, { $1: 1n, $2: 2n }],
		[cteSql, { $1: 1n }],
		[blobSql, { $1: Uint8Array.of(1, 2) }],
	]);

	const foreign = createSqliteAdapter(database).compile(first.plan(), {
		model: definition.model,
	});
	const write = adapter.compileInsert(
		{
			type: 'insert',
			table: 'employees',
			values: [{ id: 1 }],
			returning: ['id'],
		},
		{ model: definition.model },
	);
	const writeWithoutRows = adapter.compileInsert(
		{ type: 'insert', table: 'employees', values: [{ id: 2 }] },
		{ model: definition.model },
	);
	prepare.mockClear();
	await expect(first.explain({ analyze: true })).rejects.toThrow(
		'Omit analyze: true',
	);
	await expect(
		adapter.explain?.(compiled, { format: 'yaml' as 'text' }),
	).rejects.toThrow("format 'text' or 'json'");
	for (const query of [foreign, write, writeWithoutRows]) {
		await expect(adapter.explain?.(query)).rejects.toThrow(
			'a read compiled by this adapter',
		);
	}
	expect(prepare).not.toHaveBeenCalled();
});

test('runs the beforeQuery hook for a plan and steps the read only for execution', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const step = vi.fn(() => 'Ada');
	database.function('plan_receipt', step);
	database.exec('CREATE VIEW employees AS SELECT plan_receipt() AS name');
	const before = vi.fn();
	const after = vi.fn();
	const hooks = createHookManager()
		.beforeQuery((context) => {
			before(context.intent.from);
			return context;
		})
		.afterQuery((context, result) => {
			after(context.intent.from);
			return result;
		});
	const orm = createOrm({
		schema: schema({ employees: { name: 'text' } }),
		adapter: createSqliteAdapter(database),
		hooks,
	});
	const read = orm.select('employees').columns(['name']);
	const nativePlan = database
		.prepare(
			'EXPLAIN QUERY PLAN SELECT "employees"."name" FROM "main"."employees"',
		)
		.all();
	expect(nativePlan.length).toBeGreaterThan(0);
	expect(await read.explain()).toBe(
		nativePlan.map(({ detail }) => detail).join('\n'),
	);
	expect(before.mock.calls).toStrictEqual([['employees']]);
	expect(after).not.toHaveBeenCalled();
	expect(step).not.toHaveBeenCalled();
	expect(await read.all()).toStrictEqual([{ name: 'Ada' }]);
	expect(step).toHaveBeenCalledTimes(1);
	expect(after.mock.calls).toStrictEqual([['employees']]);
	before.mockClear();
	after.mockClear();
	step.mockClear();
	await expect(
		read.unionAll(read).explain({ format: 'json' }),
	).resolves.toBeInstanceOf(Array);
	expect(before.mock.calls).toStrictEqual([['employees']]);
	expect(after).not.toHaveBeenCalled();
	expect(step).not.toHaveBeenCalled();
});

test('only the issuing adapter can explain a read within a shared transaction', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE employees (id INTEGER PRIMARY KEY); INSERT INTO employees VALUES (1)',
	);
	const definition = schema({ employees: { id: 'integer' } });
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: definition, adapter });
	const plan = orm.select('employees').columns(['id']).plan();
	const rootRead = adapter.compile(plan, { model: definition.model });
	const prepare = vi.spyOn(database, 'prepare');
	const scopedRead = await adapter.transaction(async (scoped) => {
		const read = scoped.compile(plan, { model: definition.model });
		await expect(scoped.explain?.(read)).resolves.toEqual(
			expect.stringMatching(/\S/),
		);
		prepare.mockClear();
		await expect(scoped.explain?.(rootRead)).rejects.toThrow(
			'a read compiled by this adapter',
		);
		expect(prepare).not.toHaveBeenCalled();
		await expect(scoped.execute(rootRead)).resolves.toStrictEqual([{ id: 1 }]);
		await scoped.transaction(async (child) => {
			const local = child.compile(plan, { model: definition.model });
			await expect(child.explain?.(local)).resolves.toEqual(
				expect.stringMatching(/\S/),
			);
			prepare.mockClear();
			await expect(child.explain?.(read)).rejects.toThrow(
				'a read compiled by this adapter',
			);
			expect(prepare).not.toHaveBeenCalled();
		});
		return read;
	});
	prepare.mockClear();
	await expect(adapter.explain?.(scopedRead)).rejects.toThrow(
		'a read compiled by this adapter',
	);
	expect(prepare).not.toHaveBeenCalled();
});

test('limits the whole first read while after-query hooks can transform the full result', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER);
		INSERT INTO employees VALUES (1), (2);
		CREATE TABLE contractors (id INTEGER);
		INSERT INTO contractors VALUES (2), (3);`);
	const definition = schema({
		employees: { id: 'integer' },
		contractors: { id: 'integer' },
	});
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: definition, adapter });
	const ranked = (query: typeof orm) =>
		query
			.select('employees')
			.columns(['id'])
			.union(query.select('contractors').columns(['id']))
			.orderBy('id');
	const prepare = vi.spyOn(database, 'prepare');
	const prepared = () =>
		prepare.mock.calls.filter(([text]) => text !== 'PRAGMA encoding');
	const sql =
		'SELECT "employees"."id" FROM "main"."employees" UNION SELECT "contractors"."id" FROM "main"."contractors" ORDER BY 1 ASC NULLS LAST';
	await expect(ranked(orm).first()).resolves.toStrictEqual({ id: 1 });
	expect(prepared()).toStrictEqual([[`${sql} LIMIT 1`]]);
	prepare.mockClear();
	await expect(ranked(orm).limit(0).first()).resolves.toBeUndefined();
	expect(prepared()).toStrictEqual([[`${sql} LIMIT 0`]]);
	prepare.mockClear();
	await expect(ranked(orm).limit(2).first()).resolves.toStrictEqual({ id: 1 });
	expect(prepared()).toStrictEqual([[`${sql} LIMIT 1`]]);
	prepare.mockClear();
	const beforeTransform = vi.fn();
	const observed = vi.fn();
	const observers = createHookManager().observeAfterQuery(
		({ resultType }, rows) => {
			observed(resultType, rows);
		},
	);
	const hooks = observers.afterQuery(({ resultType }, rows) => {
		beforeTransform(resultType, rows);
		const reversed = structuredClone(rows);
		if (Array.isArray(reversed)) reversed.reverse();
		return reversed;
	});
	const hooked = createOrm({ schema: definition, adapter, hooks });
	await expect(ranked(hooked).first()).resolves.toStrictEqual({ id: 3 });
	expect(beforeTransform).toHaveBeenCalledExactlyOnceWith('first', [
		{ id: 1 },
		{ id: 2 },
		{ id: 3 },
	]);
	expect(observed).toHaveBeenCalledExactlyOnceWith('first', [
		{ id: 1 },
		{ id: 2 },
		{ id: 3 },
	]);
	expect(prepared()).toStrictEqual([[sql]]);
	prepare.mockClear();
	observed.mockClear();
	const observedOrm = createOrm({
		schema: definition,
		adapter,
		hooks: observers,
	});
	await expect(ranked(observedOrm).first()).resolves.toStrictEqual({ id: 1 });
	expect(observed).toHaveBeenCalledExactlyOnceWith('first', [
		{ id: 1 },
		{ id: 2 },
		{ id: 3 },
	]);
	expect(prepared()).toStrictEqual([[sql]]);
	// A written limit is sent as it is, under both kinds of hooks.
	for (const root of [hooked, observedOrm]) {
		prepare.mockClear();
		observed.mockClear();
		await ranked(root).limit(2).first();
		expect(prepared()).toStrictEqual([[`${sql} LIMIT 2`]]);
		expect(observed.mock.calls).toStrictEqual([
			['first', [{ id: 1 }, { id: 2 }]],
		]);
	}
});

test('executes and explains a three-leaf multiset with its original bindings in one native statement', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER);
		INSERT INTO employees VALUES (1), (1), (1), (2);
		CREATE TABLE contractors (id INTEGER);
		INSERT INTO contractors VALUES (1), (1), (3);`);
	const definition = schema({
		employees: { id: 'integer' },
		contractors: { id: 'integer' },
	});
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: definition, adapter });
	const employees = orm.select('employees').columns(['id']);
	const contractors = orm.select('contractors').columns(['id']);
	const query = employees
		.where(eq('id', 1))
		.unionAll(contractors.where(eq('id', 3)))
		.exceptAll(contractors.where(lt('id', 2)))
		.orderBy('id')
		.limit(2);
	const left =
		'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1 UNION ALL SELECT "contractors"."id" FROM "main"."contractors" WHERE "contractors"."id" = $2';
	const right =
		'SELECT "contractors"."id" FROM "main"."contractors" WHERE "contractors"."id" < $3';
	const ctes = `WITH "__dbsp_set_left"("__dbsp_set_value_0") AS (${left}), "__dbsp_set_right"("__dbsp_set_value_0") AS (${right})`;
	const tagged =
		'SELECT "__dbsp_set_value_0", 0 AS "__dbsp_set_side" FROM "__dbsp_set_left" UNION ALL SELECT "__dbsp_set_value_0", 1 AS "__dbsp_set_side" FROM "__dbsp_set_right"';
	const numbered = `${ctes} SELECT "__dbsp_set_value_0", "__dbsp_set_side", "row_number"() OVER (PARTITION BY "__dbsp_set_value_0", "__dbsp_set_side") AS "__dbsp_set_occurrence", "count"(*) FILTER (WHERE "__dbsp_set_side" = 1) OVER (PARTITION BY "__dbsp_set_value_0") AS "__dbsp_set_right_count" FROM (${tagged}) AS "__dbsp_tagged"`;
	const sql = `SELECT "__dbsp_set_value_0" AS "id" FROM (${numbered}) AS "__dbsp_numbered" WHERE "__dbsp_set_side" = 0 AND "__dbsp_set_occurrence" > "__dbsp_set_right_count" ORDER BY 1 ASC NULLS LAST LIMIT 2`;
	const nativePrepare = database.prepare.bind(database);
	const bindings = vi.fn();
	const prepare = vi.spyOn(database, 'prepare').mockImplementation((text) => {
		const statement = nativePrepare(text);
		const all = statement.all.bind(statement);
		vi.spyOn(statement, 'all').mockImplementation((...params) => {
			bindings(text, ...params);
			return all(...params);
		});
		return statement;
	});
	const prepared = () =>
		prepare.mock.calls.filter(([text]) => text !== 'PRAGMA encoding');
	const dump = query.dump();
	expect([dump.sql, dump.params]).toStrictEqual([sql, [1n, 3n, 2n]]);
	await expect(query.all()).resolves.toStrictEqual([{ id: 1 }, { id: 3 }]);
	const params = { $1: 1n, $2: 3n, $3: 2n };
	expect(prepared()).toStrictEqual([[sql]]);
	expect(bindings).toHaveBeenCalledExactlyOnceWith(sql, params);
	prepare.mockClear();
	bindings.mockClear();
	const explain = `EXPLAIN QUERY PLAN ${sql}`;
	const nativePlan = nativePrepare(explain).all(params);
	await expect(query.explain({ format: 'json' })).resolves.toEqual(nativePlan);
	expect(prepared()).toStrictEqual([[explain]]);
	expect(bindings).toHaveBeenCalledExactlyOnceWith(explain, params);
	prepare.mockClear();
	bindings.mockClear();
	await expect(query.explain({ analyze: true })).rejects.toThrow(
		'Omit analyze: true',
	);
	expect(prepare).not.toHaveBeenCalled();
	database.exec('DROP TABLE contractors');
	await expect(query.all()).rejects.toThrow('no such table: main.contractors');
	expect(prepared()).toStrictEqual([[sql]]);
	expect(bindings).not.toHaveBeenCalled();
	prepare.mockClear();
	database.exec(
		'CREATE VIEW contractors AS SELECT abs(-9223372036854775808) AS id',
	);
	await expect(query.all()).rejects.toThrow('integer overflow');
	expect(prepared()).toStrictEqual([[sql]]);
	expect(bindings).toHaveBeenCalledExactlyOnceWith(sql, params);
});

test('ranks declared rows with peer groups and PostgreSQL NULL placement', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER, team TEXT, band TEXT, units INTEGER);
		INSERT INTO employees VALUES (1, 'a', 'x', NULL), (2, 'a', 'x', 7), (3, 'a', 'x', 7), (4, 'a', 'x', 6),
		(5, 'a', 'y', 1), (6, 'b', 'x', 1);`);
	const orm = createOrm({
		schema: schema({
			employees: {
				id: 'integer',
				team: 'text',
				band: 'text',
				units: { type: 'integer', nullable: true },
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const { employees } = orm.tables;
	const ranked = orm
		.select('employees')
		.columns([
			'id',
			rowNumber()
				.partitionBy('team')
				.partitionBy(employees.band)
				.orderBy('units')
				.orderBy(employees.id)
				.as('line'),
			rank()
				.partitionBy('team', 'band')
				.orderBy('units', 'desc')
				.as('position'),
			denseRank()
				.partitionBy('team', 'band')
				.orderBy('units', 'desc')
				.as('peer', { js: 'number' }),
			wCount().as('total'),
		])
		.orderBy('id');
	const { sql, params } = ranked.dump();
	expect([sql, params]).toStrictEqual([
		'SELECT "employees"."id", "row_number"() OVER (PARTITION BY "employees"."team", "employees"."band" ORDER BY "employees"."units" ASC NULLS LAST, "employees"."id" ASC NULLS LAST) AS "line", "rank"() OVER (PARTITION BY "employees"."team", "employees"."band" ORDER BY "employees"."units" DESC NULLS FIRST) AS "position", "dense_rank"() OVER (PARTITION BY "employees"."team", "employees"."band" ORDER BY "employees"."units" DESC NULLS FIRST) AS "peer", "count"(*) OVER () AS "total" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		[],
	]);
	expect(await ranked.all()).toStrictEqual([
		{ id: 1, line: 4n, position: 1n, peer: 1, total: 6n },
		{ id: 2, line: 2n, position: 2n, peer: 2, total: 6n },
		{ id: 3, line: 3n, position: 2n, peer: 2, total: 6n },
		{ id: 4, line: 1n, position: 4n, peer: 3, total: 6n },
		{ id: 5, line: 1n, position: 1n, peer: 1, total: 6n },
		{ id: 6, line: 1n, position: 1n, peer: 1, total: 6n },
	]);
	expect(await ranked.first()).toStrictEqual({
		id: 1,
		line: 4n,
		position: 1n,
		peer: 1,
		total: 6n,
	});
	const byPosition = orm
		.select('employees')
		.columns([
			'id',
			rank()
				.partitionBy('team', 'band')
				.orderBy('units', 'desc')
				.as('position'),
		])
		.orderBy('position', 'desc')
		.orderBy('id');
	await expect(byPosition.all()).resolves.toStrictEqual([
		{ id: 4, position: 4n },
		{ id: 2, position: 2n },
		{ id: 3, position: 2n },
		{ id: 1, position: 1n },
		{ id: 5, position: 1n },
		{ id: 6, position: 1n },
	]);
});

test('preserves wildcard rows and names the collision with an undeclared physical column', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER, Position INTEGER);
		INSERT INTO employees VALUES (1, 20), (2, 10);`);
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({
		schema: schema({ employees: { id: 'integer' } }),
		adapter,
	});
	const employees = orm.select('employees');
	await expect(employees.orderBy('id').all()).resolves.toStrictEqual([
		{ id: 1, Position: 20n },
		{ id: 2, Position: 10n },
	]);
	const step = vi.fn();
	const nativePrepare = database.prepare.bind(database);
	const prepare = vi.spyOn(database, 'prepare').mockImplementation((sql) => {
		const statement = nativePrepare(sql);
		const all = statement.all.bind(statement);
		vi.spyOn(statement, 'all').mockImplementation((...params) => {
			step(sql);
			return all(...params);
		});
		return statement;
	});
	const declared = createOrm({
		schema: schema({ employees: { id: 'integer', Position: 'integer' } }),
		adapter,
	}).select('employees');
	await expect(
		declared.columns(['*', rowNumber().orderBy('id').as('Position')]).all(),
	).rejects.toThrow("conflicting public key 'Position'");
	expect(prepare).not.toHaveBeenCalled();
	const collision = employees
		.columns(['*', rowNumber().orderBy('id').as('Position')])
		.orderBy('Position');
	const expression =
		'"row_number"() OVER (ORDER BY "employees"."id" ASC NULLS LAST)';
	const sql = `SELECT "employees".*, ${expression} AS "Position" FROM "main"."employees" ORDER BY ${expression} ASC NULLS LAST`;
	const collisionDump = collision.dump();
	expect([collisionDump.sql, collisionDump.params]).toStrictEqual([sql, []]);
	await expect(collision.all()).rejects.toThrow(
		'Duplicate SQLite output "Position".',
	);
	expect(step).not.toHaveBeenCalled();
	expect(
		prepare.mock.calls.filter(([text]) => text !== 'PRAGMA encoding'),
	).toStrictEqual([[sql]]);
	const read = employees
		.columns(['*', rowNumber().orderBy('id').as('position')])
		.orderBy('position');
	const dump = read.dump();
	expect([dump.sql, dump.params]).toStrictEqual([
		`SELECT "employees".*, ${expression} AS "position" FROM "main"."employees" ORDER BY ${expression} ASC NULLS LAST`,
		[],
	]);
	await expect(read.all()).resolves.toStrictEqual([
		{ id: 1, Position: 20n, position: 1n },
		{ id: 2, Position: 10n, position: 2n },
	]);
	expect(step).toHaveBeenCalledExactlyOnceWith(dump.sql);
});

test('preserves window types through named and compound reads and grouped inputs', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER, team TEXT, units INTEGER, amount TEXT);
		INSERT INTO employees VALUES (1, 'a', 9, '9.00'), (2, 'a', 10, '9.00'), (3, 'b', NULL, '10.00');`);
	const orm = createOrm({
		schema: schema({
			employees: {
				id: 'integer',
				team: 'text',
				units: { type: 'integer', nullable: true },
				amount: { type: 'decimal', dbType: 'numeric(5,2)' },
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const read = orm.select('employees');
	const numbered = read.columns([
		'id',
		rowNumber().orderBy('id').as('row"number', { js: 'number' }),
	]);
	const named = orm
		.withCte('numbered')
		.as(numbered)
		.query((from) =>
			from
				.select('numbered')
				.columns(['id', 'row"number'])
				.where(gt('row"number', 1))
				.orderBy('row"number'),
		);
	const { sql, params } = named.dump();
	expect([sql, params]).toStrictEqual([
		'WITH "numbered" AS (SELECT "employees"."id", "row_number"() OVER (ORDER BY "employees"."id" ASC NULLS LAST) AS "row""number" FROM "main"."employees") SELECT "numbered"."id", "numbered"."row""number" FROM "numbered" WHERE "numbered"."row""number" > $1 ORDER BY "numbered"."row""number" ASC NULLS LAST',
		[1n],
	]);
	await expect(named.all()).resolves.toStrictEqual([
		{ id: 2, 'row"number': 2 },
		{ id: 3, 'row"number': 3 },
	]);
	const one = read
		.where(eq('id', 1))
		.columns([rowNumber().orderBy('id').as('first', { js: 'string' })]);
	const two = read
		.where(eq('id', 2))
		.columns([wCount().as('second', { js: 'string' })]);
	await expect(one.unionAll(two).all()).resolves.toStrictEqual([
		{ first: '1' },
		{ first: '1' },
	]);
	await expect(
		one.unionAll(read.columns([wCount().as('native')])).all(),
	).rejects.toThrow('Select matching types and numeric read options');
	await expect(
		read
			.columns([
				'team',
				rank().as('r'),
				denseRank().as('d'),
				wCount('team').as('groups'),
			])
			.groupBy(['team'])
			.orderBy('team')
			.all(),
	).resolves.toStrictEqual([
		{ team: 'a', r: 1n, d: 1n, groups: 2n },
		{ team: 'b', r: 1n, d: 1n, groups: 2n },
	]);
	const totals = read
		.columns(['team', sum('units').as('a.b')])
		.groupBy(['team']);
	await expect(
		orm
			.withCte('totals')
			.as(totals)
			.query((from) =>
				from
					.select('totals')
					.columns([
						'team',
						rowNumber().orderBy('totals.a.b', 'desc').as('rank'),
					])
					.orderBy('team'),
			)
			.all(),
	).resolves.toStrictEqual([
		{ team: 'a', rank: 2n },
		{ team: 'b', rank: 1n },
	]);
	const means = read.columns([
		'id',
		wAvg('units').partitionBy('amount').as('mean'),
	]);
	const numberMeans = read
		.where(lt('id', 3))
		.columns([
			wAvg('units').partitionBy('amount').as('mean', { js: 'number' }),
		]);
	await expect(numberMeans.all()).resolves.toStrictEqual([
		{ mean: 9.5 },
		{ mean: 9.5 },
	]);
	await expect(
		orm
			.withCte('means')
			.as(numberMeans)
			.query((from) => from.select('means').columns(['mean']))
			.all(),
	).resolves.toStrictEqual([{ mean: 9.5 }, { mean: 9.5 }]);
	await expect(numberMeans.unionAll(numberMeans).all()).resolves.toStrictEqual([
		{ mean: 9.5 },
		{ mean: 9.5 },
		{ mean: 9.5 },
		{ mean: 9.5 },
	]);
	const stringMeans = read.columns([
		wAvg('units').partitionBy('amount').as('mean', { js: 'string' }),
	]);
	await expect(numberMeans.unionAll(stringMeans).all()).rejects.toThrow(
		'Select matching types and numeric read options',
	);
	await expect(
		orm
			.withCte('means')
			.as(means)
			.query((from) =>
				from.select('means').columns(['id', 'mean']).where(isNull('mean')),
			)
			.all(),
	).resolves.toStrictEqual([{ id: 3, mean: null }]);
	await expect(
		orm
			.withCte('means')
			.as(means)
			.query((from) =>
				from
					.select('means')
					.columns(['id', 'mean'])
					.where(isNotNull('mean'))
					.orderBy('id'),
			)
			.all(),
	).resolves.toStrictEqual([
		{ id: 1, mean: '9.5000000000000000' },
		{ id: 2, mean: '9.5000000000000000' },
	]);
	const grouped = read
		.columns([
			'id',
			'team',
			wCount('id').partitionBy('team').orderBy('id').as('seen'),
		])
		.groupBy(['team', 'id'])
		.orderBy('id');
	const groupedDump = grouped.dump();
	expect([groupedDump.sql, groupedDump.params]).toStrictEqual([
		'SELECT "employees"."id", "employees"."team", "count"("employees"."id") OVER (PARTITION BY "employees"."team" ORDER BY "employees"."id" ASC NULLS LAST) AS "seen" FROM "main"."employees" GROUP BY "employees"."team", "employees"."id" ORDER BY "employees"."id" ASC NULLS LAST',
		[],
	]);
	await expect(grouped.all()).resolves.toStrictEqual([
		{ id: 1, team: 'a', seen: 1n },
		{ id: 2, team: 'a', seen: 2n },
		{ id: 3, team: 'b', seen: 1n },
	]);
});

test('resolves a joined window column from its range when a root column has the same name', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER, departmentId INTEGER, units INTEGER);
		CREATE TABLE departments (id INTEGER, units TEXT, wide INTEGER);
		INSERT INTO employees VALUES (1, 1, 100), (2, 2, 200);
		INSERT INTO departments VALUES (1, '2', 9223372036854775807), (2, '10', 10);`);
	const definition = schema({
		employees: {
			id: 'integer',
			departmentId: ref('departments', { as: 'department' }),
			units: 'integer',
		},
		departments: { id: 'integer', units: 'text', wide: 'bigint' },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const joined = orm.select('employees').join('department');
	const ranked = joined
		.columns([
			exprRef('employees.id').as('id'),
			wMin('department.units').as('lowest'),
			rank().orderBy('department.units').as('position'),
		])
		.orderBy('employees.id');
	const dump = ranked.dump();
	expect([dump.sql, dump.params]).toStrictEqual([
		'SELECT "employees"."id" AS "id", "min"("department"."units") OVER () AS "lowest", "rank"() OVER (ORDER BY "department"."units" ASC NULLS LAST) AS "position" FROM "main"."employees" JOIN "main"."departments" AS "department" ON "employees"."departmentId" = "department"."id" ORDER BY "employees"."id" ASC NULLS LAST',
		[],
	]);
	await expect(ranked.all()).resolves.toStrictEqual([
		{ id: 1, lowest: '10', position: 2n },
		{ id: 2, lowest: '10', position: 1n },
	]);
	await expect(
		joined
			.columns([
				lag('department.wide')
					.orderBy('employees.id')
					.as('previous', { js: 'number' }),
			])
			.all(),
	).rejects.toMatchObject({
		constructor: RangeError,
		message: 'Cannot convert SQLite bigint output "previous" to number.',
		cause: {
			constructor: RangeError,
			message: expect.stringContaining('outside Number.MAX_SAFE_INTEGER'),
		},
	});
});

test('refuses unsupported window inputs and query clauses before prepare', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE employees (id INTEGER, team TEXT, units INTEGER, amount TEXT, fixed TEXT, price REAL, doc TEXT, tags TEXT, active INTEGER)',
	);
	const orm = createOrm({
		schema: schema({
			employees: {
				id: 'integer',
				team: 'text',
				units: 'integer',
				amount: 'decimal',
				fixed: { type: 'decimal', dbType: 'numeric(5,2)' },
				price: { type: 'number', dbType: 'double precision' },
				doc: 'jsonb',
				tags: { type: 'text', dbType: 'text[]' },
				active: 'boolean',
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const prepare = vi.spyOn(database, 'prepare');
	const read = orm.select('employees');
	const ranked = read.columns(['team', rowNumber().orderBy('id').as('line')]);
	const sameName = read.columns([
		rowNumber().orderBy('id').as('N'),
		rowNumber().orderBy('id', 'desc').as('n'),
	]);
	const namedValue = exprRef('units').as('N');
	const namedWindow = rowNumber().orderBy('id').as('n');
	const cases = [
		[read.columns([lag('units').as('previous')]), 'Add .orderBy() to lag()'],
		[read.columns([lead('units').as('following')]), 'Add .orderBy() to lead()'],
		[
			read.columns([wAvg('price').as('mean')]),
			'Use an integer or decimal column for SUM or AVG',
		],
		[
			read.columns([wMax('amount').as('highest')]),
			'Use an integer, finite double, binary text, date, time or timestamp',
		],
		[
			read.columns([wMin('active').as('lowest')]),
			'Use an integer, finite double, binary text, date, time or timestamp',
		],
		[
			read.columns([rank().partitionBy('amount').as('n')]),
			'Partition by a scalar column with supported equality',
		],
		[
			read.columns([rank().partitionBy('doc').as('n')]),
			'Partition by a scalar column with supported equality',
		],
		[
			read.columns([rank().partitionBy('tags').as('n')]),
			'Partition by a scalar column with supported equality',
		],
		[sameName, 'Choose a distinct output name'],
		[sameName.orderBy('n'), 'Choose a distinct output name'],
		[
			read.columns([namedValue, namedWindow]).orderBy('n'),
			'Choose a distinct output name',
		],
		[
			read.columns([namedWindow, namedValue]).orderBy('n'),
			'Choose a distinct output name',
		],
		[
			read.columns([
				rowNumber().orderBy('id').as('x\uD800'),
				rowNumber().orderBy('id', 'desc').as('x\uFFFD'),
			]),
			'Use a named window builder',
		],
		[
			read.columns([
				exprRef('id').as('x\uD800'),
				rowNumber().orderBy('id').as('x\uFFFD'),
			]),
			'Use well-formed Unicode output names',
		],
		[
			read.columns([
				fn('coalesce', rowNumber().orderBy('id').as('n'), literal(0)).as(
					'nested',
				),
			]),
			'Invalid window expression',
		],
		[ranked.forUpdate(), 'Use forUpdate() without window outputs'],
		[
			read.columns([wCount('units').as('c')]).groupBy(['team']),
			'Include "units" in groupBy()',
		],
		[
			read.columns([rank().partitionBy('units').as('c')]).groupBy(['team']),
			'Include "units" in groupBy()',
		],
		[
			read.columns([rank().orderBy('units').as('c')]).groupBy(['team']),
			'Include "units" in groupBy()',
		],
		[
			read.columns([wAvg('units').as('mean', { js: 'bigint' })]),
			'Invalid numeric read option for SQLite window output',
		],
		[
			read.columns([
				lag('team').orderBy('id').as('previous', { js: 'number' }),
			]),
			'Invalid numeric read option for SQLite window output',
		],
	] as const;
	for (const [query, refusal] of cases)
		await expect(query.all()).rejects.toThrow(refusal);
	expect(prepare).not.toHaveBeenCalled();
});

test('validates the final window intent supplied by a query hook', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE employees (id INTEGER, units INTEGER); INSERT INTO employees VALUES (1, 4), (2, 9)',
	);
	const definition = schema({ employees: { id: 'integer', units: 'integer' } });
	const adapter = createSqliteAdapter(database);
	const receipt = vi.fn();
	const allowed = createHookManager().beforeQuery((context) => {
		receipt(context.intent.from);
		return {
			...context,
			intent: {
				...context.intent,
				select: {
					type: 'expressions',
					columns: [
						{
							kind: 'window',
							function: 'dense_rank',
							alias: 'ranked',
							over: { orderBy: [{ field: 'units', direction: 'desc' }] },
						},
					],
				},
			},
		};
	});
	const ranked = createOrm({ schema: definition, adapter, hooks: allowed })
		.select('employees')
		.orderBy('id');
	expect(await ranked.all()).toStrictEqual([{ ranked: 2n }, { ranked: 1n }]);
	expect(receipt.mock.calls).toStrictEqual([['employees']]);
	const prepare = vi.spyOn(database, 'prepare');
	const earlier = {
		kind: 'window',
		function: 'lag',
		alias: 'earlier',
		field: 'units',
		over: { orderBy: [{ field: 'id' }] },
	} as const;
	for (const window of [
		{ ...earlier, offset: 2 },
		{ ...earlier, defaultValue: 0 },
		{ ...earlier, alias: '' },
		{ ...earlier, over: { ...earlier.over, frame: { mode: 'rows' } } },
		{ ...earlier, frame: { mode: 'rows' } },
		{ ...earlier, over: { orderBy: [{ field: 'id', nulls: 'first' }] } },
		{ ...earlier, js: 'object' as 'number' },
		{
			kind: 'window',
			function: 'rank',
			alias: 'ranked',
			over: [] as unknown as typeof earlier.over,
		} as const,
		{
			...earlier,
			over: { orderBy: [{ field: 'id', direction: 'middle' as 'asc' }] },
		},
		{ ...earlier, over: { orderBy: Array(1) } },
		{ ...earlier, over: { ...earlier.over, partitionBy: Array(1) } },
	]) {
		const hooks = createHookManager().beforeQuery((context) => {
			receipt(window);
			return {
				...context,
				intent: {
					...context.intent,
					select: {
						type: 'expressions',
						columns: [window],
					},
				},
			};
		});
		await expect(
			createOrm({ schema: definition, adapter, hooks })
				.select('employees')
				.all(),
		).rejects.toThrow(
			'Use a named window builder with declared columns and its default frame and offset.',
		);
		expect(receipt).toHaveBeenLastCalledWith(window);
	}
	expect(prepare).not.toHaveBeenCalled();
});

test('reuses the exact callbacks across windows, grouped reads and borrowed handles', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER, units);
		INSERT INTO employees VALUES (1, 9), (2, 10), (3, NULL), (4, NULL), (5, 3), (6, 'bad storage');`);
	const aggregate = vi.spyOn(database, 'aggregate');
	const definition = schema({
		employees: { id: 'integer', units: { type: 'bigint', nullable: true } },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const other = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	expect(
		aggregate.mock.calls.map(([name, options]) => [name, options.directOnly]),
	).toStrictEqual([
		['dbsp_integer_sum', true],
		['dbsp_integer_avg', true],
		['dbsp_decimal_sum', true],
		['dbsp_decimal_avg', true],
		['dbsp_decimal_min', true],
		['dbsp_decimal_max', true],
	]);
	const native = database.prepare(`SELECT id,
		dbsp_integer_sum(units) OVER step AS total, dbsp_integer_avg(units) OVER step AS mean
		FROM employees WHERE id < 6 WINDOW step AS (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) ORDER BY id`);
	expect(native.all().map((row) => ({ ...row }))).toStrictEqual([
		{ id: 1, total: '9', mean: '9.0000000000000000' },
		{ id: 2, total: '19', mean: '9.5000000000000000' },
		{ id: 3, total: '10', mean: '10.0000000000000000' },
		{ id: 4, total: null, mean: null },
		{ id: 5, total: '3', mean: '3.0000000000000000' },
	]);
	const read = orm.select('employees').columns([wSum('units').as('total')]);
	await expect(read.all()).rejects.toThrow();
	await expect(read.where(eq('id', 2)).all()).resolves.toStrictEqual([
		{ total: '10' },
	]);
	await expect(
		other
			.select('employees')
			.columns([avg('units').as('mean')])
			.where(lt('id', 5))
			.all(),
	).resolves.toStrictEqual([{ mean: '9.5000000000000000' }]);
	database.exec(
		'CREATE VIEW unsafe_sum AS SELECT dbsp_integer_sum(units) AS total FROM employees',
	);
	expect(() => database.prepare('SELECT total FROM unsafe_sum')).toThrow(
		'unsafe use of dbsp_integer_sum()',
	);
});

test('preserves stored decimal extrema and drops a departed scale from a moving frame', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE prices (id INTEGER, value TEXT);
		INSERT INTO prices VALUES (1, '1.000'), (2, '2.000'), (3, '10'), (4, NULL), (5, '0.0'),
			(6, '1.0'), (7, '1.00'), (8, '0');`);
	database
		.prepare('INSERT INTO prices VALUES (9, ?)')
		.run(`-0.${'0'.repeat(1001)}1`);
	const orm = createOrm({
		schema: schema({
			prices: { id: 'integer', value: { type: 'decimal', nullable: true } },
		}),
		adapter: createSqliteAdapter(database),
	});
	const moving = orm.sql(
		`SELECT id, dbsp_decimal_sum(value) OVER step AS total, dbsp_decimal_avg(value) OVER step AS mean
		FROM prices WHERE id < 6 WINDOW step AS (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) ORDER BY id`,
		[],
		{ bigintReads: { id: 'number' } },
	);
	expect(await moving.all()).toStrictEqual([
		{ id: 1, total: '1.000', mean: '1.00000000000000000000' },
		{ id: 2, total: '3.000', mean: '1.5000000000000000' },
		{ id: 3, total: '12.000', mean: '6.0000000000000000' },
		{ id: 4, total: '10', mean: '10.0000000000000000' },
		{ id: 5, total: '0.0', mean: '0.00000000000000000000' },
	]);
	const read = orm
		.select('prices')
		.columns([
			min('value').as('low'),
			max('value').as('high'),
			avg('value').as('mean'),
			sum('value').as('total'),
		]);
	const tied = await read.where(inArray('id', [6, 7])).first();
	expect(tied?.total).toBe('2.00');
	expect(['1.0', '1.00']).toContain(tied?.low);
	expect(['1.0', '1.00']).toContain(tied?.high);
	const tiny = await read.where(gt('id', 7)).first();
	expect(tiny?.mean).toBe(`0.${'0'.repeat(1000)}`);
	expect(await read.where(eq('id', 4)).all()).toStrictEqual([
		{ low: null, high: null, mean: null, total: null },
	]);
	database.exec(
		'CREATE VIEW decimal_totals AS SELECT dbsp_decimal_sum(value) AS total FROM prices',
	);
	expect(() => database.prepare('SELECT total FROM decimal_totals')).toThrow(
		'unsafe use of dbsp_decimal_sum()',
	);
});

test('returns stored REAL values and decodes time and UTC extrema with offset outputs', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE employees (id INTEGER, instant TEXT, civil TEXT, clock TEXT, units REAL, note TEXT)',
	);
	const insert = database.prepare(
		'INSERT INTO employees VALUES (?, ?, ?, ?, ?, ?)',
	);
	insert.run(
		1,
		'2024-01-01T10:00:00.123900Z',
		'2024-01-01T10:00:00.123900',
		'10:00:00.123900',
		-0,
		'late',
	);
	insert.run(
		2,
		'2024-01-01T10:00:00.123100Z',
		'2024-01-01T10:00:00.123100',
		'10:00:00.123100',
		-0.05,
		'early',
	);
	const orm = createOrm({
		schema: schema({
			employees: {
				id: 'integer',
				instant: 'timestamp',
				civil: { type: 'date', dbType: 'timestamp' },
				clock: { type: 'string', dbType: 'time' },
				units: { type: 'number', dbType: 'double precision' },
				note: 'text',
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const read = orm
		.select('employees')
		.columns([
			'id',
			'units',
			wMin('clock').as('clock'),
			wMax('instant').as('latest'),
			wMin('units').as('low'),
			wMax('units').as('high'),
			lag('note').orderBy('instant').as('previous'),
			lead('units').orderBy('instant').as('next'),
		])
		.orderBy('id');
	await expect(read.all()).resolves.toStrictEqual([
		{
			id: 1,
			units: 0,
			clock: '10:00:00.1231',
			latest: new Date('2024-01-01T10:00:00.123Z'),
			low: -0.05,
			high: 0,
			previous: 'early',
			next: null,
		},
		{
			id: 2,
			units: -0.05,
			clock: '10:00:00.1231',
			latest: new Date('2024-01-01T10:00:00.123Z'),
			low: -0.05,
			high: 0,
			previous: null,
			next: 0,
		},
	]);
	const extrema = orm
		.select('employees')
		.columns([
			'id',
			wMax('instant').as('latest'),
			wMax('civil').as('localLatest'),
		]);
	const latest = orm
		.withCte('extrema')
		.as(extrema)
		.query((from) =>
			from
				.select('extrema')
				.columns(['id'])
				.where(
					and(
						eq('latest', '2024-01-01T10:00:00.123900Z'),
						eq('localLatest', '2024-01-01T10:00:00.123900'),
					),
				)
				.orderBy('id'),
		);
	await expect(latest.all()).resolves.toStrictEqual([{ id: 1 }, { id: 2 }]);
	const dump = latest.dump();
	expect([dump.sql, dump.params]).toStrictEqual([
		'WITH "extrema" AS (SELECT "employees"."id", "max"("employees"."instant") OVER () AS "latest", "max"("employees"."civil") OVER () AS "localLatest" FROM "main"."employees") SELECT "extrema"."id" FROM "extrema" WHERE "extrema"."latest" = $1 AND "extrema"."localLatest" = $2 ORDER BY "extrema"."id" ASC NULLS LAST',
		['2024-01-01T10:00:00.123900Z', '2024-01-01T10:00:00.123900'],
	]);
});

test('checks UNION ALL arm shape, issued scope and positional decoding before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`CREATE TABLE employees (id INTEGER, small INTEGER, total BIGINT, textTotal BIGINT,
			amount TEXT, wideAmount TEXT, scaledAmount TEXT, note TEXT, data BLOB);
			INSERT INTO employees VALUES (1, 1, 9007199254740993, 9007199254740993, '2.50', '2.50', '2.500', 'Ada', X'0102');`);
		const definition = schema({
			employees: {
				id: 'integer',
				small: { type: 'integer', dbType: 'smallint' },
				total: 'bigint',
				textTotal: { type: 'bigint', js: 'string' },
				amount: { type: 'decimal', dbType: 'numeric(5,2)' },
				wideAmount: { type: 'decimal', dbType: 'numeric(6,2)' },
				scaledAmount: { type: 'decimal', dbType: 'numeric(5,3)' },
				note: 'text',
				data: { type: 'string', dbType: 'bytea' },
			},
		});
		const adapter = createSqliteAdapter(database);
		const orm = createOrm({ schema: definition, adapter });
		const foreign = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const otherModel = createOrm({
			schema: schema(definition.definition),
			adapter,
		});
		const prepare = vi.spyOn(database, 'prepare');
		const read = orm.select('employees');
		const ids = read.columns(['id']);
		const total = read.columns([exprRef('total').as('value')]);
		const asBigint = read.columns([
			exprRef('total').as('other', { js: 'bigint' }),
		]);
		const asText = read.columns([
			exprRef('total').as('other', { js: 'string' }),
		]);
		const ordinary = ids.unionAll(ids);
		const scopeRefusal = 'Build all arms from the same ORM scope';
		const shapeRefusal = 'Remove the modifier or run that read separately.';
		const codecRefusal = 'Select matching types and numeric read options';
		const arityRefusal = 'Select the same number of named outputs';
		const cases = [
			[ids.unionAll(foreign.select('employees').columns(['id'])), scopeRefusal],
			[
				ids.unionAll(otherModel.select('employees').columns(['id'])),
				scopeRefusal,
			],
			[ids.unionAll(read.columns(['id', 'note'])), arityRefusal],
			[read.columns(['id', 'note']).unionAll(ids), arityRefusal],
			[
				ids.unionAll(read),
				'Select named columns and give expressions an alias',
			],
			[
				ids.unionAll(read.columns([op('+', exprRef('id'), 1)])),
				'Select named columns and give expressions an alias',
			],
			[
				ids.unionAll(read.columns([fn('coalesce', exprRef('id'))])),
				'Select named columns and give expressions an alias',
			],
			[
				ids.unionAll(
					read.columns([exprRef('id').as('same'), exprRef('total').as('same')]),
				),
				"conflicting public key 'same'",
			],
			[total.unionAll(asText), codecRefusal],
			[
				read.columns(['total']).unionAll(read.columns(['textTotal'])),
				codecRefusal,
			],
			[ids.unionAll(read.columns(['note'])), codecRefusal],
			[ids.unionAll(read.columns(['small'])), codecRefusal],
			[
				read.columns(['amount']).unionAll(read.columns(['wideAmount'])),
				codecRefusal,
			],
			[
				read
					.columns(['id', 'amount'])
					.unionAll(read.columns(['id', 'scaledAmount'])),
				'incompatible storage or read options at output 2',
			],
			[
				read
					.columns(['amount'])
					.unionAll(
						read.columns([exprRef('amount').as('a', { js: 'number' })]),
					),
				codecRefusal,
			],
			[
				ids
					.unionAll(foreign.select('employees').columns(['id']))
					.exceptAll(ids),
				scopeRefusal,
			],
			[ids.unionAll(ids.orderBy('id')).intersectAll(ids), shapeRefusal],
		] as const;
		for (const [query, message] of cases)
			expect(() => query.dump(), message).toThrow(message);
		for (const arm of [
			ids.orderBy('id'),
			ids.limit(0),
			ids.offset(0),
			ids.forUpdate(),
		]) {
			expect(() => ids.unionAll(arm).dump()).toThrow(shapeRefusal);
			expect(() => arm.unionAll(ids).dump()).toThrow(shapeRefusal);
		}
		for (const [tail, error] of [
			[{ limit: -1 }, 'nonnegative safe integer'],
			[{ offset: -1 }, 'nonnegative safe integer'],
			[{ limit: 1.5 }, 'nonnegative safe integer'],
			[{ offset: 1.5 }, 'nonnegative safe integer'],
			[{ limit: Number.MAX_SAFE_INTEGER + 1 }, 'nonnegative safe integer'],
			[{ offset: Number.MAX_SAFE_INTEGER + 1 }, 'nonnegative safe integer'],
			[{ orderBy: [] }, 'nonempty list'],
			[
				{ orderBy: { field: 'id', direction: 'asc' } as never },
				'nonempty list',
			],
			[
				{ orderBy: [{ field: 'id', direction: 'up' as 'asc' }] },
				'Use asc or desc',
			],
			[
				{ orderBy: Array<{ field: string; direction: 'asc' }>(1) },
				'Use asc or desc',
			],
			[
				{
					orderBy: [
						{
							field: 'id',
							direction: 'asc',
							// Simulate a JavaScript caller passing a malformed direct intent.
							expression: exprRef('id').intent as never,
						},
					],
				},
				'a named output, not an expression',
			],
			[
				{
					orderBy: [
						{ field: 'id', direction: 'asc', nulls: 'middle' as 'first' },
					],
				},
				'first or last',
			],
			[
				{ orderBy: [{ field: 1 as unknown as string, direction: 'asc' }] },
				"Cannot order a set operation by '1'",
			],
			[
				{ orderBy: [{ field: '1', direction: 'asc' }] },
				"Cannot order a set operation by '1'",
			],
			[
				{ orderBy: [{ field: 'ID', direction: 'asc' }] },
				"Cannot order a set operation by 'ID'",
			],
		] as const) {
			const issued = { ...ordinary.intent, ...tail };
			expect(() =>
				adapter.compileSetOperation(issued, definition.model),
			).toThrow(error);
			for (const side of ['left', 'right'] as const)
				expect(() =>
					adapter.compileSetOperation(
						{ ...ordinary.intent, [side]: issued },
						definition.model,
					),
				).toThrow(error);
		}
		for (const [tail, expected] of [
			[{ offset: 0 }, 'LIMIT -1 OFFSET 0'],
			[{ limit: Number.MAX_SAFE_INTEGER }, 'LIMIT 9007199254740991'],
			[{ offset: Number.MAX_SAFE_INTEGER }, 'LIMIT -1 OFFSET 9007199254740991'],
		] as const) {
			const compiled = adapter.compileSetOperation(
				{ ...ordinary.intent, ...tail },
				definition.model,
			);
			expect([compiled.sql, compiled.parameters]).toStrictEqual([
				`SELECT "employees"."id" FROM "main"."employees" UNION ALL SELECT "employees"."id" FROM "main"."employees" ${expected}`,
				[],
			]);
		}
		const scalar = ids.asExpr('unplanned').intent;
		if (scalar.kind !== 'subquery')
			throw new Error('Expected the query body of a scalar expression.');
		const namedScope = (
			ids as typeof ids & {
				buildRelationalReadIntent(
					path: string,
					names: readonly string[],
				): QueryIntent;
			}
		).buildRelationalReadIntent('set operation', ['named']);
		for (const right of [
			{ ...ordinary.intent.right },
			scalar.query,
			namedScope,
		])
			expect(() =>
				adapter.compileSetOperation(
					{ ...ordinary.intent, right },
					definition.model,
				),
			).toThrow(scopeRefusal);
		expect(prepare).not.toHaveBeenCalled();
		await orm.transaction(async (tx) => {
			const txRead = tx.select('employees').columns(['id']);
			expect(() => ids.unionAll(txRead).dump()).toThrow(scopeRefusal);
			await tx.transaction(async (savepoint) => {
				const nested = savepoint.select('employees').columns(['id']);
				expect(() => txRead.unionAll(nested).dump()).toThrow(scopeRefusal);
				expect(await nested.unionAll(nested).all()).toStrictEqual([
					{ id: 1 },
					{ id: 1 },
				]);
			});
		});
		const equivalent = total.unionAll(asBigint);
		expect([equivalent.dump().sql, equivalent.dump().params]).toStrictEqual([
			'SELECT "total" AS "value" FROM "main"."employees" UNION ALL SELECT "total" AS "other" FROM "main"."employees"',
			[],
		]);
		expect(await equivalent.all()).toStrictEqual([
			{ value: 9007199254740993n },
			{ value: 9007199254740993n },
		]);
		const repeated = read.columns(['id', 'id']).unionAll(ids);
		expect([repeated.dump().sql, repeated.dump().params]).toStrictEqual([
			'SELECT "employees"."id" FROM "main"."employees" UNION ALL SELECT "employees"."id" FROM "main"."employees"',
			[],
		]);
		expect(await repeated.all()).toStrictEqual([{ id: 1 }, { id: 1 }]);
		const decimal = read
			.columns(['amount'])
			.unionAll(read.columns([exprRef('amount').as('a', { js: 'string' })]));
		expect([decimal.dump().sql, decimal.dump().params]).toStrictEqual([
			'SELECT "employees"."amount" FROM "main"."employees" UNION ALL SELECT "amount" AS "a" FROM "main"."employees"',
			[],
		]);
		expect(await decimal.all()).toStrictEqual([
			{ amount: '2.50' },
			{ amount: '2.50' },
		]);
		const caseDistinct = read
			.columns([exprRef('id').as('name'), exprRef('total').as('Name')])
			.unionAll(read.columns(['id', 'total']));
		expect([caseDistinct.dump().sql, caseDistinct.dump().params]).toStrictEqual(
			[
				'SELECT "id" AS "name", "total" AS "Name" FROM "main"."employees" UNION ALL SELECT "employees"."id", "employees"."total" FROM "main"."employees"',
				[],
			],
		);
		expect(await caseDistinct.all()).toStrictEqual([
			{ name: 1, Name: 9007199254740993n },
			{ name: 1, Name: 9007199254740993n },
		]);
		const membership = ids.unionAll(
			ids.where(inSubquery('id', foreign.select('employees').columns(['id']))),
		);
		expect([membership.dump().sql, membership.dump().params]).toStrictEqual([
			'SELECT "employees"."id" FROM "main"."employees" UNION ALL SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" IN (SELECT "employees_subq_0"."id" FROM "main"."employees" AS "employees_subq_0")',
			[],
		]);
		expect(await membership.all()).toStrictEqual([{ id: 1 }, { id: 1 }]);
		const binary = ids.where(eq('data', param(Uint8Array.from([1, 2]))));
		const right = binary.unionAll(ids.where(eq('id', 1)));
		const captured = adapter.compileSetOperation(
			{ ...ordinary.intent, right: right.intent },
			definition.model,
		);
		expect([captured.sql, captured.parameters]).toStrictEqual([
			'SELECT "employees"."id" FROM "main"."employees" UNION ALL SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."data" = $1 UNION ALL SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $2',
			[Uint8Array.from([1, 2]), 1n],
		]);
		const bytes = captured.parameters[0];
		if (!(bytes instanceof Uint8Array))
			throw new Error('Expected the published byte binding.');
		bytes.fill(0);
		expect(await adapter.execute(captured)).toStrictEqual([
			{ id: 1 },
			{ id: 1 },
			{ id: 1 },
		]);
	} finally {
		database.close();
	}
});

test('orders exact left-arm names and applies equality rules only when rows are compared', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER, score INTEGER, detail jsonb_text);
		CREATE TABLE contractors (id INTEGER, score INTEGER);
		INSERT INTO employees VALUES (1,9,'{"team":"A"}'),(2,3,'{"team":"B"}');
		INSERT INTO contractors VALUES (1,9),(3,7);`);
	const definition = schema({
		employees: { id: 'integer', score: 'integer', detail: 'jsonb' },
		contractors: { id: 'integer', score: 'integer' },
	});
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: definition, adapter });
	const read = orm.select('employees');
	const first = read
		.columns([exprRef('id').as('id"name'), exprRef('score').as('1')])
		.where(eq('id', 1));
	const second = read
		.columns([exprRef('id').as('otherId'), exprRef('score').as('otherScore')])
		.where(eq('id', 2));
	const numericName = first
		.union(second)
		.orderBy('1')
		.orderBy('id"name', 'desc');
	const namedDump = numericName.dump();
	expect([namedDump.sql, namedDump.params]).toStrictEqual([
		'SELECT "id" AS "id""name", "score" AS "1" FROM "main"."employees" WHERE "employees"."id" = $1 UNION SELECT "id" AS "otherId", "score" AS "otherScore" FROM "main"."employees" WHERE "employees"."id" = $2 ORDER BY 2 ASC NULLS LAST, 1 DESC NULLS FIRST',
		[1n, 2n],
	]);
	await expect(numericName.all()).resolves.toStrictEqual([
		{ 'id"name': 2, '1': 3 },
		{ 'id"name': 1, '1': 9 },
	]);
	const contractors = orm.select('contractors').where(eq('id', 1));
	const joined = read
		.join('contractors', {
			on: eq('employees.score', exprRef('contractors.id')),
		})
		.columns(['id', 'score'])
		.unionAll(
			contractors.columns([
				exprRef('id').as('otherId'),
				exprRef('score').as('id'),
			]),
		)
		.orderBy('id')
		.limit(2);
	expect([joined.dump().sql, joined.dump().params]).toStrictEqual([
		'SELECT "employees"."id", "employees"."score" FROM "main"."employees" JOIN "main"."contractors" AS "contractors" ON "employees"."score" = "contractors"."id" UNION ALL SELECT "id" AS "otherId", "score" AS "id" FROM "main"."contractors" WHERE "contractors"."id" = $1 ORDER BY 1 ASC NULLS LAST LIMIT 2',
		[1n],
	]);
	await expect(joined.all()).resolves.toStrictEqual([
		{ id: 1, score: 9 },
		{ id: 2, score: 3 },
	]);
	const repeated = read
		.columns([exprRef('id').as('copy'), 'id'])
		.where(eq('id', 2))
		.union(contractors.columns(['id', 'score']))
		.orderBy('id')
		.limit(1);
	expect([repeated.dump().sql, repeated.dump().params]).toStrictEqual([
		'SELECT "id" AS "copy", "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $1 UNION SELECT "contractors"."id", "contractors"."score" FROM "main"."contractors" WHERE "contractors"."id" = $2 ORDER BY 2 ASC NULLS LAST LIMIT 1',
		[2n, 1n],
	]);
	await expect(repeated.all()).resolves.toStrictEqual([{ copy: 2, id: 2 }]);
	const privateName = read.columns([exprRef('id').as('__dbsp_set_side')]);
	await expect(
		privateName.intersectAll(privateName).orderBy('__dbsp_set_side').all(),
	).resolves.toStrictEqual([{ __dbsp_set_side: 1 }, { __dbsp_set_side: 2 }]);
	const erasableName = read.columns([exprRef('id').as('true')]);
	const secondErasableName = read
		.columns([exprRef('id').as('FALSE')])
		.where(eq('id', 1));
	const common = erasableName.intersectAll(secondErasableName);
	const remaining = erasableName.exceptAll(secondErasableName);
	await expect(common.all()).resolves.toStrictEqual([{ true: 1 }]);
	await expect(remaining.all()).resolves.toStrictEqual([{ true: 2 }]);
	await expect(
		secondErasableName.intersectAll(erasableName).all(),
	).resolves.toStrictEqual([{ FALSE: 1 }]);
	const matching = erasableName.where(eq('id', 1));
	await expect(
		matching.unionAll(matching).limit(1).intersectAll(secondErasableName).all(),
	).resolves.toStrictEqual([{ true: 1 }]);
	const rawDocuments = read.columns(['id', 'detail']);
	const documents = rawDocuments
		.where(eq('id', 2))
		.unionAll(rawDocuments.where(eq('id', 1)))
		.orderBy('id');
	const documentDump = documents.dump();
	expect([documentDump.sql, documentDump.params]).toStrictEqual([
		'SELECT "employees"."id", "employees"."detail" FROM "main"."employees" WHERE "employees"."id" = $1 UNION ALL SELECT "employees"."id", "employees"."detail" FROM "main"."employees" WHERE "employees"."id" = $2 ORDER BY 1 ASC NULLS LAST',
		[2n, 1n],
	]);
	await expect(documents.all()).resolves.toStrictEqual([
		{ id: 1, detail: { team: 'A' } },
		{ id: 2, detail: { team: 'B' } },
	]);
	const folded = read
		.columns([exprRef('id').as('Name'), exprRef('score').as('name')])
		.where(eq('id', 1));
	const prepare = vi.spyOn(database, 'prepare');
	const sameValues = read
		.columns([exprRef('id').as('otherId'), exprRef('score').as('otherScore')])
		.where(eq('id', 1));
	const foldedFirst = folded.unionAll(sameValues).unionAll(sameValues);
	await expect(foldedFirst.first()).resolves.toStrictEqual({
		Name: 1,
		name: 9,
	});
	expect(
		prepare.mock.calls.filter(([text]) => text !== 'PRAGMA encoding'),
	).toStrictEqual([
		[
			'SELECT "id" AS "Name", "score" AS "name" FROM "main"."employees" WHERE "employees"."id" = $1 UNION ALL SELECT "id" AS "otherId", "score" AS "otherScore" FROM "main"."employees" WHERE "employees"."id" = $2 UNION ALL SELECT "id" AS "otherId", "score" AS "otherScore" FROM "main"."employees" WHERE "employees"."id" = $3 LIMIT 1',
		],
	]);
	prepare.mockClear();
	await expect(folded.unionAll(second).orderBy('Name').all()).rejects.toThrow(
		'collides after folding',
	);
	await expect(first.union(second).orderBy('otherId').all()).rejects.toThrow(
		"Cannot order a set operation by 'otherId'",
	);
	for (const query of [
		rawDocuments
			.where(eq('id', 2))
			.union(rawDocuments.where(eq('id', 1)))
			.orderBy('id'),
		rawDocuments.intersect(rawDocuments),
		rawDocuments.except(rawDocuments),
		rawDocuments.intersectAll(rawDocuments),
		rawDocuments.exceptAll(rawDocuments),
	])
		await expect(query.all()).rejects.toThrow(
			'Use unionAll() or compare the values',
		);
	const malformed = read.columns([
		exprRef('id').as('\uD800'),
		exprRef('score').as('\uFFFD'),
	]);
	for (const [arm, message] of [
		[folded, invalidOperation('collides after folding')],
		[
			malformed,
			invalidOperation('Use well-formed Unicode output names without NUL'),
		],
	] as const) {
		await expect(arm.exceptAll(second).all()).rejects.toThrow(message);
		await expect(first.intersectAll(arm).all()).rejects.toThrow(message);
		expect(() =>
			adapter.compileSetOperation(
				{ ...first.union(second).intent, right: arm.union(second).intent },
				definition.model,
			),
		).toThrow(message);
	}
	expect(prepare).not.toHaveBeenCalled();
});

test('validates equality types and both written BETWEEN bounds before preparing', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE employees (id INTEGER); INSERT INTO employees VALUES (1), (2)',
	);
	const orm = createOrm({
		schema: schema({
			employees: {
				id: 'integer',
				json: { type: 'json', dbType: 'json' },
				jsonb: 'jsonb',
				labels: { type: 'text', dbType: 'text[]' },
				unscaled: 'decimal',
				floating: { type: 'number', dbType: 'double precision' },
				address: 'uuid',
				payload: { type: 'string', dbType: 'bytea' },
				day: 'date',
				clock: 'time',
				civil: { type: 'timestamp', dbType: 'timestamp without time zone' },
				instant: { type: 'timestamp', dbType: 'timestamptz' },
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const read = orm.select('employees');
	const prepare = vi.spyOn(database, 'prepare');
	for (const field of [
		'json',
		'jsonb',
		'labels',
		'unscaled',
		'floating',
		'payload',
	] as const) {
		const arm = read.columns([field]);
		await expect(arm.union(arm).all()).rejects.toThrow(
			`Set operation equality of "${field}"`,
		);
	}
	const range = { kind: 'range', operator: 'between' } as const;
	for (const [field, value, message] of [
		['id', 2, 'Supply both lower and upper bounds'],
		['id', { lower: 1 }, 'Supply both lower and upper bounds'],
		['id', { upper: 2 }, 'Supply both lower and upper bounds'],
		[
			'id',
			{ lower: param(undefined), upper: 2 },
			'Supply both lower and upper bounds',
		],
		[
			'id',
			{ lower: 1, upper: param(undefined) },
			'Supply both lower and upper bounds',
		],
		['json', { lower: '1', upper: '2' }, 'JSON'],
		['jsonb', { lower: '1', upper: '2' }, 'JSON'],
		['labels', { lower: 'a', upper: 'b' }, 'list'],
	] as const)
		await expect(
			read
				.columns(['id'])
				.where({ ...range, field, value })
				.all(),
		).rejects.toThrow(message);
	expect(prepare).not.toHaveBeenCalled();
	const explicitNull = read
		.columns(['id'])
		.where({ ...range, field: 'id', value: { lower: null, upper: 2 } });
	expect([explicitNull.dump().sql, explicitNull.dump().params]).toStrictEqual([
		'SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" BETWEEN $1 AND $2',
		[null, 2n],
	]);
	await expect(explicitNull.all()).resolves.toStrictEqual([]);
	const upperNull = read
		.columns(['id'])
		.where(
			not({ ...range, field: 'id', value: { lower: 2, upper: param(null) } }),
		);
	expect([upperNull.dump().sql, upperNull.dump().params]).toStrictEqual([
		'SELECT "employees"."id" FROM "main"."employees" WHERE NOT ("employees"."id" BETWEEN $1 AND $2)',
		[2n, null],
	]);
	await expect(upperNull.all()).resolves.toStrictEqual([{ id: 1 }]);
});

test('lets SQLite enforce its compound SELECT term limit', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE employees(id INTEGER); INSERT INTO employees VALUES (1)',
		);
		const nativeLimit = database
			.prepare('PRAGMA compile_options')
			.all()
			.map(({ compile_options }) => String(compile_options))
			.find((option) => option.startsWith('MAX_COMPOUND_SELECT='));
		const limit = Number(nativeLimit?.split('=')[1] ?? 0);
		if (limit < 2)
			throw new Error(
				'Expected the finite compound SELECT limit of the test SQLite build.',
			);
		const orm = createOrm({
			schema: schema({ employees: { id: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const arm = orm.select('employees').columns(['id']).where(eq('id', 1));
		let combined = arm.unionAll(arm);
		for (let size = 2; size < limit; size++) combined = combined.unionAll(arm);
		const rows = await combined.all();
		expect(rows).toHaveLength(limit);
		for (const row of rows) expect(row).toStrictEqual({ id: 1 });
		const aboveLimit = combined.unionAll(arm);
		expect(aboveLimit.dump().params).toHaveLength(limit + 1);
		await expect(aboveLimit.all()).rejects.toThrow(
			'too many terms in compound SELECT',
		);
		let unique = arm.union(arm);
		for (let size = 2; size < limit; size++) unique = unique.union(arm);
		const distinctSql = Array.from(
			{ length: limit },
			(_, index) =>
				`SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" = $${index + 1}`,
		).join(' UNION ');
		expect([unique.dump().sql, unique.dump().params]).toStrictEqual([
			distinctSql,
			Array<bigint>(limit).fill(1n),
		]);
		await expect(unique.all()).resolves.toStrictEqual([{ id: 1 }]);
		await expect(unique.union(arm).all()).rejects.toThrow(
			'too many terms in compound SELECT',
		);
	} finally {
		database.close();
	}
});

test('refuses unsupported computed reads before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		const adapter = createSqliteAdapter(database);
		const prepare = vi.spyOn(database, 'prepare');
		const orm = createOrm({
			schema: schema(
				{
					employees: {
						id: 'integer',
						phase: { type: 'text', dbType: { enum: 'status' } },
						team: 'text',
						units: 'integer',
						detail: 'jsonb',
						bytes: { type: 'string', dbType: 'bytea' },
						active: 'boolean',
						wide: 'bigint',
						tags: { type: 'string', dbType: 'text[]' },
						pay: 'decimal',
						rate: { type: 'number', dbType: 'double precision' },
						hired: 'date',
						joinedAt: { type: 'date', dbType: 'timestamp' },
						departmentId: ref('departments', { as: 'department' }),
					},
					departments: { id: 'integer', units: 'integer' },
				},
				undefined,
				undefined,
				{ enums: { status: ['queued', 'done'] } },
			),
			adapter,
		});
		const read = orm.select('employees');
		const span = op('+', exprRef('units'), 1);
		const invalidCase = caseWhen(isDistinctFrom('pay', 2), 1).else(0);
		const invalidLabel = caseWhen(
			isDistinctFrom('pay', 2),
			literal('large'),
		).else(literal('small'));
		const innermost = existsSubquery(subquery('employees').where(span.gt(2)));
		const depthTwo = existsSubquery(subquery('employees').where(innermost));
		const depthThree = existsSubquery(subquery('employees').where(depthTwo));
		const depthFour = existsSubquery(subquery('employees').where(depthThree));
		const extraction = (
			key: ReturnType<typeof exprRef> | ReturnType<typeof literal>,
		) => op('->>', exprRef('detail'), key);
		const grouped = read.columns(['team', count().as('n')]).groupBy(['team']);
		const cases = [
			[
				read.columns([
					caseWhen(eq('id', 0), literal(1))
						.when(eq('id', 0), literal('other'))
						.else(literal(0))
						.as('value'),
				]),
				'Use a valid signed 32-bit integer value in this expression.',
			],
			[
				read.columns([
					caseWhen(eq('id', 0), exprRef('phase'))
						.else(literal('queued'))
						.as('value'),
				]),
				'Use a declared number, text, Boolean, UUID, date, time or JSONB column in this expression.',
			],
			[
				orm
					.update('employees')
					.set({ units: op('/', exprRef('pay'), literal(2)) })
					.where(eq('id', 1)),
				'Use an expression that gives a integer value.',
			],
			[
				read.columns([
					caseWhen(eq('id', 0), param(2)).else(param(10)).as('value'),
				]),
				'Use a column or a SQL literal in CASE to type its numeric values.',
			],
			[
				read.columns([op('+', param(1), param(2)).as('value')]),
				'Use a numeric column or literal when calculating with bound values.',
			],
			[
				read.where(
					op('=', op('>', param(10), param(2)), op('>', exprRef('units'), 0)),
				),
				'Use a column or a SQL literal in a comparison to type its numeric values.',
			],
			[
				read.where(invalidCase.eq(1)),
				'Comparison or ordering of decimal column "pay"',
			],
			[
				read.orderBy(invalidCase),
				'Comparison or ordering of decimal column "pay"',
			],
			[
				read.where(fn('mod', invalidCase, 2).eq(1)),
				'Comparison or ordering of decimal column "pay"',
			],
			[
				read.where(fn('coalesce', fn('nullif', invalidCase, 1), 0).eq(1)),
				'Comparison or ordering of decimal column "pay"',
			],
			[
				read.where(
					fn('upper', fn('coalesce', literal('label'), invalidLabel)).eq(
						'LABEL',
					),
				),
				'Comparison or ordering of decimal column "pay"',
			],
			[
				read.columns([fn('upper', invalidLabel).as('value')]),
				'Comparison or ordering of decimal column "pay"',
			],
			[
				read.where(eq('team', fn('upper', invalidLabel))),
				'Comparison or ordering of decimal column "pay"',
			],
			[
				read.columns([
					caseWhen(eq('id', 0), literal(false)).else(literal(1)).as('value'),
				]),
				'Use values of one type in CASE.',
			],
			[
				read.columns([
					caseWhen(existsSubquery(subquery('departments')), 1).as('value'),
				]),
				/predicate subquery/i,
			],
			[
				read.columns([
					caseWhen(exists('department'), literal(1))
						.else(literal(0))
						.as('value'),
				]),
				'Use a direct relation predicate or filter explicitly joined columns.',
			],
			[
				read.columns(['id']).distinct().orderBy(span),
				'Computed ordering with DISTINCT',
			],
			[
				read
					.columns([span.as('value')])
					.distinct()
					.orderBy('value'),
				'Computed ordering with DISTINCT',
			],
			[
				read
					.columns(['team', 'id'])
					.distinctOn('team')
					.orderBy('team')
					.orderBy(span),
				'Read the candidate rows and sort them in your application, then keep the first row for each group before applying pagination.',
			],
			[
				read.columns(['team', op('+', span, 1).as('value')]).groupBy(['team']),
				'Include "units" in groupBy()',
			],
			[grouped.having(span.gt(2)), 'Include "units" in groupBy()'],
			[
				read
					.columns(['team', caseWhen(gt('units', 2), literal(1)).as('value')])
					.groupBy(['team']),
				'Include "units" in groupBy()',
			],
			[
				read.columns([
					subquery('employees').where(span.gt(2)).count().asExpr('n'),
				]),
				'Use a declared-column predicate here',
			],
			[read.where(span.eq('two')), /signed 32-bit integer/],
			[read.where(span.eq(1.5)), /signed 32-bit integer/],
			[
				read.where(op('>=', exprRef('units'), param(1.5)).eq(null)),
				/signed 32-bit integer/,
			],
			[
				read.columns([fn('mod', exprRef('units')).as('value')]),
				'Use mod(value, divisor) with two numbers.',
			],
			[
				read.columns([op('%', exprRef('rate'), 2).as('value')]),
				'Use integer or decimal operands to get a remainder.',
			],
			[
				read.columns([fn('mod', exprRef('rate'), 2).as('value')]),
				'Use integer or decimal operands to get a remainder.',
			],
			[
				read.columns([
					fn('coalesce', exprRef('rate'), literal('1.5')).as('value'),
				]),
				'Use a valid double precision value in this expression.',
			],
			[
				read.columns([op('/', exprRef('hired'), 2).as('value')]),
				'Use numeric operands in a calculation.',
			],
			[
				read.where(isDistinctFrom('pay', op('*', exprRef('pay'), 2))),
				'Compare decimals with =, <>, <, <=, > or >=.',
			],
			[
				read.columns([
					caseWhen(gt('units', 1), exprRef('hired'))
						.else(param('2024-02-30'))
						.as('value'),
				]),
				'Use a valid date value in this expression.',
			],
			[
				read.columns([
					caseWhen(gt('units', 1), exprRef('hired'))
						.else(exprRef('joinedAt'))
						.as('value'),
				]),
				'Use values of one type in CASE.',
			],
			[
				read.columns(['id', cast(count(), 'int').as('n')]),
				'Include "id" in groupBy()',
			],
			[
				read.columns(['id', cast(fn('count', literal(1)), 'int').as('n')]),
				'Include "id" in groupBy()',
			],
			[
				read.columns([cast(count().filter(gt('units', 1)), 'int').as('n')]),
				'Cast COUNT(*) or COUNT(1) without modifiers to int.',
			],
			[
				read.columns([cast(count('units'), 'int').as('n')]),
				'Cast COUNT(*) or COUNT(1) without modifiers to int.',
			],
			[
				read.columns([fn('count', literal(1)).as('n')]),
				'Use one declared column, or COUNT(*) for a row count.',
			],
			[
				read.columns([cast(exprRef('hired'), 'TEXT').as('value')]),
				'Use a separate revision for an exact temporal version.',
			],
			[
				read.columns([fn('coalesce').as('value')]),
				'Give coalesce() at least one argument.',
			],
			[
				read.columns(['id']).coalesce([], 'value'),
				'COALESCE requires at least one argument',
			],
			[
				read.columns([
					fn('coalesce', exprRef('units'), literal('all')).as('value'),
				]),
				'Use a valid signed 32-bit integer value in this expression.',
			],
			[
				read.columns([fn('coalesce', param(1), param(2)).as('value')]),
				'to type its numeric values.',
			],
			[
				read.columns([fn('nullif', exprRef('team')).as('value')]),
				'Give nullif() exactly two arguments.',
			],
			[
				read.columns([
					fn('nullif', exprRef('team'), literal('a'), literal('b')).as('value'),
				]),
				'Give nullif() exactly two arguments.',
			],
			...(['tags', 'bytes'] as const).map(
				(field) =>
					[
						read.columns([
							fn('coalesce', exprRef(field), literal(null)).as('value'),
						]),
						'Use a declared number, text, Boolean, UUID, date, time or JSONB column in this expression.',
					] as const,
			),
			[
				read.columns([
					fn('coalesce', exprRef('active'), literal(1)).as('value'),
				]),
				'Use values of one type in coalesce().',
			],
			[
				read.columns([
					fn('nullif', exprRef('active'), literal('true')).as('value'),
				]),
				'Use a valid boolean value in this expression.',
			],
			[
				read.columns([max('joinedAt').as('latest')]),
				'Use an integer or decimal column, or use MIN and MAX with a text or date column.',
			],
			[
				read.columns([op('*', param(1), param(2)).as('value')]),
				'Use a numeric column or literal when calculating with bound values.',
			],
			[
				read.columns([fn('nullif', param(true), param(false)).as('value')]),
				'to type its Boolean values.',
			],
			[
				read.columns([fn('upper', exprRef('units')).as('value')]),
				'Use one text argument with upper().',
			],
			[
				read.columns([fn('lower').as('value')]),
				'Use one text argument with lower().',
			],
			[
				read.columns([
					fn('lower', exprRef('team'), literal('all')).as('value'),
				]),
				'Use one text argument with lower().',
			],
			[
				read.columns([fn('lower', distinct('team')).as('value')]),
				'Use lower() without aggregate or window modifiers.',
			],
			[
				read.columns([
					fn('lower', exprRef('team')).filter(gt('units', 0)).as('value'),
				]),
				'Use lower() without aggregate or window modifiers.',
			],
			[
				read.columns([
					fn('lower', exprRef('team'), aggOrderBy('id')).as('value'),
				]),
				'Use lower() without aggregate or window modifiers.',
			],
			[
				read.columns([fn('pg_catalog.lower', exprRef('team')).as('value')]),
				'Computed projection in a SQLite read is not supported yet',
			],
			...[
				fn('dbsp_jsonb_text', exprRef('detail'), literal('label')),
				extraction(literal(false)),
				extraction(exprRef('bytes')),
				op(
					'->>',
					fn(
						'dbsp_jsonb_extract',
						literal('{"x":{"label":"forged"}}'),
						literal('x'),
					),
					literal('label'),
				),
			].map(
				(argument) =>
					[
						read.columns([fn('upper', argument).as('value')]),
						'Apply any resulting filters or sorting before pagination.',
					] as const,
			),
			[
				orm
					.withCte('labels')
					.as(read.columns(['id', fn('coalesce', exprRef('team'))]))
					.query((db) => db.select('labels').columns(['id'])),
				'Give the expression a column alias.',
			],
			[read.where(depthFour), 'More than three nested predicate subqueries'],
			[
				read.columns([
					caseWhen(eq('id', 0), param(true)).else(param(false)).as('value'),
				]),
				'Use a column or a SQL literal in CASE to type its Boolean values.',
			],
		] as const;
		for (const [query, message] of cases) {
			expect(() => query.dump(), String(message)).toThrow(message);
			await expect(
				'set' in query ? query.execute() : query.all(),
				String(message),
			).rejects.toThrow(message);
		}
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('calculates in the declared types and stops on a result outside them', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const definition = schema({
		employees: {
			id: { type: 'integer', primaryKey: true },
			grade: { type: 'integer', dbType: 'smallint' },
			wide: 'bigint',
			pay: 'decimal',
			rate: { type: 'number', dbType: 'double precision' },
			hired: { type: 'date', nullable: true },
		},
	});
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	await orm
		.insert('employees')
		.values([
			{ id: 1, grade: 7, wide: 9n, pay: '1.50', rate: 0.1, hired: null },
			{
				id: 2,
				grade: -7,
				wide: 9223372036854775807n,
				pay: '10.00',
				rate: 1e300,
				hired: '2024-01-31',
			},
		])
		.execute();
	const read = orm.select('employees').orderBy('id');
	const source = '"employees"';
	for (const [expression, sql, values] of [
		[
			op('/', exprRef('grade'), exprRef('id')),
			`"dbsp_integer_arithmetic"(${source}."grade", '/', ${source}."id", 32)`,
			[7, -3],
		],
		[
			op('/', exprRef('pay'), literal(0.3)),
			`"dbsp_decimal_arithmetic"(${source}."pay", '/', '0.3')`,
			['5.0000000000000000', '33.3333333333333333'],
		],
		[
			fn('nullif', exprRef('pay'), literal(1.5)),
			`"dbsp_decimal_nullif"(${source}."pay", '1.5')`,
			[null, '10.00'],
		],
		[
			op('*', exprRef('rate'), literal(3)),
			`"dbsp_float_arithmetic"(${source}."rate", '*', 3)`,
			[0.30000000000000004, 3e300],
		],
		[
			fn('coalesce', exprRef('hired'), literal('2020-02-29')),
			`COALESCE(${source}."hired", '2020-02-29')`,
			[new Date('2020-02-29'), new Date('2024-01-31')],
		],
	] as const) {
		const query = read.columns([expression.as('value')]);
		expect(query.dump().sql).toBe(
			`SELECT ${sql} AS "value" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST`,
		);
		expect(await query.all(), sql).toStrictEqual(
			values.map((value) => ({ value })),
		);
	}
	// Each total is calculated once, then sorted by its digits.
	const sorted = orm
		.select('employees')
		.columns(['id', op('*', exprRef('pay'), exprRef('id')).as('total')])
		.orderBy('total', 'desc');
	const value = '"__dbsp_order_values"."__dbsp_order_value_1"';
	const nonnegative = `"substr"(${value}, 1, 1) <> '-'`;
	const digits = `"printf"('%06d', "instr"("ltrim"(${value}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${value}, '-'), '.', ''), '0')`;
	expect(sorted.dump().sql).toBe(
		`WITH "__dbsp_order_values" AS MATERIALIZED (SELECT "employees"."id" AS "__dbsp_order_value_0", "dbsp_decimal_arithmetic"("employees"."pay", '*', CAST("employees"."id" AS text)) AS "__dbsp_order_value_1" FROM "main"."employees") SELECT "__dbsp_order_values"."__dbsp_order_value_0" AS "id", ${value} AS "total" FROM "__dbsp_order_values" ORDER BY ${nonnegative} DESC NULLS FIRST, "iif"(NOT (${nonnegative}), ${digits}, NULL) ASC NULLS LAST, "iif"(${nonnegative}, ${digits}, NULL) DESC NULLS FIRST`,
	);
	expect(await sorted.all()).toStrictEqual([
		{ id: 2, total: '20.00' },
		{ id: 1, total: '1.50' },
	]);
	// A total that is not selected is kept once per row too, in a private column.
	const direct = orm
		.select('employees')
		.columns(['id'])
		.orderBy(op('*', exprRef('pay'), exprRef('id')), 'desc');
	expect(direct.dump().sql).toBe(
		`WITH "__dbsp_order_values" AS MATERIALIZED (SELECT "dbsp_decimal_arithmetic"("employees"."pay", '*', CAST("employees"."id" AS text)) AS "__dbsp_order_value_1", "employees"."id" AS "__dbsp_order_value_0" FROM "main"."employees") SELECT "__dbsp_order_values"."__dbsp_order_value_0" AS "id" FROM "__dbsp_order_values" ORDER BY ${nonnegative} DESC NULLS FIRST, "iif"(NOT (${nonnegative}), ${digits}, NULL) ASC NULLS LAST, "iif"(${nonnegative}, ${digits}, NULL) DESC NULLS FIRST`,
	);
	expect(await direct.all()).toStrictEqual([{ id: 2 }, { id: 1 }]);
	expect(
		await orm
			.select('employees')
			.orderBy(op('*', exprRef('pay'), exprRef('id')), 'desc')
			.limit(1)
			.all(),
	).toStrictEqual([
		{
			id: 2,
			grade: -7,
			wide: 9223372036854775807n,
			pay: '10.00',
			rate: 1e300,
			hired: new Date('2024-01-31'),
		},
	]);
	// SQLite stores a zero without its sign.
	expect(
		await orm
			.update('employees')
			.set({ rate: op('*', exprRef('rate'), literal(-0.5)) })
			.where(eq('id', 1))
			.returning(['rate'])
			.execute(),
	).toStrictEqual([{ rate: -0.05 }]);
	expect(
		await orm
			.update('employees')
			.set({ rate: op('*', exprRef('rate'), literal(0)) })
			.where(eq('id', 1))
			.returning(['rate'])
			.execute(),
	).toStrictEqual([{ rate: 0 }]);
	// Text order would keep only the pay of 1.50.
	expect(
		await read
			.columns(['id'])
			.where(op('*', exprRef('pay'), literal(1)).gt(param('9.5')))
			.all(),
	).toStrictEqual([{ id: 2 }]);
	expect(
		await read
			.columns(['id'])
			.where(op('>=', exprRef('id'), literal(1.5)))
			.all(),
	).toStrictEqual([{ id: 2 }]);
	expect(
		await orm
			.select('employees')
			.columns(['grade', count().as('n')])
			.groupBy(['grade'])
			.having(op('+', count(), 1).gt(1))
			.orderBy('grade')
			.all(),
	).toStrictEqual([
		{ grade: -7, n: 1n },
		{ grade: 7, n: 1n },
	]);
	for (const [expression, message] of [
		[fn('mod', exprRef('grade'), 0), 'division by zero'],
		[op('/', exprRef('pay'), literal(0)), 'division by zero'],
		[op('/', exprRef('rate'), literal(0)), 'division by zero'],
		[op('+', exprRef('wide'), literal(1)), 'bigint out of range'],
		[op('*', exprRef('rate'), exprRef('rate')), 'value out of range: overflow'],
	] as const)
		await expect(
			read.columns([expression.as('value')]).all(),
			message,
		).rejects.toThrow(message);
});

test('reports from calculated aggregates and copies a table without a named read', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const line = {
		id: { type: 'integer', primaryKey: true },
		team: 'text',
		price: 'decimal',
		units: 'integer',
	} as const;
	const definition = schema({
		lines: line,
		copies: line,
		// The name that a copy would give its source.
		__dbsp_source: line,
	});
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	await orm
		.insert('lines')
		.values([
			{ id: 1, team: 'A', price: '10.50', units: 2 },
			{ id: 2, team: 'A', price: '0.10', units: 3 },
			{ id: 3, team: 'B', price: '9', units: 9 },
		])
		.execute();
	const product = op('*', exprRef('price'), exprRef('units'));
	const report = orm
		.select('lines')
		.columns([
			'team',
			fn('sum', product).as('total'),
			op('/', sum('units'), count()).as('mean'),
		])
		.groupBy(['team'])
		.having(fn('sum', product).gt(param('9.5')))
		.orderBy('total');
	const productSql = `"dbsp_decimal_arithmetic"("lines"."price", '*', CAST("lines"."units" AS text))`;
	const total = `"dbsp_decimal_sum"(${productSql})`;
	const nonnegative = `"substr"(${total}, 1, 1) <> '-'`;
	const digits = `"printf"('%06d', "instr"("ltrim"(${total}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${total}, '-'), '.', ''), '0')`;
	expect(report.dump()).toMatchObject({
		sql: `SELECT "lines"."team", ${total} AS "total", "dbsp_integer_arithmetic"("sum"("lines"."units"), '/', "count"(*), 64) AS "mean" FROM "main"."lines" GROUP BY "lines"."team" HAVING "dbsp_decimal_compare"(${total}, $1) > 0 ORDER BY ${nonnegative} ASC NULLS LAST, "iif"(NOT (${nonnegative}), ${digits}, NULL) DESC NULLS FIRST, "iif"(${nonnegative}, ${digits}, NULL) ASC NULLS LAST`,
		params: ['9.5'],
	});
	// As text, 21.30 is smaller than 9.5.
	expect(await report.all()).toStrictEqual([
		{ team: 'A', total: '21.30', mean: 2n },
		{ team: 'B', total: '81', mean: 9n },
	]);
	expect(
		await orm
			.select('lines')
			.columns(['id'])
			.where(gt('price', exprRef('units')))
			.all(),
	).toStrictEqual([{ id: 1 }]);
	const copy = orm.nql`insert into copies from lines where units > ${2} limit 5 | select id, price`;
	expect(copy.dump()).toMatchObject({
		sql: 'INSERT INTO "main"."copies" ("id", "team", "price", "units") WITH "__dbsp_source_" AS (SELECT "lines"."id", "lines"."team", "lines"."price", "lines"."units" FROM "main"."lines" WHERE "lines"."units" > $1 LIMIT 5) SELECT "__dbsp_source_"."id", "__dbsp_source_"."team", "__dbsp_source_"."price", "__dbsp_source_"."units" FROM "__dbsp_source_" RETURNING "copies"."id" AS "id", "copies"."price" AS "price"',
		params: [2n],
	});
	expect(await copy.all()).toStrictEqual([
		{ id: 2, price: '0.10' },
		{ id: 3, price: '9' },
	]);
	await orm
		.insert('__dbsp_source')
		.values({ id: 7, team: 'C', price: '7', units: 7 })
		.execute();
	expect(
		await orm.nql`insert into copies from __dbsp_source | select id, team`.all(),
	).toStrictEqual([{ id: 7, team: 'C' }]);
});

test('compares stored dates and UUIDs as keys only when a default cannot spell them differently', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const id = { type: 'integer', primaryKey: true } as const;
	const instant = { type: 'timestamp', dbType: 'timestamptz' } as const;
	const visit = {
		id,
		instant: {
			...instant,
			default: { sql: "'2024-01-31 ' || '23:30:00-02:00'" },
		},
		day: { type: 'date', default: { sql: "date('2024-01-31')" } },
		seen: {
			...instant,
			nullable: true,
			default: { sql: "'2024-01-31 ' || '23:30:00-02:00'" },
		},
	} as const;
	const definition = schema({
		visits: visit,
		copies: {
			id,
			instant,
			day: 'date',
			seen: { ...instant, nullable: true },
		},
		stamps: {
			id,
			day: { type: 'date', default: { sql: "'2024-01-31'" } },
			clock: { type: 'time', default: { sql: "'09:30'" } },
			civil: {
				type: 'timestamp',
				dbType: 'timestamp',
				default: { sql: "'2024-01-31 09:30'" },
			},
			instant: {
				...instant,
				default: { sql: "'2024-01-31 23:30:00-02:00'" },
			},
			token: {
				type: 'uuid',
				default: { sql: "'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'" },
			},
		},
	});
	const ddl = generateDDL(definition.model);
	expect(
		ddl.find((sql) => sql.includes('"stamps"'))?.match(/^ .* DEFAULT .*$/gm),
	).toStrictEqual([
		`  "day" date_text NOT NULL DEFAULT ('2024-01-31'),`,
		`  "clock" time_text NOT NULL DEFAULT '09:30:00.000000',`,
		`  "civil" timestamp_text NOT NULL DEFAULT '2024-01-31T09:30:00.000000',`,
		`  "instant" timestamptz_text NOT NULL DEFAULT '2024-02-01T01:30:00.000000Z',`,
		`  "token" uuid_text NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',`,
	]);
	// An older file holds the default as the schema writes it.
	for (const statement of ddl)
		database.exec(
			statement.replace(
				"'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'",
				"'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11'",
			),
		);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const visits = orm.select('visits');
	await orm.insert('visits').values({ id: 1, seen: null }).execute();
	await orm.insert('stamps').values({ id: 1 }).execute();
	await expect(
		orm
			.select('stamps')
			.columns([count().as('n')])
			.groupBy(['token'])
			.all(),
	).rejects.toThrow('Invalid SQLite uuid storage for "token".');
	await orm
		.insert('visits')
		.values({
			id: 2,
			instant: new Date('2024-02-01T01:30:00Z'),
			day: new Date('2024-01-31'),
			seen: null,
		})
		.execute();
	const key = (column: string, type: string, table = 'visits') =>
		`"dbsp_stored_value"("${table}"."${column}", '${column}', '${type}')`;
	const instantKey = key('instant', 'timestamptz');
	const counted = [count().as('n')] as const;
	const first = visits.columns(['instant']).where(eq('id', 1));
	const second = visits.columns(['instant']).where(eq('id', 2));
	// Each of these would answer for two values where the column holds one.
	for (const [read, sql] of [
		[
			visits.columns(counted).groupBy(['instant']),
			`SELECT "count"(*) AS "n" FROM "main"."visits" GROUP BY ${instantKey}`,
		],
		[
			visits.columns([count(distinct('instant')).as('n')]),
			`SELECT "count"(DISTINCT ${instantKey}) AS "n" FROM "main"."visits"`,
		],
		[
			orm
				.withCte('read')
				.as(
					visits.columns([
						fn('coalesce', exprRef('instant'), exprRef('instant')).as('value'),
					]),
				)
				.query((db) => db.select('read').columns(counted).groupBy(['value'])),
			`WITH "read" AS (SELECT COALESCE(${instantKey}, ${instantKey}) AS "value" FROM "main"."visits") SELECT "count"(*) AS "n" FROM "read" GROUP BY "read"."value"`,
		],
		[
			orm
				.withCte('read')
				.as(visits.columns(['instant']))
				.query((db) => db.select('read').columns(counted).groupBy(['instant'])),
			`WITH "read" AS (SELECT "visits"."instant" FROM "main"."visits") SELECT "count"(*) AS "n" FROM "read" GROUP BY ${key('instant', 'timestamptz', 'read')}`,
		],
		[
			second.except(first),
			`SELECT ${instantKey} AS "instant" FROM "main"."visits" WHERE "visits"."id" = $1 EXCEPT SELECT ${instantKey} AS "instant" FROM "main"."visits" WHERE "visits"."id" = $2`,
		],
		[
			visits.columns(['instant']).distinct().limit(1),
			`SELECT DISTINCT ${instantKey} AS "instant" FROM "main"."visits" LIMIT 1`,
		],
		[
			visits.columns(['id']).distinctOn('instant').orderBy('instant'),
			`SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER (PARTITION BY ${instantKey} ORDER BY "visits"."instant" ASC NULLS LAST) AS "__dbsp_rank", "visits"."instant" AS "__dbsp_order_0", "visits"."id" FROM "main"."visits") AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST`,
		],
		[
			visits.columns([
				rowNumber().partitionBy('instant').orderBy('id').as('n'),
			]),
			`SELECT "row_number"() OVER (PARTITION BY ${instantKey} ORDER BY "visits"."id" ASC NULLS LAST) AS "n" FROM "main"."visits"`,
		],
		[
			orm
				.recursive('walk', {
					base: first,
					step: orm
						.select('visits')
						.join('walk', { on: gt('visits.id', 1) })
						.columns([exprRef('visits.instant').as('instant')]),
					unionAll: false,
				})
				.columns(counted),
			`WITH RECURSIVE "walk" AS (SELECT ${instantKey} AS "instant" FROM "main"."visits" WHERE "visits"."id" = $1 UNION SELECT ${instantKey} AS "instant" FROM "main"."visits" JOIN "walk" AS "walk" ON "visits"."id" > $2) SELECT "count"(*) AS "n" FROM "walk"`,
		],
	] as const) {
		expect(read.dump().sql).toBe(sql);
		await expect(read.all(), sql).rejects.toThrow(
			'Invalid SQLite timestamptz storage for "instant".',
		);
	}
	for (const read of [
		second.intersectAll(first),
		second.exceptAll(first),
		first.intersectAll(second),
		first.exceptAll(second),
		visits
			.join('stamps', { on: eq('stamps.id', 1) })
			.columns(['id'])
			.distinctOn('visits.instant')
			.orderBy(exprRef('visits.instant')),
	])
		await expect(read.all()).rejects.toThrow(
			'Invalid SQLite timestamptz storage for "instant".',
		);
	expect(await visits.columns(counted).groupBy(['seen']).all()).toStrictEqual([
		{ n: 2n },
	]);
	// A computed default that stores the canonical text gives its groups.
	expect(
		await visits
			.columns(['day', ...counted])
			.groupBy(['day'])
			.all(),
	).toStrictEqual([{ day: new Date('2024-01-31'), n: 2n }]);
	// A copy stores what a typed write stores.
	await orm.nql`insert into copies from visits | select id`.all();
	expect(database.prepare('SELECT DISTINCT instant FROM copies').all()).toEqual(
		[{ instant: '2024-02-01T01:30:00.000000Z' }],
	);
	await orm.delete('copies').where(gt('id', 0)).execute();
	database.exec("UPDATE visits SET seen = 'never' WHERE id = 2");
	await expect(
		orm.nql`insert into copies from visits | select id`.all(),
	).rejects.toThrow('seen: expected a valid timestamptz assignment');
	expect(await orm.select('copies').all()).toStrictEqual([]);
	for (const [type, sql, dbType] of [
		['date', "'2024-02-30'"],
		['date', '20240131'],
		['time', "'25:00'"],
		['uuid', "'a0eebc99'"],
		['timestamp', "'2024-02-30 10:00'", 'timestamp'],
		['timestamp', "'2024-02-30 10:00Z'", 'timestamptz'],
	] as const)
		expect(
			() =>
				generateDDL(
					schema({
						bad: {
							id,
							value: { type, default: { sql }, ...(dbType && { dbType }) },
						},
					}).model,
				),
			sql,
		).toThrow('SQLite table "bad", column "value"');
});

test('copies an enum only to the same enum and finds a conflict key by its own name', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const task = (state: string) =>
		({
			id: { type: 'integer', primaryKey: true },
			code: { type: 'text', unique: true },
			state: { type: 'text', dbType: { enum: state } },
		}) as const;
	const definition = schema(
		{
			tasks: { ...task('workflow'), rank: { type: 'integer', unique: true } },
			copies: { ...task('workflow'), rank: 'integer' },
			archive: { ...task('history'), rank: 'integer' },
		},
		{
			tasks: {
				checkConstraints: [{ name: 'tasks_code_key', expression: 'id > 0' }],
				uniqueConstraints: [
					{ name: 'tasks_rank_key', columns: ['code', 'rank'] },
				],
			},
		},
		undefined,
		{ enums: { workflow: ['open', 'done'], history: ['done', 'lost'] } },
	);
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	await orm
		.insert('tasks')
		.values({ id: 1, code: 'a', state: 'done', rank: 1 })
		.execute();
	expect(
		await orm.nql`insert into copies from tasks | select id, state`.all(),
	).toStrictEqual([{ id: 1, state: 'done' }]);
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		orm.nql`insert into archive from tasks | select id, state`.all(),
	).rejects.toThrow('Column "state" expects the enum "history".');
	const upsert = (name: string) =>
		orm
			.upsert('tasks')
			.values({ id: 2, code: 'a', state: 'open', rank: 2 })
			.onConflictConstraint(name)
			.doUpdate({ state: 'open' });
	// PostgreSQL gives the key of the code another name.
	expect(() => upsert('tasks_code_key').dump()).toThrow(
		'Table "tasks" declares no primary key or unique constraint named "tasks_code_key".',
	);
	expect(prepare).not.toHaveBeenCalled();
	const code = { name: 'tasks_code_key', columns: ['rank'] };
	const declared = definition.model.tables.get('tasks')!;
	const target = (change: Partial<typeof declared>, name: string) =>
		createOrm({
			model: new ModelIRImpl(
				new Map([
					...definition.model.tables,
					['tasks', { ...declared, checkConstraints: [], ...change }],
				]),
				new Map(),
				new Map(definition.model.enums),
			),
			adapter: createSqliteAdapter(database),
		})
			.upsert('tasks')
			.values({ id: 2, code: 'a', rank: 2 })
			.onConflictConstraint(name)
			.doNothing()
			.dump().sql;
	const conflict = (columns: string) =>
		`INSERT INTO "main"."tasks" ("id", "code", "rank") VALUES ($1, $2, $3) ON CONFLICT (${columns}) DO NOTHING`;
	expect(target({}, 'tasks_code_key')).toBe(conflict('"code"'));
	for (const change of [
		{ indexes: [code] },
		{
			foreignKeys: [
				{ ...code, references: { table: 'copies', columns: ['id'] } },
			],
		},
	])
		expect(() => target(change, 'tasks_code_key')).toThrow(
			'declares no primary key or unique constraint named "tasks_code_key"',
		);
	// The model already holds a name for the key of the column.
	expect(
		target(
			{
				columns: declared.columns.map((column) =>
					column.name === 'code'
						? { ...column, uniqueConstraintName: 'code_uq' }
						: column,
				),
			},
			'code_uq',
		),
	).toBe(conflict('"code"'));
	// The declared name comes before the one that the rank would have.
	expect(upsert('tasks_rank_key').dump().sql).toBe(
		'INSERT INTO "main"."tasks" ("id", "code", "state", "rank") VALUES ($1, $2, $3, $4) ON CONFLICT ("code", "rank") DO UPDATE SET "state" = $5',
	);
});

test('computes a JSONB extraction from a CTE document and refuses a bound Boolean key before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
				CREATE TABLE employees (detail jsonb_text);
				INSERT INTO employees VALUES ('{"true":"Bound","nested":{"name":"Local"}}');
			`);
		const orm = createOrm({
			schema: schema({ employees: { detail: 'jsonb' } }),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('employees');
		const bound = op('->>', exprRef('detail'), param(true));
		const named = orm
			.withCte('picked')
			.as(
				read.columns([
					op('->', exprRef('detail'), literal('nested')).as('item'),
				]),
			);
		const local = op('->>', exprRef('item'), literal('name'));
		const query = read.columns([fn('lower', bound).as('name')]);
		const prepare = vi.spyOn(database, 'prepare');
		const refusal = 'Apply any resulting filters or sorting before pagination.';
		expect(() => query.dump()).toThrow(refusal);
		await expect(query.all()).rejects.toThrow(refusal);
		expect(prepare).not.toHaveBeenCalled();
		expect(await read.columns([bound.as('name')]).all()).toStrictEqual([
			{ name: 'Bound' },
		]);
		expect(
			await named
				.query((from) => from.select('picked').columns([local.as('name')]))
				.all(),
		).toStrictEqual([{ name: 'Local' }]);
		expect(
			await named
				.query((from) =>
					from.select('picked').columns([fn('lower', local).as('name')]),
				)
				.all(),
		).toStrictEqual([{ name: 'local' }]);
	} finally {
		database.close();
	}
});

test('refuses whole documents as keys and fields of a group before preparing SQL', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const orm = createOrm({
		schema: schema({
			documents: {
				id: { type: 'integer', primaryKey: true },
				payload: 'jsonb',
				plain: { type: 'json', dbType: 'json' },
				done: { type: 'boolean', nullable: true },
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	database.exec(
		'CREATE TABLE documents (id INTEGER PRIMARY KEY, payload jsonb_text, plain json_text, done boolean_integer)',
	);
	const read = orm.select('documents');
	const payload = exprRef('payload');
	const bound = cast(param('{}'), 'jsonb');
	const chosen = fn('coalesce', payload, bound).as('value');
	const label = op('->>', payload, literal('label'));
	const grouped = read.columns(['id', count().as('n')]).groupBy(['id']);
	const comparison =
		'JSONB document comparison in a SQLite read is not supported yet (#2341). Use ->> on a declared JSONB value to extract and compare a scalar field.';
	const otherCast =
		'Cast a value to its own type, a number to a wider one, or a text to a number or a Boolean.';
	const inGroup =
		'JSONB extraction outside an aggregate of a grouped projection in a SQLite read is not supported yet (#2341). Extract the field in a named read, then group that read by its name.';
	const ordering = (name: string) =>
		`Ordering of JSONB document "${name}" in a SQLite read is not supported yet (#2341). Order by a field that ->> extracts.`;
	const prepare = vi.spyOn(database, 'prepare');
	for (const [query, message] of [
		[read.columns(['id']).orderBy('payload'), ordering('payload')],
		[
			read.columns(['id']).orderBy(op('->', payload, literal('a'))),
			ordering('computed value'),
		],
		[read.columns([chosen]).orderBy('value'), ordering('value')],
		[
			read.columns([chosen]).distinct(),
			'DISTINCT on jsonb output "value" in a SQLite read is not supported yet (#2341). Select a field that ->> extracts.',
		],
		[
			read.columns([chosen]).union(read.columns([chosen])),
			'Set operation equality of "value" in a SQLite read is not supported yet (#2341). Use unionAll() or compare the values in your application.',
		],
		[
			orm
				.withCte('picked')
				.as(read.columns([chosen]))
				.query((from) =>
					from
						.select('picked')
						.columns(['value', count().as('n')])
						.groupBy(['value']),
				),
			'Grouping by JSONB document "value" in a SQLite read is not supported yet (#2341). Group by a field that ->> extracts in a named read.',
		],
		[read.columns([fn('nullif', payload, bound).as('value')]), comparison],
		[read.where(fn('coalesce', payload, bound).eq(bound)), comparison],
		[read.where(fn('coalesce', payload, bound).eq(param('{}'))), comparison],
		[read.columns([cast(label, 'float8').as('value')]), otherCast],
		[
			read.columns([
				cast(op('->', payload, literal('a')), 'numeric').as('value'),
			]),
			otherCast,
		],
		[
			read.where(label.eq(exprRef('id'))),
			'Use values of one type in a comparison.',
		],
		[grouped.columns([label.as('label')]), inGroup],
		[grouped.columns([fn('lower', label).as('label')]), inGroup],
		[grouped.orderBy(label), inGroup],
		[
			read.columns([fn('coalesce', exprRef('plain'), bound).as('value')]),
			'Use a declared number, text, Boolean, UUID, date, time or JSONB column in this expression.',
		],
		[
			read.columns([fn('coalesce', payload, literal(1)).as('value')]),
			'Use values of one type in coalesce().',
		],
		[
			read.columns([fn('coalesce', payload, param('{')).as('value')]),
			'Use a valid jsonb value in this expression.',
		],
	] as const) {
		expect(() => query.dump(), message).toThrow(message);
		await expect(query.all(), message).rejects.toThrow(message);
	}
	expect(() =>
		orm
			.update('documents')
			.set({ done: cast(label, 'boolean') })
			.where(eq('id', 1))
			.dump(),
	).toThrow('done: Use an expression that gives a boolean value.');
	expect(prepare).not.toHaveBeenCalled();
	prepare.mockRestore();
	// PostgreSQL accepts these numbers, the last two since version 16.
	for (const [type, text] of [
		['numeric', 'NaN'],
		['numeric', 'Infinity'],
		['int', '1_000'],
		['int', '0x1F'],
	] as const) {
		database.exec(
			`DELETE FROM documents; INSERT INTO documents VALUES (1, '{"label":"${text}"}', '{}', NULL)`,
		);
		await expect(
			read.columns([cast(label, type).as('value')]).all(),
		).rejects.toThrow(
			`Cannot cast "${text}" to ${type === 'int' ? 'integer' : type}`,
		);
	}
});

test('refuses computed JSONB chains without declared provenance or a supported text selector', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE documents (id INTEGER, payload jsonb_text, plain json_text, selector TEXT)',
		);
		const storedPayload = JSON.stringify({
			child: {
				true: 'Bound',
				label: 'Nested',
				child: { label: 'Deep' },
				embedded: '{"label":"Nested"}',
			},
		});
		database
			.prepare('INSERT INTO documents VALUES (1, ?, ?, ?)')
			.run(storedPayload, '{"child":{"label":"Nested"}}', 'CHILD');
		const orm = createOrm({
			schema: schema({
				documents: {
					id: 'integer',
					payload: 'jsonb',
					plain: { type: 'json', dbType: 'json' },
					selector: 'text',
				},
			}),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('documents');
		const payload = exprRef('payload');
		const child = op('->', payload, param('child'));
		const computed = fn('lower', op('->>', child, param('label')));
		const forged = fn(
			'lower',
			op(
				'->>',
				fn('dbsp_jsonb_extract', payload, param('child')),
				param('label'),
			),
		);
		const plain = fn(
			'lower',
			op('->>', op('->', exprRef('plain'), param('child')), param('label')),
		);
		const boolKey = fn('lower', op('->>', child, param(true)));
		const computedKey = op('->', payload, fn('lower', exprRef('selector')));
		const computedIntermediate = fn(
			'lower',
			op('->>', computedKey, param('label')),
		);
		const laterIntermediate = fn(
			'lower',
			op(
				'->>',
				op('->', child, fn('lower', exprRef('selector'))),
				param('label'),
			),
		);
		const textDocument = fn(
			'lower',
			op('->>', op('->>', child, param('embedded')), param('label')),
		);
		const named = orm.withCte('picked').as(read.columns(['id', 'payload']));
		const local = named.query((from) =>
			from.select('picked').columns([computed.as('value')]),
		);
		const prepare = vi.spyOn(database, 'prepare');
		for (const [select, expected] of [
			[
				read.columns([plain.as('value')]),
				'Use a declared JSONB column or a -> extraction.',
			],
			[read.columns([boolKey.as('value')]), 'Invalid SQLite computed read'],
			[
				read.columns([computedIntermediate.as('value')]),
				'Invalid SQLite computed read',
			],
			[
				read.columns([laterIntermediate.as('value')]),
				'Invalid SQLite computed read',
			],
			[read.columns([forged.as('value')]), 'Invalid SQLite computed read'],
		] as const) {
			expect(() => select.dump()).toThrow(expected);
			await expect(select.all()).rejects.toThrow(expected);
		}
		for (const mutation of [
			orm.delete('documents').where(forged.eq(param('nested'))),
			orm.delete('documents').where(plain.eq(param('nested'))),
			orm.delete('documents').where(textDocument.eq(param('nested'))),
			orm.delete('documents').where(boolKey.eq(param('bound'))),
			orm.delete('documents').where(computedIntermediate.eq(param('nested'))),
		]) {
			expect(() => mutation.dump()).toThrow('Invalid SQLite computed read');
			await expect(mutation.execute()).rejects.toThrow(
				'Invalid SQLite computed read',
			);
		}
		expect(prepare).not.toHaveBeenCalled();
		expect(await local.all()).toStrictEqual([{ value: 'nested' }]);
	} finally {
		database.close();
	}
});

test('refuses ambiguous aggregate scalars and named reads before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE departments (id INT, team INT);
			CREATE TABLE employees (id INT, departmentId INT, label TEXT);
			INSERT INTO departments VALUES (1, 1), (2, 1), (3, 2);
			INSERT INTO employees VALUES (1, 1, '1'), (2, 1, '2'), (3, 2, '2');
		`);
		const adapter = createSqliteAdapter(database);
		const definition = schema({
			departments: {
				id: { type: 'integer', primaryKey: true },
				team: 'integer',
			},
			employees: {
				id: 'integer',
				departmentId: ref('departments', {
					as: 'department',
					inverse: 'employees',
				}),
				label: { type: 'text', nullable: true },
			},
		});
		const filtered = adapter.compileCteQuery<{ id: number }>(
			{
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'picked',
						query: {
							type: 'select',
							from: 'employees',
							select: { type: 'fields', fields: ['id'] },
						},
					},
				],
				query: {
					type: 'select',
					from: 'picked',
					select: { type: 'fields', fields: ['id'] },
				},
			},
			{ model: definition.model, defaultFilters: { employees: gt('id', 1) } },
		);
		expect([filtered.sql, filtered.parameters]).toStrictEqual([
			'WITH "picked" AS (SELECT "employees"."id" FROM "main"."employees" WHERE "employees"."id" > $1) SELECT "picked"."id" FROM "picked"',
			[1n],
		]);
		expect(
			(await adapter.execute(filtered)).sort(
				(left, right) => left.id - right.id,
			),
		).toStrictEqual([{ id: 2 }, { id: 3 }]);
		const orm = createOrm({ schema: definition, adapter });
		const departments = orm.select('departments');
		const employees = orm.select('employees');
		const receipt = vi.fn();
		const named = (replace: boolean) => {
			const hooks = createHookManager().beforeQuery((context) => {
				receipt(context.intent.from, context.fixed, context.statement?.kind);
				if (replace)
					return {
						...context,
						intent: { ...context.intent, where: eq('id', 99) },
					};
			});
			const hooked = createOrm({ schema: definition, adapter, hooks });
			return hooked
				.withCte('picked')
				.as(hooked.select('departments').columns(['id']).where(eq('id', 1)))
				.query((db) => db.select('picked').columns(['id']));
		};
		expect(await named(false).all()).toStrictEqual([{ id: 1 }]);
		expect(receipt).toHaveBeenCalledExactlyOnceWith('picked', true, 'cteQuery');
		receipt.mockClear();
		const prepare = vi.spyOn(database, 'prepare');
		const exec = vi.spyOn(database, 'exec');
		await expect(named(true).all()).rejects.toThrow(
			'beforeQuery cannot replace intent on a fixed CTE read.',
		);
		expect(receipt).toHaveBeenCalledExactlyOnceWith('picked', true, 'cteQuery');
		const relation = eq('departmentId', outerRef('id'));
		const correlated = subquery('employees').where(relation);
		const scalarWhere = eq('id', subquery('employees').max('id'));
		const rewritten = departments.where(
			inSubquery(
				'id',
				subquery('employees').select('departmentId').where(scalarWhere),
			),
		);
		expect(rewritten.plan().execution?.where?.kind).toBe('relation');
		const other = createOrm({
			schema: schema({ employees: { id: 'integer' } }),
			adapter,
		});
		const cases = [
			[
				departments.columns([
					employees.columns(['id']).distinct().asExpr('person'),
				]),
				'Scalar field subquery with unsupported read modifiers',
			],
			[
				departments.columns([
					count().as('groups'),
					correlated.select('id').asExpr('person'),
				]),
				'Correlated scalar projection in an aggregating read',
			],
			[
				departments.where(lt('id', subquery('employees').select('id'))),
				'Scalar field subquery in this comparison',
			],
			[
				departments.where(eq('id', subquery('employees').select('label'))),
				'Columns "id" and "label" use different SQLite value types',
			],
			[
				departments.columns([employees.columns([count().as('n')]).asExpr('n')]),
				'Scalar subquery with an expression projection',
			],
			[
				departments.columns([other.select('employees').count().asExpr('n')]),
				invalidOperation(
					'Aggregate scalar subquery from a different declaring model',
				),
			],
			[
				departments
					.where(eq('id', 3))
					.columns([correlated.avg('id').asExpr('mean', { js: 'bigint' })]),
				'Invalid numeric read option for SQLite aggregate output "mean".',
			],
			[
				departments.columns([
					subquery('employees')
						.select('id')
						.asExpr('identifier', { js: 'string' }),
				]),
				'Invalid numeric read option for SQLite scalar output "identifier".',
			],
			[
				departments.columns([
					employees.count({ as: 'n' }).count({ as: 'n' }).asExpr('n'),
				]),
				'Aggregate scalar subquery with read modifiers',
			],
			[
				departments.columns([
					'id',
					subquery('employees').max('departments.id').asExpr('n'),
				]),
				'Aggregate scalar argument from an enclosing read',
			],
			[
				departments.columns(['id', employees.count().limit(0).asExpr('n')]),
				'Aggregate scalar subquery with read modifiers',
			],
			[
				departments.columns([
					'id',
					employees.count({ as: 'n' }).having(gt('n', 1)).asExpr('n'),
				]),
				'Aggregate scalar subquery with read modifiers',
			],
			[
				departments
					.columns([
						'team',
						count().as('groups'),
						correlated.count().asExpr('n'),
					])
					.groupBy(['team']),
				'Correlated scalar projection in an aggregating read',
			],
			[
				departments.where(eq('id', subquery('employees').max('label'))),
				'Columns "id" and "max" use different SQLite value types',
			],
			[
				employees
					.join('departments', {
						as: 'EMPLOYEES_1',
						on: eq('employees.departmentId', exprRef('EMPLOYEES_1.id')),
					})
					.columns([
						exprRef('employees.id').as('id'),
						subquery('employees')
							.where(eq('departmentId', outerRef('EMPLOYEES_1.id')))
							.count()
							.asExpr('n'),
					]),
				'Qualifiers "EMPLOYEES_1" and "employees_1" compare equal',
			],
			[
				departments.where(
					inSubquery(
						'id',
						subquery('employees').select('id').where(scalarWhere),
					),
				),
				'Aggregate scalar subquery in this filter',
			],
			[rewritten, 'Aggregate scalar subquery in this filter'],
			[
				orm
					.withCte('picked')
					.as(employees.columns(['id']).forUpdate())
					.query((db) => db.select('picked').columns(['id'])),
				'Locking in a named read',
			],
			[
				orm
					.withCte('picked')
					.as(employees)
					.query((db) => db.select('picked').columns(['id'])),
				'Wildcard in a named read producer',
			],
			[
				orm
					.withCte('totals')
					.as(
						employees
							.columns(['departmentId', count()])
							.groupBy(['departmentId']),
					)
					.query((db) => db.select('totals').columns(['departmentId'])),
				'Unnamed expression in a named read producer',
			],
			[
				orm
					.withCte('input')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.withIndex('ID')
					.query((db) => db.select('input')),
				'Index column "ID" collides with another output of "input".',
			],
			[
				orm
					.withCte('input')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.withIndex('true')
					.query((db) => db.select('input')),
				'Boolean keyword "true" as a named output',
			],
			[
				orm
					.withCte('input')
					.fromUnnest({ id: [1] }, {})
					.query((db) => db.select('input')),
				'Column "id" needs a declared source type',
			],
			[
				orm
					.withCte('input')
					.fromUnnest(
						{ id: { length: 1 } as unknown as number[] },
						{ id: 'int4' },
					)
					.query((db) => db.select('input')),
				'Column "id" of fromUnnest CTE "input" must be an array',
			],
			[
				orm
					.withCte('input')
					.fromUnnest({ id: [1], ID: [2] }, { id: 'int4', ID: 'int4' })
					.query((db) => db.select('input')),
				'Invalid withCte: Column "ID" collides with another output of "input"',
			],
			[
				orm
					.withCte('input')
					.fromUnnest(
						{ 'id\uD800': [1], 'id\uD801': [2] },
						{ 'id\uD800': 'int4', 'id\uD801': 'int4' },
					)
					.query((db) => db.select('input')),
				'Use nonempty, well-formed named columns without NUL characters',
			],
			[
				orm
					.withCte('input')
					.fromUnnest({ id: [1] }, { id: 'int4' })
					.query((db) =>
						db
							.select('employees')
							.join('input', { on: eq('employees.id', exprRef('input.id')) })
							.columns([exprRef('id').as('rootId')]),
					),
				'Ambiguous column reference "id"',
			],
			[
				orm
					.withCte('counts')
					.as(employees.columns([count().as('n'), count('label').as('N')]))
					.query((db) => db.select('counts').columns(['n', 'N'])),
				invalidOperation('Named read output "N" collides after folding'),
			],
		] as const;
		for (const [query, message] of cases)
			await expect(query.all()).rejects.toThrow(message);
		expect(prepare).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('refuses Boolean keywords before a named output can capture another label', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE nodes (id INTEGER, parent INTEGER, observed INTEGER, recorded INTEGER);
		INSERT INTO nodes VALUES (1, NULL, 91, 42), (2, 1, 92, 43);`);
	const definition = schema({
		nodes: {
			id: 'integer',
			parent: { type: 'integer', nullable: true },
			observed: 'integer',
			recorded: 'integer',
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const outputs = (alias: string) =>
		[
			exprRef('nodes.observed').as(alias),
			exprRef('nodes.recorded').as('column1'),
			exprRef('nodes.id').as('id'),
		] as const;
	const base = (alias: string) =>
		orm.select('nodes').columns(outputs(alias)).where(eq('id', 1));
	const recursive = (anchor: string, step: string) =>
		orm
			.recursive('walk', {
				base: base(anchor),
				step: orm
					.select('nodes')
					.join('walk', {
						as: 'previous',
						on: eq('nodes.parent', exprRef('previous.id')),
					})
					.columns(outputs(step)),
			})
			.columns(['column1'])
			.orderBy('id');
	const batch = (label: string) =>
		batchValues(
			[[91], [42], [1]],
			[label, 'column1', 'seed'],
			['int4', 'int4', 'int4'],
			{ alias: 'input' },
		);
	const batchStep = orm
		.from(batch('FaLsE'))
		.join('walk', {
			as: 'previous',
			on: eq('input.seed', exprRef('previous.id')),
		})
		.columns([exprRef('input.column1').as('id')]);
	const prepares = vi.spyOn(database, 'prepare');
	for (const [query, label] of [
		[
			orm
				.withCte('named')
				.as(base('true'))
				.query((q) => q.select('named').columns(['column1'])),
			'true',
		],
		[
			orm
				.withCte('named')
				.fromUnnest(
					{ FaLsE: [91], column1: [42] },
					{ FaLsE: 'int4', column1: 'int4' },
				)
				.query((q) => q.select('named').columns(['column1'])),
			'FaLsE',
		],
		[recursive('TRUE', 'other'), 'TRUE'],
		[recursive('other', 'false'), 'false'],
		[
			orm.from(batch('true')).columns([exprRef('input.column1').as('id')]),
			'true',
		],
		[
			orm
				.recursive('walk', {
					base: orm.select('nodes').where(eq('id', 1)).columns(['id']),
					step: batchStep,
				})
				.columns(['id'])
				.orderBy('id'),
			'FaLsE',
		],
	] as const) {
		await expect(query.all()).rejects.toMatchObject({
			name: 'InvalidOperationError',
			message: `Invalid SQLite named output: Boolean keyword "${label}" as a named output is not supported. Choose another name for the output.`,
		});
	}
	expect(prepares).not.toHaveBeenCalled();
	prepares.mockRestore();
	expect(await recursive('other', 'other').all()).toStrictEqual([
		{ column1: 42 },
		{ column1: 43 },
	]);
	expect(
		await orm
			.select('nodes')
			.where(eq('id', 1))
			.columns([exprRef('nodes.observed').as('TrUe')])
			.all(),
	).toStrictEqual([{ TrUe: 91 }]);
});

test('preserves physical Boolean-named columns in bounded scalar SQL and positional writes', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, parent INTEGER, "true" INTEGER);
		INSERT INTO nodes VALUES (1, NULL, 91), (2, 1, 92);`);
	const definition = schema({
		nodes: {
			id: { type: 'integer', primaryKey: true },
			parent: { type: 'integer', nullable: true },
			true: 'integer',
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const parentValue = (column: string) =>
		subquery('nodes')
			.where(eq('id', outerRef(column)))
			.select('true')
			.asExpr('seen');
	const ordinary = orm
		.select('nodes')
		.columns(['id', parentValue('nodes.parent')])
		.where(eq('id', 2));
	const recursive = orm
		.recursive('walk', {
			base: orm
				.select('nodes')
				.where(eq('id', 1))
				.columns(['id', literal(0).as('seen')]),
			step: orm
				.select('nodes')
				.join('walk', {
					as: 'previous',
					on: eq('nodes.parent', exprRef('previous.id')),
				})
				.columns([exprRef('nodes.id').as('id'), parentValue('previous.id')]),
		})
		.columns(['id', 'seen'])
		.orderBy('id');
	const ordered = orm
		.select('nodes')
		.where(eq('id', 1))
		.columns([
			orm
				.select('nodes')
				.columns([exprRef('nodes.id').as('true')])
				.orderBy('true', 'desc')
				.offset(1)
				.asExpr('seen'),
		]);
	expect(await ordinary.all()).toStrictEqual([{ id: 2, seen: 91 }]);
	expect(await recursive.all()).toStrictEqual([
		{ id: 1, seen: 0 },
		{ id: 2, seen: 91 },
	]);
	expect(await ordered.all()).toStrictEqual([{ seen: 1 }]);
	const insert = orm.insert('nodes').values([
		{ id: 3, parent: 2, true: 71 },
		{ id: 4, parent: 3, true: 72 },
	]);
	expect(insert.dump()).toMatchObject({
		sql: 'INSERT INTO "main"."nodes" ("id", "parent", "true") VALUES ($1, $2, $3), ($4, $5, $6)',
		params: [3n, 2n, 71n, 4n, 3n, 72n],
	});
	await insert.execute();
	expect(
		await orm.select('nodes').where(gt('id', 2)).orderBy('id').all(),
	).toStrictEqual([
		{ id: 3, parent: 2, true: 71 },
		{ id: 4, parent: 3, true: 72 },
	]);
});

test('validates composed rank names, output shapes and owners before preparing SQL', (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const adapter = createSqliteAdapter(database);
	const definition = schema({
		nodes: { id: 'integer', parent: 'integer' },
	});
	const orm = createOrm({ schema: definition, adapter });
	const foreign = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const nodes = orm.select('nodes');
	const ids = nodes.columns(['id']);
	const ranked = ids.distinctOn('id');
	const closed = orm.withCte('picked').as(ids);
	const step = nodes
		.join('walk', {
			as: 'previous',
			on: eq('nodes.parent', exprRef('previous.id')),
		})
		.columns([exprRef('nodes.id').as('id')]);
	const recursion = orm.recursive('walk', { base: ids, step }).columns(['id']);
	const keyword = nodes
		.columns([exprRef('id').as('true'), exprRef('parent').as('column1')])
		.distinctOn('id');
	const duplicate = nodes
		.columns([exprRef('id').as('Name'), exprRef('parent').as('name')])
		.distinctOn('id');
	const invalidAlias = nodes
		.columns([exprRef('id').as('bad\0name')])
		.distinctOn('id');
	const unnamed = nodes
		.columns(['id', count()])
		.groupBy(['id'])
		.distinctOn('id');
	const nestedEquality = ranked.unionAll(ids).union(ids);
	const namedProjection = 'List the named columns with .columns([...]).';
	const forbiddenEquality = 'DISTINCT ON under an equality-based set operation';
	const forbiddenNamed = 'DISTINCT ON in a named read';
	const prepare = vi.spyOn(database, 'prepare');
	for (const [query, message] of [
		[
			closed.query((from) => from.select('picked').distinctOn('id')),
			namedProjection,
		],
		[
			closed.query((from) =>
				from.select('picked').columns([]).distinctOn('id'),
			),
			namedProjection,
		],
		[
			closed.query((from) =>
				from.select('picked').columns(['*']).distinctOn('id'),
			),
			namedProjection,
		],
		[
			closed.query((from) =>
				from.select('picked').columns([star()]).distinctOn('id'),
			),
			namedProjection,
		],
		[
			closed.query((from) =>
				from
					.select('picked')
					.columns(['picked.*' as never])
					.distinctOn('id'),
			),
			"CTE 'picked' does not project column 'picked.*'.",
		],
		[
			closed.query((from) =>
				from
					.select('picked')
					.columns([exprRef('picked.*')])
					.distinctOn('id'),
			),
			"CTE 'picked' does not project column '*'.",
		],
		[
			orm
				.withCte('picked')
				.as(nodes.distinctOn('id'))
				.query((from) => from.select('picked').columns(['id'])),
			namedProjection,
		],
		[nodes.distinctOn('id').unionAll(ids), namedProjection],
		[keyword.unionAll(keyword), 'Boolean keyword "true" as a named output'],
		[duplicate.unionAll(duplicate), 'collides after folding'],
		[
			invalidAlias.unionAll(invalidAlias),
			'Invalid unionAll: Use nonempty, well-formed named columns without NUL characters.',
		],
		[
			orm
				.withCte('picked')
				.as(invalidAlias)
				.query((from) => from.select('picked')),
			'Invalid withCte: Use nonempty, well-formed named columns without NUL characters.',
		],
		[
			ids.columns(['id', 'id']).distinctOn('id').unionAll(ids),
			'Repeated projection in a composed ranked read',
		],
		[unnamed.unionAll(unnamed), 'Unnamed expression in a composed ranked read'],
		[
			ids.unionAll(ids.orderBy('id')),
			'Remove the modifier or run that read separately',
		],
		[ranked.union(ids), forbiddenEquality],
		[ids.union(ranked), forbiddenEquality],
		[nestedEquality, forbiddenEquality],
		[ids.unionAll(ranked).except(ids), forbiddenEquality],
		[ranked.intersect(ids), forbiddenEquality],
		[ids.intersectAll(ranked), forbiddenEquality],
		[ranked.exceptAll(ids), forbiddenEquality],
		[
			ids.unionAll(foreign.select('nodes').columns(['id']).distinctOn('id')),
			'Build all arms from the same ORM scope',
		],
		[
			orm.recursive('walk', { base: ranked, step }).columns(['id']),
			forbiddenNamed,
		],
		[
			orm
				.recursive('walk', { base: ids, step: step.distinctOn('nodes.id') })
				.columns(['id']),
			forbiddenNamed,
		],
		[recursion.distinctOn('id'), forbiddenNamed],
		[
			orm
				.withCte('picked')
				.as(ranked)
				.query((from) =>
					from.insert('nodes').from('picked', { columns: ['id'] }),
				),
			forbiddenNamed,
		],
	] as const) {
		expect(() => query.dump(), message).toThrow(message);
	}
	const except = ids.except(ids).intent;
	expect(() =>
		adapter.compileSetOperation(
			{ ...except, right: ranked.unionAll(ids).intent },
			definition.model,
		),
	).toThrow(forbiddenEquality);
	expect(prepare).not.toHaveBeenCalled();
});

test('preserves literal SQLite columns with wildcard spellings', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE scores (id INTEGER, "metric.*" INTEGER, points INTEGER);
		CREATE TABLE teams (id INTEGER, "metric.*" INTEGER, "*" INTEGER);
		INSERT INTO scores VALUES (1, 21, 5), (2, 22, 6);
		INSERT INTO teams VALUES (1, 31, 41), (2, 32, 42);`);
	const orm = createOrm({
		schema: schema({
			scores: { id: 'integer', 'metric.*': 'integer', points: 'integer' },
			teams: { id: 'integer', 'metric.*': 'integer', '*': 'integer' },
		}),
		adapter: createSqliteAdapter(database),
	});
	const scores = orm.select('scores');
	const literal = scores.columns(['metric.*']);
	await expect(literal.orderBy('points').all()).resolves.toStrictEqual([
		{ 'metric.*': 21 },
		{ 'metric.*': 22 },
	]);
	await expect(
		literal
			.distinctOn('points')
			.orderBy('points')
			.unionAll(literal)
			.orderBy('metric.*')
			.all(),
	).resolves.toStrictEqual([
		{ 'metric.*': 21 },
		{ 'metric.*': 21 },
		{ 'metric.*': 22 },
		{ 'metric.*': 22 },
	]);
	const joined = scores.join('teams', {
		as: 'peer',
		on: eq('scores.id', exprRef('peer.id')),
	});
	const rankedJoin = (
		column: 'peer.metric.*' | 'teams.metric.*' | 'peer.METRIC.*',
	) =>
		joined
			.columns([exprRef(column).as('metric')])
			.distinctOn('scores.id')
			.orderBy('scores.id');
	const aliasControl = rankedJoin('peer.metric.*');
	for (const reference of ['teams.metric.*', 'peer.METRIC.*'] as const) {
		const ranked = rankedJoin(reference);
		const union = ranked.unionAll(ranked).orderBy('metric');
		const { sql, params } = union.dump();
		expect(sql).toBe(
			aliasControl.unionAll(aliasControl).orderBy('metric').dump().sql,
		);
		expect(params).toStrictEqual([]);
		await expect(union.all()).resolves.toStrictEqual([
			{ metric: 31 },
			{ metric: 31 },
			{ metric: 32 },
			{ metric: 32 },
		]);
	}
	const teams = orm.select('teams');
	const starColumn = teams
		.columns([exprRef('*').as('metric')])
		.distinctOn('id');
	await expect(
		orm
			.withCte('picked')
			.as(starColumn)
			.query((from) =>
				from.select('picked').columns(['metric']).orderBy('metric'),
			)
			.all(),
	).resolves.toStrictEqual([{ metric: 41 }, { metric: 42 }]);
	const wildcard = teams.columns(['*']).distinctOn('id');
	expect(() => wildcard.unionAll(wildcard).dump()).toThrow(
		'List the named columns with .columns([...]).',
	);
});

test('refuses unsupported authored recursive arms before preparing SQL', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const adapter = createSqliteAdapter(database);
	const definition = schema({
		nodes: { id: 'integer', parent: 'integer', label: 'text' },
	});
	const orm = createOrm({ schema: definition, adapter });
	const from = () => orm.select('nodes');
	const base = from().columns(['id']);
	const recursiveStep = (scope: typeof orm) =>
		scope
			.select('nodes')
			.join('walk', {
				as: 'previous',
				on: eq('nodes.parent', exprRef('previous.id')),
			})
			.columns([exprRef('nodes.id').as('id')]);
	const step = recursiveStep(orm);
	const foreign = createOrm({
		schema: schema({ nodes: { id: 'text' } }),
		adapter,
	});
	const foreignAdapter = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const cases = [
		[
			orm.recursive('walk', {
				base: foreign.select('nodes').columns(['id']),
				step,
			}),
			'Build the anchor and step from the same ORM model and adapter scope',
		],
		[
			orm.recursive('walk', { base, step: recursiveStep(foreignAdapter) }),
			'Build the anchor and step from the same ORM model and adapter scope',
		],
		[
			orm.recursive('walk', {
				base,
				step: orm.from(batchValues([[1]], ['id'], ['int4'], { alias: 'walk' })),
			}),
			'Read the recursive binding exactly once',
		],
		[
			orm.recursive('walk', {
				base,
				step: from()
					.join('walk', {
						as: 'previous',
						type: 'left',
						on: eq('nodes.parent', exprRef('previous.id')),
					})
					.columns([exprRef('nodes.id').as('id')]),
			}),
			'Read the recursive binding on the preserved side of a LEFT JOIN',
		],
		[
			orm.recursive('walk', { base: base.forUpdate(), step }),
			'Locking in a named read',
		],
		[
			orm.recursive('walk', { base, step: step.orderBy('id') }),
			'Use DISTINCT, ordering and pagination in the receiver',
		],
		[
			orm.recursive('walk', { base, step: step.limit(1) }),
			'Use DISTINCT, ordering and pagination in the receiver',
		],
		[
			orm.recursive('walk', {
				base,
				step: step.columns([rowNumber().orderBy('nodes.id').as('id')]),
			}),
			'Apply grouping, aggregates and windows in the receiver',
		],
		[
			orm.recursive('walk', {
				base,
				step: step.columns([exprRef('nodes.label').as('id')]),
			}),
			'Select matching storage and read options at output 1',
		],
		[
			orm.recursive('walk', { base, step, maxDepth: 1.5 }),
			'Use a nonnegative signed 32-bit integer for maxDepth',
		],
		[
			orm.recursive('walk', { base, step, maxDepth: 1 }),
			'Project the depth column "depth" as a signed 32-bit integer in both arms',
		],
	] as const;
	const prepare = vi.spyOn(database, 'prepare');
	for (const [walk, message] of cases)
		await expect(walk.all()).rejects.toThrow(message);
	expect(() =>
		orm.recursive('walk', {
			base,
			step: step.columns([subquery('walk').select('id').asExpr('id')]),
		}),
	).toThrow('Unknown table: walk');
	expect(prepare).not.toHaveBeenCalled();
});

test('keeps Boolean-named recursive include keys and fields through both traversal directions', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE nodes ("FaLsE" INTEGER PRIMARY KEY, "true" INTEGER, "__DBSP_WALK_COLUMN" TEXT);
		INSERT INTO nodes VALUES (42,NULL,'root'),(91,42,'child'),(92,91,'grandchild');`);
	const definition = schema({
		nodes: {
			FaLsE: { type: 'integer', primaryKey: true },
			true: ref('nodes', {
				references: ['FaLsE'],
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
			__DBSP_WALK_COLUMN: 'text',
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const select = {
		type: 'fields',
		fields: ['FaLsE', 'true', '__DBSP_WALK_COLUMN'],
	} as const;
	const descendants = orm
		.select('nodes')
		.columns(['FaLsE'])
		.where(eq('FaLsE', 42))
		.include('children', {
			recursive: true,
			direction: 'descendants',
			maxDepth: 2,
			flat: true,
			select,
		});
	const ancestors = orm
		.select('nodes')
		.columns(['FaLsE'])
		.where(eq('FaLsE', 92))
		.include('parent', {
			recursive: true,
			direction: 'ancestors',
			maxDepth: 2,
			flat: true,
			omitSelf: true,
			select,
		});
	expect(await descendants.first()).toStrictEqual({
		FaLsE: 42,
		children: [
			{ FaLsE: 42, true: null, __DBSP_WALK_COLUMN: 'root', depth: 0 },
			{ FaLsE: 91, true: 42, __DBSP_WALK_COLUMN: 'child', depth: 1 },
			{ FaLsE: 92, true: 91, __DBSP_WALK_COLUMN: 'grandchild', depth: 2 },
		],
	});
	expect(await ancestors.first()).toStrictEqual({
		FaLsE: 92,
		parent: [
			{ FaLsE: 91, true: 42, __DBSP_WALK_COLUMN: 'child', depth: 1 },
			{ FaLsE: 42, true: null, __DBSP_WALK_COLUMN: 'root', depth: 2 },
		],
	});
});

test('refuses recursive includes with unsupported keys or a sibling JOIN before preparing SQL', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const roles = { parent: 'parent', children: 'children' } as const;
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		employees: {
			id,
			parentId: ref('employees', { nullable: true, roles }),
			teamId: ref('teams', { as: 'team' }),
		},
		teams: { id },
		tags: {
			id: { type: 'uuid', primaryKey: true },
			parentId: ref('tags', { nullable: true, roles }),
		},
		codes: {
			id: { type: 'string', dbType: 'bytea', primaryKey: true },
			parentId: ref('codes', { nullable: true, roles }),
		},
	});
	database.exec(`CREATE TABLE employees (id INTEGER PRIMARY KEY, "parentId" INTEGER, "teamId" INTEGER);
		CREATE TABLE teams (id INTEGER PRIMARY KEY);
		CREATE TABLE tags (id TEXT PRIMARY KEY, "parentId" TEXT);
		INSERT INTO teams VALUES (1);
		INSERT INTO employees VALUES (1,NULL,1),(2,1,1);
		INSERT INTO tags VALUES ('00000000-0000-0000-0000-00000000000f',NULL),
			('00000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-00000000000f'),
			('00000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-00000000000f');`);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const root = orm.select('employees').columns(['id']).where(eq('id', 1));
	const recursive = {
		recursive: true,
		direction: 'descendants',
		flat: true,
		omitSelf: true,
		select: { type: 'fields', fields: ['id'] },
	} as const;
	const join = {
		join: 'left',
		select: { type: 'fields', fields: ['id'] },
	} as const;
	expect(await root.include('team', join).all()).toStrictEqual([
		{ id: 1, team: { id: 1 } },
	]);
	expect(await root.include('children', recursive).all()).toStrictEqual([
		{ id: 1, children: [{ id: 2, depth: 1 }] },
	]);
	const tag = (end: string) => `00000000-0000-0000-0000-00000000000${end}`;
	expect(
		await orm
			.select('tags')
			.columns(['id'])
			.where(isNull('parentId'))
			.include('children', recursive)
			.all(),
	).toStrictEqual([
		{
			id: tag('f'),
			children: [
				{ id: tag('a'), depth: 1 },
				{ id: tag('b'), depth: 1 },
			],
		},
	]);
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		root.include('children', recursive).include('team', join).all(),
	).rejects.toThrow('Read the JOIN include in a separate typed SELECT.');
	await expect(
		orm.select('codes').include('children', recursive).all(),
	).rejects.toThrow(
		'Use matching signed integer keys, UUID keys or binary text keys.',
	);
	expect(prepare).not.toHaveBeenCalled();
});

test('refuses a standalone expression whose value or name would differ', () => {
	const database = openSqliteDatabase();
	try {
		const orm = createOrm({
			schema: schema({ employees: { id: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const prepare = vi.spyOn(database, 'prepare');
		const otherCast =
			'Cast a value to its own type, a number to a wider one, or a text to a number or a Boolean.';
		for (const [expression, message] of [
			[param(5).as('v'), 'Cast a bound value to its type to select it.'],
			[param(true).as('v'), 'Cast a bound value to its type to select it.'],
			[cast(param('true'), 'boolean').as('v'), 'Use a valid boolean value'],
			[
				cast(param('1.5'), 'float8').as('v'),
				'Use a valid double precision value',
			],
			[cast(literal(1.5), 'int').as('v'), otherCast],
			[
				cast(literal(1), 'text').as('v'),
				'Select the typed value and format it in the application.',
			],
			[cast(param('{}'), 'json').as('v'), otherCast],
			[cast(param('2024-02-30'), 'date').as('v'), 'Use a valid date value'],
			[cast(param(5), 'int'), 'Name the cast with .as().'],
			[fn('now').as('v'), 'not supported yet'],
			[fn('nextval', literal('s')).as('v'), 'not supported yet'],
			[
				fn('generate_series', literal(1), literal(3)).as('v'),
				'not supported yet',
			],
			[star(), "selectExpression() cannot read column '*'"],
			[
				cast(param('2024-01-31 12:34:56'), 'timestamptz').as('v'),
				'Write the offset of a timestamp with a time zone',
			],
		] as const)
			expect(() => orm.selectExpression(expression).sql, message).toThrow(
				message,
			);
		expect(() => cast(param('1.25'), 'numeric(3,1)')).toThrow(
			'Invalid type name: numeric(3,1)',
		);
		// A filter compares with the value itself.
		const read = orm.select('employees').columns(['id']);
		for (const filtered of [
			read.where(gt('id', cast(param(1), 'int'))),
			read.groupBy(['id']).having(gt('id', cast(param(1), 'int'))),
		])
			expect(() => filtered.dump()).toThrow('Expression in a comparison');
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('refuses unsupported grouped reads before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		const adapter = createSqliteAdapter(database);
		const prepare = vi.spyOn(database, 'prepare');
		const exec = vi.spyOn(database, 'exec');
		const orm = createOrm({
			schema: schema({
				employees: {
					id: 'integer',
					team: 'text',
					label: 'text',
					units: 'integer',
					quota: 'bigint',
					rate: { type: 'number', dbType: 'double precision' },
					pay: 'decimal',
					details: 'jsonb',
					tags: { type: 'text', dbType: 'text[]' },
					departmentId: ref('departments', { as: 'department' }),
				},
				departments: { id: 'integer', label: 'text' },
			}),
			adapter,
		});
		const read = orm.select('employees');
		const grouped = read.columns(['team', count().as('n')]).groupBy(['team']);
		const cases = [
			[
				read.groupBy(['team']),
				'List the grouped outputs explicitly with .columns(...).',
			],
			[
				read.columns(['team', 'id', count().as('n')]).groupBy(['team']),
				'Include "id" in groupBy() or select it through an aggregate.',
			],
			[
				grouped.having(gt('id', 1)),
				'Include "id" in groupBy() or select it through an aggregate.',
			],
			[
				grouped.having(eq('team', exprRef('label'))),
				'Include "label" in groupBy() or select it through an aggregate.',
			],
			[
				grouped.having(gt('n', exprRef('id'))),
				'Include "id" in groupBy() or select it through an aggregate.',
			],
			[
				grouped.having(lt('id', exprRef('n'))),
				'Include "id" in groupBy() or select it through an aggregate.',
			],
			[
				grouped.having(gt('n', exprRef('team'))),
				'Compare two integer values or two text values.',
			],
			[
				grouped.orderBy('id'),
				'Include "id" in groupBy() or select it through an aggregate.',
			],
			[grouped.having(gt('n', '0.5')), 'expected a valid bigint assignment'],
			[
				read.columns(['details', count().as('n')]).groupBy(['details']),
				'Grouping by JSONB document "details" in a SQLite read is not supported yet (#2341). Group by a field that ->> extracts in a named read.',
			],
			[
				read.columns([count(distinct('pay')).as('n')]),
				'Use a column with a supported SQLite equality in place of "pay".',
			],
			[
				read.columns([count(distinct('tags')).as('n')]),
				'Use a column with a supported SQLite equality in place of "tags".',
			],
			[
				read.columns([count(distinct('details')).as('n')]),
				'Grouping by JSONB document "details" in a SQLite read is not supported yet (#2341). Group by a field that ->> extracts in a named read.',
			],
			...(['tags', 'pay'] as const).map(
				(field) =>
					[
						read.columns([field, count().as('n')]).groupBy([field]),
						`Use a column with a supported SQLite equality in place of "${field}".`,
					] as const,
			),
			...[
				fn('count', literal(1)).as('n'),
				fn('count').as('n'),
				fn('count', 'units', 'id').as('n'),
				fn('sum', star()).as('n'),
			].map(
				(fold) =>
					[
						read.columns([fold]),
						'Use one declared column, or COUNT(*) for a row count.',
					] as const,
			),
			[
				read.columns([
					fn('sum', op('*', sum('units'), literal(2))).as('value'),
				]),
				'Give an aggregate a calculation without an aggregate.',
			],
			[
				read.columns([
					fn(
						'sum',
						op('*', fn('sum', op('*', exprRef('units'), 2)), literal(2)),
					).as('value'),
				]),
				'Give an aggregate a calculation without an aggregate.',
			],
			[
				read.columns([fn('sum', op('*', exprRef('rate'), 2)).as('value')]),
				'Use an integer or decimal column, or use MIN and MAX with a text or date column.',
			],
			[
				read.columns([
					fn('sum', op('*', exprRef('units'), 2))
						.filter(op('*', exprRef('units'), 2).gt(4))
						.as('value'),
				]),
				'Computed predicate in this filter',
			],
			[
				read.columns([fn('avg', op('*', exprRef('rate'), 2)).as('value')]),
				'Use an integer or decimal column, or use MIN and MAX with a text or date column.',
			],
			[
				read
					.columns(['team', op('/', sum('units'), exprRef('id')).as('value')])
					.groupBy(['team']),
				'Include "id" in groupBy() or select it through an aggregate.',
			],
			[grouped.having(count().gt(literal(1.5))), /integer/i],
			[grouped.having(literal(1.5).lt(count())), /integer/i],
			[
				read.columns([fn('count', star()).as('n')]).having(gt('n', 1)),
				/["']n["']/,
			],
			[
				read.columns([fn('count', star()), fn('count', exprRef('units'))]),
				'Duplicate SQLite output "count".',
			],
			[
				read.columns([count().filter(eq('department.label', 'Ops')).as('n')]),
				/relation filter/i,
			],
			[
				read.columns([
					count()
						.filter(existsSubquery(subquery('departments')))
						.as('n'),
				]),
				/subquery/i,
			],
			...[sum('rate').as('value'), avg('rate').as('value')].map(
				(fold) =>
					[
						read.columns([fold]),
						'Use an integer or decimal column, or use MIN and MAX with a text or date column.',
					] as const,
			),
			[
				read.columns([avg('units').as('mean')]).having(gt('mean', 2)),
				'Comparison or ordering of decimal column "avg"',
			],
			[
				read.columns([avg('units').as('mean')]).having(gt('mean', param(null))),
				'Comparison or ordering of decimal column "avg"',
			],
			[
				grouped.having(literal(10).lt(avg('units'))),
				'Comparison or ordering of decimal column "avg"',
			],
			[
				read.columns([sum('quota').as('total')]).having(gt('total', 2)),
				'Comparison or ordering of decimal column "sum"',
			],
			[grouped.having(eq('department.label', 'Ops')), /relation filter/i],
			[grouped.having(existsSubquery(subquery('departments'))), /subquery/i],
			[
				read
					.where(eq('id', 0))
					.columns([min('label').as('low', { js: 'number' })]),
				'Invalid numeric read option for SQLite aggregate output "low".',
			],
			[
				read
					.where(eq('id', 0))
					.columns([avg('units').as('mean', { js: 'bigint' })]),
				'Invalid numeric read option for SQLite aggregate output "mean".',
			],
			[
				read.count().forUpdate(),
				'Use forUpdate() without grouping or aggregates.',
			],
			[grouped.forUpdate(), 'FOR UPDATE/SHARE is incompatible with GROUP BY'],
		] as const;
		for (const [query, message] of cases) {
			expect(() => query.dump(), String(message)).toThrow(message);
			await expect(query.all()).rejects.toThrow(message);
		}
		expect(prepare).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('preserves narrow extrema and uses the type of an explicit integer literal', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE employees (id INTEGER, units INTEGER); INSERT INTO employees VALUES (1,-32768), (2,1), (3,32767), (4,NULL), (5,1)',
		);
		const orm = createOrm({
			schema: schema({
				employees: {
					id: 'integer',
					units: { type: 'integer', dbType: 'smallint', nullable: true },
				},
			}),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('employees');
		const aggregate = read.columns([max('units').as('high')]);
		const signedText = aggregate.having(gt('high', '+32766'));
		const literalBoundary = aggregate.having(max('units').gt(literal(40000)));
		for (const [query, parameters, rows] of [
			[signedText, [32766n], [{ high: 32767 }]],
			[literalBoundary, [40000n], []],
		] as const) {
			expect(query.dump().sql).toBe(
				'SELECT "max"("employees"."units") AS "high" FROM "main"."employees" HAVING "max"("employees"."units") > $1',
			);
			expect(query.dump().params).toStrictEqual(parameters);
			expect(await query.all()).toStrictEqual(rows);
		}
		expect(() => aggregate.having(gt('high', 40000)).dump()).toThrow(
			'expected a valid smallint assignment',
		);
		expect(() =>
			read
				.columns([min('units').as('low')])
				.having(gt('low', 40000))
				.dump(),
		).toThrow('expected a valid smallint assignment');
		const exactOne = read.avg('units', 'mean').where(eq('id', 2));
		expect(exactOne.dump().sql).toBe(
			'SELECT "dbsp_integer_avg"("employees"."units") AS "mean" FROM "main"."employees" WHERE "employees"."id" = $1',
		);
		expect(exactOne.dump().params).toStrictEqual([2n]);
		expect(await exactOne.all()).toStrictEqual([
			{ mean: '1.00000000000000000000' },
		]);
		const wideSum = read
			.columns([
				sum('units').as('total'),
				fn('sum', distinct('units')).as('uniqueTotal'),
				avg('units').as('mean'),
			])
			.where(gt('id', 1));
		expect(wideSum.dump().sql).toBe(
			'SELECT "sum"("employees"."units") AS "total", "sum"(DISTINCT "units") AS "uniqueTotal", "dbsp_integer_avg"("employees"."units") AS "mean" FROM "main"."employees" WHERE "employees"."id" > $1',
		);
		expect(wideSum.dump().params).toStrictEqual([1n]);
		expect(await wideSum.all()).toStrictEqual([
			{ total: 32769n, uniqueTotal: 32768n, mean: '10923.0000000000000000' },
		]);
	} finally {
		database.close();
	}
});

test('refuses unsupported joins and orders before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		const adapter = createSqliteAdapter(database);
		const prepare = vi.spyOn(database, 'prepare');
		const execute = vi.spyOn(adapter, 'execute');
		const definition = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				departmentId: ref('departments', { as: 'department' }),
			},
			departments: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
				amount: { type: 'decimal', dbType: 'numeric(8,2)' },
			},
		});
		const orm = createOrm({ schema: definition, adapter });
		const aliases = orm
			.select('employees')
			.join('departments', { as: 'D', on: eq('departmentId', exprRef('D.id')) })
			.join('departments', {
				as: 'd',
				on: eq('departmentId', exprRef('d.id')),
			});
		const aliasError = new InvalidOperationError(
			'SQLite qualifier',
			'Qualifiers "D" and "d" compare equal. Choose a different join alias.',
		);
		expect(() => aliases.dump()).toThrow(aliasError);
		await expect(aliases.all()).rejects.toThrow(aliasError);
		const compared = orm.select('employees').join('departments', {
			as: 'department',
			on: eq('departmentId', exprRef('department.name')),
		});
		const comparisonError = new InvalidOperationError(
			'SQLite comparison',
			'Columns "departmentId" and "name" use different SQLite value types. Compare columns of the same declared type.',
		);
		expect(() => compared.dump()).toThrow(comparisonError);
		await expect(compared.all()).rejects.toThrow(comparisonError);
		const distinct = orm
			.select('employees')
			.join('employees', {
				as: 'colleague',
				on: eq('departmentId', exprRef('colleague.departmentId')),
			})
			.columns(['id'])
			.distinct()
			.orderBy('colleague.id');
		const distinctError =
			'Include the ORDER BY column in the SELECT DISTINCT projection.';
		expect(() => distinct.dump()).toThrow(distinctError);
		await expect(distinct.all()).rejects.toThrow(distinctError);
		const joined = orm.select('employees').join('department');
		const allRanges = joined.columns([]);
		const wildcardError =
			'Select the root wildcard explicitly with columns(["*"]).';
		expect(() => allRanges.dump()).toThrow(wildcardError);
		await expect(allRanges.all()).rejects.toThrow(wildcardError);
		const ambiguous = joined.columns([exprRef('id').as('rootId')]);
		const ambiguityError = 'Qualify the column with its table or join alias.';
		expect(() => ambiguous.dump()).toThrow(ambiguityError);
		await expect(ambiguous.all()).rejects.toThrow(ambiguityError);
		const replacement = distinct.plan().intent;
		const receipt = vi.fn();
		const hooks = createHookManager().beforeQuery((context) => {
			receipt(context.intent.from);
			return { ...context, intent: replacement };
		});
		const hooked = createOrm({ schema: definition, adapter, hooks });
		await expect(hooked.select('employees').all()).rejects.toThrow(
			distinctError,
		);
		expect(receipt).toHaveBeenCalledExactlyOnceWith('employees');
		expect(execute).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('refuses SQL expression syntax in the adapter compiler and through the ORM', async () => {
	const database = openSqliteDatabase();
	try {
		const adapter = createSqliteAdapter(database);
		const prepare = vi.spyOn(database, 'prepare');
		const definition = schema({
			employees: { id: 'integer', tags: { type: 'text', dbType: 'text[]' } },
		});
		const orm = createOrm({ schema: definition, adapter });
		const ids = array(literal(1));
		const read = orm.select('employees').columns([ids.as('ids')]);
		expect(() =>
			adapter.compile(read.plan(), { model: definition.model }),
		).toThrow(nativeArrayRefusal);
		expect(() => read.dump()).toThrow(nativeArrayRefusal);
		await expect(read.all()).rejects.toThrow(nativeArrayRefusal);
		for (const type of ['integer[]', '_int4']) {
			expect(() =>
				orm
					.select('employees')
					.columns([cast(literal('{1}'), type).as('ids')])
					.dump(),
			).toThrow(nativeArrayRefusal);
		}
		expect(() =>
			orm
				.select('employees')
				.columns([fn('pg_catalog.array_agg', exprRef('id')).as('ids')])
				.dump(),
		).toThrow(nativeArrayRefusal);
		const aggregate = plan(
			{
				type: 'select',
				from: 'employees',
				select: {
					type: 'aggregate',
					aggregates: [{ function: 'array_agg', field: 'id' }],
				},
			},
			definition.model,
		);
		expect(() =>
			adapter.compile(aggregate, { model: definition.model }),
		).toThrow(nativeArrayRefusal);
		const tags = subquery('employees')
			.select(array(literal('staff')))
			.build();
		await expect(
			orm.insert('employees').values({ id: 1, tags }).execute(),
		).rejects.toThrow(nativeArrayRefusal);
		expect(() =>
			orm
				.insert('employees')
				.values({ tags: array(literal('staff')) })
				.dump(),
		).toThrow(nativeArrayRefusal);
		const readTags = vi.fn(() => array(literal('staff')));
		expect(() =>
			orm
				.insert('employees')
				.values({
					get tags() {
						return readTags();
					},
				})
				.dump(),
		).toThrow(nativeArrayRefusal);
		expect(readTags).toHaveBeenCalledTimes(1);
		readTags.mockClear();
		expect(() =>
			orm
				.insert('employees')
				.values([
					{
						id: 1,
						get tags() {
							return readTags();
						},
					},
					{ id: 2, tags: [] },
				])
				.dump(),
		).toThrow(nativeArrayRefusal);
		expect(readTags).toHaveBeenCalledTimes(1);
		const window = orm
			.select('employees')
			.columns([rowNumber().as('position')]);
		const windowRefusal = expect.objectContaining({
			constructor: InvalidOperationError,
			message:
				'Invalid SQLite window: Add .orderBy() to row_number(). Include a tie breaker when the row position matters.',
		});
		expect(() =>
			adapter.compile(window.plan(), { model: definition.model }),
		).toThrow(windowRefusal);
		await expect(window.all()).rejects.toThrow(windowRefusal);
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('executes a standalone NQL write with typed returning columns', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		'CREATE TABLE employees(id INTEGER PRIMARY KEY, active INTEGER NOT NULL)',
	);
	const before = vi.fn();
	const after = vi.fn();
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({
		schema: schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				active: 'boolean',
			},
		}),
		adapter,
		hooks: createHookManager()
			.beforeMutation(({ operation, cardinality }) => {
				before(operation, cardinality);
			})
			.afterMutation(({ sql, parameters, affectedRows }, rows) => {
				after(sql, parameters, affectedRows, rows);
			}),
	});
	const query = orm.nql`insert into employees set id = ${1}, active = ${true}
		| select id as written, active | bind unused`;
	const sql =
		'INSERT INTO "main"."employees" ("id", "active") VALUES ($1, $2) RETURNING "employees"."id" AS "written", "employees"."active" AS "active"';
	const prepare = vi.spyOn(database, 'prepare');
	expect(query.dump()).toMatchObject({ sql, params: [1n, 1n] });
	expect(prepare).not.toHaveBeenCalled();
	expect(before).not.toHaveBeenCalled();
	expect(after).not.toHaveBeenCalled();
	expect(await orm.select('employees').all()).toStrictEqual([]);
	expect(await query.all()).toStrictEqual([{ written: 1, active: true }]);
	expect(before).toHaveBeenCalledExactlyOnceWith('insert', 'single');
	expect(after).toHaveBeenCalledExactlyOnceWith(sql, [1n, 1n], 1, [
		{ written: 1, active: true },
	]);
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 1, active: true },
	]);
	const first =
		await orm.nql`insert into employees values (id = 2, active = true),
		(id = 3, active = false) | select id`.first();
	expect([{ id: 2 }, { id: 3 }]).toContainEqual(first);
	expect(
		await orm.nql`update employees set active = false where id = 1`.run(),
	).toBeUndefined();
	expect(after).toHaveBeenLastCalledWith(
		'UPDATE "main"."employees" SET "active" = $1 WHERE "employees"."id" = $2',
		[0n, 1n],
		1,
		[],
	);
	expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
		{ id: 1, active: false },
		{ id: 2, active: true },
		{ id: 3, active: false },
	]);
});

test('reports whether a standalone NQL upsert changed a row before result hooks', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees(id INTEGER PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL);
		INSERT INTO employees VALUES (1,'Inactive',0),(2,'Active',1);`);
	const after = vi.fn();
	const orm = createOrm({
		schema: schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
				active: 'boolean',
			},
		}),
		adapter: createSqliteAdapter(database),
		hooks: createHookManager().afterMutation(({ affectedRows }, rows) => {
			after(affectedRows, rows);
			if (affectedRows === 0) return [{ written: 0 } as (typeof rows)[number]];
		}),
	});
	const upsert = (id: number) => orm.nql`
		upsert into employees on id set id = ${id}, name = ${'New'}, active = ${false}
		where active = true | select id as written
	`;
	expect(upsert(1).dump()).toMatchObject({
		sql: 'INSERT INTO "main"."employees" ("id", "name", "active") VALUES ($1, $2, $3) ON CONFLICT ("id") DO UPDATE SET "id" = $4, "name" = $5, "active" = $6 WHERE "employees"."active" = $7 RETURNING "employees"."id" AS "written"',
		params: [1n, 'New', 0n, 1n, 'New', 0n, 1n],
	});
	expect(await upsert(1).all()).toStrictEqual([{ written: 0 }]);
	expect(await upsert(2).all()).toStrictEqual([{ written: 2 }]);
	expect(await upsert(3).all()).toStrictEqual([{ written: 3 }]);
	expect(after.mock.calls).toStrictEqual([
		[0, []],
		[1, [{ written: 2 }]],
		[1, [{ written: 3 }]],
	]);
	expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
		{ id: 1, name: 'Inactive', active: false },
		{ id: 2, name: 'New', active: false },
		{ id: 3, name: 'New', active: false },
	]);
});

test('uses live defaults and returns mixed INSERT rows in input order', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL,
		note TEXT DEFAULT 'live', qty INTEGER NOT NULL DEFAULT 13)`);
	const orm = createOrm({
		schema: schema({
			inventory: {
				id: { type: 'integer', primaryKey: true, autoIncrement: true },
				tag: 'text',
				note: { type: 'text', nullable: true, default: "'declared'" },
				qty: { type: 'integer', default: '7' },
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const insert = orm
		.insert('inventory')
		.values([
			{ tag: 'Z' },
			{ tag: 'B', note: null, qty: 11 },
			{ tag: 'A' },
			{ tag: 'C', note: 'written' },
		])
		.returning(['id', 'tag', 'note', 'qty']);
	const returning =
		' RETURNING "inventory"."id" AS "id", "inventory"."tag" AS "tag", "inventory"."note" AS "note", "inventory"."qty" AS "qty"';
	expect(insert.dump()).toMatchObject({
		sql: [
			'INSERT INTO "main"."inventory" ("tag") VALUES ($1)',
			'INSERT INTO "main"."inventory" ("tag", "note", "qty") VALUES ($2, NULL, $3)',
			'INSERT INTO "main"."inventory" ("tag") VALUES ($4)',
			'INSERT INTO "main"."inventory" ("tag", "note") VALUES ($5, $6)',
		]
			.map((sql) => sql + returning)
			.join(';\n'),
		params: ['Z', 'B', 11n, 'A', 'C', 'written'],
	});
	const fluentRows = [
		{ id: 1, tag: 'Z', note: 'live', qty: 13 },
		{ id: 2, tag: 'B', note: null, qty: 11 },
		{ id: 3, tag: 'A', note: 'live', qty: 13 },
		{ id: 4, tag: 'C', note: 'written', qty: 13 },
	];
	expect(await insert.execute()).toStrictEqual(fluentRows);
	const valuesRows = [
		{ id: 5, tag: 'V', note: 'live', qty: 13 },
		{ id: 6, tag: 'W', note: null, qty: 13 },
	];
	const setRows = [
		{ id: 7, tag: 'X', note: 'live', qty: 13 },
		{ id: 8, tag: 'Y', note: 'set', qty: 13 },
	];
	expect(
		await orm.nql`insert into inventory values (tag = 'V'), (tag = 'W', note = null)
		| select id, tag, note, qty`.all(),
	).toStrictEqual(valuesRows);
	expect(
		await orm.nql`insert into inventory set tag = 'X' | set tag = 'Y', note = 'set'
		| select id, tag, note, qty`.all(),
	).toStrictEqual(setRows);
	expect(await orm.select('inventory').orderBy('id').all()).toStrictEqual([
		...fluentRows,
		...valuesRows,
		...setRows,
	]);
});

test('refuses unsupported NQL program shapes and used read filters before opening a transaction', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE employees(id INT); CREATE TABLE records(id INT); INSERT INTO employees VALUES (1)',
		);
		const adapter = createSqliteAdapter(database);
		const compile = vi.spyOn(adapter, 'compile');
		const transaction = vi.spyOn(adapter, 'transaction');
		const prepare = vi.spyOn(database, 'prepare');
		const beforeRead = vi.fn();
		const beforeWrite = vi.fn();
		const tables = {
			employees: { id: 'integer' },
			records: { id: 'integer' },
			badges: { id: 'integer', label: 'text' },
		} as const;
		const orm = createOrm({
			schema: schema(tables),
			adapter,
			hooks: createHookManager()
				.beforeQuery(beforeRead)
				.beforeMutation(beforeWrite),
		});
		const filtered = createOrm({
			schema: schema(tables, undefined, {
				defaultFilters: {
					employees: {
						kind: 'expression',
						expr: op('=', array(literal(1)), array(literal(1))).intent,
					},
				},
			}),
			adapter,
			hooks: createHookManager()
				.beforeQuery(beforeRead)
				.beforeMutation(beforeWrite),
		});
		const programs = [
			[
				orm.nql`update employees set id = 2 where id = 1 | select id | bind written
				insert into records from badges | select id`,
				'"badges" and "records" do not both have "label". Use a binding with an explicit projection.',
			],
			[
				orm.nql`employees | select * | bind everything
				insert into records from everything | select id`,
				'Select named columns of NQL binding "everything"',
			],
			[
				orm.nql`employees | select * | bind everything
				everything | select * | bind relayed
				update employees set id = 2 where id = 1 | select id | bind written
				insert into records from relayed | select id`,
				'Select named columns of NQL binding "relayed"',
			],
			[
				orm.nql`update employees set id = 2 where id = 1 | select id as extra | bind written
				insert into records from written | select id`,
				'Column "extra" is not declared on "records"',
			],
			[
				filtered.nql`insert into records set id = 4 | select id | bind written
				with chosen as (employees | select id)
				chosen | select id`,
				'Native array expressions are not supported',
			],
			[
				filtered.nql`insert into records set id = 4 | select id | bind written
				written | select id | union all (employees | select id)`,
				'Native array expressions are not supported',
			],
			[
				orm.nql`update employees set id = 2 where id = 1 | select * | bind written
				written | select id`,
				invalidOperation('NQL binding with an unnamed RETURNING column'),
			],
			[
				orm.nql`update employees set id = 2 where id = 1 | select id as picked, id as "Picked" | bind written
				written | select picked`,
				invalidOperation('Colliding output column'),
			],
			[
				orm.nql`update employees set id = 2 where id = 1 | select id | bind picked
				employees | select id | bind "Picked"
				picked | where id in ("Picked") | select id`,
				'collides after folding',
			],
			[
				filtered.nql`insert into records set id = 4 | select id | bind written
				employees | select id`,
				'Native array expressions are not supported',
			],
			[
				filtered.nql`employees | select id | bind picked
				insert into records set id = 4 | select id | bind written
				picked | select id`,
				'Native array expressions are not supported',
			],
		] as const;
		for (const [program, refusal] of programs) {
			expect(() => program.dump()).toThrow(refusal);
			await expect(program.all()).rejects.toThrow(refusal);
		}
		expect(transaction).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
		expect(beforeRead).not.toHaveBeenCalled();
		expect(beforeWrite).not.toHaveBeenCalled();
		expect(
			await filtered.nql`employees | select id | bind unused
			insert into records set id = 5 | select id | bind written
			written | select id`.all(),
		).toStrictEqual([{ id: 5 }]);
		expect(await orm.select('records').all()).toStrictEqual([{ id: 5 }]);
		const repair = createOrm({
			schema: schema(tables),
			adapter,
			hooks: createHookManager().beforeMutation((context) => {
				const data = context.data as { id?: number } | undefined;
				if (data?.id === 1.5) data.id = 6;
				return context;
			}),
		});
		const repaired = repair.nql`
			insert into records set id = 1.5 | select id | bind written
			written | select id
		`;
		expect(() => repaired.dump()).toThrow('integer assignment');
		expect(await repaired.all()).toStrictEqual([{ id: 6 }]);
		beforeRead.mockClear();
		compile.mockClear();
		expect(
			await orm.nql`employees | select id | bind unused`.all(),
		).toStrictEqual([{ id: 1 }]);
		expect(beforeRead).toHaveBeenCalledTimes(1);
		const stream = orm.select('employees').columns(['id']).stream();
		expect(await stream.next()).toStrictEqual({
			done: false,
			value: { id: 1 },
		});
		expect(await stream.next()).toStrictEqual({ done: true, value: undefined });
		expect(compile).toHaveBeenCalledTimes(2);
		await orm.transaction(
			async (tx) => {
				expect(await tx.nql`employees | select id`.all()).toStrictEqual([
					{ id: 1 },
				]);
				prepare.mockClear();
				await expect(tx.nql`employees | for update`.all()).rejects.toThrow(
					'Use a writable SQLite transaction for forUpdate().',
				);
				expect(prepare).not.toHaveBeenCalled();
			},
			{ readOnly: true },
		);
	} finally {
		database.close();
	}
});

test('carries exact SQLite binding values and distinguishes empty captures from NULL', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE documents(id INT PRIMARY KEY, amount TEXT, wide INTEGER, props TEXT, labels TEXT, token BLOB, stamp TEXT);
		CREATE TABLE archive(id INT PRIMARY KEY, exact TEXT, wide INTEGER, props TEXT, token BLOB, stamp TEXT);
		CREATE TABLE records(id INT PRIMARY KEY, code INTEGER);
		INSERT INTO records VALUES (1, NULL), (2, 1);`);
	database
		.prepare(`INSERT INTO documents VALUES
		(1, ?, ?, ?, ?, ?, ?), (3, NULL, NULL, 'null', NULL, NULL, NULL), (4, NULL, NULL, NULL, NULL, NULL, NULL)`)
		.run(
			'9007199254740993.000001',
			9007199254740993n,
			'{"n":9007199254740993,"nested":[null,"λ"]}',
			'["λ","comma, inside",null]',
			new Uint8Array([0, 255]),
			'2026-01-02T03:04:05.123456',
		);
	const bindings = vi.fn();
	const nativePrepare = database.prepare.bind(database);
	vi.spyOn(database, 'prepare').mockImplementation((text) => {
		const statement = nativePrepare(text);
		if (
			text.startsWith('WITH') ||
			text.startsWith('INSERT INTO "main"."archive"')
		) {
			const all = statement.all.bind(statement);
			vi.spyOn(statement, 'all').mockImplementation((...params) => {
				bindings(text, ...params);
				return all(...params);
			});
		}
		return statement;
	});
	const carried = {
		id: { type: 'integer', primaryKey: true },
		wide: { type: 'bigint', nullable: true },
		props: { type: 'json', dbType: 'jsonb', nullable: true },
		token: { type: 'string', dbType: 'bytea', nullable: true },
		stamp: { type: 'timestamp', dbType: 'timestamp', nullable: true },
	} as const;
	const orm = createOrm({
		schema: schema({
			documents: {
				...carried,
				amount: { type: 'decimal', nullable: true },
				labels: { type: 'text', dbType: 'text[]', nullable: true },
			},
			archive: { ...carried, exact: { type: 'decimal', nullable: true } },
			records: {
				id: { type: 'integer', primaryKey: true },
				code: { type: 'integer', nullable: true },
			},
		}),
		adapter: createSqliteAdapter(database),
		hooks: createHookManager().afterMutation(({ table }, rows) => {
			if (table !== 'documents') return;
			for (const row of rows) {
				const token = (row as { token?: Uint8Array }).token;
				token?.fill(2);
			}
			return rows.map((row) => ({
				...(row as object),
				exact: '0',
			})) as typeof rows;
		}),
	});
	const returning = orm.nql`
		update documents set id = 2 where id = 1 | select id, amount as exact, wide, props, labels, token, stamp | bind capture
		capture | select id, exact, wide, props, labels, token, stamp
	`;
	const snapshot = orm.nql`
		documents | select id, amount as exact, wide, props, labels, token, stamp | order by id | bind capture
		update documents set amount = null where id = 2 | select id | bind written
		capture | select id, exact, wide, props, labels, token, stamp
	`;
	const finalRead =
		'SELECT "capture"."id", "capture"."exact", "capture"."wide", "capture"."props", "capture"."labels", "capture"."token", "capture"."stamp" FROM "capture"';
	const empty =
		'SELECT NULL AS "id", NULL AS "exact", NULL AS "wide", NULL AS "props", NULL AS "labels", NULL AS "token", NULL AS "stamp"';
	const ord = 'ORDER BY "capture"."__dbsp_binding_order" NULLS LAST';
	const targets =
		'CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."value" ->> 1 AS "exact", CAST("__dbsp_batch_rows"."value" ->> 2 AS INTEGER) AS "wide", "__dbsp_batch_rows"."value" ->> 3 AS "props", "__dbsp_batch_rows"."value" ->> 4 AS "labels", "unhex"("__dbsp_batch_rows"."value" ->> 5) AS "token", "__dbsp_batch_rows"."value" ->> 6 AS "stamp"';
	const source = 'FROM "temp"."json_each"($1) AS "__dbsp_batch_rows"';
	const row = {
		id: 2,
		exact: '9007199254740993.000001',
		wide: 9007199254740993n,
		props: { n: 9007199254740992, nested: [null, 'λ'] },
		labels: ['λ', 'comma, inside', null],
		token: Buffer.from([0, 255]),
		stamp: new Date('2026-01-02T03:04:05.123Z'),
	};
	const raw = [
		'2',
		'9007199254740993.000001',
		'9007199254740993',
		'{"n":9007199254740993,"nested":[null,"λ"]}',
		'["λ","comma, inside",null]',
		'00ff',
		'2026-01-02T03:04:05.123456',
	];
	const writeDump = returning.dump();
	expect([writeDump.sql, writeDump.params]).toStrictEqual([
		`WITH "capture" AS (${empty} WHERE 0) ${finalRead}`,
		[],
	]);
	const readDump = snapshot.dump();
	expect([readDump.sql, readDump.params]).toStrictEqual([
		`WITH "capture" AS (${empty}, NULL AS "__dbsp_binding_order" WHERE 0) ${finalRead} ${ord}`,
		[],
	]);
	expect(await returning.all()).toStrictEqual([row]);
	expect(await snapshot.all()).toStrictEqual([
		row,
		{
			id: 3,
			exact: null,
			wide: null,
			props: null,
			labels: null,
			token: null,
			stamp: null,
		},
		{
			id: 4,
			exact: null,
			wide: null,
			props: null,
			labels: null,
			token: null,
			stamp: null,
		},
	]);
	expect(bindings.mock.calls).toStrictEqual([
		[
			`WITH "capture" AS (SELECT ${targets} ${source}) ${finalRead}`,
			{ $1: JSON.stringify([raw]) },
		],
		[
			`WITH "capture" AS (SELECT ${targets}, "__dbsp_batch_rows"."key" + 1 AS "__dbsp_binding_order" ${source}) ${finalRead} ${ord}`,
			{
				$1: JSON.stringify([
					raw,
					['3', null, null, 'null', null, null, null],
					['4', null, null, null, null, null, null],
				]),
			},
		],
	]);
	database
		.prepare('UPDATE documents SET amount = ? WHERE id = 2')
		.run('9007199254740993.000001');
	bindings.mockClear();
	const copy = orm.nql`
		update documents set id = 2 where id = 2 | select id, amount as exact, wide, props, token, stamp | bind copied
		insert into archive from copied | select id, exact, wide, props, token, stamp
	`;
	const copySql = (cte: string) =>
		`INSERT INTO "main"."archive" ("id", "exact", "wide", "props", "token", "stamp") SELECT CASE WHEN "__dbsp_input"."id" IS NULL THEN "dbsp_batch_assignment"("__dbsp_input"."id", 'id', 'integer', 'required') ELSE "__dbsp_input"."id" END AS "id", "__dbsp_input"."exact" AS "exact", "__dbsp_input"."wide" AS "wide", "__dbsp_input"."props" AS "props", "__dbsp_input"."token" AS "token", "__dbsp_input"."stamp" AS "stamp" FROM (WITH "copied" AS (${cte}) SELECT "copied"."id", "copied"."exact", "copied"."wide", "copied"."props", "copied"."token", "copied"."stamp" FROM "copied") AS "__dbsp_input" RETURNING "archive"."id" AS "id", "archive"."exact" AS "exact", "archive"."wide" AS "wide", "archive"."props" AS "props", "archive"."token" AS "token", "archive"."stamp" AS "stamp"`;
	const dump = copy.dump();
	expect([dump.sql, dump.params]).toStrictEqual([
		copySql(
			'SELECT NULL AS "id", NULL AS "exact", NULL AS "wide", NULL AS "props", NULL AS "token", NULL AS "stamp" WHERE 0',
		),
		[],
	]);
	const { labels: _labels, ...copyRow } = row;
	expect(await copy.all()).toStrictEqual([copyRow]);
	const copyTargets =
		'CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."value" ->> 1 AS "exact", CAST("__dbsp_batch_rows"."value" ->> 2 AS INTEGER) AS "wide", "__dbsp_batch_rows"."value" ->> 3 AS "props", "unhex"("__dbsp_batch_rows"."value" ->> 4) AS "token", "__dbsp_batch_rows"."value" ->> 5 AS "stamp"';
	expect(bindings).toHaveBeenCalledExactlyOnceWith(
		copySql(`SELECT ${copyTargets} ${source}`),
		{
			$1: JSON.stringify([
				[
					'2',
					'9007199254740993.000001',
					'9007199254740993',
					'{"n":9007199254740993,"nested":[null,"λ"]}',
					'00ff',
					'2026-01-02T03:04:05.123456',
				],
			]),
		},
	);
	expect({
		...database
			.prepare(
				`SELECT id, exact, CAST(wide AS TEXT) AS wide, CAST(props ->> 'n' AS TEXT) AS n, hex(token) AS token, stamp FROM archive`,
			)
			.get(),
	}).toStrictEqual({
		id: 2,
		exact: '9007199254740993.000001',
		wide: '9007199254740993',
		n: '9007199254740993',
		token: '00FF',
		stamp: '2026-01-02T03:04:05.123456',
	});
	expect(
		await orm.nql`
		update records set code = null where id = 7 | select code | bind absent
		records | where code not in (absent) | select id | order by id
	`.all(),
	).toStrictEqual([{ id: 1 }, { id: 2 }]);
	const bound = orm.nql`
		update records set code = null where id = 1 | select code | bind nullable
		records | where code not in (nullable | select code) | select id | order by id | bind remaining
	`;
	const boundDump = bound.dump();
	expect(boundDump.sequence?.map(({ bindName }) => bindName)).toStrictEqual([
		'nullable',
		'remaining',
	]);
	expect(boundDump).toMatchObject({
		plan: { execution: { rootRange: { source: 'declared' } } },
	});
	expect(await bound.all()).toStrictEqual([]);
});

test('preserves NQL read hooks, default filters and first-result semantics', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INT, label TEXT, active INT);
		INSERT INTO employees VALUES (1,'Ada',1),(2,'Hidden',0),(3,'Cy',1);`);
	const definition = schema(
		{ employees: { id: 'integer', label: 'text', active: 'boolean' } },
		undefined,
		{ defaultFilters: { employees: eq('active', true) } },
	);
	const after = vi.fn();
	const hooks = createHookManager()
		.beforeQuery((context) => ({
			...context,
			intent: {
				...context.intent,
				select: { type: 'fields', fields: ['id', 'label'] },
			},
		}))
		.afterQuery(({ resultType }, rows) => {
			after(resultType, rows);
			return rows;
		});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
		hooks,
	});
	expect(
		await orm.nql`employees | select id | order by id`.first(),
	).toStrictEqual({ id: 1, label: 'Ada' });
	expect(after).toHaveBeenCalledExactlyOnceWith('first', [
		{ id: 1, label: 'Ada' },
		{ id: 3, label: 'Cy' },
	]);
});

test('requires a closed named output for terminal wildcards', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees (id INTEGER, hidden TEXT);
		INSERT INTO employees VALUES (1,'x'),(1,'y'),(2,'z'),(2,'w');`);
	const orm = createOrm({
		schema: schema({ employees: { id: 'integer' } }),
		adapter: createSqliteAdapter(database),
	});
	const named = orm.nql`with earlier as (employees), forwarded as (earlier)
		forwarded | select id | order by id`;
	const closed = orm.nql`with earlier as (employees | select id), forwarded as (earlier)
		forwarded | select * | order by id`;
	const expected = [{ id: 1 }, { id: 1 }, { id: 2 }, { id: 2 }];
	expect(await named.all()).toStrictEqual(expected);
	expect(await closed.all()).toStrictEqual(expected);
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		orm.nql`with earlier as (employees), forwarded as (earlier)
			forwarded | select *`.all(),
	).rejects.toThrow('Wildcard over an open named read');
	await expect(
		orm.nql`with earlier as (employees | select distinct *) earlier | select id`.all(),
	).rejects.toThrow('DISTINCT or grouping over a physical wildcard');
	await expect(
		orm.nql`with earlier as (employees | select *, id as extra) earlier | select id`.all(),
	).rejects.toThrow('Mixed or joined wildcard in a named read producer');
	expect(prepare).not.toHaveBeenCalled();
});

test('preserves fixed before-query hooks and refuses binding-only shapes before hooks or preparation', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE departments (id INTEGER, name TEXT);
		CREATE TABLE employees (id INTEGER, departmentId INTEGER);
		INSERT INTO departments VALUES (1,'Operations');
		INSERT INTO employees VALUES (1,1);`);
	const definition = schema({
		departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		employees: { id: 'integer', departmentId: ref('departments') },
	});
	const adapter = createSqliteAdapter(database);
	const before = vi.fn();
	const orm = createOrm({
		schema: definition,
		adapter,
		hooks: createHookManager().beforeQuery(({ fixed, statement }) => {
			before(fixed, statement?.kind);
		}),
	});
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		orm.nql`employees | select id | bind staff
		staff | select department.name`.all(),
	).rejects.toThrow("FK column 'departmentId' is not projected");
	await expect(
		orm.nql`employees | select id | bind staff
		 employees | select id | union all staff`.all(),
	).rejects.toThrow('Use an explicit operand such as (picked | select id).');
	const receiver = { type: 'select', from: 'picked' } as const;
	expect(() =>
		adapter.compile(
			{
				cteQuery: {
					kind: 'cteQuery',
					ctes: [{ kind: 'unnestCte', name: 'picked', columns: { id: [1] } }],
					query: receiver,
				},
			},
			{ model: definition.model },
		),
	).toThrow('NQL WITH containing a non-query producer');
	expect(before).not.toHaveBeenCalled();
	expect(prepare).not.toHaveBeenCalled();
	expect(
		await orm.nql`with picked as (employees | select id) picked | select id`.all(),
	).toStrictEqual([{ id: 1 }]);
	expect(before).toHaveBeenCalledExactlyOnceWith(true, 'cteQuery');
	before.mockClear();
	expect(await orm.nql`employees | select department.name`.all()).toStrictEqual(
		[{ department: { name: 'Operations' } }],
	);
	expect(before).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
});

test('keeps physical default filters in the statement of a read binding', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE departments (id INTEGER);
		CREATE TABLE staff (id INTEGER, departmentId INTEGER, active INTEGER);
		INSERT INTO departments VALUES (1),(2);
		INSERT INTO staff VALUES (10,1,1),(20,2,0);`);
	const orm = createOrm({
		schema: schema(
			{
				departments: { id: { type: 'integer', primaryKey: true } },
				staff: {
					id: 'integer',
					departmentId: ref('departments', { inverse: 'people' }),
					active: 'boolean',
				},
			},
			undefined,
			{ defaultFilters: { staff: eq('active', true) } },
		),
		adapter: createSqliteAdapter(database),
	});
	const active = orm.nql`staff | select id | bind active_staff
		active_staff | select id | order by id`;
	expect(active.dump()).toMatchObject({
		sql: 'WITH "active_staff" AS (SELECT "staff"."id" FROM "main"."staff" WHERE "staff"."active" = $1) SELECT "active_staff"."id" FROM "active_staff" ORDER BY "active_staff"."id" ASC NULLS LAST',
		params: [1n],
	});
	expect(await active.all()).toStrictEqual([{ id: 10 }]);
	const related = orm.nql`departments | select id | bind picked
		departments | where id in (picked | select id) and some(people, id > 0) | select id | bind kept`;
	expect(await related.all()).toStrictEqual([{ id: 1 }]);
});

test('binds date-only text as midnight only for timestamps without time zone', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE readings (id INTEGER, civil TEXT, instant TEXT);
		INSERT INTO readings VALUES
		(1,'2025-12-31T23:59:59.999999','2025-12-31T23:59:59.999999Z'),
		(2,'2026-01-01T00:00:00.000000','2026-01-01T00:00:00.000000Z'),
		(3,'2026-01-01T00:00:00.000001','2026-01-01T00:00:00.000001Z');`);
	const orm = createOrm({
		schema: schema({
			readings: {
				id: 'integer',
				civil: { type: 'timestamp', dbType: 'timestamp without time zone' },
				instant: { type: 'timestamp', dbType: 'timestamptz' },
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const boundary = '2026-01-01';
	for (const query of [
		orm.select('readings').columns(['id']).where(gt('civil', boundary)),
		orm.nql`readings | where civil > ${boundary} | select id`,
	]) {
		const { sql, params } = query.dump();
		expect([sql, params]).toStrictEqual([
			'SELECT "readings"."id" FROM "main"."readings" WHERE "readings"."civil" > $1',
			['2026-01-01T00:00:00.000000'],
		]);
		expect(await query.all()).toStrictEqual([{ id: 3 }]);
	}
	const prepare = vi.spyOn(database, 'prepare');
	for (const query of [
		orm.select('readings').columns(['id']).where(gt('instant', boundary)),
		orm.nql`readings | where instant > ${boundary} | select id`,
	]) {
		await expect(query.all()).rejects.toThrow('a full ISO timestamp with time');
	}
	expect(prepare).not.toHaveBeenCalled();
	expect(
		await orm.nql`readings | where instant > ${'2026-01-01T00:00:00Z'} | select id`.all(),
	).toStrictEqual([{ id: 3 }]);
	await orm
		.insert('readings')
		.values({
			id: 4,
			civil: param(boundary),
			instant: param('2026-01-01T00:00:00Z'),
		})
		.execute();
	const withDefault = schema({
		timestamps: {
			civil: {
				type: 'timestamp',
				dbType: 'timestamp without time zone',
				default: boundary,
			},
		},
	});
	for (const statement of generateDDL(withDefault.model))
		database.exec(statement);
	database.exec('INSERT INTO timestamps DEFAULT VALUES');
	const midnight = { civil: '2026-01-01T00:00:00.000000' };
	expect(
		database.prepare('SELECT civil FROM readings WHERE id = 4').get(),
	).toEqual(midnight);
	expect(database.prepare('SELECT civil FROM timestamps').get()).toEqual(
		midnight,
	);
});

test('preserves the recursive NQL default-filter refusal for tags and direct bundles', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, parent INTEGER, visible INTEGER);
		INSERT INTO nodes VALUES (1,NULL,0),(2,1,1);`);
	const defaultFilters = { nodes: eq('visible', true) };
	const definition = schema(
		{
			nodes: {
				id: { type: 'integer', primaryKey: true },
				parent: ref('nodes', {
					nullable: true,
					roles: {
						parent: 'ancestor',
						children: 'children',
						ancestors: 'lineage',
					},
				}),
				visible: 'boolean',
			},
		},
		undefined,
		{ defaultFilters },
	);
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ schema: definition, adapter });
	const unfiltered = createOrm({ model: definition.model, adapter });
	const prepare = vi.spyOn(database, 'prepare');
	const source = nqlRaw('nodes | where id = 2 | select id, lineage.*');
	const refusal =
		'a default filter on the traversed table in a recursive NQL relation column is not supported yet (#1081).';
	await expect(orm.nql`${source}`.all()).rejects.toThrow(refusal);
	const query = unfiltered.nql`${source}`.toIntentIR();
	if (query.type !== 'select')
		throw new Error('Expected a recursive NQL read.');
	expect(() =>
		adapter.compile({ query }, { model: definition.model, defaultFilters }),
	).toThrow(refusal);
	expect(prepare).not.toHaveBeenCalled();
});

test('refuses weaker NQL locking reads before preparing SQL', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec('CREATE TABLE employees (id INTEGER)');
	const orm = createOrm({
		schema: schema({ employees: { id: 'integer' } }),
		adapter: createSqliteAdapter(database),
	});
	const prepare = vi.spyOn(database, 'prepare');
	for (const query of [
		orm.nql`employees | for share`,
		orm.nql`employees | for no key update`,
		orm.nql`employees | for key share`,
	]) {
		await expect(query.all()).rejects.toThrow(
			'Use forUpdate() for locking reads on SQLite.',
		);
	}
	expect(prepare).not.toHaveBeenCalled();
});

test('refuses unsupported predicate and scalar subqueries before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`CREATE TABLE departments (id INTEGER PRIMARY KEY);
			CREATE TABLE employees (id INTEGER, "departmentId" INTEGER REFERENCES departments);
			CREATE TABLE labels (name TEXT, extra TEXT);
			INSERT INTO departments VALUES (1);
			INSERT INTO employees VALUES (1, 1), (2, 1);
			INSERT INTO labels (name) VALUES ('1');`);
		const adapter = createSqliteAdapter(database);
		const prepare = vi.spyOn(database, 'prepare');
		const execute = vi.spyOn(adapter, 'execute');
		const definition = schema({
			departments: { id: { type: 'integer', primaryKey: true } },
			employees: {
				id: 'integer',
				departmentId: ref('departments', { inverse: 'employees' }),
			},
			labels: { name: 'text' },
		});
		const orm = createOrm({ schema: definition, adapter });
		const foreign = createOrm({
			schema: schema({ employees: { id: 'integer' } }),
			adapter,
		});
		const otherModel = orm
			.select('departments')
			.where(existsSubquery(foreign.select('employees')));
		await expect(otherModel.all()).rejects.toMatchObject({
			name: 'InvalidOperationError',
			message:
				'Invalid SQLite read: Predicate subquery from a different declaring model is not supported. Build the body with the same ORM or use a detached subquery().',
		});
		const folded = orm
			.select('departments')
			.join('employees', {
				as: 'EMPLOYEES_SQ',
				on: eq('id', exprRef('EMPLOYEES_SQ.id')),
			})
			.where(
				existsSubquery(
					subquery('employees').where(eq('id', outerRef('EMPLOYEES_SQ.id'))),
				),
			);
		await expect(folded.all()).rejects.toThrow(
			'Invalid SQLite qualifier: Qualifiers "EMPLOYEES_SQ" and "employees_sq" compare equal. Choose a different join alias.',
		);

		const wrongType = orm.select('departments').where(
			inSubquery(
				'id',
				subquery('employees')
					.select('id')
					.where(inSubquery('id', subquery('labels').select('name'))),
			),
		);
		await expect(wrongType.all()).rejects.toThrow(
			'use different SQLite value types',
		);

		const projection = orm
			.select('departments')
			.columns(['id', subquery('labels').select('*').asExpr('label')]);
		const scalarRefusal =
			'Invalid SQLite read: Scalar subquery without one known output is not supported. Select one field explicitly.';
		expect(() => projection.dump()).toThrow(invalidOperation(scalarRefusal));
		const membership = inSubquery(
			'id',
			subquery('employees').select('departmentId'),
		);
		if (!membership.subquery) throw new Error('Missing membership body.');
		const wrapped = {
			...orm.select('departments').plan().intent,
			where: {
				...membership,
				subquery: { ...membership.subquery, countWrap: true },
			},
		};
		for (const [replacement, refusal] of [
			[projection.plan().intent, scalarRefusal],
			[
				wrapped,
				'Invalid SQLite predicate subquery: A count-wrapped query cannot be a subquery body. Count the rows from a separate read.',
			],
		] as const) {
			const receipt = vi.fn();
			const failed = vi.fn();
			const hooks = createHookManager()
				.beforeQuery((context) => {
					receipt(context.intent.from);
					return { ...context, intent: replacement };
				})
				.onError(({ error, phase }) => failed(error, phase));
			const hooked = createOrm({ schema: definition, adapter, hooks });
			await expect(hooked.select('departments').all()).rejects.toThrow(refusal);
			expect(receipt).toHaveBeenCalledExactlyOnceWith('departments');
			expect(failed).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ message: refusal }),
				'prepare',
			);
		}
		const explicit = orm.select('departments').where(
			exists('employees', {
				where: inSubquery('id', subquery('employees').select('id')),
			}),
		);
		await expect(explicit.all()).rejects.toThrow(
			'Predicate subquery in this filter in a SQLite read is not supported yet (#2341). Use the root WHERE, an IN or EXISTS body, or a separate read.',
		);
		expect(execute).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('refuses a native array from a nested default filter and a before-query hook', async () => {
	const database = openSqliteDatabase();
	try {
		const adapter = createSqliteAdapter(database);
		const prepare = vi.spyOn(database, 'prepare');
		const ids = array(literal(1));
		const defaultFilters = {
			employees: { kind: 'expression', expr: op('=', ids, ids).intent },
		} as const;
		const definition = schema(
			{ departments: { id: 'integer' }, employees: { id: 'integer' } },
			undefined,
			{ defaultFilters },
		);
		const orm = createOrm({ schema: definition, adapter });
		const nested = orm
			.select('departments')
			.where(existsSubquery(orm.select('employees')));
		expect(() =>
			adapter.compile(nested.plan(), { model: definition.model }),
		).toThrow(nativeArrayRefusal);
		expect(() => nested.dump()).toThrow(nativeArrayRefusal);
		await expect(nested.all()).rejects.toThrow(nativeArrayRefusal);
		await expect(orm.nql`employees | select id`.all()).rejects.toThrow(
			nativeArrayRefusal,
		);
		for (const query of [
			orm.nql`with picked as (employees | select id) picked | select id`,
			orm.nql`employees | select id | bind picked
				picked | select id`,
			orm.nql`departments | select id | union all (employees | select id)`,
		]) {
			expect(() => query.dump()).toThrow(nativeArrayRefusal);
			await expect(query.all()).rejects.toThrow(nativeArrayRefusal);
		}
		const producer = {
			type: 'select',
			from: 'employees',
			select: { type: 'fields', fields: ['id'] },
		} as const;
		const receiver = { ...producer, from: 'picked' } as const;
		const options = { model: definition.model, defaultFilters };
		expect(() =>
			adapter.compile(
				{
					cteQuery: {
						kind: 'cteQuery',
						ctes: [{ kind: 'simpleCte', name: 'picked', query: producer }],
						query: receiver,
					},
				},
				options,
			),
		).toThrow(nativeArrayRefusal);
		expect(() =>
			adapter.compile(
				{
					setOperation: {
						kind: 'setOperation',
						op: 'union',
						all: true,
						left: { ...producer, from: 'departments' },
						right: producer,
					},
				},
				options,
			),
		).toThrow(nativeArrayRefusal);
		const bound = orm
			.withCte('picked')
			.as(nested.columns(['id']))
			.query((from) => from.select('picked'));
		expect(() => bound.dump()).toThrow(nativeArrayRefusal);
		const combined = orm
			.select('departments')
			.columns(['id'])
			.unionAll(nested.columns(['id']));
		await expect(combined.all()).rejects.toThrow(nativeArrayRefusal);
		const replacement = orm
			.select('departments')
			.columns([ids.as('ids')])
			.plan().intent;
		const receipt = vi.fn();
		const onError = vi.fn();
		const hooks = createHookManager()
			.beforeQuery((context) => {
				receipt(context.intent.from);
				return { ...context, intent: replacement };
			})
			.onError(({ error, phase }) => {
				onError(error, phase);
			});
		const hooked = createOrm({ schema: definition, adapter, hooks });
		await expect(hooked.select('departments').all()).rejects.toThrow(
			nativeArrayRefusal,
		);
		expect(receipt).toHaveBeenCalledExactlyOnceWith('departments');
		expect(onError).toHaveBeenCalledExactlyOnceWith(
			nativeArrayRefusal,
			'prepare',
		);
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('validates the final multi-row conflict keys before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		const definition = schema({
			employees: {
				id: { type: 'integer', autoIncrement: true, primaryKey: true },
				label: 'text',
			},
		});
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		database.exec("INSERT INTO employees VALUES (1, 'Original')");
		const adapter = createSqliteAdapter(database);
		const orm = createOrm({ schema: definition, adapter });
		const hook = vi.fn();
		const hooked = createOrm({
			schema: definition,
			adapter,
			hooks: createHookManager().beforeMutation((context) => {
				hook(context.data);
				if (!Array.isArray(context.data)) return;
				return {
					...context,
					data: context.data.map((row, index) =>
						index === 0 ? row : { ...row, id: '1' },
					),
				};
			}),
		});
		const prepare = vi.spyOn(database, 'prepare');
		await expect(
			hooked
				.upsert('employees')
				.values([
					{ id: 1, label: 'First' },
					{ id: 2, label: 'Second' },
				])
				.onConflict(['id'])
				.doUpdate()
				.execute(),
		).rejects.toThrow('repeat a conflict key');
		expect(hook).toHaveBeenCalledExactlyOnceWith([
			{ id: 1, label: 'First' },
			{ id: 2, label: 'Second' },
		]);
		await expect(
			orm
				.upsert('employees')
				.values([{ label: 'First' }, { label: 'Second' }])
				.onConflict(['id'])
				.doUpdate()
				.execute(),
		).rejects.toThrow('explicit non-null value');
		await expect(
			orm
				.upsert('employees')
				.values([
					{ id: 1, label: 'First' },
					{ id: 2, label: 'Second' },
				])
				.onConflict(['id'])
				.doUpdate({ id: 3 })
				.execute(),
		).rejects.toThrow('cannot assign a conflict key column');
		await expect(
			orm
				.upsert('employees')
				.values({ id: 1 })
				.onConflict(['id'])
				.doUpdate()
				.execute(),
		).rejects.toThrow('DO UPDATE has nothing to assign');
		const readLabel = vi.fn(() => 'Mixed');
		const capped = [
			{ id: 2, label: 'First' },
			{
				id: 3,
				get label() {
					return readLabel();
				},
			},
		];
		expect(() =>
			orm.insert('employees').values(capped).dump({ maxBatchSize: 1 }),
		).toThrow('Batch size 2 exceeds maxBatchSize 1');
		expect(() =>
			orm
				.upsert('employees')
				.values(capped)
				.onConflict(['id'])
				.doNothing()
				.dump({ maxBatchSize: 1 }),
		).toThrow('Batch size 2 exceeds maxBatchSize 1');
		expect(() =>
			orm
				.insert('employees')
				.values([
					{
						id: 2,
						get label() {
							return readLabel();
						},
					},
					{ id: 3 },
				])
				.dump({ maxBatchSize: 1 }),
		).toThrow('Batch size 2 exceeds maxBatchSize 1');
		expect(readLabel).not.toHaveBeenCalled();
		await expect(
			orm
				.insert('employees')
				// @ts-expect-error Exercise a JavaScript caller passing explicit undefined.
				.values({ id: undefined, label: 'No allocation' })
				.execute(),
		).rejects.toThrow('omit the generated column');
		expect(prepare).not.toHaveBeenCalled();
		expect(await orm.select('employees').all()).toStrictEqual([
			{ id: 1, label: 'Original' },
		]);
	} finally {
		database.close();
	}
});

test('refuses a multi-row conflict update whose assignment can cascade through another table', async () => {
	const database = openSqliteDatabase();
	try {
		const definition = schema(
			{
				employees: {
					id: { type: 'integer', primaryKey: true },
					team: { type: 'integer', nullable: true },
					code: { type: 'integer', unique: true },
				},
				assignments: { code: 'integer', team: 'integer' },
			},
			{
				employees: {
					foreignKeys: [
						ref('assignments', {
							columns: ['id', 'team'],
							references: ['code', 'team'],
							onUpdate: 'CASCADE',
						}),
					],
				},
				assignments: {
					uniqueConstraints: [
						{ name: 'assignment_key', columns: ['code', 'team'] },
					],
					foreignKeys: [
						ref('employees', {
							columns: ['code'],
							references: ['code'],
							onUpdate: 'CASCADE',
						}),
					],
				},
			},
		);
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		database.exec(`
			INSERT INTO employees VALUES (1, NULL, 2), (2, NULL, 4);
			INSERT INTO assignments VALUES (2, 1);
			UPDATE employees SET team = 1 WHERE id = 2;
		`);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const prepare = vi.spyOn(database, 'prepare');
		await expect(
			orm
				.upsert('employees')
				.values([
					{ id: 1, code: 3 },
					{ id: 3, code: 5 },
				])
				.onConflict(['id'])
				.doUpdate()
				.returning(['id', 'team', 'code'])
				.execute(),
		).rejects.toThrow('referenced by a value-changing ON UPDATE action');
		expect(prepare).not.toHaveBeenCalled();
		expect(await orm.select('employees').orderBy('id').all()).toStrictEqual([
			{ id: 1, team: null, code: 2 },
			{ id: 2, team: 1, code: 4 },
		]);
		expect(await orm.select('assignments').all()).toStrictEqual([
			{ code: 2, team: 1 },
		]);
	} finally {
		database.close();
	}
});

test('validates read, mutation and conflict predicates before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		const definition = schema({
			invoices: {
				id: { type: 'integer', primaryKey: true },
				amount: { type: 'decimal', dbType: 'numeric(4,2)' },
				label: 'text',
			},
			approvals: {
				label: 'text',
				amount: { type: 'decimal', dbType: 'numeric(4,2)' },
			},
		});
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		database.exec("INSERT INTO invoices VALUES (1, '10.00', 'Original')");
		database.exec("INSERT INTO approvals VALUES ('Open', '10.00')");
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const prepare = vi.spyOn(database, 'prepare');
		const orderedDecimal = gt('amount', '9.00');
		const distinctDecimal = isDistinctFrom('amount', param('10.00'));
		await expect(
			orm.select('invoices').columns(['id']).where(distinctDecimal).all(),
		).rejects.toThrow('Comparison or ordering of decimal column "amount"');
		await expect(
			orm
				.update('invoices')
				.set({ label: 'Update' })
				.where(distinctDecimal)
				.execute(),
		).rejects.toThrow('Comparison or ordering of decimal column "amount"');
		await expect(
			orm.delete('invoices').where(distinctDecimal).execute(),
		).rejects.toThrow('Comparison or ordering of decimal column "amount"');
		await expect(
			orm
				.upsert('invoices')
				.values({ id: 1, amount: '10.00', label: 'Conflict' })
				.onConflict(['id'])
				.doUpdate({ label: 'Changed' }, orderedDecimal)
				.execute(),
		).rejects.toThrow('Comparison or ordering of decimal column "amount"');
		const computed = existsSubquery(
			subquery('approvals').where(
				fn('coalesce', exprRef('label'), 55).eq('Open'),
			),
		);
		const update = orm
			.update('invoices')
			.set({ label: 'Changed' })
			.where(computed);
		expect(() => update.dump()).toThrow(
			'Use values of one type in coalesce().',
		);
		await expect(update.execute()).rejects.toThrow(
			'Use values of one type in coalesce().',
		);
		expect(prepare).not.toHaveBeenCalled();
		expect(await orm.select('invoices').all()).toStrictEqual([
			{ id: 1, amount: '10.00', label: 'Original' },
		]);
		const approved = orm
			.update('invoices')
			.set({ label: 'Changed' })
			.where(existsSubquery(subquery('approvals').where(orderedDecimal)))
			.returning(['id', 'amount', 'label']);
		const amount = '"approvals_sq"."amount"';
		const amountSign = `"substr"(${amount}, 1, 1) <> '-'`;
		const boundSign = `"substr"($2, 1, 1) <> '-'`;
		const amountMagnitude = `"printf"('%06d', "instr"("ltrim"(${amount}, '-') || '.', '.')) || "rtrim"("replace"("ltrim"(${amount}, '-'), '.', ''), '0')`;
		const boundMagnitude = `"printf"('%06d', "instr"("ltrim"($2, '-') || '.', '.')) || "rtrim"("replace"("ltrim"($2, '-'), '.', ''), '0')`;
		const dumped = approved.dump();
		expect([dumped.sql, dumped.params]).toStrictEqual([
			`UPDATE "main"."invoices" SET "label" = $1 WHERE EXISTS (SELECT 1 FROM "main"."approvals" AS "approvals_sq" WHERE "iif"((${amountSign}) <> (${boundSign}), (${amountSign}) > (${boundSign}), "iif"(${amountSign}, (${amountMagnitude}) > (${boundMagnitude}), (${boundMagnitude}) > (${amountMagnitude})))) RETURNING "invoices"."id" AS "id", "invoices"."amount" AS "amount", "invoices"."label" AS "label"`,
			['Changed', '9.00'],
		]);
		expect(await approved.execute()).toStrictEqual([
			{ id: 1, amount: '10.00', label: 'Changed' },
		]);
	} finally {
		database.close();
	}
});

test('refuses target reads in multi-row conflict predicates before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		const id = { type: 'integer', primaryKey: true } as const;
		const definition = schema({
			employees: {
				id,
				label: 'text',
				manager: ref('employees', {
					roles: { parent: 'supervisor', children: 'reports' },
					nullable: true,
				}),
			},
			assignments: { id },
			excluded: { id, label: 'text' },
		});
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		database.exec(`
			INSERT INTO employees(id, label) VALUES (2, 'Old');
			INSERT INTO assignments VALUES (1);
			INSERT INTO excluded VALUES (1, 'Old');
		`);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const prepare = vi.spyOn(database, 'prepare');
		const writes = orm
			.upsert('employees')
			.values([
				{ id: 1, label: 'New' },
				{ id: 2, label: 'Candidate' },
			])
			.onConflict(['id']);
		const targetExists = existsSubquery(
			subquery('employees').where(eq('id', 1)),
		);
		const refusal =
			'Use one statement per row if later rows should see earlier changes';
		for (const predicate of [
			targetExists,
			existsSubquery(subquery('assignments').where(targetExists)),
			eq('id', subquery('employees').max('id')),
			exists('reports'),
		]) {
			await expect(
				writes
					.doUpdate({ label: 'Updated' }, predicate)
					.returning(['id'])
					.execute(),
			).rejects.toThrow(refusal);
		}
		const computed = writes.doUpdate(
			{ label: 'Changed' },
			existsSubquery(
				subquery('assignments').where(fn('coalesce', exprRef('id'), 0).gt(0)),
			),
		);
		expect(() => computed.dump()).toThrow(
			'Use a declared-column predicate here',
		);
		await expect(computed.execute()).rejects.toThrow(
			'Use a declared-column predicate here',
		);
		await expect(
			orm
				.upsert('excluded')
				.values({ id: 1, label: 'New' })
				.onConflict(['id'])
				.doUpdate()
				.execute(),
		).rejects.toThrow('excluded also names the proposed row');
		expect(prepare).not.toHaveBeenCalled();
		expect(
			await orm.select('employees').columns(['id', 'label']).all(),
		).toStrictEqual([{ id: 2, label: 'Old' }]);
		const eligible = writes
			.doUpdate(
				{ label: 'External' },
				existsSubquery(subquery('assignments').where(eq('id', 1))),
			)
			.returning(['id', 'label']);
		const { sql, params } = eligible.dump();
		expect([sql, params]).toStrictEqual([
			'INSERT INTO "main"."employees" ("id", "label") VALUES ($1, $2), ($3, $4) ON CONFLICT ("id") DO UPDATE SET "label" = $5 WHERE EXISTS (SELECT 1 FROM "main"."assignments" AS "assignments_sq" WHERE "assignments_sq"."id" = $6) RETURNING "employees"."id" AS "id", "employees"."label" AS "label"',
			[1n, 'New', 2n, 'Candidate', 'External', 1n],
		]);
		expect(
			(await eligible.execute()).sort((a, b) => a.id - b.id),
		).toStrictEqual([
			{ id: 1, label: 'New' },
			{ id: 2, label: 'External' },
		]);
		expect(
			await orm
				.upsert('employees')
				.values({ id: 2, label: 'Candidate' })
				.onConflict(['id'])
				.doUpdate({ label: 'Later' }, targetExists)
				.returning(['id', 'label'])
				.execute(),
		).toStrictEqual([{ id: 2, label: 'Later' }]);
		expect(
			await orm
				.select('employees')
				.columns(['id', 'label'])
				.orderBy('id')
				.all(),
		).toStrictEqual([
			{ id: 1, label: 'New' },
			{ id: 2, label: 'Later' },
		]);
		expect(await orm.select('excluded').all()).toStrictEqual([
			{ id: 1, label: 'Old' },
		]);
	} finally {
		database.close();
	}
});

function collatedChoiceModel(collation: string) {
	const definition = schema({
		choices: {
			id: { type: 'integer', primaryKey: true },
			label: { type: 'text', unique: true },
			note: 'text',
		},
	});
	const table = definition.model.tables.get('choices')!;
	return new ModelIRImpl(
		new Map([
			[
				'choices',
				{
					...table,
					columns: table.columns.map((column) =>
						column.name === 'label' ? { ...column, collation } : column,
					),
				},
			],
		]),
		new Map(),
	);
}

test('refuses declared non-binary collation only where the new compound and range paths compare it', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE choices (id INTEGER PRIMARY KEY, label TEXT COLLATE NOCASE UNIQUE, note TEXT);
		INSERT INTO choices VALUES (1,'ada','Ada');`);
	const orm = createOrm({
		model: collatedChoiceModel('NOCASE'),
		adapter: createSqliteAdapter(database),
		unsupportedFeatures: 'ignore',
	});
	const read = orm.select('choices');
	const collated = read.columns(['label']);
	const binary = read.columns(['note']);
	const combined = binary.unionAll(collated);
	expect([combined.dump().sql, combined.dump().params]).toStrictEqual([
		'SELECT "choices"."note" FROM "main"."choices" UNION ALL SELECT "choices"."label" FROM "main"."choices"',
		[],
	]);
	await expect(combined.all()).resolves.toStrictEqual([
		{ note: 'Ada' },
		{ note: 'ada' },
	]);
	const prepare = vi.spyOn(database, 'prepare');
	const folded = read.columns([fn('coalesce', exprRef('label')).as('value')]);
	const binaryAsValue = read.columns([exprRef('note').as('value')]);
	for (const query of [
		collated.union(binary),
		binary.intersect(collated),
		binary.exceptAll(collated),
		combined.union(binary),
		combined.orderBy('note'),
		collated.unionAll(binary).orderBy('label'),
		folded.union(binaryAsValue),
		binaryAsValue.exceptAll(folded),
		folded.unionAll(binaryAsValue).orderBy('value'),
	])
		await expect(query.all()).rejects.toThrow('with a non-binary collation');
	await expect(
		read
			.columns(['id'])
			.where({
				kind: 'range',
				operator: 'between',
				field: 'label',
				value: { lower: 'A', upper: 'B' },
			})
			.all(),
	).rejects.toThrow('BETWEEN on "label" with a non-binary collation');
	expect(prepare).not.toHaveBeenCalled();
});

test('uses binary equality for a declared BINARY conflict key', async () => {
	const database = openSqliteDatabase();
	try {
		const model = collatedChoiceModel('BiNaRy');
		for (const statement of generateDDL(model)) database.exec(statement);
		database.exec(
			"INSERT INTO choices VALUES (1, 'a', 'Old'), (2, 'A', 'Upper')",
		);
		const orm = createOrm({
			model,
			adapter: createSqliteAdapter(database),
			unsupportedFeatures: 'error',
		});
		const write = orm
			.upsert('choices')
			.values([
				{ id: 3, label: 'a', note: 'Lower candidate' },
				{ id: 4, label: 'A', note: 'Upper candidate' },
			])
			.onConflict(['label'])
			.doUpdate({ note: 'Batch update' })
			.returning(['id', 'note']);
		const { sql, params } = write.dump();
		expect([sql, params]).toStrictEqual([
			'INSERT INTO "main"."choices" ("id", "label", "note") VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT ("label") DO UPDATE SET "note" = $7 RETURNING "choices"."id" AS "id", "choices"."note" AS "note"',
			[3n, 'a', 'Lower candidate', 4n, 'A', 'Upper candidate', 'Batch update'],
		]);
		expect(
			(await write.execute()).sort((a, b) => Number(a.id) - Number(b.id)),
		).toStrictEqual([
			{ id: 1, note: 'Batch update' },
			{ id: 2, note: 'Batch update' },
		]);
		expect(await orm.select('choices').orderBy('id').all()).toStrictEqual([
			{ id: 1, label: 'a', note: 'Batch update' },
			{ id: 2, label: 'A', note: 'Batch update' },
		]);
	} finally {
		database.close();
	}
});

test('refuses a declared NOCASE conflict key even if schema diagnostics are ignored', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		"CREATE TABLE choices (id INTEGER PRIMARY KEY, label TEXT COLLATE NOCASE UNIQUE NOT NULL, note TEXT); INSERT INTO choices VALUES (1, 'a', 'Old');",
	);
	const orm = createOrm({
		model: collatedChoiceModel('NOCASE'),
		adapter: createSqliteAdapter(database),
		unsupportedFeatures: 'ignore',
	});
	await expect(
		orm
			.upsert('choices')
			.values({ id: 2, label: 'A', note: 'New' })
			.onConflict(['label'])
			.doUpdate({ note: 'New' })
			.execute(),
	).rejects.toThrow(
		'Use a conflict key whose columns have the same equality rules on SQLite and PostgreSQL.',
	);
	expect(await orm.select('choices').all()).toStrictEqual([
		{ id: 1, label: 'a', note: 'Old' },
	]);
});

test('requires a complete and safely encoded conflict target before preparing SQL', async () => {
	const database = openSqliteDatabase();
	try {
		const id = { type: 'integer', primaryKey: true } as const;
		const uuid = '01234567-89ab-cdef-0123-456789abcdef';
		const definition = schema(
			{
				legacy: {
					id,
					token: {
						type: 'uuid',
						unique: true,
						default: { sql: "'01234567-89AB-CDEF-0123-456789ABCDEF'" },
					},
				},
				pending: { id, badge: 'integer' },
				documents: {
					id,
					tags: { type: 'string', dbType: 'text[]', unique: true },
					owner: 'integer',
					note: 'text',
				},
			},
			{
				pending: {
					indexes: [{ columns: ['badge'], unique: true, where: 'id > 0' }],
				},
				documents: {
					uniqueConstraints: [
						{ name: 'documents_owner_note', columns: ['owner', 'note'] },
					],
				},
			},
		);
		database.exec(`
			CREATE TABLE legacy(id INT PRIMARY KEY, token uuid_text UNIQUE DEFAULT '01234567-89AB-CDEF-0123-456789ABCDEF');
			INSERT INTO legacy(id) VALUES (1);
			CREATE TABLE pending(id INT PRIMARY KEY, badge INT);
			CREATE UNIQUE INDEX pending_badge ON pending(badge) WHERE id > 0;
			INSERT INTO pending VALUES (1, 5);
			CREATE TABLE documents(id INT PRIMARY KEY, tags TEXT UNIQUE, owner INT, note TEXT, UNIQUE(owner, note));
			INSERT INTO documents VALUES (1, '["a",null]', 1, 'Original');
		`);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
			unsupportedFeatures: 'ignore',
		});
		const prepare = vi.spyOn(database, 'prepare');
		try {
			await expect(
				orm
					.upsert('legacy')
					.values({ id: 2, token: uuid })
					.onConflict(['token'])
					.doNothing()
					.execute(),
			).rejects.toThrow(
				'Invalid upsert: A key SQL default must use the same storage representation as a bound value.',
			);
			await expect(
				orm
					.upsert('pending')
					.values({ id: 2, badge: 5 })
					.onConflict(['badge'])
					.doNothing()
					.execute(),
			).rejects.toThrow(
				'Invalid upsert: Use onConflict() with the columns of one declared primary key or complete unique key.',
			);
			await expect(
				orm
					.upsert('documents')
					.values({ id: 2, tags: ['b'], owner: 1, note: 'Second' })
					.onConflict(['owner'])
					.doNothing()
					.execute(),
			).rejects.toThrow(
				'Use onConflict() with the columns of one declared primary key or complete unique key.',
			);
			await expect(
				orm
					.upsert('documents')
					.values([
						{ id: 1, tags: ['a', null], owner: 1, note: 'Updated' },
						{ id: 2, tags: ['b'], owner: 1, note: 'Second' },
					])
					.onConflict(['tags'])
					.doUpdate({ note: 'Updated' })
					.execute(),
			).rejects.toThrow(
				'Multiple DO UPDATE rows require integer, text, UUID, or declared enum conflict keys.',
			);
			expect(prepare).not.toHaveBeenCalled();
		} finally {
			prepare.mockRestore();
		}
		expect(database.prepare('SELECT * FROM legacy ORDER BY id').all()).toEqual([
			{ id: 1, token: '01234567-89AB-CDEF-0123-456789ABCDEF' },
		]);
		expect(await orm.select('pending').all()).toStrictEqual([
			{ id: 1, badge: 5 },
		]);
		expect(await orm.select('documents').orderBy('id').all()).toStrictEqual([
			{ id: 1, tags: ['a', null], owner: 1, note: 'Original' },
		]);
	} finally {
		database.close();
	}
});

test('applies the subquery scan policy in multi-row conflict predicates', async () => {
	const database = openSqliteDatabase();
	try {
		const id = { type: 'integer', primaryKey: true } as const;
		const definition = schema(
			{ employees: { id, label: 'text' }, assignments: { id } },
			undefined,
			{ defaultFilters: { assignments: eq('id', 99) } },
		);
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		database.exec(`
			INSERT INTO employees VALUES (2, 'Old');
			INSERT INTO assignments VALUES (1);
		`);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const writes = orm
			.upsert('employees')
			.values([
				{ id: 1, label: 'New' },
				{ id: 2, label: 'Candidate' },
			])
			.onConflict(['id']);
		const hidden = writes
			.doUpdate({ label: 'Updated' }, existsSubquery(orm.select('assignments')))
			.returning(['id', 'label']);
		const visible = writes
			.doUpdate(
				{ label: 'Visible' },
				existsSubquery(
					orm.withoutDefaultFilters().select('assignments').where(eq('id', 1)),
				),
			)
			.returning(['id', 'label']);
		const expectedSql =
			'INSERT INTO "main"."employees" ("id", "label") VALUES ($1, $2), ($3, $4) ON CONFLICT ("id") DO UPDATE SET "label" = $5 WHERE EXISTS (SELECT 1 FROM "main"."assignments" AS "assignments_sq" WHERE "assignments_sq"."id" = $6) RETURNING "employees"."id" AS "id", "employees"."label" AS "label"';
		const hiddenStatement = hidden.dump();
		expect([hiddenStatement.sql, hiddenStatement.params]).toStrictEqual([
			expectedSql,
			[1n, 'New', 2n, 'Candidate', 'Updated', 99n],
		]);
		expect(await hidden.execute()).toStrictEqual([{ id: 1, label: 'New' }]);
		const visibleStatement = visible.dump();
		expect([visibleStatement.sql, visibleStatement.params]).toStrictEqual([
			expectedSql,
			[1n, 'New', 2n, 'Candidate', 'Visible', 1n],
		]);
		expect((await visible.execute()).sort((a, b) => a.id - b.id)).toStrictEqual(
			[
				{ id: 1, label: 'Visible' },
				{ id: 2, label: 'Visible' },
			],
		);
	} finally {
		database.close();
	}
});

test('stores the same statement clock for defaults and explicit now assignments', async () => {
	const database = openSqliteDatabase();
	try {
		const definition = schema({
			times: {
				id: { type: 'integer', primaryKey: true },
				civil: { type: 'timestamp', dbType: 'timestamp' },
				instant: { type: 'timestamp', dbType: 'timestamptz' },
				civilDefault: {
					type: 'timestamp',
					dbType: 'timestamp',
					default: 'now()',
				},
				instantDefault: {
					type: 'timestamp',
					dbType: 'timestamptz',
					default: 'now()',
				},
			},
		});
		for (const statement of generateDDL(definition.model))
			database.exec(statement);
		const orm = createOrm({
			schema: definition,
			adapter: createSqliteAdapter(database),
		});
		const insert = (db: typeof orm) =>
			db
				.insert('times')
				.values([
					{ id: 1, civil: fn('now'), instant: fn('now') },
					{ id: 2, civil: fn('now'), instant: fn('now') },
				])
				.returning(['id']);
		const { sql, params } = insert(orm).dump();
		expect([sql, params]).toStrictEqual([
			`INSERT INTO "main"."times" ("id", "civil", "instant") VALUES ($1, "strftime"('%Y-%m-%dT%H:%M:%f000', 'now', 'localtime'), "strftime"('%Y-%m-%dT%H:%M:%f000Z', 'now')), ($2, "strftime"('%Y-%m-%dT%H:%M:%f000', 'now', 'localtime'), "strftime"('%Y-%m-%dT%H:%M:%f000Z', 'now')) RETURNING "times"."id" AS "id"`,
			[1n, 2n],
		]);
		await orm.transaction(async (tx) => {
			expect(
				(await insert(tx).execute()).sort((a, b) => a.id - b.id),
			).toStrictEqual([{ id: 1 }, { id: 2 }]);
			const [first, second] = database
				.prepare('SELECT id, instant, instantDefault FROM times ORDER BY id')
				.all();
			expect(second).toEqual({
				id: 2,
				instant: first?.instant,
				instantDefault: first?.instant,
			});
			await setTimeout(20);
			await tx
				.update('times')
				.where(eq('id', 2))
				.set({ instant: fn('now') })
				.execute();
		});
		const [one, two] = database
			.prepare('SELECT * FROM times ORDER BY id')
			.all();
		const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
		expect(one).toEqual({
			id: 1,
			civil: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}$/),
			instant: expect.stringMatching(utc),
			civilDefault: one?.civil,
			instantDefault: one?.instant,
		});
		expect(two).toEqual({
			id: 2,
			civil: one?.civil,
			instant: expect.stringMatching(utc),
			civilDefault: one?.civil,
			instantDefault: one?.instant,
		});
		expect(Date.parse(String(two?.instant))).toBeGreaterThan(
			Date.parse(String(one?.instant)),
		);
	} finally {
		database.close();
	}
});

test('compiles returned columns, schema selection and batch sources at adapter entry points', async () => {
	const database = openSqliteDatabase();
	try {
		const adapter = createSqliteAdapter(database);
		const prepare = vi.spyOn(database, 'prepare');
		const definition = schema({
			employees: { id: { type: 'integer', primaryKey: true } },
		});
		const orm = createOrm({ schema: definition, adapter });
		const insert = orm.insert('employees').values({ id: 1 });
		const upsert = orm
			.upsert('employees')
			.values({ id: 1 })
			.onConflict(['id'])
			.doNothing();
		for (const [operation, write] of [
			['insert', insert.returning(['id'], { matchInput: true })],
			['upsert', upsert.returning(['id'], { matchInput: true })],
		] as const) {
			const refusal = new InvalidOperationError(
				operation,
				'SQLite does not match returned rows to their inputs. Return the key and match the rows in your application.',
			);
			expect(() => write.dump()).toThrow(refusal);
			await expect(write.execute()).rejects.toThrow(refusal);
		}
		expect(prepare).not.toHaveBeenCalled();
		const aliased = adapter.compileInsert(
			{
				type: 'insert',
				table: 'employees',
				values: [{ id: 1 }],
				returning: ['employeeId'],
				returningItems: [{ source: 'id', output: 'employeeId' }],
			},
			{ model: definition.model },
		);
		expect([aliased.sql, aliased.parameters]).toStrictEqual([
			'INSERT INTO "main"."employees" ("id") VALUES ($1) RETURNING "employees"."id" AS "employeeId"',
			[1n],
		]);
		const schemaRefusal = expect.objectContaining({
			constructor: InvalidOperationError,
			message:
				'Invalid withSchema(): Schema selection is not supported by this adapter. Use its default schema.',
		});
		expect(() => orm.withSchema('main')).toThrow(schemaRefusal);
		expect(() => adapter.withSchema('archive')).toThrow(schemaRefusal);
		expect(() => insert.dump({ schemaName: 'archive' })).toThrow(schemaRefusal);
		expect(() =>
			adapter.compile(orm.select('employees').plan(), {
				model: definition.model,
				schemaName: 'archive',
			}),
		).toThrow(schemaRefusal);
		const { sql, params } = insert.dump({ schemaName: 'main' });
		expect({ sql, params }).toStrictEqual({
			sql: 'INSERT INTO "main"."employees" ("id") VALUES ($1)',
			params: [1n],
		});
		const row = { id: 1 };
		Object.defineProperty(row, 'tags', { value: array(literal('staff')) });
		const compiled = adapter.compileInsert(
			{ type: 'insert', table: 'employees', values: [row] },
			{ model: definition.model },
		);
		expect({ sql: compiled.sql, params: compiled.parameters }).toStrictEqual({
			sql: 'INSERT INTO "main"."employees" ("id") VALUES ($1)',
			params: [1n],
		});
		const batch = batchValues([[1]], ['id'], ['integer'], { alias: 'batch' });
		const fromBatch = orm.from(batch);
		expect(() =>
			adapter.compile(fromBatch.plan(), {
				model: definition.model,
				schemaName: 'archive',
			}),
		).toThrow(schemaRefusal);
		const batchRange =
			'(SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "batch"';
		const batchDump = fromBatch.dump();
		expect([batchDump.sql, batchDump.params]).toStrictEqual([
			`SELECT "batch".* FROM ${batchRange}`,
			['[["1"]]'],
		]);
		const joined = orm
			.select('employees')
			.join(batch, { on: eq('employees.id', exprRef('batch.id')) })
			.columns([exprRef('employees.id').as('id')]);
		const joinDump = joined.dump();
		expect([joinDump.sql, joinDump.params]).toStrictEqual([
			`SELECT "employees"."id" AS "id" FROM "main"."employees" JOIN ${batchRange} ON "employees"."id" = "batch"."id"`,
			['[["1"]]'],
		]);
		const bound = orm
			.withCte('picked')
			.as(joined)
			.query((from) => from.select('picked'));
		expect([bound.dump().sql, bound.dump().params]).toStrictEqual([
			`WITH "picked" AS (SELECT "employees"."id" AS "id" FROM "main"."employees" JOIN ${batchRange} ON "employees"."id" = "batch"."id") SELECT "picked"."id" FROM "picked"`,
			['[["1"]]'],
		]);
		expect(prepare).not.toHaveBeenCalled();
		database.exec(`CREATE TABLE employees(id INT PRIMARY KEY);
			CREATE TABLE json_each(id INT PRIMARY KEY);`);
		expect(await adapter.execute(aliased)).toStrictEqual([{ employeeId: 1 }]);
		expect(await fromBatch.all()).toStrictEqual([{ id: 1 }]);
		expect(await joined.all()).toStrictEqual([{ id: 1 }]);
		expect(await bound.all()).toStrictEqual([{ id: 1 }]);
	} finally {
		database.close();
	}
});

test('checks named upsert proposals using every component of the conflict key', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const fields = {
		team: 'text',
		code: { type: 'integer', nullable: true },
		label: 'text',
	} as const;
	const definition = schema(
		{ incoming: fields, archive: fields },
		{
			archive: {
				uniqueConstraints: [{ name: 'archive_key', columns: ['team', 'code'] }],
			},
		},
	);
	database.exec(`CREATE TABLE incoming(team TEXT, code INT, label TEXT);
		CREATE TABLE archive(team TEXT, code INT, label TEXT, UNIQUE(team, code));
		INSERT INTO incoming VALUES ('A', 1, 'a1'), ('A', 2, 'a2'), ('B', 1, 'b1'), ('A', NULL, 'null1'), ('A', NULL, 'null2');`);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const fieldsToWrite = ['team', 'code', 'label'] as const;
	const named = () =>
		orm.withCte('picked').as(orm.select('incoming').columns(fieldsToWrite));
	const query = (constraint?: string) =>
		named().query((db) => {
			const upsert = db
				.upsert('archive')
				.from('picked', { columns: fieldsToWrite });
			return (
				constraint
					? upsert.onConflictConstraint(constraint)
					: upsert.onConflict(['team', 'code'])
			)
				.doUpdate()
				.returning(fieldsToWrite);
		});
	const expected = [
		{ team: 'A', code: 1, label: 'a1' },
		{ team: 'A', code: 2, label: 'a2' },
		{ team: 'B', code: 1, label: 'b1' },
		{ team: 'A', code: null, label: 'null1' },
		{ team: 'A', code: null, label: 'null2' },
	];
	expect(
		(await query().execute()).sort((left, right) =>
			left.label.localeCompare(right.label),
		),
	).toStrictEqual(expected);
	database.exec("INSERT INTO incoming VALUES ('B', 1, 'later')");
	for (const constraint of [undefined, 'archive_key'])
		await expect(query(constraint).execute()).rejects.toThrow(
			'SQLite upsert source repeats a conflict key (team, code)',
		);
	expect(await orm.select('archive').orderBy('label').all()).toStrictEqual(
		expected,
	);
	const missing = () =>
		named().query((db) =>
			db
				.upsert('archive')
				.from('picked', { columns: ['team', 'label'] })
				.onConflict(['team', 'code'])
				.doUpdate(),
		);
	expect(() => missing().dump()).toThrow(
		'The source omits conflict column "code". Select that column in the source.',
	);
	const withoutKey = named().query((db) =>
		db
			.upsert('archive')
			.from('picked', { columns: ['team', 'label'] })
			.where(eq('label', 'later'))
			.onConflict(['team', 'code'])
			.doNothing()
			.returning(fieldsToWrite),
	);
	expect(await withoutKey.execute()).toStrictEqual([
		{ team: 'B', code: null, label: 'later' },
	]);
});

test('uses source types and the issuer default filter when inserting a batch', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees(id INT PRIMARY KEY, label TEXT, document JSONB_TEXT);
		CREATE TABLE eligibility(id INT PRIMARY KEY, enabled INT);
		INSERT INTO eligibility VALUES (1, 1), (2, 0);`);
	const definition = schema(
		{
			employees: {
				id: { type: 'integer', primaryKey: true },
				label: 'text',
				document: { type: 'jsonb', nullable: true },
			},
			eligibility: { id: 'integer', enabled: 'boolean' },
		},
		undefined,
		{ defaultFilters: { eligibility: eq('enabled', true) } },
	);
	const beforeRead = vi.fn();
	const beforeWrite = vi.fn();
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
		hooks: createHookManager()
			.beforeQuery(() => {
				beforeRead();
			})
			.beforeMutation(({ intent }) => {
				beforeWrite(intent?.type);
			}),
	});
	const batch = batchValues(
		[
			[1, 2],
			['Ada', 'Bea'],
		],
		['id', 'label'],
		['int4', 'text'],
		{ alias: 'incoming' },
	);
	const candidate = orm
		.select('eligibility')
		.where(eq('eligibility.id', outerRef('incoming.id')));
	const write = orm
		.insert('employees')
		.from(batch)
		.where(existsSubquery(candidate))
		.returning(['id', 'label']);
	expect(await write.execute()).toStrictEqual([{ id: 1, label: 'Ada' }]);
	expect(beforeWrite).toHaveBeenCalledExactlyOnceWith('insert_select');
	expect(beforeRead).not.toHaveBeenCalled();
	expect(() => write.dump({ maxBatchSize: 1 })).toThrow(
		'Batch size 2 exceeds maxBatchSize 1',
	);
	const malformed = batchValues(
		[['invalid'], ['unreachable']],
		['id', 'label'],
		['int4', 'text'],
	);
	expect(() =>
		orm.insert('employees').from(malformed).where(eq('id', 42)).dump(),
	).toThrow('expected a valid int4 assignment');
	const named = orm
		.withCte('picked')
		.as(orm.select('employees').columns(['id', 'label']))
		.query((db) =>
			db.insert('employees').from('picked', { columns: ['id', 'label'] }),
		);
	expect(() => named.dump({ maxBatchSize: 2 })).toThrow(
		'a CTE source has no row count when compiled',
	);
	for (const source of [
		orm.select('employees'),
		orm.select('employees').groupBy(['id', 'label']),
		orm.select('employees').distinct(),
	]) {
		const namedWildcard = orm
			.withCte('picked')
			.as(source)
			.query((db) =>
				db.insert('employees').from('picked', { columns: ['id', 'label'] }),
			);
		expect
			.soft(() => namedWildcard.dump())
			.toThrow(
				'Select these target columns explicitly: "id" (integer), "label" (text).',
			);
	}
	const namedProducer = orm.select('employees').columns(['id', 'label']);
	const collidingNamedReads = orm
		.withCte('picked')
		.as(namedProducer)
		.withCte('PICKED')
		.as(namedProducer)
		.query((db) =>
			db.insert('employees').from('picked', { columns: ['id', 'label'] }),
		);
	expect(() => collidingNamedReads.dump()).toThrow(
		invalidOperation('Named read "PICKED" collides after folding'),
	);
	const unnest = orm
		.withCte('input')
		.fromUnnest({ id: [2], label: ['Bea'] }, { id: 'integer', label: 'text' })
		.query((db) =>
			db
				.insert('employees')
				.from('input', { columns: ['id', 'label'] })
				.returning(['id', 'label']),
		);
	expect(unnest.dump().params).toStrictEqual(['[["2","Bea"]]']);
	expect(await unnest.execute()).toStrictEqual([{ id: 2, label: 'Bea' }]);
	const update = orm.update('employees').batchSet('id', [
		{ id: 1, label: 'A' },
		{ id: 2, label: 'B' },
	]);
	expect(update.dump({ maxBatchSize: 1 }).params).toStrictEqual([
		'[["1","A"],["2","B"]]',
	]);
	expect(() =>
		orm
			.update('employees')
			.batchSet('id', [{ id: 1, label: 'A' }], { duplicateMatchCheck: true })
			.dump(),
	).toThrow(
		'Invalid batchSet: SQLite does not run duplicateMatchCheck. Use batchSet with distinct scalar match keys.',
	);
});

/** Each way to give the removed option. Reading another option first is an error. */
function removedOptions(): object[] {
	const unread = (target: object) =>
		Object.defineProperties(
			target,
			Object.fromEntries(
				['model', 'schemaName', 'defaultFilters'].map((name) => [
					name,
					{
						enumerable: true,
						get() {
							throw new Error(`${name} was read before the refusal`);
						},
					},
				]),
			),
		);
	return [
		unread({ dialectCapabilities: {} }),
		unread({ dialectCapabilities: false }),
		unread(Object.create({ dialectCapabilities: {} })),
		unread(Object.assign(() => {}, { dialectCapabilities: {} })),
	];
}

test('reads the includes of an NQL program with a bind, also after its write', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const definition = schema({
		users: { id: { type: 'integer', primaryKey: true } },
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('users', { as: 'author', inverse: 'posts' }),
		},
		categories: {
			id: { type: 'integer', primaryKey: true },
			parentId: ref('categories', {
				nullable: true,
				roles: { parent: 'parent', children: 'children' },
			}),
		},
	});
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	database.exec(
		'INSERT INTO users VALUES (1), (2); INSERT INTO posts VALUES (5, 1), (6, 1), (7, 2); INSERT INTO categories VALUES (3, NULL)',
	);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	expect(
		await orm.nql`posts | select id | bind picked
posts | where id in (picked | select id) | select id, author.* | order by id`.all(),
	).toStrictEqual([
		{ id: 5, author: { id: 1 } },
		{ id: 6, author: { id: 1 } },
		{ id: 7, author: { id: 2 } },
	]);
	expect(
		await orm.nql`insert into users set id = 9 | select id | bind made
users | where id in (made | select id) | select id, posts.*`.all(),
	).toStrictEqual([{ id: 9, posts: [] }]);
	const tree = orm
		.select('categories')
		.include('children', { recursive: true, direction: 'descendants' });
	expect(
		await orm
			.withCte('picked')
			.as(orm.select('users').columns(['id']))
			.query(tree)
			.all(),
	).toStrictEqual(await tree.all());
});

test('refuses in its own words a relation output of an NQL binding', (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const orm = createOrm({
		schema: schema({
			categories: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
				parentId: ref('categories', {
					nullable: true,
					roles: {
						parent: 'parent',
						children: 'children',
						ancestors: 'ancestors',
					},
				}),
			},
			users: { id: { type: 'integer', primaryKey: true } },
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('users', { as: 'author', inverse: 'posts' }),
			},
		}),
		adapter: createSqliteAdapter(database),
	});
	const prepare = vi.spyOn(database, 'prepare');
	expect(() =>
		orm.nql`users | bind u
u | select id, posts.*`.dump(),
	).toThrow(
		'This relation output from an NQL binding in a SQLite read is not supported yet (#2341). Read the relation in a separate call.',
	);
	// A column of a relation is a scalar read: it has no include to choose.
	for (const [root, column] of [
		['posts', 'author.id'],
		['categories', 'ancestors.name'],
	])
		expect(
			orm.nql`${nqlRaw(`${root} | bind p
p | select id, ${column}`)}`
				.plan()
				.decisions.filter(({ type }) => type === 'include-strategy'),
			column,
		).toEqual([]);
	expect(prepare).not.toHaveBeenCalled();
});

test('refuses the removed option dialectCapabilities first, at every compile entry', (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const adapter = createSqliteAdapter(database) as Required<Adapter>;
	const table = 'employees';
	const db = schema({
		employees: { id: { type: 'integer', primaryKey: true }, name: 'text' },
	});
	const { model } = db;
	const orm = createOrm({ schema: db, adapter });
	const read = {
		type: 'select',
		from: table,
		select: { type: 'fields', fields: ['id'] },
	} as const;
	const where = eq('id', 1);
	const ids = orm.select(table).columns(['id']);
	const both = (ids.union(ids) as unknown as { intent: SetOperationIntent })
		.intent;
	const batch = batchValues([[1], ['x']], ['id', 'name'], ['integer', 'text'], {
		alias: 'b',
	});
	const insertSelect = orm.insert(table).from(batch).dump().intent as never;
	const upsertSelect = orm
		.upsert(table)
		.from(batch)
		.onConflict(['id'])
		.doNothing()
		.dump().intent as never;
	const onConflict = { columns: ['id'] };
	const action = { type: 'doNothing' } as const;
	type Call = (options?: CompileOptions) => { sql: string };
	const written: Record<string, Call> = {
		compile: (o) => adapter.compile(plan(read, model), o),
		'compile of a bundle': (o) => adapter.compile({ query: read }, o),
		compileInsert: (o) =>
			adapter.compileInsert({ type: 'insert', table, values: [{ id: 1 }] }, o),
		compileInsertSelect: (o) => adapter.compileInsertSelect(insertSelect, o),
		compileUpdate: (o) =>
			adapter.compileUpdate(
				{ type: 'update', table, set: { id: 2 }, where },
				o,
			),
		compileBatchUpdate: (o) =>
			adapter.compileBatchUpdate(
				{
					type: 'batchUpdate',
					table,
					matchColumns: ['id'],
					updates: [{ id: 1, name: 'x' }],
				},
				o,
			),
		compileDelete: (o) =>
			adapter.compileDelete({ type: 'delete', table, where }, o),
		compileUpsert: (o) =>
			adapter.compileUpsert(
				{ type: 'upsert', table, values: [{ id: 1 }], onConflict, action },
				o,
			),
		compileUpsertSelect: (o) => adapter.compileUpsertSelect(upsertSelect, o),
		compileCteQuery: (o) =>
			adapter.compileCteQuery(
				{
					kind: 'cteQuery',
					ctes: [{ kind: 'simpleCte', name: 'picked', query: read }],
					query: { type: 'select', from: 'picked' },
				},
				o,
			),
		compileSetOperation: (o) => adapter.compileSetOperation(both, model, o),
		compileSelectExpression: (o) =>
			adapter.compileSelectExpression(literal(1).intent, o),
	};
	const never = undefined as never;
	const deferred: Record<string, Call> = {
		compileInsertFrom: (o) => adapter.compileInsertFrom(never, o),
		compileUpsertFrom: (o) => adapter.compileUpsertFrom(never, o),
		compileRecursive: (o) => adapter.compileRecursive(never, model, o),
	};
	const absent = { model, dialectCapabilities: undefined };
	for (const [name, call] of Object.entries(written))
		expect(call(absent).sql, name).toBe(call({ model }).sql);
	for (const [name, call] of Object.entries(deferred))
		expect(() => call(absent), name).toThrow('not supported yet (#2341)');
	for (const [name, call] of Object.entries({
		...written,
		...deferred,
		validateNqlBundle: ((o) =>
			adapter.validateNqlBundle({ query: read }, o)) as Call,
	}))
		for (const options of removedOptions())
			expect(() => call(options), name).toThrow(
				new InvalidOperationError(
					'compile',
					'the option dialectCapabilities no longer exists. The adapter decides what it can compile.',
				),
			);
});

test('applies target conversions to proposals and refuses a generated key supplied as NULL', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const definition = schema({
		incoming: {
			amount: { type: 'decimal', dbType: 'numeric(12,3)' },
			label: 'text',
		},
		archive: {
			amount: { type: 'decimal', dbType: 'numeric(12,2)', unique: true },
			label: 'text',
		},
		wide_input: { amount: 'bigint' },
		wide_output: { amount: { type: 'decimal', dbType: 'numeric(20,0)' } },
		employees: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			label: { type: 'string', dbType: 'varchar(3)' },
		},
	});
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	database.exec(
		"INSERT INTO incoming VALUES ('1.001', 'source'), ('1.004', 'source')",
	);
	database.exec('INSERT INTO wide_input VALUES (9223372036854775807)');
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const amountFields = ['amount', 'label'] as const;
	const narrowSource = orm
		.withCte('picked')
		.as(orm.select('incoming').columns(amountFields));
	const narrowed = narrowSource.query((db) =>
		db
			.upsert('archive')
			.from('picked', { columns: amountFields })
			.onConflict(['amount'])
			.doNothing()
			.returning(['amount']),
	);
	expect(await narrowed.execute()).toStrictEqual([{ amount: '1.00' }]);
	const repeatedKey = narrowSource.query((db) =>
		db
			.upsert('archive')
			.from('picked', { columns: amountFields })
			.onConflict(['amount'])
			.doUpdate({ label: 'changed' }),
	);
	await expect(repeatedKey.execute()).rejects.toMatchObject({
		message:
			'SQLite upsert source repeats a conflict key (amount). Supply one row per key.',
	});
	expect(await orm.select('archive').all()).toStrictEqual([
		{ amount: '1.00', label: 'source' },
	]);
	const exact = orm
		.withCte('wide')
		.as(orm.select('wide_input').columns(['amount']))
		.query((db) =>
			db
				.insert('wide_output')
				.from('wide', { columns: ['amount'] })
				.returning(['amount']),
		);
	expect(await exact.execute()).toStrictEqual([
		{ amount: '9223372036854775807' },
	]);
	const nullKey = batchValues(
		[
			[null, 1],
			['abc', 'xyz'],
		],
		['id', 'label'],
		['integer', 'varchar'],
	);
	await expect(
		orm
			.upsert('employees')
			.from(nullKey)
			.onConflict(['id'])
			.doUpdate()
			.execute(),
	).rejects.toThrow('id: omit the generated column to allocate a key');
	expect(await orm.select('employees').all()).toStrictEqual([]);
	database.exec("INSERT INTO incoming VALUES ('2.000', 'abc')");
	const nullableJoin = orm
		.withCte('keys')
		.fromUnnest({ id: [7], label: ['no'] }, { id: 'int4', label: 'text' })
		.withCte('picked')
		.as((db) =>
			db
				.select('incoming')
				.join('keys', {
					as: 'k',
					type: 'left',
					on: eq('incoming.label', exprRef('k.label')),
				})
				.columns([
					exprRef('k.id').as('id'),
					exprRef('incoming.label').as('label'),
				])
				.where(eq('incoming.label', 'abc')),
		)
		.query((db) =>
			db.insert('employees').from('picked', { columns: ['id', 'label'] }),
		);
	await expect(nullableJoin.execute()).rejects.toThrow(
		'id: omit the generated column to allocate a key',
	);
	expect(await orm.select('employees').all()).toStrictEqual([]);
	const label = batchValues(
		[
			[1, 2],
			['abc ', 'unassignable'],
		],
		['id', 'label'],
		['integer', 'varchar'],
	);
	expect(
		await orm
			.insert('employees')
			.from(label)
			.where(eq('id', 1))
			.returning(['id', 'label'])
			.execute(),
	).toStrictEqual([{ id: 1, label: 'abc' }]);
	expect(
		await orm
			.update('employees')
			.batchSet('label', [{ label: 'abc ', id: 2 }])
			.affectedRows(),
	).toBe(0);
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 1, label: 'abc' },
	]);
});

test('rejects folded batch column collisions and repeated encoded update keys', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		"CREATE TABLE employees(id INT PRIMARY KEY, label TEXT); INSERT INTO employees VALUES (1, 'Original')",
	);
	const definition = schema({
		employees: { id: { type: 'integer', primaryKey: true }, label: 'text' },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const ordinalCollision = batchValues([[1]], ['ORD'], ['integer'], {
		ordinality: true,
	});
	expect(() => orm.from(ordinalCollision).dump()).toThrow(
		'Column "ORD" collides',
	);
	const empty = batchValues([[], []], ['id', 'label'], ['integer', 'text']);
	expect(await orm.from(empty).all()).toStrictEqual([]);
	const uneven = batchValues(
		[[1], ['A', 'B']],
		['id', 'label'],
		['int4[] ', 'text'],
		{ ordinality: true },
	);
	expect(await orm.from(uneven).orderBy('ord').all()).toStrictEqual([
		{ id: 1, label: 'A', ord: 1n },
		{ id: null, label: 'B', ord: 2n },
	]);
	const updates = [
		{ id: 1, label: 'First' },
		{ id: '+1', label: 'Second' },
	];
	await expect(
		orm
			.update('employees')
			// @ts-expect-error Exercise the runtime encoding of an equivalent integer spelling.
			.batchSet('id', updates)
			.execute(),
	).rejects.toThrow('Rows 0 and 1 have the same match key (id)');
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 1, label: 'Original' },
	]);
});

test('requires a target value before SQLite can replace NULL with an arbiter default', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE incoming(code TEXT, label TEXT);
		CREATE TABLE archive(code TEXT NOT NULL ON CONFLICT REPLACE DEFAULT 'fixed' UNIQUE, label TEXT);
		INSERT INTO incoming VALUES (NULL, 'first'), (NULL, 'second');
		INSERT INTO archive VALUES ('fixed', 'original');`);
	const definition = schema({
		incoming: { code: { type: 'text', nullable: true }, label: 'text' },
		archive: {
			code: { type: 'text', unique: true, default: 'fixed' },
			label: 'text',
		},
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const fields = ['code', 'label'] as const;
	const named = orm
		.withCte('picked')
		.as(orm.select('incoming').columns(fields))
		.query((db) =>
			db
				.upsert('archive')
				.from('picked', { columns: fields })
				.onConflict(['code'])
				.doUpdate()
				.returning(fields),
		);
	await expect(named.execute()).rejects.toThrow(
		'code: a required batch assignment cannot be NULL',
	);
	expect(await orm.select('archive').all()).toStrictEqual([
		{ code: 'fixed', label: 'original' },
	]);
});

test('keeps the target and batch source aliases distinct under SQLite identifier folding', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(
		`CREATE TABLE "T"(id INT PRIMARY KEY, label TEXT); INSERT INTO "T" VALUES(1,'old');`,
	);
	const definition = schema({
		T: { id: { type: 'integer', primaryKey: true }, label: 'text' },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const update = orm
		.update('T')
		.batchSet('id', [{ id: 1, label: 'new' }])
		.returning(['id', 'label']);
	expect(() =>
		orm
			.update('T')
			.batchSet('id', [{ id: 1, label: 'new' }])
			.where(fn('lower', exprRef('label')).eq(param('old')))
			.dump(),
	).toThrow('Computed predicate in this filter');
	const { sql, params } = update.dump();
	expect([sql, params]).toStrictEqual([
		'UPDATE "main"."T" SET "label" = "t1"."label" FROM (SELECT CAST("__dbsp_batch_rows"."value" ->> 0 AS INTEGER) AS "id", "__dbsp_batch_rows"."value" ->> 1 AS "label" FROM "temp"."json_each"($1) AS "__dbsp_batch_rows") AS "t1" WHERE "T"."id" = "t1"."id" RETURNING "T"."id" AS "id", "T"."label" AS "label"',
		['[["1","new"]]'],
	]);
	expect(await update.execute()).toStrictEqual([{ id: 1, label: 'new' }]);
	expect(await orm.select('T').all()).toStrictEqual([{ id: 1, label: 'new' }]);
});

test('validates correlated and computed filters on a batch write source', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE employees(id INT PRIMARY KEY, label TEXT);
		CREATE TABLE candidates(id INT, threshold INT);
		INSERT INTO candidates VALUES (1,1), (2,3);`);
	const definition = schema({
		employees: { id: { type: 'integer', primaryKey: true }, label: 'text' },
		candidates: { id: 'integer', threshold: 'integer' },
	});
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const batch = batchValues(
		[
			[1, 2],
			['first', 'second'],
		],
		['id', 'label'],
		['int4', 'text'],
		{ alias: 'incoming' },
	);
	const incompatible = eq(
		fn('coalesce', exprRef('incoming.id'), literal('different type')),
		2,
	);
	const write = orm.insert('employees').from(batch);
	expect(() => orm.from(batch).where(incompatible).dump()).toThrow(
		'Use a valid signed 32-bit integer value in this expression.',
	);
	expect(() => write.where(incompatible).dump()).toThrow(
		'Use a valid signed 32-bit integer value in this expression.',
	);
	expect(await orm.select('employees').all()).toStrictEqual([]);
	const eligible = subquery('candidates')
		.where(eq('candidates.id', outerRef('incoming.id')))
		.max('threshold');
	expect(
		await write
			.where(eq('incoming.id', eligible))
			.returning(['id', 'label'])
			.execute(),
	).toStrictEqual([{ id: 1, label: 'first' }]);
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 1, label: 'first' },
	]);
});

test('uses JSONB text extracted from a batch source in a write filter', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	const definition = schema({
		employees: { id: { type: 'integer', primaryKey: true }, data: 'jsonb' },
	});
	for (const sql of generateDDL(definition.model)) database.exec(sql);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const batch = batchValues(
		[
			[1, 2],
			[{ label: 'Ada' }, { label: 'Bea' }],
		],
		['id', 'data'],
		['integer', 'jsonb'],
		{ alias: 'incoming' },
	);
	const label = fn(
		'upper',
		op('->>', exprRef('incoming.data'), literal('label')),
	);
	expect(
		await orm
			.from(batch)
			.columns([label.as('label')])
			.orderBy('id')
			.all(),
	).toStrictEqual([{ label: 'ADA' }, { label: 'BEA' }]);
	expect(
		await orm
			.insert('employees')
			.from(batch)
			.where(eq(label, 'ADA'))
			.returning(['id', 'data'])
			.execute(),
	).toStrictEqual([{ id: 1, data: { label: 'Ada' } }]);
	expect(await orm.select('employees').all()).toStrictEqual([
		{ id: 1, data: { label: 'Ada' } },
	]);
});

test('keeps bound JSON with expression-shaped keys and list cells opaque', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE employees (id INTEGER, data jsonb_text, tags text_array)',
		);
		const orm = createOrm({
			schema: schema({
				employees: {
					id: 'integer',
					data: 'jsonb',
					tags: { type: 'text', dbType: 'text[]' },
				},
			}),
			adapter: createSqliteAdapter(database),
		});
		const data = { kind: 'window', args: [{ kind: 'array' }] };
		await orm
			.insert('employees')
			.values({ id: 1, data: param(data), tags: ['staff'] })
			.execute();
		const query = orm.select('employees').where(inArray('id', [1, 2]));
		expect(await query.all()).toStrictEqual([{ id: 1, data, tags: ['staff'] }]);
		expect(() => orm.select('employees').distinct().dump()).toThrow(
			'DISTINCT on jsonb output "data"',
		);
	} finally {
		database.close();
	}
});

test('reads JSONB fields and matches exact documents through SQLite queries', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE profiles (id INTEGER, data jsonb_text, tags TEXT)',
		);
		const insert = database.prepare(
			'INSERT INTO profiles (id, data) VALUES (?, ?)',
		);
		insert.run(
			1,
			'{"flag":true,"a.b":3,"n":9007199254740993,"parts":[{"x":1,"y":2}],"nothing":null,"tags":["one","two"],"compound":{"bbbb":2,"aa":1,"n":1.2300e2,"é":5,"z":4}}',
		);
		insert.run(
			2,
			'{"flag":false,"n":9007199254740992,"parts":[{"x":1},{"y":2}],"nothing":"null"}',
		);
		insert.run(3, null);
		insert.run(4, '[1,2]');
		insert.run(5, '{"k":1,"k":2,"n":-0.00}');
		insert.run(
			6,
			'{"selectors":{"0":"text zero","chosen":{"leaf":"Éclair"}},"label":"Ada","scalar":"visible","null":"named null"}',
		);
		const orm = createOrm({
			schema: schema({
				profiles: {
					id: 'integer',
					data: 'jsonb',
					tags: { type: 'text', dbType: 'text[]' },
				},
			}),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('profiles');
		const ids = read.columns(['id']).orderBy('id');
		const data = exprRef('data');
		const text = (key: string) => op('->>', data, literal(key));
		const doc = (key: string) => op('->', data, literal(key));
		const contains = (rhs: string) => op('@>', data, cast(param(rhs), 'jsonb'));
		const scalarIndex = read
			.columns([fn('upper', op('->>', data, literal(0))).as('first')])
			.where(eq('id', 4));
		expect(scalarIndex.dump()).toMatchObject({
			sql: 'SELECT "upper"("dbsp_jsonb_text"("data", 0)) AS "first" FROM "main"."profiles" WHERE "profiles"."id" = $1',
			params: [4n],
		});
		expect(await scalarIndex.all()).toStrictEqual([{ first: '1' }]);
		const projection = read
			.columns([
				'id',
				text('flag').as('flag'),
				text('n').as('exact'),
				text('compound').as('compound'),
				text('tags').as('arrayText'),
				doc('a.b').as('dotted'),
				doc('parts').as('parts'),
				op('->', doc('tags'), literal(0)).as('first'),
				op('->', doc('tags'), literal(2147483647)).as('beyond'),
				op('->', doc('tags'), literal(-1)),
			])
			.where(eq('id', 1));
		expect(await projection.all()).toStrictEqual([
			{
				id: 1,
				flag: 'true',
				exact: '9007199254740993',
				compound: '{"n": 123.00, "z": 4, "aa": 1, "é": 5, "bbbb": 2}',
				arrayText: '["one", "two"]',
				dotted: 3,
				parts: [{ x: 1, y: 2 }],
				first: 'one',
				beyond: null,
				'?column?': 'two',
			},
		]);
		const selectors = read
			.where(eq('id', 6))
			.columns([
				op('->>', doc('selectors'), param(0)).as('bound'),
				op('->>', data, literal(null)).as('literalNull'),
				op('->>', data, param(null)).as('boundNull'),
				op('->>', doc('scalar'), literal(0)).as('scalarZero'),
				op('->>', doc('scalar'), literal(-1)).as('scalarLast'),
				op('->>', doc('scalar'), literal(-2147483648)).as('scalarBeyond'),
			]);
		expect(selectors.dump().params).toStrictEqual(['0', null, 6n]);
		expect(await selectors.all()).toStrictEqual([
			{
				bound: 'text zero',
				literalNull: null,
				boundNull: null,
				scalarZero: 'visible',
				scalarLast: 'visible',
				scalarBeyond: null,
			},
		]);
		expect(
			await ids.where(op('=', text('flag'), param('true'))).all(),
		).toStrictEqual([{ id: 1 }]);
		expect(await ids.where(text('flag').eq('false')).all()).toStrictEqual([
			{ id: 2 },
		]);
		expect(await ids.where(doc('nothing').neq(null)).all()).toStrictEqual([
			{ id: 1 },
			{ id: 2 },
		]);
		expect(
			await ids.where(isDistinctFrom(doc('nothing'), null)).all(),
		).toStrictEqual([{ id: 1 }, { id: 2 }]);
		expect(
			await ids
				.where({
					kind: 'comparison',
					field: 'data',
					operator: 'isDistinctFrom',
					value: null,
					jsonPath: ['nothing'],
					jsonMode: 'json',
				})
				.all(),
		).toStrictEqual([{ id: 1 }, { id: 2 }]);
		expect(await ids.where(text('nothing').neq(null)).all()).toStrictEqual([
			{ id: 2 },
		]);
		expect(await ids.where(doc('nothing').eq(null)).all()).toStrictEqual([
			{ id: 3 },
			{ id: 4 },
			{ id: 5 },
			{ id: 6 },
		]);
		expect(await ids.where(text('nothing').eq(null)).all()).toStrictEqual([
			{ id: 1 },
			{ id: 3 },
			{ id: 4 },
			{ id: 5 },
			{ id: 6 },
		]);
		const missing = (jsonMode: 'json' | 'text') =>
			ids.where({
				kind: 'comparison',
				field: 'data',
				operator: 'eq',
				value: null,
				jsonPath: ['nothing'],
				jsonMode,
			});
		expect(await missing('json').all()).toStrictEqual([
			{ id: 3 },
			{ id: 4 },
			{ id: 5 },
			{ id: 6 },
		]);
		expect(await missing('text').all()).toStrictEqual([
			{ id: 1 },
			{ id: 3 },
			{ id: 4 },
			{ id: 5 },
			{ id: 6 },
		]);
		const jsonLike = ids.where({
			kind: 'like',
			field: 'data',
			pattern: 'écl%',
			caseInsensitive: true,
			jsonPath: ['selectors', 'chosen', 'leaf'],
		});
		expect(await jsonLike.all()).toStrictEqual([{ id: 6 }]);
		expect(
			await ids.where(contains('{"n":9.007199254740993e15}')).all(),
		).toStrictEqual([{ id: 1 }]);
		expect(
			await ids.where(contains('{"parts":[{"x":1,"y":2}]}')).all(),
		).toStrictEqual([{ id: 1 }]);
		expect(await ids.where(contains('1')).all()).toStrictEqual([{ id: 4 }]);
		expect(
			await ids.where(contains('{"parts":[{"x":1}]}')).all(),
		).toStrictEqual([{ id: 1 }, { id: 2 }]);
		expect(
			await ids.where(contains('{"n":9007199254740992}')).all(),
		).toStrictEqual([{ id: 2 }]);
		expect(
			await ids.where(contains('{"n":9007199254740993}')).all(),
		).toStrictEqual([{ id: 1 }]);
		expect(await ids.where(contains('{"k":2,"n":0e5}')).all()).toStrictEqual([
			{ id: 5 },
		]);
		expect(
			await ids
				.where({
					kind: 'jsonContains',
					field: 'data',
					reversed: false,
					value: '{"flag":true}',
				})
				.all(),
		).toStrictEqual([{ id: 1 }]);
		expect(
			await ids
				.where({
					kind: 'comparison',
					field: 'data',
					operator: 'eq',
					value: 'true',
					jsonPath: ['flag'],
					jsonMode: 'text',
				})
				.all(),
		).toStrictEqual([{ id: 1 }]);
		for (const [operator, value] of [
			['eq', 'Éclair'],
			['like', 'Écl%'],
			['ilike', 'écl%'],
		] as const) {
			const path = ids.where({
				kind: 'comparison',
				field: 'data',
				operator,
				value,
				jsonPath: ['selectors', 'chosen', 'leaf'],
				jsonMode: 'text',
			});
			expect(path.dump().params).toStrictEqual([
				'selectors',
				'chosen',
				'leaf',
				operator === 'like' ? 'Écl*' : operator === 'ilike' ? 'écl*' : 'Éclair',
			]);
			expect(await path.all()).toStrictEqual([{ id: 6 }]);
		}
		for (const [operator, rows] of [
			['like', []],
			['ilike', [{ id: 6 }]],
		] as const) {
			const pattern = literal('a%');
			const path = ids.where({
				kind: 'comparison',
				field: 'data',
				operator,
				value: pattern,
				jsonPath: ['label'],
				jsonMode: 'text',
			});
			const expression = ids.where({
				kind: 'expression',
				expr: text('label').intent,
				operator,
				value: pattern,
			});
			expect(await path.all()).toStrictEqual(rows);
			expect(await expression.all()).toStrictEqual(rows);
		}
		const filtered = ids.where(contains('{"n":9007199254740993}'));
		expect(filtered.dump().params).toStrictEqual(['{"n":9007199254740993}']);
		expect(filtered.dump().sql).toBe(
			'SELECT "profiles"."id" FROM "main"."profiles" WHERE "dbsp_jsonb_contains"("profiles"."data", $1) ORDER BY "profiles"."id" ASC NULLS LAST',
		);
		const prepare = vi.spyOn(database, 'prepare');
		await expect(
			read.columns([op('->>', data, param({ key: 'flag' })).as('value')]).all(),
		).rejects.toThrow('Use a text key or a literal integer');
		await expect(
			ids.where(op('@>', data, cast(param({ n: Infinity }), 'jsonb'))).all(),
		).rejects.toThrow('Use valid JSONB data');
		await expect(
			ids.where(op('&&', data, exprRef('tags'))).all(),
		).rejects.toThrow('Use a related table');
		await expect(ids.where(contains('{')).all()).rejects.toThrow(
			'Use valid JSONB data',
		);
		await expect(ids.where(contains('1e131072')).all()).rejects.toThrow(
			'Use valid JSONB data',
		);
		await expect(ids.where(op('@>', data, param('{}'))).all()).rejects.toThrow(
			'Use cast(param(value)',
		);
		await expect(
			ids.where(op('<@', data, cast(param('{}'), 'jsonb'))).all(),
		).rejects.toThrow('Put the JSONB column on the left of @>');
		await expect(
			ids.where(op('<', data, cast(param('{}'), 'jsonb'))).all(),
		).rejects.toThrow(
			'Use ->> on a declared JSONB value to extract and compare a scalar field.',
		);
		await expect(
			ids.where(op('&&', exprRef('tags'), param(['x']))).all(),
		).rejects.toThrow('Use a related table');
		await expect(
			ids.where(op('<@', exprRef('tags'), param(['x']))).all(),
		).rejects.toThrow('Use a related table');
		await expect(
			read.columns([op('->>', exprRef('id'), literal('x')).as('value')]).all(),
		).rejects.toThrow('Use a declared JSONB column');
		await expect(
			ids.where(text('flag').eq(param(false))).all(),
		).rejects.toThrow('Compare the extracted JSONB text with a text value');
		for (const value of [literal(-2147483649), literal(0.5), param('\uD800')]) {
			await expect(
				read.columns([op('->>', data, value).as('value')]).all(),
			).rejects.toThrow(/signed integer literal|well-formed SQLite JSONB key/);
		}
		expect(() => ids.where(eq('data', '{"flag":true}')).dump()).toThrow(
			"Cast a bound document to JSONB with cast(param(value), 'jsonb').",
		);
		expect(() =>
			ids
				.where({
					kind: 'jsonContains',
					field: 'data',
					value: '{}',
					reversed: true,
				})
				.dump(),
		).toThrow('Put the JSONB column on the left of @>');
		expect(() =>
			ids
				.where(op('=', op('->>', data, param('bad\0key')), param('true')))
				.dump(),
		).toThrow('Use a well-formed SQLite JSONB key without NUL');
		expect(prepare).not.toHaveBeenCalled();
		expect(await filtered.all()).toStrictEqual([{ id: 1 }]);
		expect(prepare).toHaveBeenCalledWith(filtered.dump().sql);
		insert.run(7, '{"kind":"param","value":"1"}');
		insert.run(8, '{"kind":"param","value":null}');
		insert.run(9, '{"kind":"param","value":"1","tag":"kept"}');
		for (const [value, bound, rows] of [
			[
				{ kind: 'param', value: '1' },
				'{"kind":"param","value":"1"}',
				[{ id: 7 }, { id: 9 }],
			],
			[
				{ kind: 'param', value: null },
				'{"kind":"param","value":null}',
				[{ id: 8 }],
			],
			[
				{ kind: 'param', value: '1', tag: 'kept' },
				'{"kind":"param","value":"1","tag":"kept"}',
				[{ id: 9 }],
			],
		] as const) {
			const contained = ids.where({
				kind: 'jsonContains',
				field: 'data',
				reversed: false,
				value,
			});
			expect([contained.dump().sql, contained.dump().params]).toStrictEqual([
				'SELECT "profiles"."id" FROM "main"."profiles" WHERE "dbsp_jsonb_contains"("profiles"."data", $1) ORDER BY "profiles"."id" ASC NULLS LAST',
				[bound],
			]);
			expect(await contained.all()).toStrictEqual(rows);
		}
	} finally {
		database.close();
	}
});

test('preserves selected columns that match an implicit JSON assembly name', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE profiles (json_build_array INTEGER, json_agg INTEGER, data jsonb_text);
			INSERT INTO profiles VALUES (7, 8, '{"label":"Ada"}');
		`);
		const orm = createOrm({
			schema: schema({
				profiles: {
					json_build_array: 'integer',
					json_agg: 'integer',
					data: 'jsonb',
				},
			}),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('profiles');
		const data = exprRef('data');
		const array = fn('json_build_array', data);
		expect(await read.columns(['*', array]).all()).toStrictEqual([
			{
				json_build_array: 7,
				json_agg: 8,
				data: { label: 'Ada' },
				'?column?': [{ label: 'Ada' }],
			},
		]);
		expect(await read.columns([array, 'json_build_array']).all()).toStrictEqual(
			[{ json_build_array: 7, '?column?': [{ label: 'Ada' }] }],
		);
		expect(
			await read
				.columns(['json_agg', fn('json_agg', data)])
				.groupBy(['json_agg'])
				.all(),
		).toStrictEqual([{ json_agg: 8, '?column?': [{ label: 'Ada' }] }]);
	} finally {
		database.close();
	}
});

test('projects JSONB containment as a Boolean and preserves SQL NULL', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE profiles (id INTEGER, data jsonb_text);
			INSERT INTO profiles VALUES (1, '[1,2]'), (2, '{"items":[1,2]}'), (3, NULL), (4, 'null');
		`);
		const orm = createOrm({
			schema: schema({ profiles: { id: 'integer', data: 'jsonb' } }),
			adapter: createSqliteAdapter(database),
		});
		const contains = (rhs: unknown) =>
			op('@>', exprRef('data'), cast(param(rhs), 'jsonb'));
		const query = orm
			.select('profiles')
			.columns([
				'id',
				contains([2, 1, 2]).as('reordered'),
				contains({ items: 1 }).as('nestedScalar'),
				contains(null).as('absent'),
				contains('null').as('jsonNull'),
			])
			.orderBy('id');
		expect(await query.all()).toStrictEqual([
			{
				id: 1,
				reordered: true,
				nestedScalar: false,
				absent: null,
				jsonNull: false,
			},
			{
				id: 2,
				reordered: false,
				nestedScalar: false,
				absent: null,
				jsonNull: false,
			},
			{
				id: 3,
				reordered: null,
				nestedScalar: null,
				absent: null,
				jsonNull: null,
			},
			{
				id: 4,
				reordered: false,
				nestedScalar: false,
				absent: null,
				jsonNull: true,
			},
		]);
		const ranked = orm
			.select('profiles')
			.columns(['*', contains('null').as('matches')])
			.distinctOn('id')
			.orderBy('id');
		expect(await ranked.all()).toStrictEqual([
			{ id: 1, data: [1, 2], matches: false },
			{ id: 2, data: { items: [1, 2] }, matches: false },
			{ id: 3, data: null, matches: null },
			{ id: 4, data: null, matches: true },
		]);
	} finally {
		database.close();
	}
});

test('uses SQLite’s JSON depth limit for stored and bound operator documents', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec('CREATE TABLE profiles (id INTEGER, data jsonb_text)');
		const maximum = `{"items":${'['.repeat(999)}"["${']'.repeat(999)}}`;
		const tooDeep = `[${maximum}]`;
		const insert = database.prepare('INSERT INTO profiles VALUES (?, ?)');
		insert.run(1, maximum);
		insert.run(2, tooDeep);
		const orm = createOrm({
			schema: schema({ profiles: { id: 'integer', data: 'jsonb' } }),
			adapter: createSqliteAdapter(database),
		});
		const ids = orm.select('profiles').columns(['id']);
		const contains = (document: string) =>
			op('@>', exprRef('data'), cast(param(document), 'jsonb'));
		expect(
			await ids.where(eq('id', 1)).where(contains(maximum)).all(),
		).toStrictEqual([{ id: 1 }]);
		const limit =
			'SQLite JSON supports up to 1000 nested containers. Use a shallower JSONB document.';
		await expect(
			ids.where(eq('id', 1)).where(contains(tooDeep)).all(),
		).rejects.toThrow(limit);
		await expect(
			ids.where(eq('id', 2)).where(contains(maximum)).all(),
		).rejects.toThrow(limit);
		for (const operator of ['->', '->>'] as const) {
			await expect(
				ids
					.where(eq('id', 2))
					.columns([op(operator, exprRef('data'), literal(0)).as('result')])
					.all(),
			).rejects.toThrow(limit);
		}
	} finally {
		database.close();
	}
});

test('ranks filtered DISTINCT ON candidates before ordering and paging the winners', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE bids (
				id INTEGER, department TEXT, value INTEGER, active INTEGER,
				pay decimal_text(18,2), "__dbsp_rank" TEXT, "__dbsp_order_0" TEXT, "__dbsp_rank:1" TEXT
			);
			INSERT INTO bids VALUES
				(1, 'A', 4, 1, '9007199254740992.00', 'A first', null, null),
				(2, 'A', 7, 1, '9007199254740992.00', 'A winner', 'order field', 'suffixed field'),
				(3, 'B', 5, 1, '9007199254740992.00', 'B first', null, null),
				(4, 'B', 5, 1, '9007199254740993.00', 'B winner', null, null),
				(5, NULL, 6, 1, '9007199254740993.00', 'No department', null, null),
				(6, NULL, NULL, 1, '9007199254740993.00', 'No score', null, null),
				(7, 'A', 100, 0, '9007199254740993.00', 'Inactive', null, null);
		`);
		const definition = schema({
			bids: {
				id: 'integer',
				department: 'text',
				value: 'integer',
				active: 'boolean',
				pay: { type: 'decimal', dbType: 'numeric(18,2)' },
			},
		});
		const adapter = createSqliteAdapter(database);
		const orm = createOrm({ schema: definition, adapter });
		const read = orm.select('bids').where(eq('active', true));
		const ranked = read
			.distinct()
			.distinctOn('department')
			.orderBy('department')
			.orderBy('value', 'desc', { nulls: 'last' })
			.orderBy('id', 'desc');
		const paged = ranked.columns(['id', 'value']).limit(2).offset(1);
		expect(await paged.all()).toStrictEqual([
			{ id: 4, value: 5 },
			{ id: 5, value: 6 },
		]);
		expect(paged.dump().params).toStrictEqual([1n]);
		expect(paged.dump().sql).toBe(
			'SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER (PARTITION BY "bids"."department" ORDER BY "bids"."department" ASC NULLS LAST, "bids"."value" DESC NULLS LAST, "bids"."id" DESC NULLS FIRST) AS "__dbsp_rank", "bids"."department" AS "__dbsp_order_0", "bids"."value" AS "__dbsp_order_1", "bids"."id" AS "__dbsp_order_2", "bids"."id", "bids"."value" FROM "main"."bids" WHERE "bids"."active" = $1) AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS LAST, "__dbsp_ranked"."__dbsp_order_2" DESC NULLS FIRST LIMIT 2 OFFSET 1',
		);
		const { department, id } = orm.tables.bids;
		const star = ranked.columns(['*', id.as('selected')]).limit(1);
		expect(await star.all()).toStrictEqual([
			{
				id: 2,
				department: 'A',
				value: 7,
				active: true,
				pay: '9007199254740992.00',
				__dbsp_rank: 'A winner',
				__dbsp_order_0: 'order field',
				'__dbsp_rank:1': 'suffixed field',
				selected: 2,
			},
		]);
		const aliased = read
			.columns([department.as('team'), 'id'])
			.distinctOn('department')
			.orderBy('team')
			.orderBy('id', 'desc');
		expect(await aliased.all()).toStrictEqual([
			{ team: 'A', id: 2 },
			{ team: 'B', id: 4 },
			{ team: null, id: 6 },
		]);
		const aliasReport = plan(
			{
				type: 'select',
				from: 'bids',
				select: {
					type: 'expressions',
					columns: [
						{ kind: 'columnAlias', column: 'department', alias: 'team' },
						{ kind: 'column', column: 'id' },
					],
				},
				where: eq('active', true),
				distinctOn: ['team'],
				orderBy: [
					{ field: 'team', direction: 'asc' },
					{ field: 'id', direction: 'desc' },
				],
			},
			definition.model,
		);
		const aliasQuery = adapter.compile(aliasReport, {
			model: definition.model,
		});
		const aliasSql =
			'SELECT "__dbsp_ranked".* FROM (SELECT "row_number"() OVER (PARTITION BY "bids"."department" ORDER BY "bids"."department" ASC NULLS LAST, "bids"."id" DESC NULLS FIRST) AS "__dbsp_rank", "bids"."department" AS "__dbsp_order_0", "bids"."id" AS "__dbsp_order_1", "bids"."department" AS "team", "bids"."id" FROM "main"."bids" WHERE "bids"."active" = $1) AS "__dbsp_ranked" WHERE "__dbsp_ranked"."__dbsp_rank" = 1 ORDER BY "__dbsp_ranked"."__dbsp_order_0" ASC NULLS LAST, "__dbsp_ranked"."__dbsp_order_1" DESC NULLS FIRST';
		expect(aliasQuery.sql).toBe(aliasSql);
		expect(aliased.dump().sql).toBe(aliasSql);
		expect(aliasQuery.parameters).toStrictEqual([1n]);
		expect(await adapter.execute(aliasQuery)).toStrictEqual([
			{ team: 'A', id: 2 },
			{ team: 'B', id: 4 },
			{ team: null, id: 6 },
		]);
		const salaries = await read.columns(['pay']).distinctOn('pay').all();
		expect(
			salaries.sort((left, right) => left.pay.localeCompare(right.pay)),
		).toStrictEqual([
			{ pay: '9007199254740992.00' },
			{ pay: '9007199254740993.00' },
		]);
		const byDepartmentAndValue = read
			.columns(['id'])
			.distinctOn('department', 'value');
		await expect(
			byDepartmentAndValue
				.orderBy('id')
				.orderBy('department')
				.orderBy('value')
				.all(),
		).rejects.toThrow('Place the DISTINCT ON columns first in ORDER BY.');
		expect(
			await byDepartmentAndValue
				.orderBy('value', 'desc', { nulls: 'last' })
				.orderBy('department')
				.orderBy('id')
				.all(),
		).toStrictEqual([{ id: 2 }, { id: 5 }, { id: 3 }, { id: 1 }, { id: 6 }]);
		const partialOrder = await read
			.columns(['department', 'value'])
			.distinctOn('department', 'value')
			.orderBy('department')
			.all();
		expect(partialOrder.map((row) => row.department)).toStrictEqual([
			'A',
			'A',
			'B',
			null,
			null,
		]);
		expect(partialOrder).toEqual(
			expect.arrayContaining([
				{ department: 'A', value: 4 },
				{ department: 'A', value: 7 },
				{ department: 'B', value: 5 },
				{ department: null, value: 6 },
				{ department: null, value: null },
			]),
		);
		expect(await ranked.columns(['id']).offset(1).all()).toStrictEqual([
			{ id: 4 },
			{ id: 5 },
		]);
		const shadow = {
			type: 'select',
			from: 'bids',
			select: {
				type: 'expressions',
				columns: [{ kind: 'columnAlias', column: 'id', alias: 'department' }],
			},
			where: eq('active', true),
		} as const;
		const byAlias = adapter.compile(
			plan(
				{
					...shadow,
					distinctOn: ['department'],
					orderBy: [{ field: 'department', direction: 'asc' }],
				},
				definition.model,
			),
			{ model: definition.model },
		);
		expect(await adapter.execute(byAlias)).toStrictEqual([
			{ department: 1 },
			{ department: 2 },
			{ department: 3 },
			{ department: 4 },
			{ department: 5 },
			{ department: 6 },
		]);
		const byColumn = adapter.compile(
			plan(
				{
					...shadow,
					distinctOn: ['bids.department'],
					orderBy: [
						{ field: 'bids.department', direction: 'asc' },
						{ field: 'id', direction: 'desc' },
					],
				},
				definition.model,
			),
			{ model: definition.model },
		);
		expect(await adapter.execute(byColumn)).toStrictEqual([
			{ department: 2 },
			{ department: 4 },
			{ department: 6 },
		]);
		const prepare = vi.spyOn(database, 'prepare');
		expect(() =>
			read
				.distinctOn('department', 'value')
				.orderBy('department')
				.orderBy('id')
				.dump(),
		).toThrow('Place the DISTINCT ON columns first in ORDER BY.');
		expect(() =>
			read.distinctOn('department').orderBy(literal(1)).dump(),
		).toThrow('Expression ordering');
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('requires named DISTINCT ON outputs if a ranked view field loses its public name', async () => {
	const database = openSqliteDatabase();
	try {
		const score = vi.fn((id: unknown) => BigInt(Number(id)) + 3n);
		database.function('score', score);
		database.exec(`
			CREATE TABLE bids (id INTEGER, project TEXT);
			INSERT INTO bids VALUES (1, 'sun'), (2, 'sun');
			CREATE VIEW totals AS SELECT id, project, score(id) AS "__dbsp_rank" FROM bids;
			CREATE VIEW labeled AS SELECT id, project, score(id) AS "__dbsp_rank:1" FROM bids;
			CREATE VIEW scored AS SELECT id, project, score(id) AS score FROM bids;
			CREATE VIEW suffixed AS SELECT id, project, score(id) AS "score:1" FROM bids;
		`);
		const orm = createOrm({
			schema: schema({
				totals: { id: 'integer', project: 'text', __dbsp_rank: 'integer' },
				labeled: { id: 'integer', project: 'text', '__dbsp_rank:1': 'integer' },
				scored: { id: 'integer', project: 'text', score: 'integer' },
				suffixed: { id: 'integer', project: 'text', 'score:1': 'integer' },
			}),
			adapter: createSqliteAdapter(database),
		});
		const totals = orm.select('totals');
		expect(await totals.where(eq('id', 1)).all()).toStrictEqual([
			{ id: 1, project: 'sun', __dbsp_rank: 4 },
		]);
		const ranked = totals
			.distinctOn('project')
			.orderBy('project')
			.orderBy('id');
		score.mockClear();
		await expect(ranked.all()).rejects.toThrow(
			'Select named columns with .columns(...)',
		);
		const labeled = orm
			.select('labeled')
			.distinctOn('project')
			.orderBy('project')
			.orderBy('id');
		await expect(labeled.all()).rejects.toThrow(
			'Select named columns with .columns(...)',
		);
		const mixed = orm
			.select('suffixed')
			.columns(['score:1', '*'])
			.distinctOn('project')
			.orderBy('project')
			.orderBy('id');
		await expect(mixed.all()).rejects.toThrow(
			'Select named columns with .columns(...)',
		);
		expect(score).not.toHaveBeenCalled();
		expect(await ranked.columns(['id', '__dbsp_rank']).all()).toStrictEqual([
			{ id: 1, __dbsp_rank: 4 },
		]);
		expect(await labeled.columns(['id', '__dbsp_rank:1']).all()).toStrictEqual([
			{ id: 1, '__dbsp_rank:1': 4 },
		]);
		expect(
			await orm
				.select('scored')
				.distinctOn('project')
				.orderBy('project')
				.orderBy('id')
				.all(),
		).toStrictEqual([{ id: 1, project: 'sun', score: 4 }]);
	} finally {
		database.close();
	}
});

test('refuses DISTINCT ON keys whose stored SQLite values cannot group as declared', () => {
	const database = openSqliteDatabase();
	try {
		const orm = createOrm({
			schema: schema({
				bids: {
					id: 'integer',
					pay: 'decimal',
					fixed: { type: 'decimal', dbType: 'numeric(8,2)' },
					document: 'json',
					data: 'jsonb',
					tags: { type: 'text', dbType: 'text[]' },
				},
			}),
			adapter: createSqliteAdapter(database),
		});
		const prepare = vi.spyOn(database, 'prepare');
		for (const field of ['pay', 'document', 'data', 'tags'] as const) {
			expect(() =>
				orm.select('bids').columns(['id']).distinctOn(field).dump(),
			).toThrow(
				`Use a scalar grouping column with a supported SQLite equality in place of "${field}".`,
			);
		}
		const read = orm.select('bids').distinctOn('id');
		expect(() => read.forUpdate().dump()).toThrow(
			'Use forUpdate() without DISTINCT or DISTINCT ON.',
		);
		expect(() =>
			read
				.columns([op('->>', exprRef('data'), literal('v')).as('value')])
				.orderBy('id')
				.orderBy('value')
				.dump(),
		).toThrow('Expression ordering');
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test.each(borrowedIntegerReadModes)(
	'refuses disabled foreign keys and UTF-16 on a borrowed handle with readBigInts = %s',
	async (readBigInts) => {
		const database = new DatabaseSync(':memory:', { readBigInts });
		try {
			database.exec('PRAGMA foreign_keys = OFF');
			expect(() => createSqliteAdapter(database)).toThrow(
				'Run PRAGMA foreign_keys = ON',
			);
			expect(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(
				readBigInts ? 0n : 0,
			);
			database.exec('PRAGMA foreign_keys = ON');
			const orm = createOrm({
				schema: schema({ employees: { name: 'text' } }),
				adapter: createSqliteAdapter(database),
			});
			database.exec(`
			PRAGMA encoding = 'UTF-16le';
			CREATE TABLE employees (name TEXT);
			INSERT INTO employees VALUES ('é'), ('Ā');
		`);
			await expect(
				orm.select('employees').orderBy('name').all(),
			).rejects.toThrow('Use a UTF-8 SQLite database');
		} finally {
			database.close();
		}
	},
);

test('reads actual star columns and keeps adjacent named outputs aligned', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE employees (note TEXT, ticket INTEGER, id INTEGER, Name TEXT);
			INSERT INTO employees VALUES ('extra', 9007199254740993, 1, 'Ada');
		`);
		const orm = createOrm({
			schema: schema({ employees: { id: 'integer', name: 'text' } }),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('employees');
		const { id } = orm.tables.employees;
		const row = {
			note: 'extra',
			ticket: 9007199254740993n,
			id: 1,
			name: 'Ada',
		};
		const empty = read.columns([]);
		const repeated = read.columns(['*', '*']);
		const before = read.columns([id.as('employeeId'), '*']);
		const after = read.columns(['*', id.as('employeeId')]);
		expect(read.dump().sql).toBe(
			'SELECT "employees".* FROM "main"."employees"',
		);
		expect(empty.dump().sql).toBe('SELECT * FROM "main"."employees"');
		expect(repeated.dump().sql).toBe(
			'SELECT "employees".* FROM "main"."employees"',
		);
		expect(before.dump().sql).toBe(
			'SELECT "employees"."id" AS "employeeId", "employees".* FROM "main"."employees"',
		);
		expect(after.dump().sql).toBe(
			'SELECT "employees".*, "employees"."id" AS "employeeId" FROM "main"."employees"',
		);
		for (const query of [read, empty, repeated, before, after]) {
			expect(query.dump().params).toStrictEqual([]);
		}
		expect(await read.all()).toStrictEqual([row]);
		expect(await empty.all()).toStrictEqual([row]);
		expect(await repeated.all()).toStrictEqual([row]);
		const uniqueRows = read.distinct().orderBy('id');
		expect(uniqueRows.dump().sql).toBe(
			'SELECT DISTINCT "employees".* FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		);
		expect(uniqueRows.dump().params).toStrictEqual([]);
		expect(await uniqueRows.all()).toStrictEqual([row]);
		const beforeRows = await before.all();
		const afterRows = await after.all();
		expect(beforeRows).toStrictEqual([{ employeeId: 1, ...row }]);
		expect(afterRows).toStrictEqual([{ ...row, employeeId: 1 }]);
		expect(Object.keys(beforeRows[0]!)).toStrictEqual([
			'employeeId',
			'note',
			'ticket',
			'id',
			'name',
		]);
		expect(Object.keys(afterRows[0]!)).toStrictEqual([
			'note',
			'ticket',
			'id',
			'name',
			'employeeId',
		]);
		const duplicate = read.columns(['*', id.as('note')]);
		await expect(duplicate.all()).rejects.toThrow(
			'Duplicate SQLite output "note". Use a different column alias.',
		);
		await expect(duplicate.where(eq('id', 99)).all()).rejects.toThrow(
			'Duplicate SQLite output "note". Use a different column alias.',
		);
	} finally {
		database.close();
	}
});

test('decodes named view outputs by position without a declared SQLite origin', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE start_dates (hire_date TEXT);
			INSERT INTO start_dates VALUES ('2026-12-28');
			CREATE VIEW employee_summary AS
			SELECT CAST(9007199254740993 AS INTEGER) AS id, (2 > 1) AS active, hire_date AS hired FROM start_dates;
		`);
		const orm = createOrm({
			schema: schema({
				employee_summary: { id: 'bigint', active: 'boolean', hired: 'date' },
			}),
			adapter: createSqliteAdapter(database),
		});
		const { id, hired } = orm.tables.employee_summary;
		const read = orm
			.select('employee_summary')
			.columns([
				hired.as('startDate'),
				'active',
				id.as('employeeId'),
				id.as('employeeId'),
			]);
		expect(read.dump().sql).toBe(
			'SELECT "employee_summary"."hired" AS "startDate", "employee_summary"."active", "employee_summary"."id" AS "employeeId" FROM "main"."employee_summary"',
		);
		expect(read.dump().params).toStrictEqual([]);
		expect(await read.all()).toStrictEqual([
			{
				startDate: new Date(2026, 11, 28),
				active: true,
				employeeId: 9007199254740993n,
			},
		]);
		const mixed = orm
			.select('employee_summary')
			.columns([
				col('hired', 'startDate'),
				'*',
				'*',
				id.as('employeeId'),
				id.as('employeeNumber'),
			]);
		expect(mixed.dump().sql).toBe(
			'SELECT "employee_summary"."hired" AS "startDate", "employee_summary".*, "employee_summary"."id" AS "employeeId", "employee_summary"."id" AS "employeeNumber" FROM "main"."employee_summary"',
		);
		expect(mixed.dump().params).toStrictEqual([]);
		expect(await mixed.all()).toStrictEqual([
			{
				startDate: new Date(2026, 11, 28),
				id: 9007199254740993n,
				active: true,
				hired: new Date(2026, 11, 28),
				employeeId: 9007199254740993n,
				employeeNumber: 9007199254740993n,
			},
		]);
	} finally {
		database.close();
	}
});

test('rejects duplicate keys visible when preparing the read', async () => {
	const database = openSqliteDatabase();
	try {
		const observe = vi.fn(() => 'extra');
		database.function('observe_note', observe);
		database.exec(
			'CREATE VIEW employees AS SELECT 1 AS id, observe_note() AS note',
		);
		const orm = createOrm({
			schema: schema({ employees: { id: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const read = orm
			.select('employees')
			.columns(['*', orm.tables.employees.id.as('note')]);
		await expect(read.all()).rejects.toThrow('Duplicate SQLite output "note".');
		expect(observe).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('decodes the source and alias emitted for a named output', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE employees (name TEXT, "employees.name" TEXT);
			INSERT INTO employees VALUES ('2026-12-28', '2026-12-31');
		`);
		const model = schema({
			employees: { name: 'text', 'employees.name': 'date' },
		});
		const orm = createOrm({
			schema: model,
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('employees');
		const qualified = read.columns([orm.tables.employees.name.as('shown')]);
		const bare = read.columns([exprRef('name').as('')]);
		const dotted = read.columns(['employees.name']);
		expect(qualified.dump().sql).toBe(
			'SELECT "employees"."name" AS "shown" FROM "main"."employees"',
		);
		expect(bare.dump().sql).toBe('SELECT "name" FROM "main"."employees"');
		expect(dotted.dump().sql).toBe(
			'SELECT "employees"."employees.name" FROM "main"."employees"',
		);
		for (const query of [qualified, bare, dotted]) {
			expect(query.dump().params).toStrictEqual([]);
		}
		expect(await qualified.all()).toStrictEqual([{ shown: '2026-12-28' }]);
		expect(await bare.all()).toStrictEqual([{ name: '2026-12-28' }]);
		expect(await dotted.all()).toStrictEqual([
			{ 'employees.name': new Date(2026, 11, 31) },
		]);
	} finally {
		database.close();
	}
});

test('reads the implicit wildcard emitted for an empty expression list', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(
			'CREATE TABLE employees (id INTEGER); INSERT INTO employees VALUES (1)',
		);
		const { model } = schema({ employees: { id: 'integer' } });
		const adapter = createSqliteAdapter(database);
		const report = plan(
			{
				type: 'select',
				from: 'employees',
				select: { type: 'expressions', columns: [] },
			},
			model,
		);
		const query = adapter.compile(report, { model });
		expect(query.sql).toBe('SELECT * FROM "main"."employees"');
		expect(query.parameters).toStrictEqual([]);
		expect(await adapter.execute(query)).toStrictEqual([{ id: 1 }]);

		const repeated = plan(
			{
				type: 'select',
				from: 'employees',
				select: {
					type: 'expressions',
					columns: [
						{ kind: 'column', column: '*' },
						{ kind: 'column', column: '*', as: '' },
					],
				},
			},
			model,
		);
		expect(() => adapter.compile(repeated, { model })).toThrow(
			'More than one SQLite wildcard target. Select * once.',
		);
	} finally {
		database.close();
	}
});

test('orders a projected alias by its own column on either side of a wildcard', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE employees (note INTEGER, id INTEGER);
			INSERT INTO employees VALUES (1, 20), (2, 10);
		`);
		const orm = createOrm({
			schema: schema({ employees: { id: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('employees');
		const alias = orm.tables.employees.id.as('Note');
		const before = read.columns([alias, '*']).orderBy('Note');
		const after = read.columns(['*', alias]).orderBy('Note');
		expect(await before.all()).toStrictEqual([
			{ Note: 10, note: 2n, id: 10 },
			{ Note: 20, note: 1n, id: 20 },
		]);
		expect(await after.all()).toStrictEqual([
			{ note: 2n, id: 10, Note: 10 },
			{ note: 1n, id: 20, Note: 20 },
		]);
		expect(before.dump().sql).toBe(
			'SELECT "employees"."id" AS "Note", "employees".* FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		);
		expect(after.dump().sql).toBe(
			'SELECT "employees".*, "employees"."id" AS "Note" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		);
		expect(before.dump().params).toStrictEqual([]);
		expect(after.dump().params).toStrictEqual([]);
	} finally {
		database.close();
	}
});

test('orders a mixed projection by either of two differently cased declared outputs', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE employees (note INTEGER, id INTEGER);
			INSERT INTO employees VALUES (1, 20), (2, 10);
		`);
		const orm = createOrm({
			schema: schema({ employees: { id: 'integer', note: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('employees');
		const { id, note } = orm.tables.employees;
		const before = read.columns([id.as('Note'), '*']).orderBy('Note');
		const after = read.columns(['*', id.as('Note')]).orderBy('Note');
		const physical = read.columns(['*', id.as('Note')]).orderBy(note);
		const byAlias = [
			{ Note: 10, note: 2, id: 10 },
			{ Note: 20, note: 1, id: 20 },
		];
		expect(await before.all()).toStrictEqual(byAlias);
		expect(await after.all()).toStrictEqual(byAlias);
		expect(await physical.all()).toStrictEqual([
			{ note: 1, id: 20, Note: 20 },
			{ note: 2, id: 10, Note: 10 },
		]);
		expect(before.dump().sql).toBe(
			'SELECT "employees"."id" AS "Note", "employees".* FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		);
		expect(after.dump().sql).toBe(
			'SELECT "employees".*, "employees"."id" AS "Note" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		);
		expect(physical.dump().sql).toBe(
			'SELECT "employees".*, "employees"."id" AS "Note" FROM "main"."employees" ORDER BY "employees"."note" ASC NULLS LAST',
		);
		for (const query of [before, after, physical]) {
			expect(query.dump().params).toStrictEqual([]);
		}
		const dotted = read
			.columns(['*', exprRef('id').as('employees.note')])
			.orderBy(note);
		expect(dotted.dump().sql).toBe(
			'SELECT "employees".*, "id" AS "employees.note" FROM "main"."employees" ORDER BY "employees"."id" ASC NULLS LAST',
		);
		expect(dotted.dump().params).toStrictEqual([]);
		expect(await dotted.all()).toStrictEqual([
			{ note: 2, id: 10, 'employees.note': 10 },
			{ note: 1, id: 20, 'employees.note': 20 },
		]);
	} finally {
		database.close();
	}
});

test('preserves a SQLite name past the PostgreSQL identifier length', async () => {
	const database = openSqliteDatabase();
	try {
		const short = 'x'.repeat(63);
		const long = 'x'.repeat(64);
		database.exec(`
			CREATE TABLE "${short}" (id INTEGER);
			CREATE TABLE "${long}" (id INTEGER);
			INSERT INTO "${short}" VALUES (63);
			INSERT INTO "${long}" VALUES (64);
		`);
		const orm = createOrm({
			schema: schema({ [long]: { id: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const query = orm.select(long);
		expect(query.dump().sql).toBe(`SELECT "${long}".* FROM "main"."${long}"`);
		expect(await query.all()).toStrictEqual([{ id: 64 }]);
	} finally {
		database.close();
	}
});

test('refuses folded table and column collisions before compiling a partial projection', () => {
	const database = openSqliteDatabase();
	try {
		const adapter = createSqliteAdapter(database);
		const tables = createOrm({
			schema: schema({ Staff: { id: 'integer' }, staff: { id: 'integer' } }),
			adapter,
		});
		const columns = createOrm({
			schema: schema({ staff: { Rank: 'integer', rank: 'integer' } }),
			adapter,
		});
		const prepare = vi.spyOn(database, 'prepare');
		expect(() => tables.select('Staff').columns(['id']).dump()).toThrow(
			'SQLite names "Staff" and "staff" collide in main.',
		);
		expect(() => columns.select('staff').columns(['Rank']).dump()).toThrow(
			'SQLite names "Rank" and "rank" collide in staff.',
		);
		expect(prepare).not.toHaveBeenCalled();
	} finally {
		database.close();
	}
});

test('orders by the source column and refuses DISTINCT ordering outside its projection', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE employees (id INTEGER, rank INTEGER, name TEXT);
			INSERT INTO employees VALUES (1, 2, 'Ada'), (2, 1, 'Ada');
		`);
		const orm = createOrm({
			schema: schema({
				employees: { id: 'integer', rank: 'integer', name: 'text' },
			}),
			adapter: createSqliteAdapter(database),
		});
		const { id, rank } = orm.tables.employees;
		const ordered = orm
			.select('employees')
			.columns([id.as('Rank'), rank])
			.orderBy('rank')
			.limit(1);
		expect(ordered.dump().sql).toBe(
			'SELECT "employees"."id" AS "Rank", "employees"."rank" FROM "main"."employees" ORDER BY "employees"."rank" ASC NULLS LAST LIMIT 1',
		);
		expect(ordered.dump().params).toEqual([]);
		expect(await ordered.all()).toEqual([{ Rank: 2, rank: 1 }]);
		const prepare = vi.spyOn(database, 'prepare');
		await expect(
			orm.select('employees').columns(['name']).distinct().orderBy('id').all(),
		).rejects.toThrow(
			'Include the ORDER BY column in the SELECT DISTINCT projection',
		);
		expect(prepare).not.toHaveBeenCalled();
		const row = await orm
			.select('employees')
			.where(eq('id', 1))
			.columns([id.as('__proto__')])
			.first();
		expect(Object.hasOwn(row ?? {}, '__proto__')).toBe(true);
		expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(row, '__proto__')?.value).toBe(1);
	} finally {
		database.close();
	}
});

test('quotes a SQLite keyword identifier for reading and writing', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec('CREATE TABLE "autoincrement" ("select" TEXT)');
		const orm = createOrm({
			schema: schema({ autoincrement: { select: 'text' } }),
			adapter: createSqliteAdapter(database),
		});
		const value = "cost $1 ' and \\";
		const insert = orm.insert('autoincrement').values({ select: value });
		expect(insert.dump().sql).toBe(
			'INSERT INTO "main"."autoincrement" ("select") VALUES ($1)',
		);
		expect(insert.dump().params).toStrictEqual([value]);
		await insert.execute();
		const query = orm
			.select('autoincrement')
			.columns(['select'])
			.where(eq('select', value));
		expect(query.dump().sql).toBe(
			'SELECT "autoincrement"."select" FROM "main"."autoincrement" WHERE "autoincrement"."select" = $1',
		);
		expect(query.dump().params).toStrictEqual([value]);
		expect(await query.all()).toStrictEqual([{ select: value }]);
	} finally {
		database.close();
	}
});

test('binds a whole membership list on a handle with one SQL variable', async () => {
	const database = new DatabaseSync(':memory:', {
		limits: { variableNumber: 1 },
	});
	try {
		database.exec(
			'CREATE TABLE jobs (id INTEGER); INSERT INTO jobs VALUES (1), (2), (3)',
		);
		const orm = createOrm({
			schema: schema({ jobs: { id: 'integer' } }),
			adapter: createSqliteAdapter(database),
		});
		const read = () => orm.select('jobs').orderBy('id');
		const query = read().where(inArray('id', [1, 3]));
		expect(query.dump().sql).toBe(
			'SELECT "jobs".* FROM "main"."jobs" WHERE "jobs"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1)) ORDER BY "jobs"."id" ASC NULLS LAST',
		);
		expect(query.dump().params).toStrictEqual(['["1","3"]']);
		expect(await query.all()).toStrictEqual([{ id: 1 }, { id: 3 }]);
		const withNulls = Array<number | null | undefined>(4);
		withNulls[0] = 1;
		withNulls[2] = undefined;
		withNulls[3] = null;
		const excludes = read().where(not(inArray('id', withNulls)));
		expect(excludes.dump().sql).toBe(
			'SELECT "jobs".* FROM "main"."jobs" WHERE NOT ("jobs"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1))) ORDER BY "jobs"."id" ASC NULLS LAST',
		);
		expect(excludes.dump().params).toStrictEqual(['["1",null,null,null]']);
		expect(await excludes.all()).toStrictEqual([]);
		expect(
			await read()
				.where(not(inArray('id', [])))
				.all(),
		).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
	} finally {
		database.close();
	}
});

test('keeps SQLite helpers distinct from declared names and other function signatures', async () => {
	const database = openSqliteDatabase();
	try {
		database.exec(`
			CREATE TABLE "pragma_function_list" (id INTEGER);
			CREATE TABLE "json_each" (id INTEGER, name TEXT, "false" INTEGER);
			INSERT INTO "json_each" VALUES (1, 'Éric', 1);
		`);
		database.function(
			'dbsp_unicode_lower',
			(left, right) => `${left}:${right}`,
		);
		database.function('dbsp_jsonb_text', (value) => String(value));
		const orm = createOrm({
			schema: schema({
				json_each: { id: 'integer', name: 'text', false: 'integer' },
			}),
			adapter: createSqliteAdapter(database),
		});
		const read = orm.select('json_each').columns(['id']);
		const empty = read.where(inArray('id', []));
		expect(empty.dump().sql).toBe(
			'SELECT "json_each"."id" FROM "main"."json_each" WHERE 0',
		);
		expect(empty.dump().params).toStrictEqual([]);
		expect(await empty.all()).toStrictEqual([]);

		const members = read.where(inArray('id', [1]));
		expect(members.dump().sql).toBe(
			'SELECT "json_each"."id" FROM "main"."json_each" WHERE "json_each"."id" IN (SELECT CAST("value" AS integer) FROM "temp"."json_each"($1))',
		);
		expect(members.dump().params).toStrictEqual(['["1"]']);
		expect(await members.all()).toStrictEqual([{ id: 1 }]);
		expect(
			await read.where(like('name', 'é%', { caseInsensitive: true })).all(),
		).toStrictEqual([{ id: 1 }]);
		expect(
			database.prepare("SELECT dbsp_unicode_lower('A', 'B') AS value").get()
				?.value,
		).toBe('A:B');
		expect(
			database.prepare("SELECT dbsp_jsonb_text('arity one') AS value").get()
				?.value,
		).toBe('arity one');
		const functions = database.prepare('PRAGMA function_list').all();
		for (const name of [
			'dbsp_jsonb_text',
			'dbsp_jsonb_extract',
			'dbsp_jsonb_contains',
		]) {
			const signature = functions.find(
				(fn) => fn.name === name && fn.narg === 2,
			);
			expect(signature).toBeDefined();
			const deterministic = 0x800;
			expect((Number(signature?.flags) & deterministic) !== 0).toBe(true);
			database.exec(
				`CREATE VIEW result AS SELECT ${name}('{}', '{}') AS value`,
			);
			expect(() => database.prepare('SELECT value FROM result').get()).toThrow(
				'unsafe use',
			);
			database.exec('DROP VIEW result');
		}
	} finally {
		database.close();
	}
});

test.each([false, true])(
	'refuses a conflicting SQLite JSONB function with varargs = %s',
	(varargs) => {
		const database = openSqliteDatabase();
		try {
			database.function(
				'dbsp_jsonb_contains',
				{ varargs },
				(source, operand) => `${source}:${operand}`,
			);
			expect(() => createSqliteAdapter(database)).toThrow(
				'already defines dbsp_jsonb_contains()',
			);
			expect(
				database
					.prepare(
						"SELECT dbsp_jsonb_contains('original', 'function') AS value",
					)
					.get()?.value,
			).toBe('original:function');
			expect(
				database
					.prepare('PRAGMA function_list')
					.all()
					.some(({ name }) => name === 'dbsp_jsonb_text'),
			).toBe(false);
		} finally {
			database.close();
		}
	},
);

test.each(borrowedIntegerReadModes)(
	'preserves a borrowed BigInt connection’s read-only setting from query_only = %s',
	async (queryOnly) => {
		const database = new DatabaseSync(':memory:', {
			readBigInts: true,
			timeout: 125,
		});
		try {
			database.exec(
				"CREATE TABLE employees (id INTEGER, name TEXT); INSERT INTO employees VALUES (1, 'Ada')",
			);
			if (queryOnly) database.exec('PRAGMA query_only = ON');
			const initialQueryOnly = queryOnly ? 1n : 0n;
			const orm = createOrm({
				schema: schema({ employees: { id: 'integer', name: 'text' } }),
				adapter: createSqliteAdapter(database),
			});
			const locked = orm.select('employees').where(eq('id', 1)).forUpdate();
			expect([locked.dump().sql, locked.dump().params]).toStrictEqual([
				'SELECT "employees".* FROM "main"."employees" WHERE "employees"."id" = $1',
				[1n],
			]);
			if (queryOnly) {
				await expect(locked.all()).rejects.toThrow(
					'Use a writable SQLite connection for forUpdate().',
				);
			}
			await expect(
				orm.transaction(
					async (tx) => {
						expect(
							database.prepare('PRAGMA query_only').get()?.query_only,
						).toBe(1n);
						await expect(
							tx.insert('employees').values({ id: 2, name: 'Bea' }).execute(),
						).rejects.toThrow();
						return tx.select('employees').all();
					},
					{ readOnly: true },
				),
			).resolves.toStrictEqual([{ id: 1, name: 'Ada' }]);
			expect(database.prepare('PRAGMA query_only').get()?.query_only).toBe(
				initialQueryOnly,
			);
			await expect(
				orm.transaction(
					async () => {
						expect(
							database.prepare('PRAGMA query_only').get()?.query_only,
						).toBe(1n);
						throw new Error('transaction body');
					},
					{ readOnly: true },
				),
			).rejects.toThrow('transaction body');
			expect(database.prepare('PRAGMA query_only').get()?.query_only).toBe(
				initialQueryOnly,
			);
			if (queryOnly) database.exec('PRAGMA query_only = OFF');
			await expect(locked.all()).resolves.toStrictEqual([
				{ id: 1, name: 'Ada' },
			]);
			await orm.insert('employees').values({ id: 2, name: 'Bea' }).execute();
			expect(database.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(125n);
			expect(
				database
					.prepare('SELECT id FROM employees ORDER BY id')
					.all()
					.map(({ id }) => id),
			).toStrictEqual([1n, 2n]);
		} finally {
			database.close();
		}
	},
);

test.each(borrowedIntegerReadModes)(
	'refuses to borrow returnArrays with readBigInts = %s',
	(readBigInts) => {
		const database = new DatabaseSync(':memory:', {
			readBigInts,
			returnArrays: true,
		});
		try {
			expect(() => createSqliteAdapter(database)).toThrow(
				'Use returnArrays: false before lending this SQLite connection.',
			);
			expect(database.prepare('PRAGMA foreign_keys').get()).toStrictEqual([
				readBigInts ? 1n : 1,
			]);
		} finally {
			database.close();
		}
	},
);

test.each(borrowedIntegerReadModes)(
	'preserves aggregate helper signatures on a borrowed connection with readBigInts = %s',
	async (readBigInts) => {
		const database = new DatabaseSync(':memory:', { readBigInts });
		try {
			database.exec(
				'CREATE TABLE employees (units INTEGER); INSERT INTO employees VALUES (2), (3)',
			);
			database.function(
				'dbsp_integer_avg',
				(left, right) => `${left}:${right}`,
			);
			const orm = createOrm({
				schema: schema({ employees: { units: 'integer' } }),
				adapter: createSqliteAdapter(database),
			});
			const query = orm.select('employees').avg('units', 'mean');
			expect(query.dump().sql).toBe(
				'SELECT "dbsp_integer_avg"("employees"."units") AS "mean" FROM "main"."employees"',
			);
			expect(query.dump().params).toStrictEqual([]);
			expect(await query.all()).toStrictEqual([{ mean: '2.5000000000000000' }]);
			expect({
				...database.prepare('SELECT dbsp_integer_avg(2, 3) AS v').get(),
			}).toStrictEqual({ v: '2:3' });
			database.exec(
				'CREATE VIEW hidden_mean AS SELECT dbsp_integer_avg(units) AS v FROM employees',
			);
			expect(() => database.prepare('SELECT v FROM hidden_mean')).toThrow(
				'unsafe use',
			);
		} finally {
			database.close();
		}
	},
);

test.each(
	borrowedIntegerReadModes.flatMap(
		(readBigInts) =>
			[
				[readBigInts, false],
				[readBigInts, true],
			] as const,
	),
)(
	'refuses a conflicting integer aggregate with readBigInts = %s and varargs = %s',
	(readBigInts, varargs) => {
		const database = new DatabaseSync(':memory:', { readBigInts });
		try {
			database.function(
				'dbsp_integer_sum',
				{ varargs },
				(_value) => 'borrowed',
			);
			expect(() => createSqliteAdapter(database)).toThrow(
				'already defines dbsp_integer_sum()',
			);
			expect({
				...database.prepare('SELECT dbsp_integer_sum(2) AS v').get(),
			}).toStrictEqual({ v: 'borrowed' });
			expect(
				database
					.prepare('PRAGMA function_list')
					.all()
					.some(({ name }) => name === 'dbsp_integer_avg'),
			).toBe(false);
		} finally {
			database.close();
		}
	},
);

test.each(['sum', 'avg', 'min', 'max'])(
	'preserves borrowed decimal %s and refuses before registration',
	(name) => {
		const database = new DatabaseSync(':memory:');
		try {
			const signature = `dbsp_decimal_${name}`;
			database.function(signature, { varargs: true }, () => 'borrowed');
			const functions = database.prepare('PRAGMA function_list');
			const before = functions.all();
			expect(() => createSqliteAdapter(database)).toThrow(
				`already defines ${signature}()`,
			);
			expect(functions.all()).toStrictEqual(before);
			expect({
				...database.prepare(`SELECT ${signature}('1.00') AS value`).get(),
			}).toStrictEqual({ value: 'borrowed' });
		} finally {
			database.close();
		}
	},
);

test('refuses implicit decimal relation key comparisons before preparing SQLite', async (test) => {
	const definition = schema({
		quotes: {
			amount: { type: 'decimal', dbType: 'numeric(5,2)', primaryKey: true },
		},
		entries: {
			amount: ref('quotes', {
				as: 'quote',
				references: ['amount'],
				type: 'decimal',
				dbType: 'numeric(5,2)',
			}),
		},
	});
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	for (const statement of generateDDL(definition.model))
		database.exec(statement);
	database.exec(
		"INSERT INTO quotes VALUES ('1.00'); INSERT INTO entries VALUES ('1.00')",
	);
	const orm = createOrm({
		schema: definition,
		adapter: createSqliteAdapter(database),
	});
	const prepare = vi.spyOn(database, 'prepare');
	await expect(
		orm.select('entries').where(exists('quote')).all(),
	).rejects.toThrow('Comparison or ordering of decimal column "amount"');
	expect(prepare).not.toHaveBeenCalled();
});

test('refuses a query that has the name of a table (#2316, #1469)', async (test) => {
	const database = openSqliteDatabase();
	test.onTestFinished(() => database.close());
	database.exec(`CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT);
		CREATE TABLE employees (id INTEGER PRIMARY KEY, "departmentId" INTEGER);
		INSERT INTO departments VALUES (1, 'Sales'), (2, 'HR');
		INSERT INTO employees VALUES (7, 1);`);
	const id = { type: 'integer', primaryKey: true } as const;
	const { model } = schema({
		departments: { id, name: 'text' },
		employees: {
			id,
			departmentId: ref('departments', { as: 'department', inverse: 'staff' }),
		},
	});
	const adapter = createSqliteAdapter(database);
	const orm = createOrm({ model, adapter });
	const refusal =
		/A query cannot be named 'departments': it is the name of table 'departments' of the schema\. Give the query another name\.$/;
	const bound = (name: string) =>
		`departments | where id = 2 | select id, name | bind ${name}
employees | select id, departmentId | bind staff_rows
staff_rows | select id, department.name`;
	const defined = (name: string) =>
		`with ${name} as (departments | where id = 2 | select id, name) departments | where some(staff, id = 7) | select name`;
	await expect(orm.nql`${nqlRaw(bound('departments'))}`.all()).rejects.toThrow(
		refusal,
	);
	await expect(
		orm.nql`${nqlRaw(defined('departments'))}`.all(),
	).rejects.toThrow(refusal);
	// The comparison is exact: the other case reads the right row.
	for (const name of ['otherDepartments', 'Departments'])
		expect(await orm.nql`${nqlRaw(bound(name))}`.all()).toStrictEqual([
			{ id: 7, 'department.name': 'Sales' },
		]);
	expect(
		await orm.nql`${nqlRaw(defined('otherDepartments'))}`.all(),
	).toStrictEqual([{ name: 'Sales' }]);

	const read = (from: string) =>
		({
			type: 'select',
			from,
			select: { type: 'fields', fields: ['id'] },
		}) as const;
	// Compiled without a model: only the adapter knows the tables.
	const query = read('employees');
	const cteQuery = (name: string) =>
		({
			kind: 'cteQuery',
			ctes: [{ kind: 'simpleCte', name, query }],
			query: read(name),
		}) as const;
	const write = {
		type: 'update',
		table: 'employees',
		set: { departmentId: 2 },
		returning: ['id'],
	} as const;
	for (const bundle of [
		(name: string) => ({ query, bindings: new Map([[name, query]]) }),
		(name: string) => ({ cteQuery: cteQuery(name) }),
		// A label that nothing reads leaves only the names of the program.
		(name: string) => issueValue({ query }, NQL_QUERY_NAMES, [name]),
	]) {
		const taken = bundle('departments');
		expect(() => adapter.compile(taken, { model })).toThrow(refusal);
		expect(() => adapter.validateNqlBundle?.(taken, { model })).toThrow(
			refusal,
		);
		expect(() => adapter.validateNqlBundle?.(taken)).not.toThrow();
		expect(() => adapter.compile(bundle('picked'), { model })).not.toThrow();
	}
	expect(() =>
		adapter.validateNqlBundle?.(
			{ query, mutationBindings: new Map([['departments', write]]) },
			{ model },
		),
	).toThrow(refusal);

	// What NQL emits for a text when its model does not have the table.
	const { model: lacking } = schema({
		employees: { id, departmentId: 'integer' },
	});
	const program = (text: string) => {
		const emitted = vi.spyOn(adapter, 'validateNqlBundle');
		try {
			createOrm({ model: lacking, adapter }).nql`${nqlRaw(text)}`.dump();
			return emitted.mock.calls[0]![0];
		} finally {
			emitted.mockRestore();
		}
	};
	const change =
		'update employees set departmentId = 2 where id = 7 | select id | bind';
	for (const text of [
		(n: string) => `employees | select id | bind ${n}`,
		(n: string) => `employees | select id | bind first | bind ${n}`,
		(n: string) =>
			`employees | select id | bind first | bind ${n}\nfirst | select id`,
		(n: string) => `with ${n} as (employees | select id) ${n} | select id`,
		(n: string) =>
			`employees | select id | bind picked\nemployees | select id | bind ${n}`,
		(n: string) => `${change} w\nemployees | select id | bind ${n}`,
		(n: string) => `employees | select id | bind picked\n${change} ${n}`,
	]) {
		expect(() =>
			adapter.validateNqlBundle?.(program(text('departments')), { model }),
		).toThrow(refusal);
		expect(() =>
			adapter.validateNqlBundle?.(program(text('others')), { model }),
		).not.toThrow();
		if (!text('').includes('update')) {
			expect(() =>
				adapter.compile(program(text('departments')), { model }),
			).toThrow(refusal);
			expect(() =>
				adapter.compile(program(text('others')), { model }),
			).not.toThrow();
		}
	}
	expect(() =>
		adapter.validateNqlBundle?.(
			{
				mutation: write,
				nqlProgramSequence: [
					{
						kind: 'mutation',
						bindName: 'departments',
						mutation: write,
						final: true,
					},
				],
			},
			{ model },
		),
	).toThrow(refusal);
	// Without a model, the checks of shape stay.
	expect(() =>
		adapter.validateNqlBundle?.({ query, returning: ['id'] }),
	).toThrow('NQL outside a read-only query');

	const ctes = [
		{ kind: 'simpleCte', name: 'departments', query: read('employees') },
	] as const;
	const source = {
		table: 'employees',
		columns: ['id'],
		select: read('departments'),
		ctes,
	};
	for (const run of [
		() =>
			adapter.compileCteQuery?.(
				{ kind: 'cteQuery', ctes, query: read('departments') },
				{ model },
			),
		() =>
			adapter.compileInsertSelect?.(
				{ type: 'insert_select', ...source },
				{ model },
			),
		() =>
			adapter.compileUpsertSelect?.(
				{
					type: 'upsert_select',
					...source,
					onConflict: { columns: ['id'] },
					action: { type: 'doNothing' },
				},
				{ model },
			),
	])
		expect(run).toThrow(refusal);
});
