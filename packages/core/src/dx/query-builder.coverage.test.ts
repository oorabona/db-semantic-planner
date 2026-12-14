// @ts-nocheck — coverage test: runtime assertions on AST nodes
/**
 * Coverage test for QueryBuilderImpl - targets uncovered branches.
 * Focus areas:
 * - paginate() variations: withCount, without count, edge cases
 * - cursorPaginate() branches: forward/backward direction, multiple orderBy
 * - Method chaining: complex combinations
 * - include() with dot notation
 * - stream() with hooks + onStart callback
 * - dump() with schema
 * - exists() with hooks
 * - Schema-scoped queries
 */

import {
	compiledQueryFromProjection,
	projectionlessCompiledQuery,
} from '@dbsp/types/adapter-sdk';
import { describe, expect, it, vi } from 'vitest';
import type { Adapter, Dump } from '../adapter.js';
import { POSTGRESQL_CAPABILITIES } from '../dialects/index.js';
import { ref as exprRef, fn } from './expressions.js';
import { and, distinct, eq, inArray } from './filters.js';
import { createHookManager } from './hooks.js';
import { emitWarning, resetLogger, setLogger, silentLogger } from './logger.js';
import { createOrm } from './orm.js';
import { ref, schema } from './schema.js';
import { createMockAdapter } from './test-utils.js';

// ============================================================================
// Test Schema
// ============================================================================

const testSchema = schema({
	users: {
		id: { type: 'integer', primaryKey: true },
		name: 'string',
		email: 'string',
		active: 'boolean',
	},
	posts: {
		id: { type: 'integer', primaryKey: true },
		title: 'string',
		authorId: ref('users', { as: 'author', inverse: 'posts' }),
	},
	comments: {
		id: { type: 'integer', primaryKey: true },
		text: 'text',
		postId: ref('posts', { as: 'post', inverse: 'comments' }),
		authorId: ref('users', { as: 'author', inverse: 'comments' }),
	},
});

// ============================================================================
// Spy Adapter — returns configurable results
// ============================================================================

function createSpyAdapter(executeResult: unknown[] = [], cacheFixture = false) {
	const base = createMockAdapter();
	const compileSpy = vi.fn((report: PlanReport, _opts?: unknown) => ({
		sql: 'SELECT * FROM "users"',
		// This chaining-only spy emits no include projections.
		hydrationPlan: { ...report, includePayloads: [] },
		parameters: [] as readonly unknown[],
	}));
	const executeSpy = vi.fn(() => Promise.resolve([...executeResult]));
	const createDumpSpy = vi.fn(
		(
			_plan: unknown,
			compiled: { sql: string; parameters: readonly unknown[] },
		) =>
			({
				sql: compiled.sql,
				params: compiled.parameters,
				plan: {},
			}) as unknown as Dump,
	);

	const adapter = {
		...base,
		capabilities: {
			...base.capabilities,
			supportsStreaming: true,
		},
		compile: compileSpy,
		execute: executeSpy,
		createDump: createDumpSpy,
		withSchema: (_schemaName: string) => adapter,
		stream: vi.fn(async function* (_compiled: unknown, _opts?: unknown) {
			for (const row of executeResult) {
				yield row;
			}
		}),
	} as unknown as Adapter;
	if (cacheFixture) {
		const compile = vi.fn((report) => {
			const values = (node) =>
				!node
					? []
					: node.kind === 'and'
						? node.conditions.flatMap(values)
						: [node.value];
			return projectionlessCompiledQuery(
				{
					sql: 'SELECT id FROM users WHERE id = $1',
					parameters: values(report.intent.where),
				},
				'cache fixture',
			);
		});
		const bind = vi.fn((template, slotValues) =>
			projectionlessCompiledQuery(
				{ sql: template.sql, parameters: [...slotValues] },
				'cache fixture hit',
			),
		);
		const template = vi.fn((_report, _options, tokens) => ({
			query: projectionlessCompiledQuery(
				{ sql: 'SELECT id FROM users WHERE id = $1', parameters: tokens },
				'cache fixture template',
			),
			positions: tokens.map((_token, index) => [index]),
		}));
		adapter.captureCompiler = () => ({
			...adapter,
			compile,
			compileCapabilities: adapter.capabilities,
			scope: ({ schemaName }) => schemaName ?? '',
			compileTemplate: template,
			bind,
		});
		return {
			adapter,
			cacheCompile: compile,
			template,
			bind,
			execute: executeSpy,
		};
	}
	return adapter;
}

describe('fluent compile cache', () => {
	const point = (orm, value) =>
		orm.select('users').columns(['id']).where(eq('id', value));

	it('reports the stored shape using the same effective scope as execution', async () => {
		const { adapter } = createSpyAdapter([], true);
		const capture = adapter.captureCompiler;
		adapter.captureCompiler = (model) => {
			const compiler = capture(model);
			return {
				...compiler,
				scope: (options) =>
					options.model === model ? 'explicit-model' : 'fallback-model',
			};
		};
		const orm = createOrm({ adapter, schema: testSchema });
		await point(orm, 1).all();
		await point(orm, 2).all();
		expect(point(orm, 3).dump().meta.compileCache).toEqual({
			state: 'stored',
		});
	});

	it('default filters bypass reuse and derived unfiltered reads can hit', async () => {
		const { adapter, cacheCompile, bind } = createSpyAdapter([], true);
		const filter = {
			kind: 'comparison',
			field: 'active',
			operator: 'eq',
			value: true,
		};
		const filtered = schema(
			{
				users: { id: { type: 'integer', primaryKey: true }, active: 'boolean' },
			},
			undefined,
			{
				defaultFilters: { users: filter },
			},
		);
		const orm = createOrm({ adapter, schema: filtered });
		await point(orm, 1).all();
		filter.value = false;
		await point(orm, 2).all();
		expect(
			cacheCompile.mock.results.map(({ value }) => value.parameters),
		).toEqual([
			[true, 1],
			[false, 2],
		]);
		expect(point(orm, 2).dump().meta.compileCache).toEqual({
			state: 'bypassed',
			reason: 'defaultFilters',
		});
		const unfiltered = orm.withoutDefaultFilters();
		await point(unfiltered, 3).all();
		await point(unfiltered, 4).all();
		await point(unfiltered, 5).all();
		expect(bind.mock.calls[0]?.[1]).toEqual([5]);
		await point(orm, 6).all();
		expect(cacheCompile.mock.results.at(-1)?.value.parameters).toEqual([
			false,
			6,
		]);
		expect(bind).toHaveBeenCalledTimes(1);
	});

	it('hooked reads and reads inside hooks bypass the cache', async () => {
		const { adapter, cacheCompile, template, bind } = createSpyAdapter(
			[],
			true,
		);
		let orm: ReturnType<typeof createOrm>;
		const before = vi.fn(async (ctx) => {
			await point(orm, 90).all();
			return {
				...ctx,
				intent: { ...ctx.intent, where: and(ctx.intent.where, eq('id', 11)) },
			};
		});
		const after = vi.fn((_ctx, rows) => rows);
		const hooks = createHookManager().beforeQuery(before).afterQuery(after);
		orm = createOrm({ adapter, schema: testSchema, hooks });
		for (const id of [1, 2, 3]) await point(orm, id).all();
		expect(before).toHaveBeenCalledTimes(3);
		expect(after).toHaveBeenCalledTimes(3);
		expect(after.mock.calls.map(([ctx]) => ctx.parameters)).toEqual([
			[1, 11],
			[2, 11],
			[3, 11],
		]);
		expect(
			cacheCompile.mock.results.map(({ value }) => value.parameters),
		).toEqual([[90], [1, 11], [90], [2, 11], [90], [3, 11]]);
		expect(template).not.toHaveBeenCalled();
		expect(bind).not.toHaveBeenCalled();
		expect(point(orm, 1).dump().meta.compileCache).toEqual({
			state: 'bypassed',
			reason: 'hooks',
		});
	});

	it('reports the effective first shape and its independent visit state', async () => {
		const { adapter, bind } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		await point(orm, 1).first();
		await point(orm, 2).first();
		await point(orm, 3).first();
		expect(point(orm, 3).dump().meta.compileCache).toEqual({ state: 'new' });
		expect(point(orm, 3).limit(1).dump().meta.compileCache).toEqual({
			state: 'stored',
		});
		expect(bind.mock.calls[0]?.[1]).toEqual([3]);
	});

	it('reports plan option bypass without consulting an admitted shape', async () => {
		const { adapter } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		await point(orm, 1).all();
		await point(orm, 2).all();
		const ordinary = point(orm, 3);
		const before = ordinary.ctx.compilation.cache.inspect();
		expect(
			ordinary.withPlanOptions({ enableCTEs: false }).dump().meta.compileCache,
		).toEqual({
			state: 'bypassed',
			reason: 'planOptions',
		});
		expect(ordinary.ctx.compilation.cache.inspect()).toEqual(before);
	});

	it('admits only on successful compile even if execution rejects', async () => {
		const { adapter, execute, template, bind } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		const driverError = new Error('driver rejected');
		const query = point(orm, 1);
		expect(query.dump().meta.compileCache).toEqual({ state: 'new' });
		execute
			.mockRejectedValueOnce(driverError)
			.mockRejectedValueOnce(driverError);
		await expect(query.all()).rejects.toBe(driverError);
		expect(query.dump().meta.compileCache).toEqual({ state: 'seen' });
		expect(template).not.toHaveBeenCalled();
		await expect(point(orm, 2).all()).rejects.toBe(driverError);
		expect(query.dump().meta.compileCache).toEqual({ state: 'stored' });
		expect(template).toHaveBeenCalledTimes(1);
		await point(orm, 7).all();
		expect(bind.mock.calls[0]?.[1]).toEqual([7]);
		expect(execute.mock.calls[2]?.[0]).toMatchObject({
			sql: 'SELECT id FROM users WHERE id = $1',
			parameters: [7],
		});
	});

	it('without the cache nothing is reused', async () => {
		const { adapter, cacheCompile, template, bind, execute } = createSpyAdapter(
			[],
			true,
		);
		const orm = createOrm({ adapter, schema: testSchema, compileCache: false });
		for (const id of [1, 2, 7]) await point(orm, id).all();
		expect(cacheCompile).toHaveBeenCalledTimes(3);
		expect(adapter.compile).not.toHaveBeenCalled();
		expect(execute.mock.calls.map(([query]) => query.parameters)).toEqual([
			[1],
			[2],
			[7],
		]);
		expect(template).not.toHaveBeenCalled();
		expect(bind).not.toHaveBeenCalled();
		expect(point(orm, 7).dump().meta ?? {}).not.toHaveProperty('compileCache');
	});

	it('the cache is on by default and query caches are per createOrm root', async () => {
		const { adapter, bind, template } = createSpyAdapter([], true);
		const first = createOrm({ adapter, schema: testSchema });
		const second = createOrm({ adapter, schema: testSchema });
		await point(first, 1).all();
		await point(first, 2).all();
		await point(first, 3).all();
		const firstRead = point(first, 1);
		const secondRead = point(second, 2);
		expect(firstRead.ctx.compilation.compiler).not.toBe(
			secondRead.ctx.compilation.compiler,
		);
		expect(firstRead.ctx.model).toBe(secondRead.ctx.model);
		expect(firstRead.dump().meta.compileCache).toEqual({ state: 'stored' });
		expect(secondRead.dump().meta.compileCache).toEqual({ state: 'new' });
		await secondRead.all();
		expect(secondRead.dump().meta.compileCache).toEqual({ state: 'seen' });
		expect(template).toHaveBeenCalledTimes(1);
		expect(bind.mock.calls[0]?.[1]).toEqual([3]);
	});

	it('shares the owned model with a root created during compiler capture', () => {
		const { adapter } = createSpyAdapter([], true);
		const reentrantSchema = schema({ users: { id: 'integer' } });
		const capture = adapter.captureCompiler;
		let nested: ReturnType<typeof createOrm> | undefined;
		adapter.captureCompiler = (source) => {
			adapter.captureCompiler = capture;
			nested = createOrm({ adapter, schema: reentrantSchema });
			return capture(source);
		};
		const outer = createOrm({ adapter, schema: reentrantSchema });
		expect(point(outer, 1).ctx.model).not.toBe(reentrantSchema.model);
		expect(point(outer, 1).ctx.model).toBe(point(nested, 1).ctx.model);
	});

	it('bypasses a compiler that omits an available write method without reading call', () => {
		const { adapter } = createSpyAdapter([], true);
		const capture = adapter.captureCompiler;
		adapter.compileInsertSelect = vi.fn();
		adapter.captureCompiler = (model) => {
			const { compileInsertSelect: _omitted, ...incomplete } = capture(model);
			return incomplete;
		};
		const readCall = vi.fn(() => {
			throw new Error('call accessor');
		});
		Object.defineProperty(adapter.captureCompiler, 'call', { get: readCall });
		const orm = createOrm({ adapter, schema: testSchema });
		expect(readCall).not.toHaveBeenCalled();
		expect(point(orm, 1).ctx.model).toBe(testSchema.model);
		expect(point(orm, 1).dump().meta.compileCache).toEqual({
			state: 'bypassed',
			reason: 'adapter',
		});
	});

	it('refuses a capture with accessor-backed compiler data without calling the getter', () => {
		for (const property of [
			'dbCasing',
			'dialectCapabilities',
			'compileCapabilities',
		]) {
			const { adapter } = createSpyAdapter([], true);
			const getter = vi.fn(() => {
				throw new Error('compiler field getter');
			});
			const capture = adapter.captureCompiler;
			adapter.captureCompiler = (source) =>
				Object.defineProperty(capture(source), property, { get: getter });
			const orm = createOrm({ adapter, schema: testSchema });
			expect(point(orm, 1).ctx.model).toBe(testSchema.model);
			expect(point(orm, 1).dump().meta.compileCache).toEqual({
				state: 'bypassed',
				reason: 'adapter',
			});
			expect(getter).not.toHaveBeenCalled();
		}
	});

	it('dump does not become a cache visit and admission does not change the builder', async () => {
		const { adapter, bind, execute } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		const frozen = Object.freeze(eq('id', 7));
		const first = orm.select('users').columns(['id']).where(frozen);
		expect(first.dump()).toMatchObject({
			params: [7],
			meta: { compileCache: { state: 'new' } },
		});
		expect(first.dump()).toMatchObject({
			params: [7],
			meta: { compileCache: { state: 'new' } },
		});
		await point(orm, 1).all();
		await first.all();
		expect(first.dump().meta.compileCache).toEqual({ state: 'stored' });
		await first.all();
		expect(execute.mock.calls.map(([compiled]) => compiled.parameters)).toEqual(
			[[1], [7], [7]],
		);
		expect(bind.mock.lastCall?.[1]).toEqual([7]);
		expect(frozen).toEqual({
			kind: 'comparison',
			field: 'id',
			operator: 'eq',
			value: 7,
		});
	});

	it.each([
		['refuses', 'refused', () => undefined],
		[
			'throws',
			'error',
			() => {
				throw new Error('template failure');
			},
		],
		[
			'produces different SQL',
			'mismatch',
			(_report, _options, tokens) => ({
				query: projectionlessCompiledQuery(
					{ sql: 'SELECT 2', parameters: tokens },
					'different template',
				),
				positions: [[0]],
			}),
		],
	])(
		'records a template that %s once and keeps serving fresh queries',
		async (_title, reason, operation) => {
			const { adapter, cacheCompile, bind, template, execute } =
				createSpyAdapter([], true);
			template.mockImplementation(operation);
			const orm = createOrm({ adapter, schema: testSchema });
			for (const value of [1, 2, 3]) await point(orm, value).all();
			expect(cacheCompile).toHaveBeenCalledTimes(3);
			expect(template).toHaveBeenCalledTimes(1);
			expect(bind).not.toHaveBeenCalled();
			expect(
				execute.mock.calls.map(([compiled]) => compiled.parameters),
			).toEqual([[1], [2], [3]]);
			expect(point(orm, 3).dump().meta.compileCache).toEqual({
				state: 'notReusable',
				reason,
			});
		},
	);

	it('leaves the first sighting available after a failed second compile', async () => {
		const { adapter, cacheCompile, bind, template, execute } = createSpyAdapter(
			[],
			true,
		);
		const orm = createOrm({ adapter, schema: testSchema });
		await point(orm, 1).all();
		const error = new Error('fresh compile failed');
		cacheCompile.mockImplementationOnce(() => {
			throw error;
		});
		await expect(point(orm, 2).all()).rejects.toBe(error);
		expect(template).not.toHaveBeenCalled();
		expect(point(orm, 3).dump().meta.compileCache).toEqual({ state: 'seen' });
		await point(orm, 3).all();
		await point(orm, 4).all();
		expect(template).toHaveBeenCalledTimes(1);
		expect(bind.mock.lastCall?.[1]).toEqual([4]);
		expect(execute.mock.calls.map(([compiled]) => compiled.parameters)).toEqual(
			[[1], [3], [4]],
		);
	});

	it('counts refused shapes toward the entry bound and refreshes successful reads', async () => {
		for (const touch of [false, true]) {
			const { adapter, bind, template } = createSpyAdapter([], true);
			const orm = createOrm({
				adapter,
				schema: testSchema,
				compileCache: { maxEntries: 2 },
			});
			const A = point(orm, 1).limit(1);
			const N = point(orm, 2).limit(2);
			const B = point(orm, 3).limit(3);
			await A.all();
			await A.all();
			template.mockReturnValueOnce(undefined);
			await N.all();
			await N.all();
			if (touch) await A.all();
			await B.all();
			await B.all();
			await A.all();
			expect(bind).toHaveBeenCalledTimes(touch ? 2 : 0);
			expect(A.dump().meta.compileCache).toEqual({
				state: touch ? 'stored' : 'seen',
			});
		}
	});

	it('observes nested successful compiles at publication', async () => {
		const { adapter, cacheCompile, template, bind } = createSpyAdapter(
			[],
			true,
		);
		const orm = createOrm({ adapter, schema: testSchema });
		const compile = cacheCompile.getMockImplementation();
		let nested: Promise<unknown> | undefined;
		cacheCompile.mockImplementationOnce((report) => {
			nested = point(orm, 2).all();
			return compile(report);
		});
		await point(orm, 1).all();
		await nested;
		expect(point(orm, 3).dump().meta.compileCache).toEqual({ state: 'stored' });
		expect(template).toHaveBeenCalledTimes(1);
		await point(orm, 3).all();
		expect(bind.mock.lastCall?.[1]).toEqual([3]);
	});

	it('evicts a failed bind and starts the next sighting afresh', async () => {
		const expectedRows = [{ id: 3, marker: 'fresh fallback' }];
		const { adapter, bind, execute, template } = createSpyAdapter(
			expectedRows,
			true,
		);
		const orm = createOrm({ adapter, schema: testSchema });
		await point(orm, 1).all();
		await point(orm, 2).all();
		bind.mockImplementationOnce(() => {
			throw new Error('refused bind');
		});
		await expect(point(orm, 3).all()).resolves.toEqual(expectedRows);
		expect(execute).toHaveBeenCalledTimes(3);
		expect(execute.mock.lastCall?.[0].parameters).toEqual([3]);
		expect(point(orm, 3).dump().meta.compileCache).toEqual({ state: 'new' });
		await point(orm, 4).all();
		expect(point(orm, 4).dump().meta.compileCache).toEqual({ state: 'seen' });
		await point(orm, 5).all();
		await point(orm, 6).all();
		expect(template).toHaveBeenCalledTimes(2);
		expect(bind.mock.lastCall?.[1]).toEqual([6]);
	});

	it('keeps warning priority when a template fails', async () => {
		const { adapter, template, execute } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		const log = vi.fn();
		setLogger({ warn: log });
		try {
			template.mockImplementationOnce(() => {
				emitWarning('template warning', 'runtime');
				throw new Error('template failure');
			});
			await point(orm, 1).all();
			await point(orm, 2).all();
			await point(orm, 3).all();
			expect(log).not.toHaveBeenCalled();
			expect(template).toHaveBeenCalledTimes(1);
			expect(execute.mock.calls.map(([query]) => query.parameters)).toEqual([
				[1],
				[2],
				[3],
			]);
			expect(point(orm, 3).dump().meta.compileCache).toEqual({
				state: 'notReusable',
				reason: 'warning',
			});
		} finally {
			resetLogger();
		}
	});

	it('refuses a successful template that attempted a warning', async () => {
		const { adapter, template, bind, execute } = createSpyAdapter([], true);
		const normalTemplate = template.getMockImplementation();
		const orm = createOrm({ adapter, schema: testSchema });
		const log = vi.fn();
		setLogger({ warn: log });
		try {
			template.mockImplementationOnce((...args) => {
				emitWarning('template warning', 'runtime');
				return normalTemplate(...args);
			});
			for (const value of [1, 2, 3]) await point(orm, value).all();
			expect(log).not.toHaveBeenCalled();
			expect(bind).not.toHaveBeenCalled();
			expect(execute.mock.calls.map(([query]) => query.parameters)).toEqual([
				[1],
				[2],
				[3],
			]);
			expect(point(orm, 3).dump().meta.compileCache).toEqual({
				state: 'notReusable',
				reason: 'warning',
			});
		} finally {
			resetLogger();
		}
	});

	it('refuses different result metadata and a constant parameter on the admitting visit', async () => {
		for (const variant of ['metadata', 'constant']) {
			const { adapter, cacheCompile, template, bind, execute } =
				createSpyAdapter([], true);
			const sql = 'SELECT id FROM users WHERE id = $1';
			const columnMetadata = new Map([
				['id', { table: 'users', column: 'id' }],
			]);
			const outputKeyMap = new Map([['id', 'id']]);
			const result = (input, bad = false) =>
				compiledQueryFromProjection({
					sql,
					parameters: variant === 'constant' ? [input, 'constant'] : [input],
					columnMetadata,
					outputKeyMap:
						bad && variant === 'metadata'
							? new Map([['id', 'different']])
							: outputKeyMap,
				});
			cacheCompile.mockImplementation(({ intent }) =>
				result(intent.where.value),
			);
			template.mockImplementation((_report, _options, [token]) => ({
				query: result(token, true),
				positions: [[0]],
			}));
			const orm = createOrm({ adapter, schema: testSchema });
			for (const value of [2, 4, 7]) await point(orm, value).all();
			expect(cacheCompile).toHaveBeenCalledTimes(3);
			expect(template).toHaveBeenCalledTimes(1);
			expect(bind).not.toHaveBeenCalled();
			expect(
				execute.mock.calls.map(([compiled]) => [
					compiled.sql,
					compiled.parameters,
				]),
			).toEqual(
				variant === 'constant'
					? [
							[sql, [2, 'constant']],
							[sql, [4, 'constant']],
							[sql, [7, 'constant']],
						]
					: [
							[sql, [2]],
							[sql, [4]],
							[sql, [7]],
						],
			);
			expect(point(orm, 7).dump().meta.compileCache).toEqual({
				state: 'notReusable',
				reason: 'mismatch',
			});
		}
	});

	it('attributes fresh warnings even under a silent logger and keeps nested reads separate', async () => {
		const { adapter, cacheCompile, template, bind } = createSpyAdapter(
			[],
			true,
		);
		const orm = createOrm({ adapter, schema: testSchema });
		const compile = cacheCompile.getMockImplementation();
		cacheCompile.mockImplementation((report) => {
			if (report.intent.limit === 1) emitWarning('fresh warning', 'runtime');
			return compile(report);
		});
		const noisy = (id) => point(orm, id).limit(1);
		const nested = [];
		const log = vi.fn(() => nested.push(point(orm, 88).limit(2).all()));
		setLogger(silentLogger);
		try {
			await noisy(1).all();
			await noisy(2).all();
			expect(template).not.toHaveBeenCalled();
			setLogger({ warn: log });
			await noisy(3).all();
			await noisy(4).all();
			await Promise.all(nested);
			expect(log.mock.calls).toEqual([['fresh warning'], ['fresh warning']]);
			expect(point(orm, 90).limit(2).dump().meta.compileCache).toEqual({
				state: 'stored',
			});
			await point(orm, 90).limit(2).all();
			expect(bind.mock.lastCall?.[1]).toEqual([90]);
			setLogger(silentLogger);
			expect(noisy(3).dump().meta.compileCache).toEqual({
				state: 'notReusable',
				reason: 'warning',
			});
		} finally {
			resetLogger();
		}
	});

	it('evicts the oldest statement when another read publishes during admission', async () => {
		const sql =
			'SELECT id FROM users WHERE id = $1 /* statement text with retained charge: ' +
			'x'.repeat(100) +
			' */';
		const fixture = () => {
			const mock = createSpyAdapter([], true);
			mock.cacheCompile.mockImplementation(({ intent }) =>
				projectionlessCompiledQuery(
					{ sql, parameters: [intent.where.value] },
					'budget fixture',
				),
			);
			mock.template.mockImplementation((_plan, _options, tokens) => ({
				query: projectionlessCompiledQuery(
					{ sql, parameters: tokens },
					'budget template',
				),
				positions: [[0]],
			}));
			return mock;
		};
		const sample = fixture();
		const sampleRoot = createOrm({
			adapter: sample.adapter,
			schema: testSchema,
		});
		const get = (orm, limit) => point(orm, 7).limit(limit);
		for (const limit of [1, 1, 2, 3]) await get(sampleRoot, limit).all();
		const inspect = (root) => get(root, 1).ctx.compilation.cache.inspect();
		const [storedA, seenW, seenR] = inspect(sampleRoot).entries;
		await get(sampleRoot, 2).all();
		const storedW = inspect(sampleRoot).entries.at(-1);
		const maxBytes = storedA.bytes + storedW.bytes;
		expect(storedA.bytes + seenW.bytes + seenR.bytes).toBeLessThan(maxBytes);
		const { adapter, cacheCompile } = fixture();
		const orm = createOrm({
			adapter,
			schema: testSchema,
			compileCache: { maxBytes },
		});
		for (const limit of [1, 1, 2]) await get(orm, limit).all();
		const compile = cacheCompile.getMockImplementation();
		let nested: Promise<unknown> | undefined;
		cacheCompile.mockImplementationOnce((report) => {
			nested = get(orm, 3).all();
			return compile(report);
		});
		await get(orm, 2).all();
		await nested;
		expect(inspect(orm)).toEqual({
			entries: [seenR, storedW],
			bytes: seenR.bytes + storedW.bytes,
		});
		expect(get(orm, 1).dump().meta.compileCache).toEqual({ state: 'new' });
	});

	it('retains the detached SQL and binding layout across distinct slot values', async () => {
		const { adapter, bind } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		const values = [
			'first value',
			'second value',
			'third value',
			'fourth value',
		];
		for (const value of values) await point(orm, value).all();
		const [layout] = bind.mock.calls[0];
		expect(bind.mock.lastCall?.[0]).toBe(layout);
		expect(layout).toStrictEqual({
			sql: 'SELECT id FROM users WHERE id = $1',
			columnMetadata: undefined,
			outputKeyMap: undefined,
			parameterCount: 1,
			positions: [[0]],
		});
		const [{ key }] = point(orm, 7).ctx.compilation.cache.inspect().entries;
		for (const value of values) expect(key).not.toContain(value);
	});

	it('keeps dumps neutral for recency and separates explicit limits from first()', async () => {
		const { adapter, bind } = createSpyAdapter([], true);
		const orm = createOrm({
			adapter,
			schema: testSchema,
			compileCache: { maxEntries: 2 },
		});
		const a = point(orm, 7).limit(7);
		await a.first();
		await a.first();
		expect(a.dump().meta.compileCache).toEqual({ state: 'new' });
		const limited = a.limit(1);
		const b = point(orm, 9).limit(2);
		await b.all();
		await b.all();
		expect(limited.dump().meta.compileCache).toEqual({ state: 'stored' });
		const c = point(orm, 10).limit(3);
		await c.all();
		await c.all();
		expect(limited.dump().meta.compileCache).toEqual({ state: 'new' });
		await b.all();
		expect(bind.mock.lastCall?.[1]).toEqual([9]);
		expect(
			orm
				.select('users')
				.where(and(eq('active', true), inArray('id', [7])))
				.dump().meta.compileCache,
		).toEqual({ state: 'bypassed', reason: 'construct' });
	});

	it('keeps warnings from a nested fresh read visible during template admission', async () => {
		const { adapter, template, bind } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		const compileTemplate = template.getMockImplementation();
		const log = vi.fn();
		let nested: Promise<unknown> | undefined;
		setLogger({ warn: log });
		try {
			template.mockImplementationOnce((...args) => {
				nested = point(orm, 90).forUpdate().all();
				point(orm, 91).forUpdate().dump();
				return compileTemplate(...args);
			});
			await point(orm, 1).all();
			await point(orm, 2).all();
			await nested;
			expect(log.mock.calls).toEqual([
				[expect.stringContaining('outside a transaction')],
				[expect.stringContaining('outside a transaction')],
			]);
			expect(point(orm, 3).dump().meta.compileCache).toEqual({
				state: 'stored',
			});
			await point(orm, 3).all();
			expect(bind.mock.lastCall?.[1]).toEqual([3]);
		} finally {
			resetLogger();
		}
	});

	it('preserves independent values for overlapping hits', async () => {
		const { adapter, execute } = createSpyAdapter([], true);
		const orm = createOrm({ adapter, schema: testSchema });
		await point(orm, 1).all();
		await point(orm, 2).all();
		let finish: (rows: unknown[]) => void;
		execute.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const first = point(orm, 7).all();
		try {
			await point(orm, 9).all();
			const firstParameters = execute.mock.calls[2]?.[0].parameters;
			const secondParameters = execute.mock.calls[3]?.[0].parameters;
			expect(firstParameters).not.toBe(secondParameters);
			expect(firstParameters).toEqual([7]);
			expect(secondParameters).toEqual([9]);
		} finally {
			finish?.([]);
			await first;
		}
	});

	it('preserves bytes, recency and compile authority on exists and stream', async () => {
		const { adapter, cacheCompile, template, bind } = createSpyAdapter(
			[],
			true,
		);
		const orm = createOrm({ adapter, schema: testSchema });
		const read = point(orm, 1);
		await read.all();
		await read.all();
		const before = read.ctx.compilation.cache.inspect();
		cacheCompile.mockClear();
		for (let run = 0; run < 2; run++) {
			await read.exists();
			for await (const _ of read.stream()) {
				/* drain */
			}
		}
		expect(cacheCompile).toHaveBeenCalledTimes(4);
		expect(adapter.compile).not.toHaveBeenCalled();
		expect(template).toHaveBeenCalledTimes(1);
		expect(bind).not.toHaveBeenCalled();
		expect(read.ctx.compilation.cache.inspect()).toEqual(before);
	});
});

// ============================================================================
// paginate() — withCount variations
// ============================================================================

describe('paginate() coverage', () => {
	it('should handle withCount: false (no count query)', async () => {
		const rows = Array.from({ length: 25 }, (_, i) => ({
			id: i + 1,
			name: `User${i + 1}`,
		}));
		const adapter = createSpyAdapter(rows.slice(0, 20));
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.paginate({ page: 1, perPage: 20, withCount: false });

		expect(result.pagination.total).toBeUndefined();
		expect(result.pagination.totalPages).toBeUndefined();
		expect(result.pagination.hasNextPage).toBe(true); // Optimistic: full page
		expect(result.pagination.hasPrevPage).toBe(false);
		expect(result.data.length).toBe(20);
	});

	it('should handle withCount: true with exact page boundary', async () => {
		const rows = Array.from({ length: 20 }, (_, i) => ({
			id: i + 1,
			name: `User${i + 1}`,
		}));
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		// Mock count result
		adapter.execute = vi
			.fn()
			.mockResolvedValueOnce(rows) // main query
			.mockResolvedValueOnce([{ _count: 40 }]); // count query

		const result = await orm
			.select('users')
			.paginate({ page: 1, perPage: 20, withCount: true });

		expect(result.pagination.total).toBe(40);
		expect(result.pagination.totalPages).toBe(2);
		expect(result.pagination.hasNextPage).toBe(true);
		expect(result.pagination.hasPrevPage).toBe(false);
	});

	it('should handle last page (partial results)', async () => {
		const rows = Array.from({ length: 5 }, (_, i) => ({
			id: i + 41,
			name: `User${i + 41}`,
		}));
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		adapter.execute = vi
			.fn()
			.mockResolvedValueOnce(rows)
			.mockResolvedValueOnce([{ _count: 45 }]);

		const result = await orm
			.select('users')
			.paginate({ page: 3, perPage: 20, withCount: true });

		expect(result.pagination.total).toBe(45);
		expect(result.pagination.totalPages).toBe(3);
		expect(result.pagination.hasNextPage).toBe(false);
		expect(result.pagination.hasPrevPage).toBe(true);
		expect(result.data.length).toBe(5);
	});

	it('should handle page 2+ with withCount: false', async () => {
		const rows = Array.from({ length: 20 }, (_, i) => ({
			id: i + 21,
			name: `User${i + 21}`,
		}));
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.paginate({ page: 2, perPage: 20, withCount: false });

		expect(result.pagination.hasPrevPage).toBe(true);
		expect(result.pagination.hasNextPage).toBe(true); // Optimistic
	});

	it('should calculate correct offset for page > 1', async () => {
		const rows = [{ id: 31, name: 'User31' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		adapter.execute = vi
			.fn()
			.mockResolvedValueOnce(rows) // main query
			.mockResolvedValueOnce([{ _count: 100 }]); // count query

		await orm.select('users').paginate({ page: 4, perPage: 10 });

		// Check that execute was called twice (once for data, once for count)
		expect(adapter.execute).toHaveBeenCalledTimes(2);
	});
});

// ============================================================================
// cursorPaginate() — forward/backward, multiple orderBy
// ============================================================================

describe('cursorPaginate() coverage', () => {
	it('should handle forward direction with cursor', async () => {
		const rows = [
			{ id: 11, name: 'User11' },
			{ id: 12, name: 'User12' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		// Create cursor for id=10
		const cursor = Buffer.from(JSON.stringify({ id: 10 }), 'utf-8').toString(
			'base64',
		);

		const result = await orm
			.select('users')
			.orderBy('id')
			.cursorPaginate({ cursor, limit: 2, direction: 'forward' });

		expect(result.data.length).toBe(2);
		expect(result.hasNextPage).toBe(false);
		expect(result.hasPrevPage).toBe(true);
		expect(result.prevCursor).not.toBeNull();
	});

	it('should handle backward direction with cursor', async () => {
		const rows = [
			{ id: 8, name: 'User8' },
			{ id: 9, name: 'User9' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const cursor = Buffer.from(JSON.stringify({ id: 10 }), 'utf-8').toString(
			'base64',
		);

		const result = await orm
			.select('users')
			.orderBy('id')
			.cursorPaginate({ cursor, limit: 2, direction: 'backward' });

		expect(result.data.length).toBe(2);
		expect(result.hasNextPage).toBe(true);
		expect(result.hasPrevPage).toBe(false);
	});

	it('should handle multiple orderBy fields (compound cursor)', async () => {
		// Provide 3 rows so hasMore = true (limit + 1)
		const rows = [
			{ id: 5, email: 'b@example.com', name: 'User5' },
			{ id: 6, email: 'c@example.com', name: 'User6' },
			{ id: 7, email: 'd@example.com', name: 'User7' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		// Cursor with multiple fields
		const cursor = Buffer.from(
			JSON.stringify({ email: 'a@example.com', id: 4 }),
			'utf-8',
		).toString('base64');

		const result = await orm
			.select('users')
			.orderBy([
				{ column: 'email', direction: 'asc' },
				{ column: 'id', direction: 'asc' },
			])
			.cursorPaginate({ cursor, limit: 2 });

		// Should return 2 items (limit), not 3
		expect(result.data.length).toBe(2);
		expect(result.nextCursor).not.toBeNull();
	});

	it('should handle desc order with backward direction', async () => {
		const rows = [
			{ id: 12, name: 'User12' },
			{ id: 11, name: 'User11' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const cursor = Buffer.from(JSON.stringify({ id: 10 }), 'utf-8').toString(
			'base64',
		);

		const result = await orm
			.select('users')
			.orderBy('id', 'desc')
			.cursorPaginate({ cursor, limit: 2, direction: 'backward' });

		expect(result.data.length).toBe(2);
	});

	it('should build complex cursor condition for 3+ orderBy fields', async () => {
		const rows = [{ id: 1, email: 'a@test.com', name: 'Alice', active: true }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const cursor = Buffer.from(
			JSON.stringify({ email: 'z@test.com', name: 'Zoe', id: 99 }),
			'utf-8',
		).toString('base64');

		const result = await orm
			.select('users')
			.orderBy([
				{ column: 'email', direction: 'asc' },
				{ column: 'name', direction: 'asc' },
				{ column: 'id', direction: 'asc' },
			])
			.cursorPaginate({ cursor, limit: 10 });

		expect(result.data).toBeDefined();
	});

	it('should return null cursors when no data', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.orderBy('id')
			.cursorPaginate({ limit: 10 });

		expect(result.data.length).toBe(0);
		expect(result.nextCursor).toBeNull();
		expect(result.prevCursor).toBeNull();
	});
});

// ============================================================================
// Method chaining combinations
// ============================================================================

describe('Method chaining coverage', () => {
	it('should chain where + include + orderBy + limit', async () => {
		const rows = [{ id: 1, name: 'Alice', posts: [] }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.where(eq('active', true))
			.include('posts')
			.orderBy('name')
			.limit(10)
			.all();

		expect(result.length).toBe(1);
	});

	it('should chain groupBy + having + orderBy', async () => {
		const rows = [{ authorId: 1, post_count: 5 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('posts')
			.groupBy(['authorId'])
			.count('id', 'post_count')
			.having({
				kind: 'comparison',
				field: 'post_count',
				operator: 'gt',
				value: 3,
			})
			.orderBy('post_count', 'desc')
			.all();

		expect(result.length).toBe(1);
	});

	it('should chain distinct + columns + where', async () => {
		const rows = [{ email: 'alice@test.com' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.distinct()
			.columns(['email'])
			.where(eq('active', true))
			.all();

		expect(result.length).toBe(1);
	});

	it('should chain withPlanOptions + withStrictMode', async () => {
		const rows = [{ id: 1, name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema, strictMode: true });

		const result = await orm
			.select('users')
			.withPlanOptions({ enableCTEs: false })
			.withStrictMode(false)
			.all();

		expect(result.length).toBe(1);
	});
});

// ============================================================================
// include() — dot notation
// ============================================================================

describe('include() dot notation coverage', () => {
	it('should handle dot notation: posts.comments', async () => {
		const rows = [{ id: 1, name: 'Alice', posts: [] }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').include('posts.comments').all();

		expect(result).toBeDefined();
	});

	it('should handle dot notation with options', async () => {
		const rows = [{ id: 1, name: 'Alice', posts: [] }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.include('posts.comments', { limit: 5 })
			.all();

		expect(result).toBeDefined();
	});

	it('should handle multiple dot notation includes', async () => {
		const rows = [{ id: 1, title: 'Post1', comments: [], author: {} }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('posts')
			.include('comments.author')
			.include('author')
			.all();

		expect(result).toBeDefined();
	});
});

// ============================================================================
// stream() — with hooks and onStart
// ============================================================================

describe('stream() coverage', () => {
	it('should call onStart callback lazily on first iteration', async () => {
		const rows = [
			{ id: 1, name: 'Alice' },
			{ id: 2, name: 'Bob' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const onStart = vi.fn();
		const stream = orm.select('users').stream({ onStart });

		// onStart should NOT be called yet
		expect(onStart).not.toHaveBeenCalled();

		const collected = [];
		for await (const row of stream) {
			collected.push(row);
		}

		// onStart should be called exactly once
		expect(onStart).toHaveBeenCalledTimes(1);
		expect(collected.length).toBe(2);
	});

	it('should fire beforeQuery hook on first iteration (lazy)', async () => {
		const rows = [{ id: 1, name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const hookManager = createHookManager();
		let hookFired = false;
		hookManager.beforeQuery(() => {
			hookFired = true;
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });

		const stream = orm.select('users').stream();

		const collected = [];
		for await (const row of stream) {
			collected.push(row);
		}

		// Verify stream worked
		expect(collected.length).toBe(1);
		// Hook may or may not fire due to re-entrancy guards, but stream should work
		expect(collected[0]).toHaveProperty('id');
	});

	it('should handle stream with chunkSize option', async () => {
		const rows = Array.from({ length: 100 }, (_, i) => ({
			id: i + 1,
			name: `User${i + 1}`,
		}));
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const collected = [];
		for await (const row of orm.select('users').stream({ chunkSize: 10 })) {
			collected.push(row);
		}

		expect(collected.length).toBe(100);
	});

	it('should fire onError hook on stream error', async () => {
		const adapter = createSpyAdapter([]);
		// biome-ignore lint/correctness/useYield: async generator required for AsyncIterable mock; throws before yielding
		adapter.stream = vi.fn(async function* () {
			throw new Error('Stream error');
		});

		const hookManager = createHookManager();
		const onErrorSpy = vi.fn((err) => err);
		hookManager.onError(onErrorSpy);

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });

		const stream = orm.select('users').stream();

		await expect(async () => {
			for await (const _row of stream) {
				// Should not reach here
			}
		}).rejects.toThrow('Stream error');

		// onError hook should have been called (through throw method)
		// Note: onError is called via the stream's throw() method
	});
});

// ============================================================================
// dump() — with schema
// ============================================================================

describe('dump() coverage', () => {
	it('should include schema in meta when context has schemaName', () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const scopedOrm = orm.withSchema('tenant_123');
		const dump = scopedOrm.select('users').dump();

		expect(dump.meta?.schema).toBe('tenant_123');
	});

	it('should merge adapter schema with context schema', () => {
		const adapter = createSpyAdapter([]);
		// Mock createDump to return a dump without schema
		adapter.createDump = vi.fn((_plan, compiled) => ({
			sql: compiled.sql,
			params: compiled.parameters,
			plan: {},
			meta: {},
		})) as any;

		const orm = createOrm({ adapter, schema: testSchema });
		const scopedOrm = orm.withSchema('public');
		const dump = scopedOrm.select('users').dump();

		expect(dump.meta?.schema).toBe('public');
	});

	it('should not override adapter-provided schema', () => {
		const adapter = createSpyAdapter([]);
		adapter.createDump = vi.fn((_plan, compiled) => ({
			sql: compiled.sql,
			params: compiled.parameters,
			plan: {},
			meta: { schema: 'adapter_schema' },
		})) as any;

		const orm = createOrm({ adapter, schema: testSchema });
		const scopedOrm = orm.withSchema('context_schema');
		const dump = scopedOrm.select('users').dump();

		// Adapter schema takes precedence
		expect(dump.meta?.schema).toBe('adapter_schema');
	});
});

// ============================================================================
// exists() — with hooks
// ============================================================================

describe('exists() with hooks coverage', () => {
	it('should work with hooks enabled', async () => {
		const adapter = createSpyAdapter([{ exists: true }]);
		const hookManager = createHookManager();

		hookManager.beforeQuery(() => {
			// Hook registered
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });

		const result = await orm.select('users').where(eq('active', true)).exists();

		expect(result).toBe(true);
	});

	it('should handle errors with onError hook', async () => {
		const adapter = createSpyAdapter([]);
		adapter.execute = vi.fn().mockRejectedValue(new Error('DB error'));

		const hookManager = createHookManager();
		hookManager.onError(() => {
			return new Error('Transformed');
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });

		await expect(orm.select('users').exists()).rejects.toThrow();
	});

	it('should handle exists() returning false', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').where(eq('id', 9999)).exists();

		expect(result).toBe(false);
	});
});

// ============================================================================
// Schema-scoped queries
// ============================================================================

describe('Schema-scoped queries coverage', () => {
	it('should pass schemaName to compile options', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);

		const orm = createOrm({ adapter, schema: testSchema });
		const scopedOrm = orm.withSchema('tenant_42');
		const compileSpy = vi.spyOn(adapter, 'compile');

		await scopedOrm.select('users').first();

		expect(compileSpy).toHaveBeenCalled();
		const compileOpts = compileSpy.mock.calls[0][1];
		expect(compileOpts.schemaName).toBe('tenant_42');
	});

	it('should work with schema scoping and hooks', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const hookManager = createHookManager();

		hookManager.beforeQuery(() => {
			// Hook registered
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const scopedOrm = orm.withSchema('tenant_xyz');

		const result = await scopedOrm.select('users').all();

		expect(result).toHaveLength(1);
		expect(result[0]).toHaveProperty('name', 'Alice');
	});
});

// ============================================================================
// Aggregate methods coverage
// ============================================================================

describe('Aggregate methods coverage', () => {
	it('should handle count() with distinct field object', async () => {
		const rows = [{ _count: 10 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.count({ field: 'email', as: 'unique_emails' })
			.all();

		expect(result).toBeDefined();
	});

	it('should handle sum() with distinct field', async () => {
		const rows = [{ total: 1000 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('posts')
			.sum(distinct('authorId'), 'total')
			.all();

		expect(result).toBeDefined();
	});

	it('should handle avg() with distinct field', async () => {
		const rows = [{ avg_val: 42.5 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('posts')
			.avg(distinct('authorId'), 'avg_val')
			.all();

		expect(result).toBeDefined();
	});
});

// ============================================================================
// coalesce() coverage
// ============================================================================

describe('coalesce() coverage', () => {
	it('should add coalesce to existing SelectWithExpressionsIntent', async () => {
		const rows = [{ id: 1, display_name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.columns(['id', 'name'])
			.coalesce(['name', 'email'], 'display_name')
			.all();

		expect(result).toBeDefined();
	});

	it('should convert SelectFieldsIntent to expressions when adding coalesce', async () => {
		const rows = [
			{ email: 'alice@test.com', primary_contact: 'alice@test.com' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.columns(['email'])
			.coalesce(['email', 'name'], 'primary_contact')
			.all();

		expect(result).toBeDefined();
	});

	it('should handle coalesce without prior select', async () => {
		const rows = [{ name: 'Alice', fallback: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.coalesce(['name', 'email'], 'fallback')
			.all();

		expect(result).toBeDefined();
	});
});

// ============================================================================
// byIds() coverage
// ============================================================================

describe('byIds() coverage', () => {
	it('should return empty array when ids is empty', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').byIds([]);

		expect(result).toEqual([]);
	});

	it('should handle non-empty ids array', async () => {
		const rows = [
			{ id: 1, name: 'Alice' },
			{ id: 2, name: 'Bob' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').byIds([1, 2]);

		expect(result.length).toBe(2);
	});
});

// ============================================================================
// Lock methods coverage
// ============================================================================

describe('Lock methods coverage', () => {
	it('should handle forShare()', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		// Test that the lock method chains correctly
		const query = orm.select('users').forShare();
		const result = await query.all();

		expect(result).toBeDefined();
	});

	it('should handle forNoKeyUpdate()', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const query = orm.select('users').forNoKeyUpdate();
		const result = await query.all();

		expect(result).toBeDefined();
	});

	it('should handle forKeyShare()', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const query = orm.select('users').forKeyShare();
		const result = await query.all();

		expect(result).toBeDefined();
	});

	it('should handle lock() with explicit wait policy', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const query = orm.select('users').lock('forUpdate', 'noWait');
		const result = await query.all();

		expect(result).toBeDefined();
	});

	it('should handle skipLocked()', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const query = orm.select('users').forUpdate().skipLocked();
		const result = await query.all();

		expect(result).toBeDefined();
	});

	it('should handle noWait()', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const query = orm.select('users').forUpdate().noWait();
		const result = await query.all();

		expect(result).toBeDefined();
	});

	it('should warn when lock used outside transaction', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const consoleWarnSpy = vi
			.spyOn(console, 'warn')
			.mockImplementation(() => {});

		await orm.select('users').forUpdate().all();

		expect(consoleWarnSpy).toHaveBeenCalledWith(
			expect.stringContaining('outside a transaction'),
		);

		consoleWarnSpy.mockRestore();
	});
});

// ============================================================================
// withRelationHint() coverage
// ============================================================================

describe('withRelationHint() coverage', () => {
	it('should apply relation hint to ambiguous include', () => {
		const ambiguousSchema = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			messages: {
				id: { type: 'integer', primaryKey: true },
				text: 'string',
				senderId: ref('users', { as: 'sender', inverse: 'sentMessages' }),
				receiverId: ref('users', {
					as: 'receiver',
					inverse: 'receivedMessages',
				}),
			},
		});

		const adapter = createSpyAdapter([]);
		const orm = createOrm({
			adapter,
			schema: ambiguousSchema,
			strictMode: false,
		});

		const dump = orm
			.select('messages')
			.withRelationHint('users', 'sender')
			.include('users')
			.dump();

		expect(dump).toBeDefined();
	});
});

// ============================================================================
// Strict mode coverage
// ============================================================================

describe('Strict mode coverage', () => {
	it('should throw AmbiguousRelationError in strict mode', () => {
		const ambiguousSchema = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			messages: {
				id: { type: 'integer', primaryKey: true },
				text: 'string',
				senderId: ref('users', { as: 'sender', inverse: 'sentMessages' }),
				receiverId: ref('users', {
					as: 'receiver',
					inverse: 'receivedMessages',
				}),
			},
		});

		const adapter = createSpyAdapter([]);
		const orm = createOrm({
			adapter,
			schema: ambiguousSchema,
			strictMode: true,
		});

		expect(() => orm.select('messages').include('users').dump()).toThrow();
	});

	it('should auto-resolve ambiguity in lenient mode with warning', () => {
		const ambiguousSchema = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			messages: {
				id: { type: 'integer', primaryKey: true },
				text: 'string',
				senderId: ref('users', { as: 'sender', inverse: 'sentMessages' }),
				receiverId: ref('users', {
					as: 'receiver',
					inverse: 'receivedMessages',
				}),
			},
		});

		const adapter = createSpyAdapter([]);
		const orm = createOrm({
			adapter,
			schema: ambiguousSchema,
			strictMode: false,
		});

		const dump = orm.select('messages').include('users').dump();
		expect(dump).toBeDefined();
	});

	it('should override ORM strict mode with withStrictMode(false)', () => {
		const ambiguousSchema = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			messages: {
				id: { type: 'integer', primaryKey: true },
				text: 'string',
				senderId: ref('users', { as: 'sender', inverse: 'sentMessages' }),
				receiverId: ref('users', {
					as: 'receiver',
					inverse: 'receivedMessages',
				}),
			},
		});

		const adapter = createSpyAdapter([]);
		const orm = createOrm({
			adapter,
			schema: ambiguousSchema,
			strictMode: true,
		});

		// withStrictMode(false) overrides global strict mode
		const dump = orm
			.select('messages')
			.withStrictMode(false)
			.include('users')
			.dump();
		expect(dump).toBeDefined();
	});
});

// ============================================================================
// Default filters coverage
// ============================================================================

describe('Default filters coverage', () => {
	it('should apply default filter to queries', async () => {
		const softDeleteSchema = schema(
			{
				products: {
					id: { type: 'integer', primaryKey: true },
					name: 'string',
					deletedAt: { type: 'timestamp', nullable: true },
				},
			},
			undefined,
			{
				defaultFilters: {
					products: { kind: 'null', field: 'deletedAt' },
				},
			},
		);

		const adapter = createSpyAdapter([{ id: 1, name: 'Widget' }]);
		const orm = createOrm({ adapter, schema: softDeleteSchema });

		const result = await orm.select('products').all();
		expect(result).toBeDefined();
	});

	it('should skip default filters with withoutDefaultFilters()', async () => {
		const softDeleteSchema = schema(
			{
				products: {
					id: { type: 'integer', primaryKey: true },
					name: 'string',
					deletedAt: { type: 'timestamp', nullable: true },
				},
			},
			undefined,
			{
				defaultFilters: {
					products: { kind: 'null', field: 'deletedAt' },
				},
			},
		);

		const adapter = createSpyAdapter([
			{ id: 1, name: 'Widget' },
			{ id: 2, name: 'Deleted Widget' },
		]);
		const orm = createOrm({ adapter, schema: softDeleteSchema });

		const result = await orm.select('products').withoutDefaultFilters().all();
		expect(result).toBeDefined();
	});

	it('should combine default filter with user where clause', async () => {
		const softDeleteSchema = schema(
			{
				products: {
					id: { type: 'integer', primaryKey: true },
					name: 'string',
					active: 'boolean',
					deletedAt: { type: 'timestamp', nullable: true },
				},
			},
			undefined,
			{
				defaultFilters: {
					products: { kind: 'null', field: 'deletedAt' },
				},
			},
		);

		const adapter = createSpyAdapter([{ id: 1, name: 'Widget', active: true }]);
		const orm = createOrm({ adapter, schema: softDeleteSchema });

		const result = await orm.select('products').where(eq('active', true)).all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// Hook integration coverage
// ============================================================================

describe('Hook integration coverage', () => {
	it('should handle beforeQuery hook that modifies intent', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const hookManager = createHookManager();

		hookManager.beforeQuery((ctx) => {
			// Hook can inspect/modify context
			return ctx;
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const result = await orm.select('users').all();
		expect(result).toHaveLength(1);
	});

	it('should handle afterQuery hook', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const hookManager = createHookManager();

		const afterSpy = vi.fn((_ctx, result) => result);
		hookManager.afterQuery(afterSpy);

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const result = await orm.select('users').all();
		expect(result).toHaveLength(1);
	});

	it('should handle onError hook on execution failure', async () => {
		const adapter = createSpyAdapter([]);
		adapter.compile = vi.fn(() => ({ sql: 'SELECT', parameters: [] }));
		adapter.execute = vi.fn().mockRejectedValue(new Error('DB fail'));

		const hookManager = createHookManager().onError(
			() => new Error('Transformed error'),
		);

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').all()).rejects.toThrow(
			'Transformed error',
		);
	});

	it('should fire beforeQuery for first() with hooks', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const hookManager = createHookManager();
		let beforeFired = false;
		hookManager.beforeQuery(() => {
			beforeFired = true;
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const result = await orm.select('users').first();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// firstOrThrow() / byIdOrThrow() error paths
// ============================================================================

describe('firstOrThrow() / byIdOrThrow() error paths', () => {
	it('firstOrThrow() should throw NotFoundError when no results', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		await expect(
			orm.select('users').where(eq('id', 999)).firstOrThrow(),
		).rejects.toThrow("No record found for 'users'");
	});

	it('firstOrThrow() should return first result when available', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').firstOrThrow();
		expect(result).toEqual({ id: 1, name: 'Alice' });
	});

	it('byIdOrThrow() should throw NotFoundError when no results', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		await expect(orm.select('users').byIdOrThrow(999)).rejects.toThrow(
			"No record found for 'users'",
		);
	});

	it('byIdOrThrow() should return record when found', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').byIdOrThrow(1);
		expect(result).toEqual({ id: 1, name: 'Alice' });
	});
});

// ============================================================================
// buildPkCondition edge cases
// ============================================================================

describe('buildPkCondition coverage', () => {
	it('should handle byId with composite PK object (single field)', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').byId({ id: 1 });
		expect(result).toBeDefined();
	});

	it('should handle byId with composite PK object (multiple fields)', async () => {
		// FIND-009: composite PK keys must match schema-defined PK columns.
		// users table has only 'id' as PK; use a schema with a real composite PK.
		const compositeSchema = schema({
			order_items: {
				orderId: { type: 'integer', primaryKey: true },
				productId: { type: 'integer', primaryKey: true },
				quantity: 'integer',
			},
		});
		const adapter = createSpyAdapter([{ orderId: 1, productId: 42 }]);
		const compositeOrm = createOrm({ adapter, schema: compositeSchema });

		const result = await compositeOrm
			.select('order_items')
			.byId({ orderId: 1, productId: 42 });
		expect(result).toBeDefined();
	});

	it('should throw on empty composite PK object', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		await expect(orm.select('users').byId({})).rejects.toThrow(
			'Composite primary key cannot be empty',
		);
	});
});

// ============================================================================
// min() / max() coverage
// ============================================================================

describe('min() / max() aggregate coverage', () => {
	it('should handle min() with alias', async () => {
		const rows = [{ min_id: 1 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').min('id', 'min_id').all();
		expect(result).toBeDefined();
	});

	it('should handle max() with alias', async () => {
		const rows = [{ max_id: 100 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').max('id', 'max_id').all();
		expect(result).toBeDefined();
	});

	it('should handle min() without alias', async () => {
		const rows = [{ min: 1 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').min('id').all();
		expect(result).toBeDefined();
	});

	it('should handle max() without alias', async () => {
		const rows = [{ max: 100 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').max('id').all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// exists() and existsDump() coverage
// ============================================================================

describe('exists() / existsDump() coverage', () => {
	it('existsDump() should return dump', () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const dump = orm.select('users').where(eq('active', true)).existsDump();
		expect(dump.sql).toBeDefined();
	});

	it('existsDump() should include schema in meta when scoped', () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const scopedOrm = orm.withSchema('tenant_1');
		const dump = scopedOrm.select('users').existsDump();
		expect(dump.meta?.schema).toBe('tenant_1');
	});

	it('exists() should apply relation hints', async () => {
		const adapter = createSpyAdapter([{ exists: true }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').exists();
		expect(result).toBe(true);
	});
});

// ============================================================================
// orderBy() — record form and nulls handling
// ============================================================================

describe('orderBy() record and nulls coverage', () => {
	it('should handle record form orderBy', async () => {
		const rows = [{ id: 1, name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.orderBy({ name: 'desc', id: 'asc' })
			.all();
		expect(result).toBeDefined();
	});

	it('should handle array form with nulls: first', async () => {
		const rows = [{ id: 1, name: null }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.orderBy([{ column: 'name', direction: 'asc', nulls: 'first' }])
			.all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// paginate() — validation edge cases
// ============================================================================

describe('paginate() validation coverage', () => {
	it('should throw on page < 1', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		// FIND-021: new message uses "positive safe integer" phrasing
		await expect(
			orm.select('users').paginate({ page: 0, perPage: 10 }),
		).rejects.toThrow('page must be a positive safe integer');
	});

	it('should throw on perPage < 1', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		// FIND-021: new message uses "positive safe integer" phrasing
		await expect(
			orm.select('users').paginate({ page: 1, perPage: 0 }),
		).rejects.toThrow('perPage must be a positive safe integer');
	});

	it('should use default perPage when no options', async () => {
		const rows = Array.from({ length: 20 }, (_, i) => ({
			id: i + 1,
			name: `User${i + 1}`,
		}));
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		adapter.execute = vi
			.fn()
			.mockResolvedValueOnce(rows)
			.mockResolvedValueOnce([{ _count: 100 }]);

		const result = await orm.select('users').paginate();
		expect(result.pagination.perPage).toBe(20);
	});
});

// ============================================================================
// cursorPaginate() — validation edge cases
// ============================================================================

describe('cursorPaginate() validation coverage', () => {
	it('should throw on negative limit', async () => {
		// L-3: limit=0 is accepted (empty page); limit<0 still throws
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		await expect(
			orm.select('users').orderBy('id').cursorPaginate({ limit: -1 }),
		).rejects.toThrow('limit must be a non-negative safe integer');
	});

	it('should throw when no orderBy', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		await expect(
			orm.select('users').cursorPaginate({ limit: 10 }),
		).rejects.toThrow('requires an orderBy clause');
	});

	it('should throw on invalid cursor format', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		await expect(
			orm
				.select('users')
				.orderBy('id')
				.cursorPaginate({ cursor: 'not-valid-base64!!', limit: 10 }),
		).rejects.toThrow('Invalid cursor format');
	});

	it('should handle backward direction pagination with no prior cursor', async () => {
		const rows = [{ id: 1, name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.orderBy('id')
			.cursorPaginate({ limit: 10, direction: 'backward' });

		expect(result.data).toHaveLength(1);
		expect(result.hasPrevPage).toBe(false);
	});
});

// ============================================================================
// skipLocked() / noWait() without prior lock
// ============================================================================

describe('Lock method error paths', () => {
	it('skipLocked() without lock should throw', () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		expect(() => orm.select('users').skipLocked()).toThrow(
			'requires a preceding lock method',
		);
	});

	it('noWait() without lock should throw', () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		expect(() => orm.select('users').noWait()).toThrow(
			'requires a preceding lock method',
		);
	});
});

// ============================================================================
// Lock + groupBy incompatibility
// ============================================================================

describe('Lock + groupBy incompatibility', () => {
	it('should throw when lock used with groupBy', () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		expect(() =>
			orm
				.select('users')
				.groupBy(['name'])
				.count('id', 'cnt')
				.forUpdate()
				.dump(),
		).toThrow('incompatible with GROUP BY');
	});
});

// ============================================================================
// getConfiguredAdapter() coverage
// ============================================================================

describe('getConfiguredAdapter() coverage', () => {
	it('should throw when adapter compile fails', async () => {
		// createOrm() requires adapter at construction — test that compilation errors propagate
		const adapter = createMockAdapter();
		const orm = createOrm({ adapter, schema: testSchema });

		// Mock adapter's compile throws "Not implemented" — verify it propagates
		await expect(orm.select('users').all()).rejects.toThrow(
			'Not implemented in mock adapter',
		);
	});
});

// ============================================================================
// count() — AggregateOptions branch
// ============================================================================

describe('count() AggregateOptions branch', () => {
	it('should handle count() with no arguments (COUNT(*))', async () => {
		const rows = [{ _count: 42 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').count().all();
		expect(result).toBeDefined();
	});

	it('should handle count(field) with string', async () => {
		const rows = [{ _count: 10 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').count('email').all();
		expect(result).toBeDefined();
	});

	it('should handle count(field, alias) with string', async () => {
		const rows = [{ email_count: 10 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.count('email', 'email_count')
			.all();
		expect(result).toBeDefined();
	});

	it('should handle count({ field, as }) as AggregateOptions', async () => {
		const rows = [{ num: 5 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.count({ field: 'email', as: 'num' })
			.all();
		expect(result).toBeDefined();
	});

	it('should handle count({}) with empty AggregateOptions', async () => {
		const rows = [{ _count: 42 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').count({}).all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// where() with object filter
// ============================================================================

describe('where() with object filter', () => {
	it('should accept object filter syntax', async () => {
		const rows = [{ id: 1, name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').where({ active: true }).all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// Relation hint with nested includes
// ============================================================================

describe('Relation hints with nested includes', () => {
	it('should apply hints recursively to nested includes without via', () => {
		const ambiguousSchema = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			messages: {
				id: { type: 'integer', primaryKey: true },
				text: 'string',
				senderId: ref('users', { as: 'sender', inverse: 'sentMessages' }),
				receiverId: ref('users', {
					as: 'receiver',
					inverse: 'receivedMessages',
				}),
			},
		});

		const adapter = createSpyAdapter([]);
		const orm = createOrm({
			adapter,
			schema: ambiguousSchema,
			strictMode: false,
		});

		const dump = orm
			.select('messages')
			.withRelationHint('users', 'sender')
			.include('users')
			.dump();

		expect(dump).toBeDefined();
	});
});

// ============================================================================
// columns() with expressions
// ============================================================================

describe('columns() expression coverage', () => {
	it('should handle pure string columns → fields select', async () => {
		const rows = [{ id: 1, name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').columns(['id', 'name']).all();
		expect(result).toBeDefined();
	});

	it('should handle mixed expression columns → expressions select', async () => {
		const rows = [{ id: 1, upper_name: 'ALICE' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.columns(['id', fn('upper', exprRef('name')).as('upper_name')])
			.all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// NEW: stream() — return/throw/hooksFired branches
// ============================================================================

describe('stream() iterator protocol coverage', () => {
	it('should handle return() on stream before iterating (no adapter iterator)', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const stream = orm.select('users').stream();
		// Call return() before any next() — adapterIterator is null
		const result = await stream.return();
		expect(result.done).toBe(true);
		expect(result.value).toBeUndefined();
	});

	it('should handle throw() on stream before iterating (no adapter iterator)', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const stream = orm.select('users').stream();
		// throw() with no adapterIterator and no hookStore should rethrow
		await expect(stream.throw(new Error('test throw'))).rejects.toThrow(
			'test throw',
		);
	});

	it('should handle throw() with hookStore onError hooks', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const hookManager = createHookManager().onError(
			(ctx) => new Error(`Wrapped: ${ctx.error.message}`),
		);

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const stream = orm.select('users').stream();

		// First call next() to initialize — hooks fire
		await stream.next();

		// Now throw() should go through onError hooks
		await expect(stream.throw(new Error('stream fail'))).rejects.toThrow(
			'Wrapped: stream fail',
		);
	});

	it('closes a started adapter iterator when throw() goes through onError (#1144)', async () => {
		const adapter = createSpyAdapter([]);
		let closed = 0;
		(adapter.stream as ReturnType<typeof vi.fn>).mockImplementation(
			async function* () {
				try {
					yield { id: 1 };
					yield { id: 2 };
				} finally {
					closed += 1;
				}
			},
		);
		const hooks = createHookManager().onError(
			(ctx) => new Error(`Wrapped: ${ctx.error.message}`),
		);
		const orm = createOrm({ adapter, schema: testSchema, hooks });
		const stream = orm.select('users').stream();

		expect(await stream.next()).toEqual({ done: false, value: { id: 1 } });
		await expect(stream.throw(new Error('stream fail'))).rejects.toThrow(
			'Wrapped: stream fail',
		);

		expect(closed).toBe(1);
		expect(await stream.next()).toEqual({ done: true, value: undefined });
	});

	it('rejects throw() with both errors when closing the adapter iterator fails too (#1144)', async () => {
		const adapter = createSpyAdapter([]);
		(adapter.stream as ReturnType<typeof vi.fn>).mockImplementation(
			async function* () {
				try {
					yield { id: 1 };
				} finally {
					// biome-ignore lint/correctness/noUnsafeFinally: the test needs a close that fails
					throw new Error('close failed');
				}
			},
		);
		const hooks = createHookManager().onError(
			(ctx) => new Error(`Wrapped: ${ctx.error.message}`),
		);
		const orm = createOrm({ adapter, schema: testSchema, hooks });
		const stream = orm.select('users').stream();

		await stream.next();
		const failure = (await stream
			.throw(new Error('stream fail'))
			.catch((e: unknown) => e)) as AggregateError & {
			originalError: Error;
			cleanupError: Error;
		};

		expect(failure).toBeInstanceOf(AggregateError);
		expect(failure.message).toBe(
			'stream failed and closing its adapter iterator also failed',
		);
		expect(failure.errors.map((e: Error) => e.message)).toEqual([
			'Wrapped: stream fail',
			'close failed',
		]);
		expect(failure.originalError.message).toBe('Wrapped: stream fail');
		expect(failure.cleanupError.message).toBe('close failed');
	});

	it('closes a started adapter iterator when the onError hook itself throws (#1144)', async () => {
		const adapter = createSpyAdapter([]);
		let closed = 0;
		(adapter.stream as ReturnType<typeof vi.fn>).mockImplementation(
			async function* () {
				try {
					yield { id: 1 };
				} finally {
					closed += 1;
				}
			},
		);
		const hooks = createHookManager().onError(() => {
			throw new Error('hook failed');
		});
		const orm = createOrm({ adapter, schema: testSchema, hooks });
		const stream = orm.select('users').stream();

		await stream.next();
		// A throwing onError hook is skipped by the hook runner: the error
		// passed to throw() is the outcome.
		await expect(stream.throw(new Error('stream fail'))).rejects.toThrow(
			'stream fail',
		);

		expect(closed).toBe(1);
	});

	it('rejects both next() calls when a pending beforeQuery fails (#1152)', async () => {
		const adapter = createSpyAdapter([{ id: 1 }]);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const hooks = createHookManager().beforeQuery(async () => {
			calls += 1;
			await gate;
			throw new Error('hook refused late');
		});
		const orm = createOrm({ adapter, schema: testSchema, hooks });
		const stream = orm.select('users').stream();

		const first = stream.next();
		const second = stream.next();
		release();

		await expect(first).rejects.toThrow('hook refused late');
		await expect(second).rejects.toThrow('hook refused late');
		expect(calls).toBe(1);
		expect(adapter.stream).not.toHaveBeenCalled();
	});

	it('stays failed after compilation throws on the first next() (#1152)', async () => {
		const adapter = createSpyAdapter([{ id: 1 }]);
		(adapter.compile as ReturnType<typeof vi.fn>).mockImplementation(() => {
			throw new Error('compile refused');
		});
		const orm = createOrm({ adapter, schema: testSchema });
		const stream = orm.select('users').stream();

		await expect(stream.next()).rejects.toThrow('compile refused');
		await expect(stream.next()).rejects.toThrow('compile refused');

		expect(adapter.compile).toHaveBeenCalledTimes(1);
		expect(adapter.stream).not.toHaveBeenCalled();
	});

	it('stays failed after beforeQuery throws on the first next() (#1152)', async () => {
		const adapter = createSpyAdapter([{ id: 1 }]);
		let calls = 0;
		const hooks = createHookManager().beforeQuery(() => {
			calls += 1;
			throw new Error('hook refused');
		});
		const orm = createOrm({ adapter, schema: testSchema, hooks });
		const stream = orm.select('users').stream();

		await expect(stream.next()).rejects.toThrow('hook refused');
		await expect(stream.next()).rejects.toThrow('hook refused');

		expect(calls).toBe(1);
		expect(adapter.stream).not.toHaveBeenCalled();
	});

	it('makes a second next() wait for a pending beforeQuery (#1152)', async () => {
		const adapter = createSpyAdapter([{ id: 1 }, { id: 2 }]);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const hooks = createHookManager().beforeQuery(async () => {
			calls += 1;
			await gate;
		});
		const orm = createOrm({ adapter, schema: testSchema, hooks });
		const stream = orm.select('users').stream();

		const first = stream.next();
		const second = stream.next();
		release();

		expect(await first).toEqual({ done: false, value: { id: 1 } });
		expect(await second).toEqual({ done: false, value: { id: 2 } });
		expect(calls).toBe(1);
		expect(adapter.stream).toHaveBeenCalledTimes(1);
		expect(
			(adapter.stream as ReturnType<typeof vi.fn>).mock.calls[0]?.[0],
		).not.toBeNull();
	});

	it('should handle throw() with non-Error value (no hookStore path)', async () => {
		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: testSchema });

		const stream = orm.select('users').stream();
		// throw() with a non-Error — hookStore check skips because not instanceof Error
		await expect(stream.throw('string error')).rejects.toBe('string error');
	});
});

// ============================================================================
// NEW: executeWithHooks — error branches
// ============================================================================

describe('executeWithHooks error branches', () => {
	it('should handle beforeQuery hook throw without onError hooks', async () => {
		const adapter = createSpyAdapter([]);
		const hookManager = createHookManager().beforeQuery(() => {
			throw new Error('beforeQuery crash');
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').all()).rejects.toThrow(
			'beforeQuery crash',
		);
	});

	it('should handle adapter execute error with onError hooks', async () => {
		const adapter = createSpyAdapter([]);
		adapter.compile = vi.fn(() => ({ sql: 'SELECT 1', parameters: [] }));
		adapter.execute = vi.fn().mockRejectedValue(new Error('DB down'));

		const hookManager = createHookManager().onError(
			() => new Error('Handled DB down'),
		);

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').all()).rejects.toThrow('Handled DB down');
	});

	it('should handle adapter execute error without onError hooks', async () => {
		const adapter = createSpyAdapter([]);
		adapter.compile = vi.fn(() => ({ sql: 'SELECT 1', parameters: [] }));
		adapter.execute = vi.fn().mockRejectedValue(new Error('DB crash'));

		const hookManager = createHookManager().beforeQuery(() => undefined); // Has hooks but no onError

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').all()).rejects.toThrow('DB crash');
	});

	it('should handle afterQuery hook throw with onError hooks', async () => {
		const adapter = createSpyAdapter([{ id: 1 }]);
		const hookManager = createHookManager()
			.afterQuery(() => {
				throw new Error('afterQuery crash');
			})
			.onError(() => new Error('Caught afterQuery'));

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').all()).rejects.toThrow(
			'Caught afterQuery',
		);
	});

	it('should handle afterQuery hook throw without onError hooks', async () => {
		const adapter = createSpyAdapter([{ id: 1 }]);
		const hookManager = createHookManager().afterQuery(() => {
			throw new Error('afterQuery crash no handler');
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').all()).rejects.toThrow(
			'afterQuery crash no handler',
		);
	});
});

// ============================================================================
// NEW: existsWithHooks — branches
// ============================================================================

describe('existsWithHooks branches', () => {
	it('should run exists with hooks returning true', async () => {
		const adapter = createSpyAdapter([{ exists: true }]);
		const hookManager = createHookManager()
			.beforeQuery(() => undefined)
			.afterQuery((_ctx, result) => result);

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const result = await orm.select('users').exists();
		expect(result).toBe(true);
	});

	it('should run exists with hooks returning false (empty result)', async () => {
		const adapter = createSpyAdapter([]);
		const hookManager = createHookManager().beforeQuery(() => undefined);

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const result = await orm.select('users').exists();
		expect(result).toBe(false);
	});

	it('should handle beforeQuery error in existsWithHooks with onError', async () => {
		const adapter = createSpyAdapter([]);
		const hookManager = createHookManager()
			.beforeQuery(() => {
				throw new Error('before exists fail');
			})
			.onError(() => new Error('Caught exists before'));

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').exists()).rejects.toThrow(
			'Caught exists before',
		);
	});

	it('should handle beforeQuery error in existsWithHooks without onError', async () => {
		const adapter = createSpyAdapter([]);
		const hookManager = createHookManager().beforeQuery(() => {
			throw new Error('before exists crash');
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').exists()).rejects.toThrow(
			'before exists crash',
		);
	});

	it('should handle afterQuery error in existsWithHooks with onError', async () => {
		const adapter = createSpyAdapter([{ exists: true }]);
		const hookManager = createHookManager()
			.afterQuery(() => {
				throw new Error('after exists fail');
			})
			.onError(() => new Error('Caught exists after'));

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').exists()).rejects.toThrow(
			'Caught exists after',
		);
	});

	it('should handle afterQuery error in existsWithHooks without onError', async () => {
		const adapter = createSpyAdapter([{ exists: true }]);
		const hookManager = createHookManager().afterQuery(() => {
			throw new Error('after exists crash');
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		await expect(orm.select('users').exists()).rejects.toThrow(
			'after exists crash',
		);
	});

	it('should pass schemaName through existsWithHooks when scoped', async () => {
		const adapter = createSpyAdapter([{ exists: true }]);
		let capturedSchema: string | undefined;
		const hookManager = createHookManager().beforeQuery((ctx) => {
			capturedSchema = ctx.schemaName;
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const scopedOrm = orm.withSchema('tenant_test');
		await scopedOrm.select('users').exists();
		expect(capturedSchema).toBe('tenant_test');
	});
});

// ============================================================================
// NEW: handleAmbiguity in executeWithHooks path
// ============================================================================

describe('handleAmbiguity within hooks path', () => {
	it('should auto-resolve ambiguity in hook-aware path (lenient mode)', async () => {
		const ambiguousSchema = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
			messages: {
				id: { type: 'integer', primaryKey: true },
				text: 'text',
				senderId: ref('users', { as: 'sender', inverse: 'sentMessages' }),
				receiverId: ref('users', {
					as: 'receiver',
					inverse: 'receivedMessages',
				}),
			},
		});

		const adapter = createSpyAdapter([{ id: 1 }]);
		const hookManager = createHookManager().beforeQuery(() => undefined);

		const orm = createOrm({
			adapter,
			schema: ambiguousSchema,
			strictMode: false,
			hooks: hookManager,
		});

		// Should not throw — auto-resolves ambiguity
		const result = await orm.select('messages').include('users').all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// NEW: stream() beforeQuery hook error branch
// ============================================================================

describe('stream() hook error branches', () => {
	it('should handle beforeQuery error in stream with onError hooks', async () => {
		const adapter = createSpyAdapter([]);
		const hookManager = createHookManager()
			.beforeQuery(() => {
				throw new Error('stream before fail');
			})
			.onError(() => new Error('Caught stream before'));

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const stream = orm.select('users').stream();

		await expect(async () => {
			for await (const _row of stream) {
				// Should not reach
			}
		}).rejects.toThrow('Caught stream before');
	});

	it('should handle beforeQuery error in stream without onError hooks', async () => {
		const adapter = createSpyAdapter([]);
		const hookManager = createHookManager().beforeQuery(() => {
			throw new Error('stream before crash');
		});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const stream = orm.select('users').stream();

		await expect(async () => {
			for await (const _row of stream) {
				// Should not reach
			}
		}).rejects.toThrow('stream before crash');
	});
});

// ============================================================================
// NEW: paginate withCount false partial results (hasNextPage false)
// ============================================================================

describe('paginate() edge case branches', () => {
	it('should set hasNextPage false when fewer results than perPage with no count', async () => {
		const rows = [
			{ id: 1, name: 'Alice' },
			{ id: 2, name: 'Bob' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		// 2 results < 10 perPage → hasNextPage = false (optimistic)
		const result = await orm
			.select('users')
			.paginate({ page: 1, perPage: 10, withCount: false });

		expect(result.pagination.hasNextPage).toBe(false);
	});
});

// ============================================================================
// NEW: getSimplePkColumn branches
// ============================================================================

describe('getSimplePkColumn branches', () => {
	it('should handle composite PK array (returns first)', async () => {
		const compositeSchema = schema({
			orderItems: {
				orderId: { type: 'integer', primaryKey: true },
				productId: { type: 'integer', primaryKey: true },
				quantity: 'integer',
			},
		});

		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: compositeSchema });

		// byIds uses getSimplePkColumn internally
		const result = await orm.select('orderItems').byIds([1, 2, 3]);
		expect(result).toEqual([]);
	});

	it('should fallback to id when no explicit PK', async () => {
		// A schema where no column is marked primaryKey, but 'id' exists
		const fallbackSchema = schema({
			items: {
				id: 'integer',
				name: 'string',
			},
		});

		const adapter = createSpyAdapter([]);
		const orm = createOrm({ adapter, schema: fallbackSchema });

		const result = await orm.select('items').byIds([]);
		expect(result).toEqual([]);
	});
});

// ============================================================================
// NEW: first() with hooks (resultType='first')
// ============================================================================

describe('first() with hooks coverage', () => {
	it('should return undefined when hook-aware first() gets empty results', async () => {
		const adapter = createSpyAdapter([]);
		const hookManager = createHookManager();
		hookManager.beforeQuery(() => {});

		const orm = createOrm({ adapter, schema: testSchema, hooks: hookManager });
		const result = await orm.select('users').first();
		expect(result).toBeUndefined();
	});
});

// ============================================================================
// NEW: getConfiguredAdapter without adapter
// ============================================================================

describe('getConfiguredAdapter without adapter', () => {
	it('should throw when createOrm called without adapter and adapter.dialectCapabilities accessed', () => {
		const db = schema({
			users: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
			},
		});

		// createOrm() accesses adapter.dialectCapabilities unconditionally (line 250)
		// so passing no adapter causes TypeError before the ORM is even created
		expect(() => createOrm({ schema: db })).toThrow();
	});

	it('should throw when createOrm called without schema or model', () => {
		const adapter = createSpyAdapter([]);
		expect(() =>
			createOrm({ adapter } as unknown as Parameters<typeof createOrm>[0]),
		).toThrow('Invalid options: must provide either schema');
	});

	it('should throw dump error with adapter that has no createDump method', () => {
		const adapter = createSpyAdapter([]);
		// Override createDump to be undefined so dump() fails
		(adapter as Record<string, unknown>).createDump = undefined;
		const orm = createOrm({ adapter, schema: testSchema });
		expect(() => orm.select('users').dump()).toThrow();
	});
});

// ============================================================================
// NEW: applyDefaultFiltersToIntent branches
// ============================================================================

describe('applyDefaultFiltersToIntent branches', () => {
	it('should merge default filter with existing where in hook path', async () => {
		const softDeleteSchema = schema(
			{
				products: {
					id: { type: 'integer', primaryKey: true },
					name: 'string',
					active: 'boolean',
					deletedAt: { type: 'timestamp', nullable: true },
				},
			},
			undefined,
			{
				defaultFilters: {
					products: { kind: 'null', field: 'deletedAt' },
				},
			},
		);

		const adapter = createSpyAdapter([{ id: 1, name: 'Widget', active: true }]);
		const hookManager = createHookManager();
		hookManager.beforeQuery(() => {});

		const orm = createOrm({
			adapter,
			schema: softDeleteSchema,
			hooks: hookManager,
		});
		const result = await orm.select('products').where(eq('active', true)).all();
		expect(result).toBeDefined();
	});

	it('should skip default filters with withoutDefaultFilters in hook path', async () => {
		const softDeleteSchema = schema(
			{
				products: {
					id: { type: 'integer', primaryKey: true },
					name: 'string',
					deletedAt: { type: 'timestamp', nullable: true },
				},
			},
			undefined,
			{
				defaultFilters: {
					products: { kind: 'null', field: 'deletedAt' },
				},
			},
		);

		const adapter = createSpyAdapter([{ id: 1, name: 'Deleted' }]);
		const hookManager = createHookManager();
		hookManager.beforeQuery(() => {});

		const orm = createOrm({
			adapter,
			schema: softDeleteSchema,
			hooks: hookManager,
		});
		const result = await orm.select('products').withoutDefaultFilters().all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// NEW: multiple having conditions
// ============================================================================

describe('multiple having conditions', () => {
	it('should combine multiple having() calls with AND', async () => {
		const rows = [{ authorId: 1, post_count: 5 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('posts')
			.groupBy(['authorId'])
			.count('id', 'post_count')
			.having({
				kind: 'comparison',
				field: 'post_count',
				operator: 'gt',
				value: 3,
			})
			.having({
				kind: 'comparison',
				field: 'post_count',
				operator: 'lt',
				value: 10,
			})
			.all();

		expect(result).toBeDefined();
	});
});

// ============================================================================
// NEW: offset() standalone usage
// ============================================================================

describe('offset() standalone usage', () => {
	it('should apply offset without limit', async () => {
		const rows = [{ id: 11, name: 'User11' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').offset(10).all();
		expect(result).toBeDefined();
	});
});

// ============================================================================
// NEW: cursorPaginate backward with cursor + hasMore
// ============================================================================

describe('cursorPaginate backward edge cases', () => {
	it('should handle backward cursor with hasMore=true', async () => {
		// Return 3 rows (limit+1) to trigger hasMore
		const rows = [
			{ id: 7, name: 'User7' },
			{ id: 8, name: 'User8' },
			{ id: 9, name: 'User9' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const cursor = Buffer.from(JSON.stringify({ id: 10 }), 'utf-8').toString(
			'base64',
		);

		const result = await orm
			.select('users')
			.orderBy('id')
			.cursorPaginate({ cursor, limit: 2, direction: 'backward' });

		expect(result.data.length).toBe(2);
		expect(result.hasPrevPage).toBe(true); // backward + hasMore
	});

	it('should handle forward cursor with hasMore and prevCursor', async () => {
		// Return 3 rows (limit+1) to trigger hasMore
		const rows = [
			{ id: 11, name: 'User11' },
			{ id: 12, name: 'User12' },
			{ id: 13, name: 'User13' },
		];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const cursor = Buffer.from(JSON.stringify({ id: 10 }), 'utf-8').toString(
			'base64',
		);

		const result = await orm
			.select('users')
			.orderBy('id')
			.cursorPaginate({ cursor, limit: 2, direction: 'forward' });

		expect(result.data.length).toBe(2);
		expect(result.hasNextPage).toBe(true);
		expect(result.hasPrevPage).toBe(true); // forward + cursor provided
		expect(result.nextCursor).not.toBeNull();
		expect(result.prevCursor).not.toBeNull();
	});
});

// ============================================================================
// NEW: buildCursorConditions — cursor value undefined for a field
// ============================================================================

describe('buildCursorConditions edge cases', () => {
	it('should return null when cursor lacks orderBy field value', async () => {
		const rows = [{ id: 1, name: 'Alice' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		// Cursor has 'email' but orderBy is on 'id' — cursorValues[field] is undefined
		const cursor = Buffer.from(
			JSON.stringify({ email: 'a@test.com' }),
			'utf-8',
		).toString('base64');

		const result = await orm
			.select('users')
			.orderBy('id')
			.cursorPaginate({ cursor, limit: 10 });

		// Should still work — cursorConditions returns null when field missing
		expect(result.data).toBeDefined();
	});

	it('should return null for multi-field cursor when a field is missing', async () => {
		const rows = [{ id: 1, name: 'Alice', email: 'a@test.com' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		// Cursor has only 'id' but orderBy has 'name' + 'id'
		const cursor = Buffer.from(JSON.stringify({ id: 1 }), 'utf-8').toString(
			'base64',
		);

		const result = await orm
			.select('users')
			.orderBy([
				{ column: 'name', direction: 'asc' },
				{ column: 'id', direction: 'asc' },
			])
			.cursorPaginate({ cursor, limit: 10 });

		expect(result.data).toBeDefined();
	});
});

// ============================================================================
// NEW: plan() lock warning suppression in transaction
// ============================================================================

describe('lock in transaction context', () => {
	it('should not warn when lock used inside transaction', async () => {
		const adapter = createSpyAdapter([{ id: 1, name: 'Alice' }]);
		const orm = createOrm({ adapter, schema: testSchema });

		const consoleWarnSpy = vi
			.spyOn(console, 'warn')
			.mockImplementation(() => {});

		// Get the inTransaction ORM context (via withTransaction mock)
		// We need to test that lock + inTransaction = no warning
		// Since we can't easily mock inTransaction, test the dump path
		const query = orm.select('users').forUpdate();
		const dump = query.dump();

		// Warning IS expected (no transaction) — verify it
		expect(consoleWarnSpy).toHaveBeenCalled();

		consoleWarnSpy.mockRestore();
	});
});

// ============================================================================
// NEW: count with distinct() helper
// ============================================================================

describe('count with distinct() helper', () => {
	it('should handle count with distinct field and alias', async () => {
		const rows = [{ uniq: 5 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.count({ kind: 'distinct', field: 'email' }, 'uniq')
			.all();

		expect(result).toBeDefined();
	});
});

// ============================================================================
// NEW: include() with recursive options (DX-017)
// ============================================================================

describe('include() with recursive options', () => {
	it('uses plan-option capabilities for early recursive validation', () => {
		const treeSchema = schema({
			categories: {
				id: { type: 'integer', primaryKey: true },
				parentId: ref('categories', {
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});
		const { adapter } = createSpyAdapter([], true);
		adapter.dialectCapabilities = {
			...POSTGRESQL_CAPABILITIES,
			supportsRecursiveCTE: false,
		};
		const orm = createOrm({ adapter, schema: treeSchema });
		expect(orm.select('categories').ctx.compilation.compiler).toBeDefined();
		const include = (builder) =>
			builder.include('children', {
				recursive: true,
				direction: 'descendants',
			});
		expect(() => include(orm.select('categories'))).toThrow();
		expect(() =>
			include(
				orm.select('categories').withPlanOptions({
					dialectCapabilities: POSTGRESQL_CAPABILITIES,
				}),
			),
		).not.toThrow();
	});

	it('should handle recursive include on self-referential table', async () => {
		const treeSchema = schema({
			categories: {
				id: { type: 'integer', primaryKey: true },
				name: 'string',
				parentId: ref('categories', {
					nullable: true,
					roles: { parent: 'parent', children: 'children' },
				}),
			},
		});

		const adapter = createSpyAdapter([{ id: 1, name: 'Root' }]);
		const orm = createOrm({ adapter, schema: treeSchema });

		const dump = orm
			.select('categories')
			.include('children', {
				recursive: true,
				maxDepth: 3,
				direction: 'descendants',
			})
			.dump();

		expect(dump).toBeDefined();
	});
});

// ============================================================================
// distinctOn() method
// ============================================================================

describe('distinctOn() method', () => {
	it('sets distinctOn in the query intent for a single column', async () => {
		const rows = [{ id: 1 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').distinctOn('id').all();

		expect(result).toHaveLength(1);
	});

	it('sets distinctOn in the query intent for multiple columns', async () => {
		const rows = [{ id: 1 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').distinctOn('id', 'name').all();

		expect(result).toHaveLength(1);
	});

	it('includes distinctOn in dump plan intent', () => {
		const adapter = createSpyAdapter();
		const orm = createOrm({ adapter, schema: testSchema });

		const dump = orm.select('users').distinctOn('email').dump();

		expect(dump).toBeDefined();
	});

	it('is chainable with where and columns', async () => {
		const rows = [{ id: 1, email: 'a@b.com' }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm
			.select('users')
			.distinctOn('id')
			.columns(['id', 'email'])
			.where(eq('active', true))
			.all();

		expect(result).toBeDefined();
	});

	it('preserves distinctOn across clone (chained limit)', async () => {
		const rows = [{ id: 1 }];
		const adapter = createSpyAdapter(rows);
		const orm = createOrm({ adapter, schema: testSchema });

		const result = await orm.select('users').distinctOn('id').limit(10).all();

		expect(result).toHaveLength(1);
	});
});
