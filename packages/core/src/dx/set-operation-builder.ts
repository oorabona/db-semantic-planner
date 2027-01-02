/**
 * @fileoverview SetOperationBuilder — fluent API for UNION / INTERSECT / EXCEPT.
 *
 * Returned by `.union()`, `.unionAll()`, `.intersect()`, `.except()` on QueryBuilder.
 * Stores a SetOperationIntent tree and provides dump() + execute helpers.
 *
 * Architecture note: SQL compilation is delegated to the adapter via
 * `adapter.compileSetOperation()` so that `@dbsp/core` remains DB-agnostic.
 */

import { issueValue } from '@dbsp/types/internal';
import {
	type Adapter,
	type CompiledQuery,
	type Dump,
	type DumpMeta,
	type ExplainRead,
	type ExplainReadOptions,
	executeCompiledQuery,
	explainWith,
} from '../adapter.js';
import type {
	QueryIntent,
	SetOperationIntent,
	SetOperationType,
} from '../intent-ast.js';
import type { ModelIR } from '../model-ir.js';
import { ExecutionError, InvalidOperationError } from './errors.js';
import { hasAfterQueryHooks, hasHooks, type QueryResultType } from './hooks.js';
import { validateLimit } from './limit-validation.js';
import type { GivenQuery } from './query-builder-types.js';
import {
	leftmostOperand,
	type ReadHookRuntime,
	runStatementRead,
} from './read-with-hooks.js';
import { NON_SUBQUERY_BUILDER_BRAND } from './symbols.js';
import type { NullsPosition, SortDirection } from './types.js';

/** One key of a set operation's order: an output column of its first query. */
export interface SetOperationOrderBySpec {
	readonly column: string;
	readonly direction?: SortDirection;
	readonly nulls?: NullsPosition;
}

// ============================================================================
// Public interface
// ============================================================================

/**
 * A query combined with another one. The database aligns the queries by
 * position and names the rows after the first, so the names of the others are
 * free. It requires the same number of columns, with a common type at each
 * position.
 */
export type SetOperand = GivenQuery;

/** A query with the same row type, whatever it reads or filters. */
export type SameRowOperand<TResult> = GivenQuery<TResult>;

/**
 * The rows of queries with different columns keep the names of the first
 * query. A value can come from either query, so its type is `unknown`.
 */
export type CombinedRow<TResult> = { [Key in keyof TResult]: unknown };

/**
 * Fluent builder for set operations (UNION / INTERSECT / EXCEPT).
 *
 * @typeParam TResult - Result row type
 *
 * @example
 * ```typescript
 * const q1 = orm.select('employees').where(eq('active', true));
 * const q2 = orm.select('contractors').where(eq('active', true));
 *
 * // UNION (deduplicates rows)
 * const dump = q1.union(q2).dump();
 *
 * // UNION ALL (keeps duplicates)
 * const rows = await q1.unionAll(q2).all();
 *
 * // Chain: (q1 UNION q2) INTERSECT q3
 * const nested = q1.union(q2).intersect(q3);
 * ```
 */
export interface SetOperationBuilder<TResult = unknown> {
	/** Combine via UNION (deduplicates rows). */
	union(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	union(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/** Combine via UNION ALL (keeps duplicates). */
	unionAll(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	unionAll(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/** Combine via INTERSECT (rows in both). */
	intersect(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	intersect(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/** Combine via INTERSECT ALL (rows in both, with duplicates). */
	intersectAll(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	intersectAll(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/** Combine via EXCEPT (rows in left but not right). */
	except(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	except(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/** Combine via EXCEPT ALL (rows in left but not right, with duplicates). */
	exceptAll(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	exceptAll(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/**
	 * Order the combined rows by output columns of the first query: a column
	 * it selects or an output it aliases. Each call appends keys.
	 *
	 * @example
	 * ```typescript
	 * q1.unionAll(q2).orderBy('path').orderBy('line', 'desc', { nulls: 'last' });
	 * q1.unionAll(q2).orderBy([{ column: 'path' }, { column: 'line', direction: 'desc' }]);
	 * ```
	 */
	orderBy(
		column: string,
		direction?: SortDirection,
		options?: { readonly nulls?: NullsPosition },
	): SetOperationBuilder<TResult>;
	/** Order by several keys, each with its own direction and nulls. */
	orderBy(
		keys: readonly SetOperationOrderBySpec[],
	): SetOperationBuilder<TResult>;

	/** Return at most `count` combined rows. */
	limit(count: number): SetOperationBuilder<TResult>;

	/** Skip the first `count` combined rows. */
	offset(count: number): SetOperationBuilder<TResult>;

	/** Compile to SQL and return a Dump (no execution). Requires adapter. */
	dump(): Dump;

	/**
	 * Ask the database for the plan of the read `.all()` would send. The read
	 * runs only with `analyze: true`.
	 */
	explain(
		options?: ExplainReadOptions & { readonly format?: 'text' },
	): Promise<string>;
	explain(options?: ExplainReadOptions): Promise<unknown>;

	/** Execute and return all rows. Requires adapter. */
	all(): Promise<TResult[]>;

	/** Execute and return first row. Requires adapter. */
	first(): Promise<TResult | undefined>;

	/** The underlying SetOperationIntent (for inspection / testing). */
	readonly intent: SetOperationIntent;
}

// ============================================================================
// Builder context interface
// ============================================================================

/** Minimal interface to extract a QueryIntent from a builder. @internal */
export interface QueryIntentSource {
	buildIntent(): QueryIntent;
	buildRelationalReadIntent?(path: string): QueryIntent;
}

// ============================================================================
// Implementation
// ============================================================================

/** @internal */
export class SetOperationBuilderImpl<TResult = unknown>
	implements SetOperationBuilder<TResult>
{
	readonly intent: SetOperationIntent;
	private readonly model: ModelIR;
	private readonly adapter: Adapter | undefined;
	private readonly schemaName: string | undefined;
	private readonly hooks: ReadHookRuntime | undefined;

	constructor(
		intent: SetOperationIntent,
		model: ModelIR,
		adapter?: Adapter,
		schemaName?: string,
		hooks?: ReadHookRuntime,
	) {
		this.intent = intent;
		this.model = model;
		this.adapter = adapter;
		this.schemaName = schemaName;
		this.hooks = hooks;
		issueValue(this, NON_SUBQUERY_BUILDER_BRAND);
	}

	union(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return this.combine('union', false, other);
	}

	unionAll(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return this.combine('union', true, other);
	}

	intersect(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return this.combine('intersect', false, other);
	}

	intersectAll(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return this.combine('intersect', true, other);
	}

	except(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return this.combine('except', false, other);
	}

	exceptAll(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return this.combine('except', true, other);
	}

	orderBy(
		column: string | readonly SetOperationOrderBySpec[],
		direction?: SortDirection,
		options?: { readonly nulls?: NullsPosition },
	): SetOperationBuilder<TResult> {
		if (typeof column !== 'string' && !Array.isArray(column))
			throw new InvalidOperationError(
				'orderBy',
				'a set operation is ordered by an output column name; column refs and expressions are not accepted',
			);
		if (
			typeof column !== 'string' &&
			(direction !== undefined || options !== undefined)
		)
			throw new InvalidOperationError(
				'orderBy',
				'a list of keys carries its direction and nulls in each entry, not as further arguments',
			);
		const specs: readonly SetOperationOrderBySpec[] =
			typeof column === 'string'
				? [
						{
							column,
							...(direction !== undefined && { direction }),
							...(options?.nulls !== undefined && { nulls: options.nulls }),
						},
					]
				: column;
		if (!Array.isArray(specs) || specs.length === 0)
			throw new InvalidOperationError(
				'orderBy',
				'a set operation is ordered by an output column name, or a non-empty list of { column, direction?, nulls? }',
			);
		// Array.from visits the holes of a sparse list, so they are refused too.
		const keys = Array.from(specs, (spec) => {
			if (typeof spec?.column !== 'string' || spec.column === '')
				throw new InvalidOperationError(
					'orderBy',
					'a set operation is ordered by the name of an output column of its first query',
				);
			return {
				field: spec.column,
				direction: spec.direction === undefined ? 'asc' : spec.direction,
				...(spec.nulls !== undefined && { nulls: spec.nulls }),
			};
		});
		return this.with({
			orderBy: [...(this.intent.orderBy ?? []), ...keys],
		});
	}

	limit(count: number): SetOperationBuilder<TResult> {
		validateLimit(count);
		return this.with({ limit: count });
	}

	offset(count: number): SetOperationBuilder<TResult> {
		if (!Number.isSafeInteger(count) || count < 0)
			throw new InvalidOperationError(
				'offset',
				'offset must be a non-negative safe integer',
			);
		return this.with({ offset: count });
	}

	private with(
		fields: Partial<Pick<SetOperationIntent, 'orderBy' | 'limit' | 'offset'>>,
	): SetOperationBuilder<TResult> {
		return new SetOperationBuilderImpl<TResult>(
			{ ...this.intent, ...fields },
			this.model,
			this.adapter,
			this.schemaName,
			this.hooks,
		);
	}

	private combine(
		op: SetOperationType,
		all: boolean,
		other: SetOperand,
	): SetOperationBuilder<TResult> {
		const rightIntent = readIntent(other as unknown as QueryIntentSource);
		const newIntent: SetOperationIntent = {
			kind: 'setOperation',
			op,
			all,
			left: this.intent,
			right: rightIntent,
		};
		return new SetOperationBuilderImpl<TResult>(
			newIntent,
			this.model,
			this.adapter,
			this.schemaName,
			this.hooks,
		);
	}

	/** Compile, and refuse a statement that leaves out a tail it was asked for. */
	private compile<T>(
		adapter: Adapter,
		intent: SetOperationIntent,
	): CompiledQuery<T> {
		const compiled = adapter.compileSetOperation<T>(intent, this.model);
		const tail = setOperationTail(intent);
		if (tail && !compiled.answers?.includes('setOperationTail'))
			throw new InvalidOperationError(
				tail,
				'ordering, limiting or offsetting a set operation is not supported by this adapter; its compiled statement does not say that it does it',
			);
		return compiled;
	}

	dump(): Dump {
		const adapter = this.requireAdapter();
		const compiled = this.compile(adapter, this.intent);
		// Each builder leaf retains its plan; the set envelope has no combined PlanReport.
		// compiledAt is always included so observability hooks that read
		// dump.meta?.compiledAt receive a consistent shape regardless of query type.
		const meta: DumpMeta = {
			compiledAt: new Date(),
			...(this.schemaName !== undefined ? { schema: this.schemaName } : {}),
		};
		return {
			sql: compiled.sql,
			params: compiled.parameters,
			meta,
		};
	}

	explain(
		options?: ExplainReadOptions & { readonly format?: 'text' },
	): Promise<string>;
	explain(options?: ExplainReadOptions): Promise<unknown>;
	async explain(options?: ExplainReadOptions): Promise<unknown> {
		const explain = explainWith(this.requireAdapter(), options);
		return this.read('all', explain);
	}

	async all(): Promise<TResult[]> {
		return this.read('all');
	}

	async first(): Promise<TResult | undefined> {
		const rows = await this.read('first');
		return rows[0];
	}

	private async read(
		resultType: QueryResultType,
		explain?: ExplainRead,
	): Promise<TResult[]> {
		const adapter = this.requireAdapter();
		const store = this.hooks?.hookStore;
		const limitFirst =
			resultType === 'first' &&
			!(store && hasAfterQueryHooks(store) && hasHooks(store));
		const intent = limitFirst
			? { ...this.intent, limit: Math.min(this.intent.limit ?? 1, 1) }
			: this.intent;
		return runStatementRead<TResult>({
			hooks: this.hooks,
			statement: this.intent,
			rawIntent: leftmostOperand(this.intent),
			resultType,
			schemaName: this.schemaName,
			explain,
			compile: () => this.compile<TResult>(adapter, intent),
			execute: (compiled) =>
				executeCompiledQuery(
					adapter,
					compiled as CompiledQuery<TResult>,
					'set operation all()',
				),
		});
	}

	private requireAdapter(): Adapter {
		if (!this.adapter) {
			throw new ExecutionError({
				operation: 'set operation execution',
				reason: 'Adapter not configured',
				fix: 'Pass an adapter to createOrm({ adapter: yourAdapter })',
			});
		}
		return this.adapter;
	}
}

// ============================================================================
// Factory helper
// ============================================================================

/** The first tail that a set operation or one of its set operands asks for. */
function setOperationTail(
	intent: SetOperationIntent | QueryIntent,
): 'orderBy' | 'limit' | 'offset' | undefined {
	if (!('kind' in intent) || intent.kind !== 'setOperation') return undefined;
	if (intent.orderBy?.length) return 'orderBy';
	if (intent.limit !== undefined) return 'limit';
	if (intent.offset !== undefined) return 'offset';
	return setOperationTail(intent.left) ?? setOperationTail(intent.right);
}

/**
 * Build a SetOperationIntent from two query intent sources.
 * @internal
 */
export function buildSetOperationIntent(
	op: SetOperationType,
	all: boolean,
	left: QueryIntentSource,
	right: QueryIntentSource,
): SetOperationIntent {
	return {
		kind: 'setOperation',
		op,
		all,
		left: readIntent(left),
		right: readIntent(right),
	};
}

function readIntent(source: QueryIntentSource): QueryIntent {
	return (
		source.buildRelationalReadIntent?.('set operation') ?? source.buildIntent()
	);
}

// ADR 0011: refused by name as a scalar leaf or a subquery, never planned as a
// body nor bound as a parameter (coerce.ts, toSubqueryExpression).
Object.defineProperty(
	SetOperationBuilderImpl.prototype,
	NON_SUBQUERY_BUILDER_BRAND,
	{ value: true },
);
