/**
 * The query-hook sequence of a read, shared by fluent reads and NQL reads.
 *
 * beforeQuery (may change the intent) → prepare from the returned intent →
 * execute → finish (hydration) → observeAfterQuery → afterQuery (may change
 * the result). onError runs for a beforeQuery failure, an execution failure
 * and an afterQuery failure.
 *
 * A fixed read is compiled from its source into several parts (a CTE or
 * set-operation statement, an NQL read with bindings, an NQL program step).
 * Returning a replacement intent or statement rejects the read. An accepted
 * return keeps the read's own context and can carry a correlation ID. Hook
 * authors must treat the context, intent and statement as read-only.
 */

import type { CompiledQuery, ExplainRead } from '../adapter.js';
import type {
	CteQueryIntent,
	QueryIntent,
	SetOperationIntent,
} from '../intent-ast.js';
import {
	type HookErrorHandler,
	type HookStore,
	hasHooks,
	normalizeHookError,
	type ObserverErrorHandler,
	type QueryHookContext,
	type QueryResultType,
	runAfterQueryHooks,
	runAfterQueryObservers,
	runBeforeQueryHooks,
	runOnErrorHooks,
	withReentrancyGuard,
} from './hooks.js';

/** A read compiled from the intent the hooks returned, ready to execute. */
export type PreparedRead<TRow> = {
	/**
	 * The intent reported to afterQuery. For a read compiled from its intent
	 * alone, the executed intent with the default filters applied after the
	 * hooks; for a CTE or set-operation read, its outer query or left-most
	 * operand as composed, the filters of the other leaves being applied when
	 * the statement compiles.
	 */
	readonly intent: QueryIntent;
	readonly compiled: CompiledQuery;
	/** The submitted SQL, which can differ from the compiled one. */
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly execute: () => Promise<TRow[]>;
	/** Work on the executed rows before afterQuery (hydration). */
	readonly finish?: (rows: TRow[]) => Promise<void> | void;
};

export type FixedRead =
	| { readonly statement: CteQueryIntent | SetOperationIntent }
	| {
			readonly kind: 'NQL read with bindings' | 'NQL program read step';
			readonly statement?: never;
	  };

export type ReadWithHooksOptions<TRow> = {
	readonly store: HookStore;
	/** The table named to the hooks and to onError. */
	readonly table: string;
	/**
	 * The intent the hooks receive. For a read compiled from its intent alone,
	 * without the default filters, which apply after the hooks; for a fluent
	 * set-operation operand planned when it was composed, with its filter.
	 */
	readonly rawIntent: QueryIntent;
	/**
	 * Set for a read the hooks cannot change, with the whole statement of a
	 * CTE or set-operation read, whose outer query or left-most operand is
	 * then `rawIntent`.
	 */
	readonly fixed?: FixedRead;
	readonly resultType: QueryResultType;
	readonly schemaName?: string | undefined;
	readonly inTransaction?: boolean | undefined;
	readonly onHookError?: HookErrorHandler | undefined;
	readonly onObserverError?: ObserverErrorHandler | undefined;
	/**
	 * Keep the incoming context and the returned correlation ID when a return
	 * changes the source (`from` or `batchValuesSource`) of a mutable NQL read.
	 */
	readonly keepSource?: boolean;
	/** Plan and compile the read from the intent the hooks returned. */
	readonly prepare: (intent: QueryIntent) => PreparedRead<TRow>;
	/**
	 * Return the plan of the prepared read instead of executing it. There are
	 * no rows, so no hydration, observer or afterQuery hook runs.
	 */
	readonly explain?: ExplainRead | undefined;
};

export async function runReadWithHooks<R, TRow = unknown>(
	options: ReadWithHooksOptions<TRow>,
): Promise<R> {
	const { store, table, rawIntent, resultType } = options;
	const startTime = Date.now();

	const fixed = options.fixed;
	const beforeCtx: QueryHookContext = {
		table,
		operation: 'select',
		intent: rawIntent,
		resultType,
		...(fixed !== undefined && { fixed: true }),
		...(fixed?.statement !== undefined && { statement: fixed.statement }),
		...(options.schemaName !== undefined && {
			schemaName: options.schemaName,
		}),
		...(options.inTransaction && { inTransaction: true }),
	};
	// An accepted return preserves the fixed context and carries its correlation ID.
	const accept = fixed
		? (
				returned: QueryHookContext,
				received: QueryHookContext,
			): QueryHookContext => {
				const intentChanged = returned.intent !== received.intent;
				const statementChanged = returned.statement !== received.statement;
				if (intentChanged || statementChanged) {
					const members =
						intentChanged && statementChanged
							? 'intent and statement'
							: intentChanged
								? 'intent'
								: 'statement';
					const kind =
						fixed.statement === undefined
							? fixed.kind
							: fixed.statement.kind === 'cteQuery'
								? 'CTE read'
								: 'set-operation read';
					throw new Error(
						`beforeQuery cannot replace ${members} on a fixed ${kind}. Return the received context unchanged (if (ctx.fixed) return ctx;), or return undefined from a synchronous hook.`,
					);
				}
				return {
					...beforeCtx,
					...(returned.correlationId !== undefined && {
						correlationId: returned.correlationId,
					}),
				};
			}
		: options.keepSource
			? (
					returned: QueryHookContext,
					received: QueryHookContext,
				): QueryHookContext => {
					if (
						returned.intent.from !== rawIntent.from ||
						returned.intent.batchValuesSource !== rawIntent.batchValuesSource
					) {
						return {
							...received,
							...(returned.correlationId !== undefined && {
								correlationId: returned.correlationId,
							}),
						};
					}
					return returned;
				}
			: undefined;

	let afterHookCtx: QueryHookContext;
	try {
		afterHookCtx = await runBeforeQueryHooks(
			store.beforeQuery,
			beforeCtx,
			options.onHookError,
			accept,
		);
	} catch (error) {
		if (store.onError.length > 0) {
			throw await runOnErrorHooks(store.onError, {
				table,
				operation: 'select',
				...(options.inTransaction && { inTransaction: true }),
				error: normalizeHookError(error),
				intent: rawIntent,
				phase: 'beforeQuery',
			});
		}
		throw error;
	}

	const prepared = options.prepare(afterHookCtx.intent);
	const { intent } = prepared;

	let rows: TRow[];
	try {
		if (options.explain) return (await options.explain(prepared.compiled)) as R;
		rows = await prepared.execute();
	} catch (error) {
		if (store.onError.length > 0) {
			throw await runOnErrorHooks(store.onError, {
				table,
				operation: 'select',
				...(options.inTransaction && { inTransaction: true }),
				error: normalizeHookError(error),
				intent,
				phase: 'afterQuery',
				sql: prepared.sql,
			});
		}
		throw error;
	}
	// Hydration errors are not routed to onError, as before.
	await prepared.finish?.(rows);

	const afterCtx: QueryHookContext = {
		table: intent.from,
		operation: 'select',
		intent,
		resultType,
		...(fixed !== undefined && { fixed: true }),
		...(fixed?.statement !== undefined && { statement: fixed.statement }),
		sql: prepared.sql,
		parameters: prepared.parameters,
		duration: Date.now() - startTime,
		...(options.schemaName !== undefined && {
			schemaName: options.schemaName,
		}),
		...(options.inTransaction !== undefined && {
			inTransaction: options.inTransaction,
		}),
		...(afterHookCtx.correlationId !== undefined && {
			correlationId: afterHookCtx.correlationId,
		}),
	};

	try {
		await runAfterQueryObservers(
			store.afterQueryObservers,
			afterCtx,
			rows,
			options.onObserverError,
		);
		// The caller's R is the row list unless afterQuery hooks reshape it.
		return await runAfterQueryHooks(
			store.afterQuery,
			afterCtx,
			rows as unknown as R,
			options.onHookError,
		);
	} catch (error) {
		if (store.onError.length > 0) {
			throw await runOnErrorHooks(store.onError, {
				table,
				operation: 'select',
				...(options.inTransaction && { inTransaction: true }),
				error: normalizeHookError(error),
				intent,
				phase: 'afterQuery',
				sql: prepared.sql,
			});
		}
		throw error;
	}
}

/** What a builder needs to run the query hooks of its reads. */
export type ReadHookRuntime = {
	readonly hookStore?: HookStore | undefined;
	readonly onHookError?: HookErrorHandler | undefined;
	readonly onObserverError?: ObserverErrorHandler | undefined;
	readonly inTransaction?: boolean | undefined;
};

const builderHooks = new WeakMap<object, ReadHookRuntime>();

/**
 * Give a builder the hooks of the ORM instance whose adapter executes it.
 * Internal: the public constructors and factories take no hooks, so a builder
 * made without an ORM runs none.
 */
export function setReadHooks<B extends object>(
	builder: B,
	hooks: ReadHookRuntime | undefined,
): B {
	if (hooks !== undefined) builderHooks.set(builder, hooks);
	return builder;
}

/** The hooks a builder was given by its ORM instance, if any. */
export function readHooksOf(builder: object): ReadHookRuntime | undefined {
	return builderHooks.get(builder);
}

/**
 * Run a read the hooks cannot change (a fluent CTE, recursive or
 * set-operation read): compiled after beforeQuery, executed as compiled.
 */
export function runStatementRead<TRow>(options: {
	readonly hooks: ReadHookRuntime | undefined;
	readonly statement: CteQueryIntent | SetOperationIntent;
	/** The outer query, or the left-most operand. */
	readonly rawIntent: QueryIntent;
	readonly resultType: QueryResultType;
	readonly schemaName: string | undefined;
	readonly compile: () => CompiledQuery<TRow>;
	readonly execute: (compiled: CompiledQuery<TRow>) => Promise<TRow[]>;
	/** Return the plan instead of the rows. */
	readonly explain?: ExplainRead | undefined;
	readonly finish?: (
		rows: TRow[],
		compiled: CompiledQuery<TRow>,
	) => void | Promise<void>;
}): Promise<TRow[]> {
	const { hooks, rawIntent, finish } = options;
	const store = hooks?.hookStore;
	if (store === undefined || !hasHooks(store)) {
		const compiled = options.compile();
		if (options.explain) return options.explain(compiled) as Promise<TRow[]>;
		const result = options.execute(compiled);
		if (finish === undefined) return result;
		return result.then(async (rows) => {
			await finish(rows, compiled);
			return rows;
		});
	}
	return withReentrancyGuard(store, (s) =>
		runReadWithHooks<TRow[], TRow>({
			store: s,
			table: rawIntent.from,
			rawIntent,
			fixed: { statement: options.statement },
			resultType: options.resultType,
			schemaName: options.schemaName,
			inTransaction: hooks?.inTransaction,
			onHookError: hooks?.onHookError,
			onObserverError: hooks?.onObserverError,
			explain: options.explain,
			prepare: () => {
				const compiled = options.compile();
				return {
					intent: rawIntent,
					compiled,
					sql: compiled.sql,
					parameters: compiled.parameters,
					execute: () => options.execute(compiled),
					...(finish !== undefined && {
						finish: (rows: TRow[]) => finish(rows, compiled),
					}),
				};
			},
		}),
	);
}

/** The left-most query of a set operation: its first operand. */
export function leftmostOperand(intent: SetOperationIntent): QueryIntent {
	let left = intent.left;
	while ('kind' in left && left.kind === 'setOperation') left = left.left;
	return left as QueryIntent;
}
