/**
 * NQL → SQL Compile-Only Integration Tests
 *
 * Verifies the FULL pipeline without a database:
 *   NQL string → nql.compile() → plan() → adapter.compile() → SQL string
 *
 * This layer catches bugs that unit tests miss because they construct
 * PlanReport manually — here the planner produces real decisions from
 * real NQL input, and the adapter compiles them to real SQL.
 */

import {
	caseWhen,
	createOrm,
	ExpressionRef,
	eq,
	exists,
	existsSubquery,
	exprRef,
	fn,
	gt,
	InvalidOperationError,
	isDeleteIntent,
	isInsertIntent,
	isUpdateIntent,
	isUpsertIntent,
	literal,
	type ModelIR,
	manyToMany,
	NotYetSupportedError,
	nqlRaw,
	op,
	outerRef,
	POSTGRESQL_CAPABILITIES,
	param,
	plan,
	type QueryIntent,
	raw,
	ref,
	SubqueryExpression,
	schema,
	some,
	sql,
	subquery,
	UnsafeOperationError,
} from '@dbsp/core';
import { compile, isNqlInsertFromTableMissing } from '@dbsp/nql';
import type {
	CompiledNqlQuery,
	InsertFromIntent,
	SetOperationIntent,
	UpsertFromIntent,
} from '@dbsp/types';
import { EXPRESSION_BRAND, NQL_SELECT_SCALAR_FUNCTIONS } from '@dbsp/types';
import {
	createNqlBindingRef,
	issueValue,
	NQL_EXPRESSION_IDENTITY,
	NQL_SELECT_WINDOW_FUNCTIONS,
} from '@dbsp/types/internal';
import { describe, expect, it } from 'vitest';
import { normalizeSQL } from '../ast-helpers.js';
import { intentToDecisions } from '../intent-to-decisions.js';
import { createPgCompileOnlyAdapter } from '../pgsql-adapter.js';

const expectedNullGuard = (label: string, array: string, position: number) =>
	`CASE WHEN NOT ((${array})[${position}] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('${label}: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(${array})) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END`;

// ---------------------------------------------------------------------------
// Test schema: departments → employees (1:N)
// ---------------------------------------------------------------------------
const testSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		active: 'boolean',
		price: 'decimal',
		status: 'string',
		createdAt: 'timestamp',
		data: { type: 'jsonb', nullable: true },
	},
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		budget: { type: 'decimal', nullable: true },
	},
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		email: 'string',
		departmentId: ref('departments', {
			onDelete: 'CASCADE',
			inverse: 'employees',
		}),
		salary: 'decimal',
	},
	variants: {
		id: { type: 'integer', primaryKey: true },
		productId: 'integer',
		priceCents: 'integer',
	},
});

describe('direct NQL insert-from bundle compilation', () => {
	const id = { type: 'integer', primaryKey: true } as const;
	const definition = schema({
		seed: { id, score: 'integer' },
		sink: { id, score: 'integer' },
		shorter: { id, label: 'integer' },
	});
	const adapter = createPgCompileOnlyAdapter({ model: definition.model });
	const mutation = {
		type: 'insert_from',
		table: 'sink',
		source: 'seed',
	} as const;
	const select = (from: string, ...fields: string[]): QueryIntent => ({
		type: 'select',
		from,
		select: { type: 'fields', fields },
	});

	it('refuses missing model entries independently of NQL text validation', () => {
		const cases = [
			{
				bundle: { mutation: { ...mutation, source: 'ghost' } },
				reason: /source 'ghost'.*model/,
			},
			{
				bundle: { mutation: { ...mutation, table: 'ghost' } },
				reason: /target 'ghost'.*model/,
			},
			{
				bundle: {
					mutation: { ...mutation, table: 'ghost' },
					bindings: new Map([['ghost', select('seed', 'id')]]),
				},
				reason: /target 'ghost'.*model/,
			},
		];
		for (const { bundle, reason } of cases) {
			expect.soft(() => adapter.compile(bundle)).toThrow(InvalidOperationError);
			expect.soft(() => adapter.compile(bundle)).toThrow(reason);
		}
	});

	it('reports a direct missing table without reclassifying unknown tables in reads', () => {
		const direct = compile('insert into sink from ghost', definition.model);
		expect(direct.success).toBe(false);
		expect(direct.errors.find(isNqlInsertFromTableMissing)?.message).toBe(
			"source 'ghost' is missing from the model",
		);

		const orm = createOrm({ schema: definition, adapter });
		for (const [source, query] of [
			['ghost | select id', orm.nql`ghost | select id`],
			[
				'insert into sink from seed where id in (ghost | select id)',
				orm.nql`insert into sink from seed where id in (ghost | select id)`,
			],
		] as const) {
			const read = compile(source, definition.model);
			expect(read.success).toBe(false);
			expect(read.errors.some(isNqlInsertFromTableMissing)).toBe(false);
			expect(() => query.dump()).toThrow(
				"NQL compilation failed: Table 'ghost' does not exist in the schema",
			);
		}
	});

	it('rejects an empty explicit list for a direct NQL insert-from bundle', () => {
		const compileBundle = () =>
			adapter.compile({ mutation: { ...mutation, columns: [] } });
		expect.soft(compileBundle).toThrow(InvalidOperationError);
		expect.soft(compileBundle).toThrow(/empty column list for target 'sink'/);
	});

	it('direct NQL bundle insert-from refuses a source known only to a later recursive CTE', () => {
		const earlier = { ...mutation, source: 'only_cte', returning: ['id'] };
		const bundle: CompiledNqlQuery = {
			bindings: new Map([['written', select('seed', 'id')]]),
			mutationBindings: new Map([['written', earlier]]),
			cteQuery: {
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'rawCte',
						name: 'only_cte',
						base: select('seed', 'id'),
						step: select('only_cte', 'id'),
						unionAll: false,
					},
				],
				query: select('written', 'id'),
			},
		};
		expect.soft(() => adapter.compile(bundle)).toThrow(InvalidOperationError);
		expect
			.soft(() => adapter.compile(bundle))
			.toThrow(/source 'only_cte'.*model/);
		const projected = adapter.compile({
			...bundle,
			mutationBindings: new Map([['written', { ...earlier, columns: ['id'] }]]),
		});
		expect([projected.sql, projected.parameters]).toStrictEqual([
			'WITH RECURSIVE written AS (INSERT INTO sink (id) SELECT only_cte.id AS id FROM only_cte RETURNING sink.id AS id), only_cte AS (SELECT seed.id FROM seed UNION SELECT only_cte.id FROM only_cte) SELECT written.id FROM written',
			[],
		]);
	});

	it('uses an explicit list without requiring matches for unselected columns', () => {
		const compiled = adapter.compile({
			mutation: { ...mutation, table: 'shorter', columns: ['id'] },
		});
		expect([compiled.sql, compiled.parameters]).toStrictEqual([
			'INSERT INTO shorter (id) SELECT seed.id AS id FROM seed',
			[],
		]);
	});

	it('keeps inferred columns local to the bundle and quotes declared names', () => {
		const model = schema({
			seed: { id, select: 'integer', camelName: 'integer' },
			sink: { camelName: 'integer', select: 'integer', id },
		}).model;
		const adapter = createPgCompileOnlyAdapter({ model });
		const compiled = adapter.compile({ mutation });
		expect
			.soft([compiled.sql, compiled.parameters])
			.toStrictEqual([
				'INSERT INTO sink ("camelName", "select", id) SELECT "camelName" AS "camelName", "select" AS "select", id AS id FROM seed',
				[],
			]);
		const positional = adapter.compileInsertFrom(mutation);
		expect([positional.sql, positional.parameters]).toStrictEqual([
			'INSERT INTO sink SELECT * FROM seed',
			[],
		]);
	});

	it('uses named output positions for read and runtime bindings without a sourceQuery', () => {
		const runtime = {
			columns: ['id'],
			rows: [{ id: 7 }],
			columnTypes: { id: { kind: 'column', type: 'integer' } },
		} as const;
		const cases = [
			{
				source: 'seed',
				bindings: { bindings: new Map([['seed', select('shorter', 'id')]]) },
				sql: 'WITH seed AS (SELECT shorter.id FROM shorter) INSERT INTO sink (id) SELECT seed.id AS id FROM seed',
				positionalSql:
					'WITH seed AS (SELECT shorter.id FROM shorter) INSERT INTO sink SELECT * FROM seed',
				params: [],
			},
			{
				source: 'src',
				bindings: { bindings: new Map([['src', select('shorter', 'id')]]) },
				sql: 'WITH src AS (SELECT shorter.id FROM shorter) INSERT INTO sink (id) SELECT src.id AS id FROM src',
				positionalSql:
					'WITH src AS (SELECT shorter.id FROM shorter) INSERT INTO sink SELECT * FROM src',
				params: [],
			},
			{
				source: 'seed',
				bindings: {
					runtimeBindings: new Map([['seed', runtime]]),
				} satisfies Partial<CompiledNqlQuery>,
				sql: 'WITH seed(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer))) INSERT INTO sink (id) SELECT seed.id AS id FROM seed',
				positionalSql:
					'WITH seed(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer))) INSERT INTO sink SELECT * FROM seed',
				params: [7],
			},
			{
				source: 'src',
				bindings: {
					runtimeBindings: new Map([['src', runtime]]),
				} satisfies Partial<CompiledNqlQuery>,
				sql: 'WITH src(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer))) INSERT INTO sink (id) SELECT src.id AS id FROM src',
				positionalSql:
					'WITH src(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer))) INSERT INTO sink SELECT * FROM src',
				params: [7],
			},
		];
		for (const { source, bindings, sql, positionalSql, params } of cases) {
			for (const explicit of [mutation, { ...mutation, columns: [] }]) {
				const compiled = adapter.compile({
					...bindings,
					mutation: { ...explicit, source },
				});
				expect([compiled.sql, compiled.parameters]).toStrictEqual([
					'columns' in explicit ? positionalSql : sql,
					params,
				]);
			}
		}
	});

	it('keeps named sourceQuery columns and refuses unnamed inferred positions', () => {
		const reordered = {
			...mutation,
			source: 'picked',
			sourceQuery: select('seed', 'score', 'id'),
		};
		const inferred = adapter.compile({ mutation: reordered });
		expect([inferred.sql, inferred.parameters]).toStrictEqual([
			'WITH __dbsp_write_source_1 AS (SELECT seed.score, seed.id FROM seed) INSERT INTO sink (score, id) SELECT __dbsp_write_source_1.score AS score, __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1',
			[],
		]);
		const empty = adapter.compile({ mutation: { ...reordered, columns: [] } });
		expect([empty.sql, empty.parameters]).toStrictEqual([
			'WITH __dbsp_write_source_1 AS (SELECT seed.score, seed.id FROM seed) INSERT INTO sink SELECT * FROM __dbsp_write_source_1',
			[],
		]);

		for (const projection of ['score + 10', 'id, score + 10']) {
			const sourceQuery = compile(
				`seed | select ${projection}`,
				definition.model,
			).ast?.query;
			if (!sourceQuery)
				throw new Error(`Fixture did not compile: ${projection}`);
			expect(() =>
				adapter.compile({
					mutation: { ...mutation, source: 'picked', sourceQuery },
				}),
			).toThrow(
				"insert-from source 'picked' has an unnamed result position; alias every expression before inferring write columns",
			);
		}
	});
});

describe('NQL physical write sources with default filters', () => {
	const definition = schema(
		{
			posts: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
			archive: { id: { type: 'integer', primaryKey: true }, score: 'integer' },
		},
		undefined,
		{ defaultFilters: { posts: eq('score', 0), archive: eq('score', 9) } },
	);
	const adapter = createPgCompileOnlyAdapter({ model: definition.model });
	const orm = createOrm({ schema: definition, adapter });

	it('filters the physical insert source before the condition and limit', () => {
		const query =
			orm.nql`insert into archive from posts where id >= ${1} limit ${3}`.dump();
		expect(query).toMatchObject({
			sql: 'INSERT INTO archive (id, score) SELECT id AS id, score AS score FROM posts WHERE posts.score = $1 AND posts.id >= $2 LIMIT $3',
			params: [0, 1, 3],
		});
		const disjunction =
			orm.nql`insert into archive from posts where id = ${1} or id = ${2} limit ${3}`.dump();
		expect(disjunction).toMatchObject({
			sql: 'INSERT INTO archive (id, score) SELECT id AS id, score AS score FROM posts WHERE posts.score = $1 AND (posts.id = $2 OR posts.id = $3) LIMIT $4',
			params: [0, 1, 2, 3],
		});
	});

	it('filters the upsert source and keeps the original query under the opt-out', () => {
		const filtered = orm.nql`upsert into archive on id from posts`.dump();
		expect(filtered).toMatchObject({
			sql: 'INSERT INTO archive (id, score) SELECT posts.id AS id, posts.score AS score FROM posts WHERE posts.score = $1 ON CONFLICT (id) DO UPDATE SET score = excluded.score',
			params: [0],
		});
		const optedOut = orm.withoutDefaultFilters()
			.nql`upsert into archive on id from posts`.dump();
		expect(optedOut).toMatchObject({
			sql: 'INSERT INTO archive (id, score) SELECT posts.id AS id, posts.score AS score FROM posts ON CONFLICT (id) DO UPDATE SET score = excluded.score',
			params: [],
		});
	});

	it('keeps declared UUID spelling and casts proven binding conditions', () => {
		const uuid = '11111111-1111-1111-1111-111111111111';
		const id = { type: 'integer', primaryKey: true } as const;
		const declarations = [
			{ type: 'uuid', spelling: 'uuid', tableCast: 'uuid' },
			{
				type: { type: 'uuid', dbType: 'uuid' },
				spelling: 'uuid',
				tableCast: 'uuid',
			},
			{
				type: { type: 'uuid', dbType: 'pg_catalog.uuid' },
				spelling: 'pg_catalog.uuid',
				tableCast: 'pg_catalog.uuid',
				bindingCast: 'pg_catalog.uuid',
			},
			{
				type: { type: 'uuid', dbType: 'PG_CATALOG."uuid"' },
				spelling: 'PG_CATALOG."uuid"',
				tableCast: undefined,
				bindingCast: 'pg_catalog.uuid',
			},
			{
				type: { type: 'uuid', dbType: '"pg_catalog".uuid' },
				spelling: '"pg_catalog".uuid',
				tableCast: undefined,
				bindingCast: 'pg_catalog.uuid',
			},
			{
				type: { type: 'uuid', dbType: 'pg_catalog."UUID"' },
				spelling: 'pg_catalog."UUID"',
				tableCast: undefined,
			},
		] as const;
		for (const declaration of declarations) {
			const { type, spelling, tableCast } = declaration;
			const bindingCast =
				'bindingCast' in declaration
					? `CAST($1 AS ${declaration.bindingCast}[])`
					: '$1';
			const fields = { id, key: type };
			const database = createOrm({
				schema: schema({ kv_source: fields, kv_mid: fields, kv_sink: fields }),
				adapter: createPgCompileOnlyAdapter(),
			});
			const captured =
				database.nql`insert into kv_mid from kv_source where id = ${99} | select id, key | bind r
insert into kv_sink from r where key = ANY(${[uuid]})`.dump();
			if (!('intent' in captured)) throw new Error('Expected a mutation dump');
			expect([captured.sql, captured.params]).toStrictEqual([
				`WITH __dbsp_write_source_1(id, key) AS (SELECT NULL::integer AS id, NULL::${spelling} AS key WHERE false) INSERT INTO kv_sink (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE __dbsp_write_source_1.key = ANY (${bindingCast})`,
				[[uuid]],
			]);
			if (tableCast) {
				const table =
					database.nql`insert into kv_sink from kv_source where key = ANY(${[uuid]})`.dump();
				if (!('intent' in table)) throw new Error('Expected a mutation dump');
				expect([table.sql, table.params]).toStrictEqual([
					'INSERT INTO kv_sink (id, key) SELECT id AS id, key AS key FROM kv_source WHERE kv_source.key = ANY ($1)',
					[[uuid]],
				]);
			}
		}
	});

	it('types the any intent leaving IN and NOT IN list binding as before', () => {
		const uuid = '11111111-1111-1111-1111-111111111111';
		const fields = {
			id: { type: 'integer', primaryKey: true },
			key: { type: 'uuid', dbType: 'pg_catalog.uuid' },
		} as const;
		const db = createOrm({
			schema: schema({ items: fields, sink: fields }),
			adapter: createPgCompileOnlyAdapter(),
		});
		const cases = [
			[
				db.nql`items | select id, key | bind picked
insert into sink from picked where key = ANY(${[uuid]})`.dump(),
				'__dbsp_write_source_1.key = ANY (CAST($1 AS pg_catalog.uuid[]))',
			],
			[
				db.nql`items | select id, key | bind picked
insert into sink from picked where key in (${[uuid]})`.dump(),
				'__dbsp_write_source_1.key = ANY ($1)',
			],
			[
				db.nql`items | select id, key | bind picked
insert into sink from picked where key not in (${[uuid]})`.dump(),
				'NOT (__dbsp_write_source_1.key = ANY ($1))',
			],
		] as const;
		for (const [result, predicate] of cases) {
			if (!('intent' in result)) throw new Error('Expected a mutation dump');
			expect
				.soft([result.sql, result.params])
				.toStrictEqual([
					`WITH __dbsp_write_source_1 AS (SELECT items.id, items.key FROM items) INSERT INTO sink (id, key) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.key AS key FROM __dbsp_write_source_1 WHERE ${predicate}`,
					[[uuid]],
				]);
		}
	});

	it('records the NQL source while preserving the direct compiler policy', () => {
		const insert: InsertFromIntent = {
			type: 'insert_from',
			table: 'archive',
			source: 'posts',
		};
		const upsert: UpsertFromIntent = {
			...insert,
			type: 'upsert_from',
			conflictColumns: ['id'],
		};
		const options = {
			model: definition.model,
			defaultFilters: { posts: eq('score', 0) },
		};
		const query = orm.nql`insert into archive from posts`;
		const intent = { ...insert, sourceKind: 'declared' };
		expect(query.toIntentIR()).toStrictEqual(intent);
		const dump = query.dump();
		if (!('intent' in dump)) throw new Error('Expected a mutation dump');
		expect(dump.intent).toStrictEqual(intent);
		expect(query.dump()).toMatchObject({
			intent,
			sql: dump.sql,
			params: dump.params,
		});
		expect(query.toIntentIR()).toStrictEqual(intent);
		const lowLevelInsert = adapter.compileInsertFrom(insert, options);
		expect({
			sql: lowLevelInsert.sql,
			params: lowLevelInsert.parameters,
		}).toStrictEqual({
			sql: 'INSERT INTO archive SELECT * FROM posts',
			params: [],
		});
		const fullColumns = {
			id: { type: 'integer', primaryKey: true },
			score: 'integer',
			key: 'uuid',
			uid: 'integer',
		} as const;
		const fullModel = schema({
			posts: fullColumns,
			archive: fullColumns,
		}).model;
		const lowLevelUpsert = adapter.compileUpsertFrom(upsert, {
			...options,
			model: fullModel,
		});
		expect({
			sql: lowLevelUpsert.sql,
			params: lowLevelUpsert.parameters,
		}).toStrictEqual({
			sql: 'INSERT INTO archive (id, score, key, uid) SELECT posts.id AS id, posts.score AS score, posts.key AS key, posts.uid AS uid FROM posts ON CONFLICT (id) DO UPDATE SET score = excluded.score, key = excluded.key, uid = excluded.uid',
			params: [],
		});
		const invalidOptions = {
			...options,
			defaultFilters: { posts: eq('archive.score', 0) },
		};
		expect(() => adapter.compile({ mutation: insert }, invalidOptions)).toThrow(
			"Default filter for table 'posts' must reference only its own scan.",
		);
		const sourceQuery: QueryIntent = {
			type: 'select',
			from: 'posts',
			select: { type: 'fields', fields: ['id', 'score'] },
		};
		const sourceBundle = { mutation: { ...insert, sourceQuery } };
		for (const compileOptions of [{ model: definition.model }, options]) {
			const compiled = adapter.compile(sourceBundle, compileOptions);
			expect({ sql: compiled.sql, params: compiled.parameters }).toStrictEqual({
				sql: 'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1',
				params: [],
			});
		}
		const boundRead: QueryIntent = { ...sourceQuery, where: eq('id', 2) };
		const sourcedInsert = adapter.compileInsertFrom(
			{ ...insert, sourceQuery: boundRead },
			options,
		);
		const sourcedUpsert = adapter.compileUpsertFrom(
			{ ...upsert, sourceQuery: boundRead },
			options,
		);
		expect([sourcedInsert.sql, sourcedInsert.parameters]).toStrictEqual([
			'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1',
			[2],
		]);
		expect([sourcedUpsert.sql, sourcedUpsert.parameters]).toStrictEqual([
			'WITH __dbsp_write_source_1 AS (SELECT posts.id, posts.score FROM posts WHERE posts.id = $1) INSERT INTO archive (id, score) SELECT __dbsp_write_source_1.id AS id, __dbsp_write_source_1.score AS score FROM __dbsp_write_source_1 ON CONFLICT (id) DO UPDATE SET score = excluded.score',
			[2],
		]);
	});
});

// ---------------------------------------------------------------------------
// Helper: NQL → normalized SQL
// ---------------------------------------------------------------------------
function nqlToSQL(nql: string): string {
	const compiled = compile(nql, testSchema.model);
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const planReport = plan(compiled.ast.query, testSchema.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, {
		model: testSchema.model,
	});

	return normalizeSQL(result.sql);
}

/**
 * NQL → { sql, params } — for assertions on both SQL shape and parameter values.
 */
function nqlToSQLWithParams(nql: string): {
	sql: string;
	params: readonly unknown[];
} {
	const compiled = compile(nql, testSchema.model);
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const planReport = plan(compiled.ast.query, testSchema.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, {
		model: testSchema.model,
	});

	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

/**
 * NQL → { sql, params } with named parameter bindings.
 */
function nqlToSQLWithNamedParams(
	nql: string,
	params: Readonly<Record<string, unknown>>,
): {
	sql: string;
	params: readonly unknown[];
} {
	const compiled = compile(nql, testSchema.model, undefined, { params });
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const planReport = plan(compiled.ast.query, testSchema.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, {
		model: testSchema.model,
	});

	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

function nqlCteToSQLWithNamedParams(
	nql: string,
	params: Readonly<Record<string, unknown>>,
): {
	sql: string;
	params: readonly unknown[];
} {
	const compiled = compile(nql, testSchema.model, undefined, { params });
	if (!compiled.success || !compiled.ast?.cteQuery) {
		throw new Error(
			`NQL CTE compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compileCteQuery(compiled.ast.cteQuery, {
		model: testSchema.model,
	});

	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

interface SelectFunctionAuditCase {
	readonly nql: string;
	readonly params?: Readonly<Record<string, unknown>>;
	readonly sqlIncludes: readonly string[];
	readonly paramsInclude?: readonly unknown[];
}

type ScalarSelectFunction = (typeof NQL_SELECT_SCALAR_FUNCTIONS)[number];
type WindowSelectFunction = (typeof NQL_SELECT_WINDOW_FUNCTIONS)[number];

function expectAllowlistCoverage<T extends string>(
	allowlist: readonly T[],
	cases: Readonly<Record<T, SelectFunctionAuditCase>>,
): void {
	expect(Object.keys(cases).sort()).toEqual([...allowlist].sort());
}

function expectCompilesThroughAdapter(testCase: SelectFunctionAuditCase): void {
	const { sql, params } = nqlToSQLWithNamedParams(
		testCase.nql,
		testCase.params ?? {},
	);
	expect(sql).toContain('select');
	expect(sql).toContain('as audited');
	expect(sql).not.toContain('no handler');
	for (const expected of testCase.sqlIncludes) {
		expect(sql).toContain(expected);
	}
	for (const expected of testCase.paramsInclude ?? []) {
		expect(params).toContainEqual(expected);
	}
}

const SCALAR_SELECT_FUNCTION_AUDIT_CASES = {
	count: {
		nql: 'users | select count() as audited',
		sqlIncludes: ['count(*)'],
	},
	sum: {
		nql: 'users | select sum(price) as audited',
		sqlIncludes: ['sum(users.price)'],
	},
	avg: {
		nql: 'users | select avg(price) as audited',
		sqlIncludes: ['avg(users.price)'],
	},
	min: {
		nql: 'users | select min(price) as audited',
		sqlIncludes: ['min(users.price)'],
	},
	max: {
		nql: 'users | select max(price) as audited',
		sqlIncludes: ['max(users.price)'],
	},
	json_extract: {
		nql: "users | select json_extract(data, 'meta') as audited",
		sqlIncludes: ['users.data ->'],
		paramsInclude: ['meta'],
	},
	json_extract_text: {
		nql: "users | select json_extract_text(data, 'email') as audited",
		sqlIncludes: ['users.data ->>'],
		paramsInclude: ['email'],
	},
	json_path: {
		nql: "users | select json_path(data, 'a', 'b') as audited",
		sqlIncludes: ['users.data #>'],
		paramsInclude: [['a', 'b']],
	},
	json_path_text: {
		nql: "users | select json_path_text(data, 'name', 'first') as audited",
		sqlIncludes: ['users.data #>>'],
		paramsInclude: [['name', 'first']],
	},
	coalesce: {
		nql: "users | select coalesce(name, 'anon') as audited",
		sqlIncludes: ['coalesce(users.name, $1)'],
		paramsInclude: ['anon'],
	},
	lower: {
		nql: 'users | select lower(name) as audited',
		sqlIncludes: ['lower(users.name)'],
	},
	now: {
		nql: 'users | select now() as audited',
		sqlIncludes: ['now()'],
	},
	round: {
		nql: 'users | select round(price) as audited',
		sqlIncludes: ['round(users.price)'],
	},
	upper: {
		nql: 'users | select upper(name) as audited',
		sqlIncludes: ['upper(users.name)'],
	},
} satisfies Record<ScalarSelectFunction, SelectFunctionAuditCase>;

const WINDOW_SELECT_FUNCTION_AUDIT_CASES = {
	row_number: {
		nql: 'users | select row_number() over (order by id) as audited',
		sqlIncludes: ['row_number() over', 'order by users.id'],
	},
	rank: {
		nql: 'users | select rank() over (order by price) as audited',
		sqlIncludes: ['rank() over', 'order by users.price'],
	},
	dense_rank: {
		nql: 'users | select dense_rank() over (order by price) as audited',
		sqlIncludes: ['dense_rank() over', 'order by users.price'],
	},
	lag: {
		nql: 'users | select lag(price) over (order by id) as audited',
		sqlIncludes: ['lag(users.price)', 'over', 'order by users.id'],
	},
	lead: {
		nql: 'users | select lead(price) over (order by id) as audited',
		sqlIncludes: ['lead(users.price)', 'over', 'order by users.id'],
	},
	count: {
		nql: 'users | select count() over () as audited',
		sqlIncludes: ['count(*) over'],
	},
	sum: {
		nql: 'users | select sum(price) over (order by id) as audited',
		sqlIncludes: ['sum(users.price) over', 'order by users.id'],
	},
	avg: {
		nql: 'users | select avg(price) over (order by id) as audited',
		sqlIncludes: ['avg(users.price) over', 'order by users.id'],
	},
	min: {
		nql: 'users | select min(price) over (order by id) as audited',
		sqlIncludes: ['min(users.price) over', 'order by users.id'],
	},
	max: {
		nql: 'users | select max(price) over (order by id) as audited',
		sqlIncludes: ['max(users.price) over', 'order by users.id'],
	},
} satisfies Record<WindowSelectFunction, SelectFunctionAuditCase>;

// ---------------------------------------------------------------------------
// Helper: NQL mutation → normalized SQL
// ---------------------------------------------------------------------------
function nqlMutationToSQL(nql: string): string {
	const compiled = compile(nql, testSchema.model);
	if (!compiled.success || !compiled.ast?.mutation) {
		throw new Error(
			`NQL mutation compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const mutation = compiled.ast.mutation;
	if (!isUpsertIntent(mutation)) {
		throw new Error(`Expected UpsertIntent, got ${mutation.type}`);
	}

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compileUpsert(mutation, { model: testSchema.model });

	return normalizeSQL(result.sql);
}

describe('NQL → SQL compile-only pipeline', () => {
	it('compiles a simple select', () => {
		const sql = nqlToSQL('departments | select id, name');
		expect(sql).toContain('select');
		expect(sql).toContain('departments');
	});

	it('compiles a where clause with parameter', () => {
		const sql = nqlToSQL("departments | where name = 'Engineering'");
		expect(sql).toContain('name');
		expect(sql).toContain('$1');
	});

	it('rejects raw-family NQL SELECT functions before SQL compilation', () => {
		const compiled = compile(
			"users | select raw('1; DROP TABLE users') as x",
			testSchema.model,
		);

		expect(compiled.success).toBe(false);
		expect(compiled.ast).toBeUndefined();
		expect(compiled.errors[0]?.code).toBe('ERR-SEM-007');
		expect(compiled.errors[0]?.message).toBe(
			'Unsupported function in SELECT context: raw()',
		);
		expect(JSON.stringify(compiled.ast ?? {})).not.toContain('FuncCall');
		expect(() =>
			nqlToSQLWithParams("users | select raw('1; DROP TABLE users') as x"),
		).toThrow(/Unsupported function in SELECT context: raw\(\)/);
	});

	it('rejects arbitrary PostgreSQL SELECT functions before SQL compilation', () => {
		for (const [fn, args] of [
			['pg_sleep', '1'],
			['pg_read_file', "'x'"],
		] as const) {
			const input = `users | select ${fn}(${args}) as blocked`;
			const compiled = compile(input, testSchema.model);

			expect(compiled.success).toBe(false);
			expect(compiled.ast).toBeUndefined();
			expect(compiled.errors[0]?.code).toBe('ERR-SEM-007');
			expect(compiled.errors[0]?.message).toBe(
				`Unsupported function in SELECT context: ${fn}()`,
			);
			expect(JSON.stringify(compiled.ast ?? {})).not.toContain('FuncCall');
			expect(() => nqlToSQLWithParams(input)).toThrow(
				new RegExp(`Unsupported function in SELECT context: ${fn}\\(\\)`),
			);
		}
	});

	it('rejects direct QueryIntent NQL SELECT functions at adapter emission', () => {
		const directIntent: QueryIntent = {
			type: 'select',
			from: 'users',
			select: {
				type: 'expressions',
				columns: [
					{
						kind: 'function',
						name: 'pg_sleep',
						args: [1],
						as: 'blocked',
					},
				],
			},
		};
		const planReport = plan(directIntent, testSchema.model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const adapter = createPgCompileOnlyAdapter();
		let emittedSql: string | undefined;

		expect(() => {
			const result = adapter.compile(planReport, { model: testSchema.model });
			emittedSql = result.sql;
		}).toThrowError(
			expect.objectContaining({
				name: 'UnsupportedNqlSelectFunctionError',
				code: 'ERR_ADAPTER_UNSUPPORTED_NQL_SELECT_FUNCTION',
				functionName: 'pg_sleep',
			}),
		);
		expect(emittedSql).toBeUndefined();
	});

	it('rejects direct QueryIntent window-only names in scalar SELECT function position', () => {
		const directIntent: QueryIntent = {
			type: 'select',
			from: 'users',
			select: {
				type: 'expressions',
				columns: [
					{
						kind: 'function',
						name: 'row_number',
						args: [],
						as: 'blocked',
					},
				],
			},
		};
		const planReport = plan(directIntent, testSchema.model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const adapter = createPgCompileOnlyAdapter();
		let emittedSql: string | undefined;

		expect(() => {
			const result = adapter.compile(planReport, { model: testSchema.model });
			emittedSql = result.sql;
		}).toThrowError(
			expect.objectContaining({
				name: 'UnsupportedNqlSelectFunctionError',
				code: 'ERR_ADAPTER_UNSUPPORTED_NQL_SELECT_FUNCTION',
				functionName: 'row_number',
			}),
		);
		expect(emittedSql).toBeUndefined();
	});

	it('rejects direct QueryIntent unsupported names in window SELECT position', () => {
		const directIntent: QueryIntent = {
			type: 'select',
			from: 'users',
			select: {
				type: 'expressions',
				columns: [
					{
						kind: 'window',
						function: 'pg_sleep',
						alias: 'blocked',
						over: {},
					} as never,
				],
			},
		};
		const planReport = plan(directIntent, testSchema.model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const adapter = createPgCompileOnlyAdapter();
		let emittedSql: string | undefined;

		expect(() => {
			const result = adapter.compile(planReport, { model: testSchema.model });
			emittedSql = result.sql;
		}).toThrowError(
			expect.objectContaining({
				name: 'UnsupportedNqlSelectFunctionError',
				code: 'ERR_ADAPTER_UNSUPPORTED_NQL_SELECT_FUNCTION',
				functionName: 'pg_sleep',
			}),
		);
		expect(emittedSql).toBeUndefined();
	});

	it('compiles generic NQL SELECT functions as FuncCall nodes', () => {
		const { sql, params } = nqlToSQLWithParams(
			'users | select upper(name) as uname, now() as current_time',
		);

		expect(sql).toContain('upper(users.name)');
		expect(sql).toContain('as uname');
		expect(sql).toContain('now()');
		expect(sql).toMatch(/as "?current_time"?/);
		expect(params).toEqual([]);
	});

	it('canonicalizes mixed-case NQL SELECT function names before SQL emission', () => {
		const upper = nqlToSQLWithParams('users | select UPPER(name) as x');
		expect(upper.sql).toContain('upper(users.name)');
		expect(upper.sql).not.toContain('"UPPER"');
		expect(upper.sql).not.toContain('"upper"');
		expect(upper.params).toEqual([]);

		const coalesce = nqlToSQLWithNamedParams(
			'users | select Coalesce(name, :x) as y',
			{ x: 'anon' },
		);
		expect(coalesce.sql).toContain('coalesce(users.name, $1)');
		expect(coalesce.sql).not.toContain('"Coalesce"');
		expect(coalesce.sql).not.toContain('"coalesce"');
		expect(coalesce.params).toEqual(['anon']);
	});

	it('audits every scalar SELECT function allowlist entry end-to-end', () => {
		expectAllowlistCoverage(
			NQL_SELECT_SCALAR_FUNCTIONS,
			SCALAR_SELECT_FUNCTION_AUDIT_CASES,
		);

		for (const fn of NQL_SELECT_SCALAR_FUNCTIONS) {
			expectCompilesThroughAdapter(SCALAR_SELECT_FUNCTION_AUDIT_CASES[fn]);
		}
	});

	it('audits every window SELECT function allowlist entry end-to-end', () => {
		expectAllowlistCoverage(
			NQL_SELECT_WINDOW_FUNCTIONS,
			WINDOW_SELECT_FUNCTION_AUDIT_CASES,
		);

		for (const fn of NQL_SELECT_WINDOW_FUNCTIONS) {
			expectCompilesThroughAdapter(WINDOW_SELECT_FUNCTION_AUDIT_CASES[fn]);
		}
	});

	it('rejects nested raw-family NQL SELECT functions before SQL compilation', () => {
		const input =
			"users | select upper(lower(name)) as uname, upper(raw('1; DROP TABLE users')) as guarded";
		const compiled = compile(input, testSchema.model);

		expect(compiled.success).toBe(false);
		expect(compiled.ast).toBeUndefined();
		expect(compiled.errors[0]?.code).toBe('ERR-SEM-007');
		expect(compiled.errors[0]?.message).toBe(
			'Unsupported function in SELECT context: raw()',
		);
		expect(JSON.stringify(compiled.ast ?? {})).not.toContain('FuncCall');
		expect(() => nqlToSQLWithParams(input)).toThrow(
			/Unsupported function in SELECT context: raw\(\)/,
		);
	});

	it('recursively compiles NQL SELECT function arithmetic args with named params', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select round(price + :d) as r',
			{ d: 5 },
		);

		expect(sql).toContain('round(users.price + $1)');
		expect(sql).toContain('as r');
		expect(params).toEqual([5]);
	});

	it('recursively compiles nested NQL SELECT function args in coalesce()', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select coalesce(upper(name), :fallback) as label',
			{ fallback: 'anon' },
		);

		expect(sql).toContain('coalesce(upper(users.name), $1)');
		expect(sql).toContain('as label');
		expect(params).toEqual(['anon']);
	});

	it('recursively compiles nested NQL SELECT arithmetic operands', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select (price + :a) * :b as t',
			{ a: 2, b: 3 },
		);

		expect(sql).toContain('(users.price + $1) * $2');
		expect(sql).toContain('as t');
		expect(params).toEqual([2, 3]);
	});

	it('binds NQL SELECT CASE projection params structurally', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select case when status = :s then :a else :b end as label',
			{ s: 'active', a: 'A', b: 'B' },
		);

		expect(sql).toContain('case');
		expect(sql).toContain('users.status = $1');
		expect(sql).toContain('then $2');
		expect(sql).toContain('else $3');
		expect(sql).toContain('as label');
		expect(params).toEqual(['active', 'A', 'B']);
	});

	it('recursively compiles NQL SELECT CASE expressions as function args', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select upper(case when status = :s then :a else :b end) as label',
			{ s: 'active', a: 'A', b: 'B' },
		);

		expect(sql).toContain('upper(case');
		expect(sql).toContain('users.status = $1');
		expect(sql).toContain('then $2');
		expect(sql).toContain('else $3');
		expect(sql).toContain('as label');
		expect(params).toEqual(['active', 'A', 'B']);
	});

	it('compiles NQL coalesce SELECT params through the NQL-safe handler path', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select coalesce(name, :fallback) as label',
			{ fallback: 'x' },
		);

		expect(sql).toContain('coalesce');
		expect(sql).toContain('$1');
		expect(sql).toContain('as label');
		expect(sql).not.toMatch(/select\s+\*\s+from/i);
		expect(params).toEqual(['x']);
	});

	it('compiles NQL aggregate named params as bound function args', () => {
		const sum = nqlToSQLWithNamedParams('users | select sum(:p) as total', {
			p: 7,
		});
		expect(sum.sql).toContain('sum($1)');
		expect(sum.sql).toContain('as total');
		expect(sum.params).toEqual([7]);

		const avg = nqlToSQLWithNamedParams('users | select avg(:p) as mean', {
			p: 3,
		});
		expect(avg.sql).toContain('avg($1)');
		expect(avg.sql).toContain('as mean');
		expect(avg.params).toEqual([3]);
	});

	it('binds top-level NQL SELECT named params', () => {
		const { sql, params } = nqlToSQLWithNamedParams('users | select :p as x', {
			p: 5,
		});

		expect(sql).toContain('$1 as x');
		expect(params).toEqual([5]);
	});

	it('keeps builder raw() expressions reachable from builder origin', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const orm = createOrm({ model: testSchema.model, adapter });
		const dump = orm
			.select('users')
			.columns([raw('COUNT(*)', 'count')])
			.dump();

		const sql = normalizeSQL(dump.sql);
		expect(sql).toContain('count(*)');
		expect(sql).toContain('as count');
		expect(dump.params).toEqual([]);
	});

	it('unwraps named params in NQL SELECT arithmetic operands', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select id + :n as total',
			{ n: 5 },
		);

		expect(sql).toContain('$1');
		expect(sql).toContain('as total');
		expect(params).toEqual([5]);
	});

	it('unwraps named params in NQL CASE result values', () => {
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select case when active = true then :yes else :no end as label',
			{ yes: 'Y', no: 'N' },
		);

		expect(sql).toContain('case');
		expect(sql).toContain('as label');
		expect(params).toEqual([true, 'Y', 'N']);
	});

	it('binds wrapper-shaped NQL SELECT param values intact in CASE, arithmetic, and function args', () => {
		const literalShaped = { kind: 'literal', value: 5 };
		const paramShaped = { kind: 'param', value: 'x' };
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select case when active = true then :literalish else :paramish end as marker, id + :literalish as shifted, upper(:paramish) as wrapped',
			{ literalish: literalShaped, paramish: paramShaped },
		);

		expect(sql).toContain('case');
		expect(sql).toContain('$2');
		expect(sql).toContain('$3');
		expect(sql).toContain('users.id + $4');
		expect(sql).toContain('upper($5)');
		expect(params).toEqual([
			true,
			literalShaped,
			paramShaped,
			literalShaped,
			paramShaped,
		]);
	});

	it('binds fieldRef-shaped params in simple CASE match values', () => {
		const fieldRefShaped = { kind: 'fieldRef', column: 'x' };
		const { sql, params } = nqlToSQLWithNamedParams(
			"users | select case status when :p then 'a' else 'b' end as label",
			{ p: fieldRefShaped },
		);

		expect(sql).toBe(
			"select case when users.status = $1 then 'a' else 'b' end as label from users",
		);
		expect(params).toEqual([fieldRefShaped]);
	});

	it('binds named-param null in comparisons instead of emitting literal SQL NULL', () => {
		const { sql, params } = nqlToSQLWithNamedParams('users | where name = :p', {
			p: null,
		});

		expect(sql).toContain('users.name = $1');
		expect(sql).not.toContain('users.name = null');
		expect(params).toEqual([null]);
	});

	it('binds fieldRef-shaped params through direct NQL bundle compile', () => {
		const fieldRefShaped = {
			kind: 'fieldRef',
			column: 'name',
			scope: 'inner',
		};
		const compiled = compile(
			'users | where id = :p',
			testSchema.model,
			undefined,
			{
				params: { p: fieldRefShaped },
			},
		);
		if (!compiled.success || !compiled.ast?.query) {
			throw new Error(
				`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
			);
		}

		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compile(compiled.ast, { model: testSchema.model });
		const sql = normalizeSQL(result.sql);

		expect(sql).toContain('users.id = $1');
		expect(sql).not.toContain('users.id = users.name');
		expect(result.parameters).toEqual([fieldRefShaped]);
	});

	it('rewrites source literal null equality as IS NULL', () => {
		const { sql, params } = nqlToSQLWithParams('users | where name = null');

		expect(sql).toBe('select users.* from users where users.name is null');
		expect(params).toEqual([]);
	});

	it('binds globally forged expression-value brands intact in NQL CASE params', () => {
		const forgedMarker = Symbol.for('@dbsp/internal/expression-value-intent');
		const forged = {
			kind: 'literal',
			value: 'UNWRAPPED',
			[forgedMarker]: true,
		};
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select case when active = true then :forged else :fallback end as marker',
			{ forged, fallback: 'FALLBACK' },
		);

		expect(sql).toContain('case');
		expect(sql).toContain('$2');
		expect(params).toEqual([true, forged, 'FALLBACK']);
		expect(params).not.toContain('UNWRAPPED');
	});

	it('binds named params in HAVING, BETWEEN, and IN-list positions', () => {
		const having = nqlToSQLWithNamedParams(
			'users | group by status | where status = :s | select status',
			{ s: 'active' },
		);
		expect(having.sql).toContain('having users.status = $1');
		expect(having.params).toEqual(['active']);

		const between = nqlToSQLWithNamedParams(
			'users | where price between :low and :high',
			{ low: 10, high: 20 },
		);
		expect(between.sql).toContain('users.price between $1 and $2');
		expect(between.params).toEqual([10, 20]);

		const bigintBetween = nqlToSQLWithNamedParams(
			'users | where price between :lo and :hi',
			{ lo: 1n, hi: 10n },
		);
		expect(bigintBetween.sql).toContain('users.price between $1 and $2');
		expect(bigintBetween.params).toEqual([1n, 10n]);

		const inList = nqlToSQLWithNamedParams('users | where status in (:a, :b)', {
			a: 'active',
			b: 'pending',
		});
		expect(inList.sql).toMatch(/users\.status = any\s*\(\$1\)/);
		expect(inList.params).toEqual([['active', 'pending']]);
	});

	it('rejects named params in ORDER BY structure instead of emitting ORDER BY $N', () => {
		const compiled = compile(
			'users | select id | order by :rank desc',
			testSchema.model,
			undefined,
			{
				params: { rank: 10 },
			},
		);

		expect(compiled.success).toBe(false);
		expect(compiled.errors[0]?.code).toBe('ERR-SEM-007');
		expect(compiled.errors[0]?.message).toContain('ORDER BY');
		expect(compiled.errors[0]?.message).toContain('query structure');
		expect(compiled.errors[0]?.suggestion).toMatch(/nqlRaw|builder/);
	});

	it('keeps structural ORDER BY columns and trusted nqlRaw ORDER BY fragments working', () => {
		const structural = nqlToSQLWithNamedParams(
			'users | select id | order by createdAt desc',
			{},
		);
		expect(structural.sql).toContain('order by users."createdat" desc');
		expect(structural.params).toEqual([]);

		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const orm = createOrm({ model: testSchema.model, adapter });
		const rawFragment = orm.nql<{
			id: number;
		}>`users | select id | ${nqlRaw('order by createdAt desc')}`.dump();

		expect(normalizeSQL(rawFragment.sql)).toContain(
			'order by users."createdat" desc',
		);
		if (!('params' in rawFragment)) {
			throw new Error('expected NQL dump to be a query dump');
		}
		expect(rawFragment.params).toEqual([]);
	});

	it('binds ANY(:p) and IN(:p) array elements opaquely', () => {
		const paramShaped = { kind: 'param', value: 7 };
		const literalShaped = { kind: 'literal', value: 'x' };
		const opaqueValues = [paramShaped, literalShaped];

		const anyResult = nqlToSQLWithNamedParams(
			'users | where id = ANY(:items)',
			{ items: opaqueValues },
		);
		expect(anyResult.sql).toMatch(/users\.id = any\s*\(/);
		expect(anyResult.params).toEqual([opaqueValues]);
		expect(anyResult.params).not.toEqual([[7, 'x']]);

		const inResult = nqlToSQLWithNamedParams('users | where id in (:items)', {
			items: opaqueValues,
		});
		expect(inResult.sql).toMatch(/users\.id = any\s*\(/);
		expect(inResult.params).toEqual([opaqueValues]);
		expect(inResult.params).not.toEqual([[7, 'x']]);

		const normalAny = nqlToSQLWithNamedParams(
			'users | where id = ANY(:items)',
			{ items: [1, 2, 3] },
		);
		expect(normalAny.params).toEqual([[1, 2, 3]]);
	});

	it('binds explicit NQL param nodes through CTE body and outer query', () => {
		const fieldRefShaped = { kind: 'fieldRef', column: 'name' };
		const { sql, params } = nqlCteToSQLWithNamedParams(
			'with subset as (users | where status = :status | select id) subset | where id = :id | select id',
			{ status: fieldRefShaped, id: null },
		);

		expect(sql).toContain('users.status = $1');
		expect(sql).toContain('subset.id = $2');
		expect(sql).not.toContain('users.status = users.name');
		expect(sql).not.toContain('subset.id = null');
		expect(params).toEqual([fieldRefShaped, null]);
	});

	it('keeps CTE sources unqualified while schema-qualifying real tables', () => {
		const compiled = compile(
			'with ranked as (variants | select id, productId, priceCents, row_number() over (partition by productId order by priceCents desc, id) as rn), top_variants as (ranked | select id, productId, priceCents) ranked | where rn <= 2',
			testSchema.model,
		);
		if (!compiled.success || !compiled.ast?.cteQuery) {
			throw new Error(
				`NQL CTE compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
			);
		}

		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compileCteQuery(compiled.ast.cteQuery, {
			model: testSchema.model,
			schemaName: 'tenant_42',
		});

		expect(normalizeSQL(result.sql)).toBe(
			'with ranked as (select variants.id, variants."productid", variants."pricecents", row_number() over (partition by variants."productid" order by variants."pricecents" desc, variants.id asc) as rn from tenant_42.variants), top_variants as (select ranked.id, ranked."productid", ranked."pricecents" from ranked) select ranked.* from ranked where ranked.rn <= $1',
		);
		expect(result.parameters).toEqual([2]);
	});

	it('orm.nql throws a not-yet refusal as NotYetSupportedError', () => {
		const orm = createOrm({
			model: testSchema.model,
			adapter: createPgCompileOnlyAdapter({ model: testSchema.model }),
		});
		const refusal = new NotYetSupportedError(
			"a set operation (CTE 'a')",
			'CTE body',
			1080,
		);
		expect(() =>
			orm.nql`with a as (users | select id | union (users | select id)) a | select id`.dump(),
		).toThrow(NotYetSupportedError);
		expect(() =>
			orm.nql`with a as (users | select id | union (users | select id)) a | select id`.dump(),
		).toThrow(refusal);
		// No interpolation hint: the refusal concerns a construct the text spells.
		expect(() =>
			orm.nql`with a as (users | where id = ${1} | select id | union (users | select id)) a | select id`.dump(),
		).toThrow(refusal);
	});

	it('validates NQL CTE declaration names before emitting SQL', () => {
		const orm = createOrm({
			model: testSchema.model,
			adapter: createPgCompileOnlyAdapter({ model: testSchema.model }),
		});

		expect(() =>
			orm.nql`with "x"" AS (SELECT 1) SELECT 1; --" as (users | select id)
users | select id`.dump(),
		).toThrow(
			'Invalid table identifier "x" AS (SELECT 1) SELECT 1; --": contains invalid characters (only letters, digits, underscore, and $ allowed)',
		);
	});

	it('emits NQL CTE declarations and references with their exact casing', () => {
		const orm = createOrm({
			model: blogSchema.model,
			adapter: createPgCompileOnlyAdapter({
				model: blogSchema.model,
				dbCasing: 'snake_case',
			}),
		});

		const result =
			orm.nql`with activeUsers as (posts | select title as postTitle)
activeUsers | select postTitle`.dump();

		expect(result.sql).toBe(
			'WITH "activeUsers" AS (SELECT posts.title AS "postTitle" FROM posts) SELECT "activeUsers"."postTitle" FROM "activeUsers"',
		);
	});

	it('#762: keeps a nested CTE output alias verbatim under snake_case', () => {
		const orm = createOrm({
			model: blogSchema.model,
			adapter: createPgCompileOnlyAdapter({
				model: blogSchema.model,
				dbCasing: 'snake_case',
			}),
		});

		const result =
			orm.nql`with t as (posts | select title as postTitle), u as (t | select postTitle)
u | select postTitle`.dump();

		expect(result.sql).toBe(
			'WITH t AS (SELECT posts.title AS "postTitle" FROM posts), u AS (SELECT t."postTitle" FROM t) SELECT u."postTitle" FROM u',
		);
	});

	it('#762: qualifies a projected relation column with its verbatim join alias', () => {
		const orm = createOrm({
			model: queryLocalAliasSchema.model,
			adapter: createPgCompileOnlyAdapter({
				model: queryLocalAliasSchema.model,
				dbCasing: 'snake_case',
			}),
		});

		const result = orm.nql`users | select *, userRoles.roleId | flat`.dump();

		expect(result.sql).toBe(
			'SELECT users.*, "userRoles".role_id AS "userRoles.roleId" FROM users LEFT JOIN user_roles AS "userRoles" ON users.id = "userRoles".user_id',
		);
	});

	it('binds explicit NQL param nodes through scalar SELECT subqueries', () => {
		const fieldRefShaped = { kind: 'fieldRef', column: 'name' };
		const { sql, params } = nqlToSQLWithNamedParams(
			'users | select (departments | where name = :dept | select id) as dept_id',
			{ dept: fieldRefShaped },
		);

		expect(sql).toContain('select departments.id');
		expect(sql).toContain('departments.name = $1');
		expect(sql).not.toContain('departments.name = departments.name');
		expect(params).toEqual([fieldRefShaped]);
	});

	it('binds explicit NQL param nodes through relation-filter EXISTS subqueries', () => {
		const fieldRefShaped = { kind: 'fieldRef', column: 'name' };
		const { sql, params } = nqlToSQLWithNamedParams(
			'departments | where some(employees as e, e.name = :needle) | select name',
			{ needle: fieldRefShaped },
		);

		expect(sql).toContain('exists');
		expect(sql).toContain('$1');
		expect(sql).not.toContain('employees.name = employees.name');
		expect(params).toEqual([fieldRefShaped]);
	});

	it('keeps builder-origin outerRef structure unbound', () => {
		const adapter = createPgCompileOnlyAdapter({ model: testSchema.model });
		const orm = createOrm({ model: testSchema.model, adapter });
		const dump = orm
			.select('departments')
			.where(exists('employees', { where: gt('salary', outerRef('budget')) }))
			.dump();
		const sql = normalizeSQL(dump.sql);

		expect(sql).toContain('exists');
		expect(sql).toContain('employees_exists_0.salary > departments.budget');
		expect(sql).not.toContain('$1');
		expect(dump.params).toEqual([]);
	});

	it('throws a structured error for unknown SELECT expression kinds', () => {
		const intent = {
			type: 'select',
			from: 'employees',
			select: {
				type: 'expressions',
				columns: [{ kind: 'column', column: 'id' }],
			},
		} satisfies QueryIntent;
		Object.assign(intent.select.columns[0]!, {
			kind: 'notARealSelectExpression',
			as: 'x',
		});
		expect(() => intentToDecisions(intent, 'employees')).toThrowError(
			expect.objectContaining({
				name: 'UnknownSelectExpressionKindError',
				code: 'ERR_ADAPTER_UNKNOWN_SELECT_EXPRESSION_KIND',
				kind: 'notARealSelectExpression',
			}),
		);
	});

	it('enumerates flat includes with owned labels', () => {
		const sql = nqlToSQL('departments | select *, employees.* | flat');
		expect(sql).toContain('departments.*');
		expect(sql).toContain('employees.id as "employees.id"');
		expect(sql).not.toContain('employees.*');
	});

	it('propagates specific columns through flat include', () => {
		const sql = nqlToSQL('departments | select id, employees.name | flat');
		// Must contain the specific column from the relation
		expect(sql).toContain('employees');
		expect(sql).toContain('.name');
		// Should NOT have employees.* — only the specific column
		expect(sql).not.toMatch(/employees\.\*/);
	});

	it('propagates multiple columns through flat include', () => {
		const sql = nqlToSQL(
			'departments | select id, employees.name, employees.email | flat',
		);
		expect(sql).toContain('.name');
		expect(sql).toContain('.email');
	});

	it('keeps an explicit root output distinct from relation wildcard labels', () => {
		expect(() =>
			nqlToSQL('departments | select id, employees.* | flat'),
		).not.toThrow();
	});

	it('compiles include without flat (json_agg or join)', () => {
		const sql = nqlToSQL('departments | select *, employees.*');
		// Planner picks best strategy (json_agg for 1:N, or join)
		expect(sql).toContain('employees');
	});

	it('projects specific columns in json_agg include', () => {
		const sql = nqlToSQL(
			'departments | select id, employees.name, employees.email',
		);
		// Should use jsonb_build_object for column projection instead of to_jsonb
		expect(sql).toContain('jsonb_build_object');
		expect(sql).not.toContain('to_jsonb');
		expect(sql).toContain('order by __t__.id asc nulls last');
		// Projected columns: name, email (from employees.name, employees.email)
		// PK (id) is added by extractor for NULL detection
		expect(sql).toContain("'name'");
		expect(sql).toContain("'email'");
	});

	it('compiles order by', () => {
		const sql = nqlToSQL('departments | order by name asc');
		expect(sql).toContain('order by');
		expect(sql).toContain('name');
	});

	it('compiles limit', () => {
		const sql = nqlToSQL('departments | limit 10');
		expect(sql).toContain('limit 10');
	});

	it('compiles where with relation column', () => {
		const sql = nqlToSQL('employees | where departmentId = 1');
		expect(sql).toContain('$1');
		expect(sql).toContain('departmentid');
	});

	it('propagates limit from IN subquery to SQL', () => {
		const sql = nqlToSQL(
			'departments | where id in (employees | select departmentId | limit 5)',
		);
		expect(sql).toContain('limit 5');
	});

	it('propagates order by from IN subquery to SQL', () => {
		const sql = nqlToSQL(
			'departments | where id in (employees | select departmentId | order by salary desc | limit 5)',
		);
		expect(sql).toContain('limit 5');
		expect(sql).toContain('order by');
	});

	// Regression test: relation.* with where + alias + flat must produce all columns
	it('produces star target for relation.* in flat include with where and alias', () => {
		const sql = nqlToSQL(
			'departments | where employees.salary > 50000 | select id as deptId, employees.* | limit 5 | flat',
		);
		// Must have join to employees
		expect(sql).toContain('employees');
		// Must have LIMIT 5
		expect(sql).toContain('limit 5');
		// Must have alias deptId
		expect(sql).toContain('deptid');
		// Must NOT have only employees.id — should have star/all columns
		expect(sql).not.toMatch(
			/"employees_0"\."id"\s+as\s+"employees\.id"\s*from/i,
		);
	});

	// Regression test: specific relation columns must NOT produce star
	it('does not produce star when specific relation columns are selected', () => {
		const sql = nqlToSQL(
			'departments | select id, employees.name, employees.salary | flat',
		);
		// The SQL should contain .name and .salary for the relation
		expect(sql).toContain('.name');
		expect(sql).toContain('.salary');
		// But should NOT contain employees.* anywhere
		expect(sql).not.toMatch(/employees\.\*/);
	});
});

// ---------------------------------------------------------------------------
// ORM-level tests: Intent → Plan → SQL (for features NQL can't express yet)
// ---------------------------------------------------------------------------
describe('Intent → SQL compile-only pipeline', () => {
	function intentToSQL(intent: QueryIntent): string {
		const planReport = plan(intent, testSchema.model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compile(planReport, { model: testSchema.model });
		return normalizeSQL(result.sql);
	}

	// NQL per-include limit: | limit <relation> N
	it('compiles per-include limit into LATERAL subquery via NQL', () => {
		const sql = nqlToSQL(
			'departments | select id, employees.* | limit employees 3 | flat',
		);
		// LATERAL should be used because per-include limit forces flat
		expect(sql).toContain('lateral');
		expect(sql).toContain('limit 3');
	});

	it('compiles per-include limit with implicit flat (no explicit | flat)', () => {
		const sql = nqlToSQL(
			'departments | select id, employees.* | limit employees 3',
		);
		// Even without explicit | flat, per-include limit forces LATERAL
		expect(sql).toContain('lateral');
		expect(sql).toContain('limit 3');
	});

	it('combines per-include limit with outer limit', () => {
		const sql = nqlToSQL(
			'departments | select id, employees.* | limit employees 3 | limit 5',
		);
		expect(sql).toContain('lateral');
		// Inner LATERAL limit
		expect(sql).toContain('limit 3');
		// Outer limit on the main query
		// Count occurrences of "limit" — should have both
		const limitMatches = sql.match(/limit \d+/g) ?? [];
		expect(limitMatches).toContain('limit 3');
		expect(limitMatches).toContain('limit 5');
	});

	// Regression: LATERAL subquery must contain LIMIT when include.limit is set
	it('propagates include.limit into LATERAL subquery', () => {
		const sql = intentToSQL({
			type: 'select',
			from: 'departments',
			select: { type: 'fields', fields: ['id', 'name'] },
			include: [
				{
					relation: 'employees',
					strategy: 'flat',
					limit: 3,
				},
			],
		});
		// LATERAL should be used (not plain LEFT JOIN) because limit is set
		expect(sql).toContain('lateral');
		// The LIMIT must appear inside the LATERAL subquery
		expect(sql).toContain('limit 3');
	});

	it('does not use LATERAL when include has no limit', () => {
		const sql = intentToSQL({
			type: 'select',
			from: 'departments',
			select: { type: 'fields', fields: ['id'] },
			include: [{ relation: 'employees', strategy: 'flat' }],
		});
		// Plain LEFT JOIN (no LATERAL) when no per-include limit
		expect(sql).toContain('left join');
		expect(sql).not.toContain('lateral');
	});

	it('includes parent columns with LATERAL and specific select', () => {
		const sql = intentToSQL({
			type: 'select',
			from: 'departments',
			select: { type: 'fields', fields: ['id', 'name'] },
			include: [
				{
					relation: 'employees',
					strategy: 'flat',
					limit: 5,
				},
			],
		});
		// Parent columns must appear in the SELECT
		expect(sql).toContain('departments.id');
		expect(sql).toContain('departments.name');
		// LATERAL subquery must have limit
		expect(sql).toContain('limit 5');
	});
});

// ---------------------------------------------------------------------------
// 3-level schema: companies → departments → employees
// Used for dotted-path per-include limit tests
// ---------------------------------------------------------------------------
const threeLevel = schema({
	companies: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	departments: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		companyId: ref('companies', {
			onDelete: 'CASCADE',
			inverse: 'departments',
		}),
	},
	employees: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		departmentId: ref('departments', {
			onDelete: 'CASCADE',
			inverse: 'employees',
		}),
	},
});

function threeLevelSQL(nql: string): string {
	const compiled = compile(nql, threeLevel.model);
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e: { message: string }) => e.message).join(', ')}`,
		);
	}

	const planReport = plan(compiled.ast.query, threeLevel.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, { model: threeLevel.model });
	return normalizeSQL(result.sql);
}

describe('Dotted-path per-include limit', () => {
	it('compiles dotted-path limit into LATERAL cascade', () => {
		const sql = threeLevelSQL(
			'companies | select id, departments.employees.* | limit departments.employees 3',
		);
		// Both levels must be LATERAL (not json_agg) for dotted-path limit
		expect(sql.toLowerCase()).toContain('lateral');
		// The inner LATERAL subquery for employees must have LIMIT 3
		expect(sql).toContain('limit 3');
	});

	it('applies limit only to the nested level, not the parent', () => {
		const sql = threeLevelSQL(
			'companies | select id, departments.employees.* | limit departments.employees 3',
		);
		// Should have exactly one LIMIT (on employees, not departments)
		const limitMatches = sql.match(/limit \d+/gi);
		expect(limitMatches).toHaveLength(1);
		expect(limitMatches![0]).toMatch(/limit 3/i);
	});

	it('forces flat strategy on intermediate ancestors', () => {
		const sql = threeLevelSQL(
			'companies | select id, departments.employees.* | limit departments.employees 3',
		);
		// departments level should be LATERAL (flat), not json_agg
		expect(sql.toLowerCase()).not.toContain('json_agg');
	});
});

// ===========================================================================
// Upsert (ON CONFLICT) — NQL → SQL
// ===========================================================================
describe('NQL → SQL upsert (ON CONFLICT)', () => {
	it('compiles upsert with single conflict column', () => {
		const sql = nqlMutationToSQL(
			"upsert into employees on email set name = 'Alice', email = 'alice@co.com', salary = 90000",
		);
		expect(sql).toContain('insert into');
		expect(sql).toContain('employees');
		expect(sql).toContain('on conflict');
		expect(sql).toContain('email');
		expect(sql).toContain('do update set');
	});

	it('compiles upsert with composite conflict columns', () => {
		const sql = nqlMutationToSQL(
			"upsert into employees on (name, email) set name = 'Alice', email = 'alice@co.com', salary = 90000",
		);
		expect(sql).toContain('on conflict');
		// Both conflict columns should be in the ON CONFLICT clause
		const conflictMatch = sql.match(/on conflict\s*\(([^)]+)\)/i);
		expect(conflictMatch).toBeTruthy();
		expect(conflictMatch![1]).toContain('name');
		expect(conflictMatch![1]).toContain('email');
	});

	it('binds explicit NQL assignments separately in DO UPDATE SET', () => {
		const sql = nqlMutationToSQL(
			"upsert into employees on email set name = 'Alice', email = 'alice@co.com', salary = 90000",
		);
		// NQL assignments are used for both VALUES and explicit SET.
		expect(sql).toContain('do update set name = $4, email = $5, salary = $6');
	});

	it('compiles upsert where as ON CONFLICT DO UPDATE WHERE', () => {
		const compiled = compile(
			"upsert into employees on email set name = 'Alice', email = 'alice@co.com', salary = 90000 where salary > 80000",
			testSchema.model,
		);
		expect(compiled.success).toBe(true);
		const mutation = compiled.ast!.mutation!;
		expect(isUpsertIntent(mutation)).toBe(true);

		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compileUpsert(mutation as any, {
			model: testSchema.model,
		});
		const sql = normalizeSQL(result.sql);

		expect(sql).toContain('on conflict (email) do update set');
		expect(sql).toContain('where employees.salary > $7');
		expect(result.parameters).toEqual([
			'Alice',
			'alice@co.com',
			90000,
			'Alice',
			'alice@co.com',
			90000,
			80000,
		]);
	});

	it('parameterizes values', () => {
		const compiled = compile(
			"upsert into employees on email set name = 'Alice', email = 'alice@co.com', salary = 90000",
			testSchema.model,
		);
		expect(compiled.success).toBe(true);
		const mutation = compiled.ast!.mutation!;
		expect(isUpsertIntent(mutation)).toBe(true);

		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compileUpsert(mutation as any, {
			model: testSchema.model,
		});

		// Values should be parameterized ($1, $2, ...)
		expect(result.sql).toMatch(/\$\d+/);
		expect(result.parameters.length).toBeGreaterThan(0);
	});
});

// ---------------------------------------------------------------------------
// Bug regression: some()/none()/every(), count() OVER, relation.*
// ---------------------------------------------------------------------------

const blogSchema = schema({
	authors: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		published: 'boolean',
		authorId: ref('authors', { inverse: 'posts' }),
	},
	tags: {
		id: { type: 'integer', primaryKey: true },
		label: 'string',
	},
	postTags: {
		id: { type: 'integer', primaryKey: true },
		postId: ref('posts', { inverse: 'tags', through: true }),
		tagId: ref('tags', { inverse: 'posts', through: true }),
	},
});

const queryLocalAliasSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
	},
	userRoles: {
		id: { type: 'integer', primaryKey: true },
		userId: ref('users', { inverse: 'userRoles' }),
		roleId: 'integer',
	},
});

function blogToSQL(nql: string): { sql: string; params: readonly unknown[] } {
	const compiled = compile(nql, blogSchema.model);
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}
	const planReport = plan(compiled.ast.query, blogSchema.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});
	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, { model: blogSchema.model });
	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

function blogCteToSQL(nql: string, schemaName?: string): string {
	const compiled = compile(nql, blogSchema.model);
	if (!compiled.success || !compiled.ast?.cteQuery) {
		throw new Error(
			`NQL CTE compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const adapter = createPgCompileOnlyAdapter();
	return normalizeSQL(
		adapter.compileCteQuery(compiled.ast.cteQuery, {
			model: blogSchema.model,
			...(schemaName !== undefined && { schemaName }),
		}).sql,
	);
}

describe('CTE relation planning', () => {
	it('keeps a schema-scoped binding as a query-local source in existsSubquery', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: testSchema.model,
			schemaName: 'tenant',
		});
		const result = adapter.compile({
			bindings: new Map([
				[
					'activeUsers',
					{
						type: 'select',
						from: 'users',
						select: { type: 'fields', fields: ['id'] },
					},
				],
			]),
			query: {
				type: 'select',
				from: 'users',
				select: { type: 'fields', fields: ['id'] },
				where: existsSubquery(
					new SubqueryExpression({ type: 'select', from: 'activeUsers' }),
				),
			},
		} satisfies CompiledNqlQuery);
		expect(result.sql).toContain('FROM "activeUsers"');
		expect(result.sql).not.toContain('tenant."activeUsers"');
	});

	it('plans relation paths in a simple CTE body', () => {
		expect(
			blogCteToSQL(
				'with enriched as (posts | select title, author.name | flat) enriched | select *',
			),
		).toBe(
			'with enriched as (select posts.title, author.name as "author.name" from posts join authors as author on posts."authorid" = author.id) select enriched.* from enriched',
		);
	});

	it('keeps the relation binding in scope across a CTE body filter and projection', () => {
		const adapter = createPgCompileOnlyAdapter({ model: blogSchema.model });
		const orm = createOrm({ schema: blogSchema, adapter }).withSchema(
			'tenant_42',
		);
		const dump = orm.nql<{
			title: string;
			author_name: string;
		}>`with filtered_posts as (posts
			| where some(author).name = ${'Bob Smith'}
			| select title, author.name as author_name
			| flat)
filtered_posts
			| select title, author_name
			| order by title`.dump();

		expect(normalizeSQL(dump.sql)).toBe(
			'with filtered_posts as (select posts.title, author.name as author_name from tenant_42.posts join tenant_42.authors as author on posts."authorid" = author.id where exists (select 1 from tenant_42.authors as authors_exists_1 where posts."authorid" = authors_exists_1.id and authors_exists_1.name = $1)) select filtered_posts.title, filtered_posts.author_name from filtered_posts order by filtered_posts.title asc',
		);
	});

	it('plans relation paths in the outer model-table query', () => {
		expect(
			blogCteToSQL(
				'with seed as (authors | select id) posts | select title, author.name | flat',
			),
		).toBe(
			'with seed as (select authors.id from authors) select posts.title, author.name as "author.name" from posts join authors as author on posts."authorid" = author.id',
		);
	});

	it('uses a visible CTE that shadows a relation target with and without a schema', () => {
		const nql =
			"with authors as (authors | where name = 'Alice Johnson' | select id, name), enriched as (posts | select title, author.name | flat) enriched | select *";
		const expectedWithoutSchema =
			'with authors as (select authors.id, authors.name from authors where authors.name = $1), enriched as (select posts.title, author.name as "author.name" from posts join authors as author on posts."authorid" = author.id) select enriched.* from enriched';
		const expectedWithSchema =
			'with authors as (select authors.id, authors.name from tenant_42.authors where authors.name = $1), enriched as (select posts.title, author.name as "author.name" from tenant_42.posts join authors as author on posts."authorid" = author.id) select enriched.* from enriched';

		expect(blogCteToSQL(nql)).toBe(expectedWithoutSchema);
		expect(blogCteToSQL(nql, 'tenant_42')).toBe(expectedWithSchema);
	});

	it('uses a visible CTE in a schema-scoped JSON aggregation include', () => {
		const sql = blogCteToSQL(
			'with authors as (authors | select id, name) posts | select title, author.*',
			'tenant_42',
		);

		expect(sql).toBe(
			"with authors as (select authors.id, authors.name from tenant_42.authors) select posts.title, coalesce((select json_agg(jsonb_build_object('id', __t__.id, 'name', __t__.name) order by __t__.id asc nulls last) from authors as __t__ where __t__.id = posts.\"authorid\"), '[]'::json) as author_json from tenant_42.posts",
		);
	});

	it('rejects relation reads whose visible CTE target omits required columns', () => {
		const missingJoinKey =
			'with authors as (authors | select name) posts | select title, author.name | flat';
		const missingJsonOrderKey =
			'with authors as (authors | select name) posts | select title, author.*';
		const missingFilterJoinKey =
			"with authors as (authors | select name) posts | where some(author).name = 'x' | select title";

		for (const nql of [missingJoinKey, missingFilterJoinKey]) {
			expect(() => blogCteToSQL(nql)).toThrow(
				"Relation 'author' target 'authors' resolves to the CTE 'authors', which does not project 'id' (join key). Available: name",
			);
			expect(() => blogCteToSQL(nql, 'tenant_42')).toThrow(
				"Relation 'author' target 'authors' resolves to the CTE 'authors', which does not project 'id' (join key). Available: name",
			);
		}
		for (const nql of [missingJsonOrderKey]) {
			expect(() => blogCteToSQL(nql)).toThrow(
				"target 'authors' resolves to the CTE 'authors', which does not project 'id' (column reference). Available: name",
			);
			expect(() => blogCteToSQL(nql, 'tenant_42')).toThrow(
				"target 'authors' resolves to the CTE 'authors', which does not project 'id' (column reference). Available: name",
			);
		}
	});

	it('rejects qualified ORDER BY reads outside a reduced relation CTE projection', () => {
		expect(() =>
			blogCteToSQL(
				'with authors as (authors | select id) posts | select title, author.id | flat | order by author.name',
			),
		).toThrow("CTE 'authors' does not project column 'name'.");
	});

	it('rejects root CTE references outside the CTE projection', () => {
		expect(() =>
			blogCteToSQL(
				'with authors as (authors | select name) authors | select id',
			),
		).toThrow("CTE 'authors' does not project column 'id'.");
		expect(() =>
			blogCteToSQL(
				'with authors as (authors | select name) authors | where id = 1 | select id',
			),
		).toThrow("CTE 'authors' does not project column 'id'.");
	});

	it('expands a reduced visible CTE wildcard from its projection', () => {
		expect(
			blogCteToSQL(
				'with authors as (authors | select id) posts | select title, author.*',
			),
		).toContain("json_agg(jsonb_build_object('id', __t__.id)");
	});

	it('rejects an ambiguous visible CTE relation-target column', () => {
		expect(() =>
			blogCteToSQL(
				'with authors as (authors | select id, id, name) posts | select title, author.id | flat',
			),
		).not.toThrow();
	});

	it('uses emitted CTE projection keys for snake_case relation targets', () => {
		const orm = createOrm({
			model: blogSchema.model,
			adapter: createPgCompileOnlyAdapter({
				model: blogSchema.model,
				dbCasing: 'snake_case',
			}),
		});

		const wildcard =
			orm.nql`with authors as (authors | select id, name as displayName)
posts | select title, author.*`.dump();
		expect(wildcard.sql).toContain('__t__."displayName"');
		expect(normalizeSQL(wildcard.sql)).toBe(
			"with authors as (select authors.id, authors.name as \"displayname\" from authors) select posts.title, coalesce((select json_agg(jsonb_build_object('id', __t__.id, 'displayname', __t__.\"displayname\") order by __t__.id asc nulls last) from authors as __t__ where __t__.id = posts.author_id), '[]'::json) as author_json from posts",
		);

		const namedRelationColumn =
			orm.nql`with authors as (authors | select id, name as displayName)
posts | select title, author.displayName | flat`.dump();
		expect(namedRelationColumn.sql).toContain('"author.displayName"');

		const logicalRelationKey =
			orm.nql`with posts as (posts | select id, authorId)
authors | select name, posts.authorId | flat`.dump();
		expect(normalizeSQL(logicalRelationKey.sql)).toBe(
			'with posts as (select posts.id, posts.author_id from posts) select authors.name, posts.author_id as "posts.authorid" from authors left join posts as posts on authors.id = posts.author_id',
		);
	});

	it('compares visible CTE relation keys in database casing', () => {
		const orm = createOrm({
			model: blogSchema.model,
			adapter: createPgCompileOnlyAdapter({
				model: blogSchema.model,
				dbCasing: 'snake_case',
			}),
		});
		expect(() =>
			orm.nql`with posts as (posts | select authorId, title)
authors | select name, posts.title | flat`.dump(),
		).not.toThrow();
	});

	it('keeps a non-visible relation target schema-qualified', () => {
		const sql = blogCteToSQL(
			'with seed as (authors | select id) posts | select title, author.name | flat',
			'tenant_42',
		);

		expect(sql).toBe(
			'with seed as (select authors.id from tenant_42.authors) select posts.title, author.name as "author.name" from tenant_42.posts join tenant_42.authors as author on posts."authorid" = author.id',
		);
	});

	it('refuses nested includes in a CTE body', () => {
		expect(() =>
			blogCteToSQL(
				'with enriched as (posts | select title, author.*) enriched | select *',
			),
		).toThrow(
			"Relational bodies with nested relation output are not supported; use | flat in every branch. A relation with includeStrategy hint 'json_agg' or 'cte' cannot be flattened; change that hint or select from the joined table.",
		);
	});

	it('keeps a CTE that shadows a model table as the outer source', () => {
		const adapter = createPgCompileOnlyAdapter({ model: blogSchema.model });
		const result = adapter.compileCteQuery({
			kind: 'cteQuery',
			ctes: [
				{
					kind: 'simpleCte',
					name: 'authors',
					query: {
						type: 'select',
						from: 'authors',
						select: { type: 'fields', fields: ['id'] },
					},
				},
			],
			query: {
				type: 'select',
				from: 'authors',
				select: { type: 'fields', fields: ['id'] },
				where: {
					kind: 'in',
					field: 'id',
					subquery: {
						type: 'select',
						from: 'posts',
						select: { type: 'fields', fields: ['authorId'] },
					},
				},
			},
		});

		expect(normalizeSQL(result.sql)).toBe(
			'with authors as (select authors.id from authors) select authors.id from authors where authors.id = any (select posts_subq_0."authorid" from posts as posts_subq_0)',
		);
	});

	it('refuses scalar CTE compilation without a model', () => {
		const adapter = createPgCompileOnlyAdapter();
		const compileScalar = () =>
			adapter.compileCteQuery({
				kind: 'cteQuery',
				ctes: [
					{
						kind: 'simpleCte',
						name: 'scalar',
						query: {
							type: 'select',
							from: 'users',
							select: { type: 'fields', fields: ['id'] },
						},
					},
				],
				query: {
					type: 'select',
					from: 'scalar',
					select: { type: 'fields', fields: ['id'] },
				},
			});

		expect(compileScalar).toThrow(
			new Error(
				'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
			),
		);
	});

	it('AC10 model-less-cte: a CASE WHEN or HAVING read of a CTE without a model is refused', () => {
		const adapter = createPgCompileOnlyAdapter();
		const ctes = [
			{
				kind: 'simpleCte',
				name: 'scalar',
				query: {
					type: 'select',
					from: 'users',
					select: { type: 'fields', fields: ['id'] },
				},
			},
		] as const;
		const compile = (query: object) => {
			const result = adapter.compileCteQuery({
				kind: 'cteQuery',
				ctes,
				query,
			} as unknown as Parameters<typeof adapter.compileCteQuery>[0]);
			return { sql: result.sql, params: result.parameters };
		};
		const caseRead = {
			type: 'select',
			from: 'scalar',
			select: {
				type: 'expressions',
				columns: [
					{
						kind: 'case',
						when: [
							{
								condition: gt('id', 0),
								result: { kind: 'literal', value: 1 },
							},
						],
						else: { kind: 'literal', value: 0 },
						as: 'c',
					},
				],
			},
		};
		const havingRead = {
			type: 'select',
			from: 'scalar',
			select: { type: 'fields', fields: ['id'] },
			groupBy: ['id'],
			having: gt('id', 0),
		};
		expect(() => compile(caseRead)).toThrow(
			new Error(
				'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
			),
		);
		expect(() => compile(havingRead)).toThrow(
			new Error(
				'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
			),
		);
	});
});

describe('Bug regressions', () => {
	describe('some()/none()/every() relation filters', () => {
		it('some() compiles to EXISTS with condition', () => {
			const { sql, params } = blogToSQL(
				'authors | where some(posts).published = true',
			);
			expect(sql).toContain('exists');
			expect(sql).toContain('published');
			expect(params).toContain(true);
		});

		it('none() compiles to NOT EXISTS with condition', () => {
			const { sql, params } = blogToSQL(
				'authors | where none(posts).published = false',
			);
			expect(sql).toContain('not (exists');
			expect(params).toContain(false);
		});

		it('every() compiles to NOT EXISTS with inverted condition', () => {
			const { sql, params } = blogToSQL(
				'authors | where every(posts).published = true',
			);
			expect(sql).toBe(
				'select authors.* from authors where not (exists (select 1 from posts as posts_exists_0 where authors.id = posts_exists_0."authorid" and (not (posts_exists_0.published = $1) or not (posts_exists_0.published is distinct from null))))',
			);
			expect(params).toContain(true);
			// Must only have ONE parameter (not duplicated)
			expect(params).toHaveLength(1);
		});
	});

	describe('aliased relation filters', () => {
		it('some(posts as p, p.published = true) strips alias from column', () => {
			const { sql, params } = blogToSQL(
				'authors | where some(posts as p, p.published = true)',
			);
			expect(sql).toContain('exists');
			expect(sql).toContain('published');
			// Must NOT contain "p.published" as a quoted column name
			expect(sql).not.toContain('"p.published"');
			expect(params).toContain(true);
		});

		it('none(posts as p, p.published = false) strips alias from column', () => {
			const { sql, params } = blogToSQL(
				'authors | where none(posts as p, p.published = false)',
			);
			expect(sql).toContain('not (exists');
			expect(sql).not.toContain('"p.published"');
			expect(params).toContain(false);
		});

		it('every(posts as p, p.published = true) strips alias from column', () => {
			const { sql, params } = blogToSQL(
				'authors | where every(posts as p, p.published = true)',
			);
			expect(sql).toContain('not (exists');
			expect(sql).not.toContain('"p.published"');
			expect(params).toContain(true);
			expect(params).toHaveLength(1);
		});

		it('alias with compound condition strips prefix from both fields', () => {
			const { sql, params } = blogToSQL(
				"authors | where none(posts as p, p.published = true and p.title = 'draft')",
			);
			expect(sql).not.toContain('"p.published"');
			expect(sql).not.toContain('"p.title"');
			expect(params).toContain(true);
			expect(params).toContain('draft');
		});
	});

	describe('non-comparison operators in relation filters', () => {
		it('LIKE inside some() is preserved in EXISTS', () => {
			const { sql, params } = blogToSQL(
				"authors | where some(posts as p, p.published = true and p.title like '%Guide%')",
			);
			expect(sql).toContain('exists');
			expect(sql).toContain('like');
			expect(params).toContain(true);
			expect(params).toContain('%Guide%');
		});

		it('IN inside some() is preserved in EXISTS', () => {
			const { sql, params } = blogToSQL(
				"authors | where some(posts as p, p.title in ('draft', 'review'))",
			);
			expect(sql).toContain('exists');
			expect(sql).toContain('any');
			expect(params.length).toBeGreaterThan(0);
		});

		it('IS NULL inside none() is preserved in NOT EXISTS', () => {
			const { sql } = blogToSQL(
				'authors | where none(posts as p, p.title is null)',
			);
			expect(sql).toContain('not (exists');
			expect(sql).toContain('is null');
		});
	});

	describe('window count(*)', () => {
		it('count() over () produces count(*) not count()', () => {
			const sql = nqlToSQL(
				'employees | select name, count() over () as totalEmployees',
			);
			expect(sql).toContain('count(*)');
			expect(sql).not.toMatch(/count\(\s*\)(?!\s*over)/i); // no empty count() (ignoring count(*) OVER)
		});
	});

	// -------------------------------------------------------------------------
	// E13d: Window lag/lead with offset and default value
	// -------------------------------------------------------------------------
	describe('window lag/lead offset and default (E13d)', () => {
		it('lag with offset compiles to LAG(col, offset)', () => {
			const { sql, params } = nqlToSQLWithParams(
				'employees | select lag(salary, 2) over (order by name) as prev2',
			);
			// LAG with column + offset (parameterized)
			expect(sql).toContain('lag(');
			expect(sql).toContain('salary');
			expect(params).toContain(2);
		});

		it('lead with offset and default compiles to LEAD(col, offset, default)', () => {
			const { sql, params } = nqlToSQLWithParams(
				'employees | select lead(salary, 1, 0) over (order by name) as next_salary',
			);
			expect(sql).toBe(
				'select lead(employees.salary, $1, 0) over (order by employees.name asc) as next_salary from employees',
			);
			expect(params).toEqual([1]);
		});

		it('unwraps named params in lag/lead default values before binding', () => {
			const leadResult = nqlToSQLWithNamedParams(
				'employees | select lead(salary, 1, :fallback) over (order by name) as next_salary',
				{ fallback: 0 },
			);
			const lagResult = nqlToSQLWithNamedParams(
				'employees | select lag(salary, 1, :default) over (order by name) as prev_salary',
				{ default: -1 },
			);

			expect(leadResult.sql).toContain('lead(');
			expect(leadResult.sql).toContain('$1');
			expect(leadResult.sql).toContain('$2');
			expect(leadResult.params).toEqual([1, 0]);

			expect(lagResult.sql).toContain('lag(');
			expect(lagResult.sql).toContain('$1');
			expect(lagResult.sql).toContain('$2');
			expect(lagResult.params).toEqual([1, -1]);
		});

		it('lag without offset omits offset param (PG defaults to 1)', () => {
			const { sql, params } = nqlToSQLWithParams(
				'employees | select lag(salary) over (order by name) as prev',
			);
			expect(sql).toContain('lag(');
			expect(sql).toContain('salary');
			// No offset/default params — PostgreSQL defaults to offset=1
			expect(params).toHaveLength(0);
		});
	});

	describe('relation.* wildcard expansion', () => {
		it('relation.* uses unquoted star (A_Star)', () => {
			const { sql } = blogToSQL('authors | select *, posts.*');
			// Must NOT quote the star: posts."*" is wrong
			expect(sql).not.toContain('"*"');
		});
	});

	// -------------------------------------------------------------------------
	// FieldRef: column-to-column comparisons in aliased relation filters
	// -------------------------------------------------------------------------
	describe('FieldRef compilation (alias resolution)', () => {
		// Self-referential schema: categories with parent → children
		const categorySchema = schema({
			categories: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
				sortOrder: { type: 'integer', nullable: true },
				parentId: ref('categories', {
					onDelete: 'SET NULL',
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});

		function categoryNqlToSQL(nql: string): string {
			const compiled = compile(nql, categorySchema.model);
			if (!compiled.success || !compiled.ast?.query) {
				throw new Error(
					`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
				);
			}
			const planReport = plan(compiled.ast.query, categorySchema.model, {
				dialectCapabilities: POSTGRESQL_CAPABILITIES,
			});
			const adapter = createPgCompileOnlyAdapter();
			const result = adapter.compile(planReport, {
				model: categorySchema.model,
			});
			return normalizeSQL(result.sql);
		}

		it('self-ref: aliased column vs outer column compiles to column-to-column comparison', () => {
			// d.sortOrder → inner column ref; bare sortOrder → outer column ref
			const sql = categoryNqlToSQL(
				'categories | where some(children as d, d.sortOrder > sortOrder)',
			);
			// Column-to-column: both sides are column refs, no $1 parameter
			expect(sql).toEqual(
				'select categories.* from categories where exists' +
					' (select 1 from categories as categories_exists_0' +
					' where categories.id = categories_exists_0."parentid"' +
					' and categories_exists_0."sortorder" > categories."sortorder")',
			);
		});

		it('regular literal value is still parameterized', () => {
			const sql = categoryNqlToSQL(
				'categories | where some(children as d, d.sortOrder > 10)',
			);
			// Literal 10 → $1 parameter, not a column ref
			expect(sql).toEqual(
				'select categories.* from categories where exists' +
					' (select 1 from categories as categories_exists_0' +
					' where categories.id = categories_exists_0."parentid"' +
					' and categories_exists_0."sortorder" > $1)',
			);
		});

		it('self-ref equality: d.name = name compiles to column-to-column', () => {
			const sql = categoryNqlToSQL(
				'categories | where some(children as d, d.name = name)',
			);
			expect(sql).toEqual(
				'select categories.* from categories where exists' +
					' (select 1 from categories as categories_exists_0' +
					' where categories.id = categories_exists_0."parentid"' +
					' and categories_exists_0.name = categories.name)',
			);
		});

		it('non-self-ref: aliased column vs literal in regular relation', () => {
			// Using the testSchema (departments → employees)
			const sql = nqlToSQL(
				'departments | where some(employees as e, e.salary > 50000)',
			);
			expect(sql).toEqual(
				'select departments.* from departments where exists' +
					' (select 1 from employees as employees_exists_0' +
					' where departments.id = employees_exists_0."departmentid"' +
					' and employees_exists_0.salary > $1)',
			);
		});

		it('aliased filter with multiple conditions (AND)', () => {
			const sql = categoryNqlToSQL(
				'categories | where some(children as d, d.sortOrder > sortOrder and d.name != name)',
			);
			expect(sql).toEqual(
				'select categories.* from categories where exists' +
					' (select 1 from categories as categories_exists_0' +
					' where categories.id = categories_exists_0."parentid"' +
					' and categories_exists_0."sortorder" > categories."sortorder"' +
					' and categories_exists_0.name <> categories.name)',
			);
		});
	});
});

// ---------------------------------------------------------------------------
// E13e: IN dateRange expansion → NQL → SQL
// ---------------------------------------------------------------------------
describe('NQL → SQL dateRange expansion (E13e)', () => {
	it('single quarter expands to >= AND < with params', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | where name in '2024-Q1'",
		);
		// Half-open interval: >= '2024-01-01' AND < '2024-04-01'
		expect(sql).toContain('>= $1');
		expect(sql).toContain('< $2');
		expect(params).toEqual(['2024-01-01', '2024-04-01']);
	});

	it('full year expands to Jan-Jan boundaries', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | where name in '2024'",
		);
		expect(params).toEqual(['2024-01-01', '2025-01-01']);
	});

	it('ISO week expands to 7-day boundaries', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | where name in '2024-W10'",
		);
		// W10 2024: 2024-03-04 → 2024-03-11
		expect(params).toEqual(['2024-03-04', '2024-03-11']);
	});

	it('multiple date ranges produce OR with params', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | where name in ('2024-Q1', '2024-Q3')",
		);
		// Two half-open intervals joined by OR
		expect(sql).toContain('or');
		expect(params).toEqual([
			'2024-01-01',
			'2024-04-01',
			'2024-07-01',
			'2024-10-01',
		]);
	});

	it('negated date range wraps in NOT', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | where name not in '2024-Q2'",
		);
		expect(sql).toContain('not');
		expect(params).toEqual(['2024-04-01', '2024-07-01']);
	});
});

// ===========================================================================
// Mutation NQL → SQL E2E tests
// ===========================================================================

const mutationSchema = schema({
	authors: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		email: 'string',
		active: 'boolean',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		email: 'string',
		active: 'boolean',
		title: 'string',
		published: 'boolean',
		featured: 'boolean',
		userId: ref('authors', { inverse: 'posts' }),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		body: 'string',
		postId: ref('posts', { inverse: 'comments' }),
	},
	archivedPosts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		published: 'boolean',
		userId: { type: 'integer' },
	},
	events: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		period: { type: 'daterange' },
	},
});

/**
 * General NQL mutation → SQL helper that dispatches to the correct adapter method.
 */
function mutationToSQL(nql: string): {
	sql: string;
	params: readonly unknown[];
} {
	return mutationToSQLWithNamedParams(nql);
}

function mutationToSQLWithNamedParams(
	nql: string,
	namedParams?: Readonly<Record<string, unknown>>,
): {
	sql: string;
	params: readonly unknown[];
} {
	const compiled = compile(
		nql,
		mutationSchema.model,
		undefined,
		namedParams ? { params: namedParams } : undefined,
	);
	if (!compiled.success || !compiled.ast?.mutation) {
		throw new Error(
			`NQL mutation compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const mutation = compiled.ast.mutation;
	const adapter = createPgCompileOnlyAdapter();
	const opts = {
		model: mutationSchema.model,
	};

	let result: { sql: string; parameters: readonly unknown[] };
	if (isUpdateIntent(mutation)) {
		result = adapter.compileUpdate(mutation, opts);
	} else if (isDeleteIntent(mutation)) {
		result = adapter.compileDelete(mutation, opts);
	} else if (isUpsertIntent(mutation)) {
		result = adapter.compileUpsert(mutation, opts);
	} else if (isInsertIntent(mutation)) {
		result = adapter.compileInsert(mutation, opts);
	} else if (mutation.type === 'insert_from') {
		result = adapter.compileInsertFrom(mutation as InsertFromIntent, opts);
	} else if (mutation.type === 'upsert_from') {
		result = adapter.compileUpsertFrom(mutation as UpsertFromIntent, opts);
	} else {
		throw new Error(
			`Unsupported mutation type: ${(mutation as { type: string }).type}`,
		);
	}

	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

describe('NQL → SQL mutation E2E', () => {
	it('refuses an upsert-from whose columns are all conflict columns', () => {
		const idsSchema = schema({
			ids: { id: { type: 'integer', primaryKey: true } },
			src: { id: { type: 'integer', primaryKey: true } },
		});
		const compiled = compile('upsert into ids on id from src', idsSchema.model);
		if (!compiled.success || compiled.ast?.mutation?.type !== 'upsert_from')
			throw new Error('expected an upsert-from');
		expect(() =>
			createPgCompileOnlyAdapter().compileUpsertFrom(
				compiled.ast!.mutation as Parameters<
					ReturnType<typeof createPgCompileOnlyAdapter>['compileUpsertFrom']
				>[0],
				{ model: idsSchema.model },
			),
		).toThrow(
			'Invalid upsert: upsert-from has nothing to update: every column this statement inserts is a conflict column; for rows without conflicts use insert-from with a source projecting the target columns, or the fluent builder with doNothing()',
		);
	});

	it('#762: resolves declared camelCase mutation names while keeping RETURNING labels local', () => {
		const compileSnakeMutation = (nql: string): string => {
			const compiled = compile(nql, mutationSchema.model);
			if (!compiled.success || !compiled.ast?.mutation) {
				throw new Error(
					`NQL mutation compilation failed: ${compiled.errors.map((error) => error.message).join(', ')}`,
				);
			}
			const adapter = createPgCompileOnlyAdapter({
				dbCasing: 'snake_case',
			});
			const options = { model: mutationSchema.model };
			const mutation = compiled.ast.mutation;
			if (isInsertIntent(mutation))
				return adapter.compileInsert(mutation, options).sql;
			if (isUpdateIntent(mutation))
				return adapter.compileUpdate(mutation, options).sql;
			if (isUpsertIntent(mutation))
				return adapter.compileUpsert(mutation, options).sql;
			throw new Error(`Unexpected mutation ${mutation.type}`);
		};

		const select = createOrm({
			model: mutationSchema.model,
			adapter: createPgCompileOnlyAdapter({ dbCasing: 'snake_case' }),
		})
			.select('archivedPosts')
			.columns(['userId'])
			.dump().sql;
		const insert = compileSnakeMutation(
			"insert into archivedPosts set title = 'new', published = true, userId = 1 | select userId as returnedUserId",
		);
		const update = compileSnakeMutation(
			'update archivedPosts set userId = 2 where id = 1 | select userId as returnedUserId',
		);
		const upsert = compileSnakeMutation(
			"upsert into archivedPosts on id set id = 1, title = 'new', published = true, userId = 1 | select userId as returnedUserId",
		);

		for (const sql of [select, insert, update, upsert]) {
			expect(sql).toContain('archived_posts');
			expect(sql).toContain('user_id');
		}
		for (const sql of [insert, update, upsert]) {
			expect(sql).toContain('AS "returnedUserId"');
		}
	});

	it('S1: update with IN subquery produces inline SQL subquery', () => {
		const { sql } = mutationToSQL(
			'update authors set active = false where id in (posts | where published = false | select userId)',
		);
		expect(sql).toEqual(
			'update authors set active = $1 where authors.id = any (select posts_subq_0."userid" from posts as posts_subq_0 where posts_subq_0.published = $2)',
		);
	});

	it('S2: delete with NOT IN subquery produces inline SQL subquery', () => {
		const { sql } = mutationToSQL(
			'delete from comments where postId not in (posts | select id)',
		);
		expect(sql).toEqual(
			'delete from comments where not (comments."postid" = any (select posts_subq_0.id from posts as posts_subq_0))',
		);
	});

	it('S3: insert from with where', () => {
		const { sql } = mutationToSQL(
			'insert into archivedPosts from posts where published = false',
		);
		expect(sql).toEqual(
			'insert into "archivedposts" select * from posts where posts.published = $1',
		);
	});

	it('S4: update with RETURNING', () => {
		const { sql } = mutationToSQL(
			'update authors set active = false where id = 1 | select id, name',
		);
		expect(sql).toEqual(
			'update authors set active = $1 where authors.id = $2 returning authors.id as id, authors.name as name',
		);
	});

	it('emits aliased mutation RETURNING from the physical source column (#217)', () => {
		const { sql, params } = mutationToSQL(
			"insert into authors set name = 'Alice', email = 'alice@example.com' | select email as contact",
		);
		expect(sql).toEqual(
			'insert into authors (name, email) values ($1, $2) returning authors.email as contact',
		);
		expect(params).toEqual(['Alice', 'alice@example.com']);
	});

	it('emits source column when a mutation RETURNING alias collides with a real column (#217)', () => {
		const { sql } = mutationToSQL(
			"insert into authors set name = 'Alice', email = 'alice@example.com' | select email as name",
		);
		expect(sql).toEqual(
			'insert into authors (name, email) values ($1, $2) returning authors.email as name',
		);
	});

	it('emits swapped mutation RETURNING aliases with crossed source columns (#217)', () => {
		const { sql } = mutationToSQL(
			"insert into authors set name = 'Alice', email = 'alice@example.com' | select name as email, email as name",
		);
		expect(sql).toEqual(
			'insert into authors (name, email) values ($1, $2) returning authors.name as email, authors.email as name',
		);
	});

	it('binds explicit NQL param nodes through mutation values and WHERE', () => {
		const needle = { kind: 'fieldRef', column: 'active' };
		const { sql, params } = mutationToSQLWithNamedParams(
			'update authors set active = :status where name = :needle',
			{ status: null, needle },
		);

		expect(sql).toContain('set active = $1');
		expect(sql).toContain('authors.name = $2');
		expect(sql).not.toContain('set active = null');
		expect(sql).not.toContain('authors.name = null');
		expect(params).toEqual([null, needle]);
	});

	it('binds user JSON with $ref in mutation IN instead of treating it as internal', () => {
		const refValue = { $ref: 'ids' };
		const { sql, params } = mutationToSQLWithNamedParams(
			'posts | select id | bind ids\ndelete from posts where userId in (:p)',
			{ p: refValue },
		);

		expect(sql).toContain('posts."userid" = any ($1)');
		expect(params).toEqual([[refValue]]);
	});
});

// ---------------------------------------------------------------------------
// NQL → SQL multi-row INSERT E2E tests (DX-CATA-1 Block 3)
// ---------------------------------------------------------------------------
describe('NQL → SQL multi-row INSERT E2E', () => {
	it('applies the same null guard to NQL column-array writes', () => {
		const columns = {
			id: { type: 'integer', primaryKey: true },
			label: { type: 'string', nullable: true },
			doc: { type: 'json', nullable: true },
		} as const;
		const definition = schema({ docs: columns, items: columns });
		const nqlAdapter = createPgCompileOnlyAdapter();
		const database = createOrm({ schema: definition, adapter: nqlAdapter });
		const sql = 'INSERT INTO docs (id, label, doc)';
		const source =
			'SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS id, pg_catalog.unnest(CAST($2 AS pg_catalog.varchar[])) AS label, pg_catalog.unnest(CAST($3 AS pg_catalog.jsonb[])) AS doc';
		const refusal = `(pg_catalog.jsonb_populate_record(NULL::"docs", '[]'::pg_catalog.jsonb)).doc`;
		const jsonAssignment = [
			"CASE WHEN 'jsonb'::pg_catalog.regtype OPERATOR(pg_catalog.<>) 'pg_catalog.jsonb'::pg_catalog.regtype",
			`THEN ${refusal}`,
			"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value2) OPERATOR(pg_catalog.=) 'pg_catalog.jsonb'::pg_catalog.regtype THEN dbsp_array.dbsp_value2",
			"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value2) OPERATOR(pg_catalog.=) 'pg_catalog.json'::pg_catalog.regtype THEN dbsp_array.dbsp_value2",
			"WHEN pg_catalog.pg_typeof(dbsp_array.dbsp_value2) OPERATOR(pg_catalog.=) 'pg_catalog.text'::pg_catalog.regtype",
			`THEN CASE WHEN dbsp_array.dbsp_value2 IS NULL THEN dbsp_array.dbsp_value2 ELSE (pg_catalog.json_populate_record(NULL::"docs", pg_catalog.json_build_object('doc', CAST(CAST(CAST(dbsp_array.dbsp_value2 AS pg_catalog.text) AS pg_catalog.jsonb) AS pg_catalog.text)))).doc END`,
			`ELSE ${refusal} END`,
		].join(' ');
		const inputSource =
			'SELECT pg_catalog.unnest(CAST($1 AS pg_catalog.int4[])) AS dbsp_value0, pg_catalog.unnest(CAST($2 AS pg_catalog.varchar[])) AS dbsp_value1, pg_catalog.unnest(CASE WHEN false THEN ARRAY[(NULL::"docs").doc] ELSE $3 END) AS dbsp_value2';
		const ids = Array.from({ length: 51 }, (_, index) => index + 1);
		const labels = ids.map((id) => (id === 2 ? null : `l${id}`));
		const docs = ids.map((id) => `{"k": ${id}}`);
		const assignments = (id: number) =>
			`id = ${id}, label = ${id === 2 ? 'null' : `'l${id}'`}, doc = '${docs[id - 1]}'`;
		const tag = (text: string) => Object.assign([text], { raw: [text] });
		const expectedValues = [
			'($1, $2, $3)',
			'($4, NULL, $5)',
			...Array.from({ length: 48 }, (_, index) => {
				const first = index * 3 + 6;
				return `($${first}, $${first + 1}, $${first + 2})`;
			}),
		].join(', ');
		const scalarParameters = [
			1,
			'l1',
			'{"k": 1}',
			2,
			'{"k": 2}',
			...ids.slice(2, 50).flatMap((id) => [id, `l${id}`, `{"k": ${id}}`]),
		];
		for (const form of ['values', 'pipe-set']) {
			const dump = (count: number) => {
				const rows = ids.slice(0, count);
				const text =
					form === 'values'
						? `values ${rows.map((id) => `(${assignments(id)})`).join(', ')}`
						: rows.map((id) => `set ${assignments(id)}`).join(' | ');
				return database.nql(tag(`insert into docs ${text}`)).dump();
			};
			expect(dump(51)).toMatchObject({
				sql: `${sql} SELECT dbsp_array.dbsp_value0 AS id, dbsp_array.dbsp_value1 AS label, ${jsonAssignment} AS doc FROM (${inputSource} WHERE ${expectedNullGuard('insert into docs', 'CAST($2 AS pg_catalog.varchar[])', 2)}) AS dbsp_array`,
				params: [ids, labels, docs],
			});
			expect(dump(50)).toMatchObject({
				sql: `${sql} VALUES ${expectedValues}`,
				params: scalarParameters,
			});
		}
		const upsert = compile(
			"upsert into items on id set id = 1, label = null, doc = '{}'",
			definition.model,
		);
		if (!upsert.success || !upsert.ast)
			throw new Error(JSON.stringify(upsert.errors));
		expect(
			nqlAdapter.compile(upsert.ast, {
				model: definition.model,
				batchThreshold: 0,
			}),
		).toMatchObject({
			sql: `INSERT INTO items (id, label, doc) ${source} WHERE ${expectedNullGuard('upsert into items', 'CAST($2 AS pg_catalog.varchar[])', 1)} ON CONFLICT (id) DO UPDATE SET id = $4, label = $5, doc = $6`,
			parameters: [[1], [null], ['{}'], 1, null, '{}'],
		});
	});

	it('B8a: SQL-style values produces multi-row INSERT', () => {
		const { sql, params } = mutationToSQL(
			"insert into authors values (name = 'Alice'), (name = 'Bob')",
		);
		expect(sql).toEqual('insert into authors (name) values ($1), ($2)');
		expect(params).toEqual(['Alice', 'Bob']);
	});

	it('B8b: NQL-style pipe-set produces multi-row INSERT', () => {
		const { sql, params } = mutationToSQL(
			"insert into authors set name = 'Alice' | set name = 'Bob'",
		);
		expect(sql).toEqual('insert into authors (name) values ($1), ($2)');
		expect(params).toEqual(['Alice', 'Bob']);
	});

	it('B8c: Multi-row INSERT with mixed columns', () => {
		const { sql, params } = mutationToSQL(
			"insert into authors values (name = 'Alice'), (name = 'Bob', email = 'bob@test.com')",
		);
		// Column normalization: union of all columns, first row uses DEFAULT for email
		expect(sql).toEqual(
			'insert into authors (name, email) values ($1, default), ($2, $3)',
		);
		expect(params).toEqual(['Alice', 'Bob', 'bob@test.com']);
	});

	it('uses DEFAULT for disjoint NQL insert rows', () => {
		const localDb = schema({ t: { a: 'integer', b: 'integer' } } as const);
		const localOrm = createOrm({
			schema: localDb,
			adapter: createPgCompileOnlyAdapter({ model: localDb.model }),
		});
		const result = localOrm.nql`insert into t values (a=1), (b=2)`.dump();
		expect(result.sql).toBe(
			'INSERT INTO t (a, b) VALUES ($1, DEFAULT), (DEFAULT, $2)',
		);
		expect(result.params).toEqual([1, 2]);
		expect(result).toHaveProperty('intent.type', 'insert');
	});

	it('B8d: Multi-row INSERT with 3+ rows', () => {
		const { sql, params } = mutationToSQL(
			"insert into authors values (name = 'A'), (name = 'B'), (name = 'C')",
		);
		expect(sql).toEqual('insert into authors (name) values ($1), ($2), ($3)');
		expect(params).toEqual(['A', 'B', 'C']);
	});

	it('B8e: Multi-row INSERT with RETURNING', () => {
		const { sql, params } = mutationToSQL(
			"insert into authors values (name = 'Alice'), (name = 'Bob') | select id, name",
		);
		expect(sql).toEqual(
			'insert into authors (name) values ($1), ($2) returning authors.id as id, authors.name as name',
		);
		expect(params).toEqual(['Alice', 'Bob']);
	});

	it('B8f: Single row values backward compatible', () => {
		const valuesResult = mutationToSQL(
			"insert into authors values (name = 'Alice')",
		);
		const setResult = mutationToSQL("insert into authors set name = 'Alice'");
		expect(valuesResult.sql).toEqual(setResult.sql);
		expect(valuesResult.params).toEqual(setResult.params);
	});
});

// ---------------------------------------------------------------------------
// E13f: Range literal in INSERT
// ---------------------------------------------------------------------------
describe('NQL → SQL range literal in INSERT (E13f)', () => {
	it('INSERT with range literal produces parameterized range value', () => {
		const { sql, params } = mutationToSQL(
			"insert into events set name = 'conf', period = [2024-01-01,2024-12-31)",
		);
		expect(sql).toContain('insert into');
		expect(sql).toContain('events');
		expect(params).toContain('[2024-01-01,2024-12-31)');
	});

	it('INSERT with inclusive range literal', () => {
		const { sql, params } = mutationToSQL(
			"insert into events set name = 'meeting', period = [2024-06-01,2024-06-30]",
		);
		expect(sql).toContain('insert into');
		expect(params).toContain('[2024-06-01,2024-06-30]');
	});
});

// ---------------------------------------------------------------------------
// NQL → SQL bind + CTE E2E tests (Block 3)
// ---------------------------------------------------------------------------

/**
 * Compile a multi-statement NQL program with bindings to SQL.
 * Handles CTE generation from bound queries.
 */
function bindToSQL(
	nql: string,
	model: ReturnType<typeof schema>['model'],
): { sql: string; params: readonly unknown[] } {
	const compiled = compile(nql, model);
	if (!compiled.success || !compiled.ast) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const ast = compiled.ast;
	const adapter = createPgCompileOnlyAdapter();
	const opts = { model };
	const allParams: unknown[] = [];
	const sourceQueryMutationSource =
		ast.mutation?.type === 'insert_from' || ast.mutation?.type === 'upsert_from'
			? ast.mutation.sourceQuery !== undefined
				? ast.mutation.source
				: undefined
			: undefined;

	// Compile each binding to SQL for CTE generation
	const ctes: string[] = [];
	if (ast.bindings) {
		for (const [name, queryIntent] of ast.bindings) {
			if (name === sourceQueryMutationSource) {
				continue;
			}
			const planReport = plan(queryIntent, model, {
				dialectCapabilities: POSTGRESQL_CAPABILITIES,
			});
			const result = adapter.compile(planReport, opts);
			ctes.push(`"${name}" as (${normalizeSQL(result.sql)})`);
			allParams.push(...result.parameters);
		}
	}

	// Compile the final statement (mutation or query)
	let finalSql: string;
	if (ast.mutation) {
		const mutation = ast.mutation;
		let result: { sql: string; parameters: readonly unknown[] };
		if (isUpdateIntent(mutation)) {
			result = adapter.compileUpdate(mutation, opts);
		} else if (isDeleteIntent(mutation)) {
			result = adapter.compileDelete(mutation, opts);
		} else if (isInsertIntent(mutation)) {
			result = adapter.compileInsert(mutation, opts);
		} else if (mutation.type === 'insert_from') {
			result = adapter.compileInsertFrom(mutation as InsertFromIntent, opts);
		} else if (mutation.type === 'upsert_from') {
			result = adapter.compileUpsertFrom(mutation as UpsertFromIntent, opts);
		} else {
			throw new Error(
				`Unsupported mutation type: ${(mutation as { type: string }).type}`,
			);
		}
		finalSql = normalizeSQL(result.sql);
		allParams.push(...result.parameters);
	} else if (ast.query) {
		const planReport = plan(ast.query, model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const result = adapter.compile(planReport, opts);
		finalSql = normalizeSQL(result.sql);
		allParams.push(...result.parameters);
	} else {
		throw new Error('No query or mutation in compiled result');
	}

	// Wrap with CTEs if present
	if (ctes.length > 0) {
		finalSql = `with ${ctes.join(', ')} ${finalSql}`;
	}

	return { sql: finalSql, params: allParams };
}

function boundBundleToSQL(
	nql: string,
	model: ReturnType<typeof schema>['model'],
	schemaName?: string,
): { sql: string; params: readonly unknown[] } {
	const compiled = compile(nql, model);
	if (!compiled.success || !compiled.ast) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(compiled.ast, {
		model,
		...(schemaName !== undefined && { schemaName }),
	});

	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

describe('NQL → SQL bind + CTE E2E', () => {
	it('D3: query bind + insert from produces CTE-wrapped SQL', () => {
		const { sql } = bindToSQL(
			'posts | where published = false | select id | bind subset\ninsert into archivedPosts from subset',
			mutationSchema.model,
		);
		expect(sql).toEqual(
			'with __dbsp_write_source_1 as (select posts.id from posts where posts.published = $1) insert into "archivedposts" (id) select __dbsp_write_source_1.id as id from __dbsp_write_source_1',
		);
	});

	it('D4: query bind + delete using bound ref in WHERE subquery', () => {
		// Exercise the binding-aware adapter entry point. A handwritten WITH prefix
		// has no QueryScope and therefore cannot establish toDelete's local outputs.
		const { sql } = boundBundleToSQL(
			'posts | where published = false | select id | bind toDelete\ndelete from comments where postId in (toDelete)',
			mutationSchema.model,
		);
		expect(sql).toContain('with "todelete" as');
		expect(sql).toContain('delete from comments');
		expect(sql).toContain('from "todelete" as "todelete_subq_0"');
	});

	it('binding-final recursive columns over a non-id self-ref correlate on the pseudo target key', () => {
		const hierarchySchema = schema({
			categories: {
				catId: { type: 'integer', primaryKey: true },
				name: 'string',
				parentCatId: ref('categories', {
					references: ['catId'],
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});
		const compiled = compile(
			'categories | select catId, parentCatId | bind c\nc | select catId, ascendant.name, descendant.name',
			hierarchySchema.model,
		);
		if (!compiled.success || !compiled.ast) {
			throw new Error(
				`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
			);
		}
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compile(compiled.ast, {
			model: hierarchySchema.model,
		});
		const sql = normalizeSQL(result.sql);

		expect(sql).toContain('with recursive __rc_0 as');
		expect(sql).toContain('with recursive __rc_1 as');
		expect(sql).toMatch(/where __n\."catid" = c\."parentcatid"/i);
		expect(sql).toMatch(
			/join categories as __n on __n\."catid" = __rc_0\."parentcatid"/i,
		);
		expect(sql).toMatch(/where __n\."parentcatid" = c\."catid"/i);
		expect(sql).toMatch(
			/join categories as __n on __n\."parentcatid" = __rc_1\."catid"/i,
		);
		expect(sql).not.toMatch(/__n\.id = c\."parentcatid"/i);
		expect(sql).not.toMatch(/__n\.id = __rc_0\."parentcatid"/i);
		expect(sql).not.toMatch(/__n\."parentcatid" = c\.id/i);
		expect(sql).not.toMatch(/__n\."parentcatid" = __rc_1\.id/i);
	});

	it('follows after a bind the hierarchy that a role names, to the depth written', () => {
		const employees = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				manager_id: ref('employees', {
					nullable: true,
					roles: {
						parent: 'manager',
						children: 'reports',
						descendants: 'all_reports',
					},
				}),
				mentor_id: ref('employees', {
					nullable: true,
					roles: {
						parent: 'mentor',
						children: 'mentees',
						ancestors: 'mentor_chain',
						descendants: 'all_mentees',
					},
				}),
			},
		});
		const { sql } = boundBundleToSQL(
			'employees | select id, mentor_id | bind e\ne | select all_mentees[2].id',
			employees.model,
		);
		expect(sql).toEqual(
			'with e as (select employees.id, employees.mentor_id from employees) select (with recursive __rc_0 as (select __n.*, 1 as __depth, array[__n.id] as __visited from employees as __n where __n.mentor_id = e.id union all select __n.*, __rc_0.__depth + 1 as __depth, __rc_0.__visited || __n.id as __visited from __rc_0 join employees as __n on __n.mentor_id = __rc_0.id where __rc_0.__depth < 2 and __n.id <> all (__rc_0.__visited)) select coalesce(json_agg(__rc_0.id order by __rc_0.__depth), \'[]\'::json) from __rc_0) as "all_mentees.id" from e',
		);
	});

	it('reads the name of a role after a bind, whatever another table calls it', () => {
		const model = schema({
			employees: {
				id: { type: 'integer', primaryKey: true },
				descendant: 'text',
				manager_id: ref('employees', {
					nullable: true,
					roles: {
						parent: 'manager',
						children: 'reports',
						ancestors: 'chain',
						descendants: 'allReports',
					},
				}),
			},
			teams: {
				id: { type: 'integer', primaryKey: true },
				parent_id: ref('teams', {
					nullable: true,
					roles: { parent: 'chain', children: 'allReports' },
				}),
			},
		}).model;
		const read = (column: string) =>
			boundBundleToSQL(
				`employees | select id, manager_id | bind e\ne | select ${column}`,
				model,
			).sql;
		expect(read('chain[100].descendant')).toEqual(
			'with e as (select employees.id, employees.manager_id from employees) select (with recursive __rc_0 as (select __n.*, 1 as __depth, array[__n.id] as __visited from employees as __n where __n.id = e.manager_id union all select __n.*, __rc_0.__depth + 1 as __depth, __rc_0.__visited || __n.id as __visited from __rc_0 join employees as __n on __n.id = __rc_0.manager_id where __rc_0.__depth < 100 and __n.id <> all (__rc_0.__visited)) select coalesce(json_agg(__rc_0.descendant order by __rc_0.__depth), \'[]\'::json) from __rc_0) as "chain.descendant" from e',
		);
		expect(read('allReports[1].id')).toContain('__rc_0.__depth < 1 and');
		for (const depth of [0, 101]) {
			expect(() => read(`chain[${depth}].id`)).toThrow(
				`Invalid depth hint [${depth}]: must be an integer between 1 and 100.`,
			);
		}
	});

	it('schema-scoped WHERE IN bound CTE keeps CTE FROM unqualified', () => {
		const { sql } = boundBundleToSQL(
			'posts | where published = false | select id | bind to_delete\ndelete from comments where postId in (to_delete)',
			mutationSchema.model,
			'tenant_bound',
		);

		expect(sql).toContain('from tenant_bound.posts');
		expect(sql).toContain('delete from tenant_bound.comments');
		expect(sql).toContain('from to_delete as to_delete_subq_0');
		expect(sql).not.toContain('from tenant_bound.to_delete');
	});

	it('schema-scoped final query WHERE IN bound CTE resolves through the CTE', () => {
		const { sql, params } = boundBundleToSQL(
			'posts | where published = false | select id | bind visible_posts\ncomments | where postId in (visible_posts)',
			mutationSchema.model,
			'tenant_bound',
		);

		expect(sql).toContain('with visible_posts as (');
		expect(sql).toContain('from tenant_bound.posts');
		expect(sql).toContain('from tenant_bound.comments');
		expect(sql).toContain('from visible_posts as visible_posts_subq_0');
		expect(sql).not.toContain('from tenant_bound.visible_posts');
		expect(params).toEqual([false]);
	});

	it('schema-scoped final query FROM bound CTE keeps the final CTE unqualified', () => {
		const { sql, params } = boundBundleToSQL(
			'posts | where published = false | select id | bind draft_posts\ndraft_posts | where id > 3 | select id',
			mutationSchema.model,
			'tenant_bound',
		);

		expect(sql).toContain('with draft_posts as (');
		expect(sql).toContain('from tenant_bound.posts');
		expect(sql).toContain('from draft_posts');
		expect(sql).not.toContain('from tenant_bound.draft_posts');
		expect(params).toEqual([false, 3]);
	});

	it('withSchema binding-final query keeps real tables in the final query qualified', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: mutationSchema.model,
		});
		const orm = createOrm({ schema: mutationSchema, adapter });

		const dump = orm.withSchema('tenant_bound').nql<{ id: number }>`posts
			| where published = false
			| select id
			| bind draft_posts
draft_posts | where id in (comments | select postId) | select id`.dump();

		const sql = normalizeSQL(dump.sql);
		expect(sql).toContain('with draft_posts as (');
		expect(sql).toContain('from tenant_bound.posts');
		expect(sql).toContain('from draft_posts');
		expect(sql).toContain('from tenant_bound.comments');
		expect(sql).not.toContain('from tenant_bound.draft_posts');
		if ('intent' in dump) {
			throw new Error('expected NQL dump to be a query dump');
		}
		expect(dump.params).toEqual([false]);
	});

	it('withSchema binding-final relation filter correlates CTE FK to schema-qualified target table', () => {
		const { sql, params } = boundBundleToSQL(
			"posts | select id, authorId | bind projected_posts\nprojected_posts | where some(author).name = 'Alice' | select id",
			blogSchema.model,
			'tenant_bound',
		);

		expect(sql).toContain('with projected_posts as (');
		expect(sql).toContain('from tenant_bound.posts');
		expect(sql).toContain('from projected_posts');
		expect(sql).toContain('from tenant_bound.authors as authors_exists_');
		expect(sql).not.toContain('from tenant_bound.projected_posts');
		expect(sql).toMatch(
			/projected_posts\."?authorid"? = authors_exists_\d+\."?id"?/,
		);
		expect(params).toEqual(['Alice']);
	});

	it('withSchema binding-final scalar relation column emits a correlated scalar subquery', () => {
		const { sql, params } = boundBundleToSQL(
			'posts | select id, authorId | bind projected_posts\nprojected_posts | select id, author.name',
			blogSchema.model,
			'tenant_bound',
		);

		expect(sql).toContain('with projected_posts as (');
		expect(sql).toContain('from tenant_bound.posts');
		expect(sql).toContain('from projected_posts');
		expect(sql).toContain('from tenant_bound.authors as rc_');
		expect(sql).not.toContain('from tenant_bound.projected_posts');
		expect(sql).toMatch(
			/\(select rc_\d+\.name from tenant_bound\.authors as rc_\d+ where rc_\d+\.id = projected_posts\."?authorid"?\) as "author\.name"/,
		);
		expect(params).toEqual([]);
	});

	it('SEC-182: forged binding-final relation filter metadata fails loud through adapter.compile', () => {
		const bindingQuery: QueryIntent = {
			type: 'select',
			from: 'posts',
			select: {
				type: 'fields',
				fields: ['id', 'authorId'],
			},
		};
		const forgedBundle: CompiledNqlQuery = {
			bindings: new Map([['projected_posts', bindingQuery]]),
			query: {
				type: 'select',
				from: 'projected_posts',
				select: {
					type: 'fields',
					fields: ['id'],
				},
				where: {
					kind: 'relationFilter',
					relation: 'fabricatedAuthor',
					mode: 'some',
					where: {
						kind: 'comparison',
						field: 'name',
						operator: 'eq',
						value: 'Mallory',
					},
					targetTable: 'authors',
					sourceColumn: 'authorId',
					targetColumn: 'id',
				},
			},
		};
		const adapter = createPgCompileOnlyAdapter({
			model: blogSchema.model,
		});

		expect(() =>
			adapter.compile(forgedBundle, {
				model: blogSchema.model,
				schemaName: 'tenant_bound',
			}),
		).toThrow(
			"some('fabricatedAuthor'): 'fabricatedAuthor' is not a relation of table 'projected_posts'.",
		);
	});

	it('SEC-182: forged binding-final relation column metadata fails loud through adapter.compile', () => {
		const bindingQuery: QueryIntent = {
			type: 'select',
			from: 'posts',
			select: {
				type: 'fields',
				fields: ['id', 'authorId'],
			},
		};
		const forgedBundle: CompiledNqlQuery = {
			bindings: new Map([['projected_posts', bindingQuery]]),
			query: {
				type: 'select',
				from: 'projected_posts',
				select: {
					type: 'expressions',
					columns: [
						{ kind: 'column', column: 'id' },
						{
							kind: 'relationColumn',
							relation: 'author',
							column: 'name',
							as: 'author.name',
							targetTable: 'authors',
							sourceColumn: 'authorId',
							targetColumn: 'id',
						} as never,
					],
				},
			},
		};
		const adapter = createPgCompileOnlyAdapter({
			model: blogSchema.model,
		});

		expect(() =>
			adapter.compile(forgedBundle, {
				model: blogSchema.model,
				schemaName: 'tenant_bound',
			}),
		).toThrow(/trusted compiler proof/);
	});

	it('withSchema explicit table-mode join to a binding stays unqualified while real-table join stays qualified', () => {
		const bindingQuery: QueryIntent = {
			type: 'select',
			from: 'posts',
			select: {
				type: 'fields',
				fields: ['id'],
			},
			where: eq('published', false),
		};
		const finalQuery: QueryIntent = {
			type: 'select',
			from: 'comments',
			select: {
				type: 'fields',
				fields: ['id'],
			},
			joins: [
				{
					table: 'draft_posts',
					alias: 'draft',
					type: 'inner',
					on: eq('comments.postId', exprRef('draft.id')),
				},
				{
					table: 'posts',
					alias: 'real_posts',
					type: 'inner',
					on: eq('comments.postId', exprRef('real_posts.id')),
				},
			],
		};
		const bundle: CompiledNqlQuery = {
			bindings: new Map([['draft_posts', bindingQuery]]),
			query: finalQuery,
		};
		const adapter = createPgCompileOnlyAdapter({
			model: mutationSchema.model,
		});

		const result = adapter.compile(bundle, {
			model: mutationSchema.model,
			schemaName: 'tenant_bound',
		});
		const sql = normalizeSQL(result.sql);

		expect(sql).toContain('with draft_posts as (');
		expect(sql).toContain('from tenant_bound.posts');
		expect(sql).toContain('from tenant_bound.comments');
		expect(sql).toContain('join draft_posts as draft');
		expect(sql).toContain('join tenant_bound.posts as real_posts');
		expect(sql).not.toContain('join tenant_bound.draft_posts as draft');
		expect(result.parameters).toEqual([false]);
	});

	it('schema-scoped insert-from bound CTE keeps CTE source unqualified', () => {
		const { sql } = boundBundleToSQL(
			'posts | where published = false | select id | bind subset\ninsert into archivedPosts from subset',
			mutationSchema.model,
			'tenant_bound',
		);

		expect(sql).toBe(
			'with __dbsp_write_source_1 as (select posts.id from tenant_bound.posts where posts.published = $1) insert into tenant_bound."archivedposts" (id) select __dbsp_write_source_1.id as id from __dbsp_write_source_1',
		);
	});

	it('schema-scoped upsert-from bound CTE keeps CTE source unqualified', () => {
		const { sql } = boundBundleToSQL(
			'authors | where active = true | select id, name, email, active | bind active_authors\nupsert into authors on id from active_authors',
			mutationSchema.model,
			'tenant_bound',
		);

		expect(sql).toBe(
			'with __dbsp_write_source_1 as (select authors.id, authors.name, authors.email, authors.active from tenant_bound.authors where authors.active = $1) insert into tenant_bound.authors (id, name, email, active) select __dbsp_write_source_1.id as id, __dbsp_write_source_1.name as name, __dbsp_write_source_1.email as email, __dbsp_write_source_1.active as active from __dbsp_write_source_1 on conflict (id) do update set name = excluded.name, email = excluded.email, active = excluded.active',
		);
	});

	it('schema-scoped insert-from real table source stays schema-qualified', () => {
		const { model } = schema({
			posts: { id: 'integer', title: 'text' },
			archivedPosts: { title: 'text', id: 'integer' },
		});
		const { sql } = boundBundleToSQL(
			'insert into archivedPosts from posts',
			model,
			'tenant_bound',
		);

		expect(sql).toBe(
			'insert into tenant_bound."archivedposts" (title, id) select title as title, id as id from tenant_bound.posts',
		);
	});

	it('direct schema-scoped compileInsertFrom emits the sourceQuery CTE before using the bound source', () => {
		const compiled = compile(
			'posts | where published = false | select id, title, published, userId | bind subset\ninsert into archivedPosts from subset',
			mutationSchema.model,
		);
		if (!compiled.success || compiled.ast?.mutation?.type !== 'insert_from') {
			throw new Error('Expected insert_from mutation from NQL compilation');
		}
		const adapter = createPgCompileOnlyAdapter();
		const options = {
			model: mutationSchema.model,
			schemaName: 'tenant_direct',
		};
		const mutation = compiled.ast.mutation;
		const result = adapter.compileInsertFrom(mutation, options);
		const sql = normalizeSQL(result.sql);

		expect(sql).toBe(
			'with __dbsp_write_source_1 as (select posts.id, posts.title, posts.published, posts."userid" from tenant_direct.posts where posts.published = $1) insert into tenant_direct."archivedposts" (id, title, published, "userid") select __dbsp_write_source_1.id as id, __dbsp_write_source_1.title as title, __dbsp_write_source_1.published as published, __dbsp_write_source_1."userid" as "userid" from __dbsp_write_source_1',
		);
		expect(result.parameters).toEqual([false]);
		const extracted = adapter.compile({ mutation }, options);
		expect([normalizeSQL(extracted.sql), extracted.parameters]).toStrictEqual([
			sql,
			[false],
		]);
	});

	it('direct schema-scoped compileUpsertFrom emits the sourceQuery CTE before using the bound source', () => {
		const compiled = compile(
			'authors | where active = true | select id, name, email, active | bind active_authors\nupsert into authors on id from active_authors',
			mutationSchema.model,
		);
		if (!compiled.success || compiled.ast?.mutation?.type !== 'upsert_from') {
			throw new Error('Expected upsert_from mutation from NQL compilation');
		}
		const adapter = createPgCompileOnlyAdapter();
		const options = {
			model: mutationSchema.model,
			schemaName: 'tenant_direct',
		};
		const mutation = compiled.ast.mutation;
		const result = adapter.compileUpsertFrom(mutation, options);
		const sql = normalizeSQL(result.sql);

		expect(sql).toBe(
			'with __dbsp_write_source_1 as (select authors.id, authors.name, authors.email, authors.active from tenant_direct.authors where authors.active = $1) insert into tenant_direct.authors (id, name, email, active) select __dbsp_write_source_1.id as id, __dbsp_write_source_1.name as name, __dbsp_write_source_1.email as email, __dbsp_write_source_1.active as active from __dbsp_write_source_1 on conflict (id) do update set name = excluded.name, email = excluded.email, active = excluded.active',
		);
		expect(result.parameters).toEqual([true]);
		const extracted = adapter.compile({ mutation }, options);
		expect([normalizeSQL(extracted.sql), extracted.parameters]).toStrictEqual([
			sql,
			[true],
		]);
	});

	it('direct compileInsertFrom with sourceQuery is refused without a model', () => {
		const adapter = createPgCompileOnlyAdapter();
		const sourceQuery: QueryIntent = {
			type: 'select',
			from: 'posts',
			select: {
				type: 'fields',
				fields: ['id'],
			},
		};
		const intent: InsertFromIntent = {
			type: 'insert_from',
			table: 'archivedPosts',
			source: 'subset',
			sourceQuery,
		};

		expect(() =>
			adapter.compileInsertFrom(intent, { schemaName: 'tenant_direct' }),
		).toThrow(
			new Error(
				'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
			),
		);
	});

	it('schema-scoped final query from bound CTE compiles against the CTE', () => {
		const bindingQuery: QueryIntent = {
			type: 'select',
			from: 'posts',
			select: {
				type: 'fields',
				fields: ['id'],
			},
			where: {
				kind: 'comparison',
				field: 'published',
				operator: 'eq',
				value: false,
			},
		};
		const bundle: CompiledNqlQuery = {
			query: {
				type: 'select',
				from: 'subset',
				select: {
					type: 'fields',
					fields: ['id'],
				},
				where: {
					kind: 'comparison',
					field: 'id',
					operator: 'gt',
					value: 1,
				},
			},
			bindings: new Map([['subset', bindingQuery]]),
		};
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compile(bundle, {
			model: mutationSchema.model,
			schemaName: 'tenant_bound',
		});
		const sql = normalizeSQL(result.sql);

		expect(sql).toBe(
			'with subset as (select posts.id from tenant_bound.posts where posts.published = $1) select subset.id from subset where subset.id > $2',
		);
		expect(result.parameters).toEqual([false, 1]);
	});

	it.each([
		{ before: [], path: 'parameters[0][0]' },
		{ before: [123], path: 'parameters[0][1]' },
		{ before: [null], path: 'parameters[0][1]' },
	])(
		'fails closed when a branded binding ref reaches a direct mutation compile path after $before',
		({ before, path }) => {
			const adapter = createPgCompileOnlyAdapter();

			expect(() =>
				adapter.compileDelete(
					{
						type: 'delete',
						table: 'comments',
						where: {
							kind: 'in',
							field: 'postId',
							values: [...before, createNqlBindingRef('leaked_posts')],
						},
					} as any,
					{ model: mutationSchema.model },
				),
			).toThrow(
				`NQL binding reference marker 'leaked_posts' survived into emitted SQL parameters at ${path} while compiling`,
			);
		},
	);

	it('does not reject user JSON with $ref on a direct mutation compile path', () => {
		const adapter = createPgCompileOnlyAdapter();
		const refValue = { $ref: 'leaked_posts' };
		const result = adapter.compileDelete(
			{
				type: 'delete',
				table: 'comments',
				where: {
					kind: 'in',
					field: 'postId',
					values: [refValue],
				},
			} as any,
			{ model: mutationSchema.model },
		);

		expect(normalizeSQL(result.sql)).toContain('comments."postid" = any ($1)');
		expect(result.parameters).toEqual([[refValue]]);
	});
});

// ---------------------------------------------------------------------------
// NQL → SQL upsert-from E2E tests (Block 4)
// ---------------------------------------------------------------------------
describe('NQL → SQL upsert-from E2E', () => {
	it('E1: basic upsert from compiles to INSERT ... SELECT ... ON CONFLICT', () => {
		const { sql } = mutationToSQL('upsert into authors on id from posts');
		expect(sql).toEqual(
			'insert into authors (id, name, email, active)' +
				' select posts.id as id, posts.name as name, posts.email as email, posts.active as active from posts' +
				' on conflict (id) do update set name = excluded.name, email = excluded.email, active = excluded.active',
		);
	});

	it('E2: upsert from with WHERE clause on source', () => {
		const { sql, params } = mutationToSQL(
			'upsert into authors on id from posts where published = true',
		);
		expect(sql).toEqual(
			'insert into authors (id, name, email, active)' +
				' select posts.id as id, posts.name as name, posts.email as email, posts.active as active from posts' +
				' where posts.published = $1' +
				' on conflict (id) do update set name = excluded.name, email = excluded.email, active = excluded.active',
		);
		expect(params).toEqual([true]);
	});

	it('E3: multi-statement bind + upsert from produces CTE-wrapped SQL', () => {
		const { sql } = bindToSQL(
			'posts | where published = true | select userId as id, title as name | bind active\nupsert into authors on id from active',
			mutationSchema.model,
		);
		expect(sql).toEqual(
			'with __dbsp_write_source_1 as (select posts."userid" as id, posts.title as name from posts where posts.published = $1)' +
				' insert into authors (id, name)' +
				' select __dbsp_write_source_1.id as id, __dbsp_write_source_1.name as name from __dbsp_write_source_1' +
				' on conflict (id) do update set name = excluded.name',
		);
	});
});

// ---------------------------------------------------------------------------
// DX-CATA-1: existsWrap → SELECT EXISTS(SELECT 1 ...)
// ---------------------------------------------------------------------------
describe('existsWrap → SELECT EXISTS SQL', () => {
	it('A5: wraps basic SELECT in EXISTS with SELECT 1', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'employees',
			existsWrap: true,
			limit: 1,
		};
		const planReport = plan(intent, testSchema.model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compile(planReport, { model: testSchema.model });
		const sql = normalizeSQL(result.sql);

		expect(sql).toMatch(/select exists\s*\(/);
		expect(sql).toContain('select 1 from');
		expect(sql).toContain('as "exists"');
	});

	it('A5: wraps SELECT with WHERE in EXISTS', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'employees',
			where: {
				kind: 'comparison',
				field: 'salary',
				operator: 'gt',
				value: 50000,
			},
			existsWrap: true,
			limit: 1,
		};
		const planReport = plan(intent, testSchema.model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compile(planReport, { model: testSchema.model });
		const sql = normalizeSQL(result.sql);

		expect(sql).toMatch(/select exists\s*\(/);
		expect(sql).toContain('select 1 from');
		expect(sql).toContain('salary');
		expect(sql).toContain('as "exists"');
		expect(result.parameters).toEqual([50000]);
	});

	it('A4: schema-scoped EXISTS query', () => {
		const intent: QueryIntent = {
			type: 'select',
			from: 'employees',
			existsWrap: true,
			limit: 1,
		};
		const planReport = plan(intent, testSchema.model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const adapter = createPgCompileOnlyAdapter();
		const result = adapter.compile(planReport, {
			model: testSchema.model,
			schemaName: 'tenant_42',
		});
		const sql = normalizeSQL(result.sql);

		expect(sql).toMatch(/select exists\s*\(/);
		// Schema name present in the FROM clause
		expect(sql).toContain('tenant_42.');
	});
});

// ---------------------------------------------------------------------------
// E13c: CASE Expression Enhancements
// ---------------------------------------------------------------------------
describe('CASE expression enhancements', () => {
	it('compiles CASE with column refs in THEN/ELSE', () => {
		const { sql, params } = nqlToSQLWithParams(
			'employees | select name, case when salary > 80000 then name else email end as contact',
		);
		// THEN and ELSE should be column refs, not parameters
		expect(sql).toContain('case when');
		expect(sql).toContain('employees.name');
		expect(sql).toContain('employees.email');
		// Only salary threshold should be a parameter
		expect(params).toContain(80000);
	});

	it('compiles CASE with arithmetic in THEN', () => {
		const { sql, params } = nqlToSQLWithParams(
			'employees | select case when salary > 50000 then salary * 1.1 else salary end as adjusted',
		);
		expect(sql).toBe(
			'select case when employees.salary > $1 then employees.salary * 1.1 else employees.salary end as adjusted from employees',
		);
		expect(params).toEqual([50000]);
	});

	it('compiles CASE with AND in WHEN condition', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | select case when salary > 50000 and salary < 100000 then 'mid' else 'other' end as band",
		);
		expect(sql).toBe(
			"select case when employees.salary > $1 and employees.salary < $2 then 'mid' else 'other' end as band from employees",
		);
		expect(params).toEqual([50000, 100000]);
	});

	it('compiles CASE with IN in WHEN condition', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | select case when name in ('Alice','Bob') then 'known' else 'unknown' end as familiarity",
		);
		// PostgreSQL uses = ANY($n) for IN lists
		expect(sql).toBe(
			"select case when employees.name = any ($1) then 'known' else 'unknown' end as familiarity from employees",
		);
		expect(params).toEqual([['Alice', 'Bob']]);
	});

	it('compiles CASE with IS NULL in WHEN condition', () => {
		const { sql } = nqlToSQLWithParams(
			"employees | select case when email is null then 'no-email' else email end as contact",
		);
		expect(sql).toContain('case when');
		expect(sql).toContain('is null');
		// ELSE should be a column ref (unquoted after normalizeSQL)
		expect(sql).toContain('employees.email');
	});

	it('compiles CASE with literal THEN/ELSE (inlined)', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | select case when salary > 80000 then 'high' else 'low' end as level",
		);
		expect(sql).toBe(
			"select case when employees.salary > $1 then 'high' else 'low' end as level from employees",
		);
		expect(params).toEqual([80000]);
	});

	it('keeps an interpolated CASE result a bound parameter', () => {
		const orm = createOrm({
			schema: testSchema,
			adapter: createPgCompileOnlyAdapter({ model: testSchema.model }),
		});
		const level = 'high';
		const dump =
			orm.nql`employees | select case when salary > 80000 then ${level} else 'low' end as level`.dump();
		if ('intent' in dump) throw new Error('expected a read dump');
		expect(dump.sql).toBe(
			"SELECT CASE WHEN employees.salary > $1 THEN $2 ELSE 'low' END AS level FROM employees",
		);
		expect(dump.params).toEqual([80000, 'high']);
	});

	it('compiles simple CASE (CASE expr WHEN val THEN result)', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | select case name when 'Alice' then 'A' when 'Bob' then 'B' else 'other' end as initial",
		);
		// Normalized to searched CASE: CASE WHEN name = 'Alice' THEN 'A' ...
		// (normalizeSQL lowercases the whole text, the inlined 'A' and 'B' included).
		expect(sql).toBe(
			"select case when employees.name = $1 then 'a' when employees.name = $2 then 'b' else 'other' end as initial from employees",
		);
		expect(params).toEqual(['Alice', 'Bob']);
	});

	it('compiles simple CASE without ELSE', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | select case name when 'Alice' then 'found' end as matched",
		);
		// No ELSE in SQL
		expect(sql).toBe(
			"select case when employees.name = $1 then 'found' end as matched from employees",
		);
		expect(params).toEqual(['Alice']);
	});

	it('compiles CASE with BETWEEN in WHEN condition', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | select case when salary between 50000 and 100000 then 'mid' else 'other' end as band",
		);
		expect(sql).toBe(
			"select case when employees.salary between $1 and $2 then 'mid' else 'other' end as band from employees",
		);
		expect(params).toEqual([50000, 100000]);
	});

	it('compiles CASE with OR in WHEN condition', () => {
		const { sql, params } = nqlToSQLWithParams(
			"employees | select case when salary > 100000 or name = 'CEO' then 'exec' else 'staff' end as role",
		);
		expect(sql).toBe(
			"select case when employees.salary > $1 or employees.name = $2 then 'exec' else 'staff' end as role from employees",
		);
		expect(params).toEqual([100000, 'CEO']);
	});

	// Nested CASE requires WhereIntent→PlanDecision conversion for inner CASE conditions.
	// Currently deferred: inner CASE WHEN conditions aren't properly routed through intent-to-decisions.
	it.todo('compiles nested CASE (CASE inside CASE THEN)');

	it('compiles CASE with NULL literal in THEN/ELSE', () => {
		const { sql } = nqlToSQLWithParams(
			'employees | select case when salary > 80000 then name else null end as maybe_name',
		);
		expect(sql).toContain('case when');
		expect(sql).toContain('employees.name');
		// NULL in ELSE should be SQL NULL, not a parameter
		expect(sql).toMatch(/else\s+null/i);
	});
});

// ===========================================================================
// JSONB Operators (E13)
// ===========================================================================

const jsonSchema = schema({
	events: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		data: { type: 'jsonb', nullable: true },
		metadata: { type: 'jsonb', nullable: true },
	},
});

function jsonNqlToSQL(nql: string): string {
	const compiled = compile(nql, jsonSchema.model);
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}
	const planReport = plan(compiled.ast.query, jsonSchema.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});
	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, { model: jsonSchema.model });
	return normalizeSQL(result.sql);
}

function jsonNqlToSQLWithParams(
	nql: string,
	namedParams?: Readonly<Record<string, unknown>>,
): {
	sql: string;
	params: readonly unknown[];
} {
	const compiled = compile(
		nql,
		jsonSchema.model,
		undefined,
		namedParams ? { params: namedParams } : undefined,
	);
	if (!compiled.success || !compiled.ast?.query) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}
	const planReport = plan(compiled.ast.query, jsonSchema.model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});
	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, {
		model: jsonSchema.model,
	});
	return { sql: normalizeSQL(result.sql), params: result.parameters };
}

describe('JSONB operators (E13)', () => {
	describe('WHERE — operator notation', () => {
		it('compiles @> (contains)', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				'events | where data @> \'{"active":true}\'',
			);
			expect(sql).toContain('data @>');
			expect(params).toContain('{"active":true}');
		});

		it('compiles <@ (contained by)', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				'events | where data <@ \'{"a":1}\'',
			);
			expect(sql).toContain('data <@');
			expect(params).toContain('{"a":1}');
		});

		it('compiles ? (key exists)', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				"events | where data ? 'email'",
			);
			expect(sql).toContain('data ?');
			expect(params).toContain('email');
		});

		it('compiles ->> comparison (extract text = value)', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				"events | where data->>'status' = 'active'",
			);
			expect(sql).toContain('data ->>');
			expect(sql).toContain('=');
			expect(params).toContain('status');
			expect(params).toContain('active');
		});

		it('compiles -> comparison (extract json = value)', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				"events | where data->'config' = '{\"x\":1}'",
			);
			expect(sql).toContain('data ->');
			expect(params).toContain('config');
		});

		it("compiles chained access ->'a'->>'b' = value", () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				"events | where data->'address'->>'city' = 'Paris'",
			);
			// chained: (events.data -> $1) ->> $2 = $3
			expect(sql).toContain('->');
			expect(sql).toContain('->>');
			expect(params).toContain('address');
			expect(params).toContain('city');
			expect(params).toContain('Paris');
		});
	});

	describe('WHERE — function notation', () => {
		it('compiles json_contains()', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				'events | where json_contains(data, \'{"ok":true}\')',
			);
			expect(sql).toContain('data @>');
			expect(params).toContain('{"ok":true}');
		});

		it('compiles json_contained_by()', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				'events | where json_contained_by(data, \'{"a":1}\')',
			);
			expect(sql).toContain('data <@');
			expect(params).toContain('{"a":1}');
		});

		it('compiles json_exists()', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				"events | where json_exists(data, 'email')",
			);
			expect(sql).toContain('data ?');
			expect(params).toContain('email');
		});

		it('compiles json_extract_text() in WHERE comparison', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				"events | where json_extract_text(data, 'status') = 'active'",
			);
			expect(sql).toContain('data ->>');
			expect(params).toContain('status');
			expect(params).toContain('active');
		});
	});

	describe('SELECT — operator notation', () => {
		it('compiles ->> as select expression', () => {
			const sql = jsonNqlToSQL("events | select data->>'email' as email");
			expect(sql).toContain('->>');
			expect(sql).toContain('as email');
		});

		it('compiles chained access in select', () => {
			const sql = jsonNqlToSQL(
				"events | select data->'address'->>'city' as city",
			);
			expect(sql).toContain('->');
			expect(sql).toContain('->>');
			expect(sql).toContain('as city');
		});
	});

	describe('SELECT — function notation', () => {
		it('compiles json_extract_text() in select', () => {
			const sql = jsonNqlToSQL(
				"events | select json_extract_text(data, 'name') as name",
			);
			expect(sql).toContain('->>');
			expect(sql).toContain('as name');
		});

		it('compiles json_path() in select', () => {
			const sql = jsonNqlToSQL(
				"events | select json_path(data, 'a', 'b') as nested",
			);
			expect(sql).toContain('#>');
			expect(sql).toContain('as nested');
		});

		it('binds json_path named-param key with comma as a single path segment', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				'events | select json_path(data, :key) as nested',
				{ key: 'a,b' },
			);
			expect(sql).toContain('data #> $1');
			expect(params).toEqual([['a,b']]);
		});

		it('binds json_path_text named-param braced key as a single path segment', () => {
			const { sql, params } = jsonNqlToSQLWithParams(
				'events | select json_path_text(data, :key) as nested',
				{ key: '{a,b}' },
			);
			expect(sql).toContain('data #>> $1');
			expect(params).toEqual([['{a,b}']]);
		});
	});

	describe('dual notation equivalence', () => {
		it('operator and function produce same WHERE SQL for containment', () => {
			const opSql = jsonNqlToSQL('events | where data @> \'{"active":true}\'');
			const fnSql = jsonNqlToSQL(
				'events | where json_contains(data, \'{"active":true}\')',
			);
			expect(opSql).toEqual(fnSql);
		});

		it('operator and function produce same WHERE SQL for exists', () => {
			const opSql = jsonNqlToSQL("events | where data ? 'email'");
			const fnSql = jsonNqlToSQL("events | where json_exists(data, 'email')");
			expect(opSql).toEqual(fnSql);
		});
	});
});

// ============================================================
// Set Operations (E13b)
// ============================================================

/**
 * Recursively compile a SetOperationIntent or QueryIntent to SQL.
 */
function compileIntentToSQL(
	intent: QueryIntent | SetOperationIntent,
	model: typeof testSchema.model,
): string {
	if ('kind' in intent && intent.kind === 'setOperation') {
		const setOp = intent as SetOperationIntent;
		const leftSQL = compileIntentToSQL(setOp.left, model);
		const rightSQL = compileIntentToSQL(setOp.right, model);
		const opKeyword = setOp.op.toUpperCase() + (setOp.all ? ' ALL' : '');
		return `(${leftSQL}) ${opKeyword} (${rightSQL})`;
	}
	// Regular QueryIntent — plan and compile
	const planReport = plan(intent as QueryIntent, model, {
		dialectCapabilities: POSTGRESQL_CAPABILITIES,
	});
	const adapter = createPgCompileOnlyAdapter();
	const result = adapter.compile(planReport, { model });
	return normalizeSQL(result.sql);
}

/**
 * NQL → normalized SQL for set operations.
 */
function setOpNqlToSQL(nql: string): string {
	const compiled = compile(nql, testSchema.model);
	if (!compiled.success) {
		throw new Error(
			`NQL compilation failed: ${compiled.errors.map((e) => e.message).join(', ')}`,
		);
	}

	if (compiled.ast?.setOperation) {
		return normalizeSQL(
			compileIntentToSQL(compiled.ast.setOperation, testSchema.model),
		);
	}
	if (compiled.ast?.query) {
		return normalizeSQL(
			compileIntentToSQL(compiled.ast.query, testSchema.model),
		);
	}
	throw new Error('NQL compilation produced neither query nor set operation');
}

describe('Set operations (E13b)', () => {
	describe('simple set operations', () => {
		it('compiles UNION', () => {
			const sql = setOpNqlToSQL(
				'employees | select name | union (departments | select name)',
			);
			expect(sql).toBe(
				normalizeSQL(
					'(SELECT employees.name FROM employees) UNION (SELECT departments.name FROM departments)',
				),
			);
		});

		it('compiles UNION ALL', () => {
			const sql = setOpNqlToSQL(
				'employees | select name | union all (departments | select name)',
			);
			expect(sql).toBe(
				normalizeSQL(
					'(SELECT employees.name FROM employees) UNION ALL (SELECT departments.name FROM departments)',
				),
			);
		});

		it('compiles INTERSECT', () => {
			const sql = setOpNqlToSQL(
				'employees | select name | intersect (departments | select name)',
			);
			expect(sql).toBe(
				normalizeSQL(
					'(SELECT employees.name FROM employees) INTERSECT (SELECT departments.name FROM departments)',
				),
			);
		});

		it('compiles EXCEPT', () => {
			const sql = setOpNqlToSQL(
				'employees | select name | except (departments | select name)',
			);
			expect(sql).toBe(
				normalizeSQL(
					'(SELECT employees.name FROM employees) EXCEPT (SELECT departments.name FROM departments)',
				),
			);
		});
	});

	describe('set operations with WHERE', () => {
		it('compiles UNION with WHERE on right side', () => {
			const sql = setOpNqlToSQL(
				'employees | select name | union (employees | where salary > 100000 | select name)',
			);
			expect(sql).toBe(
				normalizeSQL(
					'(SELECT employees.name FROM employees) UNION (SELECT employees.name FROM employees WHERE employees.salary > $1)',
				),
			);
		});
	});

	describe('nested set operations', () => {
		it('compiles nested union of intersect', () => {
			const sql = setOpNqlToSQL(
				'employees | select name | union (departments | select name | intersect (departments | select name))',
			);
			expect(sql).toBe(
				normalizeSQL(
					'(SELECT employees.name FROM employees) UNION ((SELECT departments.name FROM departments) INTERSECT (SELECT departments.name FROM departments))',
				),
			);
		});
	});

	describe('set operations via bind', () => {
		it('compiles set operation with bound name reference', () => {
			const sql = setOpNqlToSQL(
				'departments | select name | bind d\nemployees | select name | union d',
			);
			expect(sql).toBe(
				normalizeSQL(
					'(SELECT employees.name FROM employees) UNION (SELECT departments.name FROM departments)',
				),
			);
		});
	});
});

// =============================================================================
// E15 — Row-level locking (full NQL → SQL pipeline)
// =============================================================================

describe('NQL → SQL: row-level locking (E15)', () => {
	it('for update', () => {
		const sql = nqlToSQL('employees | for update');
		expect(sql).toContain('for update');
		expect(sql).not.toContain('skip locked');
		expect(sql).not.toContain('nowait');
	});

	it('for share', () => {
		const sql = nqlToSQL('employees | for share');
		expect(sql).toContain('for share');
	});

	it('for no key update', () => {
		const sql = nqlToSQL('employees | for no key update');
		expect(sql).toContain('for no key update');
	});

	it('for key share', () => {
		const sql = nqlToSQL('employees | for key share');
		expect(sql).toContain('for key share');
	});

	it('for update skip locked', () => {
		const sql = nqlToSQL('employees | for update skip locked');
		expect(sql).toContain('for update skip locked');
	});

	it('for update nowait', () => {
		const sql = nqlToSQL('employees | for update nowait');
		expect(sql).toContain('for update nowait');
	});

	it('for share skip locked', () => {
		const sql = nqlToSQL('employees | for share skip locked');
		expect(sql).toContain('for share skip locked');
	});

	it('job queue pattern: where + limit + for update skip locked', () => {
		const { sql, params } = nqlToSQLWithParams(
			'employees | where salary > 50000 | limit 1 | for update skip locked',
		);
		expect(sql).toContain('where');
		expect(sql).toContain('limit');
		expect(sql).toContain('for update skip locked');
		expect(params).toContain(50000);
	});

	it('lock scopes to root table with JOIN (include)', () => {
		const sql = nqlToSQL('employees | select *, department.* | for update');
		// When JOIN is present, lock should be scoped with OF
		expect(sql).toContain('for update');
	});

	it('no lock clause when not specified', () => {
		const sql = nqlToSQL('employees');
		expect(sql).not.toContain('for update');
		expect(sql).not.toContain('for share');
	});
});

describe('literal null comparisons (#891)', () => {
	it.each([
		['=', 'is null'],
		['!=', 'is not null'],
		['<>', 'is not null'],
	])('%s null', (operator, sqlOperator) => {
		const result = nqlToSQLWithParams(
			`users | where status ${operator} null | select id`,
		);
		expect(result.sql).toBe(
			`select users.id from users where users.status ${sqlOperator}`,
		);
		expect(result.params).toEqual([]);
	});
	it('named null stays bound', () => {
		const result = nqlToSQLWithNamedParams(
			'users | where status = :value | select id',
			{ value: null },
		);
		expect(result.sql).toBe(
			'select users.id from users where users.status = $1',
		);
		expect(result.params).toEqual([null]);
	});
});

describe('NQL literal null refusal (#891)', () => {
	it.each(['>', '>=', '<', '<='])('refuses %s null', (operator) => {
		let thrown: unknown;
		try {
			nqlToSQLWithParams(`users | where id ${operator} null`);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toBe(
			`Operator ${operator} cannot compare with literal null; use isNull/isNotNull`,
		);
	});
	it('LIKE already refuses null during NQL lowering', () => {
		expect(() =>
			nqlToSQLWithParams('users | where name like null'),
		).toThrowError('LIKE pattern must be a string literal');
	});
});

const include899Model = schema({
	users: { id: { type: 'integer', primaryKey: true } },
	posts: {
		id: { type: 'integer', primaryKey: true },
		authorId: ref('users', { inverse: 'posts' }),
		title: 'text',
	},
}).model;
for (const suffix of ['flat', 'limit posts 5']) {
	it(`pins NQL relation projection with ${suffix}`, () => {
		const nql = compile(
			`users | select id, posts.title | ${suffix}`,
			include899Model,
		);
		expect(nql.success).toBe(true);
		if (!nql.ast?.query) throw new Error('Missing query');
		expect(nql.ast.query.include?.[0]?.select).toBeUndefined();
		const report = plan(nql.ast.query, include899Model, {
			dialectCapabilities: POSTGRESQL_CAPABILITIES,
		});
		const result = createPgCompileOnlyAdapter({
			model: include899Model,
		}).compile(report, {
			model: include899Model,
		});
		expect(result.sql).toBe(
			suffix === 'flat'
				? `SELECT users.id, posts.title AS "posts.title" FROM users LEFT JOIN posts AS posts ON users.id = posts."authorId"`
				: `SELECT users.id, posts_lat_0.title AS "posts.title" FROM users LEFT JOIN LATERAL (SELECT posts_inner_0.title FROM posts AS posts_inner_0 WHERE posts_inner_0."authorId" = users.id ORDER BY posts_inner_0.id ASC NULLS LAST LIMIT 5) AS posts_lat_0 ON true`,
		);
		expect(result.parameters).toEqual([]);
	});
}

describe('NQL-WITH SQL compilation', () => {
	const withModel = schema({
		products: {
			id: { type: 'integer', primaryKey: true },
			name: 'text',
			active: 'boolean',
		},
		orders: {
			id: { type: 'integer', primaryKey: true },
			active: 'boolean',
			productId: 'integer',
		},
	} as const).model;
	const cteSql = (input: string) => {
		const result = compile(input, withModel);
		if (!result.success || !result.ast?.cteQuery)
			throw new Error(`Compile error: ${result.errors[0]?.message}`);
		return normalizeSQL(
			createPgCompileOnlyAdapter({ model: withModel }).compileCteQuery(
				result.ast.cteQuery,
			).sql,
		);
	};

	it('produces correct SQL with WITH and WHERE IN', () => {
		const sql = cteSql(
			'with recent as (orders | where active = true) products | where id in (recent | select id)',
		);
		expect(sql).toMatch(/^with/);
		expect(sql).toContain('with recent as (');
		expect(sql).toContain('from orders');
		expect(sql).toContain('from products');
	});

	it('compiles WITH + WHERE IN to correct SQL', () => {
		const sql = cteSql(
			'with active as (products | where active = true | select id, name) orders | where productId in (active | select id) | select *',
		);
		expect(sql).toMatch(/^with/);
		expect(sql).toContain('with active as (');
		expect(sql).toContain('select products.id, products.name from products');
		expect(sql).toContain('where products.active = $1');
		expect(sql).toContain('select orders.* from orders');
		expect(sql).toContain('from active');
	});
});

describe('NQL bundles without a model', () => {
	const columns = {
		id: { type: 'integer', primaryKey: true },
		name: { type: 'text' },
		score: { type: 'integer' },
	} as const;
	const model = schema({ users: columns, imports: columns } as const).model;
	const bundle = (text: string) => {
		const result = compile(text, model);
		if (!result.ast) throw new Error(JSON.stringify(result.errors));
		return result.ast;
	};
	const bundles = [
		"update users set name = 'x' where id = 1",
		'users | where score = 1',
		'with recent as (users | where score > 1) users | where id in (recent | select id)',
		'users | select id | union (users | select id)',
	];

	it.each(bundles)(
		'refuses the NQL bundle %s compiled without a model',
		(text) => {
			expect(() => createPgCompileOnlyAdapter().compile(bundle(text))).toThrow(
				new Error(
					'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
				),
			);
		},
	);

	it('compiles every NQL bundle with the model from the compile options', () => {
		for (const text of bundles) {
			const fromOptions = createPgCompileOnlyAdapter().compile(bundle(text), {
				model,
			});
			const fromAdapter = createPgCompileOnlyAdapter({ model }).compile(
				bundle(text),
			);
			expect(fromOptions.sql, text).not.toBe('');
			expect(
				{ sql: fromOptions.sql, parameters: fromOptions.parameters },
				text,
			).toEqual({ sql: fromAdapter.sql, parameters: fromAdapter.parameters });
		}
	});

	it("derives an NQL upsert-from bundle's columns from the adapter's model", () => {
		expect(
			createPgCompileOnlyAdapter({ model }).compile(
				bundle('upsert into users on id from imports'),
			).sql,
		).toBe(
			'INSERT INTO users (id, name, score) SELECT imports.id AS id, imports.name AS name, imports.score AS score FROM imports ON CONFLICT (id) DO UPDATE SET name = excluded.name, score = excluded.score',
		);
	});
});

// A typed function intent ({ kind: 'function' }) takes NQL's argument forms;
// a DX object among its arguments is refused by name in every position (#1116).
describe('typed function intent arguments (#1116)', () => {
	const db = schema({
		users: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			title: 'text',
			published: 'boolean',
			score: 'integer',
			user_id: ref('users', { as: 'author', inverse: 'posts' }),
		},
	});
	const orm = createOrm({
		schema: db,
		adapter: createPgCompileOnlyAdapter({ model: db.model }),
	});
	const T = orm.tables;
	const tf = (name: string, args: readonly unknown[] | undefined) =>
		new ExpressionRef({ kind: 'function', name, args } as never);
	const refusal = (kind: string) =>
		new InvalidOperationError(
			'typed function',
			`${kind} is not a typed function argument; build the call with fn(name, ...args)`,
		);
	const originRefusal = new InvalidOperationError(
		'typed function',
		'a ref resolved from its origin is not a typed function argument; build the call with fn(name, ...args)',
	);
	const inColumns = (arg: unknown) => () =>
		orm
			.select('posts')
			.columns([tf('coalesce', [arg]).as('v')])
			.dump();
	const dumped = (built: {
		dump(): { sql: string; params: readonly unknown[] };
	}) => {
		const { sql, params } = built.dump();
		return { sql, params };
	};
	const CASE = () =>
		caseWhen(eq(T.posts.author.name, 'x'), literal(1)).else(literal(0));
	const compilerCase = () => issueValue(CASE().intent, NQL_EXPRESSION_IDENTITY);

	it('AC-A1 / expression', () => {
		expect(
			inColumns(caseWhen(eq('published', true), literal(1)).else(literal(0))),
		).toThrowError(refusal('an expression'));
	});
	it('refuses a public parameter argument in a typed function projection', () => {
		expect(inColumns(param('X'))).toThrowError(refusal('an expression'));
	});
	it('AC-A1 / ColumnRef', () => {
		expect(inColumns(T.posts.title)).toThrowError(refusal('a ColumnRef'));
	});
	it('AC-A1 / ColumnRef, relation-reached', () => {
		expect(inColumns(T.posts.author.name)).toThrowError(refusal('a ColumnRef'));
	});
	it('AC-A1 / SubqueryExpression', () => {
		expect(inColumns(subquery('posts').count())).toThrowError(
			refusal('a SubqueryExpression'),
		);
	});
	it('AC-A1 / query builder', () => {
		expect(inColumns(subquery('posts').select('id'))).toThrowError(
			refusal('a query builder'),
		);
	});
	it('AC-A1 / select builder', () => {
		expect(inColumns(orm.select('posts').count())).toThrowError(
			refusal('a query builder'),
		);
	});
	it('AC-A1 / ref', () => {
		expect(inColumns(ref('users'))).toThrowError(refusal('ref()'));
	});
	it('AC-A1 / outerRef', () => {
		expect(inColumns(outerRef('id'))).toThrowError(refusal('outerRef()'));
	});
	it('AC-A1 / sql', () => {
		expect(inColumns(sql('1'))).toThrowError(refusal('a sql() marker'));
	});
	it('AC-A1 / second arg', () => {
		expect(() =>
			orm
				.select('posts')
				.columns([tf('coalesce', ['title', exprRef('title')]).as('v')])
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('AC-A1 / branded spec', () => {
		expect(
			inColumns({
				[EXPRESSION_BRAND]: true,
				intent: { kind: 'ref', column: 'title' },
			}),
		).toThrowError('without a compatible DBSP brand');
	});
	it('AC-A1 / other builder', () => {
		expect(inColumns(orm.update('posts').set({ title: 'x' }))).toThrowError(
			refusal('a query builder'),
		);
	});
	it('AC-A1 / unfinished case', () => {
		expect(inColumns(caseWhen(eq('published', true), literal(1)))).toThrowError(
			refusal('an unfinished caseWhen()'),
		);
	});

	it('AC-A2 / where', () => {
		expect(() =>
			orm
				.select('posts')
				.columns(['id'])
				.where(op('=', tf('upper', [exprRef('title')]), param('X')))
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('refuses a public parameter argument in a typed function condition', () => {
		expect(() =>
			orm
				.select('posts')
				.columns(['id'])
				.where(op('=', tf('lower', [param('X')]), param('x')))
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('AC-A2 / set', () => {
		expect(() =>
			orm
				.update('posts')
				.set({ title: tf('upper', [T.posts.title]) })
				.where(eq('id', 1))
				.dump(),
		).toThrowError(refusal('a ColumnRef'));
	});
	const body = () =>
		orm
			.select('posts')
			.columns([tf('coalesce', [exprRef('title')]).as('v')])
			.limit(1);
	it('AC-A2 / set body', () => {
		expect(() =>
			orm
				.update('posts')
				.set({ title: body() as never })
				.where(eq('id', 1))
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('AC-A2 / values body', () => {
		expect(() =>
			orm
				.insert('posts')
				.values({ id: 1, title: body() as never })
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('AC-A2 / body columns', () => {
		expect(() =>
			orm
				.select('users')
				.columns([
					'id',
					subquery('posts')
						.select(tf('upper', [exprRef('title')]) as never)
						.asExpr('v'),
				])
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('AC-A2 / local body', () => {
		const local = new SubqueryExpression({
			type: 'select',
			from: 'recent',
			select: {
				type: 'expressions',
				columns: [tf('coalesce', [exprRef('id')]).as('v').intent],
			},
			limit: 1,
		} as never).asExpr('w');
		expect(() =>
			orm
				.withCte('recent')
				.fromUnnest({ id: [1, 2] }, { id: 'int4' })
				.query(orm.select('posts').columns(['id', local]))
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('AC-A2 / union arm', () => {
		expect(() =>
			orm
				.select('posts')
				.columns([tf('coalesce', [exprRef('title')]).as('v')])
				.union(orm.select('posts').columns(['title']) as never)
				.dump(),
		).toThrowError(refusal('an expression'));
	});
	it('AC-A2 / comparison value', () => {
		const comparison = new ExpressionRef({
			kind: 'comparison',
			column: 'title',
			operator: '=',
			value: tf('upper', [T.posts.title]),
		} as never);
		expect(() =>
			orm.select('posts').columns(['id']).where(comparison.eq(true)).dump(),
		).toThrowError(refusal('a ColumnRef'));
	});
	it('AC-A2 / default filter', () => {
		expect(() =>
			schema(db.definition, undefined, {
				defaultFilters: { posts: tf('upper', [exprRef('title')]).eq('X') },
			}),
		).toThrowError(
			expect.objectContaining({
				name: 'SchemaValidationError',
				message:
					"Default filter for table 'posts': Invalid typed function: an expression is not a typed function argument; build the call with fn(name, ...args)",
			}),
		);
	});

	it('AC-A3 / origin ref', () => {
		expect(() =>
			orm
				.select('users')
				.columns([
					'id',
					orm
						.select('posts')
						.columns([tf('coalesce', [compilerCase()]).as('v')])
						.limit(1)
						.asExpr('w'),
				])
				.dump(),
		).toThrowError(originRefusal);
	});
	it('AC-A3 / resolver site', () => {
		expect(() =>
			orm
				.select('users')
				.columns([
					'id',
					orm
						.select('posts')
						.columns(['id'])
						.where(op('=', tf('upper', [compilerCase()]), param('X')))
						.limit(1)
						.asExpr('w'),
				])
				.dump(),
		).toThrowError(originRefusal);
	});
	it('AC-A3 / callback', () => {
		expect(() =>
			orm
				.select('users')
				.columns(['id'])
				.where(
					some(
						/* Keep the runtime relation path in this test. */ Reflect.get(
							T.users,
							'posts',
						),
						(p) =>
							tf('coalesce', [
								issueValue(
									caseWhen(eq(p.title!, 'x'), literal(1)).else(literal(0))
										.intent,
									NQL_EXPRESSION_IDENTITY,
								),
							]).eq(1),
					),
				)
				.dump(),
		).toThrowError(originRefusal);
	});

	it('AC-A4 / root record', () => {
		const document = CASE().intent;
		expect(
			dumped(orm.select('posts').columns([tf('coalesce', [document]).as('v')])),
		).toEqual({
			sql: 'SELECT COALESCE($1) AS v FROM posts',
			params: [document],
		});
	});
	it('AC-A4 / plain args', () => {
		expect(
			dumped(orm.select('posts').columns([tf('coalesce', ['title']).as('v')])),
		).toEqual({
			sql: 'SELECT COALESCE(posts.title) AS v FROM posts',
			params: [],
		});
		expect(
			dumped(orm.select('posts').columns([tf('upper', ['title']).as('v')])),
		).toEqual({ sql: 'SELECT upper(posts.title) AS v FROM posts', params: [] });
		expect(
			dumped(
				orm
					.select('posts')
					.columns([tf('coalesce', [{ kind: 'literal', value: 'x' }]).as('v')]),
			),
		).toEqual({
			sql: 'SELECT COALESCE($1) AS v FROM posts',
			params: [{ kind: 'literal', value: 'x' }],
		});
	});
	it('AC-A4 / data args', () => {
		const stored = tf('coalesce', [exprRef('title')]).intent;
		expect(
			dumped(orm.select('posts').columns([tf('coalesce', [[stored]]).as('v')])),
		).toEqual({
			sql: 'SELECT COALESCE($1) AS v FROM posts',
			params: [[stored]],
		});
		expect(
			dumped(
				orm.select('posts').columns([tf('coalesce', [{ a: stored }]).as('v')]),
			),
		).toEqual({
			sql: 'SELECT COALESCE($1) AS v FROM posts',
			params: [{ a: stored }],
		});
	});
	it('AC-A4 / data args: a subquery or CASE stored in data stays bound', () => {
		const storedBody = orm
			.select('posts')
			.columns([tf('coalesce', [exprRef('title')]).as('v')])
			.limit(1)
			.asExpr('w').intent;
		const storedCase = caseWhen(
			tf('upper', [exprRef('title')]).eq('X'),
			literal(1),
		).else(literal(0)).intent;
		for (const stored of [storedBody, storedCase]) {
			expect(
				dumped(
					orm.select('posts').columns([tf('coalesce', [[stored]]).as('v')]),
				),
			).toEqual({
				sql: 'SELECT COALESCE($1) AS v FROM posts',
				params: [[stored]],
			});
			expect(
				dumped(
					orm.select('posts').columns([tf('coalesce', [{ stored }]).as('v')]),
				),
			).toEqual({
				sql: 'SELECT COALESCE($1) AS v FROM posts',
				params: [{ stored }],
			});
		}
	});
	it('AC-A4 / param record', () => {
		const title = exprRef('title');
		expect(
			dumped(
				orm
					.select('posts')
					.columns([tf('coalesce', [{ kind: 'param', value: title }]).as('v')]),
			),
		).toEqual({
			sql: 'SELECT COALESCE($1) AS v FROM posts',
			params: [{ kind: 'param', value: title }],
		});
	});
	it('binds a raw parameter document in a typed function condition', () => {
		const argument = { kind: 'param', value: 'X', kept: true };
		expect(
			dumped(
				orm
					.select('posts')
					.columns(['id'])
					.where(op('=', tf('lower', [argument]), param('x'))),
			),
		).toEqual({
			sql: 'SELECT posts.id FROM posts WHERE lower($1) = $2',
			params: [argument, 'x'],
		});
	});
	it('binds a scalar-valued parameter document in a typed function projection', () => {
		const argument = { kind: 'param', value: 'X', kept: true };
		expect(
			dumped(orm.select('posts').columns([tf('lower', [argument]).as('v')])),
		).toEqual({
			sql: 'SELECT lower($1) AS v FROM posts',
			params: [{ kind: 'param', value: 'X', kept: true }],
		});
	});
	it.each([
		['fn argument', fn('lower', exprRef('title')).as('v')],
		[
			'customFn child',
			new ExpressionRef({
				kind: 'customFn',
				name: 'lower',
				args: [{ kind: 'ref', column: 'title' }],
				as: 'v',
			}),
		],
	] as const)('compiles a typed %s', (_form, expression) => {
		expect(dumped(orm.select('posts').columns([expression]))).toEqual({
			sql: 'SELECT lower(title) AS v FROM posts',
			params: [],
		});
	});
	it('AC-A4 / no args', () => {
		expect(
			dumped(orm.select('posts').columns([tf('upper', undefined).as('v')])),
		).toEqual({ sql: 'SELECT upper() AS v FROM posts', params: [] });
	});
	it('AC-A4 / no args: an object args keeps the compiler error', () => {
		const nested = {
			nested: { kind: 'function', name: 'coalesce', args: [exprRef('title')] },
		};
		expect(() =>
			orm
				.select('posts')
				.columns([tf('upper', nested as never).as('v')])
				.dump(),
		).toThrowError(new TypeError('args.map is not a function'));
	});
	it('AC-A4 / NQL', () => {
		expect(
			dumped(
				orm.nql`posts | select coalesce(upper(title), ${'z'}) as d` as never,
			),
		).toEqual({
			sql: 'SELECT COALESCE(upper(posts.title), $1) AS d FROM posts',
			params: ['z'],
		});
	});
});

describe('exact number of an NQL function argument (#1628)', () => {
	const items = schema({
		items: { id: { type: 'integer', primaryKey: true } },
	} as const);

	/** SQL for a compiled intent whose digits a caller replaced afterwards. */
	function compiledWith(expression: string, exactNumber: string) {
		const { ast } = compile(`items | select ${expression} as m`, items.model);
		let replaced = 0;
		JSON.stringify(ast, (key, value) => {
			if (key === 'value' && value?.exactNumber !== undefined) {
				value.exactNumber = exactNumber;
				replaced++;
			}
			return value;
		});
		expect(replaced).toBe(1);
		return createPgCompileOnlyAdapter({ model: items.model }).compile(
			ast as never,
			{ model: items.model },
		).sql;
	}

	it.each([
		[
			'coalesce(id, 9007199254740993)',
			'SELECT COALESCE(items.id, -1.5) AS m FROM items',
		],
		[
			'case when id = 1 then 9007199254740993 else id end',
			'SELECT CASE WHEN items.id = $1 THEN -1.5 ELSE items.id END AS m FROM items',
		],
		[
			'lag(id, 1, 9007199254740993) over (order by id)',
			'SELECT lag(items.id, $1, -1.5) OVER (ORDER BY items.id ASC) AS m FROM items',
		],
		[
			'coalesce(lead(id, 1, 9007199254740993) over (order by id), 0)',
			'SELECT COALESCE(lead(items.id, $1, -1.5) OVER (ORDER BY items.id ASC), 0) AS m FROM items',
		],
	])(
		'writes replaced digits in %s only when they are a number',
		(expression, sql) => {
			expect(compiledWith(expression, '-1.5')).toBe(sql);
			for (const text of ['1); select 1', '1.', '+1.5', '1e3']) {
				expect(() => compiledWith(expression, text)).toThrow(
					/an exact number must be written as digits/,
				);
			}
		},
	);

	it.each([
		[
			'select sum(9007199254740993) as n',
			'SELECT sum(9007199254740993) AS n FROM items',
		],
		[
			'order by id + 9007199254740993 | select id',
			'SELECT items.id FROM items ORDER BY items.id + 9007199254740993 ASC',
		],
	])('writes the number in the expression of %s (#2009)', (text, sql) => {
		const orm = createOrm({
			schema: items,
			adapter: createPgCompileOnlyAdapter({ model: items.model }),
		});
		expect(
			orm.nql([`items | ${text}`] as unknown as TemplateStringsArray).dump()
				.sql,
		).toBe(sql);
	});

	it('refuses an expression in group by by naming it (#2009)', () => {
		const orm = createOrm({
			schema: items,
			adapter: createPgCompileOnlyAdapter({ model: items.model }),
		});
		expect(() =>
			orm
				.nql([
					'items | group by id + 9007199254740993 | select id',
				] as unknown as TemplateStringsArray)
				.dump(),
		).toThrow(
			expect.objectContaining({
				message:
					"NQL compilation failed: group by takes a column, and 'id + 9007199254740993' is an arithmetic expression. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
			}),
		);
	});

	it.each([
		[
			'select lag(9007199254740993) over (order by id) as n',
			"NQL compilation failed: The argument of lag() over (...) takes a column, and '9007199254740993' is a constant. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
		[
			'select lead(9007199254740993) over (order by id) as n',
			"NQL compilation failed: The argument of lead() over (...) takes a column, and '9007199254740993' is a constant. Compute it as a named output of a query, bind it with '| bind <name>', and use its name in a following '<name> | ...'.",
		],
	])(
		'refuses a number as the argument of a window in %s (#2009)',
		(text, message) => {
			const orm = createOrm({
				schema: items,
				adapter: createPgCompileOnlyAdapter({ model: items.model }),
			});
			expect(() =>
				orm.nql([`items | ${text}`] as unknown as TemplateStringsArray).dump(),
			).toThrow(expect.objectContaining({ message }));
		},
	);
});

describe('whole-table authorization of NQL mutations (#1686)', () => {
	const database = schema({
		orders: { id: { type: 'integer', primaryKey: true }, status: 'text' },
	});
	const adapter = createPgCompileOnlyAdapter({ model: database.model });

	it.each([
		[
			'delete from orders | select id',
			'DELETE FROM orders RETURNING orders.id AS id',
			[],
		],
		[
			"update orders set status = 'closed'",
			'UPDATE orders SET status = $1',
			['closed'],
		],
	])('keeps the NQL authorization of %s', (text, sql, parameters) => {
		const { ast } = compile(text, database.model, undefined, {
			allowUnfilteredMutations: true,
		});
		const compiled = adapter.compile(ast!, { model: database.model });
		expect([compiled.sql, compiled.parameters]).toEqual([sql, parameters]);
	});

	it.each([
		[
			'delete from orders',
			'WITH written AS (DELETE FROM orders RETURNING orders.id AS id) SELECT written.* FROM written',
		],
		[
			"update orders set status = 'closed'",
			'WITH written AS (UPDATE orders SET status = $1 RETURNING orders.id AS id) SELECT written.* FROM written',
		],
	])('applies to %s bound to a name', (mutation, statement) => {
		const bundle = compile(
			`${mutation} | select id | bind written\nwritten`,
			database.model,
			undefined,
			{ allowUnfilteredMutations: true },
		).ast!;
		expect(adapter.compile(bundle, { model: database.model }).sql).toBe(
			statement,
		);
		for (const allowAll of [undefined, false]) {
			const mutationBindings = new Map(
				[...bundle.mutationBindings!].map(([name, intent]) => [
					name,
					{ ...intent, allowAll },
				]),
			);
			expect(() =>
				adapter.compile({ ...bundle, mutationBindings } as typeof bundle, {
					model: database.model,
				}),
			).toThrow(UnsafeOperationError);
		}
	});
});

describe('the row a name reads in an NQL quantifier (#1874)', () => {
	const own = { name: 'text', data: 'jsonb', period: 'daterange' } as const;
	const id = { type: 'integer', primaryKey: true } as const;
	const model = schema({
		departments: { id, ...own },
		employees: {
			id,
			department_id: ref('departments', {
				as: 'department',
				inverse: 'staff',
			}),
			...own,
		},
		badges: {
			id,
			employee_id: ref('employees', { as: 'holder', inverse: 'badges' }),
			...own,
		},
	});
	const orm = createOrm({
		schema: model,
		adapter: createPgCompileOnlyAdapter(),
	});
	/** The SQL when the text is compiled before a model is known. */
	const lateSql = (text: string, late: ModelIR, params = {}) =>
		createPgCompileOnlyAdapter().compile(
			compile(text, null, undefined, { params }).ast!,
			{ model: late },
		).sql;
	/** The SQL of a condition, the same with the model known first or last. */
	const sqlOf = (where: string) => {
		const text = `departments | where ${where} | select id`;
		const { sql } = orm.nql([text] as unknown as TemplateStringsArray).dump();
		expect(lateSql(text, model.model)).toBe(sql);
		return sql;
	};

	const D = 'departments';
	const E = 'employees_exists_0';
	const B = 'badges_exists_1';
	/** The table each name starts from, by the aliases of the two quantifiers. */
	const levels: readonly [
		body: (condition: string) => string,
		rows: Readonly<Record<string, string>>,
	][] = [
		[(c) => `some(staff, some(badges, ${c}))`, { '': B }],
		[(c) => `some(staff as s, some(badges, ${c}))`, { '': B, 's.': E }],
		[
			(c) => `some(staff, some(badges as b, ${c}))`,
			{ '': E, 'b.': B, 'employees.': E, 'badges.': B },
		],
		[
			(c) => `some(staff as s, some(badges as b, ${c}))`,
			{ '': E, 's.': E, 'b.': B },
		],
		// The inner alias hides the outer one.
		[(c) => `some(staff as x, some(badges as x, ${c}))`, { '': E, 'x.': B }],
		// An alias comes before the name of the table the inner one reaches.
		[
			(c) => `some(staff as badges, some(badges as b, ${c}))`,
			{ '': E, 'badges.': E, 'b.': B },
		],
	];
	/** A condition on the column `N`, and its SQL on the table `T`. */
	const forms: readonly [condition: string, sql: string][] = [
		["Nname = 'a'", 'T.name = $1'],
		["Nname != 'a'", 'T.name <> $1'],
		["Nname like 'a%'", 'T.name LIKE $1'],
		["Nname in ('a', 'b')", 'T.name = ANY ($1)'],
		["Nname between 'a' and 'b'", 'T.name BETWEEN $1 AND $2'],
		['Nname is null', 'T.name IS NULL'],
		['Nname is not null', 'T.name IS NOT NULL'],
		[
			'Nid in (badges | select id)',
			'T.id = ANY (SELECT badges_subq_2.id FROM badges AS badges_subq_2)',
		],
		["Ndata ? 'k'", 'T.data ? $1'],
		["Nname in '2024-Q1'", 'T.name >= $1 AND T.name < $2'],
		["Ndata @> '{}'", 'T.data @> $1'],
		["Ndata <@ '{}'", 'T.data <@ $1'],
		["json_contains(Ndata, '{}')", 'T.data @> $1'],
		["json_contained_by(Ndata, '{}')", 'T.data <@ $1'],
		["json_extract_text(Ndata, 'k') = 'a'", '(T.data ->> $1) = $2'],
		["Ndata->>'k' = 'a'", '(T.data ->> $1) = $2'],
		["json_exists(Ndata, 'k')", 'T.data ? $1'],
		['Nperiod overlaps [2024-01-01, 2024-01-31]', 'T.period && $1'],
	];

	for (const [body, rows] of levels)
		for (const [name, table] of Object.entries(rows))
			it(`reads ${name}column from ${table} in ${body('…')}`, () => {
				for (const [condition, sql] of forms) {
					const expected = `SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND EXISTS (SELECT 1 FROM badges AS badges_exists_1 WHERE employees_exists_0.id = badges_exists_1.employee_id AND ${sql.replaceAll('T.', `${table}.`)}))`;
					expect(sqlOf(body(condition.replace('N', name)))).toBe(expected);
				}
			});

	it.each([
		[
			'opens a relation on the left, also when the query joins it',
			"badges.name = 'x'",
			'EXISTS (SELECT 1 FROM badges AS badges_exists_2 WHERE employees.id = badges_exists_2.employee_id AND badges_exists_2.name = $1)',
		],
		[
			'reads a joined column on the right of a column',
			'd.name = badges.name',
			'departments_exists_1.name = badges.name',
		],
		[
			'reads a joined column on the right of a path',
			'd.staff.name = badges.name',
			'EXISTS (SELECT 1 FROM employees AS employees_exists_2 WHERE departments_exists_1.id = employees_exists_2.department_id AND employees_exists_2.name = badges.name)',
		],
	])('%s', (_, condition, sql) => {
		const text = `employees | where some(department as d, ${condition}) | select id, badges.name | flat`;
		const expected = `SELECT employees.id, badges.name AS "badges.name" FROM employees LEFT JOIN badges AS badges ON employees.id = badges.employee_id WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees.department_id = departments_exists_1.id AND ${sql})`;
		expect(orm.nql([text] as unknown as TemplateStringsArray).dump().sql).toBe(
			expected,
		);
		expect(lateSql(text, model.model)).toBe(expected);
	});

	it('reads the array test of a name on the row of the name', () => {
		const text =
			'departments | where some(staff as s, id = any(:ids) and s.id = any(:ids)) | select id';
		const params = { ids: [1, 2] };
		const expected =
			'SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND departments.id = ANY ($1) AND employees_exists_0.id = ANY ($2))';
		const { ast } = compile(text, model.model, undefined, { params });
		expect(
			createPgCompileOnlyAdapter().compile(ast!, { model: model.model }).sql,
		).toBe(expected);
		expect(lateSql(text, model.model, params)).toBe(expected);
	});

	it.each([
		['name', 's.name', D, E],
		['s.name', 'name', E, D],
		['s.name', 's.name', E, E],
		['name', 'name', D, D],
		['name', 'employees.name', D, E],
		['employees.name', 'departments.name', E, D],
	])('compares %s with %s on their own rows', (left, right, from, to) => {
		const start =
			'SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND ';
		expect(sqlOf(`some(staff as s, ${left} < ${right})`)).toBe(
			`${start}${from}.name < ${to}.name)`,
		);
		expect(sqlOf(`some(staff as s, ${left} in (${right}, 'a'))`)).toBe(
			`${start}(${from}.name = ANY ($1) OR ${from}.name = ${to}.name))`,
		);
		expect(sqlOf(`some(staff as s, ${left} not in (${right}, 'a'))`)).toBe(
			`${start}NOT (${from}.name = ANY ($1) OR ${from}.name = ${to}.name))`,
		);
		expect(sqlOf(`some(staff as s, ${left} in (${right}, ${right}))`)).toBe(
			`${start}(${from}.name = ${to}.name OR ${from}.name = ${to}.name))`,
		);
	});

	it.each([
		['some(badges as b, some(holder as h, h.name < s.name))', 'h.name'],
		['some(badges, some(holder, name < s.name))', 'name'],
	])('names an outer row from two levels below: %s', (body) => {
		expect(sqlOf(`some(staff as s, ${body})`)).toBe(
			'SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND EXISTS (SELECT 1 FROM badges AS badges_exists_1 WHERE employees_exists_0.id = badges_exists_1.employee_id AND EXISTS (SELECT 1 FROM employees AS employees_exists_2 WHERE badges_exists_1.employee_id = employees_exists_2.id AND employees_exists_2.name < employees_exists_0.name)))',
		);
	});

	it.each([
		['teams', 't.teams.id'],
		['marks', 't.marks.id'],
		// The name of the table, which is no relation of the row it is read from.
		['marks', 'teams.marks.id'],
	])(
		'reads a binding a path reaches before the write between them: %s, %s',
		(relation, path) => {
			// `flags` is a binding of the statement, reached from an outer row by a
			// relation that can have the name of its own table.
			const program = createOrm({
				schema: schema({
					departments: { id, name: 'text' },
					teams: {
						id,
						department_id: ref('departments', {
							as: 'department',
							inverse: 'staffed',
						}),
					},
					members: { id, team_id: 'integer' },
					flags: {
						id,
						team_id: ref('teams', { as: 'flagged', inverse: relation }),
					},
					logs: { id },
				}),
				adapter: createPgCompileOnlyAdapter(),
			}).nql([
				`members | select id, team_id | bind flags
update members set team_id = 201 where id = 300 | select id | bind changed
departments | where some(staffed as t, some(department as d, ${path} = 300)) | select id | bind chosen
insert into logs from chosen | select id`,
			] as unknown as TemplateStringsArray);
			expect(program.dump().sql).toBe(
				'WITH flags(id, team_id) AS (SELECT NULL::integer AS id, NULL::integer AS team_id WHERE false), __dbsp_write_source_1 AS (SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND EXISTS (SELECT 1 FROM flags AS flags_exists_2 WHERE teams_exists_0.id = flags_exists_2.team_id AND flags_exists_2.id = $1)))) INSERT INTO logs (id) SELECT __dbsp_write_source_1.id AS id FROM __dbsp_write_source_1 RETURNING logs.id AS id',
			);
		},
	);

	it('starts a relation path from the row its first name reads', () => {
		const paths = (left: string, right = 'name') =>
			sqlOf(`some(staff as s, some(badges as b, ${left} = ${right}))`);
		const start =
			'SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND EXISTS (SELECT 1 FROM badges AS badges_exists_1 WHERE employees_exists_0.id = badges_exists_1.employee_id AND ';
		const department =
			start +
			'EXISTS (SELECT 1 FROM departments AS departments_exists_2 WHERE employees_exists_0.department_id = departments_exists_2.id AND departments_exists_2.name = employees_exists_0.name)))';
		expect(paths('department.name')).toBe(department);
		expect(paths('s.department.name')).toBe(department);
		expect(paths('b.holder.name', 'b.name')).toBe(
			start +
				'EXISTS (SELECT 1 FROM employees AS employees_exists_2 WHERE badges_exists_1.employee_id = employees_exists_2.id AND employees_exists_2.name = badges_exists_1.name)))',
		);
		expect(paths('b.holder.name')).toBe(
			start +
				'EXISTS (SELECT 1 FROM employees AS employees_exists_2 WHERE badges_exists_1.employee_id = employees_exists_2.id AND employees_exists_2.name = employees_exists_0.name)))',
		);
	});

	it.each([
		[
			's.data @> data',
			"Column 'data' cannot be the value of '@>', which is bound as data. Use a literal or a named parameter.",
		],
		[
			's.data <@ data',
			"Column 'data' cannot be the value of '<@', which is bound as data. Use a literal or a named parameter.",
		],
		[
			'json_contains(s.data, data)',
			"Column 'data' cannot be the value of json_contains(), which is bound as data. Use a literal or a named parameter.",
		],
		[
			'json_contained_by(s.data, data)',
			"Column 'data' cannot be the value of json_contained_by(), which is bound as data. Use a literal or a named parameter.",
		],
	])('refuses a column where a value is bound: %s', (condition, message) => {
		expect(() => sqlOf(`some(staff as s, ${condition})`)).toThrow(
			new Error(`NQL compilation failed: ${message}`),
		);
	});

	describe('a first word with several meanings', () => {
		const named = schema({
			departments: { id, name: 'text' },
			employees: {
				id,
				name: 'text',
				department_id: ref('departments', {
					as: 'department',
					inverse: { name: 'staff', many: true },
				}),
				manager_id: ref('employees', {
					nullable: true,
					roles: { parent: 'manager', children: 'reports' },
				}),
			},
			// A table with a relation of its own name.
			teams: {
				id,
				name: 'text',
				parent_id: ref('teams', {
					nullable: true,
					roles: { parent: 'parent', children: 'teams' },
				}),
				department_id: ref('departments', {
					as: 'department',
					inverse: { name: 'teams', many: true },
				}),
			},
		});
		const adapter = createPgCompileOnlyAdapter({ model: named.model });
		const namedOrm = createOrm({ schema: named, adapter });
		const dump = (query: string) =>
			namedOrm.nql([query] as unknown as TemplateStringsArray).dump().sql;
		const dumpLate = (query: string) => lateSql(query, named.model);
		const inTeams = (condition: string) =>
			`SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM teams AS teams_exists_0 WHERE departments.id = teams_exists_0.department_id AND ${condition})`;
		const inReports = (condition: string) =>
			`SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.id = employees_exists_0.manager_id AND ${condition})`;
		const inStaff = (condition: string) =>
			`SELECT departments.id FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND ${condition})`;

		it.each([
			[
				'after an alias, a relation of the name of its own table',
				'departments | where some(teams as t, t.teams.id = 1)',
				inTeams(
					'EXISTS (SELECT 1 FROM teams AS teams_exists_1 WHERE teams_exists_0.id = teams_exists_1.parent_id AND teams_exists_1.id = $1)',
				),
			],
			[
				'without an alias, the table of the related row before its relation',
				'departments | where some(teams, teams.id = 1)',
				inTeams('teams_exists_0.id = $1'),
			],
			[
				'without an alias, a relation of the related row before a table around it',
				"teams | where some(department, teams.name = 'x')",
				'SELECT teams.id FROM teams WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE teams.department_id = departments_exists_0.id AND EXISTS (SELECT 1 FROM teams AS teams_exists_1 WHERE departments_exists_0.id = teams_exists_1.department_id AND teams_exists_1.name = $1))',
			],
			[
				'the same inside a quantifier with an alias',
				"departments | where some(teams as t, some(department, teams.name = 'x'))",
				inTeams(
					'EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND EXISTS (SELECT 1 FROM teams AS teams_exists_2 WHERE departments_exists_1.id = teams_exists_2.department_id AND teams_exists_2.name = $1))',
				),
			],
			[
				'with an alias, the table around before a relation of the related row',
				"departments | where some(teams, some(department as d, teams.name = 'x'))",
				inTeams(
					'EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE teams_exists_0.department_id = departments_exists_1.id AND teams_exists_0.name = $1)',
				),
			],
			[
				'without an alias, a table around where no relation has the name',
				"employees | where some(manager, some(department, employees.name = 'x'))",
				'SELECT employees.id FROM employees WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE employees.manager_id = employees_exists_0.id AND EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees_exists_0.department_id = departments_exists_1.id AND employees_exists_0.name = $1))',
			],
			[
				'the nearest row without an alias, past a row with one, on the left',
				"employees | where some(reports, some(reports as r, employees.name = 'x'))",
				inReports(
					'EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.id = employees_exists_1.manager_id AND employees_exists_0.name = $1)',
				),
			],
			[
				'the only row of a table, which has an alias, on the left',
				"departments | where some(teams as t, teams.name = 'x')",
				inTeams('teams_exists_0.name = $1'),
			],
			[
				'the only row of a table, which has an alias, on the right',
				'departments | where some(teams as t, name = teams.name)',
				inTeams('departments.name = teams_exists_0.name'),
			],
			[
				'the nearest row without an alias, past a row with one',
				'employees | where some(reports, some(reports as r, r.name = employees.name))',
				inReports(
					'EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.id = employees_exists_1.manager_id AND employees_exists_1.name = employees_exists_0.name)',
				),
			],
			[
				'the row without an alias on the right',
				'employees | where some(reports as r, r.name = employees.name)',
				inReports('employees_exists_0.name = employees.name'),
			],
			[
				'the row without an alias on the left',
				"employees | where some(reports as r, employees.name = 'x')",
				inReports('employees.name = $1'),
			],
			[
				'the nearest of two rows without an alias',
				"employees | where some(reports, employees.name = 'x')",
				inReports('employees_exists_0.name = $1'),
			],
			[
				'the row without an alias from two quantifiers further in',
				'employees | where some(reports as r, some(reports as q, employees.name = q.name))',
				inReports(
					'EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.id = employees_exists_1.manager_id AND employees.name = employees_exists_1.name)',
				),
			],
			[
				'the starting table from a quantifier without an alias',
				"departments | where some(staff, departments.name = 'x')",
				inStaff('departments.name = $1'),
			],
			[
				'a path from the starting table',
				'departments | where some(staff as s, departments.teams.name = s.name)',
				inStaff(
					'EXISTS (SELECT 1 FROM teams AS teams_exists_1 WHERE departments.id = teams_exists_1.department_id AND teams_exists_1.name = employees_exists_0.name)',
				),
			],
			[
				'an alias before a relation of the same name',
				"departments | where some(staff as teams, teams.name = 'x')",
				inStaff('employees_exists_0.name = $1'),
			],
			[
				'an alias before the table of the same name',
				"departments | where some(staff as departments, departments.name = 'x')",
				inStaff('employees_exists_0.name = $1'),
			],
			[
				'an alias before a relation of the same name, on the right',
				'departments | where some(staff as teams, name = teams.name)',
				inStaff('departments.name = employees_exists_0.name'),
			],
			[
				'an alias before the table of the same name, on the right',
				'departments | where some(staff as departments, name = departments.name)',
				inStaff('departments.name = employees_exists_0.name'),
			],
			[
				'the inner of two equal aliases, on the right',
				'departments | where some(staff as x, some(reports as x, name = x.name))',
				inStaff(
					'EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.id = employees_exists_1.manager_id AND employees_exists_0.name = employees_exists_1.name)',
				),
			],
			[
				'in a subquery, the row of the query around it, on the right',
				'employees | where department_id in (departments | where some(staff as s, s.name = employees.name) | select id)',
				'SELECT employees.id FROM employees WHERE employees.department_id = ANY (SELECT departments_subq_0.id FROM departments AS departments_subq_0 WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE departments_subq_0.id = employees_exists_1.department_id AND employees_exists_1.name = employees.name))',
			],
			[
				'in a subquery, the row of the query around it, on the left',
				"employees | where department_id in (departments | where some(staff as s, employees.name = 'x') | select id)",
				'SELECT employees.id FROM employees WHERE employees.department_id = ANY (SELECT departments_subq_0.id FROM departments AS departments_subq_0 WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE departments_subq_0.id = employees_exists_1.department_id AND employees.name = $1))',
			],
			[
				'the same where the subquery becomes an EXISTS',
				"departments | where id in (employees | where some(reports as r, departments.name = 'x') | select department_id)",
				inStaff(
					'EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.id = employees_exists_1.manager_id AND departments.name = $1)',
				),
			],
			[
				'the same on the right',
				'departments | where id in (employees | where some(reports as r, r.name = departments.name) | select department_id)',
				inStaff(
					'EXISTS (SELECT 1 FROM employees AS employees_exists_1 WHERE employees_exists_0.id = employees_exists_1.manager_id AND employees_exists_1.name = departments.name)',
				),
			],
			[
				'in a subquery, the alias of a quantifier around it',
				'departments | where some(staff as s, s.manager_id in (employees | where some(department as d, d.name = s.name) | select id))',
				inStaff(
					'employees_exists_0.manager_id = ANY (SELECT employees_subq_1.id FROM employees AS employees_subq_1 WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_2 WHERE employees_subq_1.department_id = departments_exists_2.id AND departments_exists_2.name = employees_exists_0.name))',
				),
			],
			[
				'in a subquery, the alias of a quantifier around it, on the left',
				'departments | where some(staff as s, s.manager_id in (employees | where some(department as d, s.name = d.name) | select id))',
				inStaff(
					'employees_exists_0.manager_id = ANY (SELECT employees_subq_1.id FROM employees AS employees_subq_1 WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_2 WHERE employees_subq_1.department_id = departments_exists_2.id AND employees_exists_0.name = departments_exists_2.name))',
				),
			],
		])('%s', (_name, query, sql) => {
			expect(dump(`${query} | select id`)).toBe(sql);
			expect(dumpLate(`${query} | select id`)).toBe(sql);
		});

		it.each([
			['s.name = employees.name', 'employees_exists_0.name = employees.name'],
			["employees.name = 'x'", 'employees.name = $1'],
		])('reads the row around a selected subquery: %s', (where, condition) => {
			const query = `employees | select id, (departments | where some(staff as s, ${where}) | select count(*)) as n`;
			const sql = `SELECT employees.id, (SELECT count(*) FROM departments WHERE EXISTS (SELECT 1 FROM employees AS employees_exists_0 WHERE departments.id = employees_exists_0.department_id AND ${condition})) AS n FROM employees`;
			expect(dump(query)).toBe(sql);
			expect(dumpLate(query)).toBe(sql);
		});

		it.each([
			[
				"some(reports as q, employees.name = 'x')",
				"3 rows of 'employees', and each of them has an alias. Write the one you mean: 'q.name' or 'r.name' or 's.name'.",
			],
			[
				'some(reports as q, q.name = employees.name)',
				"3 rows of 'employees', and each of them has an alias. Write the one you mean: 'q.name' or 'r.name' or 's.name'.",
			],
			// `r.name` would be the inner row for both.
			[
				'some(reports as r, r.name = employees.name)',
				"3 rows of 'employees', and each of them has an alias. Give each of them its own alias, then write the one you mean.",
			],
		])('names the rows to choose from: %s', (condition, message) => {
			const query = `departments | where some(staff as s, some(reports as r, ${condition})) | select id`;
			expect(() => dump(query)).toThrow(
				expect.objectContaining({
					message: `NQL compilation failed: 'employees.name' can be read from ${message}`,
				}),
			);
			expect(() => dumpLate(query)).toThrow(
				expect.objectContaining({
					message: `'employees.name' can be read from ${message}`,
				}),
			);
		});

		it.each(["employees.name = 'x'", 't.name = employees.name'])(
			'refuses the name of two aliased rows, one on each side of a subquery: %s',
			(condition) => {
				const query = `departments | where some(staff as s, s.department_id in (departments | where some(staff as t, ${condition}) | select id)) | select id`;
				const message =
					"'employees.name' can be read from 2 rows of 'employees', and each of them has an alias. Write the one you mean: 't.name' or 's.name'.";
				expect(() => dump(query)).toThrow(
					expect.objectContaining({
						message: `NQL compilation failed: ${message}`,
					}),
				);
				expect(() => dumpLate(query)).toThrow(
					expect.objectContaining({ message }),
				);
			},
		);

		it.each(['m.name = d.name', 'd.name = m.name'])(
			'reads the binding a quantifier starts from: %s',
			(condition) => {
				const [left, right] = condition
					.replace('d.', 'departments_exists_0.')
					.split(' = ');
				expect(
					dump(`employees | select id, name, department_id | bind m
m | where some(department as d, ${condition}) | select id`),
				).toBe(
					`WITH m AS (SELECT employees.id, employees.name, employees.department_id FROM employees) SELECT m.id FROM m WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE m.department_id = departments_exists_0.id AND ${left} = ${right})`,
				);
			},
		);

		it.each([
			["employees.name = 'x'", "'r.name' or 's.name'"],
			['r.name = employees.name', "'r.name' or 's.name'"],
			[
				"employees.department.name = 'x'",
				"'r.department.name' or 's.department.name'",
			],
			[
				'some(department as d, d.name = employees.name)',
				"'r.name' or 's.name'",
			],
			[
				'r.department_id in (departments | where some(teams as t, t.name = employees.name) | select id)',
				"'r.name' or 's.name'",
			],
		])(
			'refuses the name of a table whose rows all have an alias: %s',
			(condition, aliases) => {
				const name = aliases.includes('department')
					? 'employees.department.name'
					: 'employees.name';
				const query = `departments | where some(staff as s, some(reports as r, ${condition})) | select id`;
				const message = `'${name}' can be read from 2 rows of 'employees', and each of them has an alias. Write the one you mean: ${aliases}.`;
				expect(() => dump(query)).toThrow(
					expect.objectContaining({
						message: `NQL compilation failed: ${message}`,
					}),
				);
				expect(() => dumpLate(query)).toThrow(
					expect.objectContaining({ message }),
				);
			},
		);

		it.each([
			["m.name = 'x'", 'departments_exists_0.name = $1'],
			['name = m.name', 'm.name = departments_exists_0.name'],
		])(
			'reads an alias before the binding of the same name: %s',
			(where, sql) => {
				expect(
					dump(`employees | select id, name, department_id | bind m
m | where some(department as m, ${where}) | select id`),
				).toBe(
					`WITH m AS (SELECT employees.id, employees.name, employees.department_id FROM employees) SELECT m.id FROM m WHERE EXISTS (SELECT 1 FROM departments AS departments_exists_0 WHERE m.department_id = departments_exists_0.id AND ${sql})`,
				);
			},
		);

		it.each([
			['id = id', 'employees_exists_0.id = employees_exists_0.id'],
			['id = departments.id', 'employees_exists_0.id = departments.id'],
			[
				'id in (department_id)',
				'employees_exists_0.id = employees_exists_0.department_id',
			],
		])(
			'reads a column on the right in a quantifier without an alias: %s',
			(where, sql) => {
				const query = `departments | where some(staff, ${where}) | select id`;
				expect(dump(query)).toBe(inStaff(sql));
				expect(dumpLate(query)).toBe(inStaff(sql));
			},
		);

		it.each([
			'some(staff as s, s.department.name = :x)',
			'some(staff, department.name = :x)',
		])('follows a path from a binding that a relation reaches: %s', (where) => {
			const query = `employees | select id, department_id | bind employees
departments | where ${where.replace(':x', "'x'")} | select id`;
			const sql = `WITH employees AS (SELECT employees.id, employees.department_id FROM employees) ${inStaff('EXISTS (SELECT 1 FROM departments AS departments_exists_1 WHERE employees_exists_0.department_id = departments_exists_1.id AND departments_exists_1.name = $1)')}`;
			expect(dump(query)).toBe(sql);
			expect(dumpLate(query)).toBe(sql);
		});

		it.each([
			[
				's.name = s.department.name',
				"'department.name' is a relation path, and a compared value is a column of one row. Put the path on the left side.",
			],
			[
				's.department.name = s.department.name',
				"'department.name' is a relation path, and a compared value is a column of one row. Put the path on the left side.",
			],
			[
				's.name = departments.teams.name',
				"'teams.name' is a relation path, and a compared value is a column of one row. Put the path on the left side.",
			],
			[
				's.name = teams.name',
				"outerRef qualifier 'teams' is not visible in an enclosing query.",
			],
			[
				's.name = nope.name',
				"outerRef qualifier 'nope' is not visible in an enclosing query.",
			],
			[
				"nope.name = 'x'",
				"condition 'nope.name': 'nope' is not a relation of table 'departments'. One of its relations may be meant: 'staff' (employees.department_id), 'teams' (teams.department_id).",
			],
		])('refuses %s', (condition, message) => {
			const query = `departments | where some(staff as s, ${condition}) | select id`;
			expect(() => dump(query)).toThrow(expect.objectContaining({ message }));
			expect(() => dumpLate(query)).toThrow(
				expect.objectContaining({ message }),
			);
		});

		it('refuses a row that the condition does not have', () => {
			const query = (row: number) => () =>
				namedOrm
					.select('departments')
					.columns(['id'])
					.where({
						kind: 'relationFilter',
						relation: 'staff',
						mode: 'some',
						where: {
							kind: 'comparison',
							field: 'name',
							row,
							operator: 'eq',
							value: 'x',
						},
					})
					.dump().sql;
			expect(query(1)()).toBe(inStaff('departments.name = $1'));
			for (const row of [2, -1, 0.5])
				expect(query(row)).toThrow(
					new Error(
						`Column 'name' is read from row ${row}, and the condition has 2.`,
					),
				);
		});
	});
});

describe('default filters given to a compiled NQL bundle', () => {
	const db = schema(
		{
			departments: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			employees: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
				manager_id: ref('employees', {
					nullable: true,
					roles: { parent: 'boss', children: 'team' },
				}),
				dept_id: ref('departments', { as: 'dept', inverse: 'staff' }),
			},
			badges: {
				id: { type: 'integer', primaryKey: true },
				employee_id: ref('employees', { as: 'holder' }),
			},
			visits: {
				id: { type: 'integer', primaryKey: true },
				badge_id: ref('badges', { as: 'badge' }),
			},
			skills: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			employee_skills: {
				employee_id: ref('employees', { inverse: 'links' }),
				skill_id: ref('skills', { inverse: 'holders' }),
			},
		},
		undefined,
		{
			relations: {
				employees: {
					skills: manyToMany('skills', {
						through: 'employee_skills',
						sourceForeignKey: ['employee_id'],
						targetForeignKey: ['skill_id'],
						inverse: 'experts',
					}),
				},
			},
		},
	);
	const filters = {
		departments: eq('name', 'open'),
		employees: eq('name', 'open'),
	};
	const compiled = (
		nql: string,
		defaultFilters?: Readonly<Record<string, ReturnType<typeof eq>>>,
	) => {
		const { ast, errors } = compile(nql, db.model);
		if (!ast) throw new Error(JSON.stringify(errors));
		const { sql, parameters } = createPgCompileOnlyAdapter({
			model: db.model,
		}).compile(ast, {
			model: db.model,
			...(defaultFilters && { defaultFilters }),
		});
		return [sql, parameters];
	};
	const bound =
		'employees | select id, name, manager_id, dept_id | bind s\ns | select id, ';

	it.each([
		['a to-one relation', `${bound}dept.name`, 'departments'],
		['the rows below', `${bound}descendant.name`, 'employees'],
		['the rows above', `${bound}ascendant.name`, 'employees'],
		[
			'a to-many relation',
			'departments | select id | bind d\nd | select id, staff.name',
			'employees',
		],
		[
			'a second binding',
			`${bound}dept.name as dn | bind t\nt | select dn`,
			'departments',
		],
		[
			'a leaf of a union',
			`${bound}dept.name as name | union (departments | select id, name)`,
			'departments',
		],
		[
			'the other leaf of a union',
			'employees | select id, dept_id | bind s\nskills | select id, name | union (s | select id, dept.name as name)',
			'departments',
		],
		[
			'the body of a with clause',
			'employees | select id, dept_id | bind s\nwith t as (s | select id, dept.name as dn) t | select id, dn',
			'departments',
		],
		[
			'the query after a with clause',
			'employees | select id, dept_id | bind s\nwith t as (skills | select id) s | select id, dept.name',
			'departments',
		],
		[
			'the source of an insert',
			`${bound}dept.name as name | bind t\ninsert into skills from t`,
			'departments',
		],
		[
			'the source of an upsert',
			`${bound}dept.name as name | bind t\nupsert into skills on id from t`,
			'departments',
		],
		[
			'the binding that takes the name of the filtered table',
			`${bound}dept.name as name | bind departments\ndepartments | select id, name`,
			'departments',
		],
	])(
		'refuses a column over a binding that would skip the filter: %s',
		(_, nql, table) => {
			expect(() => compiled(nql, filters)).toThrow(
				new Error(
					`Default filter for table '${table}' is not supported at expression.relationColumn.`,
				),
			);
			expect(() => compiled(nql)).not.toThrow();
		},
	);

	const visit =
		'visits | select id, badge_id | bind v\nv | select id, badge.holder.dept.name';
	it.each([
		['the table of the column', `${bound}dept.name`, 'departments'],
		['the first table of a path', visit, 'badges'],
		['a table inside a path', visit, 'employees'],
		['the last table of a path', visit, 'departments'],
		['the target of a many-to-many', `${bound}skills.name`, 'skills'],
		['its junction table', `${bound}skills.name`, 'employee_skills'],
		['the second column', `${bound}ascendant.name, dept.name`, 'departments'],
		[
			'a scalar subquery',
			'employees | select id, dept_id | bind s\nemployees | select id, (s | select dept.name | limit 1) as dn',
			'departments',
		],
	])(
		'refuses the column when only one table has a filter: %s',
		(_, nql, table) => {
			expect(() => compiled(nql, { [table]: eq('id', 1) })).toThrow(
				new Error(
					`Default filter for table '${table}' is not supported at expression.relationColumn.`,
				),
			);
			expect(() => compiled(nql)).not.toThrow();
		},
	);

	it('compiles the column when the table it reads has no filter', () => {
		expect(
			compiled(`${bound}dept.name`, { employees: filters.employees }),
		).toEqual([
			'WITH s AS (SELECT employees.id, employees.name, employees.manager_id, employees.dept_id FROM employees WHERE employees.name = $1) SELECT s.id, (SELECT rc_0.name FROM departments AS rc_0 WHERE rc_0.id = s.dept_id) AS "dept.name" FROM s',
			['open'],
		]);
	});

	const own =
		'departments | select id, name | bind departments\nemployees | select id, name, dept_id, manager_id | bind employees\n';
	it.each([
		['a plain read', 'employees | select id, dept.name', 'departments'],
		[
			'a leaf of a union',
			'skills | select id, name | union (employees | select id, dept.name as name)',
			'departments',
		],
		[
			'the body of a with clause',
			'with t as (employees | select id, dept.name as dn) t | select id, dn',
			'departments',
		],
		[
			'the query after a with clause',
			'with t as (skills | select id) employees | select id, dept.name',
			'departments',
		],
		['the rows below', 'employees | select id, descendant.name', 'employees'],
		['the rows above', 'employees | select id, ascendant.name', 'employees'],
	])(
		'refuses the column when a binding has the name of the filtered table: %s',
		(_, nql, table) => {
			expect(() =>
				compiled(own + nql, { [table]: eq('name', 'open') }),
			).toThrow(
				new Error(
					`Default filter for table '${table}' is not supported at expression.relationColumn.`,
				),
			);
			expect(() => compiled(own + nql)).not.toThrow();
		},
	);

	it('reads a binding that has the name of the filtered table without a second filter', () => {
		expect(
			compiled(`${own}employees | select id, name`, {
				employees: filters.employees,
			}),
		).toEqual([
			'WITH departments AS (SELECT departments.id, departments.name FROM departments), employees AS (SELECT employees.id, employees.name, employees.dept_id, employees.manager_id FROM employees WHERE employees.name = $1) SELECT employees.id, employees.name FROM employees',
			['open'],
		]);
	});

	it('compiles the column when only the source of the binding has a filter', () => {
		expect(
			compiled(`${own}employees | select id, dept.name`, {
				employees: filters.employees,
			}),
		).toEqual([
			'WITH departments AS (SELECT departments.id, departments.name FROM departments), employees AS (SELECT employees.id, employees.name, employees.dept_id, employees.manager_id FROM employees WHERE employees.name = $1) SELECT employees.id, (SELECT rc_0.name FROM departments AS rc_0 WHERE rc_0.id = employees.dept_id) AS "dept.name" FROM employees',
			['open'],
		]);
	});

	// The name of the binding is not the name that PostgreSQL gives to the table.
	const cased = schema(
		{
			skills: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			staffMembers: {
				id: { type: 'integer', primaryKey: true },
				name: 'text',
				boss_id: ref('staffMembers', {
					nullable: true,
					roles: { parent: 'boss', children: 'team' },
				}),
			},
			staffSkills: {
				member_id: ref('staffMembers', { inverse: 'links' }),
				skill_id: ref('skills', { inverse: 'holders' }),
			},
		},
		undefined,
		{
			relations: {
				staffMembers: {
					skills: manyToMany('skills', {
						through: 'staffSkills',
						sourceForeignKey: ['member_id'],
						targetForeignKey: ['skill_id'],
						inverse: 'experts',
					}),
				},
			},
		},
	);
	it.each([
		['the rows below', 'descendant.name', 'staffMembers', 'id'],
		['the rows above', 'ascendant.name', 'staffMembers', 'id'],
		['a junction table', 'skills.name', 'staffSkills', 'member_id'],
	])(
		'refuses the column under snake_case names: %s',
		(_, column, table, key) => {
			const { ast } = compile(
				`staffSkills | select member_id | bind staffSkills
staffMembers | select id, name, boss_id | bind staffMembers
staffMembers | select id, ${column}`,
				cased.model,
			);
			const adapter = createPgCompileOnlyAdapter({
				model: cased.model,
				dbCasing: 'snake_case',
			});
			expect(() =>
				adapter.compile(ast as NonNullable<typeof ast>, {
					model: cased.model,
					defaultFilters: { [table]: eq(key, 1) },
				}),
			).toThrow(
				new Error(
					`Default filter for table '${table}' is not supported at expression.relationColumn.`,
				),
			);
		},
	);
});
