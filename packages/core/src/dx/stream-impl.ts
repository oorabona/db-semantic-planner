/**
 * Stream implementation extracted from QueryBuilderImpl.
 *
 * Free function that accepts a QueryBuilderImpl instance and implements the
 * stream() logic.  It accesses only fields and methods declared
 * @internal public on QueryBuilderImpl.
 *
 * @internal
 */

import type { AdapterTypedStreamOptions } from '@dbsp/types';
import {
	assertConnectionAvailable,
	type CompiledQuery,
	type Dump,
	supportsStreaming,
} from '../adapter.js';
import type { ModelIR } from '../model-ir.js';
import type { PlanOptions } from '../planner.js';
import { ExecutionError } from './errors.js';
import type { QueryHookContext } from './hooks.js';
import {
	hasHooks,
	normalizeHookError,
	runBeforeQueryHooks,
	runOnErrorHooks,
	withReentrancyGuard,
} from './hooks.js';
import type { QueryBuilderImpl } from './query-builder.js';
import type { StreamOptions } from './types.js';

function createUnsupportedStreamingError(): ExecutionError {
	return new ExecutionError({
		operation: 'stream()',
		reason:
			'The adapter declares supportsStreaming: false for this ORM instance.',
		fix: 'Use an adapter configuration that supports streaming.',
	});
}

function hasStreamTransactionBeginOptions(
	options: StreamOptions | undefined,
): boolean {
	return (
		options != null &&
		(options.isolationLevel !== undefined ||
			options.readOnly !== undefined ||
			options.lockTimeoutMs !== undefined ||
			options.statementTimeoutMs !== undefined)
	);
}

function hasRuntimeStreamSignalOption(
	options: StreamOptions | undefined,
): boolean {
	return typeof options === 'object' && options !== null && 'signal' in options;
}

function createAdapterStreamOptions(
	options: StreamOptions | undefined,
): AdapterTypedStreamOptions | undefined {
	if (
		options === undefined ||
		(options.chunkSize === undefined &&
			options.signal === undefined &&
			!hasStreamTransactionBeginOptions(options))
	) {
		return undefined;
	}
	return {
		...(options.chunkSize !== undefined && { chunkSize: options.chunkSize }),
		...(options.signal !== undefined && { signal: options.signal }),
		...(options.isolationLevel !== undefined && {
			isolationLevel: options.isolationLevel,
		}),
		...(options.readOnly !== undefined && { readOnly: options.readOnly }),
		...(options.lockTimeoutMs !== undefined && {
			lockTimeoutMs: options.lockTimeoutMs,
		}),
		...(options.statementTimeoutMs !== undefined && {
			statementTimeoutMs: options.statementTimeoutMs,
		}),
	};
}

const STREAM_RETURNED = Symbol();

function observeInitialization(
	interruption:
		| { signal: AbortSignal | undefined; closed: AbortSignal }
		| undefined,
	initialize: () => Promise<void>,
): Promise<void> {
	const initialization = initialize();
	if (!interruption) return initialization;
	const { signal, closed } = interruption;
	let removeListener: (() => void) | undefined;
	const interrupted = new Promise<void>((resolve, reject) => {
		// A listener on the caller's signal can stop propagation on that signal.
		const observed = signal ? AbortSignal.any([signal, closed]) : closed;
		const onAbort = () => {
			if (observed.reason === STREAM_RETURNED) resolve();
			else reject(observed.reason);
		};
		if (observed.aborted) {
			onAbort();
			return;
		}
		observed.addEventListener('abort', onAbort, { once: true });
		removeListener = () => observed.removeEventListener('abort', onAbort);
	});
	return Promise.race([initialization, interrupted]).finally(() =>
		removeListener?.(),
	);
}

/**
 * Create a lazy AsyncIterableIterator for streaming query results.
 *
 * Extracted from QueryBuilderImpl.stream().  All hook semantics, lazy
 * compilation, and onStart callback behaviour are preserved identically.
 *
 * @internal
 */
export function stream<TResult>(
	builder: QueryBuilderImpl<TResult>,
	options?: StreamOptions,
): AsyncIterableIterator<TResult> {
	const adapter = builder.getConfiguredAdapter();
	const hasBeginOptions = hasStreamTransactionBeginOptions(options);
	const hasSignalOption = hasRuntimeStreamSignalOption(options);
	const handlesCancellation = adapter.validateStreamOptions !== undefined;
	const adapterOptions = createAdapterStreamOptions(options);
	const signal = adapterOptions?.signal;

	// E17b: Fire beforeQuery hook with isStreaming=true (afterQuery does NOT fire for streams)
	const hookStore = builder.ctx.hookStore;
	const onHookError = builder.ctx.onHookError;
	const table = builder.from;
	const schemaName = builder.ctx.schemaName;
	const txFlag = builder.ctx.inTransaction;

	// Capture builder references needed inside the lazy iterator closure.
	// These are captured once to avoid re-reading mutable builder state on
	// every next() call (the builder could theoretically be modified between
	// iterator creation and first consumption).
	const onStartCallback = options?.onStart;

	// FIND-017: dumpResult (planning + compilation) MUST happen AFTER
	// beforeQuery hooks run, because hooks can modify the intent (e.g. inject
	// a tenant WHERE clause).  Moving compilation inside the lazy iterator's
	// first-next guard ensures hook changes are reflected in the executed SQL.
	let compiledQuery: CompiledQuery<TResult> | null = null;
	let capturedDump: Dump | null = null;
	let adapterIterator: AsyncIterableIterator<TResult> | null = null;
	let onStartCalled = false;
	let returned = false;
	let returnWon = false;
	let closing: Promise<IteratorResult<TResult>> | undefined;
	const closed = handlesCancellation ? new AbortController() : undefined;
	const interruption = closed && { signal, closed: closed.signal };

	function markReturned(): void {
		if (returned) return;
		returned = true;
		returnWon = !signal?.aborted;
		if (returnWon) closed?.abort(STREAM_RETURNED);
	}
	// The initialisation (beforeQuery hooks, planning, compilation) runs once:
	// every next() awaits it, so a second next() neither skips nor repeats it,
	// and its rejection is replayed by every next().
	let initialization: Promise<void> | null = null;

	const lazyIterator: AsyncIterableIterator<TResult> = {
		[Symbol.asyncIterator]() {
			return this;
		},
		async next() {
			if (returned) return { done: true, value: undefined };
			assertConnectionAvailable(adapter, 'stream()');
			if (!supportsStreaming(adapter)) {
				throw createUnsupportedStreamingError();
			}
			if (hasSignalOption && !handlesCancellation) {
				throw new Error(
					'stream() does not support signal; AbortSignal is only supported by transaction().',
				);
			}
			if (
				hasBeginOptions &&
				adapter.capabilities.supportsTransactionOptions !== true
			) {
				throw new Error(
					'This adapter does not support stream transaction options (isolationLevel/readOnly/lockTimeoutMs/statementTimeoutMs); it does not declare supportsTransactionOptions.',
				);
			}

			// E17b: Fire beforeQuery on first iteration (lazy), then compile with
			// the hook-modified intent.
			initialization ??= observeInitialization(interruption, async () => {
				adapter.validateStreamOptions?.(adapterOptions);
				if (hookStore && hasHooks(hookStore)) {
					// Build raw intent (without defaultFilters) — hooks see raw intent
					const rawIntent = builder.buildIntent(false);
					const ctx: QueryHookContext = {
						table,
						operation: 'select',
						intent: rawIntent,
						resultType: 'all',
						isStreaming: true,
						...(schemaName !== undefined && { schemaName }),
						...(txFlag && { inTransaction: true }),
					};

					let hookIntent = rawIntent;
					try {
						// INV-07: Re-entrancy guard — prevent infinite loops from hooks issuing queries
						const afterHookCtx = await withReentrancyGuard(hookStore, (s) =>
							runBeforeQueryHooks(s.beforeQuery, ctx, onHookError),
						);
						hookIntent = afterHookCtx.intent;
					} catch (error) {
						if (handlesCancellation && (returned || signal?.aborted)) return;
						if (hookStore.onError.length > 0) {
							// The onError callbacks run guarded too: a query they issue on
							// the same ORM must not re-enter this stream's hooks.
							throw await withReentrancyGuard(hookStore, (s) =>
								runOnErrorHooks(s.onError, {
									table,
									operation: 'select',
									error: normalizeHookError(error),
									intent: rawIntent,
									phase: 'beforeQuery',
								}),
							);
						}
						throw error;
					}

					if (returned || signal?.aborted) return;
					// Apply defaultFilters AFTER hooks (INV-01: cannot be bypassed)
					const intentAfterDefaults =
						builder.applyDefaultFiltersToIntent(hookIntent);
					const intentWithHints =
						builder.applyRelationHints(intentAfterDefaults);
					const planOptions: PlanOptions = {
						...(builder.ctx.dialectCapabilities && {
							dialectCapabilities: builder.ctx.dialectCapabilities,
						}),
						...builder.ctx.planOptionsOverride,
					};
					const planReport = builder.planBuiltIntent(
						intentWithHints,
						planOptions,
					);
					const compileOptions: { schemaName?: string; model: ModelIR } = {
						model: builder.ctx.model,
					};
					if (schemaName !== undefined) {
						compileOptions.schemaName = schemaName;
					}
					const compiled = adapter.compile<TResult>(planReport, compileOptions);
					compiledQuery = compiled;
					capturedDump = adapter.createDump(planReport, compiled);
					if (
						capturedDump.meta?.schema === undefined &&
						schemaName !== undefined
					) {
						capturedDump = {
							...capturedDump,
							meta: { ...capturedDump.meta, schema: schemaName },
						};
					}
				} else {
					const planReport = builder.plan();
					const compileOptions: { schemaName?: string; model: ModelIR } = {
						model: builder.ctx.model,
					};
					if (schemaName !== undefined) {
						compileOptions.schemaName = schemaName;
					}
					const compiled = adapter.compile<TResult>(planReport, compileOptions);
					compiledQuery = compiled;
					capturedDump = adapter.createDump(planReport, compiled);
					if (
						capturedDump.meta?.schema === undefined &&
						schemaName !== undefined
					) {
						capturedDump = {
							...capturedDump,
							meta: { ...capturedDump.meta, schema: schemaName },
						};
					}
				}
			});
			await initialization;
			if (returned) {
				if (!returnWon) signal?.throwIfAborted();
				return { done: true, value: undefined };
			}

			// Initialize adapter iterator lazily (compiledQuery is now set)
			if (!adapterIterator) {
				signal?.throwIfAborted();
				// compiledQuery is guaranteed non-null: the initialisation awaited
				// above has completed and set it.
				adapterIterator = adapter.stream<TResult>(
					// biome-ignore lint/style/noNonNullAssertion: invariant — the awaited initialisation set compiledQuery before reaching this branch
					compiledQuery!,
					adapterOptions,
				);
			}

			// Call onStart only once, on first next() call
			if (!onStartCalled && onStartCallback && capturedDump) {
				onStartCalled = true;
				onStartCallback(capturedDump);
			}

			if (returned && returnWon) return { done: true, value: undefined };
			if (!handlesCancellation) return adapterIterator.next();
			const result = await adapterIterator.next();
			if (returned && returnWon) {
				await closing;
				return { done: true, value: undefined };
			}
			if ((!result.done || returned) && signal?.aborted) {
				await adapterIterator.return?.();
				throw signal.reason;
			}
			return result;
		},
		async return(value?: TResult) {
			markReturned();
			if (adapterIterator?.return) {
				const operation = adapterIterator.return(value);
				if (handlesCancellation) closing ??= operation;
				return operation;
			}
			return { done: true as const, value: undefined };
		},
		async throw(error?: unknown) {
			markReturned();
			// E17b: Fire onError for stream errors
			if (
				hookStore &&
				hookStore.onError.length > 0 &&
				error instanceof Error &&
				hasHooks(hookStore)
			) {
				const rawIntent = builder.buildIntent(false);
				// Close a started adapter iterator before the hooks run, so its
				// connection is released before user code. When the close fails
				// too, both errors are thrown together (as the transition applier
				// reports a failed rollback).
				let closeFailure: { error: unknown } | null = null;
				try {
					await adapterIterator?.return?.();
				} catch (closeError) {
					closeFailure = { error: closeError };
				}
				const finalError = await withReentrancyGuard(hookStore, (s) =>
					runOnErrorHooks(s.onError, {
						table,
						operation: 'select',
						error,
						intent: rawIntent,
						phase: 'afterQuery',
					}),
				);
				if (closeFailure) {
					const failure = new AggregateError(
						[finalError, closeFailure.error],
						'stream failed and closing its adapter iterator also failed',
					);
					Object.defineProperties(failure, {
						originalError: { value: finalError, configurable: true },
						cleanupError: { value: closeFailure.error, configurable: true },
					});
					throw failure;
				}
				throw finalError;
			}
			if (adapterIterator?.throw) {
				return adapterIterator.throw(error);
			}
			throw error;
		},
	};

	return lazyIterator;
}
