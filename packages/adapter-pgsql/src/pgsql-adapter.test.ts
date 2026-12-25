import { runInNewContext } from 'node:vm';
import { plan as nativePlan, POSTGRESQL_CAPABILITIES } from '@dbsp/core';
/**
 * PgAdapter Unit Tests
 *
 * Tests adapter interface implementation without database connection.
 */

import {
	and,
	any,
	array,
	cast,
	createHookManager,
	createOrm,
	eq,
	exists,
	existsSubquery,
	exprRef,
	inArray,
	inSubquery,
	isNull,
	like,
	ModelIRImpl,
	neq,
	not,
	or,
	type PlanReport,
	param,
	ref,
	relationColumn,
	resetLogger,
	schema,
	setLogger,
	silentLogger,
	some,
	subquery,
} from '@dbsp/core';
import {
	chargedReadEntry,
	observeCompileCache,
	supportsExecution,
} from '@dbsp/core/internal';
import {
	brandValue,
	EXPRESSION_BRAND,
	type QueryIntent,
	type WhereIntent,
} from '@dbsp/types';
import {
	projectionlessCompiledQuery,
	rebuildCompiledQuery,
} from '@dbsp/types/adapter-sdk';
import type { Pool, PoolClient, QueryConfig } from 'pg';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { withMockDriverRows } from './__tests__/pg-driver-fixture.js';
import {
	PgAdapter as AdapterClass,
	createPgAdapter as createAdapter,
	createPgCompileOnlyAdapter,
	PgPreparedStatementReplayError,
	PgTransactionAbortedError,
} from './pgsql-adapter.js';
import { createPgPhysicalModel } from './physical-model/index.js';
import {
	derivePreparedStatementFingerprint,
	derivePreparedStatementName,
} from './prepared-statements.js';

const createPgAdapter = withMockDriverRows(createAdapter);
const PgAdapter = withMockDriverRows(AdapterClass);
type PgAdapter = AdapterClass;

// ============================================================================
// Mock Pool
// ============================================================================

function createMockPool(): Pool {
	return {
		query: vi.fn<Pool['query']>(),
		connect: vi.fn<Pool['connect']>(),
		end: vi.fn<Pool['end']>(),
		// Add other Pool methods as needed
	} as unknown as Pool;
}

const cacheSchema = schema({
	files: {
		id: { type: 'integer', primaryKey: true },
		project_id: 'integer',
		path: 'text',
		language: 'text',
		hash: 'text',
		line_count: 'integer',
		size: 'integer',
		mtime_ns: { type: 'bigint', js: 'bigint' },
		ctime_ns: { type: 'bigint', js: 'bigint' },
		status: 'text',
		skip_reason: 'text',
		dirty_at: 'text',
		parser_model_version: 'text',
		classified_max_file_size: 'integer',
	},
	symbols: {
		id: { type: 'integer', primaryKey: true },
		file_id: ref('files', { as: 'file' }),
		parent_id: 'integer',
		kind: 'text',
		name: 'text',
		signature: 'text',
		start_line: 'integer',
		end_line: 'integer',
		start_col: 'integer',
		end_col: 'integer',
		body_hash: 'text',
		parameters_hash: 'text',
		doc_comment: 'text',
		type_annotation: 'text',
		exported: 'boolean',
		is_async: 'boolean',
		name_searchable: 'text',
		doc_searchable: 'text',
		llm_description: 'text',
		description_stale: 'boolean',
	},
	calls: {
		id: { type: 'integer', primaryKey: true },
		caller_id: ref('symbols', { as: 'caller' }),
		caller_file_id: ref('files', { as: 'callerFile' }),
		callee_id: 'integer',
		call_line: 'integer',
		edge_type: 'text',
		reference_kind: 'text',
	},
});

function emptyDescription(
	names: readonly string[],
): Awaited<ReturnType<Pool['query']>> {
	return {
		rows: [],
		rowCount: 0,
		command: 'SELECT',
		fields: names.map((name) => ({ name })),
	} as unknown as Awaited<ReturnType<Pool['query']>>;
}

function positionalSubmission(text: unknown, values: unknown) {
	return { text, values, rowMode: 'array' };
}

function submittedConfig(input: unknown): QueryConfig {
	return input as QueryConfig;
}

function captureReadFixture(
	rows: Record<string, unknown>[] = [],
	names: readonly string[] = ['id'],
) {
	const pool = createMockPool();
	vi.mocked(pool.query).mockResolvedValue({
		rows,
		rowCount: rows.length,
		command: 'SELECT',
		fields: names.map((name) => ({ name })),
		oid: 0,
	} as unknown as Awaited<ReturnType<Pool['query']>>);
	const adapter = new PgAdapter(pool, { model: cacheSchema.model });
	const orm = createOrm({ schema: cacheSchema, adapter });
	return { orm, pool, adapter };
}

function hitCounters() {
	const stats = observeCompileCache();
	const before = { ...stats };
	return () => {
		const controls = process.env.DBSP_COMPILE_CACHE_RECEIPTS ? 1 : 0;
		expect(stats.hits - before.hits).toBe(1);
		expect(stats.plans - before.plans).toBe(controls);
		expect(stats.compiles - before.compiles).toBe(controls);
		expect(stats.templates - before.templates).toBe(0);
	};
}

describe('a typed ref beside the same name as text (#1939)', () => {
	const db = schema({
		author: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		posts: {
			id: { type: 'integer', primaryKey: true },
			authorId: ref('author', { as: 'author' }),
			editorId: ref('author', { as: 'editor' }),
		},
	} as const);
	const refusal =
		"Invalid orderBy: path 'author.name' starts at table 'posts', from which this query joins no 'author'. Add .join('author') to read it.";

	it('is refused after the text was cached', async () => {
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']) as never);
		const orm = createOrm({
			schema: db,
			adapter: new PgAdapter(pool, { model: db.model }),
		});
		const posts = () => orm.select('posts').columns(['id']).join('editor');
		await posts().orderBy('author.name').all();
		await posts().orderBy('author.name').all();
		const check = hitCounters();
		await posts().orderBy('author.name').all();
		check();
		await expect(
			posts().orderBy(orm.tables.posts.author.name).all(),
		).rejects.toThrow(refusal);
		expect(pool.query).toHaveBeenCalledTimes(3);
	});

	it('is still cached when a join follows its relation', async () => {
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']) as never);
		const orm = createOrm({
			schema: db,
			adapter: new PgAdapter(pool, { model: db.model }),
		});
		const read = () =>
			orm
				.select('posts')
				.columns(['id'])
				.join('author', { as: 'writer' })
				.orderBy(orm.tables.posts.author.name)
				.all();
		await read();
		await read();
		const check = hitCounters();
		await read();
		check();
	});

	const from =
		'FROM posts JOIN author AS editor ON posts."editorId" = editor.id';

	const hooked = (change: (intent: QueryIntent) => QueryIntent) => {
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']) as never);
		const orm = createOrm({
			schema: db,
			adapter: new PgAdapter(pool, { model: db.model }),
			hooks: createHookManager().beforeQuery((context) => ({
				...context,
				intent: change(context.intent),
			})),
		});
		return {
			pool,
			name: orm.tables.posts.author.name,
			posts: orm.select('posts').columns(['id']).join('editor'),
		};
	};

	it.each<[string, (intent: QueryIntent) => QueryIntent]>([
		['spreads the intent', (intent) => ({ ...intent, limit: 5 })],
		['clones the intent', (intent) => structuredClone(intent)],
		[
			'builds the intent anew',
			({ type, from, select, joins, orderBy }) =>
				({ type, from, select, joins, orderBy, limit: 1 }) as QueryIntent,
		],
		[
			'removes the join of the relation',
			(intent) => ({
				...intent,
				joins: intent.joins!.filter(
					(join) => !('relation' in join && join.relation === 'author'),
				),
			}),
		],
	])('is refused when a hook %s', async (label, change) => {
		const { pool, posts, name } = hooked(change);
		const query = label.startsWith('removes')
			? posts.join('author', { as: 'writer' })
			: posts;
		await expect(query.orderBy(name).all()).rejects.toThrow(refusal);
		expect(pool.query).not.toHaveBeenCalled();
	});

	it('is read through the join that a hook adds', async () => {
		const { pool, posts, name } = hooked((intent) => ({
			...intent,
			joins: [
				...intent.joins!,
				{ relation: 'author', alias: 'writer', type: 'inner' },
			],
		}));
		await posts.orderBy(name).all();
		expect(submittedConfig(vi.mocked(pool.query).mock.lastCall?.[0]).text).toBe(
			`SELECT posts.id ${from} JOIN author AS writer ON posts."authorId" = writer.id ORDER BY writer.name ASC`,
		);
	});

	it('is not refused when a hook puts another column in its place', async () => {
		const sent = async (
			change: (intent: QueryIntent) => QueryIntent,
			clause: 'orderBy' | 'groupBy' | 'distinctOn',
		) => {
			const { pool, posts, name } = hooked(change);
			await (clause === 'groupBy'
				? posts.groupBy([name])
				: posts[clause](name)
			).all();
			return submittedConfig(vi.mocked(pool.query).mock.lastCall?.[0]).text;
		};
		expect(
			await sent(
				(intent) => ({
					...intent,
					orderBy: [{ field: 'id', direction: 'desc' }],
				}),
				'orderBy',
			),
		).toBe(`SELECT posts.id ${from} ORDER BY posts.id DESC`);
		expect(
			await sent((intent) => ({ ...intent, groupBy: ['id'] }), 'groupBy'),
		).toBe(`SELECT posts.id ${from} GROUP BY posts.id`);
		expect(
			await sent((intent) => ({ ...intent, distinctOn: ['id'] }), 'distinctOn'),
		).toBe(`SELECT DISTINCT ON (id) posts.id ${from}`);
	});
});

describe('captured compiled parameters', () => {
	it('binds two observations of the same getter array at their own positions', async () => {
		const { orm, pool } = captureReadFixture();
		let reads = 0;
		const input: (string | null)[] = ['a', null];
		Object.defineProperty(input, 1, {
			configurable: true,
			enumerable: true,
			get() {
				return reads++ === 0 ? null : 'b';
			},
		});
		const query = orm.selectExpression(
			array(cast(param(input), 'text[]'), cast(param(input), 'text[]')),
		);
		expect([query.sql, query.parameters.length, reads]).toStrictEqual([
			"SELECT ARRAY[CASE WHEN CASE WHEN NOT ((CAST($1 AS text[]))[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('array cast: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality(CAST($1 AS text[]))) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END THEN CAST($1 AS text[]) ELSE NULL END, CAST($2 AS text[])]",
			2,
			2,
		]);
		await query.execute();
		const sent = vi.mocked(pool.query).mock.lastCall;
		expect(submittedConfig(sent?.[0]).text).toBe(query.sql);
		expect(submittedConfig(sent?.[0]).values).toStrictEqual([
			['a', null],
			['a', 'b'],
		]);
	});

	it('captures cross-realm dates, shared views, JSON and accessor values', async () => {
		const { orm, pool } = captureReadFixture();
		const date = runInNewContext(
			"new Date('2025-01-02T00:00:00.000Z')",
		) as Date;
		const shared = runInNewContext(
			'new Uint8Array(new SharedArrayBuffer(2))',
		) as Uint8Array;
		shared.set([10, 0]);
		const plain = runInNewContext("({tag: 'saved'})") as { tag: string };
		let getterValue = 'saved';
		const getter = Object.defineProperty({}, 'tag', {
			enumerable: true,
			get: () => getterValue,
		});
		const result = orm.selectExpression(
			cast(param([date, shared, plain, getter]), 'text[]'),
		);
		date.setUTCFullYear(2028);
		shared[0] = 20;
		plain.tag = 'changed';
		getterValue = 'changed';
		await result.execute();
		const sent = vi.mocked(pool.query).mock.lastCall;
		expect(submittedConfig(sent?.[0]).text).toBe('SELECT CAST($1 AS text[])');
		const leaves = submittedConfig(sent?.[0]).values![0] as unknown[];
		expect(leaves[0]).toStrictEqual(new Date('2025-01-02T00:00:00.000Z'));
		expect(Array.from(leaves[1] as Uint8Array)).toStrictEqual([10, 0]);
		expect(JSON.stringify(leaves[2])).toBe('{"tag":"saved"}');
		expect(JSON.stringify(leaves[3])).toBe('{"tag":"saved"}');
	});

	it('captures a top-level plain-object parameter without reading its accessor', async () => {
		const { orm, pool } = captureReadFixture();
		let reads = 0;
		const value = Object.defineProperty(
			{ nested: { tag: 'saved' } },
			'ignored',
			{
				enumerable: false,
				get() {
					reads++;
					return 'unchanged';
				},
			},
		);
		const result = orm.selectExpression(cast(param(value), 'jsonb'));
		expect(reads).toBe(0);
		value.nested.tag = 'edited';
		await result.execute();
		expect(reads).toBe(0);
		const sent = vi.mocked(pool.query).mock.lastCall;
		expect(submittedConfig(sent?.[0]).text).toBe('SELECT CAST($1 AS jsonb)');
		expect(JSON.stringify(submittedConfig(sent?.[0]).values![0])).toBe(
			'{"nested":{"tag":"saved"}}',
		);
	});

	it('detaches mutable native array leaves from both published and original values', async () => {
		const { orm, pool } = captureReadFixture();
		const shared = new Uint8Array(new SharedArrayBuffer(2));
		shared.set([5, 6]);
		const original = [
			Buffer.from('abc'),
			new Date('2025-01-02T00:00:00.000Z'),
			Uint8Array.of(1, 2),
			{ tag: 'saved' },
			shared,
		];
		const result = orm.selectExpression(cast(param(original), 'text[]'));
		const published = result.parameters[0] as unknown[];
		const publishedBuffer = published[0] as Buffer;
		(original[0] as Buffer)[0] = 120;
		(original[1] as Date).setUTCDate(3);
		(original[2] as Uint8Array)[0] = 9;
		(original[3] as { tag: string }).tag = 'changed';
		shared[0] = 9;
		(published[0] as Buffer)[1] = 120;
		(published[1] as Date).setUTCDate(4);
		(published[2] as Uint8Array)[1] = 9;
		(published[3] as { tag: string }).tag = 'published';
		(published[4] as Uint8Array)[1] = 9;
		Object.defineProperty(published, 0, {
			get: () => {
				throw new Error('published leaf read');
			},
		});
		expect(Object.isFrozen(result.parameters)).toBe(true);
		await result.execute();
		const sent = vi.mocked(pool.query).mock.lastCall;
		expect(submittedConfig(sent?.[0]).text).toBe('SELECT CAST($1 AS text[])');
		const sentArray = submittedConfig(sent?.[0]).values![0] as unknown[];
		expect(
			Object.is(publishedBuffer.buffer, (sentArray[0] as Buffer).buffer),
		).toBe(false);
		expect(sentArray.slice(0, 3)).toStrictEqual([
			Buffer.from('abc'),
			new Date('2025-01-02T00:00:00.000Z'),
			Uint8Array.of(1, 2),
		]);
		expect(JSON.stringify(sentArray[3])).toBe('{"tag":"saved"}');
		expect(sentArray[4]).toStrictEqual(Uint8Array.of(5, 6));
	});

	it('reuses inferred ANY templates only for the same null-position guard', async () => {
		const { orm, pool, adapter } = captureReadFixture();
		const read = (values: (number | null)[]) =>
			orm.select('symbols').columns(['id']).where(any('id', values));
		const plain = read([1, 2]);
		const sparse = read([1, null]);
		const sparseFresh = sparse.dump();
		const sparseRepeat = sparse.dump();
		expect(sparseRepeat.params[0]).toStrictEqual(sparseFresh.params[0]);
		const moved = read([null, 1]);
		const undefinedLeaf = read([1, undefined] as unknown as (number | null)[]);
		const hole = [1, 2];
		Reflect.deleteProperty(hole, '1');
		const sparseHole = read(hole);
		const plainSql =
			'SELECT symbols.id FROM symbols WHERE symbols.id = ANY ($1)';
		const atTwo =
			"SELECT symbols.id FROM symbols WHERE symbols.id = ANY (COALESCE((WITH bound_array_type AS (SELECT symbols.id = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[2] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('any: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))";
		const atOne =
			"SELECT symbols.id FROM symbols WHERE symbols.id = ANY (COALESCE((WITH bound_array_type AS (SELECT symbols.id = ANY ($1)) SELECT $1 WHERE CASE WHEN NOT (($1)[1] IS DISTINCT FROM NULL) THEN true ELSE CAST(pg_catalog.concat('any: SQL NULL cells were bound as text; array_nulls must be on; array length ', pg_catalog.cardinality($1)) AS pg_catalog.int4) OPERATOR(pg_catalog.=) 0 END), NULL))";
		expect(plain.dump()).toMatchObject({ sql: plainSql, params: [[1, 2]] });
		expect(sparse.dump()).toMatchObject({ sql: atTwo, params: [[1, null]] });
		expect(moved.dump()).toMatchObject({ sql: atOne, params: [[null, 1]] });
		expect(undefinedLeaf.dump()).toMatchObject({
			sql: atTwo,
			params: [[1, undefined]],
		});
		expect(sparseHole.dump()).toMatchObject({
			sql: atTwo,
			params: [hole],
		});
		await plain.all();
		await sparse.all();
		await read([6, 7]).all();
		await read([2, null]).all();
		await moved.all();
		await read([null, 2]).all();
		const plainHit = hitCounters();
		await read([9, 8, 7]).all();
		plainHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(plainSql, [[9, 8, 7]]),
		);
		const sparseHit = hitCounters();
		await read([3, null]).all();
		sparseHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(atTwo, [[3, null]]),
		);
		const hitValues = [5, null] as (number | null)[];
		const hitQuery = read(hitValues);
		const publishedHit = hitQuery.dump();
		const underlyingExecute = adapter.execute.bind(adapter);
		const observedQueries: Parameters<typeof adapter.execute>[0][] = [];
		const executeSpy = vi
			.spyOn(adapter, 'execute')
			.mockImplementation((compiled) => {
				if (compiled.sql === atTwo) {
					if (observedQueries.length === 0) {
						expect(compiled.parameters).toStrictEqual([[5, null]]);
						const published = compiled.parameters[0] as unknown[];
						expect(Object.is(published, hitValues)).toBe(false);
						published[0] = 900;
					}
					observedQueries.push(compiled);
				}
				return underlyingExecute(compiled);
			});
		const secondHit = hitCounters();
		await hitQuery.all();
		secondHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(atTwo, [[5, null]]),
		);
		hitValues[0] = 6;
		(publishedHit.params[0] as (number | string | null)[])[1] = 'published';
		await hitQuery.all();
		expect(observedQueries).toHaveLength(2);
		executeSpy.mockRestore();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(atTwo, [[5, null]]),
		);
		const movedHit = hitCounters();
		await read([null, 4]).all();
		movedHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(atOne, [[null, 4]]),
		);
		await undefinedLeaf.all();
		await sparseHole.all();
		const pinnedQuery = vi.fn(async () => emptyDescription(['id']));
		vi.mocked(pool.connect as () => Promise<PoolClient>).mockResolvedValue({
			query: pinnedQuery,
			release: vi.fn(),
			on: vi.fn(),
			removeListener: vi.fn(),
		} as unknown as PoolClient);
		await adapter.withPinnedConnection(async (pinned) => {
			await pinned.execute(observedQueries[0]!);
		});
		expect(pinnedQuery).toHaveBeenCalledWith(
			positionalSubmission(atTwo, [[5, null]]),
		);
	});

	it('executes a selectExpression from its compile-time array value', async () => {
		const { orm, pool } = captureReadFixture();
		const input = ['a', 'b'];
		const result = orm.selectExpression(cast(param(input), 'text[]'));
		expect(result.sql).toBe('SELECT CAST($1 AS text[])');
		expect(result.parameters).toStrictEqual([['a', 'b']]);
		(result.parameters[0] as unknown[])[1] = null;
		input[0] = 'changed';

		await result.execute();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission('SELECT CAST($1 AS text[])', [['a', 'b']]),
		);
	});
});

describe('owned compiled reads', () => {
	it('checks opaque projections at cache admission, during verification and against the entry budget', () => {
		const { orm, adapter } = captureReadFixture();
		const compiler = adapter.captureCompiler(() => cacheSchema.model);
		if (!compiler)
			throw new Error('Expected to capture the PostgreSQL compiler');
		const options = { model: cacheSchema.model };
		const plan = (intent: PlanReport['intent']) =>
			nativePlan(intent, options.model, {
				dialectCapabilities: POSTGRESQL_CAPABILITIES,
			});
		const compile = (report: PlanReport) => compiler.compile(report, options);
		const builder = orm.select('files').columns(['id']).where(eq('id', 7));
		const shape = (key: string) => ({
			key,
			values: [7],
			family: 'comparison' as const,
		});
		const intent = builder.plan().intent;
		type Cache = {
			report(key: string): unknown;
			read(
				readShape: ReturnType<typeof shape>,
				intent: PlanReport['intent'],
				compiler: NonNullable<ReturnType<PgAdapter['captureCompiler']>>,
				options: { model: typeof cacheSchema.model },
				plan: (intent: PlanReport['intent']) => PlanReport,
				freshCompile: typeof compile,
			): unknown;
		};
		const cache = (
			builder as unknown as {
				ctx: { compilation: { cache: Cache } };
			}
		).ctx.compilation.cache;
		const withRecord = (record: string) => ({
			...compiler,
			compileTemplate(...args: Parameters<typeof compiler.compileTemplate>) {
				const result = compiler.compileTemplate(...args);
				if (result)
					return {
						...result,
						query: { ...result.query, resultProjection: record },
					};
				return undefined;
			},
		});
		const read = (key: string, captured = compiler, fresh = compile) =>
			cache.read(shape(key), intent, captured, options, plan, fresh);

		const mismatched = withRecord('different adapter projection');
		read('admission', mismatched);
		read('admission', mismatched);
		expect(cache.report('admission')).toEqual({
			state: 'notReusable',
			reason: 'mismatch',
		});

		const oversized = 'x'.repeat(65_536);
		const withOversized = withRecord(oversized);
		const oversizedFresh = (report: PlanReport) => ({
			...compile(report),
			resultProjection: oversized,
		});
		read('budget', withOversized, oversizedFresh);
		read('budget', withOversized, oversizedFresh);
		expect(cache.report('budget')).toEqual({
			state: 'notReusable',
			reason: 'size',
		});

		if (process.env.DBSP_COMPILE_CACHE_RECEIPTS) {
			read('verification');
			read('verification');
			expect(cache.report('verification')).toEqual({ state: 'stored' });
			const mismatchedFresh = (report: PlanReport) => ({
				...compile(report),
				resultProjection: 'different adapter projection',
			});
			// This deliberately rejected comparison is outside the verification receipt.
			const counts = observeCompileCache();
			const saved = { ...counts, verified: { ...counts.verified } };
			try {
				expect(() => read('verification', compiler, mismatchedFresh)).toThrow(
					/Compile cache verification failed.*at resultProjection/,
				);
			} finally {
				Object.assign(counts, saved);
			}
			expect(() => read('verification')).not.toThrow();
		}
	});

	it('a hit restores a truncated label to its logical key', async () => {
		const column =
			'extremelyLongCamelCaseColumnNameThatExceedsPostgresqlIdentifierLimitByFar';
		const db = schema({
			records: { id: { type: 'integer', primaryKey: true }, [column]: 'text' },
		});
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue({
			rows: [
				{
					extremely_long_camel_case_column_name_that_exceeds_postgresql_i:
						'value',
				},
			],
			rowCount: 1,
		} as unknown as Awaited<ReturnType<Pool['query']>>);
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, {
				model: db.model,
				dbCasing: 'snake_case',
			}),
		});
		const read = (id: number) =>
			orm.select('records').columns([column]).where(eq('id', id)).all();
		for (const id of [1, 2]) {
			expect(await read(id)).toEqual([{ [column]: 'value' }]);
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(
					'SELECT records.extremely_long_camel_case_column_name_that_exceeds_postgresql_i FROM records WHERE records.id = $1',
					[id],
				),
			);
		}
		const assertHit = hitCounters();
		expect(await read(3)).toEqual([{ [column]: 'value' }]);
		assertHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT records.extremely_long_camel_case_column_name_that_exceeds_postgresql_i FROM records WHERE records.id = $1',
				[3],
			),
		);
	});

	it('reuses the impact walk layer read', async () => {
		const { orm, pool } = captureReadFixture();
		const sql =
			'SELECT DISTINCT calls.caller_id FROM calls JOIN files AS "callerFile" ON calls.caller_file_id = "callerFile".id WHERE calls.callee_id = ANY ($1) AND "callerFile".project_id = $2';
		const result = (row: { caller_id: number }) =>
			({
				rows: [[row.caller_id]],
				rowCount: 1,
				fields: [{ name: 'caller_id' }],
			}) as unknown as Awaited<ReturnType<Pool['query']>>;
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['caller_id']));
		vi.mocked(pool.query)
			.mockResolvedValueOnce(result({ caller_id: 8 }))
			.mockResolvedValueOnce(result({ caller_id: 12 }));
		const stats = observeCompileCache();
		const hits = stats.hits;
		let layer = [3];
		for (let depth = 1; depth <= 3 && layer.length; depth++) {
			const calls = vi.mocked(pool.query).mock.calls.length;
			const assertHit = depth === 3 ? hitCounters() : undefined;
			const rows = await orm
				.select('calls')
				.join('callerFile')
				.where(and(any('callee_id', layer), eq('callerFile.project_id', 7)))
				.columns(['caller_id'])
				.distinct()
				.all();
			expect(vi.mocked(pool.query).mock.calls.length).toBe(calls + 1);
			expect(stats.hits - hits).toBe(depth === 3 ? 1 : 0);
			assertHit?.();
			layer = rows.map((row) => {
				if (typeof row.caller_id !== 'number')
					throw new Error('Expected a numeric caller ID');
				return row.caller_id;
			});
		}
		expect(vi.mocked(pool.query).mock.calls).toEqual([
			[positionalSubmission(sql, [[3], 7])],
			[positionalSubmission(sql, [[8], 7])],
			[positionalSubmission(sql, [[12], 7])],
		]);
		expect(stats.hits - hits).toBe(1);
	});
	it('reuses slots across value classes and keeps literal query settings in the key', async () => {
		const { orm, pool } = captureReadFixture();
		const read = (
			project: unknown,
			path: unknown,
			nulls: 'first' | 'last' = 'first',
		) =>
			orm
				.select('files')
				.columns(['id'])
				.where(and(eq('project_id', project), eq('path', path)))
				.orderBy([{ column: 'path', direction: 'asc', nulls }])
				.limit(1)
				.offset(5);
		await read(1, 'one').all();
		await read(2, 2).all();
		const query =
			'SELECT files.id FROM files WHERE files.project_id = $1 AND files.path = $2 ORDER BY files.path ASC NULLS FIRST LIMIT 1 OFFSET 5';
		for (const [project, path] of [
			['7', 'next'],
			[2, 7n],
			[-0, 0],
			[NaN, 0.125],
		]) {
			const assertHit = hitCounters();
			const calls = vi.mocked(pool.query).mock.calls.length;
			await read(project, path).all();
			assertHit();
			expect(vi.mocked(pool.query).mock.calls.length).toBe(calls + 1);
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(query, [project, path]),
			);
			const values = submittedConfig(vi.mocked(pool.query).mock.lastCall?.[0])
				.values!;
			expect(Object.is(values[0], project)).toBe(true);
			expect(Object.is(values[1], path)).toBe(true);
		}
		await read(1, null).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id FROM files WHERE files.project_id = $1 AND files.path IS NULL ORDER BY files.path ASC NULLS FIRST LIMIT 1 OFFSET 5',
				[1],
			),
		);
		await read(1, 'another').limit(2).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id FROM files WHERE files.project_id = $1 AND files.path = $2 ORDER BY files.path ASC NULLS FIRST LIMIT 2 OFFSET 5',
				[1, 'another'],
			),
		);
		await read(1, 'another').offset(6).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id FROM files WHERE files.project_id = $1 AND files.path = $2 ORDER BY files.path ASC NULLS FIRST LIMIT 1 OFFSET 6',
				[1, 'another'],
			),
		);
		await read(1, 'another', 'last').all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id FROM files WHERE files.project_id = $1 AND files.path = $2 ORDER BY files.path ASC NULLS LAST LIMIT 1 OFFSET 5',
				[1, 'another'],
			),
		);
	});

	it('does not visit the cache for decorated, sparse or accessor-backed any arrays', async () => {
		const { orm, pool } = captureReadFixture();
		const read = (values: unknown[]) =>
			orm
				.select('files')
				.columns(['id'])
				.where({ kind: 'any', field: 'id', values });
		await read([1]).all();
		await read([1]).all();
		const variant = Object.assign([1], { kind: 'param', value: [2] });
		await read(variant).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id FROM files WHERE files.id = ANY ($1)',
				[[1]],
			),
		);
		expect(read(variant).dump().meta?.compileCache).toEqual({
			state: 'bypassed',
			reason: 'construct',
		});
		const branded = brandValue([7], EXPRESSION_BRAND, true);
		await read(branded).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id FROM files WHERE files.id = ANY ($1)',
				[[7]],
			),
		);
		expect(
			submittedConfig(vi.mocked(pool.query).mock.lastCall?.[0]).values?.[0],
		).toStrictEqual(branded);
		expect(vi.mocked(pool.query).mock.lastCall?.[1]?.[0]).not.toBe(branded);
		expect(read(branded).dump().meta?.compileCache).toEqual({
			state: 'bypassed',
			reason: 'construct',
		});
		const sparse = new Array(1);
		expect(read(sparse).dump().meta?.compileCache).toEqual({
			state: 'bypassed',
			reason: 'construct',
		});
		let getterReads = 0;
		const accessor = [1];
		Object.defineProperty(accessor, 0, {
			get() {
				getterReads++;
				return 6;
			},
		});
		const fresh = createOrm({
			schema: cacheSchema,
			adapter: new PgAdapter(pool, { model: cacheSchema.model }),
			compileCache: false,
		});
		const freshDump = fresh
			.select('files')
			.columns(['id'])
			.where({ kind: 'any', field: 'id', values: accessor })
			.dump();
		const expectedReads = getterReads;
		getterReads = 0;
		const dump = read(accessor).dump();
		expect(dump.sql).toBe(freshDump.sql);
		expect(getterReads).toBe(expectedReads);
		expect(dump.meta?.compileCache).toEqual({
			state: 'bypassed',
			reason: 'construct',
		});
	});
	it('keeps inherited, virtual and custom array behavior on the fresh path', async () => {
		const db = schema({
			things: { id: { type: 'integer', primaryKey: true }, payload: 'jsonb' },
		});
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']));
		const adapter = createPgAdapter(pool, { model: db.model });
		const orm = createOrm({ schema: db, adapter });
		const control = createOrm({ schema: db, adapter, compileCache: false });
		const read = (root: typeof orm, condition: WhereIntent) =>
			root.select('things').columns(['id']).where(condition);
		const plain = { ...eq('payload', 'blue') };
		await read(orm, plain).all();
		await read(orm, plain).all();
		const inherited = Object.assign(
			Object.create({ jsonPath: ['color'], jsonMode: 'text' }),
			plain,
		);
		const get = vi.fn((target, key, receiver) =>
			key === 'jsonPath'
				? ['color']
				: key === 'jsonMode'
					? 'text'
					: Reflect.get(target, key, receiver),
		);
		const reflection = vi.fn();
		const virtual = new Proxy(plain, {
			get,
			getPrototypeOf(target) {
				reflection('prototype');
				return Reflect.getPrototypeOf(target);
			},
			getOwnPropertyDescriptor(target, key) {
				reflection('descriptor');
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
			ownKeys(target) {
				reflection('ownKeys');
				return Reflect.ownKeys(target);
			},
			has(target, key) {
				reflection('has');
				return Reflect.has(target, key);
			},
		});
		const expectedJson =
			'SELECT things.id FROM things WHERE (things.payload ->> $1) = $2';
		for (const condition of [inherited, virtual]) {
			await read(control, condition).where(eq('id', 11)).all();
			const expectedCalls = get.mock.calls.length;
			const expectedReflection = reflection.mock.calls.length;
			get.mockClear();
			reflection.mockClear();
			await read(orm, condition).where(eq('id', 11)).all();
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(expectedJson + ' AND things.id = $3', [
					'color',
					'blue',
					11,
				]),
			);
			expect(get).toHaveBeenCalledTimes(expectedCalls);
			expect(reflection).toHaveBeenCalledTimes(expectedReflection);
			get.mockClear();
			reflection.mockClear();
			await read(orm, condition).all();
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(expectedJson, ['color', 'blue']),
			);
			expect(read(orm, condition).dump().meta?.compileCache).toEqual({
				state: 'bypassed',
				reason: 'construct',
			});
			get.mockClear();
			reflection.mockClear();
		}
		const list = { kind: 'and', conditions: [eq('id', 8)] } as const;
		await read(orm, list).all();
		await read(orm, list).all();
		const remapped = [eq('id', 8)];
		Object.defineProperty(remapped, 'map', {
			value(callback: (condition: WhereIntent) => unknown) {
				return [eq('id', 16)].map(callback);
			},
		});
		const decorated = read(orm, { kind: 'and', conditions: remapped });
		await decorated.all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT things.id FROM things WHERE things.id = $1',
				[16],
			),
		);
		expect(decorated.dump().meta?.compileCache).toEqual({
			state: 'bypassed',
			reason: 'construct',
		});
		const accessor = { ...eq('id', 1) };
		const getter = vi.fn(() => 'eq');
		Object.defineProperty(accessor, 'operator', { get: getter });
		await read(control, accessor).all();
		const readsWithoutCache = getter.mock.calls.length;
		getter.mockClear();
		await read(orm, accessor).all();
		expect(getter).toHaveBeenCalledTimes(readsWithoutCache);
		const rejectionCases = [
			[{ ...eq('id', 1), extra: true }, 'construct', 1],
			[
				Object.assign(new (class TestCondition {})(), eq('id', 1)),
				'construct',
				1,
			],
			[accessor, 'construct', 1],
			[eq('id', new Date(0)), 'value', new Date(0)],
			[eq('id', new (class TestValue {})()), 'value', undefined],
		] as const;
		for (const [condition, reason, value] of rejectionCases) {
			await read(orm, condition).all();
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(
					'SELECT things.id FROM things WHERE things.id = $1',
					[value ?? ('value' in condition && condition.value)],
				),
			);
			expect(read(orm, condition).dump().meta?.compileCache).toEqual({
				state: 'bypassed',
				reason,
			});
		}
	});

	it('keeps repeated slots, alias identities and scalar classes equal to a fresh compile', async () => {
		const { orm, pool, adapter } = captureReadFixture(
			[],
			['id', 'mtime_ns', 'ctime_ns'],
		);
		const control = createOrm({
			schema: cacheSchema,
			adapter,
			compileCache: false,
		});
		const pair = (
			root: typeof orm,
			left: number | string | bigint,
			right?: number | string | bigint,
		) => {
			const first = eq('project_id', left);
			return root
				.select('files')
				.columns(['id', 'mtime_ns', 'ctime_ns'])
				.where(
					and(first, right === undefined ? first : eq('project_id', right)),
				);
		};
		await pair(orm, 1, 2).all();
		await pair(orm, 2, 2).all();
		const check = async (
			fresh: { all(): Promise<unknown> },
			cached: { all(): Promise<unknown> },
		) => {
			const expectedRows = await fresh.all();
			const expected = vi.mocked(pool.query).mock.lastCall;
			const assertHit = hitCounters();
			const calls = vi.mocked(pool.query).mock.calls.length;
			const actualRows = await cached.all();
			assertHit();
			expect(vi.mocked(pool.query).mock.calls.length).toBe(calls + 1);
			expect(actualRows).toEqual(expectedRows);
			const actual = vi.mocked(pool.query).mock.lastCall;
			expect(submittedConfig(actual?.[0]).text).toBe(
				submittedConfig(expected?.[0]).text,
			);
			const values = submittedConfig(expected?.[0]).values!;
			const actualValues = submittedConfig(actual?.[0]).values!;
			expect(actualValues).toHaveLength(values.length);
			for (const [index, value] of values.entries()) {
				expect(actualValues[index]).toStrictEqual(value);
				if (value !== null && typeof value === 'object')
					expect(actualValues[index]).not.toBe(value);
			}
		};
		for (const [left, right] of [
			[2, 7],
			[7, 2],
			[-0, NaN],
			[0, 3.125],
			[Infinity, -Infinity],
			[1n, 123456789012345678901n],
			['', '$2'],
			['line\n"雪', '7'],
			[13, undefined],
		] as const) {
			await check(pair(control, left, right), pair(orm, left, right));
		}
		const joined = (
			root: typeof orm,
			alias: string,
			value: number | string | bigint,
		) =>
			root
				.select('symbols')
				.join('file', { as: alias })
				.columns(['id', relationColumn(alias, 'path', 'path')])
				.where(eq('id', value));
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id', 'path']));
		await joined(orm, 'writer', 1).all();
		await joined(orm, 'writer', 2).all();
		const stats = observeCompileCache();
		await joined(control, 'w2', 7).all();
		const alternative = vi.mocked(pool.query).mock.lastCall;
		const before = stats.hits;
		await joined(orm, 'w2', 7).all();
		expect(stats.hits).toBe(before);
		expect(vi.mocked(pool.query).mock.lastCall).toEqual(alternative);
		for (const value of [-0, NaN, 3.125, 99n, '7']) {
			await check(
				joined(control, 'writer', value),
				joined(orm, 'writer', value),
			);
			expect(vi.mocked(pool.query).mock.lastCall?.[0]).not.toBe(
				alternative?.[0],
			);
		}
		const aliasOnlyRoot = createOrm({ schema: cacheSchema, adapter });
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']));
		const aliasOnly = (alias: string, value: number) =>
			aliasOnlyRoot
				.select('symbols')
				.join('file', { as: alias })
				.columns(['id'])
				.where(eq('id', value));
		await aliasOnly('writer', 1).all();
		await aliasOnly('writer', 2).all();
		const hitsBeforeAlias = stats.hits;
		const callsBeforeAlias = vi.mocked(pool.query).mock.calls.length;
		await aliasOnly('w2', 3).all();
		expect(stats.hits).toBe(hitsBeforeAlias);
		expect(vi.mocked(pool.query).mock.calls.length).toBe(callsBeforeAlias + 1);
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT symbols.id FROM symbols JOIN files AS w2 ON symbols.file_id = w2.id WHERE symbols.id = $1',
				[3],
			),
		);
		const typedAny = (root: typeof orm, values: readonly unknown[]) =>
			root
				.select('calls')
				.columns(['callee_id'])
				.where(
					and(
						{ kind: 'any', field: 'callee_id', values },
						eq('caller_file_id', 7),
					),
				);
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['callee_id']));
		await typedAny(orm, [1]).all();
		await typedAny(orm, [2]).all();
		for (const values of [
			[],
			[3, 5],
			['07', '9'],
			[2n],
			[-0, NaN],
			[null, true, false],
		]) {
			if (values[0] === null) {
				await typedAny(orm, [null, 0, 0]).all();
				await typedAny(orm, [null, 1, 1]).all();
			}
			await check(typedAny(control, values), typedAny(orm, values));
			expect(
				submittedConfig(vi.mocked(pool.query).mock.lastCall?.[0]).values?.[0],
			).toStrictEqual(values);
		}
	});

	it('applies each terminal before looking up or recording its read shape', async () => {
		const { pool, adapter } = captureReadFixture([{ id: 1 }]);
		const fresh = createOrm({
			schema: cacheSchema,
			adapter,
			compileCache: false,
		});
		const read = (root: typeof fresh) =>
			root.select('files').columns(['id']).where(eq('id', 1));
		const terminals = [
			['execute', (root) => read(root).execute()],
			['firstOrThrow', (root) => read(root).firstOrThrow()],
			['byId', (root) => root.select('files').columns(['id']).byId(1)],
			['byIds', (root) => root.select('files').columns(['id']).byIds([1, 2])],
			[
				'paginate',
				(root) =>
					read(root)
						.orderBy({ id: 'asc' })
						.paginate({ page: 1, perPage: 3, withCount: false }),
			],
			[
				'cursorPaginate',
				(root) =>
					read(root).orderBy({ id: 'asc' }).cursorPaginate({ limit: 3 }),
			],
		] satisfies ReadonlyArray<
			readonly [string, (root: typeof fresh) => Promise<unknown>]
		>;
		for (const [label, terminal] of terminals) {
			const root = createOrm({ schema: cacheSchema, adapter });
			if (label === 'cursorPaginate') {
				const ordinary = read(root).orderBy({ id: 'asc' });
				await ordinary.all();
				await ordinary.all();
				vi.mocked(pool.query).mockResolvedValue({
					fields: [{ name: 'id' }, { name: '__dbsp_cursor_0' }],
					rows: [[1, 1]],
					rowCount: 1,
					command: 'SELECT',
					oid: 0,
				} as unknown as Awaited<ReturnType<Pool['query']>>);
			}
			const before = vi.mocked(pool.query).mock.calls.length;
			const expectedRows = await terminal(fresh);
			const expected = vi.mocked(pool.query).mock.calls.slice(before);
			const counters = observeCompileCache();
			const initial = counters.hits;
			for (let visit = 0; visit < 3; visit++) {
				const calls = vi.mocked(pool.query).mock.calls.length;
				expect(await terminal(root), label).toEqual(expectedRows);
				expect(vi.mocked(pool.query).mock.calls.slice(calls), label).toEqual(
					expected,
				);
				if (label === 'byIds' || label === 'cursorPaginate' || visit < 2)
					expect(counters.hits, label).toBe(initial);
			}
			if (label === 'execute' || label === 'byId')
				expect(counters.hits - initial, label).toBe(1);
		}
	});

	it('routes scoped reads to their own clients and compiler scope', async () => {
		const { orm, pool } = captureReadFixture();
		const query = vi.fn(async () => emptyDescription(['id']));
		const client = {
			query,
			release: vi.fn(),
			on: vi.fn(),
			removeListener: vi.fn(),
		};
		vi.mocked(pool.connect as () => Promise<PoolClient>).mockResolvedValue(
			client as unknown as PoolClient,
		);
		const read = (root: typeof orm, value: number) =>
			root.select('files').columns(['id']).where(eq('id', value));
		const context = (root: typeof orm) =>
			(
				read(root, 1) as unknown as {
					ctx: {
						compilation: {
							compiler: NonNullable<
								ReturnType<NonNullable<PgAdapter['captureCompiler']>>
							>;
						};
					};
				}
			).ctx.compilation.compiler;
		const compiler = context(orm);
		const sql = 'SELECT files.id FROM files WHERE files.id = $1';
		await read(orm, 1).all();
		await read(orm, 2).all();
		const transactionHit = hitCounters();
		await orm.transaction(async (scoped) => {
			expect(context(scoped)).toBe(compiler);
			await read(scoped, 7).all();
		});
		transactionHit();
		expect(query.mock.calls).toEqual([
			['BEGIN'],
			[positionalSubmission(sql, [7])],
			['COMMIT'],
		]);
		query.mockClear();
		const pinnedHit = hitCounters();
		await orm.withPinnedConnection(async (scoped) => {
			expect(context(scoped)).toBe(compiler);
			await read(scoped, 8).all();
		});
		pinnedHit();
		expect(query.mock.calls).toEqual([[positionalSubmission(sql, [8])]]);
		expect(pool.query).toHaveBeenCalledTimes(2);
		const scoped = orm.withSchema('alt');
		expect(context(scoped)).toBe(compiler);
		expect(compiler.scope({})).toBe(compiler.scope({ schemaName: '' }));
		expect(compiler.scope({})).not.toBe(compiler.scope({ schemaName: 'alt' }));
		const unique = observeCompileCache().hits;
		await read(scoped, 9).all();
		expect(observeCompileCache().hits).toBe(unique);
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id FROM alt.files WHERE files.id = $1',
				[9],
			),
		);
		for (const [current, table] of [
			[scoped, 'alt.files'],
			[orm, 'files'],
		] as const) {
			expect(read(current, 7).unionAll(read(current, 8)).dump()).toMatchObject({
				sql:
					'SELECT files.id FROM ' +
					table +
					' WHERE files.id = $1 UNION ALL SELECT files.id FROM ' +
					table +
					' WHERE files.id = $2',
				params: [7, 8],
			});
			expect(
				current.selectExpression(
					subquery('files').select('id').where(eq('id', 7)),
				),
			).toMatchObject({
				sql: 'SELECT (SELECT files.id FROM ' + table + ' WHERE files.id = $1)',
				parameters: [7],
			});
		}
	});

	it('shares a detached model by identity and keeps each composed read plan', async () => {
		const tables = schema({
			posts: {
				id: { type: 'integer', primaryKey: true },
				author_id: 'integer',
				backup_author_id: 'integer',
				label: 'text',
			},
			authors: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		}).model.tables;
		const foreignKey = ['author_id'];
		const buildModel = (key: string[]) =>
			new ModelIRImpl(
				new Map(tables),
				new Map([
					[
						'posts.author',
						{
							name: 'author',
							type: 'belongsTo',
							source: 'posts',
							target: 'authors',
							cardinality: 'one',
							optionality: 'required',
							includeStrategy: 'auto',
							joinDefault: 'auto',
							foreignKey: key,
						},
					],
				]),
				undefined,
				undefined,
				undefined,
				['external_table'],
			);
		const source = buildModel(foreignKey);
		const counts = observeCompileCache();
		const before = counts.captures;
		const pool = createMockPool();
		vi.mocked(pool.query).mockImplementation(async (statement) =>
			emptyDescription([
				submittedConfig(statement).text.startsWith('SELECT EXISTS')
					? 'exists'
					: 'id',
			]),
		);
		const adapter = createPgAdapter(pool, { model: source });
		const first = createOrm({ model: source, adapter });
		const disabled = createOrm({ model: source, adapter, compileCache: false });
		const read = (orm: typeof first) =>
			orm.select('posts').join('author').columns(['id']);
		const left =
			'SELECT posts.id FROM posts JOIN authors AS author ON posts.author_id = author.id';
		const right =
			'SELECT posts.id FROM posts JOIN authors AS author ON posts.backup_author_id = author.id';
		for (const orm of [first, disabled]) {
			for (const id of [1, 2]) {
				await read(orm).where(eq('id', id)).all();
				expect(pool.query).toHaveBeenLastCalledWith(
					positionalSubmission(left + ' WHERE posts.id = $1', [id]),
				);
			}
		}
		foreignKey[0] = 'backup_author_id';
		const label = source
			.getTable('posts')
			?.columns.find((column) => column.name === 'label') as { name: string };
		label.name = 'changed_label';
		const otherRoot = createOrm({
			model: source,
			adapter: createPgAdapter(pool, { model: source }),
		});
		expect(counts.captures - before).toBe(1);
		expect(read(first).dump()).toMatchObject({ sql: left, params: [] });
		expect(read(disabled).dump()).toMatchObject({ sql: left, params: [] });
		expect(read(otherRoot).dump()).toMatchObject({ sql: left, params: [] });
		const hit = hitCounters();
		await read(first).where(eq('id', 7)).all();
		hit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(left + ' WHERE posts.id = $1', [7]),
		);
		await read(first).where(eq('id', 8)).limit(2).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(left + ' WHERE posts.id = $1 LIMIT 2', [8]),
		);
		for (const orm of [disabled, otherRoot]) {
			await read(orm).where(eq('id', 7)).all();
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(left + ' WHERE posts.id = $1', [7]),
			);
		}
		for (const orm of [first, disabled, otherRoot]) {
			const query = read(orm).where(eq('id', 7));
			expect(query.existsDump()).toMatchObject({
				sql: 'SELECT EXISTS (SELECT 1 FROM posts JOIN authors AS author ON posts.author_id = author.id WHERE posts.id = $1 LIMIT 1) AS "exists"',
				params: [7],
			});
			await query.exists();
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(
					'SELECT EXISTS (SELECT 1 FROM posts JOIN authors AS author ON posts.author_id = author.id WHERE posts.id = $1 LIMIT 1) AS "exists"',
					[7],
				),
			);
		}
		expect(first.tables.posts).toHaveProperty('label');
		expect(first.tables.posts).not.toHaveProperty('changed_label');
		const snapshot = (read(first) as unknown as { ctx: { model: ModelIRImpl } })
			.ctx.model;
		expect(() =>
			Map.prototype.set.call(snapshot.tables, 'escaped', null),
		).toThrow(TypeError);
		expect(() =>
			Map.prototype.set.call(snapshot.tables.valueOf(), 'escaped', null),
		).toThrow(TypeError);
		expect(() =>
			Set.prototype.add.call(snapshot.externalTables.valueOf(), 'escaped'),
		).toThrow(TypeError);
		expect(() =>
			Set.prototype.add.call(snapshot.externalTables, 'escaped'),
		).toThrow(TypeError);
		const tableCallback = vi.fn();
		snapshot.tables.forEach(tableCallback);
		expect(tableCallback).toHaveBeenCalledTimes(2);
		expect(tableCallback).toHaveBeenCalledWith(
			snapshot.getTable('posts'),
			'posts',
			snapshot.tables,
		);
		const externalCallback = vi.fn();
		snapshot.externalTables.forEach(externalCallback);
		expect(externalCallback).toHaveBeenCalledExactlyOnceWith(
			'external_table',
			'external_table',
			snapshot.externalTables,
		);
		expect(() =>
			Object.assign(snapshot.getTable('posts')!, { name: 'mutated' }),
		).toThrow(TypeError);
		expect(() =>
			Object.assign(
				snapshot.getRelation('posts.author')?.foreignKey as object,
				{ 0: 'backup_author_id' },
			),
		).toThrow(TypeError);
		expect(snapshot.getRelation('posts.author')?.foreignKey).toEqual([
			'author_id',
		]);
		const graph = (value: unknown, seen = new Set<object>()): Set<object> => {
			if (
				value === null ||
				(typeof value !== 'object' && typeof value !== 'function') ||
				seen.has(value)
			)
				return seen;
			seen.add(value);
			for (const descriptor of Object.values(
				Object.getOwnPropertyDescriptors(value),
			))
				if ('value' in descriptor) graph(descriptor.value, seen);
			if (!Array.isArray(value) && Symbol.iterator in value)
				for (const item of value as Iterable<unknown>) graph(item, seen);
			return seen;
		};
		const originalNodes = graph(source);
		for (const node of graph(snapshot))
			expect(originalNodes.has(node)).toBe(false);
		const rightModel = buildModel(foreignKey);
		const capturedRight = createOrm({
			model: rightModel,
			adapter: createPgAdapter(pool, { model: rightModel }),
		});
		expect(
			(read(capturedRight) as unknown as { ctx: { model: ModelIRImpl } }).ctx
				.model,
		).not.toBe(snapshot);
		await read(capturedRight).where(eq('id', 1)).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(right + ' WHERE posts.id = $1', [1]),
		);
		const rightAdapter = new PgAdapter(undefined, { model: rightModel });
		vi.spyOn(rightAdapter, 'compile');
		const liveRight = createOrm({ model: rightModel, adapter: rightAdapter });
		const directLeftModel = buildModel(['author_id']);
		const directLeftAdapter = createPgCompileOnlyAdapter({
			model: directLeftModel,
			deriveFkColumnName: () => 'unused_fk',
		});
		const directLeft = createOrm({
			model: directLeftModel,
			adapter: directLeftAdapter,
		});
		const inner = liveRight
			.select('posts')
			.columns(['id'])
			.where(eq('author.name', 'Alice'))
			.limit(1);
		const directScalar = directLeft
			.select('posts')
			.columns([inner.asExpr('note')])
			.dump();
		expect(directScalar.sql).toBe(
			'SELECT (SELECT posts_1.id FROM posts AS posts_1 WHERE EXISTS (SELECT 1 FROM authors AS authors_exists_0 WHERE posts_1.backup_author_id = authors_exists_0.id AND authors_exists_0.name = $1) LIMIT 1) AS note FROM posts',
		);
		expect(directScalar.params).toEqual(['Alice']);
		for (const [predicate, expectedSql] of [
			[
				inSubquery('id', inner),
				'SELECT posts.* FROM posts WHERE posts.id = ANY (SELECT posts_subq_0.id FROM posts AS posts_subq_0 WHERE EXISTS (SELECT 1 FROM authors AS authors_exists_1 WHERE posts_subq_0.backup_author_id = authors_exists_1.id AND authors_exists_1.name = $1) LIMIT 1)',
			],
			[
				existsSubquery(
					liveRight.select('posts').where(eq('author.name', 'Alice')),
				),
				'SELECT posts.* FROM posts WHERE EXISTS (SELECT 1 FROM posts AS posts_sq WHERE EXISTS (SELECT 1 FROM authors AS authors_exists_0 WHERE posts_sq.backup_author_id = authors_exists_0.id AND authors_exists_0.name = $1))',
			],
		] as const) {
			const direct = directLeft.select('posts').where(predicate).dump();
			expect(direct.sql).toBe(expectedSql);
			expect(direct.params).toEqual(['Alice']);
		}
		const capturedScalar = first
			.select('posts')
			.columns([inner.asExpr('note')])
			.dump();
		expect(capturedScalar.sql).toBe(
			'SELECT (SELECT posts_1.id FROM posts AS posts_1 WHERE EXISTS (SELECT 1 FROM authors AS authors_exists_0 WHERE posts_1.backup_author_id = authors_exists_0.id AND authors_exists_0.name = $1) LIMIT 1) AS note FROM posts',
		);
		expect(capturedScalar.params).toEqual(['Alice']);
		expect(read(liveRight).dump().meta?.compileCache).toEqual({
			state: 'bypassed',
			reason: 'adapter',
		});
		const replacement = vi
			.spyOn(adapter, 'compileSetOperation')
			.mockImplementation(() => {
				throw new Error('live set compiler');
			});
		for (const other of [capturedRight, liveRight]) {
			expect(read(first).unionAll(read(other)).dump()).toMatchObject({
				sql: `${left} UNION ALL ${right}`,
				params: [],
			});
			await read(first).unionAll(read(other)).all();
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(`${left} UNION ALL ${right}`, []),
			);
		}
		expect(replacement).not.toHaveBeenCalled();
	});

	it('accepts a CTE body from another root sharing the source schema', () => {
		const captured = createOrm({
			schema: cacheSchema,
			adapter: createPgCompileOnlyAdapter({ model: cacheSchema.model }),
		});
		const direct = createOrm({
			schema: cacheSchema,
			adapter: createPgCompileOnlyAdapter({
				model: cacheSchema.model,
				deriveFkColumnName: () => 'unused_fk',
			}),
		});
		for (const [outer, inner] of [
			[captured, direct],
			[direct, captured],
		] as const) {
			expect(
				outer
					.withCte('picked')
					.as(inner.select('files').columns(['id']))
					.query((db) => db.select('picked').columns(['id']))
					.dump(),
			).toMatchObject({
				sql: 'WITH picked AS (SELECT files.id FROM files) SELECT picked.id FROM picked',
				params: [],
			});
		}
	});

	it('keeps DDL declaration resolution on the adapter model', async () => {
		const db = schema({
			things: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		});
		const ddl = schema({
			things: { id: { type: 'integer', primaryKey: true }, alternate: 'text' },
		});
		const pool = createMockPool();
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { model: ddl.model }),
		});
		expect(orm.select('things').columns(['name']).dump()).toMatchObject({
			sql: 'SELECT things.name FROM things',
			params: [],
		});
		await expect(
			orm.tables.things.indexes.create({ name: 'by_name', columns: ['name'] }),
		).rejects.toThrow("Table 'things' has no column 'name'.");
		expect(pool.query).not.toHaveBeenCalled();
	});

	it('counts SQL, bindings and metadata toward the total byte limit', async () => {
		expect(
			chargedReadEntry('key', {
				sql: 'SELECT $1',
				parameterCount: 1,
				positions: [[0]],
				columnMetadata: [['out', { table: 't', column: 'c', js: 'bigint' }]],
				outputKeyMap: [['out', 'logical']],
			}),
		).toBe(362);
		expect(
			chargedReadEntry('key', {
				sql: 'SELECT $1',
				parameterCount: 1,
				positions: [[0]],
				columnMetadata: [['out', { table: 't', column: 'c', js: 'bigint' }]],
				outputKeyMap: [['out', 'logical']],
				resultProjection: 'opaque adapter value',
			}),
		).toBe(402);
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']));
		const fixed = {
			schema: cacheSchema,
			adapter: new PgAdapter(pool, { model: cacheSchema.model }),
		};
		const baseline = createOrm(fixed);
		const read = (orm: typeof baseline, limit: number) =>
			orm
				.select('files')
				.columns(['id'])
				.where(eq('project_id', 7))
				.limit(limit);
		const first = read(baseline, 1);
		const second = read(baseline, 2);
		const third = read(baseline, 3);
		await first.all();
		await first.all();
		await second.all();
		await second.all();
		await third.all();
		const bounds = (
			first as unknown as {
				ctx: { compilation: { cache: { inspect(): { bytes: number } } } };
			}
		).ctx.compilation.cache.inspect();
		const limited = createOrm({
			...fixed,
			compileCache: { maxBytes: bounds.bytes - 1 },
		});
		const inspect = (root: typeof baseline) =>
			(
				read(root, 1) as unknown as {
					ctx: {
						compilation: {
							cache: {
								inspect(): { bytes: number; entries: { bytes: number }[] };
							};
						};
					};
				}
			).ctx.compilation.cache.inspect();
		for (const limit of [1, 1, 2, 2, 3, 1]) {
			await read(limited, limit).all();
			expect(inspect(limited).bytes).toBeLessThan(bounds.bytes);
		}
		expect(read(limited, 1).dump().meta?.compileCache).toEqual({
			state: 'seen',
		});
		const hit = hitCounters();
		await read(limited, 2).all();
		hit();
		const wide = (root: typeof baseline) =>
			root
				.select('symbols')
				.join('file')
				.columns([
					'id',
					'file_id',
					'parent_id',
					'kind',
					'name',
					'signature',
					'start_line',
					'end_line',
					'start_col',
					'end_col',
					relationColumn('file', 'path', 'file_path'),
				])
				.where(eq('id', 7));
		const sample = createOrm(fixed);
		await read(sample, 1).all();
		await read(sample, 1).all();
		const wideFields = [
			'id',
			'file_id',
			'parent_id',
			'kind',
			'name',
			'signature',
			'start_line',
			'end_line',
			'start_col',
			'end_col',
			'file_path',
		];
		vi.mocked(pool.query).mockResolvedValueOnce(emptyDescription(wideFields));
		await wide(sample).all();
		const [point, seen] = inspect(sample).entries;
		if (!point || !seen) throw new Error('Missing byte-budget fixture entry');
		const entryCap = Math.max(point.bytes, seen.bytes);
		const bounded = createOrm({
			...fixed,
			compileCache: {
				maxEntryBytes: entryCap,
				maxBytes: point.bytes + seen.bytes,
			},
		});
		await read(bounded, 1).all();
		await read(bounded, 1).all();
		const stats = observeCompileCache();
		const before = { ...stats };
		for (let visit = 0; visit < 3; visit++) {
			vi.mocked(pool.query).mockResolvedValueOnce(emptyDescription(wideFields));
			await wide(bounded).all();
		}
		expect(stats.compiles - before.compiles).toBe(3);
		expect(stats.templates - before.templates).toBe(1);
		expect(wide(bounded).dump().meta?.compileCache).toEqual({
			state: 'notReusable',
			reason: 'size',
		});
		const remaining = hitCounters();
		await read(bounded, 1).all();
		remaining();
	});

	it('reuses an inferred ANY template for different bound value types', async () => {
		const db = schema({
			things: {
				id: { type: 'integer', primaryKey: true },
				code: 'citext' as never,
			},
		});
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']));
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { model: db.model }),
		});
		const read = (values: unknown[]) =>
			orm.select('things').columns(['id']).where(any('code', values));
		const stats = observeCompileCache();
		const before = { ...stats };
		await read(['a']).all();
		await read(['b']).all();
		expect(read(['c']).dump().meta?.compileCache).toEqual({ state: 'stored' });
		const attempts = { ...stats };
		await read([1, 2]).all();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT things.id FROM things WHERE things.code = ANY ($1)',
				[[1, 2]],
			),
		);
		expect(attempts.templates - before.templates).toBe(1);
		expect(stats.templates).toBe(attempts.templates);
		expect(stats.hits).toBeGreaterThan(before.hits);
	});

	it('always compiles a projection of 600 long columns under the default entry limit', async () => {
		const names = Array.from(
			{ length: 600 },
			(_, index) => 'column_' + index + '_' + 'x'.repeat(65),
		);
		const db = schema({
			buffer: Object.fromEntries(names.map((name) => [name, 'text' as const])),
		});
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(
			emptyDescription(names.map((name) => name.slice(0, 63))),
		);
		const orm = createOrm({
			schema: db,
			adapter: createPgAdapter(pool, { model: db.model }),
		});
		const stats = observeCompileCache();
		const before = { ...stats };
		const read = orm.select('buffer').columns(names);
		for (let visit = 0; visit < 3; visit++) await read.all();
		expect(stats.compiles - before.compiles).toBe(3);
		expect(stats.hits).toBe(before.hits);
		const report = read.dump().meta?.compileCache;
		expect(report).toMatchObject({
			state: expect.stringMatching(/^(bypassed|notReusable)$/),
			reason: 'size',
		});
		if (report?.state === 'bypassed')
			expect(stats.templates).toBe(before.templates);
	});

	it('keeps the first sighting of an oversized key outside the cache', async () => {
		const { pool, adapter } = captureReadFixture();
		const cache = createOrm({
			schema: cacheSchema,
			adapter,
			compileCache: { maxEntryBytes: 160 },
		});
		const read = cache
			.select('files')
			.columns(['id'])
			.where(eq('project_id', 7));
		for (let index = 0; index < 3; index++) await read.all();
		expect(read.dump()).toMatchObject({
			params: [7],
			meta: { compileCache: { state: 'bypassed', reason: 'size' } },
		});
		expect(pool.query).toHaveBeenCalledTimes(3);
	});
	it('reuses the compiled SQL of a repeated point read', async () => {
		const { orm, pool, adapter } = captureReadFixture([
			{
				id: 8,
				project_id: 7,
				path: 'lib/c.ts',
				language: 'TypeScript',
				hash: 'hash',
				line_count: 7,
				size: 12,
				mtime_ns: '10000000000001',
				ctime_ns: '10000000000002',
				status: 'ok',
				skip_reason: null,
				dirty_at: null,
				parser_model_version: null,
				classified_max_file_size: null,
			},
		]);
		const calls = vi.spyOn(adapter, 'executeWithMeta');
		const read = (project: number, path: string) =>
			orm
				.select('files')
				.columns([
					'id',
					'project_id',
					'path',
					'language',
					'hash',
					'line_count',
					'size',
					'mtime_ns',
					'ctime_ns',
					'status',
					'skip_reason',
					'dirty_at',
					'parser_model_version',
					'classified_max_file_size',
				])
				.where(and(eq('project_id', project), eq('path', path)))
				.first();
		await read(1, 'src/a.ts');
		await read(2, 'lib/b.ts');
		const assertHit = hitCounters();
		const row = await read(7, 'lib/c.ts');
		assertHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT files.id, files.project_id, files.path, files.language, files.hash, files.line_count, files.size, files.mtime_ns, files.ctime_ns, files.status, files.skip_reason, files.dirty_at, files.parser_model_version, files.classified_max_file_size FROM files WHERE files.project_id = $1 AND files.path = $2 LIMIT 1',
				[7, 'lib/c.ts'],
			),
		);
		expect(row).toEqual({
			id: 8,
			project_id: 7,
			path: 'lib/c.ts',
			language: 'TypeScript',
			hash: 'hash',
			line_count: 7,
			size: 12,
			mtime_ns: 10000000000001n,
			ctime_ns: 10000000000002n,
			status: 'ok',
			skip_reason: null,
			dirty_at: null,
			parser_model_version: null,
			classified_max_file_size: null,
		});
		const fresh = calls.mock.calls[0]?.[0];
		const hit = calls.mock.calls[2]?.[0];
		expect(hit?.columnMetadata?.size).toBe(2);
		expect(hit?.outputKeyMap?.size).toBe(14);
		expect(hit?.resultProjection).toBeDefined();
		expect(hit?.resultProjection).toBe(fresh?.resultProjection);
		expect([...(hit?.columnMetadata ?? [])]).toEqual([
			...(fresh?.columnMetadata ?? []),
		]);
		expect([...(hit?.outputKeyMap ?? [])]).toEqual([
			...(fresh?.outputKeyMap ?? []),
		]);
	});

	it('reuses a joined point read with relation columns and ordering', async () => {
		const { orm, pool } = captureReadFixture(
			[],
			[
				'id',
				'file_id',
				'parent_id',
				'kind',
				'name',
				'signature',
				'start_line',
				'end_line',
				'start_col',
				'end_col',
				'body_hash',
				'parameters_hash',
				'doc_comment',
				'type_annotation',
				'exported',
				'is_async',
				'name_searchable',
				'doc_searchable',
				'llm_description',
				'description_stale',
				'file_path',
				'file_language',
				'file_hash',
			],
		);
		const read = (
			fileId: number,
			name: string,
			direction: 'asc' | 'desc' = 'asc',
		) =>
			orm
				.select('symbols')
				.join('file')
				.columns([
					'id',
					'file_id',
					'parent_id',
					'kind',
					'name',
					'signature',
					'start_line',
					'end_line',
					'start_col',
					'end_col',
					'body_hash',
					'parameters_hash',
					'doc_comment',
					'type_annotation',
					'exported',
					'is_async',
					'name_searchable',
					'doc_searchable',
					'llm_description',
					'description_stale',
					relationColumn('file', 'path', 'file_path'),
					relationColumn('file', 'language', 'file_language'),
					relationColumn('file', 'hash', 'file_hash'),
				])
				.where(and(eq('file_id', fileId), eq('name', name)))
				.orderBy({ start_line: direction, start_col: 'asc', id: 'asc' })
				.first();
		const prefix =
			'SELECT symbols.id, symbols.file_id, symbols.parent_id, symbols.kind, symbols.name, symbols.signature, symbols.start_line, symbols.end_line, symbols.start_col, symbols.end_col, symbols.body_hash, symbols.parameters_hash, symbols.doc_comment, symbols.type_annotation, symbols.exported, symbols.is_async, symbols.name_searchable, symbols.doc_searchable, symbols.llm_description, symbols.description_stale, file.path AS file_path, file.language AS file_language, file.hash AS file_hash FROM symbols JOIN files AS file ON symbols.file_id = file.id WHERE symbols.file_id = $1 AND symbols.name = $2 ORDER BY ';
		await read(1, 'foo');
		await read(42, 'bar');
		const assertHit = hitCounters();
		await read(9, 'last');
		assertHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				`${prefix}symbols.start_line ASC, symbols.start_col ASC, symbols.id ASC LIMIT 1`,
				[9, 'last'],
			),
		);
		const stats = observeCompileCache();
		const hits = stats.hits;
		await read(9, 'last', 'desc');
		expect(stats.hits).toBe(hits);
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				`${prefix}symbols.start_line DESC, symbols.start_col ASC, symbols.id ASC LIMIT 1`,
				[9, 'last'],
			),
		);
	});

	it('rebinds an any array and a string slot', async () => {
		const { orm, pool } = captureReadFixture(
			[],
			[
				'callee_id',
				'name',
				'caller_file_id',
				'file_project_id',
				'file_path',
				'call_line',
				'edge_type',
			],
		);
		const read = (
			node: ReturnType<typeof any>,
			project: number,
			kind: string,
		) =>
			orm
				.select('calls')
				.join('caller', { type: 'left' })
				.join('callerFile')
				.columns([
					'callee_id',
					relationColumn('caller', 'name', 'name'),
					'caller_file_id',
					relationColumn('callerFile', 'project_id', 'file_project_id'),
					relationColumn('callerFile', 'path', 'file_path'),
					'call_line',
					'edge_type',
				])
				.where(
					and(
						node,
						eq('callerFile.project_id', project),
						or(isNull('reference_kind'), neq('reference_kind', kind)),
					),
				)
				.orderBy('callee_id')
				.orderBy(relationColumn('callerFile', 'path', 'file_path'))
				.orderBy('call_line')
				.all();
		await read(any('callee_id', [3, 4, 5]), 1, 'jsx_close');
		// NaN is not equal to itself: the list still counts as unconverted.
		await read(any('callee_id', [Number.NaN]), 2, 'jsx_close');
		const node = any('callee_id', [4, 6]);
		const assertHit = hitCounters();
		await read(node, 3, 'jsx');
		assertHit();
		expect(pool.query).toHaveBeenLastCalledWith(
			positionalSubmission(
				'SELECT calls.callee_id, caller.name AS name, calls.caller_file_id, "callerFile".project_id AS file_project_id, "callerFile".path AS file_path, calls.call_line, calls.edge_type FROM calls LEFT JOIN symbols AS caller ON calls.caller_id = caller.id JOIN files AS "callerFile" ON calls.caller_file_id = "callerFile".id WHERE calls.callee_id = ANY ($1) AND "callerFile".project_id = $2 AND (calls.reference_kind IS NULL OR calls.reference_kind <> $3) ORDER BY calls.callee_id ASC, "callerFile".path ASC, calls.call_line ASC',
				[[4, 6], 3, 'jsx'],
			),
		);
		const values = submittedConfig(vi.mocked(pool.query).mock.lastCall?.[0])
			.values!;
		expect(values[0]).toStrictEqual(node.values);
		expect(values[0]).not.toBe(node.values);
	});

	it('preserves explicit mutation preview model and schema fallback', () => {
		const ormModel = schema({
			things: { id: { type: 'integer', primaryKey: true }, name: 'text' },
		}).model;
		const fallback = schema({
			things: { id: { type: 'integer', primaryKey: true }, alternate: 'text' },
		}).model;
		const adapter = createPgCompileOnlyAdapter({
			model: fallback,
			schemaName: 'root_scope',
		});
		const orm = createOrm({ model: ormModel, adapter }).withSchema(
			'child_scope',
		);
		const preview = orm.insert('things').values({ id: 1, name: 'one' });
		const undefinedModel = { model: undefined } as unknown as Parameters<
			typeof preview.dump
		>[0];
		expect(preview.dump({ schemaName: '' })).toMatchObject({
			sql: 'INSERT INTO child_scope.things (id, name) VALUES ($1, $2)',
			params: [1, 'one'],
		});
		expect(preview.dump({ schemaName: 'second_preview' }).sql).toBe(
			'INSERT INTO second_preview.things (id, name) VALUES ($1, $2)',
		);
		expect(() => preview.dump(undefinedModel)).toThrow(
			"Table 'things' has no column 'name'.",
		);
		const fallbackTable = fallback.getTable('things');
		if (!fallbackTable) throw new Error('Missing fixture table');
		Map.prototype.set.call(fallback.tables, 'things', {
			...fallbackTable,
			columns: ormModel.getTable('things')?.columns,
		});
		expect(() =>
			preview.dump({ ...undefinedModel, schemaName: 'new_preview' }),
		).toThrow("Table 'things' has no column 'name'.");
		expect(
			preview.dump({ model: fallback, schemaName: 'caller_preview' }).sql,
		).toBe('INSERT INTO caller_preview.things (id, name) VALUES ($1, $2)');
		const absent = createOrm({
			model: ormModel,
			adapter: createPgCompileOnlyAdapter(),
		})
			.insert('things')
			.values({ id: 1, name: 'one' });
		expect(absent.dump().sql).toBe(
			'INSERT INTO things (id, name) VALUES ($1, $2)',
		);
		expect(() => absent.dump(undefinedModel)).toThrow(
			'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
		);
		const shared = createOrm({
			model: ormModel,
			adapter: createPgCompileOnlyAdapter({ model: ormModel }),
		});
		expect(
			shared
				.insert('things')
				.values({ id: 1, name: 'one' })
				.dump(undefinedModel).sql,
		).toBe('INSERT INTO things (id, name) VALUES ($1, $2)');
	});

	it('leaves the root live when its distinct fallback cannot be captured', () => {
		const adapter = createPgCompileOnlyAdapter({
			model: new Proxy(cacheSchema.model, {}),
		});
		const orm = createOrm({ schema: cacheSchema, adapter });
		expect(orm.select('files').columns(['id']).dump()).toMatchObject({
			sql: 'SELECT files.id FROM files',
			params: [],
			meta: { compileCache: { state: 'bypassed', reason: 'adapter' } },
		});
	});

	it('plans and compiles excluded reads every time without visiting the cache', async () => {
		const db = schema({
			nodes: {
				id: { type: 'integer', primaryKey: true },
				label: 'text',
				active: 'boolean',
				span: 'int4range',
				parentId: ref('nodes', {
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
			extras: { id: { type: 'integer', primaryKey: true } },
		});
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue({
			rows: [],
			rowCount: 0,
		} as unknown as Awaited<ReturnType<Pool['query']>>);
		const adapter = createPgAdapter(pool, { model: db.model });
		const orm = createOrm({ schema: db, adapter });
		const control = createOrm({ schema: db, adapter, compileCache: false });
		const read = (root: typeof orm) => root.select('nodes').columns(['id']);
		const inspect = (root: typeof orm) =>
			(
				read(root) as unknown as {
					ctx: {
						compilation: {
							cache: { inspect(): { bytes: number; entries: unknown[] } };
						};
					};
				}
			).ctx.compilation.cache.inspect();
		const excluded = [
			['in', 'construct', (root) => read(root).where(inArray('id', [1, 2]))],
			[
				'not in',
				'construct',
				(root) => read(root).where(not(inArray('id', [1, 2]))),
			],
			['like', 'construct', (root) => read(root).where(like('label', 'a%'))],
			[
				'range',
				'construct',
				(root) =>
					read(root).where({
						kind: 'range',
						field: 'span',
						operator: 'contains',
						value: 1,
					}),
			],
			[
				'explicit param',
				'value',
				(root) => read(root).where(eq('id', param(1))),
			],
			['boolean', 'value', (root) => read(root).where(eq('active', true))],
			[
				'relation exists',
				'construct',
				(root) =>
					read(root).where(
						some(root.tables.nodes.children, (node) => {
							if (!node.id) throw new Error('Missing fixture column');
							return eq(node.id, 1);
						}),
					),
			],
			['include', 'construct', (root) => read(root).include('children')],
			[
				'recursive include',
				'construct',
				(root) =>
					read(root).include('parent', {
						recursive: true,
						direction: 'ancestors',
					}),
			],
			['lock', 'construct', (root) => read(root).forUpdate()],
			['aggregate', 'construct', (root) => read(root).count('id', 'count')],
			['group by', 'construct', (root) => read(root).groupBy(['id'])],
			[
				'having',
				'construct',
				(root) => read(root).groupBy(['id']).having(eq('id', 1)),
			],
			[
				'table join',
				'construct',
				(root) =>
					read(root).join('extras', {
						on: eq('nodes.id', exprRef('extras.id')),
					}),
			],
			['distinct on', 'construct', (root) => read(root).distinctOn('id')],
		] satisfies ReadonlyArray<
			readonly [
				string,
				string,
				(root: typeof orm) => {
					all(): Promise<unknown>;
					dump(): ReturnType<ReturnType<typeof read>['dump']>;
				},
			]
		>;
		const initial = inspect(orm);
		setLogger(silentLogger);
		try {
			for (const [label, reason, make] of excluded) {
				const names =
					label === 'include'
						? ['id', 'children_json']
						: label === 'recursive include'
							? ['id', 'parent_json']
							: label === 'aggregate'
								? ['id', 'count']
								: ['id'];
				vi.mocked(pool.query).mockResolvedValue(emptyDescription(names));
				await make(control).all();
				const expected = vi.mocked(pool.query).mock.lastCall;
				const candidate = make(orm);
				expect(candidate.dump().meta?.compileCache, label).toEqual({
					state: 'bypassed',
					reason,
				});
				const stats = observeCompileCache();
				const start = { ...stats };
				for (let visit = 0; visit < 3; visit++) {
					const calls = vi.mocked(pool.query).mock.calls.length;
					await candidate.all();
					expect(vi.mocked(pool.query).mock.calls.length, label).toBe(
						calls + 1,
					);
					expect(vi.mocked(pool.query).mock.lastCall, label).toEqual(expected);
				}
				expect(stats.plans - start.plans, label).toBe(3);
				expect(stats.compiles - start.compiles, label).toBe(3);
				expect(stats.hits, label).toBe(start.hits);
				expect(stats.templates, label).toBe(start.templates);
				expect(inspect(orm), label).toEqual(initial);
			}
		} finally {
			resetLogger();
		}
		const missing = read(orm).include('children', { select: ['id'] } as never);
		const stats = observeCompileCache();
		const before = { ...stats };
		for (let visit = 0; visit < 2; visit++)
			await expect(missing.all()).rejects.toThrow(
				'does not support select form',
			);
		expect(stats.compiles).toBe(before.compiles);
		expect(stats.templates).toBe(before.templates);
		expect(inspect(orm)).toEqual(initial);
	});

	it('keeps the issuing builder relation in scalar expressions', () => {
		const declarations = (fallback: boolean) =>
			schema({
				parts: {
					id: { type: 'integer', primaryKey: true },
					primary_id: fallback ? 'integer' : ref('parents', { as: 'parent' }),
					alternate_id: fallback ? ref('parents', { as: 'parent' }) : 'integer',
				},
				parents: { id: { type: 'integer', primaryKey: true }, name: 'text' },
			});
		const left = createOrm({
			schema: declarations(false),
			adapter: createPgCompileOnlyAdapter(),
		});
		const right = createOrm({
			schema: declarations(true),
			adapter: createPgCompileOnlyAdapter(),
		});
		const query = right
			.select('parts')
			.columns(['id'])
			.where(exists('parent', { where: eq('name', 'sam') }))
			.limit(1);
		const source =
			'SELECT parts.id FROM parts WHERE EXISTS (SELECT 1 FROM parents AS parents_exists_0 WHERE parts.alternate_id = parents_exists_0.id AND parents_exists_0.name = $1) LIMIT 1';
		expect(query.dump()).toMatchObject({ sql: source, params: ['sam'] });
		expect(left.selectExpression(query.asExpr('parent_id'))).toMatchObject({
			sql: 'SELECT (' + source + ') AS parent_id',
			parameters: ['sam'],
		});
		expect(
			left
				.select('parts')
				.columns([query.asExpr('parent_id')])
				.dump(),
		).toMatchObject({
			sql: 'SELECT (SELECT parts_1.id FROM parts AS parts_1 WHERE EXISTS (SELECT 1 FROM parents AS parents_exists_0 WHERE parts_1.alternate_id = parents_exists_0.id AND parents_exists_0.name = $1) LIMIT 1) AS parent_id FROM parts',
			params: ['sam'],
		});
		const leftLiveAdapter = createPgCompileOnlyAdapter();
		vi.spyOn(leftLiveAdapter, 'compile');
		const rightLiveAdapter = createPgCompileOnlyAdapter();
		vi.spyOn(rightLiveAdapter, 'compile');
		const leftLive = createOrm({
			schema: declarations(false),
			adapter: leftLiveAdapter,
		});
		const rightLive = createOrm({
			schema: declarations(true),
			adapter: rightLiveAdapter,
		});
		const liveBody = rightLive
			.select('parts')
			.columns(['id'])
			.where(exists('parent', { where: eq('name', 'sam') }))
			.limit(1);
		expect(
			leftLive.selectExpression(liveBody.asExpr('parent_id')),
		).toMatchObject({
			sql: 'SELECT (' + source + ') AS parent_id',
			parameters: ['sam'],
		});
	});

	it('checks structural and value refusals after a shape has exceeded its byte limit', () => {
		const { adapter } = captureReadFixture();
		const orm = createOrm({
			schema: cacheSchema,
			adapter,
			compileCache: { maxEntryBytes: 1 },
		});
		const comparisons = Array.from({ length: 256 }, (_, index) =>
			eq('id', index),
		);
		const terminal = [
			[eq('id', 330), 'size'],
			[eq('id', false), 'value'],
			[inArray('id', [330]), 'construct'],
		] as const;
		for (const [condition, reason] of terminal) {
			const dump = orm
				.select('files')
				.columns(['id'])
				.where(and(...comparisons, condition))
				.dump();
			expect(dump.params).toHaveLength(257);
			expect(dump.meta?.compileCache).toEqual({ state: 'bypassed', reason });
		}
	});

	it('keeps using the original compiler and array capability once captured', async () => {
		const { orm, pool, adapter } = captureReadFixture();
		const read = (id: number) =>
			orm
				.select('files')
				.columns(['id'])
				.where(any('id', [id]));
		await read(1).all();
		await read(2).all();
		const previous = POSTGRESQL_CAPABILITIES.supportsArrayType;
		const replacement = vi.spyOn(adapter, 'compile').mockImplementation(() => {
			throw new Error('live compiler');
		});
		try {
			Object.assign(POSTGRESQL_CAPABILITIES, { supportsArrayType: false });
			const assertHit = hitCounters();
			await read(3).all();
			assertHit();
			expect(pool.query).toHaveBeenLastCalledWith(
				positionalSubmission(
					'SELECT files.id FROM files WHERE files.id = ANY ($1)',
					[[3]],
				),
			);
			expect(read(4).limit(2).dump()).toMatchObject({
				sql: 'SELECT files.id FROM files WHERE files.id = ANY ($1) LIMIT 2',
				params: [[4]],
			});
			expect(replacement).not.toHaveBeenCalled();
			const fresh = createOrm({
				schema: cacheSchema,
				adapter: new PgAdapter(pool, { model: cacheSchema.model }),
			});
			const liveAdapter = new PgAdapter(pool, { model: cacheSchema.model });
			vi.spyOn(liveAdapter, 'compile');
			const live = createOrm({ schema: cacheSchema, adapter: liveAdapter });
			for (const root of [fresh, live]) {
				await expect(
					root
						.select('files')
						.columns(['id'])
						.where(any('id', [4]))
						.all(),
				).rejects.toThrow(
					'ANY array operator is not supported by this adapter',
				);
				await root.select('files').columns(['id']).where(eq('id', 7)).all();
				expect(pool.query).toHaveBeenLastCalledWith(
					positionalSubmission(
						'SELECT files.id FROM files WHERE files.id = $1',
						[7],
					),
				);
			}
		} finally {
			Object.assign(POSTGRESQL_CAPABILITIES, { supportsArrayType: previous });
			replacement.mockRestore();
		}
	});

	it('keeps a model refusal entirely on its original compiler path', async () => {
		const db = schema({
			posts: {
				id: { type: 'integer', primaryKey: true },
				authorId: ref('authors', { as: 'author' }),
				backupId: 'integer',
			},
			authors: { id: { type: 'integer', primaryKey: true } },
		});
		const pool = createMockPool();
		vi.mocked(pool.query).mockResolvedValue(emptyDescription(['id']));
		const model = db.model;
		const relationship = model.getRelation('posts.author');
		if (!relationship) throw new Error('Missing author relationship');
		const instantiate = (relation = relationship) =>
			new ModelIRImpl(
				new Map(model.tables),
				new Map([['posts.author', relation]]),
			);
		const variants = [
			[
				'virtual relation',
				'backupId',
				(observe: (key: string) => void) =>
					instantiate(
						new Proxy(relationship, {
							get(target, name, receiver) {
								observe(String(name));
								return name === 'foreignKey'
									? ['backupId']
									: Reflect.get(target, name, receiver);
							},
							ownKeys(target) {
								observe('ownKeys');
								return Reflect.ownKeys(target);
							},
						}),
					),
			],
			[
				'accessor tables',
				'authorId',
				(observe: (key: string) => void) => {
					const source = instantiate();
					const tables = source.tables;
					return Object.defineProperty(source, 'tables', {
						get() {
							observe('tables');
							return tables;
						},
					});
				},
			],
			[
				'external plain model',
				'authorId',
				() => {
					const source = instantiate();
					return Object.assign({}, source, {
						getTable: source.getTable.bind(source),
						getRelation: source.getRelation.bind(source),
						getRelationsFrom: source.getRelationsFrom.bind(source),
						getRelationsTo: source.getRelationsTo.bind(source),
					}) as unknown as ModelIRImpl;
				},
			],
			[
				'subclass',
				'authorId',
				() =>
					new (class External extends ModelIRImpl {})(
						new Map(model.tables),
						new Map([['posts.author', relationship]]),
					),
			],
		] as const;
		for (const [label, key, build] of variants) {
			for (const compileCache of [true, false]) {
				const track = vi.fn<(key: string) => void>();
				const source = build(track);
				const adapter = createPgAdapter(pool, { model: source });
				const compile = vi.spyOn(adapter, 'compile');
				const orm = createOrm({ model: source, adapter, compileCache });
				const controlTrack = vi.fn<(key: string) => void>();
				const control = new Proxy(build(controlTrack), {});
				createOrm({
					model: control,
					adapter: createPgAdapter(pool, { model: control }),
					compileCache: false,
				});
				expect(track.mock.calls, label).toEqual(controlTrack.mock.calls);
				const read = (id: number) =>
					orm
						.select('posts')
						.join('author')
						.columns(['id'])
						.where(eq('id', id));
				for (const id of [1, 2, 7]) {
					await read(id).all();
					expect(compile.mock.lastCall?.[1]?.model, label).toBe(source);
					expect(pool.query, label).toHaveBeenLastCalledWith(
						positionalSubmission(
							'SELECT posts.id FROM posts JOIN authors AS author ON posts."' +
								key +
								'" = author.id WHERE posts.id = $1',
							[id],
						),
					);
				}
				expect(compile, label).toHaveBeenCalledTimes(3);
				expect(read(7).dump().meta?.compileCache, label).toEqual(
					compileCache ? { state: 'bypassed', reason: 'model' } : undefined,
				);
			}
		}
	});

	it('keeps the capabilities used by set tails and matched inserts once captured', () => {
		const { orm, adapter } = captureReadFixture();
		const model = schema({
			items: {
				id: { type: 'integer', primaryKey: true, autoIncrement: true },
				label: 'text',
			},
		});
		const writes = createOrm({ schema: model, adapter });
		const capabilities = adapter.capabilities;
		const insert = () =>
			writes
				.insert('items')
				.values([{ label: 'eight' }])
				.returning(['id'], { matchInput: true })
				.dump();
		const before = insert();
		expect(before.params).toEqual([['eight'], '"items"', 'id']);
		try {
			// Assign an own property so other roots keep their normal PostgreSQL capabilities.
			Object.defineProperty(adapter, 'capabilities', {
				configurable: true,
				value: {
					...capabilities,
					supportsSetOperationTail: false,
					supportsInsertMatchInput: false,
				},
			});
			const read = () => orm.select('files').columns(['id']);
			expect(read().unionAll(read()).limit(1).dump()).toMatchObject({
				sql: 'SELECT files.id FROM files UNION ALL SELECT files.id FROM files LIMIT 1',
				params: [],
			});
			expect(insert()).toMatchObject({
				sql: before.sql,
				params: [['eight'], '"items"', 'id'],
			});
		} finally {
			Reflect.deleteProperty(adapter, 'capabilities');
		}
	});

	it('keeps ORM-owned NQL capabilities in direct and bound reads on the selected client', async () => {
		const db = schema({
			owners: { id: { type: 'integer', primaryKey: true } },
			entries: {
				id: { type: 'integer', primaryKey: true },
				owner_id: ref('owners', { as: 'owner', inverse: 'entries' }),
				label: 'text',
			},
			audits: { id: { type: 'integer', primaryKey: true } },
		});
		const pool = createMockPool();
		const answer = { rows: [{ id: 1 }], rowCount: 1 };
		vi.mocked(pool.query).mockResolvedValue(
			answer as unknown as Awaited<ReturnType<Pool['query']>>,
		);
		const query = vi.fn(
			async (_sql: string, _values?: readonly unknown[]) => answer,
		);
		vi.mocked(pool.connect as () => Promise<PoolClient>).mockResolvedValue({
			query,
			release: vi.fn(),
			on: vi.fn(),
			removeListener: vi.fn(),
		} as unknown as PoolClient);
		const adapter = createPgAdapter(pool, { model: db.model });
		const orm = createOrm({ schema: db, adapter });
		const direct = (root: typeof orm) =>
			root.nql`owners | select id, entries.label`;
		const bound = (root: typeof orm) => root.nql`owners | select id | bind src
owners | where id in (src | select id) | select id, entries.label`;
		const controls = [direct(orm).dump(), bound(orm).dump()];
		expect(controls[0]?.sql).toContain('json_agg');
		expect(controls[1]?.sql).toContain('json_agg');
		const original = {
			supportsJsonAgg: POSTGRESQL_CAPABILITIES.supportsJsonAgg,
			supportsLateralJoin: POSTGRESQL_CAPABILITIES.supportsLateralJoin,
		};
		try {
			Object.assign(POSTGRESQL_CAPABILITIES, {
				supportsJsonAgg: false,
				supportsLateralJoin: false,
			});
			const freshAdapter = createPgAdapter(pool, { model: db.model });
			vi.spyOn(freshAdapter, 'compile');
			const live = createOrm({ schema: db, adapter: freshAdapter });
			for (const [index, build] of [direct, bound].entries()) {
				const captured = build(orm).dump();
				const expected = controls[index];
				if (!expected || !('params' in expected))
					throw new Error('Expected a query dump');
				expect(captured).toMatchObject({
					sql: expected.sql,
					params: expected.params,
				});
				expect(() => build(live).dump()).toThrow();
			}
		} finally {
			Object.assign(POSTGRESQL_CAPABILITIES, original);
		}
		const stats = observeCompileCache();
		const before = { ...stats };
		await orm.nql`owners | where id = 1 | select id | bind src
insert into audits set id = 2 | select id | bind written
owners | where id in (src | select id) | select id`.all();
		expect(query.mock.calls).toEqual([
			['BEGIN'],
			[
				positionalSubmission(
					'SELECT owners.id FROM owners WHERE owners.id = $1',
					[1],
				),
			],
			[
				positionalSubmission(
					'INSERT INTO audits (id) VALUES ($1) RETURNING audits.id AS id',
					[2],
				),
			],
			[
				positionalSubmission(
					'WITH src(id) AS (SELECT NULL::integer AS id WHERE false UNION ALL VALUES (CAST($1 AS integer))) SELECT owners.id FROM owners WHERE owners.id = ANY (SELECT src_subq_0.id FROM src AS src_subq_0)',
					[1],
				),
			],
			['COMMIT'],
		]);
		expect(pool.query).not.toHaveBeenCalled();
		expect(stats.compiles - before.compiles).toBe(3);
		expect(stats.hits).toBe(before.hits);
		expect(stats.templates).toBe(before.templates);
	});
});

describe('matchInput execution results', () => {
	const db = schema({
		t: {
			id: { type: 'integer', primaryKey: true, autoIncrement: true },
			name: 'text',
		},
	});

	function setup(
		rows: Record<string, unknown>[],
		matchInput = true,
		upsert = false,
	) {
		const pool = {
			...createMockPool(),
			query: vi.fn(async () => ({
				rows: rows.map((row) => ({ ...row })),
				rowCount: rows.length,
				command: 'SELECT',
				fields: [],
			})),
		} as unknown as Pool;
		const adapter = createPgAdapter(pool, { model: db.model });
		const compile = upsert
			? vi.spyOn(adapter, 'compileUpsert')
			: vi.spyOn(adapter, 'compileInsert');
		const orm = createOrm({ schema: db, adapter });
		const values = [{ name: 'first' }, { name: 'second' }, { name: 'third' }];
		const builder = upsert
			? orm.upsert('t').values(values).onConflict(['name']).doNothing()
			: orm.insert('t').values(values);
		try {
			builder.returning(['id', 'name'], { matchInput }).dump();
			const compiled = compile.mock.results[0];
			if (compiled?.type !== 'return')
				throw new Error('Expected the builder to compile a mutation');
			return { adapter, pool, query: compiled.value };
		} finally {
			compile.mockRestore();
		}
	}

	const third = {
		dbsp_ord: '3',
		dbsp_inserted_row: true,
		id: 20,
		name: 'third',
	};
	const second = {
		dbsp_ord: 2,
		dbsp_inserted_row: true,
		id: 30,
		name: 'second',
	};
	const first = {
		dbsp_ord: 1n,
		dbsp_inserted_row: true,
		id: 10,
		name: 'first',
	};

	it('places rows by ordinal and strips private fields in both execution methods', async () => {
		const { adapter, query } = setup([third, second, first]);
		const rows = [
			{ id: 10, name: 'first' },
			{ id: 30, name: 'second' },
			{ id: 20, name: 'third' },
		];
		const meta = await adapter.executeWithMeta(query);
		expect(meta.rows).toStrictEqual(rows);
		expect(meta.rowCount).toBe(3);
		await expect(adapter.execute(query)).resolves.toStrictEqual(rows);
	});

	it('keeps a middle upsert skip in both execution methods', async () => {
		const { adapter, query } = setup(
			[third, first, { ...second, dbsp_inserted_row: false }],
			true,
			true,
		);
		const expected = [
			{ id: 10, name: 'first' },
			null,
			{ id: 20, name: 'third' },
		];
		const meta = await adapter.executeWithMeta(query);
		expect(meta.rows).toStrictEqual(expected);
		expect(meta.rowCount).toBe(2);
		await expect(adapter.execute(query)).resolves.toStrictEqual(expected);
	});

	it.each([
		['missing row', [third, first], 'expected 3 result rows, received 2'],
		[
			'extra row',
			[third, first, second, { ...first, dbsp_ord: 4, id: 40 }],
			'expected 3 result rows, received 4',
		],
		[
			'repeated ordinal',
			[third, first, { ...second, dbsp_ord: '1' }],
			'repeated input ordinal',
		],
		[
			'zero ordinal',
			[third, first, { ...second, dbsp_ord: '0' }],
			'invalid input ordinal',
		],
		[
			'ordinal above the input count',
			[third, first, { ...second, dbsp_ord: '4' }],
			'invalid input ordinal',
		],
		[
			'missing private presence',
			[third, first, { dbsp_ord: 2, id: 30, name: 'second' }],
			'invalid insert presence',
		],
		[
			'non-boolean presence',
			[third, first, { ...second, dbsp_inserted_row: 'true' }],
			'invalid insert presence',
		],
		[
			'false presence on a plain insert',
			[third, first, { ...second, dbsp_inserted_row: false }],
			'missing inserted row',
		],
		[
			'fractional ordinal',
			[third, first, { ...second, dbsp_ord: 1.5 }],
			'invalid input ordinal',
		],
		[
			'missing ordinal',
			[third, first, { dbsp_inserted_row: true, id: 30, name: 'second' }],
			'invalid input ordinal',
		],
		[
			'non-decimal ordinal string',
			[third, first, { ...second, dbsp_ord: '2e0' }],
			'invalid input ordinal',
		],
		[
			'boolean ordinal',
			[third, { ...first, dbsp_ord: true }, second],
			'invalid input ordinal',
		],
	] as const)(
		'rejects a %s in both execution methods',
		async (_label, returned, message) => {
			const { adapter, query } = setup([...returned]);
			await expect(adapter.executeWithMeta(query)).rejects.toThrow(
				`returning({ matchInput }): ${message}`,
			);
			await expect(adapter.execute(query)).rejects.toThrow(
				`returning({ matchInput }): ${message}`,
			);
		},
	);

	it('rejects a repeated ordinal after a skipped upsert row', async () => {
		const skipped = { ...second, dbsp_inserted_row: false };
		const { adapter, query } = setup([skipped, second, first], true, true);
		await expect(adapter.executeWithMeta(query)).rejects.toThrow(
			'returning({ matchInput }): repeated input ordinal',
		);
		await expect(adapter.execute(query)).rejects.toThrow(
			'returning({ matchInput }): repeated input ordinal',
		);
	});

	it.each([
		['missing', { dbsp_ord: 2, id: 30, name: 'second' }],
		['non-boolean', { ...second, dbsp_inserted_row: 'false' }],
	] as const)(
		'rejects %s private presence on an upsert',
		async (_label, row) => {
			const { adapter, query } = setup([third, first, row], true, true);
			const message = 'returning({ matchInput }): invalid insert presence';
			await expect(adapter.executeWithMeta(query)).rejects.toThrow(message);
			await expect(adapter.execute(query)).rejects.toThrow(message);
		},
	);

	it.each([false, true])(
		'refuses SDK rebuild of the matching form (upsert %s)',
		(upsert) => {
			const { pool, query } = setup([], true, upsert);
			for (const parameters of [query.parameters, [...query.parameters]]) {
				expect(() =>
					rebuildCompiledQuery(query, { sql: query.sql, parameters }),
				).toThrow('returning({ matchInput }): recompile the mutation');
			}
			expect(pool.query).not.toHaveBeenCalled();
			const ordinary = setup([], false, upsert).query;
			const ordinaryPatch = {
				sql: ordinary.sql,
				parameters: [...ordinary.parameters],
			};
			expect(rebuildCompiledQuery(ordinary, ordinaryPatch).sql).toBe(
				ordinary.sql,
			);
		},
	);

	it.each([false, true])(
		'refuses single-row and streaming terminals before querying (upsert %s)',
		async (upsert) => {
			const { adapter, pool, query } = setup(
				[third, second, first],
				true,
				upsert,
			);
			const message =
				'returning({ matchInput }): use execute() or executeWithMeta()';
			await expect(adapter.executeOne(query)).rejects.toThrow(message);
			await expect(adapter.executeOneOrThrow(query)).rejects.toThrow(message);
			await expect(async () => adapter.stream(query).next()).rejects.toThrow(
				message,
			);
			expect(pool.query).not.toHaveBeenCalled();
			expect(pool.connect).not.toHaveBeenCalled();
		},
	);
});

const mutationTestModel = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'text',
		email: 'text',
	},
}).model;

function testQuery<T = unknown>(
	sql: string,
	parameters: readonly unknown[] = [],
) {
	return projectionlessCompiledQuery<T>(
		{ sql, parameters },
		'pgsql-adapter-unit-test',
	);
}

function deferredPromise<T>() {
	let resolve: (value: T | PromiseLike<T>) => void;
	let reject: (reason?: unknown) => void;
	const promise = new Promise<T>((promiseResolve, promiseReject) => {
		resolve = promiseResolve;
		reject = promiseReject;
	});
	return { promise, resolve: resolve!, reject: reject! };
}

// ============================================================================
// Tests
// ============================================================================

describe('PgAdapter', () => {
	describe('constructor', () => {
		it('accepts the zero-argument compile-only constructor overload', () => {
			expectTypeOf(new PgAdapter()).toEqualTypeOf<PgAdapter>();
		});

		it('should create adapter with default options', () => {
			const pool = createMockPool();
			const adapter = new PgAdapter(pool);

			expect(adapter).toBeInstanceOf(PgAdapter);
			expect(adapter.dbCasing).toBe('preserve');
			expect(adapter.capabilities).toEqual({
				supportsReturning: true,
				supportsSchemas: true,
				supportsStreaming: true,
				supportsTransactions: true,
				supportsTransactionOptions: true,
				supportsPinnedConnections: true,
				supportsBatchDuplicateMatchCheck: true,
				supportsInsertMatchInput: true,
				supportsSetOperationTail: true,
				supportsRecursiveCTE: true,
				supportsWindowFunctions: true,
				supportsArrayType: true,
			});
		});

		it('should create adapter with custom dbCasing', () => {
			const pool = createMockPool();
			const adapter = new PgAdapter(pool, {
				dbCasing: 'snake_case',
			});

			expect(adapter.dbCasing).toBe('snake_case');
		});

		it('should create adapter with schema name', () => {
			const pool = createMockPool();
			const adapter = new PgAdapter(pool, {
				schemaName: 'tenant_123',
			});

			expect(adapter).toBeInstanceOf(PgAdapter);
		});

		it('rejects a checked-out PoolClient passed as the pool', () => {
			const client = {
				query: vi.fn(),
				release: vi.fn(),
			} as unknown as PoolClient;

			expect(() => createPgAdapter(client as unknown as Pool)).toThrow(
				/createPgAdapter\(\) received a pg PoolClient\. Pass borrowedClient: true/,
			);
		});

		it.each([
			{ label: 'string', value: 'false' },
			{ label: 'number', value: 0 },
			{ label: 'null', value: null },
			{ label: 'array', value: [] },
			{ label: 'function', value: () => undefined },
		])('rejects an invalid preparedStatements $label', ({ value }) => {
			expect(
				() =>
					new PgAdapter(undefined, {
						preparedStatements: value,
					} as any),
			).toThrowError(Error);
			expect(
				() =>
					new PgAdapter(undefined, {
						preparedStatements: value,
					} as any),
			).toThrow(
				/preparedStatements must be true, false, or a non-null options object/,
			);
		});

		it('normalizes prepared statements independently of later caller mutation', () => {
			const pool = createMockPool();
			const preparedStatements = { maxStatements: 1 };
			const adapter = createPgAdapter(pool, { preparedStatements });
			preparedStatements.maxStatements = 2;

			const scoped = adapter.withSchema('tenant_1') as PgAdapter;
			const parentConfig = (adapter as any).preparedStatements;
			const childConfig = (scoped as any).preparedStatements;
			expect(parentConfig.maxStatements).toBe(1);
			expect(childConfig).not.toBe(parentConfig);
			expect(childConfig.maxStatements).toBe(1);
		});

		it('shares equal prepared-statement caps and rejects conflicting pool caps', () => {
			const pool = createMockPool();
			const first = createPgAdapter(pool, {
				preparedStatements: { maxStatements: 1 },
			});
			const equal = createPgAdapter(pool, {
				preparedStatements: { maxStatements: 1 },
			});

			expect((equal as any).preparedStatementRegistry).toBe(
				(first as any).preparedStatementRegistry,
			);
			expect(() =>
				createPgAdapter(pool, { preparedStatements: { maxStatements: 2 } }),
			).toThrow(
				/preparedStatements\.maxStatements is configured pool-wide: expected 1, received 2/,
			);
		});

		it('shares equal prepared-statement caps and rejects conflicting client caps', () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const first = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: { maxStatements: 1 },
			});
			const equal = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: { maxStatements: 1 },
			});

			expect((equal as any).preparedStatementRegistry).toBe(
				(first as any).preparedStatementRegistry,
			);
			expect(() =>
				createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: { maxStatements: 2 },
				}),
			).toThrow(
				/preparedStatements\.maxStatements is configured borrowed client-wide: expected 1, received 2/,
			);
		});

		it('rejects replayInvalidatedPlans for borrowed and compile-only JavaScript callers', () => {
			const client = {
				query: vi.fn(),
				release: vi.fn(),
			} as unknown as PoolClient;

			expect(() =>
				createPgAdapter(client, {
					borrowedClient: true,
					replayInvalidatedPlans: true,
				} as any),
			).toThrow(
				'replayInvalidatedPlans requires a pg Pool-owned adapter; it is not supported by borrowed-client or compile-only adapters.',
			);
			expect(() =>
				createPgCompileOnlyAdapter({
					replayInvalidatedPlans: true,
				} as any),
			).toThrow(
				'replayInvalidatedPlans requires a pg Pool-owned adapter; it is not supported by borrowed-client or compile-only adapters.',
			);
		});

		it('rejects replayInvalidatedPlans without preparedStatements for JavaScript callers', () => {
			const pool = createMockPool();

			expect(() =>
				createPgAdapter(pool, {
					replayInvalidatedPlans: true,
				} as any),
			).toThrow(
				'replayInvalidatedPlans: true requires preparedStatements: true or a preparedStatements options object.',
			);
		});

		it('rejects an own non-boolean replayInvalidatedPlans option', () => {
			const pool = createMockPool();

			expect(() =>
				createPgAdapter(pool, {
					preparedStatements: true,
					replayInvalidatedPlans: 'true',
				} as any),
			).toThrow('replayInvalidatedPlans: expected a boolean.');
		});

		it('honors replayInvalidatedPlans on a callable options container', () => {
			const pool = createMockPool();
			const options = Object.assign(() => {}, {
				preparedStatements: true as const,
				replayInvalidatedPlans: true as const,
			});

			const adapter = createPgAdapter(pool, options);

			expect((adapter as any).replayInvalidatedPlans).toBe(true);
		});

		it('rejects a non-boolean replayInvalidatedPlans on a callable options container', () => {
			const pool = createMockPool();
			const options = Object.assign(() => {}, {
				preparedStatements: true as const,
				replayInvalidatedPlans: 'true',
			});

			expect(() => createPgAdapter(pool, options as any)).toThrow(
				'replayInvalidatedPlans: expected a boolean.',
			);
		});

		it('honors borrowedClient on a callable options container', () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
			}) as unknown as PoolClient;
			const options = Object.assign(() => {}, {
				borrowedClient: true as const,
			});

			const adapter = createPgAdapter(client, options);

			expect(adapter.getPoolInstance()).toBe(client);
		});

		it('refuses a callable Proxy options container', () => {
			const pool = createMockPool();
			const options = new Proxy(
				Object.assign(() => {}, {
					preparedStatements: true as const,
					replayInvalidatedPlans: true as const,
				}),
				{},
			);

			expect(() => createPgAdapter(pool, options)).toThrow(
				'replayInvalidatedPlans: expected a boolean.',
			);
		});

		it.each([
			{
				label: 'throwing descriptor trap',
				createOptions: () =>
					new Proxy(
						{},
						{
							getOwnPropertyDescriptor() {
								throw new Error('descriptor trap escaped');
							},
						},
					),
			},
			{
				label: 'revoked Proxy',
				createOptions: () => {
					const proxy = Proxy.revocable({}, {});
					proxy.revoke();
					return proxy.proxy;
				},
			},
			{
				label: 'accessor descriptor',
				createOptions: () =>
					Object.defineProperty({}, 'replayInvalidatedPlans', {
						enumerable: true,
						get() {
							throw new Error('accessor must not be read');
						},
					}),
			},
		])(
			'refuses a $label replayInvalidatedPlans option with the named validation error',
			({ createOptions }) => {
				const pool = createMockPool();

				expect(() => createPgAdapter(pool, createOptions() as any)).toThrow(
					'replayInvalidatedPlans: expected a boolean.',
				);
			},
		);
	});

	describe('createPgAdapter', () => {
		it('accepts Pool and opted-in PoolClient factory overloads only', () => {
			const pool = createMockPool();
			const client = {
				query: vi.fn(),
				release: vi.fn(),
			} as unknown as PoolClient;

			expectTypeOf(createPgAdapter(pool)).toEqualTypeOf<PgAdapter>();
			expectTypeOf(
				createPgAdapter(client, { borrowedClient: true }),
			).toEqualTypeOf<PgAdapter>();
			expectTypeOf(
				createPgAdapter(pool, {
					preparedStatements: true,
					replayInvalidatedPlans: true,
				}),
			).toEqualTypeOf<PgAdapter>();

			if (process.env.DBSP_TYPECHECK_ONLY === '1') {
				const uncoupledPoolReplayOptions = {
					replayInvalidatedPlans: true,
				} as const;
				const borrowedReplayOptions = {
					borrowedClient: true,
					replayInvalidatedPlans: true,
				} as const;
				const compileOnlyReplayOptions = {
					replayInvalidatedPlans: true,
				} as const;
				// @ts-expect-error a PoolClient requires an explicit borrowedClient opt-in.
				createPgAdapter(client);
				// @ts-expect-error borrowedClient requires a PoolClient, not a Pool.
				createPgAdapter(pool, { borrowedClient: true });
				// @ts-expect-error replay requires preparedStatements through a predeclared pool options object.
				createPgAdapter(pool, uncoupledPoolReplayOptions);
				// @ts-expect-error replay requires a pool-owned adapter.
				createPgAdapter(client, {
					borrowedClient: true,
					replayInvalidatedPlans: true,
				});
				// @ts-expect-error replay remains forbidden through a predeclared borrowed options object.
				createPgAdapter(client, borrowedReplayOptions);
				// @ts-expect-error replay requires a pool-owned adapter.
				createPgCompileOnlyAdapter({ replayInvalidatedPlans: true });
				// @ts-expect-error replay remains forbidden through a predeclared compile-only options object.
				createPgCompileOnlyAdapter(compileOnlyReplayOptions);
				// @ts-expect-error replay requires a pool-owned adapter.
				new PgAdapter(undefined, { replayInvalidatedPlans: true });
				// @ts-expect-error replay remains forbidden through a predeclared compile-only options object.
				new PgAdapter(undefined, compileOnlyReplayOptions);
			}
		});
	});

	describe('getPoolInstance', () => {
		it('declares that the current executor can be a pool or transaction client', () => {
			const adapter = createPgAdapter(createMockPool());

			expectTypeOf(adapter.getPoolInstance()).toEqualTypeOf<
				Pool | PoolClient
			>();
		});
	});

	describe('executionAvailable', () => {
		it('is true for pool and pinned adapters, and false for compile-only adapters', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const adapter = createPgAdapter(pool);

			expect(adapter.executionAvailable()).toBe(true);
			await adapter.withPinnedConnection(async (pinned) => {
				expect((pinned as PgAdapter).executionAvailable()).toBe(true);
			});
			expect(createPgCompileOnlyAdapter().executionAvailable()).toBe(false);
		});
	});

	describe('capabilities', () => {
		it('should report full PostgreSQL capabilities', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			expect(adapter.capabilities.supportsReturning).toBe(true);
			expect(adapter.capabilities.supportsSchemas).toBe(true);
			expect(adapter.capabilities.supportsStreaming).toBe(true);
			expect(adapter.capabilities.supportsTransactions).toBe(true);
			expect(adapter.capabilities.supportsRecursiveCTE).toBe(true);
			expect(adapter.capabilities.supportsWindowFunctions).toBe(true);
			expect(adapter.capabilities.supportsArrayType).toBe(true);
		});
	});

	describe('compile', () => {
		it('should compile a plan to CompiledQuery', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, { model: mutationTestModel });

			// Mock plan (simplified)
			const plan: PlanReport = nativePlan(
				{ type: 'select', from: 'users' },
				mutationTestModel,
				{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
			);

			const compiled = adapter.compile(plan);

			expect(compiled).toHaveProperty('sql');
			expect(compiled).toHaveProperty('parameters');
			expect(typeof compiled.sql).toBe('string');
			expect(Array.isArray(compiled.parameters)).toBe(true);
		});

		it('should use schema from adapter options', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, {
				model: mutationTestModel,
				schemaName: 'tenant_123',
			});

			const plan: PlanReport = nativePlan(
				{ type: 'select', from: 'users' },
				mutationTestModel,
				{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
			);

			const compiled = adapter.compile(plan);

			// Should include schema in SQL
			expect(compiled.sql).toContain('tenant_123');
		});

		it('should use schema from compile options', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, { model: mutationTestModel });

			const plan: PlanReport = nativePlan(
				{ type: 'select', from: 'users' },
				mutationTestModel,
				{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
			);

			const compiled = adapter.compile(plan, { schemaName: 'custom_schema' });

			expect(compiled.sql).toContain('custom_schema');
		});
	});

	describe('mutations', () => {
		it('should compile insert intent', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, { model: mutationTestModel });

			const intent = {
				table: 'users',
				values: [{ name: 'Alice', email: 'alice@example.com' }],
			} as any;

			const compiled = adapter.compileInsert(intent);

			expect(compiled).toHaveProperty('sql');
			expect(compiled).toHaveProperty('parameters');
		});

		it('should compile update intent', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, { model: mutationTestModel });

			const intent = {
				type: 'update',
				table: 'users',
				allowAll: true,
				set: { name: 'Bob' },
			} as any;

			const compiled = adapter.compileUpdate(intent);

			expect(compiled).toHaveProperty('sql');
			expect(compiled).toHaveProperty('parameters');
		});

		it('should compile delete intent', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, { model: mutationTestModel });

			const intent = {
				type: 'delete',
				table: 'users',
				allowAll: true,
			} as any;

			const compiled = adapter.compileDelete(intent);

			expect(compiled).toHaveProperty('sql');
			expect(compiled).toHaveProperty('parameters');
		});

		it('should compile upsert intent', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, { model: mutationTestModel });

			const intent = {
				type: 'upsert' as const,
				table: 'users',
				values: [{ id: 1, name: 'Alice' }],
				onConflict: { columns: ['id'] },
				action: { type: 'doUpdate' as const },
			};

			const compiled = adapter.compileUpsert(intent);

			expect(compiled.sql).toContain('INSERT INTO');
			expect(compiled.sql).toContain('ON CONFLICT');
			expect(compiled.parameters).toBeDefined();
		});

		it('uses target context for a range column in INSERT', () => {
			const pool = createMockPool();
			const model = schema({
				priceTiers: { name: 'string', quantityRange: 'int4range' },
			}).model;

			const adapter = createPgAdapter(pool, { model });

			const intent = {
				table: 'priceTiers',
				values: [{ name: 'Tier 1', quantityRange: '[1,50)' }],
			} as any;

			const compiled = adapter.compileInsert(intent);

			expect(compiled.sql).toBe(
				'INSERT INTO "priceTiers" (name, "quantityRange") VALUES ($1, $2)',
			);
			expect(compiled.parameters).toEqual(['Tier 1', '[1,50)']);
		});

		it('uses target context for a range column in UPDATE', () => {
			const pool = createMockPool();
			const model = schema({
				priceTiers: { name: 'string', quantityRange: 'int4range' },
			}).model;

			const adapter = createPgAdapter(pool, { model });

			const intent = {
				type: 'update',
				table: 'priceTiers',
				allowAll: true,
				set: { name: 'Updated Tier', quantityRange: '[10,100)' },
			} as any;

			const compiled = adapter.compileUpdate(intent);

			expect(compiled.sql).toBe(
				'UPDATE "priceTiers" SET name = $1,"quantityRange" = $2',
			);
			expect(compiled.parameters).toEqual(['Updated Tier', '[10,100)']);
		});
	});

	describe('execute', () => {
		it('should execute query and return all results', async () => {
			const pool = createMockPool();
			const mockRows = [
				{ id: 1, name: 'Alice' },
				{ id: 2, name: 'Bob' },
			];
			vi.mocked(pool.query).mockResolvedValue({
				rows: mockRows,
				rowCount: 2,
				command: 'SELECT',
			} as any);

			const adapter = createPgAdapter(pool);
			const query = testQuery('SELECT * FROM users');

			const results = await adapter.execute(query);

			expect(results).toEqual(mockRows);
			expect(results).not.toHaveProperty('rowCount');
			expect(results).not.toHaveProperty('command');
			expect(pool.query).toHaveBeenCalledWith(
				positionalSubmission(query.sql, query.parameters),
			);
		});

		it('uses a named config object only after the second eligible compiled execution', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({
				rows: [{ id: 7 }],
				rowCount: 1,
				command: 'SELECT',
			} as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery('SELECT id FROM users WHERE id = $1', [7]);

			await expect(adapter.execute(query)).resolves.toEqual([{ id: 7 }]);
			await expect(adapter.execute(query)).resolves.toEqual([{ id: 7 }]);

			expect(pool.connect).not.toHaveBeenCalled();
			expect(pool.query).toHaveBeenNthCalledWith(
				1,
				positionalSubmission(query.sql, [7]),
			);
			expect(pool.query).toHaveBeenNthCalledWith(2, {
				rowMode: 'array',
				name: expect.stringMatching(/^dbsp_ps_[0-9a-f]{32}$/),
				text: query.sql,
				values: [7],
			});
		});

		it('releases a pool admission after a connection failure but retains it after a server error', async () => {
			const sqlA = 'SELECT id FROM pool_admission_a WHERE id = $1';
			const sqlB = 'SELECT id FROM pool_admission_b WHERE id = $1';
			const queryA = testQuery(sqlA, [7]);
			const queryB = testQuery(sqlB, [8]);
			const connectionError = Object.assign(new Error('connect ECONNREFUSED'), {
				code: 'ECONNREFUSED',
			});
			const pool = createMockPool();
			vi.mocked(pool.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(connectionError)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, {
				preparedStatements: { maxStatements: 1 },
			});

			await expect(adapter.execute(queryA)).resolves.toEqual([{ id: 7 }]);
			await expect(adapter.execute(queryA)).rejects.toBe(connectionError);
			await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);
			await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);

			expect(pool.query).toHaveBeenNthCalledWith(4, {
				rowMode: 'array',
				name: derivePreparedStatementName(sqlB),
				text: sqlB,
				values: [8],
			});

			const serverError = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
			};
			const serverPool = createMockPool();
			vi.mocked(serverPool.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(serverError)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any);
			const serverAdapter = createPgAdapter(serverPool, {
				preparedStatements: { maxStatements: 1 },
			});

			await expect(serverAdapter.execute(queryA)).resolves.toEqual([{ id: 7 }]);
			await expect(serverAdapter.execute(queryA)).rejects.toBe(serverError);
			await expect(serverAdapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);
			await expect(serverAdapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);

			expect(serverPool.query).toHaveBeenNthCalledWith(
				4,
				positionalSubmission(sqlB, [8]),
			);
		});

		it('aborts a reservation when named parameter iteration throws before submission', async () => {
			const sqlA = 'SELECT id FROM parameter_iteration_a WHERE id = $1';
			const sqlB = 'SELECT id FROM parameter_iteration_b WHERE id = $1';
			const iterationError = new Error('parameter iterator failed');
			const throwingParameters = [7];
			Object.defineProperty(throwingParameters, Symbol.iterator, {
				value() {
					throw iterationError;
				},
			});
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({
				rows: [{ id: 8 }],
				rowCount: 1,
			} as any);
			const adapter = createPgAdapter(pool, {
				preparedStatements: { maxStatements: 1 },
			});

			await (adapter as any).issueConnectionQuery(pool, sqlA, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(
					pool,
					sqlA,
					throwingParameters,
					true,
				),
			).rejects.toBe(iterationError);
			expect(pool.query).toHaveBeenCalledTimes(1);

			await (adapter as any).issueConnectionQuery(pool, sqlB, [8], true);
			await (adapter as any).issueConnectionQuery(pool, sqlB, [8], true);

			expect(pool.query).toHaveBeenNthCalledWith(3, {
				name: derivePreparedStatementName(sqlB),
				text: sqlB,
				values: [8],
			});
		});

		it('aborts a pool admission and rethrows the query error when classification reads a throwing getter', async () => {
			const sqlA = 'SELECT id FROM pool_throwing_getter_a WHERE id = $1';
			const sqlB = 'SELECT id FROM pool_throwing_getter_b WHERE id = $1';
			const error = Object.defineProperty({ code: '23505' }, 'severity', {
				get() {
					throw new Error('severity getter must not escape classification');
				},
			});
			const pool = createMockPool();
			vi.mocked(pool.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, {
				preparedStatements: { maxStatements: 1 },
			});

			await (adapter as any).issueConnectionQuery(pool, sqlA, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(pool, sqlA, [7], true),
			).rejects.toBe(error);
			await (adapter as any).issueConnectionQuery(pool, sqlB, [8], true);
			await (adapter as any).issueConnectionQuery(pool, sqlB, [8], true);

			expect(pool.query).toHaveBeenNthCalledWith(4, {
				name: derivePreparedStatementName(sqlB),
				text: sqlB,
				values: [8],
			});
		});

		it('aborts a borrowed-client admission and rethrows the query error when classification reads a throwing getter', async () => {
			const sqlA = 'SELECT id FROM client_throwing_getter_a WHERE id = $1';
			const sqlB = 'SELECT id FROM client_throwing_getter_b WHERE id = $1';
			const error = Object.defineProperty({ code: '23505' }, 'severity', {
				get() {
					throw new Error('severity getter must not escape classification');
				},
			});
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
			}) as unknown as PoolClient;
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: { maxStatements: 1 },
			});

			await (adapter as any).issueConnectionQuery(client, sqlA, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sqlA, [7], true),
			).rejects.toBe(error);
			await (adapter as any).issueConnectionQuery(client, sqlB, [8], true);
			await (adapter as any).issueConnectionQuery(client, sqlB, [8], true);

			expect(client.query).toHaveBeenNthCalledWith(4, {
				name: derivePreparedStatementName(sqlB),
				text: sqlB,
				values: [8],
			});
		});

		it.each([
			{
				label: 'ECONNREFUSED-shaped error',
				error: Object.assign(new Error('connect ECONNREFUSED'), {
					code: 'ECONNREFUSED',
				}),
			},
			...['EPIPE', 'EPERM'].map((code) => ({
				label: `${code}-shaped local Node error`,
				error: Object.assign(new Error(`write ${code}`), { code }),
			})),
			{
				label: 'wrong-name driver-local collision',
				error: new Error(
					"Prepared statements must be unique - 'dbsp_ps_unexpected' was used for a different statement",
				),
			},
			{
				label: 'truncated driver-local collision prefix',
				error: new Error("Prepared statements must be unique - '"),
			},
			{
				label: 'error with an own undefined code',
				error: Object.assign(new Error('connection failed'), {
					code: undefined,
				}),
			},
		])(
			'releases a borrowed-client admission after a non-server-reported $label',
			async ({ error }) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
				}) as unknown as PoolClient;
				const sqlA = 'SELECT id FROM client_admission_a WHERE id = $1';
				const sqlB = 'SELECT id FROM client_admission_b WHERE id = $1';
				const queryA = testQuery(sqlA, [7]);
				const queryB = testQuery(sqlB, [8]);
				vi.mocked(client.query).mockImplementation((statement: any) => {
					if (
						typeof statement === 'string' &&
						statement.startsWith('SAVEPOINT ')
					) {
						return Promise.reject({ code: '25P01', severity: 'ERROR' });
					}
					if (
						typeof statement === 'object' &&
						statement.text === sqlA &&
						statement.name
					)
						return Promise.reject(error);
					if (submittedConfig(statement).text === sqlA)
						return Promise.resolve({ rows: [{ id: 7 }], rowCount: 1 } as any);
					return Promise.resolve({ rows: [{ id: 8 }], rowCount: 1 } as any);
				});
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: { maxStatements: 1 },
				});

				await expect(adapter.execute(queryA)).resolves.toEqual([{ id: 7 }]);
				await expect(adapter.execute(queryA)).rejects.toBe(error);
				await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);
				await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);

				expect(client.query).toHaveBeenNthCalledWith(8, {
					rowMode: 'array',
					name: derivePreparedStatementName(sqlB),
					text: sqlB,
					values: [8],
				});
			},
		);

		it('retains a borrowed-client admission after a protocol-evidenced SQLSTATE-shaped positionless error', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
			}) as unknown as PoolClient;
			const sqlA = 'SELECT id FROM client_admission_a WHERE id = $1';
			const sqlB = 'SELECT id FROM client_admission_b WHERE id = $1';
			const queryA = testQuery(sqlA, [7]);
			const queryB = testQuery(sqlB, [8]);
			const error = { code: '23505', severity: 'ERROR' };
			vi.mocked(client.query).mockImplementation((statement: any) => {
				if (
					typeof statement === 'string' &&
					statement.startsWith('SAVEPOINT ')
				) {
					return Promise.reject({ code: '25P01', severity: 'ERROR' });
				}
				if (
					typeof statement === 'object' &&
					statement.text === sqlA &&
					statement.name
				)
					return Promise.reject(error);
				if (submittedConfig(statement).text === sqlA)
					return Promise.resolve({ rows: [{ id: 7 }], rowCount: 1 } as any);
				return Promise.resolve({ rows: [{ id: 8 }], rowCount: 1 } as any);
			});
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: { maxStatements: 1 },
			});

			await expect(adapter.execute(queryA)).resolves.toEqual([{ id: 7 }]);
			await expect(adapter.execute(queryA)).rejects.toBe(error);
			await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);
			await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);

			expect(client.query).toHaveBeenNthCalledWith(
				8,
				positionalSubmission(sqlB, [8]),
			);
		});

		it.each(['EPIPE', 'EPERM'])(
			'aborts a pool admission after a local %s-shaped Node error',
			async (code) => {
				const sqlA = 'SELECT id FROM pool_local_admission_a WHERE id = $1';
				const sqlB = 'SELECT id FROM pool_local_admission_b WHERE id = $1';
				const queryA = testQuery(sqlA, [7]);
				const queryB = testQuery(sqlB, [8]);
				const error = Object.assign(new Error(`write ${code}`), { code });
				const pool = createMockPool();
				vi.mocked(pool.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error)
					.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any)
					.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any);
				const adapter = createPgAdapter(pool, {
					preparedStatements: { maxStatements: 1 },
				});

				await expect(adapter.execute(queryA)).resolves.toEqual([{ id: 7 }]);
				await expect(adapter.execute(queryA)).rejects.toBe(error);
				await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);
				await expect(adapter.execute(queryB)).resolves.toEqual([{ id: 8 }]);

				expect(pool.query).toHaveBeenNthCalledWith(4, {
					rowMode: 'array',
					name: derivePreparedStatementName(sqlB),
					text: sqlB,
					values: [8],
				});
			},
		);

		it('does not manually acquire or release a pooled client while a query is pending', async () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const sql = 'SELECT id FROM users WHERE id = $1';
			const query = testQuery(sql, [7]);
			const deferred = deferredPromise<unknown>();
			const error = new Error('pool query failure');
			vi.mocked(pool.query).mockReturnValueOnce(deferred.promise as any);

			const operation = adapter.execute(query);
			await Promise.resolve();
			await Promise.resolve();
			expect(pool.connect).not.toHaveBeenCalled();

			deferred.reject(error);
			await expect(operation).rejects.toBe(error);
			expect(pool.connect).not.toHaveBeenCalled();
		});

		it('does not name compiled executions without parameters', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({ rows: [], rowCount: 0 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery('SELECT 1');

			await adapter.execute(query);
			await adapter.execute(query);

			expect(pool.query).toHaveBeenNthCalledWith(
				1,
				positionalSubmission(query.sql, []),
			);
			expect(pool.query).toHaveBeenNthCalledWith(
				2,
				positionalSubmission(query.sql, []),
			);
		});

		it.each([
			{
				label: '26000/FetchPreparedStatement',
				createError: (sql: string) => ({
					code: '26000',
					severity: 'ERROR',
					routine: 'FetchPreparedStatement',
					message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
				}),
			},
			{
				label: '42P05/StorePreparedStatement',
				createError: (sql: string) => ({
					code: '42P05',
					severity: 'ERROR',
					routine: 'StorePreparedStatement',
					message: `prepared statement "${derivePreparedStatementName(sql)}" already exists`,
				}),
			},
		])(
			'replays a matching $label named-statement failure unnamed in a pool-owned pinned scope',
			async ({ createError }) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
					_txStatus: 'I',
				}) as unknown as PoolClient;
				const pool = Object.assign(createMockPool(), {
					connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
				});
				const sql = 'SELECT id FROM users WHERE id = $1';
				const error = createError(sql);
				vi.mocked(client.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
				const adapter = createPgAdapter(pool, { preparedStatements: true });
				const query = testQuery(sql, [7]);

				await adapter.withPinnedConnection(async (pinned) => {
					await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
					await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
					await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
				});

				expect(client.query).toHaveBeenNthCalledWith(2, {
					rowMode: 'array',
					name: derivePreparedStatementName(sql),
					text: sql,
					values: [7],
				});
				expect(client.query).toHaveBeenNthCalledWith(
					3,
					positionalSubmission(sql, [7]),
				);
				expect(client.query).toHaveBeenNthCalledWith(
					4,
					positionalSubmission(sql, [7]),
				);
			},
		);

		it.each([
			{
				label: '26000/FetchPreparedStatement',
				error: {
					code: '26000',
					severity: 'ERROR',
					routine: 'FetchPreparedStatement',
					message: 'prepared statement "nested_missing" does not exist',
				},
			},
			{
				label: '42P05/StorePreparedStatement',
				error: {
					code: '42P05',
					severity: 'ERROR',
					routine: 'StorePreparedStatement',
					message: 'prepared statement "nested_duplicate" already exists',
				},
			},
		])(
			'propagates a nested-shaped $label for another statement without replay or quarantine',
			async ({ error }) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
					_txStatus: 'I',
				}) as unknown as PoolClient;
				const sql = 'SELECT id FROM users WHERE id = $1';
				vi.mocked(client.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});

				await (adapter as any).issueConnectionQuery(
					client,
					sql,
					[7],
					true,
					true,
				);
				await expect(
					(adapter as any).issueConnectionQuery(client, sql, [7], true, true),
				).rejects.toBe(error);
				await expect(
					(adapter as any).issueConnectionQuery(client, sql, [7], true, true),
				).resolves.toMatchObject({ rows: [{ id: 7 }] });
				await expect(
					(adapter as any).issueConnectionQuery(client, sql, [7], true, true),
				).resolves.toMatchObject({ rows: [{ id: 7 }] });

				expect(client.query).toHaveBeenCalledTimes(4);
				expect(client.query).toHaveBeenNthCalledWith(2, {
					name: derivePreparedStatementName(sql),
					text: sql,
					values: [7],
				});
				expect(client.query).toHaveBeenNthCalledWith(4, {
					name: derivePreparedStatementName(sql),
					text: sql,
					values: [7],
				});
			},
		);

		it.each([
			{
				label: '26000/FetchPreparedStatement with duplicate suffix',
				error: (sql: string) => ({
					code: '26000',
					severity: 'ERROR',
					routine: 'FetchPreparedStatement',
					message: `prepared statement "${derivePreparedStatementName(sql)}" already exists`,
				}),
			},
			{
				label: '42P05/StorePreparedStatement with missing suffix',
				error: (sql: string) => ({
					code: '42P05',
					severity: 'ERROR',
					routine: 'StorePreparedStatement',
					message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
				}),
			},
		])(
			'propagates a cross-paired $label without replay or quarantine',
			async ({ error: createError }) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
					_txStatus: 'I',
				}) as unknown as PoolClient;
				const sql = 'SELECT id FROM users WHERE id = $1';
				const error = createError(sql);
				vi.mocked(client.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});

				await (adapter as any).issueConnectionQuery(
					client,
					sql,
					[7],
					true,
					true,
				);
				await expect(
					(adapter as any).issueConnectionQuery(client, sql, [7], true, true),
				).rejects.toBe(error);
				await (adapter as any).issueConnectionQuery(
					client,
					sql,
					[7],
					true,
					true,
				);
				await (adapter as any).issueConnectionQuery(
					client,
					sql,
					[7],
					true,
					true,
				);

				expect(client.query).toHaveBeenNthCalledWith(4, {
					name: derivePreparedStatementName(sql),
					text: sql,
					values: [7],
				});
			},
		);

		it('refuses a reserved-looking nested diagnostic name outside the server message', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: 'nested SQL function failed',
				detail: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});

			await (adapter as any).issueConnectionQuery(client, sql, [7], true, true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sql, [7], true, true),
			).rejects.toBe(error);
			await (adapter as any).issueConnectionQuery(client, sql, [7], true, true);
			await (adapter as any).issueConnectionQuery(client, sql, [7], true, true);

			expect(client.query).toHaveBeenNthCalledWith(4, {
				name: derivePreparedStatementName(sql),
				text: sql,
				values: [7],
			});
		});

		it('propagates 0A000/RevalidateCachedQuery by default without replay', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '0A000',
				severity: 'ERROR',
				routine: 'RevalidateCachedQuery',
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});

			await (adapter as any).issueConnectionQuery(client, sql, [7], true, true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sql, [7], true, true),
			).rejects.toBe(error);

			expect(client.query).toHaveBeenCalledTimes(2);
		});

		it('replays from a stable parameter graph after the caller mutates Buffer, Date, and nested aliases', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE id = $1';
			const bytes = Buffer.from([1, 2, 3]);
			const timestamp = new Date('2026-08-24T12:00:00.000Z');
			const nested = { key: 'original' };
			const parameters: unknown[] = [bytes, timestamp, nested];
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockImplementationOnce(async () => {
					bytes[0] = 9;
					timestamp.setUTCFullYear(2030);
					nested.key = 'mutated';
					parameters[0] = Buffer.from([4, 5, 6]);
					throw error;
				})
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, parameters);

			await adapter.withPinnedConnection(async (pinned) => {
				await pinned.execute(query);
				await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
			});

			expect(client.query).toHaveBeenNthCalledWith(2, {
				rowMode: 'array',
				name: derivePreparedStatementName(sql),
				text: sql,
				values: [
					Buffer.from([1, 2, 3]),
					new Date('2026-08-24T12:00:00.000Z'),
					{ key: 'original' },
				],
			});
			expect(client.query).toHaveBeenNthCalledWith(
				3,
				positionalSubmission(sql, [
					Buffer.from([1, 2, 3]),
					new Date('2026-08-24T12:00:00.000Z'),
					{ key: 'original' },
				]),
			);
			const replayValues = submittedConfig(
				vi.mocked(client.query).mock.calls[2]?.[0],
			).values!;
			expect(replayValues[0]).not.toBe(bytes);
			expect(replayValues[1]).not.toBe(timestamp);
			expect(replayValues[2]).not.toBe(nested);
		});

		it('keeps an own __proto__ JSON member through named execution and replay', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE payload = $1';
			const payload = JSON.parse('{"__proto__":{"tenant":"wrong"}}');
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [payload]);

			await adapter.withPinnedConnection(async (pinned) => {
				await pinned.execute(query);
				await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
			});

			const namedQuery = vi.mocked(client.query).mock.calls[1]?.[0];
			expect(namedQuery).toBeDefined();
			const namedValues = (
				namedQuery as unknown as {
					readonly values: unknown[];
				}
			).values;
			const replayValues = submittedConfig(
				vi.mocked(client.query).mock.calls[2]?.[0],
			).values!;
			for (const value of [namedValues[0], replayValues[0]]) {
				expect(Object.hasOwn(value as object, '__proto__')).toBe(true);
				expect(
					Object.getOwnPropertyDescriptor(value as object, '__proto__')?.value,
				).toEqual({
					tenant: 'wrong',
				});
			}
		});

		it('replays a clean Date', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE created_at = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [new Date('2026-08-24T12:00:00.000Z')]);

			await adapter.withPinnedConnection(async (pinned) => {
				await pinned.execute(query);
				await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
			});
			expect(client.query).toHaveBeenNthCalledWith(
				3,
				positionalSubmission(sql, [new Date('2026-08-24T12:00:00.000Z')]),
			);
		});

		it('declines a decorated Date', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE created_at = $1';
			const value = Object.assign(new Date('2026-08-24T12:00:00.000Z'), {
				futureNodePostgresSerializationHook: () => 1999,
			});
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error);
			const adapter = createPgAdapter(pool, { preparedStatements: true });

			await expect(
				adapter.withPinnedConnection(async (pinned) => {
					await pinned.execute(testQuery(sql, [value]));
					await pinned.execute(testQuery(sql, [value]));
				}),
			).rejects.toBe(error);
			expect(client.query).toHaveBeenCalledTimes(2);
		});

		it('replays arrays and Buffers with serialization-irrelevant symbol metadata', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE payload = $1';
			const metadata = Symbol('metadata');
			const array = Object.assign([7], { [metadata]: 'ignored' });
			const bytes = Object.assign(Buffer.from([1, 2, 3]), {
				[metadata]: 'ignored',
			});
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });

			await adapter.withPinnedConnection(async (pinned) => {
				await pinned.execute(testQuery(sql, [array, bytes]));
				await expect(
					pinned.execute(testQuery(sql, [array, bytes])),
				).resolves.toEqual([{ id: 7 }]);
			});

			expect(client.query).toHaveBeenNthCalledWith(
				3,
				positionalSubmission(sql, [[7], Buffer.from([1, 2, 3])]),
			);
		});

		it('refuses an empty sparse array at its declared node limit without materializing its property table', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE payload = $1';
			const value = new Array(64 * 1024);
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			const descriptors = vi.spyOn(Object, 'getOwnPropertyDescriptors');
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error);
			const adapter = createPgAdapter(pool, { preparedStatements: true });

			try {
				await expect(
					adapter.withPinnedConnection(async (pinned) => {
						await pinned.execute(testQuery(sql, [value]));
						await pinned.execute(testQuery(sql, [value]));
					}),
				).rejects.toBe(error);
			} finally {
				descriptors.mockRestore();
			}
			expect(client.query).toHaveBeenCalledTimes(2);
			expect(descriptors).not.toHaveBeenCalledWith(value);
		});

		it('refuses a Proxy parameter before its traps run', async () => {
			let trapCalls = 0;
			const value = new Proxy(
				{ id: 7 },
				{
					getPrototypeOf() {
						trapCalls += 1;
						return Object.prototype;
					},
					ownKeys() {
						trapCalls += 1;
						return ['id'];
					},
				},
			);
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE payload = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error);
			const adapter = createPgAdapter(pool, { preparedStatements: true });

			await expect(
				adapter.withPinnedConnection(async (pinned) => {
					await (pinned as any).issueConnectionQuery(
						client,
						sql,
						[value],
						true,
						true,
					);
					await (pinned as any).issueConnectionQuery(
						client,
						sql,
						[value],
						true,
						true,
					);
				}),
			).rejects.toBe(error);
			expect(client.query).toHaveBeenCalledTimes(2);
			expect(
				vi
					.mocked(client.query)
					.mock.calls.filter(([statement]) => statement === sql),
			).toHaveLength(1);
			expect(trapCalls).toBe(0);
		});

		it('declines replay after getPoolInstance exposes a pinned client', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [7]);

			await expect(
				adapter.withPinnedConnection(async (pinned) => {
					expect((pinned as PgAdapter).getPoolInstance()).toBe(client);
					await pinned.execute(query);
					await pinned.execute(query);
				}),
			).rejects.toBe(error);
			expect(client.query).toHaveBeenCalledTimes(2);
		});

		it('keeps a pinned scope replay-eligible when supportsExecution checks it', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [7]);

			await adapter.withPinnedConnection(async (pinned) => {
				expect(supportsExecution(pinned)).toBe(true);
			});
			expect(vi.mocked(client.release).mock.calls[0]).toEqual([]);

			await adapter.withPinnedConnection(async (pinned) => {
				await pinned.execute(query);
				await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
			});

			expect(client.query).toHaveBeenNthCalledWith(
				3,
				positionalSubmission(sql, [7]),
			);
		});

		it('declines replay when the physical client was exposed by an earlier pinned scope', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [7]);

			let retained: PgAdapter | undefined;
			await adapter.withPinnedConnection(async (pinned) => {
				retained = pinned as PgAdapter;
				expect(retained.getPoolInstance()).toBe(client);
			});
			expect(client.release).toHaveBeenCalledOnce();
			const [releaseReason] = vi.mocked(client.release).mock.calls[0] ?? [];
			expect(releaseReason).toBeTruthy();
			expect(releaseReason).toBeInstanceOf(Error);

			await expect(
				adapter.withPinnedConnection(async (pinned) => {
					await pinned.execute(query);
					await pinned.execute(query);
				}),
			).rejects.toBe(error);
			expect(client.query).toHaveBeenCalledTimes(2);
			expect(
				vi.mocked(client.query).mock.calls.filter(([statement]) => {
					const query = submittedConfig(statement);
					return query.text === sql && query.name === undefined;
				}),
			).toHaveLength(1);
			expect(() => retained!.getPoolInstance()).toThrow(
				'This PostgreSQL pinned connection adapter belongs to a withPinnedConnection() scope that has ended.',
			);
		});

		it('declines replay when a pinned client is exposed after named submission', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			const namedFailure = deferredPromise<unknown>();
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockReturnValueOnce(namedFailure.promise as any)
				.mockResolvedValueOnce({ rows: [], rowCount: 0 } as any)
				.mockResolvedValueOnce({ rows: [], rowCount: 0 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [7]);

			await expect(
				adapter.withPinnedConnection(async (pinned) => {
					await pinned.execute(query);
					const pending = pinned.execute(query);
					await vi.waitFor(() => expect(client.query).toHaveBeenCalledTimes(2));
					const rawClient = (
						pinned as PgAdapter
					).getPoolInstance() as PoolClient;
					await rawClient.query('BEGIN');
					await rawClient.query('SET ROLE injected_role');
					namedFailure.reject(error);
					await expect(pending).rejects.toBe(error);
				}),
			).rejects.toBeInstanceOf(PgTransactionAbortedError);
			expect(
				vi.mocked(client.query).mock.calls.filter(([statement]) => {
					const query = submittedConfig(statement);
					return query.text === sql && query.name === undefined;
				}),
			).toHaveLength(1);
		});

		it('snapshots a large Buffer with a byte copy and no descriptor walk', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM blobs WHERE bytes = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			const bytes = Buffer.alloc(256 * 1024, 7);
			const getOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
			const inspectedBuffers: Buffer[] = [];
			const descriptors = vi
				.spyOn(Object, 'getOwnPropertyDescriptors')
				.mockImplementation((value: unknown) => {
					if (Buffer.isBuffer(value)) inspectedBuffers.push(value);
					return getOwnPropertyDescriptors(value as object);
				});
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [bytes]);

			try {
				await adapter.withPinnedConnection(async (pinned) => {
					await pinned.execute(query);
					await expect(pinned.execute(query)).resolves.toEqual([{ id: 7 }]);
				});
			} finally {
				descriptors.mockRestore();
			}

			expect(inspectedBuffers).toHaveLength(0);
			const replayBytes = submittedConfig(
				vi.mocked(client.query).mock.calls[2]?.[0],
			).values!;
			expect(Buffer.isBuffer(replayBytes[0])).toBe(true);
			// Identity and bytes are compared directly: toEqual(), and not.toBe()
			// when it prepares its message, walk the 262,144 elements one by one,
			// which took almost all of this test's time (#1019).
			expect(replayBytes[0] === bytes).toBe(false);
			expect((replayBytes[0] as Buffer).equals(bytes)).toBe(true);
		});

		it.each([
			{
				label: 'visited-node',
				atBudget: () => Array.from({ length: 64 * 1024 }, () => 7),
				overBudget: () => Array.from({ length: 64 * 1024 + 1 }, () => 7),
			},
			{
				label: 'string-byte',
				atBudget: () => ['x'.repeat(16 * 1024 * 1024)],
				overBudget: () => ['x'.repeat(16 * 1024 * 1024 + 1)],
			},
			{
				label: 'object-key-string-byte',
				atBudget: () => [{ ['x'.repeat(16 * 1024 * 1024)]: null }],
				overBudget: () => [{ ['x'.repeat(16 * 1024 * 1024 + 1)]: null }],
			},
			{
				label: 'Buffer-byte',
				atBudget: () => [Buffer.alloc(16 * 1024 * 1024, 7)],
				overBudget: () => [Buffer.alloc(16 * 1024 * 1024 + 1, 7)],
			},
		])(
			'replays at the $label budget boundary and declines an over-budget snapshot',
			async ({ label, atBudget, overBudget }) => {
				const sql = 'SELECT id FROM replay_snapshot_budget WHERE payload = $1';
				const error = {
					code: '26000',
					severity: 'ERROR',
					routine: 'FetchPreparedStatement',
					message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
				};
				const run = async (
					parameters: unknown[],
					expectedReplay: boolean,
				): Promise<PoolClient> => {
					const client = Object.assign(createMockPool(), {
						release: vi.fn(),
						_txStatus: 'I',
					}) as unknown as PoolClient;
					const pool = Object.assign(createMockPool(), {
						connect: vi
							.fn<() => Promise<PoolClient>>()
							.mockResolvedValue(client),
					});
					vi.mocked(client.query)
						.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
						.mockRejectedValueOnce(error);
					if (expectedReplay) {
						vi.mocked(client.query).mockResolvedValueOnce({
							rows: [{ id: 7 }],
							rowCount: 1,
						} as any);
					}
					const adapter = createPgAdapter(pool, {
						preparedStatements: true,
					});

					if (expectedReplay) {
						await adapter.withPinnedConnection(async (pinned) => {
							await (pinned as any).issueConnectionQuery(
								client,
								sql,
								parameters,
								true,
								true,
							);
							await expect(
								(pinned as any).issueConnectionQuery(
									client,
									sql,
									parameters,
									true,
									true,
								),
							).resolves.toEqual({ rows: [{ id: 7 }], rowCount: 1 });
						});
						expect(client.query).toHaveBeenCalledTimes(3);
						expect(client.query).toHaveBeenNthCalledWith(
							3,
							sql,
							expect.any(Array),
						);
					} else {
						await expect(
							adapter.withPinnedConnection(async (pinned) => {
								await (pinned as any).issueConnectionQuery(
									client,
									sql,
									parameters,
									true,
									true,
								);
								await (pinned as any).issueConnectionQuery(
									client,
									sql,
									parameters,
									true,
									true,
								);
							}),
						).rejects.toBe(error);
						expect(client.query).toHaveBeenCalledTimes(2);
						expect(
							vi
								.mocked(client.query)
								.mock.calls.filter(([statement]) => statement === sql),
						).toHaveLength(1);
						const secondQuery = vi.mocked(client.query).mock.calls[1]?.[0];
						expect(secondQuery).toBeDefined();
						expect(
							(
								secondQuery as unknown as {
									readonly values: unknown[];
								}
							).values[0],
						).toBe(parameters[0]);
					}
					return client;
				};

				await run(atBudget(), true);
				if (label !== 'Buffer-byte') {
					await run(overBudget(), false);
					return;
				}
				const bufferFrom = vi.spyOn(Buffer, 'from');
				try {
					await run(overBudget(), false);
				} finally {
					bufferFrom.mockRestore();
				}
				expect(bufferFrom).not.toHaveBeenCalled();
			},
			30_000,
		);

		it.each([
			{
				label: 'data property',
				shadowByteLength: (value: Buffer) => {
					Object.defineProperty(value, 'byteLength', { value: 0 });
				},
			},
			{
				label: 'accessor',
				shadowByteLength: (value: Buffer) => {
					Object.defineProperty(value, 'byteLength', { get: () => 0 });
				},
			},
		])(
			'declines an oversized Buffer with a shadowed byteLength $label at capture and submits named shallowly',
			async ({ shadowByteLength }) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
					_txStatus: 'I',
				}) as unknown as PoolClient;
				const pool = Object.assign(createMockPool(), {
					connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
				});
				const sql = 'SELECT id FROM replay_snapshot_budget WHERE payload = $1';
				const error = {
					code: '26000',
					severity: 'ERROR',
					routine: 'FetchPreparedStatement',
					message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
				};
				const value = Buffer.alloc(16 * 1024 * 1024 + 1, 7);
				shadowByteLength(value);
				vi.mocked(client.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error);
				const adapter = createPgAdapter(pool, { preparedStatements: true });
				const bufferFrom = vi.spyOn(Buffer, 'from');
				try {
					await (adapter as any).issueConnectionQuery(
						client,
						sql,
						[value],
						true,
						true,
					);
					await expect(
						(adapter as any).issueConnectionQuery(
							client,
							sql,
							[value],
							true,
							true,
						),
					).rejects.toBe(error);
				} finally {
					bufferFrom.mockRestore();
				}
				expect(bufferFrom).not.toHaveBeenCalled();
				expect(client.query).toHaveBeenCalledTimes(2);
				const secondQuery = vi.mocked(client.query).mock.calls[1]?.[0];
				expect(secondQuery).toBeDefined();
				expect(
					(
						secondQuery as unknown as {
							readonly values: unknown[];
						}
					).values[0],
				).toBe(value);
			},
		);

		it('keeps named parameters shallow in pool and borrowed modes', async () => {
			const parameter = { nested: { mutable: true } };
			const sql = 'SELECT id FROM users WHERE payload = $1';
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({
				rows: [{ id: 7 }],
				rowCount: 1,
			} as any);
			const poolAdapter = createPgAdapter(pool, {
				preparedStatements: true,
			});
			await (poolAdapter as any).issueConnectionQuery(
				pool,
				sql,
				[parameter],
				true,
				false,
			);
			await (poolAdapter as any).issueConnectionQuery(
				pool,
				sql,
				[parameter],
				true,
				false,
			);
			const secondPoolQuery = vi.mocked(pool.query).mock.calls[1]?.[0];
			expect(secondPoolQuery).toBeDefined();
			expect(
				(
					secondPoolQuery as unknown as {
						values: unknown[];
					}
				).values[0],
			).toBe(parameter);

			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			vi.mocked(client.query).mockResolvedValue({
				rows: [{ id: 7 }],
				rowCount: 1,
			} as any);
			const borrowedAdapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});
			await (borrowedAdapter as any).issueConnectionQuery(
				client,
				sql,
				[parameter],
				true,
				false,
			);
			await (borrowedAdapter as any).issueConnectionQuery(
				client,
				sql,
				[parameter],
				true,
				false,
			);
			const secondClientQuery = vi.mocked(client.query).mock.calls[1]?.[0];
			expect(secondClientQuery).toBeDefined();
			expect(
				(
					secondClientQuery as unknown as {
						values: unknown[];
					}
				).values[0],
			).toBe(parameter);
		});

		it.each([
			{
				label: 'symbol-valued parameter',
				value: Symbol('not replayable'),
			},
			{
				label: 'plain object symbol key',
				value: Object.assign({}, { [Symbol('metadata')]: true }),
			},
			{
				label: 'shadowed Date',
				value: Object.assign(new Date('2026-08-24T12:00:00.000Z'), {
					getFullYear: () => 1999,
				}),
			},
			{
				label: 'custom toPostgres value',
				value: { toPostgres: () => 'serialized' },
			},
			{
				label: 'cyclic object',
				value: (() => {
					const cycle: { self?: unknown } = {};
					cycle.self = cycle;
					return cycle;
				})(),
			},
			{
				label: 'accessor object',
				value: Object.defineProperty({}, 'value', {
					enumerable: true,
					get: () => 'not read by the replay snapshot',
				}),
			},
		])('declines replay for a replay-ineligible $label', async ({ value }) => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const query = testQuery(sql, [value]);

			await expect(
				adapter.withPinnedConnection(async (pinned) => {
					await pinned.execute(query);
					await pinned.execute(query);
				}),
			).rejects.toBe(error);
			expect(client.query).toHaveBeenCalledTimes(2);
		});

		it('wraps the unnamed replay failure with its admission and original infrastructure error', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const pool = Object.assign(createMockPool(), {
				connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
			});
			const sql = 'SELECT id FROM users WHERE id = $1';
			const initialError = {
				code: '0A000',
				severity: 'ERROR',
				routine: 'RevalidateCachedQuery',
			};
			const replayError = new Error(
				`unnamed replay failed for ${'top-secret-replay-parameter'}`,
			);
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(initialError)
				.mockRejectedValueOnce(replayError);
			const adapter = createPgAdapter(pool, {
				preparedStatements: true,
				replayInvalidatedPlans: true,
			});
			expect((adapter as any).replayInvalidatedPlans).toBe(true);
			const secret = 'top-secret-replay-parameter';
			const query = testQuery(sql, [secret]);
			const operation = adapter.withPinnedConnection(async (pinned) => {
				await pinned.execute(query);
				await pinned.execute(query);
			});
			const recoveryError = await operation.catch((error: unknown) => error);
			expect(recoveryError).toBeInstanceOf(PgPreparedStatementReplayError);
			expect(recoveryError).toMatchObject({
				admissionFingerprint: derivePreparedStatementFingerprint(sql),
				infrastructureError: initialError,
				cause: replayError,
			});
			expect((recoveryError as Error).message).not.toContain(secret);
			expect(
				(recoveryError as Error & { cause: Error }).cause.message,
			).toContain(secret);
			expect(client.query).toHaveBeenCalledTimes(3);
			expect(client.query).toHaveBeenNthCalledWith(
				3,
				positionalSubmission(sql, [secret]),
			);
		});

		it.each(['BEGIN', 'SET search_path TO public'])(
			'does not replay a borrowed client around a queued %s session mutation',
			async (sessionMutation) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
					_txStatus: 'I',
				}) as unknown as PoolClient;
				const sql = 'SELECT id FROM users WHERE id = $1';
				const initialError = {
					code: '0A000',
					severity: 'ERROR',
					routine: 'RevalidateCachedQuery',
				};
				const namedFailure = deferredPromise<never>();
				let signalNamedFailure!: () => void;
				const namedFailureReached = new Promise<void>((resolve) => {
					signalNamedFailure = resolve;
				});
				let namedAttempts = 0;
				let running = false;
				const queue: (() => Promise<void>)[] = [];
				const runNext = (): void => {
					if (running) return;
					const next = queue.shift();
					if (next === undefined) return;
					running = true;
					void next().finally(() => {
						running = false;
						runNext();
					});
				};
				const query = vi.fn(
					(statement: unknown) =>
						new Promise((resolve, reject) => {
							queue.push(async () => {
								if (
									typeof statement === 'string' &&
									statement.startsWith('SAVEPOINT ')
								) {
									reject({ code: '25P01', severity: 'ERROR' });
									return;
								}
								if (
									typeof statement === 'object' &&
									statement !== null &&
									'text' in statement &&
									statement.text === sql &&
									'name' in statement
								) {
									namedAttempts++;
									if (namedAttempts === 1) {
										resolve({ rows: [{ id: 7 }], rowCount: 1 });
										return;
									}
									signalNamedFailure();
									try {
										await namedFailure.promise;
									} catch (error) {
										reject(error);
									}
									return;
								}
								if (statement === sessionMutation) {
									resolve({ rows: [], rowCount: null });
									return;
								}
								if (submittedConfig(statement).text === sql) {
									resolve({ rows: [{ id: 7 }], rowCount: 1 });
									return;
								}
								reject(
									new Error(`unexpected queued query: ${String(statement)}`),
								);
							});
							runNext();
						}),
				);
				client.query = query as typeof client.query;
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});
				const compiled = testQuery(sql, [7]);
				const unnamedCallCount = () =>
					query.mock.calls.filter(([statement]) => {
						const query = submittedConfig(statement);
						return (
							query.text === sql &&
							query.name === undefined &&
							query.values?.length === 1 &&
							query.values[0] === 7
						);
					}).length;

				await expect(adapter.execute(compiled)).resolves.toEqual([{ id: 7 }]);
				await expect(adapter.execute(compiled)).resolves.toEqual([{ id: 7 }]);
				const unnamedCallsBeforeFailure = unnamedCallCount();
				const failed = adapter.execute(compiled);
				await namedFailureReached;
				const mutation = client.query(sessionMutation);
				namedFailure.reject(initialError);

				await expect(failed).rejects.toBe(initialError);
				await expect(mutation).resolves.toMatchObject({ rowCount: null });
				expect(unnamedCallCount()).toBe(unnamedCallsBeforeFailure);

				await expect(adapter.execute(compiled)).resolves.toEqual([{ id: 7 }]);
				expect(unnamedCallCount()).toBe(unnamedCallsBeforeFailure + 1);
			},
		);

		it('does not replay a non-listed named-statement error', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = { code: '42P01', severity: 'ERROR' };
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});

			await (adapter as any).issueConnectionQuery(client, sql, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sql, [7], true),
			).rejects.toBe(error);
			expect(client.query).toHaveBeenCalledTimes(2);
			expect(client.query).toHaveBeenNthCalledWith(2, {
				name: derivePreparedStatementName(sql),
				text: sql,
				values: [7],
			});
		});

		it.each([
			{ label: 'open transaction', txStatus: 'T' },
			{ label: 'aborted transaction', txStatus: 'E' },
			{ label: 'absent transaction status', txStatus: undefined },
		])(
			'propagates a verified named-statement failure without replay for an owned pinned client with $label',
			async ({ txStatus }) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
					...(txStatus === undefined ? {} : { _txStatus: txStatus }),
				}) as unknown as PoolClient;
				const pool = Object.assign(createMockPool(), {
					connect: vi.fn<() => Promise<PoolClient>>().mockResolvedValue(client),
				});
				const sql = 'SELECT id FROM users WHERE id = $1';
				const error = {
					code: '0A000',
					severity: 'ERROR',
					routine: 'RevalidateCachedQuery',
				};
				vi.mocked(client.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error);
				const adapter = createPgAdapter(pool, { preparedStatements: true });
				const query = testQuery(sql, [7]);

				await expect(
					adapter.withPinnedConnection(async (pinned) => {
						await pinned.execute(query);
						await expect(pinned.execute(query)).rejects.toBe(error);
					}),
				).rejects.toBeInstanceOf(PgTransactionAbortedError);
				expect(client.query).toHaveBeenCalledTimes(2);
				expect(client.query).toHaveBeenNthCalledWith(
					1,
					positionalSubmission(sql, [7]),
				);
				expect(client.query).toHaveBeenNthCalledWith(2, {
					rowMode: 'array',
					name: derivePreparedStatementName(sql),
					text: sql,
					values: [7],
				});
			},
		);

		it('quarantines every admitted SQL after a verified client-wide statement loss', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
				_txStatus: 'I',
			}) as unknown as PoolClient;
			const sqlA = 'SELECT id FROM users WHERE id = $1';
			const sqlB = 'SELECT id FROM accounts WHERE id = $1';
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sqlA)}" does not exist`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValueOnce({ rows: [{ id: 8 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});

			await (adapter as any).issueConnectionQuery(client, sqlA, [7], true);
			await (adapter as any).issueConnectionQuery(client, sqlB, [8], true);
			await (adapter as any).issueConnectionQuery(client, sqlA, [7], true);
			await (adapter as any).issueConnectionQuery(client, sqlB, [8], true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sqlA, [7], true),
			).rejects.toBe(error);
			await expect(
				(adapter as any).issueConnectionQuery(client, sqlB, [8], true),
			).resolves.toMatchObject({ rows: [{ id: 8 }] });

			expect(client.query).toHaveBeenNthCalledWith(6, sqlB, [8]);
		});

		it('does not quarantine a pool query after a verified failure', async () => {
			const pool = createMockPool();
			const error = {
				code: '26000',
				severity: 'ERROR',
				routine: 'FetchPreparedStatement',
			};
			vi.mocked(pool.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValue({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(pool, {
				preparedStatements: true,
			});
			const sql = 'SELECT id FROM users WHERE id = $1';

			await (adapter as any).issueConnectionQuery(pool, sql, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(pool, sql, [7], true),
			).rejects.toBe(error);
			await (adapter as any).issueConnectionQuery(pool, sql, [7], true);

			expect(pool.query).toHaveBeenNthCalledWith(3, {
				name: expect.stringMatching(/^dbsp_ps_[0-9a-f]{32}$/),
				text: sql,
				values: [7],
			});
		});

		it.each([
			{
				label: 'missing routine',
				error: { code: '0A000', severity: 'ERROR' },
			},
			{
				label: 'wrong routine',
				error: {
					code: '26000',
					severity: 'ERROR',
					routine: 'RevalidateCachedQuery',
				},
			},
		])('keeps naming after a fabricated $label', async ({ error }) => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
			}) as unknown as PoolClient;
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValue({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});
			const sql = 'SELECT id FROM users WHERE id = $1';

			await (adapter as any).issueConnectionQuery(client, sql, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sql, [7], true),
			).rejects.toBe(error);
			await (adapter as any).issueConnectionQuery(client, sql, [7], true);

			expect(client.query).toHaveBeenNthCalledWith(3, {
				name: derivePreparedStatementName(sql),
				text: sql,
				values: [7],
			});
		});

		it.each([
			{ code: '0A000', routine: 'RevalidateCachedQuery' },
			{ code: '26000', routine: 'FetchPreparedStatement' },
			{ code: '42P05', routine: 'StorePreparedStatement' },
		])(
			'does not quarantine or downgrade a severity-free $code/$routine object',
			async (error) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
				}) as unknown as PoolClient;
				const sql = 'SELECT id FROM users WHERE id = $1';
				vi.mocked(client.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});

				await (adapter as any).issueConnectionQuery(client, sql, [7], true);
				await (adapter as any).issueConnectionQuery(client, sql, [7], true);
				await expect(
					(adapter as any).issueConnectionQuery(client, sql, [7], true),
				).rejects.toBe(error);
				await (adapter as any).issueConnectionQuery(client, sql, [7], true);

				expect(client.query).toHaveBeenNthCalledWith(4, {
					name: derivePreparedStatementName(sql),
					text: sql,
					values: [7],
				});
			},
		);

		it('quarantines a duplicate prepared statement name without retrying it', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
			}) as unknown as PoolClient;
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = {
				code: '42P05',
				severity: 'ERROR',
				routine: 'StorePreparedStatement',
				message: `prepared statement "${derivePreparedStatementName(sql)}" already exists`,
			};
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValue({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});

			await (adapter as any).issueConnectionQuery(client, sql, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sql, [7], true),
			).rejects.toBe(error);
			await (adapter as any).issueConnectionQuery(client, sql, [7], true);

			expect(client.query).toHaveBeenNthCalledWith(3, sql, [7]);
		});

		it('quarantines an exact-name driver-local collision without retrying it', async () => {
			const client = Object.assign(createMockPool(), {
				release: vi.fn(),
			}) as unknown as PoolClient;
			const sql = 'SELECT id FROM users WHERE id = $1';
			const error = new Error(
				`Prepared statements must be unique - '${derivePreparedStatementName(sql)}' was used for a different statement`,
			);
			vi.mocked(client.query)
				.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
				.mockRejectedValueOnce(error)
				.mockResolvedValue({ rows: [{ id: 7 }], rowCount: 1 } as any);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				preparedStatements: true,
			});

			await (adapter as any).issueConnectionQuery(client, sql, [7], true);
			await expect(
				(adapter as any).issueConnectionQuery(client, sql, [7], true),
			).rejects.toBe(error);
			await (adapter as any).issueConnectionQuery(client, sql, [7], true);

			expect(client.query).toHaveBeenNthCalledWith(3, sql, [7]);
		});

		it.each(['23505', '57014'])(
			'keeps naming admitted after a non-invalidation SQLSTATE %s',
			async (code) => {
				const client = Object.assign(createMockPool(), {
					release: vi.fn(),
				}) as unknown as PoolClient;
				const sql = 'SELECT id FROM users WHERE id = $1';
				const error = { code, severity: 'ERROR' };
				vi.mocked(client.query)
					.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 } as any)
					.mockRejectedValueOnce(error)
					.mockResolvedValue({ rows: [{ id: 7 }], rowCount: 1 } as any);
				const adapter = createPgAdapter(client, {
					borrowedClient: true,
					preparedStatements: true,
				});

				await (adapter as any).issueConnectionQuery(client, sql, [7], true);
				await expect(
					(adapter as any).issueConnectionQuery(client, sql, [7], true),
				).rejects.toBe(error);
				await expect(
					(adapter as any).issueConnectionQuery(client, sql, [7], true),
				).resolves.toMatchObject({ rows: [{ id: 7 }] });

				expect(client.query).toHaveBeenNthCalledWith(2, {
					name: expect.stringMatching(/^dbsp_ps_[0-9a-f]{32}$/),
					text: sql,
					values: [7],
				});
				expect(client.query).toHaveBeenNthCalledWith(3, {
					name: expect.stringMatching(/^dbsp_ps_[0-9a-f]{32}$/),
					text: sql,
					values: [7],
				});
			},
		);
	});

	describe('executeWithMeta', () => {
		it('should return transformed rows with mutation rowCount and command', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({
				rows: [{ id: 1, full_name: 'Alice' }],
				rowCount: 1,
				command: 'UPDATE',
			} as any);

			const adapter = createPgAdapter(pool, { dbCasing: 'snake_case' });
			const query = testQuery('UPDATE users SET full_name = $1 WHERE id = $2', [
				'Alice',
				1,
			]);

			const result = await adapter.executeWithMeta(query);

			expect(result).toEqual({
				rows: [{ id: 1, full_name: 'Alice' }],
				rowCount: 1,
				command: 'UPDATE',
				decodedJsonColumns: {},
			});
			expect(pool.query).toHaveBeenCalledWith(
				positionalSubmission(query.sql, query.parameters),
			);
		});

		it('should normalize null rowCount to zero', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({
				rows: [],
				rowCount: null,
				command: 'UPDATE',
			} as any);

			const adapter = createPgAdapter(pool);
			const result = await adapter.executeWithMeta(
				testQuery('UPDATE users SET active = false'),
			);

			expect(result).toEqual({
				rows: [],
				rowCount: 0,
				command: 'UPDATE',
				decodedJsonColumns: {},
			});
		});
	});

	describe('executeOne', () => {
		it('should return first result', async () => {
			const pool = createMockPool();
			const mockRows = [{ id: 1, name: 'Alice' }];
			vi.mocked(pool.query).mockResolvedValue({ rows: mockRows } as any);

			const adapter = createPgAdapter(pool);
			const query = testQuery('SELECT * FROM users LIMIT 1');

			const result = await adapter.executeOne(query);

			expect(result).toEqual(mockRows[0]);
		});

		it('should return null when no results', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({ rows: [] } as any);

			const adapter = createPgAdapter(pool);
			const query = testQuery('SELECT * FROM users WHERE id = $1', [999]);

			const result = await adapter.executeOne(query);

			expect(result).toBeNull();
		});
	});

	describe('executeOneOrThrow', () => {
		it('should return first result', async () => {
			const pool = createMockPool();
			const mockRows = [{ id: 1, name: 'Alice' }];
			vi.mocked(pool.query).mockResolvedValue({ rows: mockRows } as any);

			const adapter = createPgAdapter(pool);
			const query = testQuery('SELECT * FROM users LIMIT 1');

			const result = await adapter.executeOneOrThrow(query);

			expect(result).toEqual(mockRows[0]);
		});

		it('should throw when no results', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({ rows: [] } as any);

			const adapter = createPgAdapter(pool);
			const query = testQuery('SELECT * FROM users WHERE id = $1', [999]);

			await expect(adapter.executeOneOrThrow(query)).rejects.toThrow(
				'No results found',
			);
		});
	});

	describe('executeRaw', () => {
		it('should execute raw SQL', async () => {
			const pool = createMockPool();
			const mockRows = [{ count: 5 }];
			vi.mocked(pool.query).mockResolvedValue({ rows: mockRows } as any);

			const adapter = createPgAdapter(pool);
			const sql = 'SELECT COUNT(*) FROM users';

			const results = await adapter.executeRaw(sql);

			expect(results).toEqual(mockRows);
			expect(pool.query).toHaveBeenCalledWith(sql, []);
		});

		it('should execute raw SQL with parameters', async () => {
			const pool = createMockPool();
			const mockRows = [{ id: 1, name: 'Alice' }];
			vi.mocked(pool.query).mockResolvedValue({ rows: mockRows } as any);

			const adapter = createPgAdapter(pool);
			const sql = 'SELECT * FROM users WHERE id = $1';
			const params = [1];

			const results = await adapter.executeRaw(sql, params);

			expect(results).toEqual(mockRows);
			expect(pool.query).toHaveBeenCalledWith(sql, params);
		});

		it('never names raw SQL even when prepared statements are enabled', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({ rows: [{ id: 1 }] } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: true });
			const sql = 'SELECT id FROM users WHERE id = $1';

			await adapter.executeRaw(sql, [1]);
			await adapter.executeRaw(sql, [1]);

			expect(pool.query).toHaveBeenNthCalledWith(1, sql, [1]);
			expect(pool.query).toHaveBeenNthCalledWith(2, sql, [1]);
		});
	});

	describe('preparedStatements disabled', () => {
		it('requests positional rows for compiled queries and preserves raw and DDL arguments', async () => {
			const pool = createMockPool();
			vi.mocked(pool.query).mockResolvedValue({ rows: [], rowCount: 0 } as any);
			const adapter = createPgAdapter(pool, { preparedStatements: false });

			await adapter.execute(testQuery('SELECT $1', [1]));
			await adapter.executeRaw('SELECT $1', [1]);
			await adapter.executeDDL('CREATE TABLE disabled_path_test (id integer)');

			expect(pool.query).toHaveBeenNthCalledWith(
				1,
				positionalSubmission('SELECT $1', [1]),
			);
			expect(pool.query).toHaveBeenNthCalledWith(2, 'SELECT $1', [1]);
			expect(pool.query).toHaveBeenNthCalledWith(
				3,
				'CREATE TABLE disabled_path_test (id integer)',
			);
		});
	});

	describe('withSchema', () => {
		it('should create schema-scoped adapter', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			const scopedAdapter = adapter.withSchema('tenant_456');

			expect(scopedAdapter).toBeInstanceOf(PgAdapter);
			expect(scopedAdapter).not.toBe(adapter);
		});

		it('should validate schema name', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			// Invalid schema name with SQL injection attempt
			expect(() => adapter.withSchema('tenant"; DROP TABLE users--')).toThrow();
		});
	});

	describe('validateIdentifier', () => {
		it('should accept valid identifiers', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			expect(() => adapter.validateIdentifier('users', 'table')).not.toThrow();
			expect(() =>
				adapter.validateIdentifier('user_id', 'column'),
			).not.toThrow();
			expect(() =>
				adapter.validateIdentifier('tenant_123', 'schema'),
			).not.toThrow();
		});

		it('should reject invalid identifiers', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			// SQL injection attempts
			expect(() =>
				adapter.validateIdentifier('users; DROP TABLE users--', 'table'),
			).toThrow();
			expect(() =>
				adapter.validateIdentifier("users' OR 1=1--", 'table'),
			).toThrow();
		});
	});

	describe('createDump', () => {
		it('should create dump with plan and query', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			const plan: PlanReport = {
				rootTable: 'users',
				decisions: [],
			} as any;

			const query = testQuery('SELECT * FROM users');

			const dump = adapter.createDump(plan, query);

			expect(dump.plan).toBe(plan);
			expect(dump.sql).toBe(query.sql);
			expect(dump.params).toBe(query.parameters);
			expect(dump.meta).toBeDefined();
			expect(dump.meta?.compiledAt).toBeInstanceOf(Date);
		});

		it('should include schema in dump metadata', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, {
				schemaName: 'tenant_123',
			});

			const plan: PlanReport = {
				rootTable: 'users',
				decisions: [],
			} as any;

			const query = testQuery('SELECT * FROM users');

			const dump = adapter.createDump(plan, query);

			expect(dump.meta?.schema).toBe('tenant_123');
		});
	});

	describe('factory function', () => {
		it('should create adapter via factory', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			expect(adapter).toBeInstanceOf(PgAdapter);
		});

		it('should pass options to adapter', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool, {
				dbCasing: 'snake_case',
				schemaName: 'public',
			});

			expect(adapter.dbCasing).toBe('snake_case');
		});
	});

	describe('stubs (not yet implemented)', () => {
		it('compileInsertFrom generates INSERT ... SELECT', () => {
			const pool = createMockPool();
			const model = schema({
				users: { id: 'integer', name: 'text' },
				archivedUsers: { id: 'integer', name: 'text' },
			}).model;
			const adapter = createPgAdapter(pool, { model });

			const intent = {
				type: 'insert_from' as const,
				table: 'archivedUsers',
				source: 'users',
				columns: ['id', 'name'],
			};

			const compiled = adapter.compileInsertFrom(intent);

			expect(compiled.sql).toContain('INSERT INTO');
			expect(compiled.sql).toContain('SELECT');
		});

		it('stream returns async iterator', () => {
			const pool = createMockPool();
			const adapter = createPgAdapter(pool);

			const query = testQuery('SELECT * FROM users');

			const iterator = adapter.stream(query);

			// Should return an async iterator
			expect(typeof iterator[Symbol.asyncIterator]).toBe('function');
		});

		it('introspect should throw on compile-only adapter', async () => {
			const adapter = createPgCompileOnlyAdapter();

			await expect(adapter.introspect()).rejects.toThrow(
				'Cannot introspect: this PgAdapter was constructed without a connection',
			);
		});

		// generateDDL is now implemented - see ddl.test.ts for comprehensive tests
	});

	// =========================================================================
	// Compile-Only Mode (dry-run)
	// =========================================================================

	describe('compile-only mode', () => {
		it('should create adapter without pool via factory', () => {
			const adapter = new PgAdapter(undefined, {});

			expect(adapter).toBeInstanceOf(PgAdapter);
			expect(adapter.dbCasing).toBe('preserve');
			expect(adapter.capabilities.supportsStreaming).toBe(false);
		});

		it('should compile SELECT in compile-only mode', () => {
			const adapter = new PgAdapter(undefined, { model: mutationTestModel });
			const plan: PlanReport = nativePlan(
				{
					type: 'select',
					from: 'users',
					select: { type: 'fields', fields: ['id'] },
				},
				mutationTestModel,
				{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
			);

			const result = adapter.compile(plan);
			expect(result.sql).toContain('SELECT');
			expect(result.sql).toContain('users');
		});

		it('should throw on execute in compile-only mode', async () => {
			const adapter = new PgAdapter(undefined, {});
			await expect(adapter.execute(testQuery('SELECT 1'))).rejects.toThrow(
				'constructed without a connection',
			);
		});

		it('should throw on stream in compile-only mode', async () => {
			const adapter = new PgAdapter(undefined, {});
			const iter = adapter.stream(testQuery('SELECT 1'));
			await expect(iter.next()).rejects.toThrow(
				'constructed without a connection',
			);
		});

		it('should throw on transaction in compile-only mode', async () => {
			const adapter = new PgAdapter(undefined, {});
			await expect(adapter.transaction(async () => {})).rejects.toThrow(
				'constructed without a connection',
			);
		});

		it('should throw on executeRaw in compile-only mode', async () => {
			const adapter = new PgAdapter(undefined, {});
			await expect(adapter.executeRaw('SELECT 1')).rejects.toThrow(
				'constructed without a connection',
			);
		});

		it('should create schema-scoped compile-only adapter via withSchema', async () => {
			const adapter = new PgAdapter(undefined, {});
			const scoped = adapter.withSchema('tenant_1');

			expect(scoped).toBeInstanceOf(PgAdapter);
			// Scoped adapter should also be in compile-only mode
			await expect(scoped.execute(testQuery('SELECT 1'))).rejects.toThrow(
				'constructed without a connection',
			);
		});

		it('keys the captured compiler scope by the effective schema', () => {
			const model = cacheSchema.model;
			const adapter = createPgCompileOnlyAdapter({ model });
			const compiler = adapter.captureCompiler((source) => source);
			expect(compiler?.scope({ model })).toBe('');
			expect(compiler?.scope({ model, schemaName: 'tenant_1' })).toBe(
				'tenant_1',
			);

			const scoped = adapter.withSchema('tenant_2') as PgAdapter;
			const scopedCompiler = scoped.captureCompiler((source) => source);
			expect(scopedCompiler?.scope({ model })).toBe('tenant_2');
			expect(scopedCompiler?.scope({ model, schemaName: 'tenant_3' })).toBe(
				'tenant_3',
			);
		});

		it('should generate DDL in compile-only mode', () => {
			const schema = {
				tables: new Map([
					[
						'users',
						{
							name: 'users',
							columns: [
								{ name: 'id', type: 'integer', nullable: false },
								{ name: 'name', type: 'string', nullable: false },
							],
							primaryKey: 'id',
							foreignKeys: [],
							indexes: [],
						},
					],
				]),
				relations: new Map(),
			} as any;

			const adapter = new PgAdapter(undefined, {});
			const ddl = adapter.generateDDL(
				createPgPhysicalModel({
					mode: 'logical',
					model: schema,
					schema: 'public',
				}),
			);
			expect(ddl.length).toBeGreaterThan(0);
			expect(ddl[0]).toContain('CREATE TABLE');
		});

		it('should createDump in compile-only mode', () => {
			const adapter = new PgAdapter(undefined, { model: mutationTestModel });
			const plan: PlanReport = nativePlan(
				{
					type: 'select',
					from: 'users',
					select: { type: 'fields', fields: ['id'] },
				},
				mutationTestModel,
				{ dialectCapabilities: POSTGRESQL_CAPABILITIES },
			);
			const query = adapter.compile(plan);
			const dump = adapter.createDump(plan, query);

			expect(dump.sql).toContain('SELECT');
			expect(dump.params).toBeDefined();
		});
	});

	// ========================================================================
	// Column propagation from selectRelationColumn → includeStrategy
	// ========================================================================

	describe('column propagation to include strategy', () => {
		const propagationModel = schema({
			customers: { id: 'integer' },
			orders: {
				customer_id: ref('customers', { inverse: 'orders' }),
				id: 'integer',
				name: 'text',
				total: 'integer',
				anything: 'text',
			},
			symbols: {
				id: 'integer',
				name: 'text',
				file_id: ref('files', { as: 'file' }),
			},
			files: { id: 'integer', path: 'text' },
		}).model;
		/**
		 * Build a PlanReport that triggers:
		 * 1. intentToDecisions → selectRelationColumn decisions
		 * 2. extractAllIncludeDecisions → includeStrategy decisions
		 * 3. Deduplication merges column info before compiling
		 */
		function buildPlanWithRelationColumns(
			rootTable: string,
			selectExprs: unknown[],
			includes: readonly { relation: string; join?: 'left' }[],
		): PlanReport {
			return nativePlan(
				{
					type: 'select',
					from: rootTable,
					select: {
						type: 'expressions',
						columns: selectExprs as Extract<
							NonNullable<import('@dbsp/types').QueryIntent['select']>,
							{ type: 'expressions' }
						>['columns'],
					},
					include: includes,
				},
				propagationModel,
				{
					defaultIncludeStrategy: 'lateral',
					dialectCapabilities: POSTGRESQL_CAPABILITIES,
				},
			);
		}

		function lateralInclude(relation: string) {
			return { relation };
		}

		it('propagates specific columns from selectRelationColumn to lateral include', () => {
			const adapter = new PgAdapter(undefined, { model: propagationModel });
			const plan = buildPlanWithRelationColumns(
				'customers',
				[
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'orders',
						column: 'name',
					},
				],
				[lateralInclude('orders')],
			);

			const compiled = adapter.compile(plan);
			// Should have specific column, not star
			expect(compiled.sql).toContain('orders_lat_0.name');
			expect(compiled.sql).not.toContain('orders_lat_0.*');
		});

		it('propagates multiple columns for same relation', () => {
			const adapter = new PgAdapter(undefined, { model: propagationModel });
			const plan = buildPlanWithRelationColumns(
				'customers',
				[
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'orders',
						column: 'name',
					},
					{
						kind: 'relationColumn',
						relation: 'orders',
						column: 'total',
					},
				],
				[lateralInclude('orders')],
			);

			const compiled = adapter.compile(plan);
			expect(compiled.sql).toContain('orders_lat_0.name');
			expect(compiled.sql).toContain('orders_lat_0.total');
			expect(compiled.sql).not.toContain('orders_lat_0.*');
		});

		it('refuses a relation-column read compiled without a model', () => {
			const adapter = new PgAdapter(undefined, {});
			const plan = buildPlanWithRelationColumns(
				'customers',
				[
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'orders',
						column: '*',
					},
				],
				[lateralInclude('orders')],
			);

			expect(() => adapter.compile(plan)).toThrow(
				new Error(
					'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
				),
			);
		});

		it('validates columns against model schema', () => {
			const model = schema({
				customers: { id: 'integer' },
				orders: {
					customer_id: ref('customers', { inverse: 'orders' }),
					id: 'integer',
					name: 'string',
					total: 'decimal',
				},
			}).model;

			const adapter = new PgAdapter(undefined, { model: propagationModel });
			const plan = buildPlanWithRelationColumns(
				'customers',
				[
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'orders',
						column: 'nonexistent',
					},
				],
				[lateralInclude('orders')],
			);

			expect(() => adapter.compile(plan, { model } as any)).toThrow(
				/Unknown column.*'nonexistent'.*relation 'orders'.*table 'orders'/,
			);
		});

		it('refuses a relation-column read without a model before its read conversions', () => {
			const adapter = new PgAdapter(undefined, {});
			const plan = buildPlanWithRelationColumns(
				'customers',
				[
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'orders',
						column: 'anything',
					},
				],
				[lateralInclude('orders')],
			);

			expect(() => adapter.compile(plan)).toThrow(
				new Error(
					'PgAdapter compilation requires a ModelIR; pass { model } to the adapter or to the compile options.',
				),
			);
		});

		it('propagates relation columns with a complete model', () => {
			const model = schema({
				customers: { id: 'integer' },
				orders: {
					customer_id: ref('customers', { inverse: 'orders' }),
					id: 'integer',
					anything: 'string',
				},
			}).model;

			const adapter = new PgAdapter(undefined, { model: propagationModel });
			const plan = buildPlanWithRelationColumns(
				'customers',
				[
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'orders',
						column: 'anything',
					},
				],
				[lateralInclude('orders')],
			);

			// The complete fixture still exercises relation-column propagation.
			const compiled = adapter.compile(plan, { model } as any);
			expect(compiled.sql).toContain('orders_lat_0.anything');
		});

		// ── RELATION-COL-RESULT fix ──────────────────────────────────────────
		// relationColumn('file', 'path', 'file_path') with join strategy must
		// produce `"file"."path" AS "file_path"` in the SELECT list.
		// Before the fix, the alias was dropped and "file.path" (pg notation)
		// was used instead, making the result column unreachable.

		function joinInclude(relation: string) {
			return { relation, join: 'left' as const };
		}

		it('propagates user-supplied alias for join include (RELATION-COL-RESULT)', () => {
			const adapter = new PgAdapter(undefined, { model: propagationModel });
			const plan = buildPlanWithRelationColumns(
				'symbols',
				[
					{ kind: 'column', column: 'id' },
					{ kind: 'column', column: 'name' },
					{
						kind: 'relationColumn',
						relation: 'file',
						column: 'path',
						as: 'file_path',
					},
				],
				[joinInclude('file')],
			);

			const compiled = adapter.compile(plan);
			// SQL must contain the user-supplied alias file_path (user alias),
			// not the default "file.path" alias (convention fallback).
			// We check for " file_path" (with space) to avoid false positives on "file_path_extra".
			expect(compiled.sql).toMatch(/\bfile_path\b/);
			expect(compiled.sql).not.toMatch(/AS\s+"?file\.path"?/);
		});

		it('falls back to relation.column alias when no alias provided (join)', () => {
			const adapter = new PgAdapter(undefined, { model: propagationModel });
			const plan = buildPlanWithRelationColumns(
				'symbols',
				[
					{ kind: 'column', column: 'id' },
					{
						kind: 'relationColumn',
						relation: 'file',
						column: 'path',
						// No `as` — fall back to "file.path" convention
					},
				],
				[joinInclude('file')],
			);

			const compiled = adapter.compile(plan);
			expect(compiled.sql).toContain('"file.path"');
		});
	});
});
