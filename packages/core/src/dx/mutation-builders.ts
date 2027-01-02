import type { AllNames, BareNames, RangeMap, Reads } from './column-names.js';
import type { CheckedCondition } from './query-builder-types.js';
/**
 * @module mutation-builders
 * Mutation builders for insert, update, and delete operations.
 * Part of DX-010: Mutations.
 */

import { isParamIntent } from '@dbsp/types';
import {
	FLUENT_BATCH_ROW_IDENTITY,
	inheritValueMarks,
	isIssuedValue,
	issuedValueMark,
	issueValue,
	PARAM_INTENT_IDENTITY,
} from '@dbsp/types/internal';
import {
	type Adapter,
	type CompiledQuery,
	type CompileOptions,
	type DumpMeta,
	type DumpSequenceStep,
	executeCompiledQuery,
	executeCompiledQueryWithMeta,
} from '../adapter.js';
import type {
	BatchUpdateIntent,
	DeleteIntent,
	InsertIntent,
	InsertSelectIntent,
	MutationIntent,
	QueryIntent,
	SimpleCteIntent,
	UnnestCteIntent,
	UpdateIntent,
	UpsertConflictAction,
	UpsertConflictTarget,
	UpsertIntent,
	UpsertSelectIntent,
	WhereIntent,
} from '../intent-ast.js';
import type { ModelIR } from '../model-ir.js';
import { inspectMutationRows } from '../mutation-rows.js';
import { type BatchValuesRef, isBatchValuesRef } from './batch-values.js';
import { andWhere } from './builder-utils.js';
import {
	assertValidMarkedMutationBuilder,
	coerceValue,
	paramWrapperValue,
} from './coerce.js';
import {
	ExecutionError,
	InvalidOperationError,
	UnsafeOperationError,
} from './errors.js';
import {
	type ExpressionRef,
	hasPredicateRefDiscriminator,
	isPredicateRef,
	type PredicateRef,
	predicateWhereIntent,
} from './expressions.js';
import { isSqlRaw, type SqlRawExpression } from './filters.js';
import type {
	HookErrorHandler,
	HookPhase,
	HookStore,
	MutationHookContext,
	MutationOperation,
	ObserverErrorHandler,
} from './hooks.js';
import {
	extractMutationIntentData,
	hasHooks,
	type MutationHookAcceptance,
	normalizeHookError,
	runAfterMutationHooks,
	runAfterMutationObservers,
	runBeforeMutationHooks,
	runOnErrorHooks,
	withReentrancyGuard,
} from './hooks.js';
import {
	assertNqlHookCell,
	captureNqlHookValue,
	copyHookDocument,
	copyNqlCaptures,
	markNqlCapture,
	observedMutationRow,
} from './mutation-capture.js';
import type { WhereFilter } from './object-filter.js';
import { readCondition } from './read-condition.js';
import type { RefDefinition } from './schema.js';
import type { SubqueryExpression } from './subquery-builder.js';
import { NON_SUBQUERY_BUILDER_BRAND } from './symbols.js';
import type { ColumnRef } from './table-ref.js';
import type { ExpressionSpec } from './types.js';

// ============================================================================
// Types
// ============================================================================

/**
 * An expression object accepted as an INSERT or UPSERT `values()` cell (ADR
 * 0011 value position): compiled as SQL, never bound. A `ColumnRef` and a
 * schema `ref()` always read a column, which a VALUES row cannot, so they are
 * not part of it.
 */
type InsertValueExpression =
	| ExpressionRef
	| ExpressionSpec
	| SubqueryExpression
	| SqlRawExpression;

/**
 * An expression object accepted as a `set()`, `doUpdate()` or
 * `batchSet().set()` value (ADR 0011 value position): compiled as SQL against
 * the target row, never bound.
 */
type MutationValueExpression =
	| InsertValueExpression
	| ColumnRef<string, string, unknown>
	| RefDefinition;

/**
 * A row shape accepted by INSERT and UPSERT values().
 *
 * The public ORM type carries row types, but not the per-column default or
 * serial metadata needed to make only generated columns optional. Until that
 * schema metadata is threaded through the mutation builders (#449), every row
 * column is optional here. Keys and value types remain constrained to the row
 * type; the database enforces required columns. A cell may also be an
 * expression or a `sql()` marker, compiled as SQL.
 */
export type Insertable<T> = T extends object
	? { [K in keyof T]?: T[K] | InsertValueExpression }
	: Record<string, unknown>;

/**
 * A partial row shape accepted by UPDATE and UPSERT update operations. A value
 * may also be an expression, a `ColumnRef`, a schema `ref()` or a `sql()`
 * marker, compiled as SQL against the target row.
 */
export type Updateable<T> = T extends object
	? { [K in keyof T]?: T[K] | MutationValueExpression }
	: Record<string, unknown>;

/** A scalar-only partial row shape accepted by batchSet(). */
type BatchUpdateable<T> = T extends object
	? Partial<T>
	: Record<string, unknown>;

/**
 * Reject keys outside a mutation payload's row shape, including when callers
 * pass an object through a variable rather than an object literal.
 */
type ExactMutationPayload<TInput, TShape> = TInput &
	Record<Exclude<keyof TInput, keyof TShape>, never>;

type ExactMutationRows<TInput extends readonly unknown[], TShape> = TInput & {
	readonly [K in keyof TInput]: ExactMutationPayload<TInput[K], TShape>;
};

/**
 * Column names accepted by a mutation on a row shape.
 *
 * The tuple prevents conditional-type distribution: a mutation whose table is
 * a union may only name columns shared by every possible target table.
 */
type MutationKey<T> = [T] extends [object] ? Extract<keyof T, string> : string;

type MutationReturningRow<T, K extends MutationKey<T>> = T extends object
	? Pick<T, Extract<K, keyof T>>
	: Record<string, unknown>;

type MutationWhereCondition = WhereIntent | PredicateRef;

/**
 * Give an ordinary object the property a descriptor describes. Assignment has
 * the same effect for an ordinary data property that `Object.prototype` does
 * not name, and costs a fraction of a definition on rows with many cells.
 */
function copyProperty(
	target: Record<PropertyKey, unknown>,
	key: PropertyKey,
	descriptor: PropertyDescriptor,
): void {
	if (
		'value' in descriptor &&
		descriptor.writable &&
		descriptor.enumerable &&
		descriptor.configurable &&
		!(key in target)
	)
		target[key] = descriptor.value;
	else Object.defineProperty(target, key, descriptor);
}

function copyParamCell(cell: unknown): unknown {
	return issuedValueMark(cell, PARAM_INTENT_IDENTITY) === true
		? copyHookDocument(cell, new WeakMap())
		: cell;
}

/**
 * Snapshot the row container and retain its unread slots. Issued builders
 * whose role is already known can be refused at the acceptance boundary.
 */
function coerceMutationValues<T extends object>(
	data: T,
	helper: 'insert' | 'update' | 'upsert',
	keys: Iterable<string> = Object.keys(data),
	deferExpressions = false,
): T {
	const output: Record<string, unknown> = {};
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(data, key);
		if (!descriptor) continue;
		if ('value' in descriptor && isIssuedValue(descriptor.value)) {
			if (deferExpressions) {
				assertValidMarkedMutationBuilder(descriptor.value, helper);
				descriptor.value = copyParamCell(descriptor.value);
			} else if (!isSqlRaw(descriptor.value))
				descriptor.value = coerceValue(
					descriptor.value,
					helper,
					'mutation value',
				);
		}
		copyProperty(output, key, descriptor);
	}
	return output as T;
}

type CheckedMutationCondition<
	TRow,
	TTable extends string,
	TDb,
> = CheckedCondition<
	BareNames<TRow> | TTable,
	RangeMap<TTable, TRow>,
	AllNames<TDb>
>;

function toWhereIntent(condition: MutationWhereCondition): WhereIntent {
	if (isPredicateRef(condition)) return predicateWhereIntent(condition);
	if (hasPredicateRefDiscriminator(condition)) {
		throw new InvalidOperationError(
			'where',
			"predicate belongs to another @dbsp/core copy; reconstruct it with this copy's predicate factories",
		);
	}
	return condition;
}

function assertNonEmptyMutationRows(
	operation: 'insert' | 'upsert',
	values: readonly unknown[],
): ReturnType<typeof inspectMutationRows> {
	for (const value of values) {
		if (value === null || typeof value !== 'object' || Array.isArray(value)) {
			throw new InvalidOperationError(
				operation,
				`${operation} values() requires every row to be a non-null, non-array object`,
			);
		}
	}
	const shape = inspectMutationRows(
		values as readonly Record<string, unknown>[],
		{
			operation,
			homogeneous: operation === 'upsert',
		},
	);
	if (shape.rowKeys.some((keys) => keys.size === 0)) {
		throw new InvalidOperationError(
			operation,
			`${operation} values() requires every row to contain at least one column`,
		);
	}
	return shape;
}

function assertMutationPayloadColumns(
	operation: 'insert' | 'update' | 'upsert',
	model: ModelIR,
	table: string,
	columns: readonly string[],
): void {
	const tableIR = model.getTable(table);
	// Mutation compilation renders the payload columns when no model table is
	// available. Match that lookup boundary here: only validate when ModelIR
	// resolved the target table, otherwise leave enforcement to the database.
	if (!tableIR) return;
	const allowedColumns = new Set(tableIR.columns.map((column) => column.name));
	const offendingKeys = columns.filter((key) => !allowedColumns.has(key));
	if (offendingKeys.length > 0) {
		throw new InvalidOperationError(
			operation,
			`${operation} payload contains columns not present in model for table '${table}': ${offendingKeys.join(', ')}`,
		);
	}
}

function assertMutationObjectPayload(
	operation: 'update' | 'upsert',
	payload: unknown,
): asserts payload is Record<string, unknown> {
	if (
		payload === null ||
		typeof payload !== 'object' ||
		Array.isArray(payload)
	) {
		throw new InvalidOperationError(
			operation,
			`${operation} payload must be a non-null, non-array object`,
		);
	}
}

/**
 * Dump output for mutations.
 * Similar to query Dump but without plan (mutations don't use the planner).
 */
export interface MutationDump {
	/** Compiled SQL string */
	readonly sql: string;
	/** Bound parameter values */
	readonly params: readonly unknown[];
	/** The mutation intent */
	readonly intent: MutationIntent;
	/** Optional metadata */
	readonly meta?: DumpMeta;
	/** Compile-only statement sequence for multi-statement NQL programs. */
	readonly sequence?: readonly DumpSequenceStep[];
}

/**
 * Compile a mutation intent through the adapter's mutation-specific compiler.
 *
 * Shared by the fluent mutation builders and NQL tag mutation support so the
 * intent-type dispatch stays in one place.
 */
export function compileMutationIntent(
	adapter: Adapter,
	intent: MutationIntent,
	options?: CompileOptions,
): CompiledQuery {
	const compiled = compileMutationByType(adapter, intent, options);
	if (
		(intent.type === 'insert' || intent.type === 'upsert') &&
		intent.matchInput === true &&
		!compiled.answers?.includes('matchInput')
	)
		throw new InvalidOperationError(
			intent.type,
			'returning({ matchInput }) is not supported by this adapter; its compiled statement does not say that it does it',
		);
	if (
		intent.type === 'batchUpdate' &&
		intent.duplicateMatchCheck === true &&
		!compiled.answers?.includes('duplicateMatchCheck')
	)
		throw new InvalidOperationError(
			'update',
			'batchSet duplicateMatchCheck is not supported by this adapter; its compiled statement does not say that it does it',
		);
	return compiled;
}

function compileMutationByType(
	adapter: Adapter,
	intent: MutationIntent,
	options: CompileOptions | undefined,
): CompiledQuery {
	switch (intent.type) {
		case 'insert':
			return adapter.compileInsert(intent, options);
		case 'insert_from':
			return adapter.compileInsertFrom(intent, options);
		case 'update':
			return adapter.compileUpdate(intent, options);
		case 'batchUpdate':
			return adapter.compileBatchUpdate(intent, options);
		case 'delete':
			return adapter.compileDelete(intent, options);
		case 'upsert':
			return adapter.compileUpsert(intent, options);
		case 'upsert_from':
			return adapter.compileUpsertFrom(intent, options);
		case 'insert_select':
			if (typeof adapter.compileInsertSelect !== 'function')
				throw new InvalidOperationError(
					'insert',
					'from() is not supported by this adapter; it has no compileInsertSelect',
				);
			return adapter.compileInsertSelect(intent, options);
		case 'upsert_select':
			if (typeof adapter.compileUpsertSelect !== 'function')
				throw new InvalidOperationError(
					'upsert',
					'from() is not supported by this adapter; it has no compileUpsertSelect',
				);
			return adapter.compileUpsertSelect(intent, options);
	}
	const _exhaustive: never = intent;
	throw new Error(
		`Unsupported mutation type: ${(_exhaustive as { type: string }).type}`,
	);
}

/** Shared base options for all mutation builders */
type MutationBaseOpts = {
	table: string;
	model: ModelIR;
	matchInput?: boolean | undefined;
	adapter?: Adapter | undefined;
	schemaName?: string | undefined;
	hookStore?: HookStore | undefined;
	onHookError?: HookErrorHandler | undefined;
	onObserverError?: ObserverErrorHandler | undefined;
	inTransaction?: boolean | undefined;
	/**
	 * Issues the read of a batch source (#1189): `from(batch)` on the read
	 * builder of the ORM that created this builder, with the recorded
	 * conditions and the inserted columns, issued with its read policy.
	 * Absent on a builder constructed without an ORM.
	 */
	issueBatchRead?: BatchReadIssuer | undefined;
	/**
	 * The `withCte` chain whose final statement this builder is (#1212):
	 * `from(name)` then reads a CTE of the chain. Set by the chain's scope.
	 */
	cteChain?: CteChainSource | undefined;
};

/** What a mutation ending a `withCte` chain needs from the chain (#1212). */
export type CteChainSource = {
	/** The names of the chain's CTEs, in declaration order. */
	readonly names: readonly string[];
	/** The chain's CTE intents, issued anew. */
	issueCtes(): readonly (UnnestCteIntent | SimpleCteIntent)[];
	/** The read of a CTE's columns with its conditions, issued in the chain's scope. */
	issueRead(
		name: string,
		conditions: readonly WhereIntent[],
		columns: readonly string[],
	): QueryIntent;
};

/**
 * Issues the read whose rows a batch-sourced insert or upsert writes (#1189).
 */
export type BatchReadIssuer = (
	batch: BatchValuesRef,
	conditions: readonly WhereIntent[],
	columns: readonly string[],
) => QueryIntent;

/** `from()` options of the batch-sourced insert and upsert (#1189). */
export type BatchSourceOptions = {
	/** Target columns to insert, in order (default: the batch's columns). */
	readonly columns?: readonly string[];
};

/** The options of `from(cte)` (#1212): the columns to insert are required. */
export type CteSourceOptions = BatchSourceOptions & {
	readonly columns: readonly string[];
};

/**
 * A recorded source: a batch, or a CTE of the builder's `withCte` chain
 * (#1212); its copied columns and its conditions.
 */
type BatchSource = {
	readonly batch: BatchValuesRef | undefined;
	readonly cte: string | undefined;
	readonly columns: readonly string[] | undefined;
	readonly conditions: readonly WhereIntent[];
};

function recordBatchSource(
	operation: 'insert' | 'upsert',
	batch: unknown,
	options: BatchSourceOptions | undefined,
	valuesGiven: boolean,
	existing: BatchSource | undefined,
	chain: CteChainSource | undefined,
): BatchSource {
	if (valuesGiven)
		throw new InvalidOperationError(
			operation,
			'values() and from() cannot both be given',
		);
	if (existing !== undefined)
		throw new InvalidOperationError(operation, 'from() is already given');
	const cte =
		typeof batch === 'string' && chain?.names.includes(batch)
			? batch
			: undefined;
	if (cte === undefined && !isBatchValuesRef(batch))
		throw new InvalidOperationError(
			operation,
			'from() takes orm.batchValues(...) or a CTE name of its withCte() chain; a table or a query is not an insert source: name a query with withCte(name).as(query)',
		);
	const columns = options?.columns && [...options.columns];
	if (cte !== undefined && columns === undefined)
		throw new InvalidOperationError(
			operation,
			`from('${cte}') reads a CTE: list the columns to insert with from('${cte}', { columns })`,
		);
	if (columns !== undefined) {
		if (columns.length === 0)
			throw new InvalidOperationError(
				operation,
				'from() columns must name at least one column',
			);
		const known =
			cte !== undefined
				? undefined
				: [
						...(batch as BatchValuesRef).columns,
						...((batch as BatchValuesRef).ordinality ? ['ord'] : []),
					];
		const outputs = known === undefined ? undefined : new Set(known);
		const seen = new Set<string>();
		for (const column of columns) {
			if (seen.has(column))
				throw new InvalidOperationError(
					operation,
					`from() columns name '${column}' twice`,
				);
			seen.add(column);
			if (outputs !== undefined && !outputs.has(column))
				throw new InvalidOperationError(
					operation,
					`column '${column}' is not a column of the batch '${(batch as BatchValuesRef).alias}'`,
				);
		}
	}
	return cte !== undefined
		? { batch: undefined, cte, columns, conditions: [] }
		: {
				batch: batch as BatchValuesRef,
				cte: undefined,
				columns,
				conditions: [],
			};
}

function withBatchCondition(
	operation: 'insert' | 'upsert',
	source: BatchSource | undefined,
	condition: WhereIntent | PredicateRef | WhereFilter<Record<string, unknown>>,
): BatchSource {
	if (source === undefined)
		throw new InvalidOperationError(
			operation,
			'where() filters the batch rows of from(); call from() first',
		);
	return {
		...source,
		conditions: [...source.conditions, readCondition(condition)],
	};
}

/** The read and inserted columns of a recorded source, issued anew. */
function issueBatchSource(
	operation: 'insert' | 'upsert',
	source: BatchSource,
	issue: BatchReadIssuer | undefined,
	chain: CteChainSource | undefined,
): {
	readonly select: QueryIntent;
	readonly columns: readonly string[];
	readonly ctes?: readonly (UnnestCteIntent | SimpleCteIntent)[];
} {
	if (source.cte !== undefined && chain !== undefined) {
		// A CTE source lists its columns (recordBatchSource); the read itself
		// resolves them.
		const columns = [...(source.columns ?? [])];
		return {
			select: chain.issueRead(source.cte, source.conditions, columns),
			columns,
			ctes: chain.issueCtes(),
		};
	}
	if (issue === undefined || source.batch === undefined)
		throw new InvalidOperationError(
			operation,
			'from() needs a builder created by an ORM',
		);
	const columns = source.columns ?? [
		...source.batch.columns,
		...(source.batch.ordinality ? ['ord'] : []),
	];
	return {
		select: issue(source.batch, source.conditions, columns),
		columns: [...columns],
	};
}

export type PreparedMutationExecution<T> = {
	readonly sql: string;
	readonly parameters: readonly unknown[];
	readonly execute: () => Promise<PreparedMutationExecutionResult<T>>;
	readonly getAfterMutationResult?: (result: T) => readonly unknown[];
	readonly mapAfterMutationResult?: (
		result: T,
		transformed: readonly unknown[],
	) => T;
	readonly returnAfterMutationResult?: boolean;
};

export type PreparedMutationExecutionResult<T> = {
	readonly result: T;
	readonly affectedRows?: number;
};

export type RunMutationWithHooksOptions<
	T,
	TIntent extends MutationIntent = MutationIntent,
> = {
	readonly table: string;
	readonly intent: TIntent;
	readonly hookStore?: HookStore | undefined;
	readonly onHookError?: HookErrorHandler | undefined;
	readonly onObserverError?: ObserverErrorHandler | undefined;
	readonly schemaName?: string | undefined;
	readonly inTransaction?: boolean | undefined;
	/** The ORM's model, used to check the written values a hook returns. */
	readonly model: ModelIR;
	/** True for an NQL tag mutation (its cells follow the NQL rules, D2.3). */
	readonly nql?: boolean | undefined;
	readonly prepare: (intent: TIntent) => PreparedMutationExecution<T>;
};

export async function runMutationWithHooks<
	T,
	TIntent extends MutationIntent = MutationIntent,
>(opts: RunMutationWithHooksOptions<T, TIntent>): Promise<T> {
	const execution = await runMutationWithHooksMeta(opts);
	return execution.result;
}

async function runMutationWithHooksMeta<
	T,
	TIntent extends MutationIntent = MutationIntent,
>(
	opts: RunMutationWithHooksOptions<T, TIntent>,
): Promise<PreparedMutationExecutionResult<T>> {
	if (!opts.hookStore || !hasHooks(opts.hookStore)) {
		const prepared = opts.prepare(opts.intent);
		return prepared.execute();
	}

	return withReentrancyGuard(opts.hookStore, (store) =>
		runMutationWithHooksInner(opts, store),
	);
}

async function runMutationWithHooksInner<
	T,
	TIntent extends MutationIntent = MutationIntent,
>(
	opts: RunMutationWithHooksOptions<T, TIntent>,
	store: HookStore,
): Promise<PreparedMutationExecutionResult<T>> {
	const { intent } = opts;
	const operation = intent.type as MutationOperation;
	const startTime = Date.now();
	const acceptance = createMutationHookAcceptance(intent, {
		table: opts.table,
		model: opts.model,
		nql: opts.nql === true,
		...(opts.schemaName !== undefined && { schemaName: opts.schemaName }),
		...(opts.inTransaction && { inTransaction: true }),
	});
	let executedIntent: TIntent | undefined;
	let phase: HookPhase = 'beforeMutation';
	let prepared: PreparedMutationExecution<T> | undefined;

	try {
		if (store.beforeMutation.length > 0) {
			await runBeforeMutationHooks(
				store.beforeMutation,
				acceptance.candidate(),
				opts.onHookError,
				acceptance,
			);
		}

		executedIntent = acceptance.executedIntent() as TIntent;
		phase = 'prepare';
		prepared = opts.prepare(executedIntent);
		phase = 'execute';
		const execution = await prepared.execute();
		phase = 'afterMutation';
		const duration = Date.now() - startTime;
		let result = execution.result;

		if (
			store.afterMutationObservers.length > 0 ||
			store.afterMutation.length > 0
		) {
			const written = writtenValuesOf(executedIntent);
			const observed =
				written === undefined
					? executedIntent
					: withWrittenValues(
							executedIntent,
							Array.isArray(written)
								? written.map(observedMutationRow)
								: observedMutationRow(written as Record<string, unknown>),
							opts.nql === true,
						);
			const { cardinality: executedCardinality, data: executedData } =
				extractMutationIntentData(observed);
			const correlationId = acceptance.correlationId();
			const afterCtx: MutationHookContext = Object.freeze({
				table: executedIntent.table,
				operation: executedIntent.type as MutationOperation,
				intent: observed,
				cardinality: executedCardinality,
				...(executedData !== undefined ? { data: executedData } : {}),
				...(opts.schemaName !== undefined
					? { schemaName: opts.schemaName }
					: {}),
				...(opts.inTransaction !== undefined
					? { inTransaction: opts.inTransaction }
					: {}),
				...(correlationId !== undefined ? { correlationId } : {}),
				sql: prepared.sql,
				parameters: prepared.parameters,
				duration,
				...(execution.affectedRows !== undefined
					? { affectedRows: execution.affectedRows }
					: {}),
			});
			const afterMutationResult = [
				...(prepared.getAfterMutationResult?.(execution.result) ?? []),
			];
			await runAfterMutationObservers(
				store.afterMutationObservers,
				afterCtx,
				afterMutationResult,
				opts.onObserverError,
			);
			const transformed = await runAfterMutationHooks(
				store.afterMutation,
				afterCtx,
				afterMutationResult,
				opts.onHookError,
			);
			if (prepared.returnAfterMutationResult) {
				result =
					prepared.mapAfterMutationResult?.(result, transformed) ??
					(transformed as T);
			}
		}

		return {
			result,
			...(execution.affectedRows !== undefined
				? { affectedRows: execution.affectedRows }
				: {}),
		};
	} catch (error) {
		if (store.onError.length > 0) {
			const errorCtx = {
				table: opts.table,
				operation,
				error: normalizeHookError(error),
				// The last accepted values: the executed intent after the hooks, or
				// the intent of the values accepted before a failing hook's copy.
				intent: executedIntent ?? acceptance.executedIntent(),
				phase,
				// Read now: an adapter can record the text it executed.
				...(prepared !== undefined ? { sql: prepared.sql } : {}),
				...(opts.inTransaction ? { inTransaction: true } : {}),
				...(opts.schemaName !== undefined
					? { schemaName: opts.schemaName }
					: {}),
			};
			const transformed = await runOnErrorHooks(store.onError, errorCtx);
			throw transformed;
		}
		throw error;
	}
}

// ============================================================================
// beforeMutation acceptance (#637: a hook changes only the written values)
// ============================================================================

type AcceptanceContext = {
	readonly table: string;
	readonly model: ModelIR;
	readonly nql: boolean;
	readonly schemaName?: string;
	readonly inTransaction?: true;
};

type WrittenValues =
	| Record<string, unknown>
	| readonly Record<string, unknown>[];

/** Context keys a beforeMutation hook may change. */
const HOOK_WRITABLE_KEYS = new Set(['data', 'correlationId', 'cardinality']);

function hasWrittenValues(intent: MutationIntent): boolean {
	return (
		intent.type === 'insert' ||
		intent.type === 'upsert' ||
		intent.type === 'update' ||
		intent.type === 'batchUpdate'
	);
}

function writtenValuesOf(intent: MutationIntent): WrittenValues | undefined {
	switch (intent.type) {
		case 'insert':
		case 'upsert':
			return intent.values as readonly Record<string, unknown>[];
		case 'update':
			return intent.set as Record<string, unknown>;
		case 'batchUpdate':
			return intent.updates as readonly Record<string, unknown>[];
		default:
			return undefined;
	}
}

function copyRow(
	row: Record<string, unknown>,
	copies?: WeakMap<object, object>,
): Record<string, unknown> {
	const prototype = Object.getPrototypeOf(row);
	const ordinary = prototype === Object.prototype;
	const copy: Record<PropertyKey, unknown> = ordinary
		? {}
		: Object.create(prototype);
	for (const key of Reflect.ownKeys(row)) {
		const descriptor = Object.getOwnPropertyDescriptor(row, key);
		if (!descriptor) continue;
		if (
			'value' in descriptor &&
			(copies ||
				issuedValueMark(descriptor.value, PARAM_INTENT_IDENTITY) === true)
		)
			descriptor.value = copyHookDocument(
				descriptor.value,
				copies ?? new WeakMap(),
			);
		// Assignment could reach a setter or a proxy on another prototype.
		if (ordinary) copyProperty(copy, key, descriptor);
		else Object.defineProperty(copy, key, descriptor);
	}
	copyNqlCaptures(row, copy);
	if (issuedValueMark(row, FLUENT_BATCH_ROW_IDENTITY) === true)
		issueValue(copy, FLUENT_BATCH_ROW_IDENTITY);
	return copy;
}

function copyWrittenValues(
	values: WrittenValues,
	copies?: WeakMap<object, object>,
): WrittenValues {
	return Array.isArray(values)
		? (values as readonly Record<string, unknown>[]).map((row) =>
				copyRow(row, copies),
			)
		: copyRow(values as Record<string, unknown>, copies);
}

/** The intent with its written-values member replaced (an NQL upsert keeps one row object for both branches). */
function withWrittenValues(
	intent: MutationIntent,
	values: WrittenValues,
	nql: boolean,
): MutationIntent {
	switch (intent.type) {
		case 'insert':
			return Object.freeze({
				...intent,
				values: values as readonly Record<string, unknown>[],
			});
		case 'upsert': {
			const rows = values as readonly Record<string, unknown>[];
			if (nql && intent.action.type === 'doUpdate' && rows.length === 1) {
				const row = rows[0] as Record<string, unknown>;
				return Object.freeze({
					...intent,
					values: [row],
					action: { ...intent.action, set: row },
				});
			}
			return Object.freeze({ ...intent, values: rows });
		}
		case 'update':
			return Object.freeze({
				...intent,
				set: values as Record<string, unknown>,
			});
		case 'batchUpdate':
			return Object.freeze({
				...intent,
				updates: values as readonly Record<string, unknown>[],
			});
		default:
			return intent;
	}
}

function sameCell(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (
		issuedValueMark(a, PARAM_INTENT_IDENTITY) !== true ||
		issuedValueMark(b, PARAM_INTENT_IDENTITY) !== true
	)
		return false;
	const left = Object.getOwnPropertyDescriptor(a as object, 'value');
	const right = Object.getOwnPropertyDescriptor(b as object, 'value');
	return (
		left !== undefined &&
		right !== undefined &&
		'value' in left &&
		'value' in right &&
		Object.is(left.value, right.value)
	);
}

function prepareNqlHookRows(
	operation: string,
	rows: readonly Record<string, unknown>[],
	previous: readonly Record<string, unknown>[] | undefined,
): Record<string, unknown>[] {
	return rows.map((row, index) => {
		const before = previous?.[index];
		const descriptors = Object.getOwnPropertyDescriptors(row);
		let normalized = false;
		for (const column of Object.keys(row)) {
			const descriptor = descriptors[column];
			if (!descriptor) continue;
			if (!('value' in descriptor)) {
				markNqlCapture(row, column);
				continue;
			}
			let cell = descriptor.value;
			const prior = before && Object.getOwnPropertyDescriptor(before, column);
			if (prior && 'value' in prior && sameCell(cell, prior.value)) continue;
			const explicit =
				issuedValueMark(cell, PARAM_INTENT_IDENTITY) === true
					? undefined
					: paramWrapperValue(cell);
			if (explicit !== undefined) {
				cell = issueValue(
					{ kind: 'param', value: explicit.value },
					PARAM_INTENT_IDENTITY,
				);
				descriptor.value = cell;
				normalized = true;
			}
			const parameter = issuedValueMark(cell, PARAM_INTENT_IDENTITY) === true;
			if (!parameter) assertNqlHookCell(operation, column, cell);
			const parameterValue =
				parameter && cell !== null && typeof cell === 'object'
					? Object.getOwnPropertyDescriptor(cell, 'value')
					: undefined;
			if (parameterValue && !('value' in parameterValue)) {
				markNqlCapture(row, column);
				continue;
			}
			captureNqlHookValue(
				operation,
				column,
				parameter ? parameterValue?.value : cell,
				true,
				() => markNqlCapture(row, column),
			);
		}
		if (!normalized) return row;
		const copy: Record<string, unknown> = Object.create(
			Object.getPrototypeOf(row),
			descriptors,
		);
		copyNqlCaptures(row, copy);
		return inheritValueMarks(row, copy);
	});
}

/**
 * The hook view of a chain's CTE intents (#1212): the list and each CTE are
 * frozen copies, so a hook cannot replace a CTE, a body or a column. An
 * unnest CTE's columns record and arrays were copied and frozen when issued
 * and are kept; a body keeps its identity, by which the adapter recovers its
 * read plan. A cell, and a body's own contents, are not copied (#1221).
 */
function copyCtes(
	ctes: readonly (UnnestCteIntent | SimpleCteIntent)[],
): readonly (UnnestCteIntent | SimpleCteIntent)[] {
	return Object.freeze(ctes.map((cte) => Object.freeze({ ...cte })));
}

/**
 * The acceptance of `beforeMutation` returns for one execution (#637, D2):
 * a hook may change only `data` (the written values) and `correlationId`;
 * every other changed key is refused by name, and the returned values pass
 * the checks of the method that writes them.
 */
function createMutationHookAcceptance(
	intent: MutationIntent,
	ctx: AcceptanceContext,
): MutationHookAcceptance & {
	executedIntent(): MutationIntent;
	correlationId(): string | undefined;
} {
	const operation = intent.type as MutationOperation;
	// Without written values the execution intent is the hook's view: frozen at
	// the top level, so an in-place `where`, `table` or `allowAll` edit throws.
	const fixedIntent = Object.freeze({ ...intent }) as MutationIntent;
	const nqlUpsert = ctx.nql && intent.type === 'upsert';
	const matchInput =
		(intent.type === 'insert' || intent.type === 'upsert') &&
		intent.matchInput === true;
	let accepted: WrittenValues | undefined = (() => {
		const values = writtenValuesOf(intent);
		return values === undefined ? undefined : copyWrittenValues(values);
	})();
	let correlationId: string | undefined;

	const intentOf = (): MutationIntent =>
		accepted === undefined
			? fixedIntent
			: withWrittenValues(intent, accepted, ctx.nql);

	const candidate = (): MutationHookContext => {
		const view =
			accepted === undefined
				? fixedIntent
				: withWrittenValues(
						intent,
						copyWrittenValues(accepted, new WeakMap()),
						ctx.nql,
					);
		const { cardinality, data } = extractMutationIntentData(view);
		return {
			table: ctx.table,
			operation,
			intent: view,
			cardinality,
			...(data !== undefined && { data }),
			...(ctx.schemaName !== undefined && { schemaName: ctx.schemaName }),
			...(ctx.inTransaction && { inTransaction: true }),
			...(correlationId !== undefined && { correlationId }),
		};
	};

	const refuseKey = (key: string): never => {
		throw new InvalidOperationError(
			intent.type,
			`beforeMutation hook changed '${key}'; a beforeMutation hook may change only data and correlationId`,
		);
	};

	const checkValues = (data: unknown): WrittenValues => {
		switch (intent.type) {
			case 'insert':
			case 'upsert': {
				const op = intent.type;
				let rows: readonly unknown[] = Array.isArray(data) ? data : [data];
				if (rows.length === 0)
					throw new InvalidOperationError(op, `No values provided for ${op}`);
				if (nqlUpsert && rows.length > 1) refuseKey('data');
				const { columns, rowKeys } = assertNonEmptyMutationRows(op, rows);
				assertMutationPayloadColumns(op, ctx.model, ctx.table, columns);
				const coerced = (rows as readonly Record<string, unknown>[]).map(
					(row, index) => {
						if (!ctx.nql && !matchInput)
							return coerceMutationValues(row, op, rowKeys[index]);
						// Check the accepted copy so a row accessor is read just once.
						const copied = copyRow(row);
						if (matchInput) {
							for (const descriptor of Object.values(
								Object.getOwnPropertyDescriptors(copied),
							))
								if ('value' in descriptor)
									assertValidMarkedMutationBuilder(descriptor.value, op);
						}
						return copied;
					},
				);
				rows = ctx.nql
					? prepareNqlHookRows(
							op,
							coerced,
							accepted as readonly Record<string, unknown>[] | undefined,
						)
					: coerced;
				return copyWrittenValues(rows as readonly Record<string, unknown>[]);
			}
			case 'update': {
				assertMutationObjectPayload('update', data);
				if (Object.keys(data).length === 0)
					throw new InvalidOperationError('update', 'No fields to update');
				assertMutationPayloadColumns(
					'update',
					ctx.model,
					ctx.table,
					Object.keys(data),
				);
				const coerced = ctx.nql
					? prepareNqlHookRows(
							'update',
							[copyRow(data)],
							accepted === undefined
								? undefined
								: [accepted as Record<string, unknown>],
						)[0]!
					: coerceMutationValues(data, 'update');
				return copyWrittenValues(coerced);
			}
			case 'batchUpdate': {
				if (!Array.isArray(data) || data.length === 0)
					throw new InvalidOperationError(
						'update',
						'batchSet requires at least one row',
					);
				for (const row of data) assertMutationObjectPayload('update', row);
				const { columns } = inspectMutationRows(
					data as readonly Record<string, unknown>[],
					{
						operation: 'update',
						homogeneous: true,
						requiredKeys: intent.matchColumns,
					},
				);
				assertMutationPayloadColumns('update', ctx.model, ctx.table, columns);
				const fluent =
					issuedValueMark(intent.updates[0], FLUENT_BATCH_ROW_IDENTITY) ===
					true;
				const batchRows = (data as readonly Record<string, unknown>[]).map(
					(row) => {
						const copy = copyRow(row);
						for (const descriptor of Object.values(
							Object.getOwnPropertyDescriptors(copy),
						))
							if ('value' in descriptor)
								assertValidMarkedMutationBuilder(descriptor.value, 'update');
						return fluent ? issueValue(copy, FLUENT_BATCH_ROW_IDENTITY) : copy;
					},
				);
				return ctx.nql
					? prepareNqlHookRows(
							'update',
							batchRows,
							accepted as readonly Record<string, unknown>[] | undefined,
						)
					: batchRows;
			}
			default:
				return refuseKey('data');
		}
	};

	return {
		candidate,
		executedIntent: intentOf,
		correlationId: () => correlationId,
		accept(returned, received) {
			// Every own enumerable key, symbols included.
			const ownEnumerable = (o: object) =>
				Reflect.ownKeys(o).filter((k) =>
					Object.prototype.propertyIsEnumerable.call(o, k),
				);
			const keys = new Set([
				...ownEnumerable(returned),
				...ownEnumerable(received),
			]);
			for (const key of keys) {
				if (typeof key === 'string' && HOOK_WRITABLE_KEYS.has(key)) continue;
				if (
					!Object.is(
						(returned as Record<PropertyKey, unknown>)[key],
						(received as Record<PropertyKey, unknown>)[key],
					)
				)
					refuseKey(String(key));
			}
			let next = accepted;
			if (!hasWrittenValues(intent)) {
				if (returned.data !== undefined) refuseKey('data');
			} else {
				next = checkValues(returned.data);
			}
			const derived = extractMutationIntentData(
				next === undefined ? intent : withWrittenValues(intent, next, ctx.nql),
			).cardinality;
			if (
				returned.cardinality !== received.cardinality &&
				returned.cardinality !== derived
			)
				refuseKey('cardinality');
			// Read everything first: a failing read leaves the accepted state as is.
			const nextCorrelationId = returned.correlationId;
			accepted = next;
			correlationId = nextCorrelationId;
			return candidate();
		},
	};
}

// ============================================================================
// Execution-local intent copies (#648)
// ============================================================================

function copyReturning<
	T extends {
		returning?: readonly string[];
		returningItems?: readonly { source: string; output: string }[];
	},
>(intent: T): Partial<Pick<T, 'returning' | 'returningItems'>> {
	return {
		...(intent.returning !== undefined && { returning: [...intent.returning] }),
		...(intent.returningItems !== undefined && {
			returningItems: intent.returningItems.map((item) => ({ ...item })),
		}),
	} as Partial<Pick<T, 'returning' | 'returningItems'>>;
}

function copyLimit(limit: unknown): unknown {
	if (issuedValueMark(limit, PARAM_INTENT_IDENTITY) === true)
		return copyHookDocument(limit, new WeakMap());
	return isParamIntent(limit) ? { ...limit } : limit;
}

function copyRows(
	rows: readonly Record<string, unknown>[] | undefined,
): Record<string, unknown>[] | undefined {
	return rows?.map((row) => copyRow(row));
}

/** Row arrays made here and handed to no caller: a builder may hold them. */
const preparedRows = new WeakSet<readonly Record<string, unknown>[]>();

function prepareRows(
	given: readonly unknown[],
	helper: 'insert' | 'upsert',
	rowKeys: readonly ReadonlySet<string>[],
): readonly Record<string, unknown>[] {
	const rows: Record<string, unknown>[] = [];
	for (const [index, keys] of rowKeys.entries())
		rows.push(
			coerceMutationValues(
				given[index] as Record<string, unknown>,
				helper,
				keys,
				true,
			),
		);
	preparedRows.add(rows);
	return rows;
}

function heldRows(
	values: readonly Record<string, unknown>[] | undefined,
): readonly Record<string, unknown>[] {
	if (values !== undefined && preparedRows.has(values)) return values;
	return copyRows(values) ?? [];
}

/**
 * A copy of a mutation intent with new value containers (rows, `set`, batch
 * rows, an upsert's `action` and `action.set`, `scalarSet`), new `param`
 * cells, and new copies of its other arrays and target objects. WHERE trees
 * and nested query intents are shared. An upsert whose single row is its
 * conflict `set` keeps that sharing in the copy.
 */
export function copyMutationIntent<TIntent extends MutationIntent>(
	intent: TIntent,
	copyDocuments = false,
): TIntent {
	const base = intent as MutationIntent;
	const documents = copyDocuments ? new WeakMap<object, object>() : undefined;
	const copyDataRow = (row: Record<string, unknown>) => copyRow(row, documents);
	switch (base.type) {
		case 'insert':
			return {
				...base,
				values: base.values.map(copyDataRow),
				...copyReturning(base),
			} as unknown as TIntent;
		case 'upsert': {
			const values = base.values.map(copyDataRow);
			const sharedRow =
				base.action.type === 'doUpdate' &&
				base.values.length === 1 &&
				base.action.set === base.values[0];
			const action =
				base.action.type === 'doUpdate'
					? {
							...base.action,
							...(base.action.set !== undefined && {
								set: sharedRow
									? (values[0] as Record<string, unknown>)
									: copyDataRow(base.action.set),
							}),
						}
					: { ...base.action };
			const onConflict =
				'columns' in base.onConflict
					? { columns: [...base.onConflict.columns] }
					: { ...base.onConflict };
			return {
				...base,
				values,
				onConflict,
				action,
				...copyReturning(base),
			} as unknown as TIntent;
		}
		case 'update':
			return {
				...base,
				set: copyDataRow(base.set),
				...copyReturning(base),
			} as unknown as TIntent;
		case 'batchUpdate':
			return {
				...base,
				matchColumns: [...base.matchColumns],
				updates: base.updates.map(copyDataRow),
				...(base.scalarSet !== undefined && {
					scalarSet: copyDataRow(base.scalarSet),
				}),
				...copyReturning(base),
			} as unknown as TIntent;
		case 'delete':
			return {
				...base,
				...copyReturning(base),
			} as unknown as TIntent;
		case 'insert_from':
			return {
				...base,
				...(base.columns !== undefined && { columns: [...base.columns] }),
				...(base.limit !== undefined && { limit: copyLimit(base.limit) }),
				...copyReturning(base),
			} as unknown as TIntent;
		case 'upsert_from':
			return {
				...base,
				conflictColumns: [...base.conflictColumns],
				...(base.columns !== undefined && { columns: [...base.columns] }),
				...(base.limit !== undefined && { limit: copyLimit(base.limit) }),
				...copyReturning(base),
			} as unknown as TIntent;
		// The issued `select` keeps its identity: the adapter recovers its
		// read plan by it (#1189).
		case 'insert_select':
			return {
				...base,
				columns: [...base.columns],
				...(base.ctes !== undefined && { ctes: copyCtes(base.ctes) }),
				...copyReturning(base),
			} as unknown as TIntent;
		case 'upsert_select':
			return {
				...base,
				columns: [...base.columns],
				...(base.ctes !== undefined && { ctes: copyCtes(base.ctes) }),
				onConflict:
					'columns' in base.onConflict
						? { columns: [...base.onConflict.columns] }
						: { ...base.onConflict },
				action:
					base.action.type === 'doUpdate'
						? {
								...base.action,
								...(base.action.set !== undefined && {
									set: copyDataRow(base.action.set),
								}),
							}
						: { ...base.action },
				...copyReturning(base),
			} as unknown as TIntent;
		default:
			return intent;
	}
}

// ============================================================================
// Abstract Base
// ============================================================================

/**
 * Abstract base class for mutation builders.
 * Consolidates shared fields, adapter validation, dump(), and execute() logic.
 *
 * Subclasses implement:
 * - `buildIntent()`: construct the mutation-specific intent
 * - `compileIntent()`: call the correct adapter.compile* method
 * - `operationName`: label used in error messages
 */
abstract class MutationBuilderBase<
	T,
	TIntent extends
		| InsertIntent
		| UpdateIntent
		| BatchUpdateIntent
		| DeleteIntent
		| UpsertIntent
		| InsertSelectIntent
		| UpsertSelectIntent,
> {
	protected readonly table: string;
	protected readonly model: ModelIR;
	protected readonly adapter: Adapter | undefined;
	protected readonly schemaName: string | undefined;
	protected readonly returningColumns: readonly string[] | undefined;
	protected readonly matchInput: boolean;
	protected readonly hookStore: HookStore | undefined;
	protected readonly onHookError: HookErrorHandler | undefined;
	protected readonly onObserverError: ObserverErrorHandler | undefined;
	protected readonly inTransaction: boolean | undefined;
	protected readonly issueBatchRead: BatchReadIssuer | undefined;
	protected readonly cteChain: CteChainSource | undefined;

	protected constructor(
		opts: MutationBaseOpts & {
			returning?: readonly string[] | undefined;
		},
	) {
		this.table = opts.table;
		this.model = opts.model;
		this.adapter = opts.adapter;
		this.schemaName = opts.schemaName;
		this.returningColumns = opts.returning && [...opts.returning];
		this.matchInput = opts.matchInput === true;
		this.hookStore = opts.hookStore;
		this.onHookError = opts.onHookError;
		this.onObserverError = opts.onObserverError;
		this.inTransaction = opts.inTransaction;
		this.issueBatchRead = opts.issueBatchRead;
		this.cteChain = opts.cteChain;
		issueValue(this, NON_SUBQUERY_BUILDER_BRAND);
	}

	/** Label used in ExecutionError messages (e.g. 'insert', 'update'). */
	protected abstract readonly operationName: string;

	/** Construct the mutation-specific intent AST node. */
	protected abstract buildIntent(): TIntent;

	/** The intent of one execution or dump: new containers on every call (#648). */
	protected executionIntent(): TIntent {
		return copyMutationIntent(this.buildIntent());
	}

	/** Delegate to the adapter's mutation-specific compile method. */
	protected abstract compileIntent(
		adapter: Adapter,
		intent: TIntent,
		options?: CompileOptions,
	): CompiledQuery;

	protected get baseOpts(): MutationBaseOpts {
		return {
			table: this.table,
			model: this.model,
			matchInput: this.matchInput,
			adapter: this.adapter,
			schemaName: this.schemaName,
			hookStore: this.hookStore,
			onHookError: this.onHookError,
			onObserverError: this.onObserverError,
			inTransaction: this.inTransaction,
			issueBatchRead: this.issueBatchRead,
			cteChain: this.cteChain,
		};
	}

	/** Require a configured adapter or throw. */
	protected requireAdapter(operation: string): Adapter {
		if (!this.adapter) {
			throw new ExecutionError({
				operation,
				reason: 'Adapter not configured',
				fix: 'Pass adapter option when creating ORM: createOrm({ model, adapter })',
			});
		}
		return this.adapter;
	}

	dump(extraOptions?: CompileOptions): MutationDump {
		const adapter = this.requireAdapter('dump');
		const intent = this.executionIntent();
		const compileOptions: CompileOptions = {
			model: this.model,
			...(this.schemaName !== undefined && { schemaName: this.schemaName }),
			...extraOptions,
		};
		const compiled = this.compileIntent(
			adapter,
			intent,
			Object.keys(compileOptions).length > 0 ? compileOptions : undefined,
		);

		const meta: DumpMeta = {
			compiledAt: new Date(),
			...(this.schemaName !== undefined && { schema: this.schemaName }),
			...(extraOptions?.queryName !== undefined && {
				queryName: extraOptions.queryName,
			}),
			...(extraOptions?.correlationId !== undefined && {
				correlationId: extraOptions.correlationId,
			}),
		};

		const hasConflictAssignment =
			intent.type === 'upsert_select' &&
			intent.action.type === 'doUpdate' &&
			intent.action.set !== undefined;
		return {
			sql: compiled.sql,
			params: compiled.parameters,
			intent:
				hasConflictAssignment || writtenValuesOf(intent) !== undefined
					? copyMutationIntent(intent, true)
					: intent,
			meta,
		};
	}

	async execute(): Promise<T> {
		const adapter = this.requireAdapter(this.operationName);
		const intent = this.executionIntent();

		return runMutationWithHooks({
			table: this.table,
			intent,
			hookStore: this.hookStore,
			onHookError: this.onHookError,
			onObserverError: this.onObserverError,
			schemaName: this.schemaName,
			inTransaction: this.inTransaction,
			model: this.model,
			prepare: (preparedIntent) =>
				this.prepareMutationExecution(adapter, preparedIntent),
		});
	}

	async affectedRows(): Promise<number> {
		if (this.matchInput)
			throw new InvalidOperationError(
				this.operationName,
				'returning({ matchInput }) needs execute(); affectedRows() is unavailable',
			);
		const adapter = this.requireAdapter(this.operationName);
		const intent = this.executionIntent();
		const operation = `${this.operationName}.affectedRows()`;
		if (typeof adapter.executeWithMeta !== 'function') {
			throw new ExecutionError({
				operation,
				reason:
					'this adapter does not support affectedRows(); it does not implement executeWithMeta',
				fix: 'Use an adapter that implements executeWithMeta, or call execute() when row count metadata is not required.',
			});
		}
		const execution = await runMutationWithHooksMeta({
			table: this.table,
			intent,
			hookStore: this.hookStore,
			onHookError: this.onHookError,
			onObserverError: this.onObserverError,
			schemaName: this.schemaName,
			inTransaction: this.inTransaction,
			model: this.model,
			prepare: (preparedIntent) =>
				this.prepareMutationExecution(adapter, preparedIntent, operation),
		});
		if (execution.affectedRows === undefined) {
			throw new ExecutionError({
				operation,
				reason:
					'this adapter does not support affectedRows(); it did not return executeWithMeta metadata',
				fix: 'Use an adapter that implements executeWithMeta and returns rowCount metadata.',
			});
		}
		return execution.affectedRows;
	}

	private prepareMutationExecution(
		adapter: Adapter,
		intent: TIntent,
		operation = `${this.operationName}()`,
	): PreparedMutationExecution<T> {
		const compileOptions: CompileOptions = {
			model: this.model,
			...(this.schemaName ? { schemaName: this.schemaName } : {}),
		};
		const compiled = this.compileIntent(adapter, intent, compileOptions);
		if (this.matchInput && typeof adapter.executeWithMeta !== 'function')
			throw new InvalidOperationError(
				this.operationName,
				'returning({ matchInput }) needs an adapter that implements executeWithMeta()',
			);

		if (this.returningColumns && this.returningColumns.length > 0) {
			return {
				sql: compiled.sql,
				parameters: compiled.parameters,
				execute: async () => {
					if (typeof adapter.executeWithMeta === 'function') {
						const result = await executeCompiledQueryWithMeta(
							adapter,
							compiled,
							operation,
						);
						return {
							result: result.rows as T,
							affectedRows: result.rowCount,
						};
					}
					const result = await executeCompiledQuery(
						adapter,
						compiled,
						operation,
					);
					return {
						result: result as T,
					};
				},
				getAfterMutationResult: (result) => result as unknown[],
				returnAfterMutationResult: true,
			};
		}

		return {
			sql: compiled.sql,
			parameters: compiled.parameters,
			execute: async () => {
				if (typeof adapter.executeWithMeta === 'function') {
					const result = await executeCompiledQueryWithMeta(
						adapter,
						compiled,
						operation,
					);
					return {
						result: undefined as T,
						affectedRows: result.rowCount,
					};
				}
				await executeCompiledQuery(adapter, compiled, operation);
				return {
					result: undefined as T,
				};
			},
			getAfterMutationResult: () => [],
		};
	}
}

// ============================================================================
// Insert Builder
// ============================================================================

/**
 * Builder for INSERT operations.
 * Immutable - each method returns a new builder instance.
 */
export class InsertBuilder<
	TRow = unknown,
	TResult = void,
	TSources extends string = never,
	TInputRow = TRow,
> extends MutationBuilderBase<TResult, InsertIntent | InsertSelectIntent> {
	private readonly valuesData: readonly Record<string, unknown>[];
	private readonly valuesGiven: boolean;
	private readonly batchSource: BatchSource | undefined;

	protected readonly operationName = 'insert';

	constructor(
		opts: MutationBaseOpts & {
			values?: readonly Record<string, unknown>[] | undefined;
			returning?: readonly string[] | undefined;
			valuesGiven?: boolean | undefined;
			batchSource?: BatchSource | undefined;
		},
	) {
		super(opts);
		this.valuesData = heldRows(opts.values);
		this.valuesGiven = opts.valuesGiven ?? opts.values !== undefined;
		this.batchSource = opts.batchSource;
	}

	/**
	 * @internal Whether this builder ends `chain`: created by the chain's
	 * scope and reading one of its CTEs with `from(name)` (#1212).
	 */
	endsCteChain(chain: CteChainSource): boolean {
		return this.cteChain === chain && this.batchSource?.cte !== undefined;
	}

	/** @internal Whether a `withCte` chain's scope created this builder (#1212). */
	belongsToCteChain(): boolean {
		return this.cteChain !== undefined;
	}

	/**
	 * Insert the rows of a batch (#1189): `orm.batchValues(...)`, read as
	 * `orm.from(batch)` reads it. `columns` lists the target columns to insert
	 * (default: the batch's columns, plus `ord` with ordinality). Exclusive
	 * with `values()`. Inside a `withCte` chain's `query()` callback, the
	 * source may instead be a CTE of the chain, with `columns` required (#1212).
	 */
	from(
		batch: BatchValuesRef,
		options?: BatchSourceOptions,
	): InsertBuilder<TRow, TResult, TSources, TInputRow>;
	/**
	 * Read the rows of a CTE of the `withCte` chain whose `query()` scope
	 * created this builder (#1212); `columns` is required and is resolved as
	 * `db.select(name).columns(columns)` resolves it.
	 */
	from(
		cte: TSources,
		options: CteSourceOptions,
	): InsertBuilder<TRow, TResult, TSources, TInputRow>;
	from(
		batch: BatchValuesRef | string,
		options?: BatchSourceOptions,
	): InsertBuilder<TRow, TResult, TSources, TInputRow> {
		return new InsertBuilder<TRow, TResult, TSources, TInputRow>({
			...this.baseOpts,
			returning: this.returningColumns,
			batchSource: recordBatchSource(
				'insert',
				batch,
				options,
				this.valuesGiven,
				this.batchSource,
				this.cteChain,
			),
		});
	}

	/**
	 * Keep only the source rows matching `condition`, from a batch (#1189) or
	 * a CTE (#1212). Accepted after `from()`; successive calls combine with AND.
	 */
	where(
		condition:
			| WhereIntent
			| PredicateRef
			| WhereFilter<Record<string, unknown>>,
	): InsertBuilder<TRow, TResult, TSources, TInputRow> {
		return new InsertBuilder<TRow, TResult, TSources, TInputRow>({
			...this.baseOpts,
			returning: this.returningColumns,
			batchSource: withBatchCondition('insert', this.batchSource, condition),
		});
	}

	/**
	 * Set values to insert.
	 * Accepts a single object or an array for bulk insert.
	 * Missing enumerable own keys use DEFAULT. SQL VALUES writes explicit undefined and null as SQL NULL.
	 */
	values<
		TInput extends Insertable<TInputRow> | readonly Insertable<TInputRow>[],
	>(
		data: TInput &
			(TInput extends readonly Insertable<TInputRow>[]
				? ExactMutationRows<TInput, Insertable<TInputRow>>
				: ExactMutationPayload<TInput, Insertable<TInputRow>>),
	): InsertBuilder<TRow, TResult, TSources, TInputRow>;
	values(
		data: Insertable<TInputRow> | readonly Insertable<TInputRow>[],
	): InsertBuilder<TRow, TResult, TSources, TInputRow> {
		if (this.batchSource !== undefined)
			throw new InvalidOperationError(
				'insert',
				'values() and from() cannot both be given',
			);
		const valueArray = Array.isArray(data) ? data : [data];
		const { columns, rowKeys } = assertNonEmptyMutationRows(
			'insert',
			valueArray,
		);
		assertMutationPayloadColumns('insert', this.model, this.table, columns);
		return new InsertBuilder<TRow, TResult, TSources, TInputRow>({
			...this.baseOpts,
			values: prepareRows(valueArray, 'insert', rowKeys),
			returning: this.returningColumns,
		});
	}

	/**
	 * Specify columns to return after insert (DX-026).
	 * Requires adapter support for RETURNING clause.
	 *
	 * @example
	 * ```typescript
	 * const inserted = await orm.insert(User)
	 *   .values({ name: 'Alice', email: 'alice@example.com' })
	 *   .returning(['id', 'created_at'])
	 *   .execute();
	 * // inserted = [{ id: 1, created_at: '2024-01-01T00:00:00Z' }]
	 * ```
	 */
	returning<K extends MutationKey<TRow>>(
		columns: readonly K[],
		options?: { readonly matchInput?: boolean },
	): InsertBuilder<TRow, MutationReturningRow<TRow, K>[], TSources, TInputRow> {
		return new InsertBuilder<
			TRow,
			MutationReturningRow<TRow, K>[],
			TSources,
			TInputRow
		>({
			...this.baseOpts,
			values: this.valuesData,
			valuesGiven: this.valuesGiven,
			batchSource: this.batchSource,
			returning: columns,
			matchInput: options?.matchInput,
		});
	}

	protected buildIntent(): InsertIntent | InsertSelectIntent {
		if (this.batchSource !== undefined) {
			if (this.matchInput)
				throw new InvalidOperationError(
					'insert',
					'returning({ matchInput }) needs values() rows',
				);
			const { select, columns, ctes } = issueBatchSource(
				'insert',
				this.batchSource,
				this.issueBatchRead,
				this.cteChain,
			);
			return {
				type: 'insert_select',
				table: this.table,
				select,
				columns,
				...(ctes !== undefined && { ctes }),
				...(this.returningColumns &&
					this.returningColumns.length > 0 && {
						returning: this.returningColumns,
					}),
			};
		}
		if (this.valuesData.length === 0) {
			throw new InvalidOperationError(
				'insert',
				'No values provided for insert',
			);
		}

		const intent: InsertIntent = {
			type: 'insert',
			table: this.table,
			values: this.valuesData,
			...(this.matchInput && { matchInput: true }),
		};

		if (
			this.returningColumns &&
			(this.matchInput || this.returningColumns.length > 0)
		) {
			return { ...intent, returning: this.returningColumns };
		}

		return intent;
	}

	protected compileIntent(
		adapter: Adapter,
		intent: InsertIntent | InsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery {
		return compileMutationIntent(adapter, intent, options);
	}
}

// ============================================================================
// Update Builder
// ============================================================================

/**
 * Builder for UPDATE operations.
 * Immutable - each method returns a new builder instance.
 */
export class UpdateBuilder<
	TRow = unknown,
	TResult = void,
	TInputRow = TRow,
	TTable extends string = string,
	TDb = unknown,
> extends MutationBuilderBase<TResult, UpdateIntent | BatchUpdateIntent> {
	private readonly setData: Record<string, unknown>;
	private readonly whereIntent: WhereIntent | undefined;
	private readonly allowAllFlag: boolean;
	private readonly batchMatchColumns: readonly string[] | undefined;
	private readonly batchData: readonly Record<string, unknown>[] | undefined;
	// Set by batchSet() and carried by this builder's own copies; not a
	// constructor option, so only batchSet() can request the check.
	private batchDuplicateMatchCheck = false;

	protected readonly operationName = 'update';

	constructor(
		opts: MutationBaseOpts & {
			set?: Record<string, unknown> | undefined;
			where?: WhereIntent | undefined;
			allowAll?: boolean | undefined;
			returning?: readonly string[] | undefined;
			batchMatchColumns?: readonly string[] | undefined;
			batchData?: readonly Record<string, unknown>[] | undefined;
		},
	) {
		super(opts);
		this.setData = copyRow(opts.set ?? {});
		this.whereIntent = opts.where;
		this.allowAllFlag = opts.allowAll ?? false;
		this.batchMatchColumns = opts.batchMatchColumns && [
			...opts.batchMatchColumns,
		];
		this.batchData = copyRows(opts.batchData)?.map((row) =>
			issueValue(row, FLUENT_BATCH_ROW_IDENTITY),
		);
	}

	/**
	 * Set fields to update.
	 * Multiple calls merge fields (last value wins).
	 * When combined with batchSet(), these become scalar SET assignments applied to all rows.
	 */
	set<TInput extends Updateable<TInputRow>>(
		data: ExactMutationPayload<TInput, Updateable<TInputRow>>,
	): UpdateBuilder<TRow, TResult, TInputRow, TTable, TDb> {
		assertMutationObjectPayload('update', data);
		assertMutationPayloadColumns(
			'update',
			this.model,
			this.table,
			Object.keys(data),
		);
		return this.keepingDuplicateMatchCheck(
			new UpdateBuilder<TRow, TResult, TInputRow, TTable, TDb>({
				...this.baseOpts,
				set: coerceMutationValues(
					Object.defineProperties(
						{},
						{
							...Object.getOwnPropertyDescriptors(this.setData),
							...Object.getOwnPropertyDescriptors(data),
						},
					),
					'update',
				),
				where: this.whereIntent,
				allowAll: this.allowAllFlag,
				returning: this.returningColumns,
				batchMatchColumns: this.batchMatchColumns,
				batchData: this.batchData,
			}),
		);
	}

	/**
	 * Add a WHERE condition. Successive calls are combined with AND.
	 */
	where(
		condition: CheckedMutationCondition<TRow, TTable, TDb>,
	): UpdateBuilder<TRow, TResult, TInputRow, TTable, TDb> {
		return this.keepingDuplicateMatchCheck(
			new UpdateBuilder<TRow, TResult, TInputRow, TTable, TDb>({
				...this.baseOpts,
				set: this.setData,
				where: andWhere(
					this.whereIntent,
					toWhereIntent(condition as MutationWhereCondition),
				),
				allowAll: this.allowAllFlag,
				returning: this.returningColumns,
				batchMatchColumns: this.batchMatchColumns,
				batchData: this.batchData,
			}),
		);
	}

	/**
	 * Specify columns to return after update (DX-026).
	 * Requires adapter support for RETURNING clause.
	 *
	 * @example
	 * ```typescript
	 * const updated = await orm.update(User)
	 *   .set({ status: 'active' })
	 *   .where(eq('id', 1))
	 *   .returning(['id', 'status', 'updated_at'])
	 *   .execute();
	 * ```
	 */
	returning<K extends MutationKey<TRow>>(
		columns: readonly K[],
	): UpdateBuilder<
		TRow,
		MutationReturningRow<TRow, K>[],
		TInputRow,
		TTable,
		TDb
	> {
		return this.keepingDuplicateMatchCheck(
			new UpdateBuilder<
				TRow,
				MutationReturningRow<TRow, K>[],
				TInputRow,
				TTable,
				TDb
			>({
				...this.baseOpts,
				set: this.setData,
				where: this.whereIntent,
				allowAll: this.allowAllFlag,
				returning: columns,
				batchMatchColumns: this.batchMatchColumns,
				batchData: this.batchData,
			}),
		);
	}

	/**
	 * Batch update multiple rows using unnest FROM strategy (BATCH-001).
	 *
	 * Generates:
	 *   UPDATE "table" SET "col" = t."col"
	 *   FROM (SELECT pg_catalog.unnest(CAST($1 AS type[])) AS "match_col",
	 *                pg_catalog.unnest(CAST($2 AS type[])) AS "col") AS t
	 *   WHERE "table"."match_col" = t."match_col"
	 *
	 * Can be chained with .set() for scalar values applied to all rows.
	 *
	 * @param matchColumn - Column(s) used to identify rows to update
	 * @param data - Array of row objects containing match + update column values
	 *
	 * @example
	 * ```typescript
	 * await orm.update('calls')
	 *   .batchSet('id', [{ id: 10, callee_id: 42 }, { id: 20, callee_id: 43 }])
	 *   .execute();
	 * ```
	 * Rows must share enumerable own keys and each carry every match key.
	 *
	 * Two rows whose match keys are equal as given are refused before SQL. With
	 * `{ duplicateMatchCheck: true }` the statement carries a check run by the
	 * database instead: it fails, changing no row, when an updated row was
	 * matched by a batch row whose key equals another batch row's key for the
	 * match columns (after the column's cast, under its collation).
	 */
	batchSet<TInput extends BatchUpdateable<TInputRow>>(
		matchColumn: MutationKey<TRow> | MutationKey<TRow>[],
		data: readonly ExactMutationPayload<TInput, BatchUpdateable<TInputRow>>[],
		options?: { readonly duplicateMatchCheck?: boolean },
	): UpdateBuilder<TRow, TResult, TInputRow, TTable, TDb> {
		const matchColumns = Array.isArray(matchColumn)
			? matchColumn
			: [matchColumn];
		if (matchColumns.length === 0)
			throw new InvalidOperationError(
				'update',
				'batchSet requires at least one match key',
			);
		for (const row of data) {
			assertMutationObjectPayload('update', row);
		}
		const { columns } = inspectMutationRows(data, {
			operation: 'update',
			homogeneous: true,
			requiredKeys: matchColumns,
		});
		assertMutationPayloadColumns('update', this.model, this.table, columns);
		const next = new UpdateBuilder<TRow, TResult, TInputRow, TTable, TDb>({
			...this.baseOpts,
			set: this.setData,
			where: this.whereIntent,
			allowAll: this.allowAllFlag,
			returning: this.returningColumns,
			batchMatchColumns: matchColumns as string[],
			batchData: data as readonly Record<string, unknown>[],
		});
		next.batchDuplicateMatchCheck = options?.duplicateMatchCheck === true;
		return next;
	}

	/** Carry this builder's batchSet() option to a copy of it. */
	private keepingDuplicateMatchCheck<TNextResult>(
		next: UpdateBuilder<TRow, TNextResult, TInputRow, TTable, TDb>,
	): UpdateBuilder<TRow, TNextResult, TInputRow, TTable, TDb> {
		next.batchDuplicateMatchCheck = this.batchDuplicateMatchCheck;
		return next;
	}

	protected buildIntent(): UpdateIntent | BatchUpdateIntent {
		// Batch path
		if (this.batchMatchColumns && this.batchData) {
			if (this.batchData.length === 0) {
				throw new InvalidOperationError(
					'update',
					'batchSet requires at least one row',
				);
			}

			const intent: BatchUpdateIntent = {
				type: 'batchUpdate',
				table: this.table,
				matchColumns: this.batchMatchColumns,
				updates: this.batchData,
			};

			if (Object.keys(this.setData).length > 0) {
				Object.assign(intent, { scalarSet: this.setData });
			}
			if (this.whereIntent) {
				Object.assign(intent, { where: this.whereIntent });
			}
			if (this.returningColumns && this.returningColumns.length > 0) {
				Object.assign(intent, { returning: this.returningColumns });
			}
			if (this.batchDuplicateMatchCheck) {
				Object.assign(intent, { duplicateMatchCheck: true });
			}

			return intent;
		}

		// Regular update path
		if (Object.keys(this.setData).length === 0) {
			throw new InvalidOperationError('update', 'No fields to update');
		}

		if (!this.whereIntent && !this.allowAllFlag) {
			throw new UnsafeOperationError(
				'update',
				'WHERE clause required. Use updateAll() for full-table updates.',
			);
		}

		const intent: UpdateIntent = {
			type: 'update',
			table: this.table,
			set: this.setData,
		};

		if (this.whereIntent) {
			Object.assign(intent, { where: this.whereIntent });
		}
		if (this.allowAllFlag) {
			Object.assign(intent, { allowAll: true });
		}
		if (this.returningColumns && this.returningColumns.length > 0) {
			Object.assign(intent, { returning: this.returningColumns });
		}

		return intent;
	}

	protected compileIntent(
		adapter: Adapter,
		intent: UpdateIntent | BatchUpdateIntent,
		options?: CompileOptions,
	): CompiledQuery {
		return compileMutationIntent(adapter, intent, options);
	}
}

// ============================================================================
// Delete Builder
// ============================================================================

/**
 * Builder for DELETE operations.
 * Immutable - each method returns a new builder instance.
 */
export class DeleteBuilder<
	TRow = unknown,
	TResult = void,
	TTable extends string = string,
	TDb = unknown,
> extends MutationBuilderBase<TResult, DeleteIntent> {
	private readonly whereIntent: WhereIntent | undefined;
	private readonly allowAllFlag: boolean;

	protected readonly operationName = 'delete';

	constructor(
		opts: MutationBaseOpts & {
			where?: WhereIntent | undefined;
			allowAll?: boolean | undefined;
			returning?: readonly string[] | undefined;
		},
	) {
		super(opts);
		this.whereIntent = opts.where;
		this.allowAllFlag = opts.allowAll ?? false;
	}

	/**
	 * Add a WHERE condition. Successive calls are combined with AND.
	 */
	where(
		condition: CheckedMutationCondition<TRow, TTable, TDb>,
	): DeleteBuilder<TRow, TResult, TTable, TDb> {
		return new DeleteBuilder<TRow, TResult, TTable, TDb>({
			...this.baseOpts,
			where: andWhere(
				this.whereIntent,
				toWhereIntent(condition as MutationWhereCondition),
			),
			allowAll: this.allowAllFlag,
			returning: this.returningColumns,
		});
	}

	/**
	 * Specify columns to return after delete (DX-026).
	 * Requires adapter support for RETURNING clause.
	 *
	 * @example
	 * ```typescript
	 * const deleted = await orm.delete(User)
	 *   .where(eq('id', 1))
	 *   .returning(['id', 'email'])
	 *   .execute();
	 * ```
	 */
	returning<K extends MutationKey<TRow>>(
		columns: readonly K[],
	): DeleteBuilder<TRow, MutationReturningRow<TRow, K>[], TTable, TDb> {
		return new DeleteBuilder<
			TRow,
			MutationReturningRow<TRow, K>[],
			TTable,
			TDb
		>({
			...this.baseOpts,
			where: this.whereIntent,
			allowAll: this.allowAllFlag,
			returning: columns,
		});
	}

	protected buildIntent(): DeleteIntent {
		if (!this.whereIntent && !this.allowAllFlag) {
			throw new UnsafeOperationError(
				'delete',
				'WHERE clause required. Use deleteAll() for full-table deletes.',
			);
		}

		const intent: DeleteIntent = {
			type: 'delete',
			table: this.table,
		};

		if (this.whereIntent) {
			Object.assign(intent, { where: this.whereIntent });
		}
		if (this.allowAllFlag) {
			Object.assign(intent, { allowAll: true });
		}
		if (this.returningColumns && this.returningColumns.length > 0) {
			Object.assign(intent, { returning: this.returningColumns });
		}

		return intent;
	}

	protected compileIntent(
		adapter: Adapter,
		intent: DeleteIntent,
		options?: CompileOptions,
	): CompiledQuery {
		return compileMutationIntent(adapter, intent, options);
	}
}

// ============================================================================
// Upsert Builder (DX-026)
// ============================================================================

/**
 * Builder for UPSERT operations (INSERT ... ON CONFLICT ... DO UPDATE/NOTHING).
 * Immutable - each method returns a new builder instance.
 *
 * @example
 * ```typescript
 * // Basic upsert with doUpdate
 * await orm.upsert(User)
 *   .values({ id: 1, name: 'Alice', email: 'alice@example.com' })
 *   .onConflict(['id'])
 *   .doUpdate({ name: 'Alice Updated' })
 *   .execute();
 *
 * // Upsert with doNothing
 * await orm.upsert(User)
 *   .values({ id: 1, name: 'Alice' })
 *   .onConflict(['id'])
 *   .doNothing()
 *   .execute();
 *
 * // Upsert with constraint name
 * await orm.upsert(User)
 *   .values({ id: 1, name: 'Alice' })
 *   .onConflictConstraint('users_pkey')
 *   .doUpdate()  // Auto-update non-conflict columns
 *   .returning(['id', 'updated_at'])
 *   .execute();
 * ```
 */
export class UpsertBuilder<
	TRow = unknown,
	TResult = void,
	TSources extends string = never,
	TInputRow = TRow,
	TNames extends string = any,
	TDb = any,
> extends MutationBuilderBase<TResult, UpsertIntent | UpsertSelectIntent> {
	private readonly valuesData: readonly Record<string, unknown>[];
	private readonly valuesGiven: boolean;
	private readonly batchSource: BatchSource | undefined;
	private readonly conflictTarget: UpsertConflictTarget | undefined;
	private readonly conflictAction: UpsertConflictAction | undefined;

	protected readonly operationName = 'upsert';

	constructor(
		opts: MutationBaseOpts & {
			values?: readonly Record<string, unknown>[] | undefined;
			onConflict?: UpsertConflictTarget | undefined;
			action?: UpsertConflictAction | undefined;
			returning?: readonly string[] | undefined;
			valuesGiven?: boolean | undefined;
			batchSource?: BatchSource | undefined;
		},
	) {
		super(opts);
		this.valuesData = heldRows(opts.values);
		this.valuesGiven = opts.valuesGiven ?? opts.values !== undefined;
		this.batchSource = opts.batchSource;
		this.conflictTarget =
			opts.onConflict === undefined
				? undefined
				: 'columns' in opts.onConflict
					? { columns: [...opts.onConflict.columns] }
					: { ...opts.onConflict };
		this.conflictAction =
			opts.action?.type === 'doUpdate' && opts.action.set !== undefined
				? { ...opts.action, set: { ...opts.action.set } }
				: opts.action && { ...opts.action };
	}

	/** The row or batch source a derived builder keeps. */
	private get sourceState() {
		return {
			values: this.valuesData,
			valuesGiven: this.valuesGiven,
			batchSource: this.batchSource,
		};
	}

	/**
	 * @internal Whether this builder ends `chain`: created by the chain's
	 * scope and reading one of its CTEs with `from(name)` (#1212).
	 */
	endsCteChain(chain: CteChainSource): boolean {
		return this.cteChain === chain && this.batchSource?.cte !== undefined;
	}

	/** @internal Whether a `withCte` chain's scope created this builder (#1212). */
	belongsToCteChain(): boolean {
		return this.cteChain !== undefined;
	}

	/**
	 * Upsert the rows of a batch (#1189): `orm.batchValues(...)`, read as
	 * `orm.from(batch)` reads it. `columns` lists the target columns to insert
	 * (default: the batch's columns, plus `ord` with ordinality). Exclusive
	 * with `values()`. Inside a `withCte` chain's `query()` callback, the
	 * source may instead be a CTE of the chain, with `columns` required (#1212).
	 */
	from(
		batch: BatchValuesRef,
		options?: BatchSourceOptions,
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>;
	/**
	 * Read the rows of a CTE of the `withCte` chain whose `query()` scope
	 * created this builder (#1212); `columns` is required and is resolved as
	 * `db.select(name).columns(columns)` resolves it.
	 */
	from(
		cte: TSources,
		options: CteSourceOptions,
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>;
	from(
		batch: BatchValuesRef | string,
		options?: BatchSourceOptions,
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb> {
		return new UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>({
			...this.baseOpts,
			onConflict: this.conflictTarget,
			action: this.conflictAction,
			returning: this.returningColumns,
			batchSource: recordBatchSource(
				'upsert',
				batch,
				options,
				this.valuesGiven,
				this.batchSource,
				this.cteChain,
			),
		});
	}

	/**
	 * Keep only the source rows matching `condition`, from a batch (#1189) or
	 * a CTE (#1212). Accepted after `from()`; successive calls combine with AND.
	 */
	where(
		condition:
			| WhereIntent
			| PredicateRef
			| WhereFilter<Record<string, unknown>>,
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb> {
		return new UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>({
			...this.baseOpts,
			onConflict: this.conflictTarget,
			action: this.conflictAction,
			returning: this.returningColumns,
			batchSource: withBatchCondition('upsert', this.batchSource, condition),
		});
	}

	/**
	 * Set values to insert.
	 * Accepts a single object or an array for bulk upsert.
	 * Batch rows must share enumerable own keys. SQL VALUES writes explicit undefined and null as SQL NULL.
	 */
	values<
		TInput extends Insertable<TInputRow> | readonly Insertable<TInputRow>[],
	>(
		data: TInput &
			(TInput extends readonly Insertable<TInputRow>[]
				? ExactMutationRows<TInput, Insertable<TInputRow>>
				: ExactMutationPayload<TInput, Insertable<TInputRow>>),
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>;
	values(
		data: Insertable<TInputRow> | readonly Insertable<TInputRow>[],
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb> {
		if (this.batchSource !== undefined)
			throw new InvalidOperationError(
				'upsert',
				'values() and from() cannot both be given',
			);
		const valueArray = Array.isArray(data) ? data : [data];
		const { columns, rowKeys } = assertNonEmptyMutationRows(
			'upsert',
			valueArray,
		);
		assertMutationPayloadColumns('upsert', this.model, this.table, columns);
		return new UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>({
			...this.baseOpts,
			values: prepareRows(valueArray, 'upsert', rowKeys),
			onConflict: this.conflictTarget,
			action: this.conflictAction,
			returning: this.returningColumns,
		});
	}

	/**
	 * Specify conflict target by column names.
	 * These columns determine conflict detection.
	 */
	onConflict(
		columns: readonly MutationKey<TRow>[],
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb> {
		return new UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>({
			...this.baseOpts,
			...this.sourceState,
			onConflict: { columns: columns as readonly string[] },
			action: this.conflictAction,
			returning: this.returningColumns,
		});
	}

	/**
	 * Specify conflict target by constraint name.
	 * Alternative to onConflict() for named constraints. The constraint must be
	 * declared on this table; it is resolved to its physical database name, and
	 * an undeclared name is rejected at compilation. `pk_<table>` is also accepted
	 * when no constraint is declared under that name: it stands for the name that
	 * is computed for the primary key of the table. `<table>_<column>_key` stands
	 * in the same way for the UNIQUE constraint of a `unique: true` column. A
	 * name that is declared as written is always the declared constraint; a
	 * computed name is refused when another constraint of the table can have it.
	 */
	onConflictConstraint(
		constraintName: string,
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb> {
		return new UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>({
			...this.baseOpts,
			...this.sourceState,
			onConflict: { constraint: constraintName },
			action: this.conflictAction,
			returning: this.returningColumns,
		});
	}

	/**
	 * On conflict, update the specified fields.
	 * If no fields specified, auto-updates all non-conflict columns.
	 *
	 * @param set - Optional fields to update on conflict
	 * @param where - Optional condition for the update
	 */
	doUpdate<TInput extends Updateable<TInputRow>>(
		set?: ExactMutationPayload<TInput, Updateable<TInputRow>>,
		where?: MutationWhereCondition & Reads<TNames, unknown, AllNames<TDb>>,
	): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb> {
		if (set !== undefined) {
			assertMutationObjectPayload('upsert', set);
			if (Object.keys(set).length === 0)
				throw new InvalidOperationError(
					'upsert',
					'doUpdate() requires at least one assignment: name a column to update, or use doNothing()',
				);
			assertMutationPayloadColumns(
				'upsert',
				this.model,
				this.table,
				Object.keys(set),
			);
		}
		const action: UpsertConflictAction = {
			type: 'doUpdate',
			...(set !== undefined && {
				set: coerceMutationValues(set as Record<string, unknown>, 'upsert'),
			}),
			...(where && { where: toWhereIntent(where as MutationWhereCondition) }),
		};
		return new UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>({
			...this.baseOpts,
			...this.sourceState,
			onConflict: this.conflictTarget,
			action,
			returning: this.returningColumns,
		});
	}

	/**
	 * On conflict, do nothing (skip the insert).
	 */
	doNothing(): UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb> {
		return new UpsertBuilder<TRow, TResult, TSources, TInputRow, TNames, TDb>({
			...this.baseOpts,
			...this.sourceState,
			onConflict: this.conflictTarget,
			action: { type: 'doNothing' },
			returning: this.returningColumns,
		});
	}

	/**
	 * Specify columns to return after upsert (DX-026).
	 * Requires adapter support for RETURNING clause.
	 */
	returning<K extends MutationKey<TRow>>(
		columns: readonly K[],
		options?: { readonly matchInput?: false },
	): UpsertBuilder<
		TRow,
		MutationReturningRow<TRow, K>[],
		TSources,
		TInputRow,
		TNames,
		TDb
	>;
	returning<K extends MutationKey<TRow>>(
		columns: readonly K[],
		options: { readonly matchInput?: boolean } | undefined,
	): UpsertBuilder<
		TRow,
		(MutationReturningRow<TRow, K> | null)[],
		TSources,
		TInputRow,
		TNames,
		TDb
	>;
	returning<K extends MutationKey<TRow>>(
		columns: readonly K[],
		options?: { readonly matchInput?: boolean },
	):
		| UpsertBuilder<
				TRow,
				MutationReturningRow<TRow, K>[],
				TSources,
				TInputRow,
				TNames,
				TDb
		  >
		| UpsertBuilder<
				TRow,
				(MutationReturningRow<TRow, K> | null)[],
				TSources,
				TInputRow,
				TNames,
				TDb
		  > {
		return new UpsertBuilder<
			TRow,
			(MutationReturningRow<TRow, K> | null)[],
			TSources,
			TInputRow,
			TNames,
			TDb
		>({
			...this.baseOpts,
			...this.sourceState,
			onConflict: this.conflictTarget,
			action: this.conflictAction,
			returning: columns,
			matchInput: options?.matchInput,
		});
	}

	protected buildIntent(): UpsertIntent | UpsertSelectIntent {
		if (this.batchSource === undefined && this.valuesData.length === 0) {
			throw new InvalidOperationError(
				'upsert',
				'No values provided for upsert',
			);
		}

		if (!this.conflictTarget) {
			throw new InvalidOperationError(
				'upsert',
				'No conflict target specified. Use onConflict() or onConflictConstraint().',
			);
		}

		if (!this.conflictAction) {
			throw new InvalidOperationError(
				'upsert',
				'No conflict action specified. Use doUpdate() or doNothing().',
			);
		}

		if (this.batchSource !== undefined) {
			if (this.matchInput)
				throw new InvalidOperationError(
					'upsert',
					'returning({ matchInput }) needs values() rows',
				);
			const { select, columns, ctes } = issueBatchSource(
				'upsert',
				this.batchSource,
				this.issueBatchRead,
				this.cteChain,
			);
			return {
				type: 'upsert_select',
				table: this.table,
				select,
				columns,
				...(ctes !== undefined && { ctes }),
				onConflict: this.conflictTarget,
				action: this.conflictAction,
				...(this.returningColumns &&
					this.returningColumns.length > 0 && {
						returning: this.returningColumns,
					}),
			};
		}

		const intent: UpsertIntent = {
			type: 'upsert',
			table: this.table,
			values: this.valuesData,
			onConflict: this.conflictTarget,
			action: this.conflictAction,
			...(this.matchInput && { matchInput: true }),
		};

		if (
			this.returningColumns &&
			(this.matchInput || this.returningColumns.length > 0)
		) {
			return { ...intent, returning: this.returningColumns };
		}

		return intent;
	}

	protected compileIntent(
		adapter: Adapter,
		intent: UpsertIntent | UpsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery {
		return compileMutationIntent(adapter, intent, options);
	}
}

// ADR 0011: refused by name as a scalar leaf or a subquery, never planned as a
// body nor bound as a parameter (coerce.ts, toSubqueryExpression).
Object.defineProperty(
	MutationBuilderBase.prototype,
	NON_SUBQUERY_BUILDER_BRAND,
	{ value: true },
);
