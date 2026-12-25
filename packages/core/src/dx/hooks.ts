/**
 * @module hooks
 * Query/Mutation hook system for cross-cutting concerns.
 * Part of E17b: Query Hooks System.
 *
 * Hooks enable intercepting query/mutation execution for logging,
 * auditing, caching, data transformation, and tenant injection.
 *
 * @example
 * ```typescript
 * const hooks = createHookManager()
 *   .beforeQuery(ctx => {
 *     console.log(`Query on ${ctx.table}`);
 *     return ctx;
 *   })
 *   .afterQuery((ctx, results) => {
 *     console.log(`Got ${results.length} rows in ${ctx.duration}ms`);
 *     return results;
 *   });
 *
 * const orm = createOrm({ schema, adapter, hooks });
 * ```
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type {
	BatchUpdateIntent,
	MutationIntent as CanonicalMutationIntent,
	CteQueryIntent,
	InsertIntent,
	QueryIntent,
	SetOperationIntent,
	UpdateIntent,
	UpsertIntent,
} from '../intent-ast.js';
import { TYPED_RELATION_REFS } from './symbols.js';

// ============================================================================
// Hook Context Types
// ============================================================================

/** Query execution result types for afterQuery generics */
export type QueryResultType = 'all' | 'first' | 'exists';

/**
 * Context passed to query hooks (beforeQuery/afterQuery).
 * Frozen via Object.freeze — hooks must return new objects to modify.
 */
export type QueryHookContext = {
	readonly table: string;
	readonly operation: 'select';
	readonly intent: QueryIntent;
	readonly schemaName?: string;
	readonly inTransaction?: boolean;
	readonly correlationId?: string;
	readonly resultType: QueryResultType;
	readonly isStreaming?: boolean;
	/**
	 * Set on a read a beforeQuery hook cannot change: a CTE or set-operation
	 * read, an NQL read with bindings and each read step of an NQL program.
	 * Returning a different `intent` or `statement` object rejects the read,
	 * including a copy of the original. `if (ctx.fixed) return ctx;` lets the
	 * read proceed. A return with the original objects can carry a
	 * `correlationId`. The context and the rows a hook receives are read-only.
	 */
	readonly fixed?: true;
	/**
	 * The outer statement of a CTE or set-operation read, as written: its
	 * CTEs, or its operator and operands, with their query-local names.
	 * `intent` is then its outer query or left-most operand, and `table` that
	 * query's source, which can be a CTE or binding name.
	 */
	readonly statement?: CteQueryIntent | SetOperationIntent;
	// Available in afterQuery only:
	readonly sql?: string;
	/** Query parameters. May contain PII — redact before logging. */
	readonly parameters?: readonly unknown[];
	readonly duration?: number;
};

/** Union of all mutation intent types: the canonical union of `@dbsp/types`. */
export type MutationIntent = CanonicalMutationIntent;

/** Mutation operation types */
export type MutationOperation =
	| 'insert'
	| 'insert_from'
	| 'update'
	| 'batchUpdate'
	| 'delete'
	| 'upsert'
	| 'upsert_from'
	| 'insert_select'
	| 'upsert_select';

/**
 * Context passed to mutation hooks (beforeMutation/afterMutation).
 * Frozen via Object.freeze (shallow).
 *
 * `data` holds the written values: for `insert` and `upsert` the row, or the
 * rows array when there are several; for `update` the `set` object; for
 * `batchUpdate` the rows array (match keys included); `delete`,
 * `insert_from`, `upsert_from`, `insert_select` and `upsert_select` have no
 * `data`. In an NQL tag mutation an
 * interpolated value is a `{ kind: 'param', value }` cell and a literal is the
 * plain value. A `beforeMutation` hook may change
 * only `data` and `correlationId` (see {@link BeforeMutationHook}).
 */
export type MutationHookContext<T = unknown> = {
	readonly table: string;
	readonly operation: MutationOperation;
	readonly intent: MutationIntent;
	readonly schemaName?: string;
	readonly inTransaction?: boolean;
	readonly correlationId?: string;
	readonly cardinality: 'single' | 'bulk';
	readonly data?: T | T[] | Partial<T>;
	// Available in afterMutation only:
	readonly sql?: string;
	/** Query parameters. May contain PII — redact before logging. */
	readonly parameters?: readonly unknown[];
	/** Milliseconds from the start of the hooks to the end of the database execution. */
	readonly duration?: number;
	readonly affectedRows?: number;
};

/**
 * The stage of a statement an error left.
 *
 * - `beforeQuery`, `beforeMutation`: a before hook, or the check of the context
 *   it returned
 * - `prepare`: planning or compiling the statement
 * - `execute`: running it, decoding the rows the server returned included
 * - `hydrate`: adding the included relations to the rows of a read
 * - `afterQuery`: an after hook, or preparing what it receives; the read had
 *   completed
 * - `afterMutation`: an after hook, preparing what it receives, or reading the
 *   list it returned; the statement had completed
 *
 * `stream().throw(error)` also reports `afterQuery`, whether or not the read
 * had started.
 */
export type HookPhase =
	| 'beforeQuery'
	| 'beforeMutation'
	| 'prepare'
	| 'execute'
	| 'hydrate'
	| 'afterQuery'
	| 'afterMutation';

/**
 * Context passed to onError hooks.
 */
export type ErrorHookContext = {
	readonly table: string;
	readonly operation: string;
	readonly error: Error;
	readonly intent: QueryIntent | MutationIntent;
	readonly phase: HookPhase;
	/**
	 * The SQL of the statement, from `execute` on; absent before, and for
	 * `stream().throw(error)`. It can hold values written into the text with
	 * `literal()` or `sql()`.
	 */
	readonly sql?: string;
	readonly inTransaction?: boolean;
};

// ============================================================================
// Hook Signatures
// ============================================================================

/** Hook invoked before query execution. Can modify intent via return. */
export type BeforeQueryHook = (
	ctx: QueryHookContext,
) => QueryHookContext | Promise<QueryHookContext> | undefined;

/** Observer invoked after query execution. Its return value is ignored. */
export type AfterQueryObserver = (
	ctx: QueryHookContext,
	result: unknown,
) => void | Promise<void>;

/** Hook invoked after query execution. Can transform results without changing their shape. */
export type AfterQueryHook = <R>(
	ctx: QueryHookContext,
	result: R,
) => R | Promise<R> | undefined;

/**
 * Hook invoked before mutation execution.
 *
 * It may change only the written values (`data`, returned in a new context or
 * edited in place) and `correlationId`. The returned values pass the checks of
 * the method that writes them (`values()`, `set()`, `batchSet()`), and the
 * statement executes them. Any other changed key (`intent`, `schemaName`, an
 * extra key …) is refused by name, so a returned context cannot add a WHERE
 * predicate. The intent is frozen at the top level; editing objects inside it
 * is unsupported. A hook that fails has its edits to its `data` containers
 * discarded.
 */
export type BeforeMutationHook = <T>(
	ctx: MutationHookContext<T>,
) => MutationHookContext<T> | Promise<MutationHookContext<T>> | undefined;

/** Observer invoked after mutation execution. Its return value is ignored. */
export type AfterMutationObserver = (
	ctx: MutationHookContext,
	result: unknown,
) => void | Promise<void>;

type ObserverRegistration<
	T extends (...args: never[]) => unknown,
	TObserver extends (...args: never[]) => unknown,
> = ReturnType<T> extends ReturnType<TObserver> ? unknown : never;

/** Hook invoked after mutation execution. Can transform RETURNING results without changing their shape. */
export type AfterMutationHook = <T>(
	ctx: MutationHookContext<T>,
	result: T[],
) => T[] | Promise<T[]> | undefined;

/** Hook invoked on query/mutation errors. Can transform the error. */
export type OnErrorHook = (
	ctx: ErrorHookContext,
) => undefined | Error | Promise<undefined | Error>;

/**
 * Error handler for hook failures.
 * Returns 'continue' to skip failed hook, 'abort' to propagate error.
 */
export type HookErrorHandler = (
	error: Error,
	hookName: string,
	ctx: QueryHookContext | MutationHookContext,
	phase: string,
) => 'continue' | 'abort';

/**
 * Diagnostic sink for observer failures and snapshot skips.
 *
 * Unlike {@link HookErrorHandler}, this handler has no control-flow return:
 * observer diagnostics always go to a void sink and can never abort work that
 * has already executed.
 */
export type ObserverErrorHandler = (
	error: Error,
	observerName: string,
	phase: 'afterQuery' | 'afterMutation',
) => void | Promise<void>;

/** @internal Normalize unknown thrown values without allowing coercion to throw. */
export function normalizeHookError(error: unknown): Error {
	try {
		if (error instanceof Error) return error;
		return new Error(String(error), { cause: error });
	} catch {
		return new Error('Unknown hook error', { cause: error });
	}
}

type ObserverSnapshot<T> = { readonly value: T } | { readonly error: unknown };

function snapshotForObserver<T>(value: T): ObserverSnapshot<T> {
	try {
		return { value: structuredClone(value) };
	} catch (error) {
		return { error };
	}
}

function reportObserverDiagnostic(...args: readonly unknown[]): void {
	try {
		console.error(...args);
	} catch {
		// Diagnostics are a void sink: a replaced console must not affect callers.
	}
}

async function reportObserverFailure(
	error: unknown,
	hookName: string,
	phase: 'afterQuery' | 'afterMutation',
	onObserverError?: ObserverErrorHandler,
): Promise<void> {
	const normalized = normalizeHookError(error);
	if (onObserverError) {
		try {
			await onObserverError(normalized, hookName, phase);
			return;
		} catch (sinkError) {
			reportObserverDiagnostic(
				`[dbsp] ${phase} observer error sink failed:`,
				normalizeHookError(sinkError),
			);
			return;
		}
	}
	reportObserverDiagnostic(
		`[dbsp] ${phase} observer failed (${hookName}):`,
		normalized,
	);
}

// ============================================================================
// Hook Manager Interface
// ============================================================================

/** Immutable builder interface for registering hooks */
export interface HookManager {
	beforeQuery(hook: BeforeQueryHook): HookManager;
	observeAfterQuery<T extends AfterQueryObserver>(
		observer: T & ObserverRegistration<T, AfterQueryObserver>,
	): HookManager;
	afterQuery(hook: AfterQueryHook): HookManager;
	beforeMutation(hook: BeforeMutationHook): HookManager;
	observeAfterMutation<T extends AfterMutationObserver>(
		observer: T & ObserverRegistration<T, AfterMutationObserver>,
	): HookManager;
	afterMutation(hook: AfterMutationHook): HookManager;
	onError(hook: OnErrorHook): HookManager;
	freeze(): HookManager;
}

// ============================================================================
// Internal Hook Storage
// ============================================================================

/** @internal Hook storage — exposed for runner access */
export type HookStore = {
	readonly beforeQuery: readonly BeforeQueryHook[];
	readonly afterQueryObservers: readonly AfterQueryObserver[];
	readonly afterQuery: readonly AfterQueryHook[];
	readonly beforeMutation: readonly BeforeMutationHook[];
	readonly afterMutationObservers: readonly AfterMutationObserver[];
	readonly afterMutation: readonly AfterMutationHook[];
	readonly onError: readonly OnErrorHook[];
	readonly frozen: boolean;
};

// ============================================================================
// Hook Manager Implementation
// ============================================================================

class HookManagerImpl implements HookManager {
	private readonly store: HookStore;

	constructor(store?: HookStore) {
		this.store = store ?? {
			beforeQuery: [],
			afterQueryObservers: [],
			afterQuery: [],
			beforeMutation: [],
			afterMutationObservers: [],
			afterMutation: [],
			onError: [],
			frozen: false,
		};
	}

	beforeQuery(hook: BeforeQueryHook): HookManager {
		this.assertNotFrozen();
		return new HookManagerImpl({
			...this.store,
			beforeQuery: [...this.store.beforeQuery, hook],
		});
	}

	observeAfterQuery<T extends AfterQueryObserver>(
		observer: T & ObserverRegistration<T, AfterQueryObserver>,
	): HookManager {
		this.assertNotFrozen();
		return new HookManagerImpl({
			...this.store,
			afterQueryObservers: [...this.store.afterQueryObservers, observer],
		});
	}

	afterQuery(hook: AfterQueryHook): HookManager {
		this.assertNotFrozen();
		return new HookManagerImpl({
			...this.store,
			afterQuery: [...this.store.afterQuery, hook],
		});
	}

	beforeMutation(hook: BeforeMutationHook): HookManager {
		this.assertNotFrozen();
		return new HookManagerImpl({
			...this.store,
			beforeMutation: [...this.store.beforeMutation, hook],
		});
	}

	observeAfterMutation<T extends AfterMutationObserver>(
		observer: T & ObserverRegistration<T, AfterMutationObserver>,
	): HookManager {
		this.assertNotFrozen();
		return new HookManagerImpl({
			...this.store,
			afterMutationObservers: [...this.store.afterMutationObservers, observer],
		});
	}

	afterMutation(hook: AfterMutationHook): HookManager {
		this.assertNotFrozen();
		return new HookManagerImpl({
			...this.store,
			afterMutation: [...this.store.afterMutation, hook],
		});
	}

	onError(hook: OnErrorHook): HookManager {
		this.assertNotFrozen();
		return new HookManagerImpl({
			...this.store,
			onError: [...this.store.onError, hook],
		});
	}

	freeze(): HookManager {
		if (this.store.frozen) return this;
		return new HookManagerImpl({ ...this.store, frozen: true });
	}

	/** @internal Access hook store for runner */
	getStore(): HookStore {
		return this.store;
	}

	private assertNotFrozen(): void {
		if (this.store.frozen) {
			throw new Error(
				'HookManager is frozen — hooks cannot be added after ORM creation. ' +
					'Register all hooks before passing to createOrm().',
			);
		}
	}
}

// ============================================================================
// Hook Runner
// ============================================================================

/**
 * @internal
 * Extracts the hook store from a HookManager.
 * Used by ORM internals to access hooks for execution.
 */
export function getHookStore(manager: HookManager): HookStore {
	return (manager as HookManagerImpl).getStore();
}

// ============================================================================
// Re-entrancy Guard (INV-07)
// ============================================================================

/**
 * @internal
 * The hook stores whose operation is in a guarded span, per async call chain.
 * A nested operation issued from that chain (directly, or through work it
 * awaits or schedules) skips the store's hooks; a concurrent operation started
 * elsewhere does not inherit the set and runs its hooks.
 */
const activeHookStores = new AsyncLocalStorage<ReadonlySet<HookStore>>();

/**
 * @internal
 * Executes `fn` within a re-entrancy guard.
 * While `fn` runs — and in every async continuation it creates — `hasHooks(store)`
 * returns false, preventing infinite loops when hooks issue queries/mutations.
 */
export async function withReentrancyGuard<R>(
	store: HookStore,
	fn: (store: HookStore) => Promise<R>,
): Promise<R> {
	const active = activeHookStores.getStore();
	const next = new Set(active);
	next.add(store);
	return activeHookStores.run(next, () => fn(store));
}

/** @internal Whether after-query transformers or observers are registered. */
export function hasAfterQueryHooks(store: HookStore): boolean {
	return store.afterQuery.length > 0 || store.afterQueryObservers.length > 0;
}

/**
 * @internal
 * Checks whether a hook manager has any hooks registered
 * AND is not currently in a re-entrant execution.
 * Used for zero-cost optimization: skip hook execution when no hooks exist
 * or when called from within a guarded operation of the same store.
 */
export function hasHooks(store: HookStore): boolean {
	// Re-entrancy guard: skip when this async chain is inside a guarded
	// operation of the same store.
	if (activeHookStores.getStore()?.has(store)) return false;

	return (
		store.beforeQuery.length > 0 ||
		store.afterQueryObservers.length > 0 ||
		store.afterQuery.length > 0 ||
		store.beforeMutation.length > 0 ||
		store.afterMutationObservers.length > 0 ||
		store.afterMutation.length > 0 ||
		store.onError.length > 0
	);
}

type SnapshotObserver<TContext> = (
	ctx: TContext,
	result: unknown,
) => void | Promise<void>;

async function runObservers<TContext>(
	observers: readonly SnapshotObserver<TContext>[],
	ctx: TContext,
	result: unknown,
	phase: 'afterQuery' | 'afterMutation',
	onObserverError?: ObserverErrorHandler,
): Promise<void> {
	for (let i = observers.length - 1; i >= 0; i--) {
		const observer = observers[i];
		if (!observer) continue;
		const hookName = observer.name || 'anonymous';
		const contextSnapshot = snapshotForObserver(ctx);
		const resultSnapshot = snapshotForObserver(result);
		if ('error' in contextSnapshot) {
			await reportObserverFailure(
				new Error('Observer skipped because its snapshot could not be cloned', {
					cause: contextSnapshot.error,
				}),
				hookName,
				phase,
				onObserverError,
			);
			continue;
		}
		if ('error' in resultSnapshot) {
			await reportObserverFailure(
				new Error('Observer skipped because its snapshot could not be cloned', {
					cause: resultSnapshot.error,
				}),
				hookName,
				phase,
				onObserverError,
			);
			continue;
		}
		try {
			await observer(
				Object.freeze(contextSnapshot.value),
				resultSnapshot.value,
			);
		} catch (error) {
			await reportObserverFailure(error, hookName, phase, onObserverError);
		}
	}
}

/**
 * @internal
 * Runs afterQuery observers in reverse registration order (LIFO).
 * Observer return values are intentionally ignored.
 */
export async function runAfterQueryObservers(
	observers: readonly AfterQueryObserver[],
	ctx: QueryHookContext,
	result: unknown,
	onObserverError?: ObserverErrorHandler,
): Promise<void> {
	if (observers.length === 0) return;
	return runObservers(observers, ctx, result, 'afterQuery', onObserverError);
}

/** A hook that builds its intent anew does not know the key of the typed refs. */
function keepTypedRelationRefs(
	returned: QueryHookContext,
	received: QueryHookContext,
): QueryHookContext {
	const refs = Object.getOwnPropertyDescriptor(
		received.intent,
		TYPED_RELATION_REFS,
	)?.value;
	return refs === undefined ||
		!returned.intent ||
		Object.hasOwn(returned.intent, TYPED_RELATION_REFS)
		? returned
		: {
				...returned,
				intent: Object.assign(
					{ ...returned.intent },
					{ [TYPED_RELATION_REFS]: refs },
				),
			};
}

/**
 * @internal
 * Runs beforeQuery hooks in registration order (FIFO).
 * Returns the (potentially modified) context.
 * Context is frozen before each hook invocation.
 */
export async function runBeforeQueryHooks(
	hooks: readonly BeforeQueryHook[],
	ctx: QueryHookContext,
	onHookError?: HookErrorHandler,
	/**
	 * Checks each context a hook returns against the one the hook received,
	 * before the next hook runs, and gives the context the next hook receives.
	 */
	accept?: (
		returned: QueryHookContext,
		received: QueryHookContext,
	) => QueryHookContext,
): Promise<QueryHookContext> {
	let current = ctx;
	for (const hook of hooks) {
		const frozen = Object.freeze({ ...current });
		let result: QueryHookContext | undefined;
		try {
			result = (await hook(frozen)) ?? undefined;
		} catch (error) {
			if (onHookError) {
				const action = onHookError(
					normalizeHookError(error),
					hook.name || 'anonymous',
					frozen,
					'beforeQuery',
				);
				if (action === 'continue') continue;
			}
			throw error;
		}
		if (result !== undefined && result !== null) {
			const returned = keepTypedRelationRefs(result, frozen);
			current = accept ? accept(returned, frozen) : returned;
		}
	}
	return current;
}

/**
 * @internal
 * Runs afterMutation observers in reverse registration order (LIFO).
 * Observer return values are intentionally ignored.
 */
export async function runAfterMutationObservers(
	observers: readonly AfterMutationObserver[],
	ctx: MutationHookContext,
	result: unknown,
	onObserverError?: ObserverErrorHandler,
): Promise<void> {
	if (observers.length === 0) return;
	return runObservers(observers, ctx, result, 'afterMutation', onObserverError);
}

/**
 * @internal
 * Runs afterQuery hooks in reverse registration order (LIFO — middleware semantics).
 * Returns the (potentially transformed) result.
 */
export async function runAfterQueryHooks<R>(
	hooks: readonly AfterQueryHook[],
	ctx: QueryHookContext,
	result: R,
	onHookError?: HookErrorHandler,
): Promise<R> {
	let current = result;
	// LIFO order: last registered hook runs first
	for (let i = hooks.length - 1; i >= 0; i--) {
		const hook = hooks[i];
		if (!hook) continue;
		const frozen = Object.freeze({ ...ctx });
		try {
			const transformed = await hook(frozen, current);
			if (transformed !== undefined && transformed !== null) {
				current = transformed;
			}
		} catch (error) {
			if (onHookError) {
				const action = onHookError(
					normalizeHookError(error),
					hook.name || 'anonymous',
					frozen,
					'afterQuery',
				);
				if (action === 'continue') continue;
			}
			throw error;
		}
	}
	return current;
}

/**
 * @internal
 * The production checks of `beforeMutation` returns (written values only,
 * #637). `candidate()` gives the context the next hook receives — a fresh copy
 * of the last accepted values — and `accept()` checks a hook's return against
 * the context it received, throwing a named refusal or returning the next
 * hook's candidate.
 */
export type MutationHookAcceptance = {
	candidate(): MutationHookContext;
	accept(
		returned: MutationHookContext,
		received: MutationHookContext,
	): MutationHookContext;
};

/**
 * @internal
 * Runs beforeMutation hooks in registration order (FIFO).
 *
 * Without `accept` (direct calls), a hook's non-null return becomes the next
 * context unchecked. With `accept`, each hook receives `accept.candidate()`
 * and its return (or the received context, edited in place, when it returns
 * nothing) is checked inside the hook's `try`, so a refusal reaches
 * `onHookError` like a thrown error; `'continue'` keeps the last accepted
 * values.
 */
export async function runBeforeMutationHooks<T>(
	hooks: readonly BeforeMutationHook[],
	ctx: MutationHookContext<T>,
	onHookError?: HookErrorHandler,
	accept?: MutationHookAcceptance,
): Promise<MutationHookContext<T>> {
	// With `accept`, the caller passes `accept.candidate()` as `ctx`.
	let current = ctx;
	for (const hook of hooks) {
		const frozen = Object.freeze({ ...current });
		try {
			const result = await hook(frozen);
			if (accept) {
				current = accept.accept(
					(result ?? frozen) as MutationHookContext,
					frozen as MutationHookContext,
				) as MutationHookContext<T>;
			} else if (result !== undefined && result !== null) {
				current = result as MutationHookContext<T>;
			}
		} catch (error) {
			if (onHookError) {
				const action = onHookError(
					normalizeHookError(error),
					hook.name || 'anonymous',
					frozen,
					'beforeMutation',
				);
				if (action === 'continue') {
					if (accept) current = accept.candidate() as MutationHookContext<T>;
					continue;
				}
			}
			throw error;
		}
	}
	return current;
}

/**
 * @internal
 * The written values (`data`) and cardinality of a mutation intent, in the
 * form `beforeMutation` hooks see them: insert and upsert give the row of a
 * one-row list (`single`) or the rows (`bulk`); update gives its `set`
 * (`single`); batchUpdate gives its rows (`bulk`); delete, insert_from,
 * upsert_from, insert_select and upsert_select have no written values.
 */
export function extractMutationIntentData(intent: MutationIntent): {
	cardinality: 'single' | 'bulk';
	data: unknown;
} {
	if (intent.type === 'insert' || intent.type === 'upsert') {
		const values = (intent as InsertIntent | UpsertIntent).values;
		return {
			cardinality: values.length > 1 ? 'bulk' : 'single',
			data: values.length > 1 ? values : values[0],
		};
	}
	if (intent.type === 'update') {
		return { cardinality: 'single', data: (intent as UpdateIntent).set };
	}
	if (intent.type === 'batchUpdate') {
		return {
			cardinality: 'bulk',
			data: (intent as BatchUpdateIntent).updates,
		};
	}
	if (
		intent.type === 'insert_from' ||
		intent.type === 'upsert_from' ||
		intent.type === 'insert_select' ||
		intent.type === 'upsert_select'
	) {
		return { cardinality: 'bulk', data: undefined };
	}
	return { cardinality: 'single', data: undefined };
}

/**
 * @internal
 * Runs afterMutation hooks in reverse registration order (LIFO).
 */
export async function runAfterMutationHooks<T>(
	hooks: readonly AfterMutationHook[],
	ctx: MutationHookContext<T>,
	result: T[],
	onHookError?: HookErrorHandler,
): Promise<T[]> {
	let current = result;
	for (let i = hooks.length - 1; i >= 0; i--) {
		const hook = hooks[i];
		if (!hook) continue;
		const frozen = Object.freeze({ ...ctx });
		try {
			const transformed = await hook(frozen, current);
			if (transformed !== undefined && transformed !== null) {
				current = transformed as T[];
			}
		} catch (error) {
			if (onHookError) {
				const action = onHookError(
					normalizeHookError(error),
					hook.name || 'anonymous',
					frozen,
					'afterMutation',
				);
				if (action === 'continue') continue;
			}
			throw error;
		}
	}
	return current;
}

/**
 * @internal
 * Runs onError hooks. Returns transformed error or original.
 */
export async function runOnErrorHooks(
	hooks: readonly OnErrorHook[],
	ctx: ErrorHookContext,
): Promise<Error> {
	let currentError = ctx.error;
	for (const hook of hooks) {
		const frozen = Object.freeze({ ...ctx, error: currentError });
		try {
			const result = await hook(frozen);
			if (result instanceof Error) {
				currentError = result;
			}
		} catch {
			// onError hooks should not throw; if they do, ignore and continue
		}
	}
	return currentError;
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Creates a new HookManager instance for registering query/mutation hooks.
 *
 * @example
 * ```typescript
 * const hooks = createHookManager()
 *   .beforeQuery(ctx => { console.log(ctx.table); return ctx; })
 *   .afterQuery((ctx, results) => results);
 * ```
 */
export function createHookManager(): HookManager {
	return new HookManagerImpl();
}
