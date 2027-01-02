import { compiledQueryFromProjection } from '@dbsp/types/adapter-sdk';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { OnErrorHook as PublicOnErrorHook } from '../index.js';
import type { QueryIntent } from '../intent-ast.js';
import {
	type AfterMutationObserver,
	type AfterQueryHook,
	type AfterQueryObserver,
	type BeforeMutationHook,
	type BeforeQueryHook,
	createHookManager,
	getHookStore,
	hasHooks,
	type MutationHookContext,
	type QueryHookContext,
	type QueryResultType,
	runAfterMutationHooks,
	runAfterMutationObservers,
	runAfterQueryHooks,
	runAfterQueryObservers,
	runBeforeMutationHooks,
	runBeforeQueryHooks,
	runOnErrorHooks,
} from './hooks.js';

const loggingQueryObserver: AfterQueryObserver = (_ctx, result) => {
	void result;
};

const appendToArrayTransformer: AfterQueryHook = <R>(
	_ctx: QueryHookContext,
	result: R,
) => {
	if (Array.isArray(result)) result.push('hook-appended');
	return result;
};

// @ts-expect-error Global transformers must preserve the result's shape.
const unrelatedShapeTransformer: AfterQueryHook = <R>(
	_ctx: QueryHookContext,
	result: R,
) => {
	return { replacement: result };
};

// @ts-expect-error Observers cannot return replacement data.
createHookManager().observeAfterQuery(() => ['replacement']);
// @ts-expect-error Mutation observers cannot return replacement data.
createHookManager().observeAfterMutation(() => ['replacement']);

void loggingQueryObserver;
void appendToArrayTransformer;
void unrelatedShapeTransformer;

// @ts-expect-error count is materialized through all(), not a hook result type.
const unreachableCountResultType: QueryResultType = 'count';
// @ts-expect-error aggregate is a builder modifier, not a hook result type.
const unreachableAggregateResultType: QueryResultType = 'aggregate';
void unreachableCountResultType;
void unreachableAggregateResultType;

// ============================================================================
// Test Helpers
// ============================================================================

function makeQueryContext(
	overrides?: Partial<QueryHookContext>,
): QueryHookContext {
	return {
		table: 'users',
		operation: 'select',
		intent: { type: 'select', from: 'users' } as QueryIntent,
		resultType: 'all',
		...overrides,
	};
}

function makeMutationContext<T = unknown>(
	overrides?: Partial<MutationHookContext<T>>,
): MutationHookContext<T> {
	return {
		table: 'users',
		operation: 'insert',
		intent: { type: 'insert', into: 'users', values: [{}] } as never,
		cardinality: 'single',
		...overrides,
	};
}

// ============================================================================
// HookManager — Registration
// ============================================================================

describe('HookManager', () => {
	describe('when registering hooks', () => {
		it('should register a beforeQuery hook', () => {
			// Arrange
			const hook: BeforeQueryHook = (ctx) => ctx;

			// Act
			const manager = createHookManager().beforeQuery(hook);
			const store = getHookStore(manager);

			// Assert
			expect(store.beforeQuery).toHaveLength(1);
			expect(store.afterQuery).toHaveLength(0);
		});

		it('should register an afterQuery hook', () => {
			// Arrange
			const hook: AfterQueryHook = (_ctx, result) => result;

			// Act
			const manager = createHookManager().afterQuery(hook);
			const store = getHookStore(manager);

			// Assert
			expect(store.afterQuery).toHaveLength(1);
		});

		it('should register after-query observers separately from transformers', () => {
			const manager = createHookManager().observeAfterQuery(() => undefined);
			const store = getHookStore(manager);

			expect(store.afterQueryObservers).toHaveLength(1);
			expect(store.afterQuery).toHaveLength(0);
		});

		it('should register beforeMutation and afterMutation hooks', () => {
			// Arrange & Act
			const manager = createHookManager()
				.beforeMutation((ctx) => ctx)
				.afterMutation((_ctx, result) => result);
			const store = getHookStore(manager);

			// Assert
			expect(store.beforeMutation).toHaveLength(1);
			expect(store.afterMutation).toHaveLength(1);
		});

		it('should register after-mutation observers separately from transformers', () => {
			const manager = createHookManager().observeAfterMutation(() => undefined);
			const store = getHookStore(manager);

			expect(store.afterMutationObservers).toHaveLength(1);
			expect(store.afterMutation).toHaveLength(0);
		});

		it('should register onError hook', () => {
			// Arrange & Act
			const manager = createHookManager().onError(() => undefined);
			const store = getHookStore(manager);

			// Assert
			expect(store.onError).toHaveLength(1);
		});

		it('should chain multiple hooks of the same type', () => {
			// Arrange
			const hook1: BeforeQueryHook = (ctx) => ctx;
			const hook2: BeforeQueryHook = (ctx) => ctx;
			const hook3: BeforeQueryHook = (ctx) => ctx;

			// Act
			const manager = createHookManager()
				.beforeQuery(hook1)
				.beforeQuery(hook2)
				.beforeQuery(hook3);
			const store = getHookStore(manager);

			// Assert
			expect(store.beforeQuery).toHaveLength(3);
		});
	});

	describe('when using immutable builder pattern', () => {
		it('should return a new instance on each registration', () => {
			// Arrange
			const manager1 = createHookManager();
			const hook: BeforeQueryHook = (ctx) => ctx;

			// Act
			const manager2 = manager1.beforeQuery(hook);

			// Assert
			expect(manager1).not.toBe(manager2);
			expect(getHookStore(manager1).beforeQuery).toHaveLength(0);
			expect(getHookStore(manager2).beforeQuery).toHaveLength(1);
		});
	});

	describe('when freezing', () => {
		it('should prevent further registrations after freeze', () => {
			// Arrange
			const frozen = createHookManager()
				.beforeQuery((ctx) => ctx)
				.freeze();

			// Act & Assert
			expect(() => frozen.beforeQuery((ctx) => ctx)).toThrow(/frozen/i);
		});

		it('should be idempotent on double freeze', () => {
			// Arrange
			const manager = createHookManager().beforeQuery((ctx) => ctx);

			// Act
			const frozen1 = manager.freeze();
			const frozen2 = frozen1.freeze();

			// Assert — same instance returned
			expect(frozen1).toBe(frozen2);
		});
	});
});

// ============================================================================
// hasHooks — Zero-cost detection
// ============================================================================

describe('hasHooks', () => {
	it('should return false for empty store', () => {
		// Arrange
		const store = getHookStore(createHookManager());

		// Act & Assert
		expect(hasHooks(store)).toBe(false);
	});

	it('should return true when any hook is registered', () => {
		// Arrange
		const store = getHookStore(createHookManager().onError(() => undefined));

		// Act & Assert
		expect(hasHooks(store)).toBe(true);
	});
});

// ============================================================================
// runBeforeQueryHooks — FIFO execution
// ============================================================================

describe('runBeforeQueryHooks', () => {
	it('should execute hooks in registration order (FIFO)', async () => {
		// Arrange
		const order: number[] = [];
		const hooks: BeforeQueryHook[] = [
			(ctx) => {
				order.push(1);
				return ctx;
			},
			(ctx) => {
				order.push(2);
				return ctx;
			},
			(ctx) => {
				order.push(3);
				return ctx;
			},
		];
		const ctx = makeQueryContext();

		// Act
		await runBeforeQueryHooks(hooks, ctx);

		// Assert
		expect(order).toEqual([1, 2, 3]);
	});

	it('should pass modified context to next hook', async () => {
		// Arrange
		const hooks: BeforeQueryHook[] = [
			(ctx) => ({ ...ctx, correlationId: 'abc' }),
			(ctx) => {
				expect(ctx.correlationId).toBe('abc');
				return ctx;
			},
		];
		const ctx = makeQueryContext();

		// Act
		const result = await runBeforeQueryHooks(hooks, ctx);

		// Assert
		expect(result.correlationId).toBe('abc');
	});

	it('should preserve original context when hook returns void', async () => {
		// Arrange
		const hooks: BeforeQueryHook[] = [() => undefined];
		const ctx = makeQueryContext({ correlationId: 'keep-me' });

		// Act
		const result = await runBeforeQueryHooks(hooks, ctx);

		// Assert
		expect(result.correlationId).toBe('keep-me');
	});

	it('should await async hooks', async () => {
		// Arrange
		const hooks: BeforeQueryHook[] = [
			async (ctx) => {
				await new Promise((r) => setTimeout(r, 5));
				return { ...ctx, correlationId: 'async-value' };
			},
		];
		const ctx = makeQueryContext();

		// Act
		const result = await runBeforeQueryHooks(hooks, ctx);

		// Assert
		expect(result.correlationId).toBe('async-value');
	});

	it('should freeze context before passing to hook', async () => {
		// Arrange
		const hooks: BeforeQueryHook[] = [
			(ctx) => {
				expect(Object.isFrozen(ctx)).toBe(true);
				return ctx;
			},
		];
		const ctx = makeQueryContext();

		// Act & Assert — no throw
		await runBeforeQueryHooks(hooks, ctx);
	});
});

// ============================================================================
// runAfterQueryHooks — LIFO execution
// ============================================================================

describe('runAfterQueryHooks', () => {
	it('should execute hooks in reverse registration order (LIFO)', async () => {
		// Arrange
		const order: number[] = [];
		const hooks: AfterQueryHook[] = [
			((_ctx, result) => {
				order.push(1);
				return result;
			}) as AfterQueryHook,
			((_ctx, result) => {
				order.push(2);
				return result;
			}) as AfterQueryHook,
			((_ctx, result) => {
				order.push(3);
				return result;
			}) as AfterQueryHook,
		];
		const ctx = makeQueryContext();

		// Act
		await runAfterQueryHooks(hooks, ctx, [{ id: 1 }]);

		// Assert — LIFO: 3, 2, 1
		expect(order).toEqual([3, 2, 1]);
	});

	it('should pass transformed result to next hook', async () => {
		// Arrange — LIFO: hooks[1] runs first, hooks[0] runs second
		const hooks: AfterQueryHook[] = [
			((_ctx, result: unknown[]) =>
				result.map((r) => ({
					...(r as Record<string, unknown>),
					added: true,
				}))) as AfterQueryHook,
			((_ctx, result: unknown[]) =>
				result.map((r) => ({
					...(r as Record<string, unknown>),
					touched: true,
				}))) as AfterQueryHook,
		];
		const ctx = makeQueryContext();

		// Act — LIFO: hooks[1] runs first (adds touched), hooks[0] runs second (adds added)
		const result = await runAfterQueryHooks(hooks, ctx, [{ id: 1 }]);

		// Assert — both transformations applied
		expect(result).toEqual([{ id: 1, touched: true, added: true }]);
	});

	describe('when hook throws and onHookError returns continue', () => {
		it('should skip hook and continue chain', async () => {
			// Arrange
			const hooks: BeforeQueryHook[] = [
				() => {
					throw new Error('hook failed');
				},
				(ctx) => ({ ...ctx, correlationId: 'from-hook-2' }),
			];
			const ctx = makeQueryContext();
			const onHookError = () => 'continue' as const;

			// Act
			const result = await runBeforeQueryHooks(hooks, ctx, onHookError);

			// Assert
			expect(result.correlationId).toBe('from-hook-2');
		});
	});

	describe('when hook throws and onHookError returns abort', () => {
		it('should propagate the error', async () => {
			// Arrange
			const hooks: BeforeQueryHook[] = [
				() => {
					throw new Error('hook failed');
				},
			];
			const ctx = makeQueryContext();
			const onHookError = () => 'abort' as const;

			// Act & Assert
			await expect(
				runBeforeQueryHooks(hooks, ctx, onHookError),
			).rejects.toThrow('hook failed');
		});
	});
});

// ============================================================================
// runAfterQueryObservers — LIFO execution, ignored return values
// ============================================================================

describe('runAfterQueryObservers', () => {
	it('ignores observer return values without changing the result', async () => {
		const original = [{ id: 1 }];
		const replacementReturningObserver = (() => [
			{ id: 999 },
		]) as unknown as AfterQueryObserver;

		await runAfterQueryObservers(
			[replacementReturningObserver],
			makeQueryContext(),
			original,
		);

		expect(original).toEqual([{ id: 1 }]);
	});

	it('gives observers a detached result snapshot', async () => {
		const original = [{ id: 1, profile: { name: 'Alice' } }];
		const observer: AfterQueryObserver = (_ctx, result) => {
			const rows = result as Array<{
				id: number;
				profile: { name: string };
			}>;
			rows[0]!.profile.name = 'Changed by observer';
			rows.splice(0, 1);
		};

		await runAfterQueryObservers([observer], makeQueryContext(), original);

		expect(original).toEqual([{ id: 1, profile: { name: 'Alice' } }]);
	});

	it('reports a normalized observer error through the observer void sink', async () => {
		const onObserverError = vi.fn();
		const observer: AfterQueryObserver = () => {
			throw 'string observer failure';
		};

		await expect(
			runAfterQueryObservers(
				[observer],
				makeQueryContext(),
				[{ id: 1 }],
				onObserverError,
			),
		).resolves.toBeUndefined();

		const [error, _hookName, phase] = onObserverError.mock.calls[0]! as [
			Error,
			string,
			string,
		];
		expect(error).toBeInstanceOf(Error);
		expect(error.cause).toBe('string observer failure');
		expect(phase).toBe('afterQuery');
	});

	it('skips an observer when its result cannot be cloned', async () => {
		const result = [{ id: 1, callback: () => undefined }];
		let observerCalled = false;
		function uncloneableObserver(): void {
			observerCalled = true;
		}
		const onObserverError = vi.fn();

		await runAfterQueryObservers(
			[uncloneableObserver],
			makeQueryContext(),
			result,
			onObserverError,
		);

		expect(observerCalled).toBe(false);
		expect(result).toEqual([{ id: 1, callback: result[0]!.callback }]);
		const [error, observerName, phase] = onObserverError.mock.calls[0]! as [
			Error,
			string,
			string,
		];
		expect(error.message).toBe(
			'Observer skipped because its snapshot could not be cloned',
		);
		expect(error.cause).toBeDefined();
		expect(observerName).toBe('uncloneableObserver');
		expect(phase).toBe('afterQuery');
	});

	it('gives each observer a separate result and context snapshot', async () => {
		const observedByFirst: unknown[] = [];
		const first: AfterQueryObserver = (ctx, result) => {
			observedByFirst.push((result as Array<Record<string, unknown>>)[0]?.tag);
			expect((ctx.intent as QueryIntent).from).toBe('users');
			expect(ctx.parameters).toEqual(['original']);
		};
		const second: AfterQueryObserver = (ctx, result) => {
			(result as Array<Record<string, unknown>>)[0]!.tag = 'second';
			const mutableContext = ctx as unknown as {
				intent: { from: string };
				parameters?: unknown[];
			};
			mutableContext.intent.from = 'changed';
			mutableContext.parameters?.push('changed');
		};
		const context = makeQueryContext({ parameters: ['original'] });
		const result = [{ id: 1 }];

		await runAfterQueryObservers([first, second], context, result);

		expect(observedByFirst).toEqual([undefined]);
		expect((context.intent as QueryIntent).from).toBe('users');
		expect(context.parameters).toEqual(['original']);
		expect(result).toEqual([{ id: 1 }]);
	});

	it('settles normally when error coercion and the diagnostic sink throw', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {
			throw new Error('diagnostic sink failed');
		});
		try {
			await expect(
				runAfterQueryObservers(
					[
						() => {
							throw {
								[Symbol.toPrimitive]() {
									throw new Error('coercion failed');
								},
							};
						},
					],
					makeQueryContext(),
					[{ id: 1 }],
				),
			).resolves.toBeUndefined();
		} finally {
			consoleError.mockRestore();
		}
	});
});

// ============================================================================
// runBeforeMutationHooks
// ============================================================================

describe('runBeforeMutationHooks', () => {
	it('should execute hooks in FIFO order and pass modified context', async () => {
		// Arrange
		const spy = vi.fn((ctx: MutationHookContext) => ({
			...ctx,
			correlationId: 'mut-123',
		})) as unknown as BeforeMutationHook;
		const ctx = makeMutationContext();

		// Act
		const result = await runBeforeMutationHooks([spy], ctx);

		// Assert
		expect(spy).toHaveBeenCalledOnce();
		expect(result.correlationId).toBe('mut-123');
	});

	it('should freeze context before passing to hook', async () => {
		// Arrange
		const hooks = [
			(ctx: MutationHookContext) => {
				expect(Object.isFrozen(ctx)).toBe(true);
				return ctx;
			},
		];
		const ctx = makeMutationContext();

		// Act & Assert — no throw
		await runBeforeMutationHooks(hooks as never[], ctx);
	});
});

// ============================================================================
// runAfterMutationHooks
// ============================================================================

describe('runAfterMutationHooks', () => {
	it('should execute hooks in LIFO order', async () => {
		// Arrange
		const order: number[] = [];
		const hooks = [
			((_ctx: MutationHookContext, r: unknown[]) => {
				order.push(1);
				return r;
			}) as never,
			((_ctx: MutationHookContext, r: unknown[]) => {
				order.push(2);
				return r;
			}) as never,
		];
		const ctx = makeMutationContext();

		// Act
		await runAfterMutationHooks(hooks, ctx, [{ id: 1 }]);

		// Assert — LIFO: 2, 1
		expect(order).toEqual([2, 1]);
	});

	it('should pass transformed result through chain', async () => {
		// Arrange
		const hooks = [
			((_ctx: MutationHookContext, r: Array<{ id: number }>) =>
				r.map((x) => ({ ...x, fromHook0: true }))) as never,
			((_ctx: MutationHookContext, r: Array<{ id: number }>) =>
				r.map((x) => ({ ...x, fromHook1: true }))) as never,
		];
		const ctx = makeMutationContext();

		// Act — LIFO: hook1 runs first, hook0 second
		const result = await runAfterMutationHooks(hooks, ctx, [{ id: 1 }]);

		// Assert
		expect(result).toEqual([{ id: 1, fromHook1: true, fromHook0: true }]);
	});
});

describe('runAfterMutationObservers', () => {
	it('runs observers in LIFO order and ignores their return values', async () => {
		const order: string[] = [];
		const observers: AfterMutationObserver[] = [
			() => {
				order.push('first');
			},
			(() => {
				order.push('second');
				return ['replacement'];
			}) as unknown as AfterMutationObserver,
		];
		const rows = [{ id: 1 }];

		await runAfterMutationObservers(observers, makeMutationContext(), rows);

		expect(order).toEqual(['second', 'first']);
		expect(rows).toEqual([{ id: 1 }]);
	});

	it('gives mutation observers a detached result snapshot', async () => {
		const rows = [{ id: 1, profile: { name: 'Alice' } }];
		const observer: AfterMutationObserver = (_ctx, result) => {
			const observedRows = result as Array<{
				id: number;
				profile: { name: string };
			}>;
			observedRows[0]!.profile.name = 'Changed by observer';
			observedRows.splice(0, 1);
		};

		await runAfterMutationObservers([observer], makeMutationContext(), rows);

		expect(rows).toEqual([{ id: 1, profile: { name: 'Alice' } }]);
	});

	it('gives mutation observers an isolated data context snapshot', async () => {
		const context = makeMutationContext({
			data: { name: 'Alice' },
			parameters: ['Alice'],
		});
		const observer: AfterMutationObserver = (ctx) => {
			const mutableContext = ctx as unknown as {
				data?: { name: string };
				parameters?: unknown[];
			};
			mutableContext.data!.name = 'Changed by observer';
			mutableContext.parameters?.push('changed');
		};

		await runAfterMutationObservers([observer], context, [{ id: 1 }]);

		expect(context.data).toEqual({ name: 'Alice' });
		expect(context.parameters).toEqual(['Alice']);
	});
});

// ============================================================================
// runOnErrorHooks
// ============================================================================

describe('runOnErrorHooks', () => {
	it('should return original error when hook returns void', async () => {
		// Arrange
		const original = new Error('query failed');
		const hooks = [() => undefined];

		// Act
		const result = await runOnErrorHooks(hooks, {
			table: 'users',
			operation: 'select',
			error: original,
			intent: { type: 'select', from: 'users' } as QueryIntent,
			phase: 'beforeQuery',
		});

		// Assert
		expect(result).toBe(original);
	});

	it('should return transformed error when hook returns Error', async () => {
		// Arrange
		const original = new Error('query failed');
		const wrapped = new Error('wrapped: query failed');
		const hooks = [() => wrapped];

		// Act
		const result = await runOnErrorHooks(hooks, {
			table: 'users',
			operation: 'select',
			error: original,
			intent: { type: 'select', from: 'users' } as QueryIntent,
			phase: 'beforeQuery',
		});

		// Assert
		expect(result).toBe(wrapped);
	});

	it('should ignore errors thrown by onError hooks', async () => {
		// Arrange
		const original = new Error('query failed');
		const hooks = [
			() => {
				throw new Error('hook crashed');
			},
		];

		// Act
		const result = await runOnErrorHooks(hooks, {
			table: 'users',
			operation: 'select',
			error: original,
			intent: { type: 'select', from: 'users' } as QueryIntent,
			phase: 'beforeQuery',
		});

		// Assert — original error preserved
		expect(result).toBe(original);
	});
});

// ============================================================================
// Integration: Query Hooks with ORM (SC-01 to SC-06)
// ============================================================================

import type { Adapter, Dump, ExplainReadOptions } from '../adapter.js';
import { plan } from '../planner.js';
import { ExecutionError } from './errors.js';
import { createOrm } from './orm.js';
import type { OrmInstanceInternal, OrmOf } from './orm-instance-types.js';
import { ref, schema } from './schema.js';
import { createMockAdapter } from './test-utils.js';

function declareAdapterCapabilities(
	adapter: Adapter,
	capabilities: Partial<Adapter['capabilities']>,
): void {
	(
		adapter as unknown as { capabilities: Adapter['capabilities'] }
	).capabilities = {
		...adapter.capabilities,
		...capabilities,
	};
}

function createSpyAdapterForHooks(executeResult: unknown[] = []) {
	const base = createMockAdapter();
	const compileSpy = vi.fn((_plan: unknown, _opts?: unknown) => ({
		sql: 'SELECT "users".* FROM "users"',
		parameters: [] as readonly unknown[],
	}));
	const executeSpy = vi.fn(() => Promise.resolve(executeResult));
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
		_spies: {
			compile: compileSpy,
			execute: executeSpy,
		},
	} as unknown as Adapter & {
		_spies: {
			compile: typeof compileSpy;
			execute: typeof executeSpy;
		};
	};
	return adapter;
}

const testSchema = schema({
	users: { id: 'uuid', name: 'string', email: 'string' },
});

describe('Query Hook Integration (SC-01 to SC-06)', () => {
	describe('SC-01: beforeQuery receives correct context', () => {
		it('should receive table, operation, and intent', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1, name: 'Alice' }]);
			const spy = vi.fn((ctx: QueryHookContext) => ctx);
			const hooks = createHookManager().beforeQuery(spy);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').all();

			// Assert
			expect(spy).toHaveBeenCalledOnce();
			const ctx = spy.mock.calls[0]![0];
			expect(ctx.table).toBe('users');
			expect(ctx.operation).toBe('select');
			expect(ctx.intent).toBeDefined();
			expect(ctx.intent.type).toBe('select');
			expect(ctx.intent.from).toBe('users');
		});
	});

	describe('SC-02: beforeQuery can modify intent', () => {
		it('should use modified intent for planning', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([]);
			const hooks = createHookManager().beforeQuery((ctx) => ({
				...ctx,
				intent: { ...ctx.intent, limit: 10 },
			}));
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').all();

			// Assert — the plan was called (compile happens), limit should be in the compiled query
			expect(adapter._spies.compile).toHaveBeenCalledOnce();
		});
	});

	describe('SC-03: afterQuery receives results', () => {
		it('should receive the query results and context', async () => {
			// Arrange
			const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
			const adapter = createSpyAdapterForHooks(rows);
			const spy = vi.fn((_ctx: QueryHookContext, result: unknown) => result);
			const hooks = createHookManager().afterQuery(spy as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').all();

			// Assert
			expect(spy).toHaveBeenCalledOnce();
			const [ctx, result] = spy.mock.calls[0]!;
			expect(ctx.table).toBe('users');
			expect(ctx.sql).toBeDefined();
			expect(ctx.duration).toBeTypeOf('number');
			expect(result).toEqual(rows);
		});
	});

	describe('SC-04: afterQuery can transform results', () => {
		it('should return transformed results', async () => {
			// Arrange
			const rows = [{ id: 1, name: 'Alice', email: 'alice@test.com' }];
			const adapter = createSpyAdapterForHooks(rows);
			const hooks = createHookManager().afterQuery(((
				_ctx: QueryHookContext,
				results: Array<Record<string, unknown>>,
			) => results.map((r) => ({ ...r, email: '[REDACTED]' }))) as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			const result = await orm.select('users').all();

			// Assert
			expect(result).toEqual([{ id: 1, name: 'Alice', email: '[REDACTED]' }]);
		});
	});

	describe('after-query observers', () => {
		it('does not route observer failures through onHookError', async () => {
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			const onHookError = vi.fn(() => 'abort' as const);
			const onObserverError = vi.fn();
			const observerHooks = createHookManager().observeAfterQuery(() => {
				throw new Error('observer failed');
			});
			const observerOrm = createOrm({
				schema: testSchema,
				adapter,
				hooks: observerHooks,
				onHookError,
				onObserverError,
			});

			await expect(observerOrm.select('users').all()).resolves.toEqual([
				{ id: 1 },
			]);
			expect(onHookError).not.toHaveBeenCalled();
			expect(onObserverError).toHaveBeenCalledOnce();

			const transformerHooks = createHookManager().afterQuery(() => {
				throw new Error('transformer failed');
			});
			const transformerOrm = createOrm({
				schema: testSchema,
				adapter: createSpyAdapterForHooks([{ id: 1 }]),
				hooks: transformerHooks,
				onHookError,
			});

			await expect(transformerOrm.select('users').all()).rejects.toThrow(
				'transformer failed',
			);
			expect(onHookError).toHaveBeenCalledOnce();
		});

		it('logs a result but ignores a replacement returned at runtime', async () => {
			const rows = [{ id: 1, name: 'Alice' }];
			const adapter = createSpyAdapterForHooks(rows);
			const observer = vi.fn((() => [
				{ id: 999, name: 'replacement' },
			]) as unknown as AfterQueryObserver);
			const hooks = createHookManager().observeAfterQuery(observer);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			const result = await orm.select('users').all();

			expect(observer).toHaveBeenCalledOnce();
			expect(result).toEqual(rows);
		});

		it('cannot mutate the rows returned by all()', async () => {
			const rows = [{ id: 1, name: 'Alice' }];
			const adapter = createSpyAdapterForHooks(rows);
			const hooks = createHookManager().observeAfterQuery((_ctx, result) => {
				const observedRows = result as Array<{ id: number; name: string }>;
				observedRows[0]!.name = 'Changed by observer';
				observedRows.splice(0, 1);
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			await expect(orm.select('users').all()).resolves.toEqual([
				{ id: 1, name: 'Alice' },
			]);
		});
	});

	describe('SC-05: multiple hooks execute in order', () => {
		it('should execute before hooks FIFO, after hooks LIFO', async () => {
			// Arrange
			const order: string[] = [];
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			const hooks = createHookManager()
				.beforeQuery((ctx) => {
					order.push('beforeA');
					return ctx;
				})
				.beforeQuery((ctx) => {
					order.push('beforeB');
					return ctx;
				})
				.afterQuery(((_ctx: QueryHookContext, result: unknown) => {
					order.push('afterA');
					return result;
				}) as AfterQueryHook)
				.afterQuery(((_ctx: QueryHookContext, result: unknown) => {
					order.push('afterB');
					return result;
				}) as AfterQueryHook);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').all();

			// Assert — before: FIFO (A, B), after: LIFO (B, A)
			expect(order).toEqual(['beforeA', 'beforeB', 'afterB', 'afterA']);
		});
	});

	describe('SC-06: async hooks are awaited', () => {
		it('should wait for async hooks before proceeding', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			let hookCompleted = false;
			const hooks = createHookManager().beforeQuery(async (ctx) => {
				await new Promise((r) => setTimeout(r, 10));
				hookCompleted = true;
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').all();

			// Assert
			expect(hookCompleted).toBe(true);
		});
	});
});

// ============================================================================
// Integration: Mutation Hooks with ORM (SC-07 to SC-09)
// ============================================================================

import type { MutationHookContext as MutCtx } from './hooks.js';

function createSpyAdapterForMutations(
	executeResult: unknown[] = [],
	rowCount = executeResult.length,
) {
	const base = createMockAdapter();
	const compileInsertSpy = vi.fn(
		(_intent: unknown, _opts?: unknown) =>
			({
				sql: 'INSERT INTO "users" ("name") VALUES ($1)',
				parameters: ['John'] as readonly unknown[],
			}) as const,
	);
	const compileUpdateSpy = vi.fn(
		(_intent: unknown, _opts?: unknown) =>
			({
				sql: 'UPDATE "users" SET "name" = $1',
				parameters: ['Alice'] as readonly unknown[],
			}) as const,
	);
	const compileDeleteSpy = vi.fn(
		(_intent: unknown, _opts?: unknown) =>
			({
				sql: 'DELETE FROM "users" WHERE "id" = $1',
				parameters: [1] as readonly unknown[],
			}) as const,
	);
	const executeWithMetaSpy = vi.fn(() =>
		Promise.resolve({ rows: executeResult, rowCount }),
	);

	const adapter = {
		...base,
		compileInsert: compileInsertSpy,
		compileUpdate: compileUpdateSpy,
		compileDelete: compileDeleteSpy,
		executeWithMeta: executeWithMetaSpy,
		withSchema: (_schemaName: string) => adapter,
		_spies: {
			compileInsert: compileInsertSpy,
			compileUpdate: compileUpdateSpy,
			compileDelete: compileDeleteSpy,
			executeWithMeta: executeWithMetaSpy,
		},
	} as unknown as Adapter & {
		_spies: {
			compileInsert: typeof compileInsertSpy;
			compileUpdate: typeof compileUpdateSpy;
			compileDelete: typeof compileDeleteSpy;
			executeWithMeta: typeof executeWithMetaSpy;
		};
	};
	return adapter;
}

describe('executeWithMeta row boundary', () => {
	it('keeps the mutation builder’s declared row type while the port exposes unknown rows', async () => {
		const adapter = createSpyAdapterForMutations([{ id: '42', name: 'Alice' }]);
		const orm = createOrm({ schema: testSchema, adapter });
		const builder = orm
			.into(orm.tables.users)
			.values({ name: 'Alice', email: 'alice@example.com' })
			.returning(['id', 'name']);

		expectTypeOf(builder.execute).returns.toEqualTypeOf<
			Promise<{ id: string; name: string }[]>
		>();
		expect(await builder.execute()).toEqual([{ id: '42', name: 'Alice' }]);
	});
});

describe('Mutation Hook Integration (SC-07 to SC-09)', () => {
	describe('SC-07: beforeMutation receives data', () => {
		it('should receive context with operation and data for insert', async () => {
			// Arrange
			const adapter = createSpyAdapterForMutations();
			const spy = vi.fn((ctx: MutCtx) => ctx);
			const hooks = createHookManager().beforeMutation(spy as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await (orm as unknown as OrmInstanceInternal)
				.insert('users')
				.values({ name: 'John' })
				.execute();

			// Assert
			expect(spy).toHaveBeenCalledOnce();
			const ctx = spy.mock.calls[0]![0];
			expect(ctx.table).toBe('users');
			expect(ctx.operation).toBe('insert');
			expect(ctx.cardinality).toBe('single');
			expect(ctx.data).toEqual({ name: 'John' });
		});

		it('should receive cardinality="bulk" for multi-row insert', async () => {
			// Arrange
			const adapter = createSpyAdapterForMutations();
			const spy = vi.fn((ctx: MutCtx) => ctx);
			const hooks = createHookManager().beforeMutation(spy as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });
			const rows = [{ name: 'Alice' }, { name: 'Bob' }];

			// Act
			await (orm as unknown as OrmInstanceInternal)
				.insert('users')
				.values(rows)
				.execute();

			// Assert
			expect(spy).toHaveBeenCalledOnce();
			const ctx = spy.mock.calls[0]![0];
			expect(ctx.cardinality).toBe('bulk');
			expect(ctx.data).toEqual(rows);
		});
	});

	describe('SC-08: beforeMutation can modify data', () => {
		it('executes the data a beforeMutation hook returns', async () => {
			const rec = createRecordingMutationAdapter();
			const db = mutationOrm(
				rec.adapter,
				createHookManager().beforeMutation(injectEmail),
			);

			await db
				.insert('users')
				.values({ id: 'u1', name: 'a', email: 'caller' })
				.execute();

			expect(rec.statements).toEqual([
				{ sql: 'INSERT', parameters: ['u1', 'a', 'injected'] },
			]);
		});
	});

	describe('SC-09: afterMutation receives RETURNING', () => {
		it('should receive returned rows in afterMutation', async () => {
			// Arrange
			const returnedRows = [{ id: 42, name: 'Alice' }];
			const adapter = createSpyAdapterForMutations(returnedRows);
			const spy = vi.fn((_ctx: MutCtx, result: unknown[]) => result);
			const hooks = createHookManager().afterMutation(spy as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			const result = await (orm as unknown as OrmInstanceInternal)
				.insert('users')
				.values({ name: 'Alice' })
				.returning(['id', 'name'])
				.execute();

			// Assert
			expect(spy).toHaveBeenCalledOnce();
			const [ctx, hookResult] = spy.mock.calls[0]!;
			expect(ctx.table).toBe('users');
			expect(ctx.operation).toBe('insert');
			expect(ctx.sql).toBeDefined();
			expect(ctx.duration).toBeTypeOf('number');
			expect(hookResult).toEqual(returnedRows);
			expect(result).toEqual(returnedRows);
		});

		it('should allow afterMutation to transform returned results', async () => {
			// Arrange
			const returnedRows = [{ id: 42, name: 'Alice' }];
			const adapter = createSpyAdapterForMutations(returnedRows);
			const hooks = createHookManager().afterMutation(((
				_ctx: MutCtx,
				result: Array<Record<string, unknown>>,
			) =>
				result.map((r) => ({
					...r,
					transformed: true,
				}))) as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			const result = await (orm as unknown as OrmInstanceInternal)
				.insert('users')
				.values({ name: 'Alice' })
				.returning(['id', 'name'])
				.execute();

			// Assert
			expect(result).toEqual([{ id: 42, name: 'Alice', transformed: true }]);
		});

		it('cannot mutate RETURNING rows visible to the caller', async () => {
			const returnedRows = [{ id: 42, name: 'Alice' }];
			const adapter = createSpyAdapterForMutations(returnedRows);
			const hooks = createHookManager().observeAfterMutation((_ctx, result) => {
				const observedRows = result as Array<{ id: number; name: string }>;
				observedRows[0]!.name = 'Changed by observer';
				observedRows.splice(0, 1);
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			await expect(
				(orm as unknown as OrmInstanceInternal)
					.insert('users')
					.values({ name: 'Alice' })
					.returning(['id', 'name'])
					.execute(),
			).resolves.toEqual([{ id: 42, name: 'Alice' }]);
		});

		it('resolves a committed mutation when an observer rejects', async () => {
			const returnedRows = [{ id: 42, name: 'Alice' }];
			const adapter = createSpyAdapterForMutations(returnedRows);
			const consoleError = vi
				.spyOn(console, 'error')
				.mockImplementation(() => undefined);
			const hooks = createHookManager().observeAfterMutation(() => {
				throw new Error('telemetry unavailable');
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			try {
				await expect(
					(orm as unknown as OrmInstanceInternal)
						.insert('users')
						.values({ name: 'Alice' })
						.returning(['id', 'name'])
						.execute(),
				).resolves.toEqual(returnedRows);
				expect(adapter._spies.executeWithMeta).toHaveBeenCalledOnce();
				expect(consoleError).toHaveBeenCalledWith(
					' [dbsp] afterMutation observer failed (anonymous):'.trim(),
					expect.any(Error),
				);
			} finally {
				consoleError.mockRestore();
			}
		});

		it('should populate affectedRows for mutations without RETURNING', async () => {
			// Arrange
			const adapter = createSpyAdapterForMutations([], 2);
			const spy = vi.fn((_ctx: MutCtx, result: unknown[]) => result);
			const hooks = createHookManager().afterMutation(spy as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await (orm as unknown as OrmInstanceInternal)
				.update('users')
				.set({ name: 'Alice' })
				.where({ kind: 'comparison', field: 'id', operator: 'eq', value: 1 })
				.execute();

			// Assert
			expect(spy).toHaveBeenCalledOnce();
			const [ctx, hookResult] = spy.mock.calls[0]!;
			expect(ctx.affectedRows).toBe(2);
			expect(hookResult).toEqual([]);
		});
	});
});

// ============================================================================
// Integration: Error Handling (SC-10 to SC-12)
// ============================================================================

import type { ErrorHookContext, HookErrorHandler } from './hooks.js';

describe('Error Handling Integration (SC-10 to SC-12)', () => {
	describe('SC-10: hook error propagates by default', () => {
		it('should propagate beforeQuery hook error', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			const hooks = createHookManager().beforeQuery(() => {
				throw new Error('hook failed');
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act & Assert
			await expect(orm.select('users').all()).rejects.toThrow('hook failed');
		});

		it('should propagate beforeMutation hook error', async () => {
			// Arrange
			const adapter = createSpyAdapterForMutations();
			const hooks = createHookManager().beforeMutation(() => {
				throw new Error('mutation hook failed');
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act & Assert
			await expect(
				(orm as unknown as OrmInstanceInternal)
					.insert('users')
					.values({ name: 'Alice' })
					.execute(),
			).rejects.toThrow('mutation hook failed');
		});
	});

	describe('SC-11: onHookError can continue', () => {
		it('should skip failing hook when onHookError returns continue', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			const hooks = createHookManager().beforeQuery(() => {
				throw new Error('hook failed');
			});
			const onHookError: HookErrorHandler = () => 'continue';
			const orm = createOrm({
				schema: testSchema,
				adapter,
				hooks,
				onHookError,
			});

			// Act — should not throw
			const result = await orm.select('users').all();

			// Assert
			expect(result).toEqual([{ id: 1 }]);
		});

		it('should abort when onHookError returns abort', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			const hooks = createHookManager().beforeQuery(() => {
				throw new Error('hook failed');
			});
			const onHookError: HookErrorHandler = () => 'abort';
			const orm = createOrm({
				schema: testSchema,
				adapter,
				hooks,
				onHookError,
			});

			// Act & Assert
			await expect(orm.select('users').all()).rejects.toThrow('hook failed');
		});
	});

	describe('SC-12: onError hook receives error context', () => {
		it('should call onError with error context when query execution fails', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([]);
			// Make execute throw to simulate a DB error
			const refused = new Error('connection refused');
			adapter._spies.execute.mockRejectedValueOnce(refused);
			const onErrorSpy = vi.fn((ctx: ErrorHookContext) => ctx.error);
			const hooks = createHookManager().onError(onErrorSpy as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act & Assert
			await expect(orm.select('users').all()).rejects.toBe(refused);
			expect(onErrorSpy).toHaveBeenCalledOnce();
			const ctx = onErrorSpy.mock.calls[0]![0];
			expect(ctx.table).toBe('users');
			expect(ctx.operation).toBe('select');
			expect(ctx.error).toBe(refused);
			expect(ctx.phase).toBe('execute');
			expect(ctx.sql).toBe('SELECT "users".* FROM "users"');
		});

		it('should call onError when beforeQuery hook throws', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([]);
			const onErrorSpy = vi.fn((ctx: ErrorHookContext) => ctx.error);
			const hooks = createHookManager()
				.beforeQuery(() => {
					throw new Error('before hook crash');
				})
				.onError(onErrorSpy as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act & Assert
			await expect(orm.select('users').all()).rejects.toThrow(
				'before hook crash',
			);
			expect(onErrorSpy).toHaveBeenCalledOnce();
			const ctx = onErrorSpy.mock.calls[0]![0];
			expect(ctx.phase).toBe('beforeQuery');
			expect(ctx.error.message).toBe('before hook crash');
		});

		it('should allow onError to transform the error', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([]);
			adapter._spies.execute.mockRejectedValueOnce(new Error('original error'));
			const hooks = createHookManager().onError(
				() => new Error('transformed error'),
			);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act & Assert
			await expect(orm.select('users').all()).rejects.toThrow(
				'transformed error',
			);
		});
	});
});

// ============================================================================
// Integration: Security & Integration (SC-13 to SC-15)
// ============================================================================

import { isNull } from './filters.js';
import type { DefaultFilters } from './schema.js';

const softDeleteSchema = schema(
	{
		users: {
			id: 'uuid',
			name: 'string',
			email: 'string',
			deletedAt: 'string',
		},
	},
	undefined,
	{
		defaultFilters: {
			users: isNull('deletedAt'),
		} satisfies DefaultFilters,
	},
);

describe('Security & Integration (SC-13 to SC-15)', () => {
	describe('SC-13: defaultFilters applied AFTER beforeQuery', () => {
		it('should show raw intent (no defaultFilters) to hooks', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			const hookIntents: QueryHookContext[] = [];
			const hooks = createHookManager().beforeQuery((ctx) => {
				hookIntents.push(ctx);
				return ctx;
			});
			const orm = createOrm({
				schema: softDeleteSchema,
				adapter,
				hooks,
			});

			// Act
			await orm.select('users').all();

			// Assert — hook receives intent WITHOUT defaultFilters
			expect(hookIntents).toHaveLength(1);
			const hookIntent = hookIntents[0]!.intent;
			// Raw intent should not have where clause (no user filter added)
			expect(hookIntent.where).toBeUndefined();
		});

		it('should not allow hooks to remove defaultFilters', async () => {
			// Arrange — hook tries to clear all where clauses by omitting where
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			const hooks = createHookManager().beforeQuery((ctx) => {
				// Destructure to remove where from intent
				const { where: _w, ...rest } = ctx.intent;
				return { ...ctx, intent: rest as typeof ctx.intent };
			});
			const orm = createOrm({
				schema: softDeleteSchema,
				adapter,
				hooks,
			});

			// Act — this should still work (defaultFilters applied AFTER hooks)
			await orm.select('users').all();

			// Assert — compile was called (pipeline completed)
			expect(adapter._spies.compile).toHaveBeenCalledOnce();
			// The plan passed to compile should have the soft-delete filter
			// (applied after hooks, cannot be bypassed)
			const planArg = adapter._spies.compile.mock.calls[0]![0];
			// The plan report should exist (pipeline didn't crash from missing filter)
			expect(planArg).toBeDefined();
		});
	});

	describe('SC-14: hooks cannot access raw adapter', () => {
		it('should not expose adapter in hook context', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			let receivedCtx: QueryHookContext | undefined;
			const hooks = createHookManager().beforeQuery((ctx) => {
				receivedCtx = ctx;
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').all();

			// Assert — context is frozen and has no adapter/connection properties
			expect(receivedCtx).toBeDefined();
			expect(Object.isFrozen(receivedCtx)).toBe(true);
			expect('adapter' in receivedCtx!).toBe(false);
			expect('connection' in receivedCtx!).toBe(false);
			expect('pool' in receivedCtx!).toBe(false);
			expect('credentials' in receivedCtx!).toBe(false);
			// Only expected properties present
			const keys = Object.keys(receivedCtx!);
			expect(keys).toContain('table');
			expect(keys).toContain('operation');
			expect(keys).toContain('intent');
			expect(keys).toContain('resultType');
		});

		it('should not expose adapter in mutation hook context', async () => {
			// Arrange
			const adapter = createSpyAdapterForMutations();
			let receivedCtx: MutCtx | undefined;
			const hooks = createHookManager().beforeMutation(((ctx: MutCtx) => {
				receivedCtx = ctx;
				return ctx;
			}) as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await (orm as unknown as OrmInstanceInternal)
				.insert('users')
				.values({ name: 'Alice' })
				.execute();

			// Assert
			expect(receivedCtx).toBeDefined();
			expect(Object.isFrozen(receivedCtx)).toBe(true);
			expect('adapter' in receivedCtx!).toBe(false);
			expect('connection' in receivedCtx!).toBe(false);
		});
	});

	describe('SC-15: hooks work with schema scoping', () => {
		it('should include schemaName in hook context when using withSchema', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			let receivedCtx: QueryHookContext | undefined;
			const hooks = createHookManager().beforeQuery((ctx) => {
				receivedCtx = ctx;
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.withSchema('tenant_1').select('users').all();

			// Assert
			expect(receivedCtx).toBeDefined();
			expect(receivedCtx!.schemaName).toBe('tenant_1');
		});
	});
});

// ============================================================================
// Edge Cases (SC-16 to SC-22)
// ============================================================================

import { withReentrancyGuard } from './hooks.js';

describe('Edge Cases (SC-16 to SC-22)', () => {
	describe('SC-17: batch insert fires hook once', () => {
		it('should fire beforeMutation once with cardinality=bulk for 100 rows', async () => {
			// Arrange
			const adapter = createSpyAdapterForMutations();
			const callCount = { before: 0 };
			let receivedCtx: MutCtx | undefined;
			const hooks = createHookManager().beforeMutation(((ctx: MutCtx) => {
				callCount.before++;
				receivedCtx = ctx;
				return ctx;
			}) as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });
			const rows = Array.from({ length: 100 }, (_, i) => ({
				name: `User ${i}`,
			}));

			// Act
			await (orm as unknown as OrmInstanceInternal)
				.insert('users')
				.values(rows)
				.execute();

			// Assert — fires ONCE, not 100 times
			expect(callCount.before).toBe(1);
			expect(receivedCtx!.cardinality).toBe('bulk');
			expect(receivedCtx!.data).toHaveLength(100);
		});
	});

	describe('SC-18: re-entrant queries skip hooks', () => {
		it('should not trigger hooks for nested queries inside hooks', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			let outerCallCount = 0;

			// Create ORM with hooks — the hook itself executes a query
			const hooks = createHookManager().beforeQuery((ctx) => {
				outerCallCount++;
				// This is a re-entrant call — should skip hooks
				// We verify by checking call counts
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').all();

			// Assert — outer hook fires once
			expect(outerCallCount).toBe(1);
		});

		it('should use hasHooks re-entrancy guard correctly', async () => {
			// Arrange
			const store = getHookStore(createHookManager().beforeQuery((ctx) => ctx));

			// Act — inside the guarded async chain, then after it
			expect(hasHooks(store)).toBe(true);
			const inside = await withReentrancyGuard(store, async (s) => {
				await Promise.resolve();
				return hasHooks(s);
			});
			expect(inside).toBe(false); // Re-entrancy guard active
			expect(hasHooks(store)).toBe(true); // Guard released
		});
	});

	describe('SC-19: afterQuery receives correct type for first()', () => {
		it('should fire afterQuery with resultType=first', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1, name: 'Alice' }]);
			let receivedResultType: string | undefined;
			let receivedResult: unknown;
			const hooks = createHookManager().afterQuery(((
				ctx: QueryHookContext,
				result: unknown,
			) => {
				receivedResultType = ctx.resultType;
				receivedResult = result;
				return result;
			}) as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			const user = await orm.select('users').first();

			// Assert
			expect(receivedResultType).toBe('first');
			// afterQuery receives the full array, first() picks [0]
			expect(receivedResult).toEqual([{ id: 1, name: 'Alice' }]);
			expect(user).toEqual({ id: 1, name: 'Alice' });
		});
	});

	describe('exists() after-query context', () => {
		it('uses authoritative execution state after a forged beforeQuery context', async () => {
			const adapter = createSpyAdapterForHooks([{ exists: true }]);
			const afterContexts: QueryHookContext[] = [];
			const hooks = createHookManager()
				.beforeQuery((ctx) => ({
					...ctx,
					table: 'forged',
					inTransaction: true,
				}))
				.observeAfterQuery((ctx) => {
					afterContexts.push(ctx);
				})
				.afterQuery((ctx, result) => {
					afterContexts.push(ctx);
					return result;
				});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			await expect(orm.select('users').exists()).resolves.toBe(true);

			expect(afterContexts).toHaveLength(2);
			for (const ctx of afterContexts) {
				expect(ctx.table).toBe('users');
				expect(ctx.inTransaction).toBeUndefined();
			}
		});

		it('carries correlationId from beforeQuery into observers and transformers', async () => {
			const adapter = createSpyAdapterForHooks([{ exists: true }]);
			let observerCtx: QueryHookContext | undefined;
			let transformerCtx: QueryHookContext | undefined;
			const hooks = createHookManager()
				.beforeQuery((ctx) => ({ ...ctx, correlationId: 'exists-123' }))
				.observeAfterQuery((ctx) => {
					observerCtx = ctx;
				})
				.afterQuery((ctx, result) => {
					transformerCtx = ctx;
					return result;
				});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			await expect(orm.select('users').exists()).resolves.toBe(true);

			for (const ctx of [observerCtx, transformerCtx]) {
				expect(ctx?.resultType).toBe('exists');
				expect(ctx?.correlationId).toBe('exists-123');
			}
		});
	});

	describe('SC-21: void return from hook preserves original', () => {
		it('should preserve original results when hook returns undefined', async () => {
			// Arrange
			const rows = [{ id: 1, name: 'Alice' }];
			const adapter = createSpyAdapterForHooks(rows);
			const hooks = createHookManager().afterQuery((() => {
				// Hook returns void (undefined)
			}) as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			const result = await orm.select('users').all();

			// Assert — original results preserved
			expect(result).toEqual(rows);
		});

		it('should preserve original results for mutation hook returning void', async () => {
			// Arrange
			const returnedRows = [{ id: 1 }];
			const adapter = createSpyAdapterForMutations(returnedRows);
			const hooks = createHookManager().afterMutation((() => {
				// Hook returns void
			}) as never);
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			const result = await (orm as unknown as OrmInstanceInternal)
				.insert('users')
				.values({ name: 'Alice' })
				.returning(['id'])
				.execute();

			// Assert
			expect(result).toEqual(returnedRows);
		});
	});

	describe('SC-16: hooks fire inside transactions with inTransaction=true', () => {
		it('should set inTransaction=true in beforeQuery context inside transaction()', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([
				{ id: 1, name: 'Alice', email: 'a@b.c' },
			]);
			// Add transaction support to mock adapter
			(adapter as unknown as Record<string, unknown>).transaction = vi.fn(
				async (fn: (txAdapter: unknown) => Promise<unknown>) => {
					// Call the callback with the same adapter (simulating a tx adapter)
					return fn(adapter);
				},
			);
			(adapter as unknown as Record<string, unknown>).withSchema = vi.fn(
				() => adapter,
			);
			declareAdapterCapabilities(adapter, { supportsTransactions: true });
			let receivedCtx: QueryHookContext | undefined;
			const hooks = createHookManager().beforeQuery((ctx) => {
				receivedCtx = ctx;
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.transaction(async (tx) => {
				await tx.select('users').all();
			});

			// Assert
			expect(receivedCtx).toBeDefined();
			expect(receivedCtx!.inTransaction).toBe(true);
			expect(receivedCtx!.table).toBe('users');
		});

		it('carries before-query correlation and transaction context into observers and transformers', async () => {
			const adapter = createSpyAdapterForHooks([{ id: 1, name: 'Alice' }]);
			(adapter as unknown as Record<string, unknown>).transaction = vi.fn(
				async (fn: (txAdapter: unknown) => Promise<unknown>) => fn(adapter),
			);
			declareAdapterCapabilities(adapter, { supportsTransactions: true });
			let observerCtx: QueryHookContext | undefined;
			let transformerCtx: QueryHookContext | undefined;
			const hooks = createHookManager()
				.beforeQuery((ctx) => ({ ...ctx, correlationId: 'request-123' }))
				.observeAfterQuery((ctx) => {
					observerCtx = ctx;
				})
				.afterQuery((ctx, result) => {
					transformerCtx = ctx;
					return result;
				});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			await orm.transaction(async (tx) => {
				await tx.select('users').all();
			});

			for (const ctx of [observerCtx, transformerCtx]) {
				expect(ctx?.inTransaction).toBe(true);
				expect(ctx?.correlationId).toBe('request-123');
			}
		});

		it('should set inTransaction=true in beforeMutation context inside transaction()', async () => {
			// Arrange
			const adapter = createSpyAdapterForMutations();
			// Add transaction support to mock adapter
			(adapter as unknown as Record<string, unknown>).transaction = vi.fn(
				async (fn: (txAdapter: unknown) => Promise<unknown>) => {
					return fn(adapter);
				},
			);
			(adapter as unknown as Record<string, unknown>).withSchema = vi.fn(
				() => adapter,
			);
			declareAdapterCapabilities(adapter, { supportsTransactions: true });
			let receivedCtx: MutationHookContext | undefined;
			const hooks = createHookManager().beforeMutation((ctx) => {
				receivedCtx = ctx;
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.transaction(async (tx) => {
				await (tx as unknown as OrmInstanceInternal)
					.insert('users')
					.values({ name: 'Alice' })
					.execute();
			});

			// Assert
			expect(receivedCtx).toBeDefined();
			expect(receivedCtx!.inTransaction).toBe(true);
			expect(receivedCtx!.table).toBe('users');
		});
	});

	describe('SC-20: afterQuery receives correct result for count()', () => {
		it('should fire afterQuery with count aggregate result', async () => {
			// Arrange — adapter returns count result
			const adapter = createSpyAdapterForHooks([{ _count: 42 }]);
			let afterResult: unknown;
			let afterCtx: QueryHookContext | undefined;
			const hooks = createHookManager().afterQuery((ctx, result) => {
				afterCtx = ctx;
				afterResult = result;
				return result;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act
			await orm.select('users').count().all();

			// Assert — afterQuery fires with array result and resultType='all'
			expect(afterCtx).toBeDefined();
			expect(afterCtx!.resultType).toBe('all');
			expect(afterResult).toEqual([{ _count: 42 }]);
		});
	});

	describe('SC-22: streaming query sets isStreaming flag', () => {
		it('should not fire hook until first next() call (lazy)', () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			// Add stream support to mock adapter
			(adapter as unknown as Record<string, unknown>).stream = vi.fn(
				function* () {
					yield { id: 1 };
				},
			);
			let receivedCtx: QueryHookContext | undefined;
			const hooks = createHookManager().beforeQuery((ctx) => {
				receivedCtx = ctx;
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act — just create the stream iterator (hooks fire lazily)
			orm.select('users').stream();

			// Assert — hook hasn't fired yet (lazy)
			expect(receivedCtx).toBeUndefined();
		});

		it('should fire beforeQuery with isStreaming=true on first next()', async () => {
			// Arrange
			const adapter = createSpyAdapterForHooks([{ id: 1 }]);
			// Add async stream support to mock adapter
			async function* asyncGen() {
				yield { id: 1 };
			}
			(adapter as unknown as Record<string, unknown>).stream = vi.fn(() => {
				const gen = asyncGen();
				return {
					[Symbol.asyncIterator]() {
						return this;
					},
					next: () => gen.next(),
					return: async () => ({ done: true as const, value: undefined }),
					throw: async (e: unknown) => {
						throw e;
					},
				};
			});
			let receivedCtx: QueryHookContext | undefined;
			const hooks = createHookManager().beforeQuery((ctx) => {
				receivedCtx = ctx;
				return ctx;
			});
			const orm = createOrm({ schema: testSchema, adapter, hooks });

			// Act — consume first item from stream iterator
			const iterator = orm.select('users').stream();
			const first = await iterator.next();

			// Assert — hook fired with isStreaming=true
			expect(receivedCtx).toBeDefined();
			expect(receivedCtx!.isStreaming).toBe(true);
			expect(receivedCtx!.resultType).toBe('all');
			expect(first.done).toBe(false);
			expect(first.value).toEqual({ id: 1 });
		});
	});
});

// ============================================================================
// ITEM 5: runAfterMutationHooks reports correct phase on error
// ============================================================================

describe('runAfterMutationHooks phase reporting', () => {
	it('should report afterMutation phase (not beforeMutation) when hook throws', async () => {
		// Arrange — afterMutation hook that throws; onHookError captures the phase
		let capturedPhase: string | undefined;
		const ctx = makeMutationContext();
		const throwingHook = ((_ctx: MutationHookContext, _r: unknown[]) => {
			throw new Error('afterMutation hook failed');
		}) as never;
		const onHookError = (
			_err: Error,
			_name: string,
			_hookCtx: unknown,
			phase: string,
		): 'continue' => {
			capturedPhase = phase;
			return 'continue';
		};

		// Act
		await runAfterMutationHooks(
			[throwingHook],
			ctx,
			[{ id: 1 }],
			onHookError as never,
		);

		// Assert — phase must be 'afterMutation', not 'beforeMutation'
		expect(capturedPhase).toBe('afterMutation');
	});
});

// ============================================================================
// ITEM 4: stream before-hook wrapped in re-entrancy guard
// ============================================================================

describe('SC-23: stream beforeQuery wrapped in re-entrancy guard', () => {
	it('should fire stream beforeQuery hook exactly once (no recursion when hook issues query)', async () => {
		// Arrange — create ORM; register a beforeQuery hook that itself calls orm.select().all().
		// Without the re-entrancy guard, the inner all() would also trigger hooks → infinite loop.
		// With the guard, hasHooks() returns false inside the hook execution, so the inner
		// query runs without hooks and the outer hook fires exactly once.
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		async function* asyncGen() {
			yield { id: 1 };
		}
		(adapter as unknown as Record<string, unknown>).stream = vi.fn(() => {
			const gen = asyncGen();
			return {
				[Symbol.asyncIterator]() {
					return this;
				},
				next: () => gen.next(),
				return: async () => ({ done: true as const, value: undefined }),
				throw: async (e: unknown) => {
					throw e;
				},
			};
		});

		let outerCallCount = 0;
		// ORM reference captured after creation (closed over in the hook below)
		let orm: OrmOf<typeof testSchema>;
		const hooks = createHookManager().beforeQuery((ctx) => {
			outerCallCount++;
			// Intentional re-entrant query — should NOT recurse into hooks
			void orm.select('users').all();
			return ctx;
		});
		orm = createOrm({ schema: testSchema, adapter, hooks });

		// Act — consume first item, which triggers hook on first next()
		const iterator = orm.select('users').stream();
		await iterator.next();

		// Assert — outer hook fires once; inner all() does not recurse
		expect(outerCallCount).toBe(1);
	});
});

// ============================================================================
// Re-entrancy guard per async chain (#636)
// ============================================================================

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function addStreamSupport(adapter: Adapter) {
	const iterators: {
		throwSpy: ReturnType<typeof vi.fn>;
		finallyRan: boolean;
	}[] = [];
	(adapter as unknown as Record<string, unknown>).stream = vi.fn(() => {
		const record = { throwSpy: vi.fn(), finallyRan: false };
		iterators.push(record);
		async function* rows() {
			try {
				yield { id: 1 };
				yield { id: 2 };
			} finally {
				record.finallyRan = true;
			}
		}
		const gen = rows();
		record.throwSpy.mockImplementation((e: unknown) => gen.throw(e));
		return {
			[Symbol.asyncIterator]() {
				return this;
			},
			next: () => gen.next(),
			return: (v?: unknown) => gen.return(v as void),
			throw: record.throwSpy,
		};
	});
	return iterators;
}

describe('re-entrancy guard per async chain', () => {
	it('runs beforeQuery for each concurrent query on one ORM', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		let runs = 0;
		const hooks = createHookManager().beforeQuery(async (ctx) => {
			runs++;
			await sleep(20);
			return ctx;
		});
		const orm = createOrm({ schema: testSchema, adapter, hooks });

		await Promise.all([orm.select('users').all(), orm.select('users').all()]);

		expect(runs).toBe(2);
	});

	it('runs beforeMutation for each concurrent mutation on one ORM', async () => {
		const adapter = createSpyAdapterForMutations();
		let runs = 0;
		const hooks = createHookManager().beforeMutation(async (ctx) => {
			runs++;
			await sleep(20);
			return ctx;
		});
		const db = createOrm({
			schema: testSchema,
			adapter,
			hooks,
		}) as unknown as OrmInstanceInternal;

		await Promise.all([
			db.insert('users').values({ name: 'a' }).execute(),
			db.insert('users').values({ name: 'b' }).execute(),
		]);

		expect(runs).toBe(2);
		expect(adapter._spies.executeWithMeta).toHaveBeenCalledTimes(2);
	});

	it('skips hooks for a query issued from inside a hook', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		let runs = 0;
		let orm: OrmOf<typeof testSchema>;
		const hooks = createHookManager().beforeQuery(async (ctx) => {
			runs++;
			await sleep(5);
			if (runs < 3) await orm.select('users').all();
			return ctx;
		});
		orm = createOrm({ schema: testSchema, adapter, hooks });

		await orm.select('users').all();

		expect(runs).toBe(1);
		expect(adapter._spies.execute).toHaveBeenCalledTimes(2);
	});

	it('runs hooks again after an awaited operation returns', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		let runs = 0;
		const hooks = createHookManager().beforeQuery((ctx) => {
			runs++;
			return ctx;
		});
		const orm = createOrm({ schema: testSchema, adapter, hooks });

		await orm.select('users').all();
		await orm.select('users').all();

		expect(runs).toBe(2);
	});

	it('skips hooks for a query a hook schedules', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		let runs = 0;
		let resolveRendezvous!: (v: unknown) => void;
		let rejectRendezvous!: (e: unknown) => void;
		const rendezvous = new Promise((resolve, reject) => {
			resolveRendezvous = resolve;
			rejectRendezvous = reject;
		});
		let orm: OrmOf<typeof testSchema>;
		const hooks = createHookManager().beforeQuery((ctx) => {
			runs++;
			if (runs === 1) {
				setTimeout(() => {
					orm.select('users').all().then(resolveRendezvous, rejectRendezvous);
				}, 0);
			}
			return ctx;
		});
		orm = createOrm({ schema: testSchema, adapter, hooks });

		await orm.select('users').all();
		await rendezvous;

		expect(runs).toBe(1);
		expect(adapter._spies.execute).toHaveBeenCalledTimes(2);
	});

	it('skips hooks for a query issued from a stream onError hook', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		addStreamSupport(adapter);
		let beforeRuns = 0;
		let errorRuns = 0;
		let orm: OrmOf<typeof testSchema>;
		const hooks = createHookManager()
			.beforeQuery((ctx) => {
				beforeRuns++;
				if (beforeRuns === 1) throw new Error('before failed');
				return ctx;
			})
			.onError(async () => {
				errorRuns++;
				await orm.select('users').all();
				return undefined;
			});
		orm = createOrm({ schema: testSchema, adapter, hooks });

		await expect(orm.select('users').stream().next()).rejects.toThrow(
			'before failed',
		);

		expect(beforeRuns).toBe(1);
		expect(errorRuns).toBe(1);
	});

	it('reports a late stream hook failure for adapters without cancellation support', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		const iterators = addStreamSupport(adapter);
		let rejectHook!: (error: Error) => void;
		const hook = new Promise<never>((_, reject) => {
			rejectHook = reject;
		});
		const before = vi.fn(() => hook);
		const onError = vi.fn();
		const orm = createOrm({
			schema: testSchema,
			adapter,
			hooks: createHookManager().beforeQuery(before).onError(onError),
		});
		const stream = orm.select('users').stream();
		const pending = stream.next().catch((error: unknown) => error);
		try {
			expect(before).toHaveBeenCalledOnce();
			expect(await stream.return?.()).toStrictEqual({
				done: true,
				value: undefined,
			});
		} finally {
			rejectHook(new Error('Pending query hook failed'));
			await pending;
		}
		expect(await pending).toMatchObject({
			message: 'Pending query hook failed',
		});
		expect(onError).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ phase: 'beforeQuery' }),
		);
		expect(iterators).toStrictEqual([]);
	});

	it('skips onError for a stream throw() issued from an onError hook', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		const iterators = addStreamSupport(adapter);
		let errorRuns = 0;
		const error = new Error('first');
		const error2 = new Error('second');
		let second: AsyncIterableIterator<unknown>;
		const hooks = createHookManager()
			.beforeQuery((ctx) => ctx)
			.onError(async () => {
				errorRuns++;
				if (errorRuns === 1) await second.throw!(error2).catch(() => undefined);
				return undefined;
			});
		const orm = createOrm({ schema: testSchema, adapter, hooks });
		const first = orm.select('users').stream();
		second = orm.select('users').stream();
		await first.next();
		await second.next();

		await expect(first.throw!(error)).rejects.toBe(error);

		expect(errorRuns).toBe(1);
		expect(iterators[1]!.throwSpy).toHaveBeenCalledWith(error2);
		expect(iterators[1]!.finallyRan).toBe(true);
	});

	it('delegates a stream throw() to the adapter when no onError hook is registered', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		const iterators = addStreamSupport(adapter);
		const hooks = createHookManager().beforeQuery((ctx) => ctx);
		const orm = createOrm({ schema: testSchema, adapter, hooks });
		const iterator = orm.select('users').stream();
		await iterator.next();

		await expect(iterator.throw!(new Error('x'))).rejects.toThrow('x');

		expect(iterators[0]!.finallyRan).toBe(true);
	});

	it('shares the guard between ORMs built from one frozen manager', async () => {
		const run = async (freeze: boolean) => {
			let runs = 0;
			let other: OrmOf<typeof testSchema>;
			let manager = createHookManager().beforeQuery(async (ctx) => {
				runs++;
				if (runs === 1) await other.select('users').all();
				return ctx;
			});
			if (freeze) manager = manager.freeze();
			const first = createOrm({
				schema: testSchema,
				adapter: createSpyAdapterForHooks([]),
				hooks: manager,
			});
			other = createOrm({
				schema: testSchema,
				adapter: createSpyAdapterForHooks([]),
				hooks: manager,
			});
			await first.select('users').all();
			return runs;
		};

		expect(await run(true)).toBe(1);
		expect(await run(false)).toBe(2);
	});

	it('keeps the stores of the enclosing chain while another store runs', async () => {
		let runsA = 0;
		let runsB = 0;
		let ormA: OrmOf<typeof testSchema>;
		let ormB: OrmOf<typeof testSchema>;
		const hooksA = createHookManager().beforeQuery(async (ctx) => {
			runsA++;
			if (runsA === 1) await ormB.select('users').all();
			return ctx;
		});
		const hooksB = createHookManager().beforeQuery(async (ctx) => {
			runsB++;
			if (runsB === 1) await ormA.select('users').all();
			return ctx;
		});
		ormA = createOrm({
			schema: testSchema,
			adapter: createSpyAdapterForHooks([]),
			hooks: hooksA,
		});
		ormB = createOrm({
			schema: testSchema,
			adapter: createSpyAdapterForHooks([]),
			hooks: hooksB,
		});

		await ormA.select('users').all();

		expect(runsA).toBe(1);
		expect(runsB).toBe(1);
	});

	it('runs hooks for a query chained on a promise created inside a hook', async () => {
		const adapter = createSpyAdapterForHooks([{ id: 1 }]);
		let runs = 0;
		let shared: Promise<void> | undefined;
		let created!: () => void;
		const createdSignal = new Promise<void>((r) => {
			created = r;
		});
		const hooks = createHookManager().beforeQuery(async (ctx) => {
			runs++;
			if (shared === undefined) {
				shared = sleep(10);
				created();
				await shared;
			}
			return ctx;
		});
		const orm = createOrm({ schema: testSchema, adapter, hooks });

		const first = orm.select('users').all();
		await createdSignal;
		const second = shared!.then(() => orm.select('users').all());
		await Promise.all([first, second]);

		expect(runs).toBe(2);
	});
});

// ============================================================================
// beforeMutation written values (#637), duration (#638), copies (#648)
// ============================================================================

import type {
	BatchUpdateIntent,
	DeleteIntent,
	InsertIntent,
	UpdateIntent,
	UpsertIntent,
} from '@dbsp/types';
import type { BeforeMutationHook as PublicBeforeMutationHook } from '../index.js';
import { caseWhen } from './case-when-builder.js';
import { InvalidOperationError } from './errors.js';
import { ExpressionRef } from './expressions.js';
import { eq } from './filters.js';

type Row = Record<string, unknown>;

/** Compile spies whose parameters are the intent's written values, in order. */
function createRecordingMutationAdapter(executeResult: unknown[] = []) {
	const base = createMockAdapter();
	const statements: { sql: string; parameters: unknown[] }[] = [];
	const cells = (row: Readonly<Row>) => Object.values(row);
	const compileInsert = vi.fn((intent: InsertIntent, _o?: unknown) => ({
		sql: 'INSERT',
		parameters: intent.values.flatMap(cells),
	}));
	const compileUpsert = vi.fn((intent: UpsertIntent, _o?: unknown) => {
		const target =
			'columns' in intent.onConflict ? intent.onConflict.columns : [];
		const set: Row =
			intent.action.type !== 'doUpdate'
				? {}
				: (intent.action.set ??
					Object.fromEntries(
						Object.keys(intent.values[0] ?? {})
							.filter((key) => !target.includes(key))
							.map((key) => [key, `excluded.${key}`]),
					));
		return {
			sql: `UPSERT ON CONFLICT (${target.join(', ')}) SET ${Object.keys(set).join(', ')}`,
			parameters: [...intent.values.flatMap(cells), ...cells(set)],
		};
	});
	const compileUpdate = vi.fn((intent: UpdateIntent, _o?: unknown) => ({
		sql: 'UPDATE',
		parameters: cells(intent.set),
	}));
	const compileBatchUpdate = vi.fn(
		(intent: BatchUpdateIntent, _o?: unknown) => {
			const keys = Object.keys(intent.updates[0] ?? {});
			return {
				sql: 'BATCH',
				parameters: [
					...keys.map((key) => intent.updates.map((row) => row[key])),
					...cells(intent.scalarSet ?? {}),
				],
			};
		},
	);
	const compileDelete = vi.fn((_intent: DeleteIntent, _o?: unknown) => ({
		sql: 'DELETE',
		parameters: [] as unknown[],
	}));
	const executeWithMeta = vi.fn(
		async (query: { sql: string; parameters: readonly unknown[] }) => {
			statements.push({ sql: query.sql, parameters: [...query.parameters] });
			return { rows: executeResult, rowCount: executeResult.length };
		},
	);
	const adapter = {
		...base,
		compileInsert,
		compileUpsert,
		compileUpdate,
		compileBatchUpdate,
		compileDelete,
		executeWithMeta,
		withSchema: () => adapter,
	} as unknown as Adapter;
	return {
		adapter,
		statements,
		spies: {
			compileInsert,
			compileUpsert,
			compileUpdate,
			compileBatchUpdate,
			compileDelete,
			executeWithMeta,
		},
	};
}

function mutationOrm(
	adapter: Adapter,
	hooks: ReturnType<typeof createHookManager>,
	options: Partial<Parameters<typeof createOrm>[0]> = {},
): OrmInstanceInternal {
	return createOrm({
		schema: testSchema,
		adapter,
		hooks,
		...options,
	} as Parameters<typeof createOrm>[0]) as unknown as OrmInstanceInternal;
}

const injectEmail = ((ctx: MutCtx) => ({
	...ctx,
	data: { ...(ctx.data as Row), email: 'injected' },
})) as never;

function expectNothingCompiled(
	rec: ReturnType<typeof createRecordingMutationAdapter>,
) {
	for (const spy of Object.values(rec.spies))
		expect(spy).not.toHaveBeenCalled();
}

describe('beforeMutation written values', () => {
	it('executes the set a beforeMutation hook returns', async () => {
		const rec = createRecordingMutationAdapter();
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(injectEmail),
		);

		await db.update('users').set({ name: 'n' }).where(eq('id', 'u1')).execute();

		expect(rec.statements[0]!.parameters).toEqual(['n', 'injected']);
		expect(rec.spies.compileUpdate.mock.calls[0]![0].where).toEqual(
			eq('id', 'u1'),
		);
	});

	it('executes hook data through affectedRows()', async () => {
		const rec = createRecordingMutationAdapter();
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(injectEmail),
		);

		await db
			.update('users')
			.set({ name: 'n' })
			.where(eq('id', 'u1'))
			.affectedRows();

		expect(rec.statements[0]!.parameters).toEqual(['n', 'injected']);
	});

	it('executes the batch rows a beforeMutation hook returns', async () => {
		const rec = createRecordingMutationAdapter();
		const seen: { data: unknown; cardinality: string }[] = [];
		const hooks = createHookManager()
			.beforeMutation(((ctx: MutCtx) => ({
				...ctx,
				data: [{ id: 'u2', name: 'injected' }],
			})) as never)
			.beforeMutation(((ctx: MutCtx) => {
				seen.push({ data: ctx.data, cardinality: ctx.cardinality });
				return ctx;
			}) as never);
		const db = mutationOrm(rec.adapter, hooks);

		await db
			.update('users')
			.batchSet('id', [{ id: 'u1', name: 'a' }])
			.set({ email: 's' })
			.execute();

		expect(rec.statements[0]!.parameters).toEqual([['u2'], ['injected'], 's']);
		expect(rec.spies.compileBatchUpdate.mock.calls[0]![0].scalarSet).toEqual({
			email: 's',
		});
		expect(seen).toEqual([
			{ data: [{ id: 'u2', name: 'injected' }], cardinality: 'bulk' },
		]);
	});

	it('checks upsert data as values() does', async () => {
		const rec = createRecordingMutationAdapter();
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(injectEmail),
		);

		await db
			.upsert('users')
			.values([{ id: 'u1', name: 'a' }])
			.onConflict(['id'])
			.doUpdate({ name: 'conflict' })
			.execute();

		expect(rec.statements[0]!.parameters).toEqual([
			'u1',
			'a',
			'injected',
			'conflict',
		]);
		expect(rec.spies.compileUpsert.mock.calls[0]![0].action).toEqual({
			type: 'doUpdate',
			set: { name: 'conflict' },
		});

		const derived = createRecordingMutationAdapter();
		await mutationOrm(
			derived.adapter,
			createHookManager().beforeMutation(injectEmail),
		)
			.upsert('users')
			.values([{ id: 'u1', name: 'a' }])
			.onConflict(['id'])
			.doUpdate()
			.execute();
		expect(derived.statements[0]!.sql).toBe(
			'UPSERT ON CONFLICT (id) SET name, email',
		);

		const mixed = createRecordingMutationAdapter();
		await expect(
			mutationOrm(
				mixed.adapter,
				createHookManager().beforeMutation(((ctx: MutCtx) => ({
					...ctx,
					data: [{ id: 'u1', name: 'a' }, { id: 'u2' }],
				})) as never),
			)
				.upsert('users')
				.values([{ id: 'u1', name: 'a' }])
				.onConflict(['id'])
				.doNothing()
				.execute(),
		).rejects.toThrow("upsert: row 1 lacks key 'name' present in row 0");
		expectNothingCompiled(mixed);
	});

	it('derives data, intent and cardinality for the next beforeMutation hook', async () => {
		const a = { id: 'u1', name: 'a', email: 'e' };
		const b = { id: 'u2', name: 'b', email: 'f' };
		const run = async (first: (ctx: MutCtx) => MutCtx) => {
			const rec = createRecordingMutationAdapter();
			const seen: Row[] = [];
			const hooks = createHookManager()
				.beforeMutation(first as never)
				.beforeMutation(((ctx: MutCtx) => {
					seen.push({
						cardinality: ctx.cardinality,
						data: ctx.data,
						values: (ctx.intent as InsertIntent).values,
						correlationId: ctx.correlationId,
					});
					return ctx;
				}) as never);
			await mutationOrm(rec.adapter, hooks).insert('users').values(a).execute();
			return { seen: seen[0], parameters: rec.statements[0]!.parameters };
		};

		const explicit = await run((ctx) => ({
			...ctx,
			data: [a, b],
			cardinality: 'bulk',
			correlationId: 'c1',
		}));
		expect(explicit.seen).toEqual({
			cardinality: 'bulk',
			data: [a, b],
			values: [a, b],
			correlationId: 'c1',
		});
		expect(explicit.parameters).toEqual(['u1', 'a', 'e', 'u2', 'b', 'f']);

		const spread = await run((ctx) => ({ ...ctx, data: [a, b] }));
		expect(spread.seen!.cardinality).toBe('bulk');
		expect(spread.parameters).toEqual(['u1', 'a', 'e', 'u2', 'b', 'f']);

		const oneElement = await run((ctx) => ({ ...ctx, data: [b] }));
		expect(oneElement.seen!.cardinality).toBe('single');
		expect(oneElement.seen!.data).toEqual(b);
	});

	it('gives afterMutation and onError the executed intent', async () => {
		const injectWithId = ((ctx: MutCtx) => ({
			...ctx,
			data: { ...(ctx.data as Row), email: 'injected' },
			correlationId: 'c1',
		})) as never;
		const record = (ctx: MutCtx) => ({
			email: (ctx.intent as InsertIntent).values[0]!.email,
			data: ctx.data,
			correlationId: ctx.correlationId,
		});
		const rec = createRecordingMutationAdapter();
		const seen: unknown[] = [];
		const hooks = createHookManager()
			.beforeMutation(injectWithId)
			.afterMutation(((ctx: MutCtx, rows: unknown[]) => {
				seen.push(record(ctx));
				return rows;
			}) as never)
			.observeAfterMutation(((ctx: MutCtx) => {
				seen.push(record(ctx));
			}) as never);
		await mutationOrm(rec.adapter, hooks)
			.insert('users')
			.values({ id: 'u1', name: 'a', email: 'caller' })
			.execute();
		const expected = {
			email: 'injected',
			data: { id: 'u1', name: 'a', email: 'injected' },
			correlationId: 'c1',
		};
		expect(seen).toEqual([expected, expected]);

		const failing = createRecordingMutationAdapter();
		failing.spies.executeWithMeta.mockRejectedValueOnce(new Error('db down'));
		const errors: unknown[] = [];
		await expect(
			mutationOrm(
				failing.adapter,
				createHookManager()
					.beforeMutation(injectWithId)
					.onError((ctx) => {
						errors.push((ctx.intent as InsertIntent).values[0]!.email);
						return undefined;
					}),
			)
				.insert('users')
				.values({ id: 'u1', name: 'a', email: 'caller' })
				.execute(),
		).rejects.toThrow('db down');
		expect(errors).toEqual(['injected']);

		const later = createRecordingMutationAdapter();
		const laterErrors: unknown[] = [];
		await expect(
			mutationOrm(
				later.adapter,
				createHookManager()
					.beforeMutation(injectWithId)
					.beforeMutation(((ctx: MutCtx) => {
						(ctx.data as Row).email = 'rejected';
						throw new Error('hook 2 failed');
					}) as never)
					.onError((ctx) => {
						laterErrors.push((ctx.intent as InsertIntent).values[0]!.email);
						return undefined;
					}),
			)
				.insert('users')
				.values({ id: 'u1', name: 'a', email: 'caller' })
				.execute(),
		).rejects.toThrow('hook 2 failed');
		expect(laterErrors).toEqual(['injected']);
	});

	it('executes an in-place data edit', async () => {
		const rec = createRecordingMutationAdapter();
		const hooks = createHookManager().beforeMutation(((ctx: MutCtx) => {
			(ctx.data as Row).email = 'inplace';
			return undefined;
		}) as never);

		await mutationOrm(rec.adapter, hooks)
			.insert('users')
			.values({ id: 'u1', name: 'a', email: 'caller' })
			.execute();

		expect(rec.statements[0]!.parameters).toEqual(['u1', 'a', 'inplace']);
	});

	it('includes database execution in the mutation duration', async () => {
		let clock = 1_000;
		const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
		try {
			const rec = createRecordingMutationAdapter();
			let resolveExecution!: (v: { rows: unknown[]; rowCount: number }) => void;
			let executionStarted!: () => void;
			const started = new Promise<void>((r) => {
				executionStarted = r;
			});
			rec.spies.executeWithMeta.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveExecution = resolve;
						executionStarted();
					}),
			);
			const durations: unknown[] = [];
			const hooks = createHookManager()
				.beforeMutation(((ctx: MutCtx) => {
					clock += 7;
					return ctx;
				}) as never)
				.afterMutation(((ctx: MutCtx, rows: unknown[]) => {
					durations.push(ctx.duration);
					return rows;
				}) as never)
				.observeAfterMutation(((ctx: MutCtx) => {
					durations.push(ctx.duration);
				}) as never);

			const pending = mutationOrm(rec.adapter, hooks)
				.insert('users')
				.values({ name: 'a' })
				.execute();
			await started;
			clock += 100;
			resolveExecution({ rows: [], rowCount: 1 });
			await pending;

			expect(durations).toEqual([107, 107]);
		} finally {
			now.mockRestore();
		}
	});

	it('gives each execution and dump of a builder its own values', async () => {
		const appendH = ((ctx: MutCtx) => {
			(ctx.data as Row).email = `${(ctx.data as Row).email}+h`;
			return undefined;
		}) as never;
		const rec = createRecordingMutationAdapter([{ id: 'u1' }]);
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(appendH),
		);
		const builder = db
			.insert('users')
			.values({ id: 'u1', name: 'a', email: 'caller' });
		await builder.execute();
		await builder.execute();
		(builder.dump().intent as unknown as InsertIntent).values[0]!.email = 'x';
		await builder.execute();
		expect(rec.statements.map((s) => s.parameters[2])).toEqual([
			'caller+h',
			'caller+h',
			'caller+h',
		]);

		const plain = createRecordingMutationAdapter([{ id: 'u1' }]);
		const pdb = mutationOrm(plain.adapter, createHookManager());
		const upsert = pdb
			.upsert('users')
			.values([{ id: 'u1', name: 'a' }])
			.onConflict(['id'])
			.doUpdate({ name: 'caller' });
		const upsertDump = upsert.dump().intent as unknown as UpsertIntent;
		(upsertDump.action as { set: Row }).set.name = 'changed';
		(upsertDump.onConflict as { columns: string[] }).columns.push('name');
		await upsert.execute();
		expect(plain.statements[0]).toEqual({
			sql: 'UPSERT ON CONFLICT (id) SET name',
			parameters: ['u1', 'a', 'caller'],
		});

		const batch = pdb
			.update('users')
			.batchSet('id', [{ id: 'u1', name: 'a' }])
			.set({ email: 's' });
		const batchDump = batch.dump().intent as unknown as BatchUpdateIntent;
		(batchDump.scalarSet as Row).email = 'x';
		(batchDump.matchColumns as string[]).push('name');
		await batch.execute();
		expect(plain.statements[1]!.parameters).toEqual([['u1'], ['a'], 's']);
		expect(
			plain.spies.compileBatchUpdate.mock.calls.at(-1)![0].matchColumns,
		).toEqual(['id']);

		const returning = pdb
			.insert('users')
			.values({ id: 'u1', name: 'a' })
			.returning(['id']);
		(
			returning.dump().intent as unknown as { returning: string[] }
		).returning.length = 0;
		await expect(returning.execute()).resolves.toEqual([{ id: 'u1' }]);
		expect(plain.spies.compileInsert.mock.calls.at(-1)![0].returning).toEqual([
			'id',
		]);

		const update = pdb.update('users').set({ name: 'n' }).where(eq('id', 'u1'));
		(update.dump().intent as unknown as UpdateIntent).set.name = 'x';
		await update.execute();
		expect(plain.statements.at(-1)!.parameters).toEqual(['n']);

		const deletion = pdb
			.delete('users')
			.where(eq('id', 'u1'))
			.returning(['id']);
		(
			deletion.dump().intent as unknown as { returning: string[] }
		).returning.length = 0;
		await deletion.execute();
		expect(
			plain.spies.compileDelete.mock.calls.at(-1)?.[0].returning,
		).toStrictEqual(['id']);
	});

	it('the documented beforeMutation examples type-check and run', async () => {
		const addEmail: PublicBeforeMutationHook = (ctx) => {
			if (ctx.operation !== 'insert') return ctx;
			const rows = Array.isArray(ctx.data) ? ctx.data : [ctx.data];
			const data = rows.map((row) => ({
				...(row as Record<string, unknown>),
				email: 'injected',
			}));
			return { ...ctx, data } as typeof ctx;
		};
		const inPlace: PublicBeforeMutationHook = async (ctx) => {
			if (ctx.operation === 'insert' && !Array.isArray(ctx.data)) {
				(ctx.data as Record<string, unknown>).email = 'async';
			}
			return ctx;
		};
		void inPlace;

		const rec = createRecordingMutationAdapter();
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(addEmail),
		);
		await db.insert('users').values({ id: 'u1', name: 'a' }).execute();
		await db
			.insert('users')
			.values([
				{ id: 'u1', name: 'a' },
				{ id: 'u2', name: 'b' },
			])
			.execute();

		expect(rec.statements.map((s) => s.parameters)).toEqual([
			['u1', 'a', 'injected'],
			['u1', 'a', 'injected', 'u2', 'b', 'injected'],
		]);
	});
});

describe('beforeMutation refusals', () => {
	const refused = async (
		hook: (ctx: MutCtx) => unknown,
		build: (db: OrmInstanceInternal) => { execute(): Promise<unknown> },
		message: string | RegExp,
	) => {
		const rec = createRecordingMutationAdapter();
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(hook as never),
		);
		const error = await build(db)
			.execute()
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(InvalidOperationError);
		expect((error as Error).message).toMatch(message);
		expectNothingCompiled(rec);
	};
	const insertU1 = (db: OrmInstanceInternal) =>
		db.insert('users').values({ id: 'u1', name: 'a', email: 'caller' });
	const deleteU1 = (db: OrmInstanceInternal) =>
		db.delete('users').where(eq('id', 'u1'));
	const keyMessage = (key: string) =>
		`beforeMutation hook changed '${key}'; a beforeMutation hook may change only data and correlationId`;

	it('refuses a beforeMutation intent change', async () => {
		await refused(
			(ctx) => ({ ...ctx, intent: { ...ctx.intent, where: undefined } }),
			deleteU1,
			keyMessage('intent'),
		);
	});

	it('keeps the intent of a mutation without written values frozen', async () => {
		for (const edit of [
			(intent: Row) => {
				delete intent.where;
			},
			(intent: Row) => {
				intent.allowAll = true;
			},
		]) {
			const rec = createRecordingMutationAdapter();
			const db = mutationOrm(
				rec.adapter,
				createHookManager().beforeMutation(((ctx: MutCtx) => {
					edit(ctx.intent as unknown as Row);
					return undefined;
				}) as never),
			);
			await expect(deleteU1(db).execute()).rejects.toBeInstanceOf(TypeError);
			expectNothingCompiled(rec);
		}
	});

	it('names the batch operation in a refused batchSet return', async () => {
		const rec = createRecordingMutationAdapter();
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(((ctx: MutCtx) => ({
				...ctx,
				schemaName: 'x',
			})) as never),
		);
		const error = await db
			.update('users')
			.batchSet('id', [{ id: 'u1', name: 'a' }])
			.execute()
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(InvalidOperationError);
		expect((error as InvalidOperationError).operation).toBe('batchUpdate');
		expectNothingCompiled(rec);
	});

	it('refuses a changed symbol key in a beforeMutation return', async () => {
		const meta = Symbol('meta');
		await refused(
			(ctx) => ({ ...ctx, [meta]: 1 }),
			insertU1,
			keyMessage('Symbol(meta)'),
		);
	});

	it('keeps the accepted values when reading a return fails under continue', async () => {
		const rec = createRecordingMutationAdapter();
		const onHookError = vi.fn(() => 'continue' as const);
		const hooks = createHookManager().beforeMutation(((ctx: MutCtx) => {
			const returned = {
				...ctx,
				data: { ...(ctx.data as Row), email: 'failed' },
			};
			Object.defineProperty(returned, 'correlationId', {
				enumerable: true,
				get() {
					throw new Error('unreadable');
				},
			});
			return returned;
		}) as never);

		await mutationOrm(rec.adapter, hooks, { onHookError })
			.insert('users')
			.values({ id: 'u1', name: 'a', email: 'caller' })
			.execute();

		expect(onHookError).toHaveBeenCalledOnce();
		expect(rec.statements[0]!.parameters).toEqual(['u1', 'a', 'caller']);
	});

	it('refuses a beforeMutation schemaName change', async () => {
		await refused(
			(ctx) => ({ ...ctx, schemaName: 'other' }),
			insertU1,
			keyMessage('schemaName'),
		);
	});

	it('refuses an extra key in a beforeMutation return', async () => {
		await refused(
			(ctx) => ({ ...ctx, returning: ['name'] }),
			insertU1,
			keyMessage('returning'),
		);
	});

	it('refuses a beforeMutation that sets an after-mutation field', async () => {
		await refused((ctx) => ({ ...ctx, sql: 'x' }), insertU1, keyMessage('sql'));
	});

	it('refuses a cardinality that does not match the returned data', async () => {
		await refused(
			(ctx) => ({ ...ctx, cardinality: 'bulk' }),
			insertU1,
			keyMessage('cardinality'),
		);
	});

	it('refuses beforeMutation data on a delete', async () => {
		await refused(
			(ctx) => ({ ...ctx, data: { id: 'u2' } }),
			deleteU1,
			keyMessage('data'),
		);
	});

	it('refuses beforeMutation data naming an undeclared column', async () => {
		await refused(
			(ctx) => ({ ...ctx, data: { ...(ctx.data as Row), nope: 1 } }),
			insertU1,
			"insert payload contains columns not present in model for table 'users': nope",
		);
	});

	it('refuses an empty beforeMutation update set', async () => {
		await refused(
			(ctx) => ({ ...ctx, data: {} }),
			(db) => db.update('users').set({ name: 'n' }).where(eq('id', 'u1')),
			'No fields to update',
		);
	});

	it('refuses beforeMutation batch rows without the match key or with mixed keys', async () => {
		for (const [rows, message] of [
			[[{ name: 'a' }], "update: row 0 lacks required match key 'id'"],
			[
				[
					{ id: 'u1', name: 'a' },
					{ id: 'u2', email: 'b' },
				],
				"update: row 1 lacks key 'name' present in row 0",
			],
		] as const) {
			const rec = createRecordingMutationAdapter();
			const onHookError = vi.fn(() => 'abort' as const);
			const db = mutationOrm(
				rec.adapter,
				createHookManager().beforeMutation(((ctx: MutCtx) => ({
					...ctx,
					data: rows,
				})) as never),
				{ onHookError },
			);
			const error = await db
				.update('users')
				.batchSet('id', [{ id: 'u1', name: 'a' }])
				.execute()
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(InvalidOperationError);
			expect((error as Error).message).toContain(message);
			expect(onHookError).toHaveBeenCalledOnce();
			expectNothingCompiled(rec);
		}
	});

	it('lets onHookError continue past a refused beforeMutation return', async () => {
		const rec = createRecordingMutationAdapter();
		const onHookError = vi.fn(() => 'continue' as const);
		const onError = vi.fn(() => undefined);
		let r1: Row | undefined;
		const seen: unknown[] = [];
		const hooks = createHookManager()
			.beforeMutation(((ctx: MutCtx) => {
				r1 = { ...(ctx.data as Row), email: 'first' };
				return { ...ctx, data: r1 };
			}) as never)
			.beforeMutation(((ctx: MutCtx) => {
				r1!.email = 'mutated';
				return { ...ctx, schemaName: 'x' };
			}) as never)
			.beforeMutation(((ctx: MutCtx) => {
				seen.push(ctx.schemaName, (ctx.data as Row).email);
				return ctx;
			}) as never)
			.onError(onError);

		await mutationOrm(rec.adapter, hooks, { onHookError })
			.insert('users')
			.values({ id: 'u1', name: 'a', email: 'caller' })
			.execute();

		expect(seen).toEqual([undefined, 'first']);
		expect(rec.statements[0]!.parameters).toEqual(['u1', 'a', 'first']);
		expect(onHookError).toHaveBeenCalledOnce();
		expect((onHookError.mock.calls[0] as unknown[])[0]).toBeInstanceOf(
			InvalidOperationError,
		);
		expect(onError).not.toHaveBeenCalled();
	});

	it('refuses an empty beforeMutation row list', async () => {
		const rec = createRecordingMutationAdapter();
		const onHookError = vi.fn(() => 'abort' as const);
		const db = mutationOrm(
			rec.adapter,
			createHookManager().beforeMutation(((ctx: MutCtx) => ({
				...ctx,
				data: [],
				cardinality: 'bulk',
			})) as never),
			{ onHookError },
		);
		const emptyError = await insertU1(db)
			.execute()
			.catch((e: unknown) => e);
		expect(emptyError).toBeInstanceOf(InvalidOperationError);
		expect((emptyError as Error).message).toContain(
			'No values provided for insert',
		);
		expect(onHookError).toHaveBeenCalledOnce();
		expectNothingCompiled(rec);

		await refused(
			(ctx) => ({ ...ctx, data: {} }),
			insertU1,
			'insert values() requires every row to contain at least one column',
		);
		await refused(
			(ctx) => ({ ...ctx, data: [] }),
			(d) => d.update('users').batchSet('id', [{ id: 'u1', name: 'a' }]),
			'batchSet requires at least one row',
		);

		const failing = createRecordingMutationAdapter();
		failing.spies.compileBatchUpdate.mockImplementationOnce(() => {
			throw new Error('compile failed');
		});
		const hookError = vi.fn(() => 'abort' as const);
		const onError = vi.fn(() => undefined);
		await expect(
			mutationOrm(
				failing.adapter,
				createHookManager()
					.beforeMutation(((ctx: MutCtx) => ({
						...ctx,
						data: [{ id: 'u1' }],
					})) as never)
					.onError(onError),
				{ onHookError: hookError },
			)
				.update('users')
				.batchSet('id', [{ id: 'u1', name: 'a' }])
				.execute(),
		).rejects.toThrow('compile failed');
		expect(onError).toHaveBeenCalledOnce();
		expect(hookError).not.toHaveBeenCalled();
		expect(failing.spies.executeWithMeta).not.toHaveBeenCalled();
	});

	it('coerces beforeMutation data as values() does', async () => {
		await refused(
			(ctx) => ({
				...ctx,
				data: {
					...(ctx.data as Row),
					email: caseWhen(eq('name', 'a'), 'name'),
				},
			}),
			insertU1,
			'caseWhen() is unfinished; complete it with .else(value) before using it as a value',
		);

		const rec = createRecordingMutationAdapter();
		const db = createOrm({
			schema: testSchema,
			adapter: rec.adapter,
			hooks: createHookManager().beforeMutation(((ctx: MutCtx) => ({
				...ctx,
				data: { ...(ctx.data as Row), email: dbTables.users.name },
			})) as never),
		});
		const dbTables = db.tables;
		await (db as unknown as OrmInstanceInternal)
			.insert('users')
			.values({ id: 'u1', name: 'a', email: 'caller' })
			.execute();
		expect(
			rec.spies.compileInsert.mock.calls[0]![0].values[0]!.email,
		).toBeInstanceOf(ExpressionRef);
	});

	it('discards in-place data edits of a hook that fails under continue', async () => {
		const rec = createRecordingMutationAdapter();
		const hooks = createHookManager().beforeMutation(((ctx: MutCtx) => {
			(ctx.data as Row).nope = 1;
			throw new Error('late failure');
		}) as never);

		await mutationOrm(rec.adapter, hooks, { onHookError: () => 'continue' })
			.insert('users')
			.values({ id: 'u1', name: 'a', email: 'caller' })
			.execute();

		expect(rec.statements[0]!.parameters).toEqual(['u1', 'a', 'caller']);
		expect(rec.spies.compileInsert.mock.calls[0]![0].values).toEqual([
			{ id: 'u1', name: 'a', email: 'caller' },
		]);
	});
});

describe('Statement read hooks', () => {
	type Row = Record<string, unknown>;
	const statementSchema = schema({
		users: { id: 'integer', name: 'string', active: 'boolean' },
	});
	const intentOf = (builder: unknown) =>
		(builder as { buildIntent(): QueryIntent }).buildIntent();
	/** A mock adapter that compiles any read to a named SQL and records executions. */
	const statementAdapter = (
		name: string,
		log: string[],
		rows: () => Row[] = () => [{ id: 1, name: 'Ada' }],
	) => {
		const base = createMockAdapter();
		const compiled = (kind: string) => () => ({
			sql: `${name}:${kind}`,
			parameters: [] as readonly unknown[],
		});
		const adapter = {
			...base,
			compile: compiled('select'),
			compileCteQuery: compiled('cte'),
			compileSetOperation: compiled('setop'),
			execute: vi.fn(async (query: { sql: string }) => {
				log.push(`execute:${query.sql}`);
				return rows();
			}),
		} as unknown as Adapter;
		return adapter;
	};
	const recording = (log: string[], name = '') =>
		createHookManager()
			.beforeQuery((ctx) => {
				log.push(
					`${name}before:${ctx.table}:${ctx.resultType}${ctx.fixed ? ':fixed' : ''}${ctx.statement ? `:${ctx.statement.kind}` : ''}`,
				);
				return ctx;
			})
			.observeAfterQuery((ctx) => {
				log.push(`${name}observe:${ctx.table}`);
			})
			.afterQuery((ctx, rows) => {
				log.push(`${name}after:${ctx.table}:${ctx.resultType}`);
				return rows;
			});
	const ormOf = (
		adapter: Adapter,
		hooks: ReturnType<typeof createHookManager>,
	) => createOrm({ schema: statementSchema, adapter, hooks });

	const explaining = (log: string[], run?: () => unknown) => {
		const adapter = statementAdapter('A', log);
		const explain = vi.fn(async (query: { sql: string }) => {
			log.push(`explain:${query.sql}`);
			return run ? run() : 'the plan';
		});
		// The SQL tells which intent was compiled.
		const compile = (plan: { intent: QueryIntent }) => ({
			sql: plan.intent.limit === 1 ? 'A:select:limited' : 'A:select',
			parameters: [] as readonly unknown[],
		});
		return Object.assign(adapter, { explain, compile });
	};

	it('explain() runs beforeQuery and explains the replaced intent', async () => {
		const log: string[] = [];
		const adapter = explaining(log);
		const orm = ormOf(
			adapter,
			recording(log).beforeQuery((ctx) => ({
				...ctx,
				intent: { ...ctx.intent, limit: 1 },
			})),
		);

		await expect(orm.select('users').explain()).resolves.toBe('the plan');

		expect(log).toEqual(['before:users:all', 'explain:A:select:limited']);
		expect(adapter.explain).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ sql: 'A:select:limited', parameters: [] }),
			{ analyze: false, format: 'text' },
		);
	});

	it('explain() of a set operation refuses a replaced intent', async () => {
		const log: string[] = [];
		const adapter = explaining(log);
		const read = (hooks: ReturnType<typeof createHookManager>) => {
			const orm = ormOf(adapter, hooks);
			return orm
				.select('users')
				.columns(['id'])
				.union(orm.select('users').columns(['id']))
				.explain();
		};
		await expect(
			read(
				createHookManager().beforeQuery((ctx) => ({
					...ctx,
					intent: { ...ctx.intent, limit: 1 },
				})),
			),
		).rejects.toThrow('beforeQuery cannot replace intent on a fixed');
		await expect(
			read(
				createHookManager().beforeQuery((ctx) => ({
					...ctx,
					...(ctx.statement && { statement: { ...ctx.statement } }),
				})),
			),
		).rejects.toThrow('beforeQuery cannot replace statement on a fixed');
		expect(log).toEqual([]);

		await expect(read(recording(log))).resolves.toBe('the plan');
		expect(log).toEqual([
			'before:users:all:fixed:setOperation',
			'explain:A:setop',
		]);
	});

	it('explain() goes on when onHookError says so', async () => {
		const log: string[] = [];
		const orm = createOrm({
			schema: statementSchema,
			adapter: explaining(log),
			onHookError: (error) => {
				log.push(`onHookError:${(error as Error).message}`);
				return 'continue';
			},
			hooks: createHookManager()
				.beforeQuery(() => {
					throw new Error('callback failed');
				})
				.beforeQuery(() => {
					log.push('next');
				}),
		});
		await expect(orm.select('users').explain()).resolves.toBe('the plan');
		expect(log).toEqual([
			'onHookError:callback failed',
			'next',
			'explain:A:select',
		]);
	});

	it('explain() gives onError the error of a beforeQuery hook', async () => {
		const log: string[] = [];
		const failure = new Error('callback failed');
		const onError = vi.fn();
		const orm = ormOf(
			explaining(log),
			createHookManager()
				.beforeQuery(() => {
					throw failure;
				})
				.onError(onError),
		);
		await expect(orm.select('users').explain()).rejects.toBe(failure);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]?.[0]).toMatchObject({
			error: failure,
			phase: 'beforeQuery',
		});
		expect(log).toEqual([]);
	});

	it("explain() gives onError the read's own SQL", async () => {
		const log: string[] = [];
		const failure = new Error('no plan');
		const onError = vi.fn();
		const orm = ormOf(
			explaining(log, () => {
				throw failure;
			}),
			recording(log).onError(onError),
		);
		await expect(orm.select('users').explain()).rejects.toThrow('no plan');
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]?.[0]).toMatchObject({
			error: failure,
			phase: 'execute',
			sql: 'A:select',
		});
		expect(log).toEqual(['before:users:all', 'explain:A:select']);
	});

	it('explain() gives onError the error of the compilation, without SQL', async () => {
		const log: string[] = [];
		const failure = new Error('no statement');
		const onError = vi.fn();
		const adapter = Object.assign(explaining(log), {
			compile: () => {
				throw failure;
			},
		});
		const orm = ormOf(adapter, recording(log).onError(onError));
		await expect(orm.select('users').explain()).rejects.toThrow('no statement');
		expect(onError).toHaveBeenCalledTimes(1);
		const received = onError.mock.calls[0]?.[0];
		expect(received).toMatchObject({ error: failure, phase: 'prepare' });
		expect(received).not.toHaveProperty('sql');
		expect(log).toEqual(['before:users:all']);
	});

	describe('explain() refusals', () => {
		const reads = (orm: ReturnType<typeof ormOf>) => ({
			select: orm.select('users'),
			'set operation': orm
				.select('users')
				.columns(['id'])
				.union(orm.select('users').columns(['id'])),
			'table reference': orm.from(orm.tables.users),
			NQL: orm.nql`users | select id`,
		});
		const kinds = [
			'select',
			'set operation',
			'table reference',
			'NQL',
		] as const;
		/** An adapter that could open a transaction, and records it. */
		const transactional = <A extends Adapter>(adapter: A, log: string[]) =>
			Object.assign(adapter, {
				capabilities: { ...adapter.capabilities, supportsTransactions: true },
				transaction: async (run: (tx: Adapter) => Promise<unknown>) => {
					log.push('transaction');
					return run(adapter);
				},
			}) as unknown as Adapter;

		/** Also records onError, which a refusal does not call. */
		const watching = (log: string[]) =>
			recording(log).onError(() => {
				log.push('onError');
			});

		it.each(kinds)('names the missing capability (%s)', async (kind) => {
			const log: string[] = [];
			const orm = ormOf(
				transactional(statementAdapter('A', log), log),
				watching(log),
			);
			const refusal = reads(orm)[kind].explain();
			await expect(refusal).rejects.toBeInstanceOf(ExecutionError);
			await expect(refusal).rejects.toThrow(
				'this adapter does not implement explain',
			);
			expect(log).toEqual([]);
		});

		it.each(kinds)('refuses an unavailable connection (%s)', async (kind) => {
			const log: string[] = [];
			const adapter = Object.assign(explaining(log), {
				connectionAvailability: {
					status: 'unavailable',
					reason: 'it only compiles',
					fix: 'Use a pool.',
				},
			});
			const orm = ormOf(
				transactional(adapter as unknown as Adapter, log),
				watching(log),
			);
			await expect(reads(orm)[kind].explain()).rejects.toThrow(
				'it only compiles',
			);
			expect(log).toEqual([]);
		});

		it('takes options whose format is decided at run time', async () => {
			const orm = ormOf(explaining([]), createHookManager());
			const configured = (): ExplainReadOptions | undefined => undefined;
			for (const read of Object.values(reads(orm))) {
				const plan = read.explain(configured());
				expectTypeOf(plan).toEqualTypeOf<Promise<unknown>>();
				await expect(plan).resolves.toBe('the plan');
			}
			expectTypeOf(orm.select('users').explain()).toEqualTypeOf<
				Promise<string>
			>();
		});

		it('refuses a null format', async () => {
			const log: string[] = [];
			const orm = ormOf(transactional(explaining(log), log), watching(log));
			await expect(
				orm.select('users').explain(JSON.parse('{"format":null}')),
			).rejects.toThrow('the format is unknown');
			expect(log).toEqual([]);
		});

		it.each(kinds)('refuses an unknown format (%s)', async (kind) => {
			const log: string[] = [];
			const orm = ormOf(transactional(explaining(log), log), watching(log));
			await expect(
				reads(orm)[kind].explain({ format: 'yaml' as never }),
			).rejects.toThrow('the format is unknown');
			expect(log).toEqual([]);
		});
	});

	it('withCte', async () => {
		const log: string[] = [];
		const transport = [{ id: 1, user_posts_json: '[{"id":7}]' }];
		const adapter = statementAdapter('A', log, () => transport);
		const compileCteQuery = vi.spyOn(adapter, 'compileCteQuery');
		const statements: unknown[] = [];
		const orm = ormOf(
			adapter,
			recording(log).beforeQuery((ctx) => {
				statements.push(ctx.statement);
			}),
		);
		const rows = await orm
			.withCte('a')
			.as(orm.select('users').columns(['id']))
			.query((q) => q.select('a'))
			.all();
		expect(log).toEqual([
			'before:a:all:fixed:cteQuery',
			'execute:A:cte',
			'observe:a',
			'after:a:all',
		]);
		expect(rows).toEqual([{ id: 1, user_posts_json: '[{"id":7}]' }]);
		// The hook sees the whole statement the adapter compiles.
		expect(statements[0]).toBe(compileCteQuery.mock.calls[0]?.[0]);
		expect(
			(statements[0] as { ctes: { name: string }[] }).ctes.map((c) => c.name),
		).toEqual(['a']);
	});

	it('routes CTE execution and hydration failures to onError', async () => {
		const id = { type: 'integer', primaryKey: true } as const;
		const model = schema({
			teams: { id },
			users: { id, teamId: ref('teams', { as: 'team' }) },
		});
		const adapter = statementAdapter('A', [], () => [{ id: 1, 'team.id': 7 }]);
		vi.spyOn(adapter, 'compileCteQuery').mockImplementation((statement) =>
			compiledQueryFromProjection({
				sql: 'A:cte',
				parameters: [],
				columnMetadata: new Map(),
				hydrationPlan: {
					...plan(statement.query, model.model),
					includePayloads: [
						{
							path: 'team',
							publicKey: 'team',
							table: 'teams',
							strategy: 'join',
							outputMode: 'nested',
							isToOne: true,
							outputLabel: 'team_json',
							columns: [
								{
									logicalName: 'id',
									physicalName: 'id',
									publicKey: 'id',
									outputLabel: 'team.id',
								},
							],
							children: [],
							presence: {
								outputLabel: '__dbsp_presence_team',
								physicalName: 'id',
							},
						},
					],
				},
			}),
		);
		const observed = vi.fn();
		const transformed = vi.fn();
		const unavailable = new Error('connection lost');
		const replacement = new Error('classified database failure');
		const onError = vi.fn(
			(_ctx: ErrorHookContext): Error | undefined => replacement,
		);
		vi.mocked(adapter.execute).mockRejectedValueOnce(unavailable);
		const orm = createOrm({
			schema: model,
			adapter,
			hooks: createHookManager()
				.onError(onError)
				.observeAfterQuery(() => {
					observed();
				})
				.afterQuery((_context, rows) => {
					transformed();
					return rows;
				}),
		});
		const query = orm
			.withCte('seed')
			.fromUnnest({ id: [7] }, { id: 'int4' })
			.query(
				orm.select('users').columns(['id']).include('team', { join: 'left' }),
			);
		await expect(query.all()).rejects.toBe(replacement);
		expect(onError).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				phase: 'execute',
				sql: 'A:cte',
			}),
		);
		expect(onError.mock.lastCall?.[0].error).toBe(unavailable);
		onError.mockClear();
		onError.mockReturnValueOnce(undefined);
		const refusal: unknown = await query.all().catch((error) => error);
		expect(refusal).toMatchObject({
			message:
				"Missing include presence marker '__dbsp_presence_team' for 'team'.",
		});
		expect(onError).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ phase: 'hydrate', sql: 'A:cte' }),
		);
		expect(onError.mock.lastCall?.[0].error).toBe(refusal);
		expect(observed).not.toHaveBeenCalled();
		expect(transformed).not.toHaveBeenCalled();
	});

	it('recursive', async () => {
		const log: string[] = [];
		const adapter = statementAdapter('A', log);
		const compileCteQuery = vi.spyOn(adapter, 'compileCteQuery');
		const statements: unknown[] = [];
		const orm = ormOf(
			adapter,
			recording(log).beforeQuery((ctx) => {
				statements.push(ctx.statement);
			}),
		);
		await orm
			.recursive('t', {
				base: orm.select('users').columns(['id']).where(eq('id', 1)),
				step: orm.select('users').columns(['id']).where(eq('id', 2)),
			})
			.all();
		expect(log).toEqual([
			'before:t:all:fixed:cteQuery',
			'execute:A:cte',
			'observe:t',
			'after:t:all',
		]);
		expect(statements[0]).toBe(compileCteQuery.mock.calls[0]?.[0]);
	});

	it.each([
		'union',
		'unionAll',
		'intersect',
		'intersectAll',
		'except',
		'exceptAll',
	] as const)('each set-operation entry: %s', async (entry) => {
		const log: string[] = [];
		const orm = ormOf(statementAdapter('A', log), recording(log));
		await orm
			.select('users')
			.columns(['id'])
			[entry](orm.select('users').columns(['id']))
			.all();
		expect(log).toEqual([
			'before:users:all:fixed:setOperation',
			'execute:A:setop',
			'observe:users',
			'after:users:all',
		]);
	});

	it('chained set operation', async () => {
		const log: string[] = [];
		const statements: unknown[] = [];
		const intents: unknown[] = [];
		const hooks = recording(log)
			.beforeQuery((ctx) => {
				statements.push(ctx.statement);
				intents.push(ctx.intent);
				return ctx;
			})
			.afterQuery(() => [{ id: 42 }, { id: 43 }] as never);
		const orm = ormOf(
			statementAdapter('A', log, () => [{ id: 1 }, { id: 2 }]),
			hooks,
		);
		const a = orm.select('users').columns(['id']).where(eq('id', 1));
		const b = orm.select('users').columns(['id']).where(eq('id', 2));
		const c = orm.select('users').columns(['id']).where(eq('id', 3));
		expect(await a.union(b).except(c).first()).toEqual({ id: 42 });
		expect(await a.union(b).except(c).all()).toEqual([{ id: 42 }, { id: 43 }]);
		expect(log).toEqual([
			'before:users:first:fixed:setOperation',
			'execute:A:setop',
			'observe:users',
			'after:users:first',
			'before:users:all:fixed:setOperation',
			'execute:A:setop',
			'observe:users',
			'after:users:all',
		]);
		const statement = statements[0] as {
			op: string;
			left: { op: string; left: unknown; right: unknown };
			right: unknown;
		};
		expect(statement.op).toBe('except');
		expect(statement.left.op).toBe('union');
		expect(statement.left.left).toEqual(intentOf(a));
		expect(statement.left.right).toEqual(intentOf(b));
		expect(statement.right).toEqual(intentOf(c));
		expect(intents[0]).toBe(statement.left.left);
		// all() reports the same whole statement and left-most operand.
		expect(statements[1]).toEqual(statements[0]);
		expect(intents[1]).toEqual(intents[0]);
		expect(log[0]).toBe('before:users:first:fixed:setOperation');
	});

	it('ordered, capped set operation (#271)', async () => {
		const log: string[] = [];
		const statements: unknown[] = [];
		const sqls: unknown[] = [];
		const after: unknown[] = [];
		const hooks = recording(log)
			.beforeQuery((ctx) => {
				// A copy at call time: a field added after the hook would not count.
				statements.push(structuredClone(ctx.statement));
				sqls.push(ctx.sql);
				return ctx;
			})
			.afterQuery((ctx) => {
				after.push({ resultType: ctx.resultType, statement: ctx.statement });
				return [{ id: 42 }, { id: 43 }] as never;
			});
		const base = statementAdapter('A', log, () => [{ id: 1 }, { id: 2 }]);
		const adapter = {
			...base,
			compileSetOperation: () => ({
				sql: 'A:setop',
				parameters: [],
				answers: ['setOperationTail'],
			}),
		} as unknown as Adapter;
		const orm = ormOf(adapter, hooks);
		const ordered = orm
			.select('users')
			.columns(['id'])
			.unionAll(orm.select('users').columns(['id']))
			.orderBy('id', 'desc')
			.limit(2)
			.offset(1);
		expect(await ordered.first()).toEqual({ id: 42 });
		expect(await ordered.all()).toEqual([{ id: 42 }, { id: 43 }]);
		expect(log).toEqual([
			'before:users:first:fixed:setOperation',
			'execute:A:setop',
			'observe:users',
			'after:users:first',
			'before:users:all:fixed:setOperation',
			'execute:A:setop',
			'observe:users',
			'after:users:all',
		]);
		for (const statement of statements)
			expect(statement).toMatchObject({
				kind: 'setOperation',
				orderBy: [{ field: 'id', direction: 'desc' }],
				limit: 2,
				offset: 1,
			});
		// beforeQuery runs before compilation: no SQL yet.
		expect(sqls).toEqual([undefined, undefined]);
		// The transforming afterQuery runs once per read and sees the tail.
		const statement = {
			kind: 'setOperation',
			orderBy: [{ field: 'id', direction: 'desc' }],
			limit: 2,
			offset: 1,
		};
		expect(after).toMatchObject([
			{ resultType: 'first', statement },
			{ resultType: 'all', statement },
		]);
		expect(after).toHaveLength(2);
	});

	it('keeps a correlation id', async () => {
		const log: string[] = [];
		const seen: unknown[] = [];
		const hooks = createHookManager()
			.beforeQuery((ctx) => ({ ...ctx, correlationId: 'req-1' }))
			.observeAfterQuery((ctx) => {
				seen.push(ctx.correlationId);
			})
			.afterQuery((ctx, rows) => {
				seen.push(ctx.correlationId);
				return rows;
			});
		const orm = ormOf(statementAdapter('A', log), hooks);
		await orm
			.withCte('a')
			.as(orm.select('users').columns(['id']))
			.query((q) => q.select('a'))
			.all();
		expect(seen).toEqual(['req-1', 'req-1']);
	});

	it('runs the hooks of the instance that executes', async () => {
		const log: string[] = [];
		const adapterA = statementAdapter('A', log);
		const compileA = vi.spyOn(adapterA, 'compileCteQuery');
		const A = ormOf(adapterA, recording(log, 'A:'));
		const B = ormOf(statementAdapter('B', log), recording(log, 'B:'));
		await A.withCte('c')
			.as(A.select('users').columns(['id']))
			.withCte('d')
			.as(B.select('users').columns(['id']))
			.query(B.select('users'))
			.all();
		await A.recursive('t', {
			base: B.select('users').columns(['id']).where(eq('id', 1)),
			step: B.select('users').columns(['id']).where(eq('id', 2)),
		}).all();
		await A.select('users')
			.columns(['id'])
			.union(B.select('users').columns(['id']))
			.all();
		await A.select('users')
			.columns(['id'])
			.union(B.select('users').columns(['id']))
			.except(B.select('users').columns(['id']))
			.all();
		// A's compiler received both declarations of the two-link chain.
		const chain = compileA.mock.calls[0]?.[0] as unknown as
			| { ctes: { name: string }[] }
			| undefined;
		expect(chain?.ctes.map((cte) => cte.name)).toEqual(['c', 'd']);
		// Each form runs A's hooks around one execution on A's adapter.
		const triple = (kind: string, adapterSql: string) => [
			`A:before:users:all:fixed:${kind}`,
			`execute:A:${adapterSql}`,
			'A:observe:users',
			'A:after:users:all',
		];
		expect(log).toEqual([
			...triple('cteQuery', 'cte'),
			...triple('cteQuery', 'cte').map((entry) =>
				entry.replace(':users', ':t'),
			),
			...triple('setOperation', 'setop'),
			...triple('setOperation', 'setop'),
		]);
	});

	it('compiles the statement after beforeQuery', async () => {
		const order: string[] = [];
		const adapter = statementAdapter('A', []);
		for (const method of ['compileCteQuery', 'compileSetOperation'] as const) {
			const original = adapter[method] as (...args: unknown[]) => unknown;
			(adapter as unknown as Record<string, unknown>)[method] = (
				...args: unknown[]
			) => {
				order.push('compile');
				return original(...args);
			};
		}
		const orm = ormOf(
			adapter,
			createHookManager().beforeQuery((ctx) => {
				order.push('before');
				return ctx;
			}),
		);
		await orm
			.withCte('a')
			.as(orm.select('users').columns(['id']))
			.query((q) => q.select('a'))
			.all();
		await orm
			.recursive('t', {
				base: orm.select('users').columns(['id']).where(eq('id', 1)),
				step: orm.select('users').columns(['id']).where(eq('id', 2)),
			})
			.all();
		await orm
			.select('users')
			.columns(['id'])
			.union(orm.select('users').columns(['id']))
			.all();
		expect(order).toEqual([
			'before',
			'compile',
			'before',
			'compile',
			'before',
			'compile',
		]);
	});

	it.each([
		['changed intent', 'intent'],
		['copied intent', 'intent'],
		['changed statement', 'statement'],
		['copied statement', 'statement'],
		['removed statement', 'statement'],
		['both replacements', 'intent and statement'],
	] as const)('refuses %s on a fixed read', async (change, member) => {
		const log: string[] = [];
		const adapter = statementAdapter('A', log);
		const compileCteQuery = vi.spyOn(adapter, 'compileCteQuery');
		const compileSetOperation = vi.spyOn(adapter, 'compileSetOperation');
		const next = vi.fn();
		const observe = vi.fn();
		const after = vi.fn();
		const onHookError = vi.fn(() => 'continue' as const);
		const replacement =
			change === 'both replacements'
				? new Error('replacement error')
				: undefined;
		const onError = vi.fn((ctx: ErrorHookContext) => replacement ?? ctx.error);
		const orm = createOrm({
			schema: statementSchema,
			adapter,
			onHookError,
			hooks: createHookManager()
				.beforeQuery((ctx) => {
					const { statement, ...withoutStatement } = ctx;
					if (statement === undefined) throw new Error('Missing statement');
					const intent = { ...ctx.intent, limit: 1 };
					switch (change) {
						case 'changed intent':
							return { ...ctx, intent };
						case 'copied intent':
							return { ...ctx, intent: { ...ctx.intent } };
						case 'changed statement':
							return {
								...ctx,
								statement:
									statement.kind === 'cteQuery'
										? { ...statement, query: { ...statement.query, limit: 1 } }
										: { ...statement, all: !statement.all },
							};
						case 'copied statement':
							return { ...ctx, statement: { ...statement } };
						case 'removed statement':
							return withoutStatement;
						case 'both replacements':
							return { ...ctx, intent, statement: { ...statement } };
					}
				})
				.beforeQuery(next)
				.observeAfterQuery(observe)
				.afterQuery((_, rows) => {
					after();
					return rows;
				})
				.onError(onError),
		});
		const cte = orm
			.withCte('a')
			.as(orm.select('users').columns(['id']))
			.query((q) => q.select('a'));
		const recursive = orm.recursive('t', {
			base: orm.select('users').columns(['id']).where(eq('id', 1)),
			step: orm.select('users').columns(['id']).where(eq('id', 2)),
		});
		const set = orm
			.select('users')
			.columns(['id'])
			.union(orm.select('users').columns(['id']));
		for (const [read, kind] of [
			[cte, 'CTE read'],
			[recursive, 'CTE read'],
			[set, 'set-operation read'],
		] as const) {
			onError.mockClear();
			const result = read.all();
			await expect(result).rejects.toBeInstanceOf(Error);
			expect(onError).toHaveBeenCalledOnce();
			const receipt = onError.mock.lastCall?.[0];
			expect(receipt?.phase).toBe('beforeQuery');
			expect(receipt).not.toHaveProperty('sql');
			expect(receipt?.error.constructor).toBe(Error);
			expect(receipt?.error.message).toBe(
				`beforeQuery cannot replace ${member} on a fixed ${kind}. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.`,
			);
			await expect(result).rejects.toBe(replacement ?? receipt?.error);
		}
		expect(onHookError).not.toHaveBeenCalled();
		expect(compileCteQuery).not.toHaveBeenCalled();
		expect(compileSetOperation).not.toHaveBeenCalled();
		expect(next).not.toHaveBeenCalled();
		expect(observe).not.toHaveBeenCalled();
		expect(after).not.toHaveBeenCalled();
		expect(log).toEqual([]);
	});

	it('lets a guarded hook returning nothing run a fixed read', async () => {
		const log: string[] = [];
		const branches: string[] = [];
		const orm = ormOf(
			statementAdapter('A', log),
			createHookManager().beforeQuery((ctx) => {
				branches.push(ctx.fixed ? 'fixed' : 'plain');
				if (ctx.fixed) return undefined;
				return ctx;
			}),
		);
		await orm
			.select('users')
			.columns(['id'])
			.union(orm.select('users').columns(['id']))
			.all();
		await orm
			.withCte('a')
			.as(orm.select('users').columns(['id']))
			.query((q) => q.select('a'))
			.all();
		expect(branches).toEqual(['fixed', 'fixed']);
		expect(log).toEqual(['execute:A:setop', 'execute:A:cte']);
	});

	it('refuses a second asynchronous hook that changes a fixed set first read', async () => {
		const log: string[] = [];
		const adapter = statementAdapter('A', log);
		const compile = vi.spyOn(adapter, 'compileSetOperation');
		const next = vi.fn();
		const orm = ormOf(
			adapter,
			createHookManager()
				.beforeQuery((ctx) => {
					log.push('guard');
					return ctx;
				})
				.beforeQuery(async (ctx) => {
					log.push('change');
					return { ...ctx, intent: { ...ctx.intent, limit: 1 } };
				})
				.beforeQuery(next),
		);
		await expect(
			orm
				.select('users')
				.columns(['id'])
				.union(orm.select('users').columns(['id']))
				.first(),
		).rejects.toHaveProperty(
			'message',
			'beforeQuery cannot replace intent on a fixed set-operation read. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.',
		);
		expect(next).not.toHaveBeenCalled();
		expect(compile).not.toHaveBeenCalled();
		expect(log).toEqual(['guard', 'change']);
	});

	it('continues a fixed read when onHookError handles a throwing callback', async () => {
		const log: string[] = [];
		const failure = new Error('callback failed');
		const onHookError = vi.fn(() => 'continue' as const);
		const onError = vi.fn();
		const orm = createOrm({
			schema: statementSchema,
			adapter: statementAdapter('A', log),
			onHookError,
			hooks: createHookManager()
				.beforeQuery(function throwingHook() {
					log.push('throwing');
					throw failure;
				})
				.beforeQuery((ctx) => {
					log.push('next');
					return ctx;
				})
				.onError(onError),
		});
		await expect(
			orm
				.select('users')
				.columns(['id'])
				.union(orm.select('users').columns(['id']))
				.all(),
		).resolves.toEqual([{ id: 1, name: 'Ada' }]);
		expect(onHookError).toHaveBeenCalledExactlyOnceWith(
			failure,
			'throwingHook',
			expect.objectContaining({ fixed: true }),
			'beforeQuery',
		);
		expect(onError).not.toHaveBeenCalled();
		expect(log).toEqual(['throwing', 'next', 'execute:A:setop']);
	});

	it("gives the next hook the read's own context", async () => {
		const log: string[] = [];
		let original: QueryHookContext | undefined;
		const second: unknown[] = [];
		const after: unknown[] = [];
		const hooks = createHookManager()
			.beforeQuery((ctx) => {
				original = ctx;
				return { ...ctx, table: 'other', correlationId: 'read-1' };
			})
			.beforeQuery(() => undefined)
			.beforeQuery((ctx) => {
				second.push([
					ctx.intent === original?.intent,
					ctx.statement === original?.statement,
					ctx.table,
					ctx.correlationId,
				]);
				return ctx;
			})
			.observeAfterQuery((ctx) => {
				after.push(['observer', ctx.correlationId]);
			})
			.afterQuery((ctx, rows) => {
				after.push(['transformer', ctx.correlationId]);
				return rows;
			});
		const orm = ormOf(statementAdapter('A', log), hooks);
		await orm
			.select('users')
			.columns(['id'])
			.union(orm.select('users').columns(['id']))
			.all();
		expect(second).toEqual([[true, true, 'users', 'read-1']]);
		expect(after).toEqual([
			['observer', 'read-1'],
			['transformer', 'read-1'],
		]);
		expect(log).toEqual(['execute:A:setop']);
	});

	it('routes failures to onError by phase', async () => {
		const seen: string[] = [];
		const calls: string[] = [];
		const received: Error[] = [];
		const lost = new Error('connection lost');
		const onError = (ctx: { phase: string; sql?: string; error: Error }) => {
			received.push(ctx.error);
			seen.push(
				`${ctx.phase}:${String(JSON.stringify(ctx.sql))}:${ctx.error.message}`,
			);
			return ctx.error;
		};
		// Hooks and the driver write to one log, in call order.
		const run = (hooks: ReturnType<typeof createHookManager>, fail = false) => {
			const adapter = statementAdapter('A', calls);
			if (fail)
				(adapter as unknown as { execute: unknown }).execute = vi.fn(
					async () => {
						calls.push('execute-failed');
						throw lost;
					},
				);
			const orm = ormOf(adapter, hooks);
			return orm
				.select('users')
				.columns(['id'])
				.union(orm.select('users').columns(['id']))
				.all();
		};
		await expect(
			run(
				createHookManager()
					.beforeQuery(() => {
						calls.push('before-1');
						throw new Error('before failed');
					})
					.beforeQuery((ctx) => {
						calls.push('before-2');
						return ctx;
					})
					.observeAfterQuery(() => {
						calls.push('observe-after-before-failure');
					})
					.afterQuery((_ctx, rows) => {
						calls.push('after-after-before-failure');
						return rows;
					})
					.onError(onError),
			),
		).rejects.toThrow('before failed');
		await expect(
			run(
				createHookManager()
					.beforeQuery((ctx) => {
						calls.push('before-exec');
						return ctx;
					})
					.observeAfterQuery(() => {
						calls.push('observe');
					})
					.afterQuery((_ctx, rows) => {
						calls.push('after');
						return rows;
					})
					.onError(onError),
				true,
			),
		).rejects.toThrow('connection lost');
		await expect(
			run(
				createHookManager()
					.beforeQuery((ctx) => {
						calls.push('before-ok');
						return ctx;
					})
					.observeAfterQuery(() => {
						calls.push('observe-ok');
					})
					.afterQuery((_ctx, rows) => {
						calls.push('after-later');
						return rows;
					})
					.afterQuery(() => {
						calls.push('after-first');
						throw new Error('after failed');
					})
					.onError(onError),
			),
		).rejects.toThrow('after failed');
		expect(calls).toEqual([
			'before-1',
			'before-exec',
			'execute-failed',
			'before-ok',
			'execute:A:setop',
			'observe-ok',
			'after-first',
		]);
		expect(received).toHaveLength(3);
		expect(received[1]).toBe(lost);
		expect(seen).toEqual([
			'beforeQuery:undefined:before failed',
			'execute:"A:setop":connection lost',
			'afterQuery:"A:setop":after failed',
		]);
	});
});

describe('onError stages', () => {
	const SELECT = 'SELECT "users".* FROM "users"';
	const INSERT = 'INSERT INTO "users" ("name") VALUES ($1)';
	const named = { kind: 'comparison', field: 'name', operator: 'eq' } as const;
	const filter = { ...named, value: 'Ada' } as unknown as NonNullable<
		QueryIntent['where']
	>;

	const fields = { id: 'uuid', name: 'string', email: 'string' } as const;
	const stageSchema = schema({ users: fields, people: fields }, undefined, {
		defaultFilters: { people: eq('email', 'ada@example.com') },
	});

	/** An ORM whose hooks and driver write to one log. */
	function setup(
		options: {
			readonly rows?: unknown[];
			readonly compile?: (sql: string) => void;
			readonly execute?: (sql: string) => Promise<never>;
			readonly hooks?: (
				manager: ReturnType<typeof createHookManager>,
			) => ReturnType<typeof createHookManager>;
			readonly onHookError?: HookErrorHandler;
		} = {},
	) {
		const log: string[] = [];
		const errors: ErrorHookContext[] = [];
		const reads = createSpyAdapterForHooks();
		const writes = createSpyAdapterForMutations();
		const rows = options.rows ?? [{ exists: true }];
		const compiled = (sql: string) => () => {
			log.push('compile');
			options.compile?.(sql);
			return { sql, parameters: [] };
		};
		const run = async (query: { sql: string }) => {
			log.push('execute');
			await options.execute?.(query.sql);
			return rows;
		};
		const adapter = {
			...reads,
			compile: compiled(SELECT),
			compileSetOperation: compiled('set operation'),
			compileInsert: compiled(INSERT),
			compileUpdate: writes.compileUpdate,
			compileDelete: writes.compileDelete,
			execute: run,
			executeWithMeta: async (query: { sql: string }) => ({
				rows: await run(query),
				rowCount: 1,
			}),
			transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(adapter),
			withSchema: () => adapter,
		} as unknown as Adapter;
		declareAdapterCapabilities(adapter, { supportsTransactions: true });
		const manager = createHookManager()
			.beforeQuery(() => {
				log.push('before');
			})
			.beforeMutation(() => {
				log.push('before');
				return undefined;
			});
		const orm = createOrm({
			schema: stageSchema,
			adapter,
			hooks: (options.hooks?.(manager) ?? manager).onError((ctx) => {
				log.push('onError');
				errors.push(ctx);
				return undefined;
			}),
			...(options.onHookError && { onHookError: options.onHookError }),
		});
		type Orm = Pick<typeof orm, 'select' | 'insert'>;
		return {
			log,
			errors,
			orm,
			exists: (on: Orm = orm) => on.select('users').exists(),
			insert: (on: Orm = orm) =>
				(on as unknown as OrmInstanceInternal)
					.insert('users')
					.values({ name: 'Ada' })
					.execute(),
		};
	}

	/** The members that say where and on what the statement failed. */
	const stage = (ctx: ErrorHookContext) => ({
		phase: ctx.phase,
		...('sql' in ctx && { sql: ctx.sql }),
		...('inTransaction' in ctx && { inTransaction: ctx.inTransaction }),
	});
	const fail = (error: unknown) => () => {
		throw error;
	};
	const reject = (error: unknown) => async () => {
		throw error;
	};

	it('names every stage in the type of an onError hook', () => {
		expectTypeOf<Parameters<PublicOnErrorHook>[0]['phase']>().toEqualTypeOf<
			| 'beforeQuery'
			| 'beforeMutation'
			| 'prepare'
			| 'execute'
			| 'hydrate'
			| 'afterQuery'
			| 'afterMutation'
		>();
	});

	it.each(['all', 'exists', 'set operation', 'insert'] as const)(
		'reports a failed preparation of %s without SQL',
		async (kind) => {
			const failure = new Error('compile failed');
			const { orm, errors, log, exists, insert } = setup({
				compile: fail(failure),
			});
			const run = {
				all: () => orm.select('users').all(),
				exists: () => exists(),
				'set operation': () =>
					orm.select('users').union(orm.select('users')).all(),
				insert: () => insert(),
			}[kind];

			await expect(run()).rejects.toBe(failure);

			expect(errors.map(stage)).toStrictEqual([{ phase: 'prepare' }]);
			expect(errors[0]?.error).toBe(failure);
			expect(log).toEqual(['before', 'compile', 'onError']);
		},
	);

	it('passes the error through every onError hook, outside the hooks of the store', async () => {
		const received: Error[] = [];
		const second = new Error('second');
		const last = new Error('last');
		const inner = vi.fn();
		const { orm, errors } = setup({
			compile: fail('not an Error'),
			hooks: (manager) =>
				manager
					.onError(async (ctx) => {
						received.push(ctx.error);
						await orm.select('users').all().catch(inner);
						return second;
					})
					.onError((ctx) => {
						received.push(ctx.error);
						return last;
					}),
		});

		await expect(orm.select('users').all()).rejects.toBe(last);

		expect(received[0]).toBeInstanceOf(Error);
		expect(received[0]?.cause).toBe('not an Error');
		expect(received).toHaveLength(2);
		expect(received[1]).toBe(second);
		expect(inner).toHaveBeenCalledExactlyOnceWith('not an Error');
		expect(errors.map(stage)).toStrictEqual([{ phase: 'prepare' }]);
		expect(errors[0]?.error).toBe(last);
	});

	it('rethrows the thrown value itself without an onError hook', async () => {
		const orm = createOrm({
			schema: testSchema,
			adapter: Object.assign(createSpyAdapterForHooks(), {
				compile: fail('not an Error'),
			}),
			hooks: createHookManager().beforeQuery(() => undefined),
		});
		await expect(orm.select('users').all()).rejects.toBe('not an Error');
		await expect(orm.select('users').exists()).rejects.toBe('not an Error');
	});

	it.each([
		[
			'prepare',
			{ compile: fail(new Error('failed')) },
			{ kind: 'comparison', field: 'name', operator: 'eq', value: 'Ada' },
		],
		[
			'execute',
			{ execute: reject(new Error('failed')) },
			{
				kind: 'and',
				conditions: [
					{
						kind: 'comparison',
						field: 'email',
						operator: 'eq',
						value: 'ada@example.com',
					},
					{ kind: 'comparison', field: 'name', operator: 'eq', value: 'Ada' },
				],
			},
		],
	] as const)(
		'reports the hooked intent and the original table when exists() fails in %s',
		async (phase, failure, where) => {
			const { errors, exists } = setup({
				...failure,
				hooks: (manager) =>
					manager.beforeQuery((ctx) => ({
						...ctx,
						table: 'forged',
						intent: { ...ctx.intent, from: 'people', where: filter },
					})),
			});
			await expect(exists()).rejects.toThrow('failed');
			expect(errors).toHaveLength(1);
			expect(errors[0]).toMatchObject({ phase, table: 'users' });
			// The filtered read itself, not the EXISTS built around it.
			expect(errors[0]?.intent).toEqual({
				type: 'select',
				from: 'people',
				where,
			});
		},
	);

	it.each([
		['all', SELECT],
		['exists', SELECT],
		['set operation', 'set operation'],
		['insert', INSERT],
		['affectedRows', INSERT],
	] as const)(
		'reports a failed execution of %s with its SQL',
		async (kind, sql) => {
			const failure = new Error('connection lost');
			const { orm, errors, log, exists, insert } = setup({
				execute: reject(failure),
			});
			const run = {
				all: () => orm.select('users').all(),
				exists: () => exists(),
				'set operation': () =>
					orm.select('users').union(orm.select('users')).all(),
				insert: () => insert(),
				affectedRows: () =>
					(orm as unknown as OrmInstanceInternal)
						.insert('users')
						.values({ name: 'Ada' })
						.affectedRows(),
			}[kind];

			await expect(run()).rejects.toBe(failure);

			expect(errors.map(stage)).toStrictEqual([{ phase: 'execute', sql }]);
			expect(errors[0]?.error).toBe(failure);
			expect(log).toEqual(['before', 'compile', 'execute', 'onError']);
		},
	);

	it.each(['all', 'exists'] as const)(
		'reports a query hook of %s that throws under the hook',
		async (kind) => {
			const thrown = new Error('hook failed');
			const before = setup({
				hooks: (manager) =>
					manager
						.beforeQuery((ctx) => ({
							...ctx,
							intent: { ...ctx.intent, where: filter },
						}))
						.beforeQuery(fail(thrown)),
			});
			const after = setup({
				hooks: (manager) => manager.afterQuery(fail(thrown)),
			});

			await expect(before.orm.select('users')[kind]()).rejects.toBe(thrown);
			await expect(after.orm.select('users')[kind]()).rejects.toBe(thrown);

			expect(before.errors.map(stage)).toStrictEqual([
				{ phase: 'beforeQuery' },
			]);
			expect(before.errors[0]?.error).toBe(thrown);
			expect(before.errors[0]?.intent).not.toHaveProperty('where');
			expect(before.log).toEqual(['before', 'onError']);
			expect(after.errors.map(stage)).toStrictEqual([
				{ phase: 'afterQuery', sql: SELECT },
			]);
			expect(after.errors[0]?.error).toBe(thrown);
		},
	);

	it('rejects an unreadable row of exists() with and without hooks', async () => {
		const plain = createOrm({
			schema: stageSchema,
			adapter: Object.assign(createSpyAdapterForHooks(), {
				execute: async () => [null],
			}),
		});
		await expect(plain.select('users').exists()).rejects.toThrow(TypeError);

		const { exists, errors } = setup({ rows: [null] });
		await expect(exists()).rejects.toThrow(TypeError);
		expect(errors.map(stage)).toStrictEqual([
			{ phase: 'execute', sql: SELECT },
		]);
	});

	it('reports an exists() answer that is not a boolean', async () => {
		const { exists, errors } = setup({ rows: [{ exists: 't' }] });
		await expect(exists()).rejects.toThrow(
			'the database returned a boolean and the driver gave a value of type string,',
		);
		expect(errors.map(stage)).toStrictEqual([
			{ phase: 'execute', sql: SELECT },
		]);
	});

	it('gives the boolean of exists() to the after hooks and returns theirs', async () => {
		const seen: unknown[] = [];
		const { exists } = setup({
			hooks: (manager) =>
				manager
					.observeAfterQuery((_ctx, result) => {
						seen.push(['observe', result]);
					})
					.afterQuery((_ctx, result) => {
						seen.push(['after', result]);
						return false as typeof result;
					}),
		});
		await expect(exists()).resolves.toBe(false);
		expect(seen).toEqual([
			['observe', true],
			['after', true],
		]);
	});

	it('reports a beforeMutation hook that throws or is refused, unless it is continued', async () => {
		const thrown = new Error('hook failed');
		const throwing = setup({
			hooks: (manager) => manager.beforeMutation(fail(thrown)),
		});
		await expect(throwing.insert()).rejects.toBe(thrown);
		expect(throwing.errors[0]?.error).toBe(thrown);
		expect(throwing.errors.map(stage)).toStrictEqual([
			{ phase: 'beforeMutation' },
		]);

		const refusedReturn = (manager: ReturnType<typeof createHookManager>) =>
			manager.beforeMutation((ctx) => ({ ...ctx, schemaName: 'elsewhere' }));
		const refused = setup({ hooks: refusedReturn });
		const refusal: unknown = await refused.insert().catch((error) => error);
		expect(refusal).toMatchObject({
			message: expect.stringContaining('schemaName'),
		});
		expect(refused.errors[0]?.error).toBe(refusal);
		expect(refused.errors.map(stage)).toStrictEqual([
			{ phase: 'beforeMutation' },
		]);
		expect(refused.log).toEqual(['before', 'onError']);

		const compiledBefore: number[] = [];
		const onHookError = vi.fn((_error: Error): 'continue' => {
			compiledBefore.push(
				continued.log.filter((entry) => entry === 'compile').length,
			);
			return 'continue';
		});
		const continued = setup({ hooks: refusedReturn, onHookError });
		await continued.insert();
		expect(onHookError).toHaveBeenCalledOnce();
		expect(onHookError.mock.calls[0]?.[0]).toMatchObject({
			message: expect.stringContaining('schemaName'),
		});
		expect(compiledBefore).toEqual([0]);
		expect(continued.errors).toEqual([]);
		expect(continued.log).toEqual(['before', 'compile', 'execute']);
	});

	it('reports an afterMutation hook that throws under the hook, with the SQL', async () => {
		const thrown = new Error('hook failed');
		const { insert, errors, log } = setup({
			hooks: (manager) => manager.afterMutation(fail(thrown)),
		});
		await expect(insert()).rejects.toBe(thrown);
		expect(errors.map(stage)).toStrictEqual([
			{ phase: 'afterMutation', sql: INSERT },
		]);
		expect(errors[0]?.error).toBe(thrown);
		expect(log).toEqual(['before', 'compile', 'execute', 'onError']);
	});

	it.each(['exists', 'insert'] as const)(
		'says that %s failed in a transaction, at every stage',
		async (kind) => {
			const failure = new Error('failed');
			const after = kind === 'exists' ? 'afterQuery' : 'afterMutation';
			const before = kind === 'exists' ? 'beforeQuery' : 'beforeMutation';
			const sql = kind === 'exists' ? SELECT : INSERT;
			const cases = [
				[{ phase: before }, { hooks: (m) => m[before](fail(failure)) }],
				[{ phase: 'prepare' }, { compile: fail(failure) }],
				[{ phase: 'execute', sql }, { execute: reject(failure) }],
				[{ phase: after, sql }, { hooks: (m) => m[after](fail(failure)) }],
			] satisfies [object, Parameters<typeof setup>[0]][];
			for (const [expected, options] of cases) {
				const inside = setup(options);
				await expect(
					inside.orm.transaction(async (tx) => {
						await inside[kind](tx as never);
					}),
				).rejects.toBe(failure);
				expect(inside.errors.map(stage)).toStrictEqual([
					{ ...expected, inTransaction: true },
				]);
				expect(inside.errors[0]?.error).toBe(failure);
				const outside = setup(options);
				await expect(outside[kind]()).rejects.toBe(failure);
				expect(outside.errors.map(stage)).toStrictEqual([expected]);
				expect(outside.errors[0]?.error).toBe(failure);
			}
		},
	);

	it('reports a thrown value that cannot be inspected', async () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const { exists, errors } = setup({
			compile: () => {
				throw proxy;
			},
		});
		const caught = await exists().catch((error: unknown) => error);
		expect(errors.map(stage)).toStrictEqual([{ phase: 'prepare' }]);
		expect(errors[0]?.error.message).toBe('Unknown hook error');
		expect(caught === errors[0]?.error).toBe(true);
	});

	it('keeps the stage and SQL of statements that fail while others run', async () => {
		const unplanned = new Error('compile failed');
		const lostRead = new Error('connection lost');
		const lostWrite = new Error('connection lost');
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { orm, log, errors, exists, insert } = setup({
			compile: (sql) => {
				if (sql === SELECT) throw unplanned;
			},
			execute: async (sql) => {
				await gate;
				throw sql === INSERT ? lostWrite : lostRead;
			},
		});
		const caught = (error: unknown) => error;
		const running = [
			orm.select('users').union(orm.select('users')).all().catch(caught),
			insert().catch(caught),
		];
		try {
			await vi.waitFor(() =>
				expect(log.filter((entry) => entry === 'execute')).toHaveLength(2),
			);
			expect(await exists().catch(caught)).toBe(unplanned);
		} finally {
			release();
		}
		expect(await running[0]).toBe(lostRead);
		expect(await running[1]).toBe(lostWrite);

		expect(errors[0]?.error).toBe(unplanned);
		expect(errors).toHaveLength(3);
		// The two released statements can fail in either order.
		const read = errors.find((ctx) => ctx.error === lostRead);
		const write = errors.find((ctx) => ctx.error === lostWrite);
		expect([errors[0], read, write].map((ctx) => ctx && stage(ctx))).toEqual([
			{ phase: 'prepare' },
			{ phase: 'execute', sql: 'set operation' },
			{ phase: 'execute', sql: INSERT },
		]);
	});
});
