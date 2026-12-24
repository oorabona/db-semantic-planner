import type { RowSource } from './types.js';
/* biome-ignore-all lint/style/noNonNullAssertion: Builder internals use non-null assertions on validated state */

import type { Mutable } from '@dbsp/types/internal';
import {
	cursorSlotsOf,
	issueValue,
	requestCursorRead,
} from '@dbsp/types/internal';
import {
	type Adapter,
	type Dump,
	type ExplainRead,
	type ExplainReadOptions,
	executeCompiledQuery,
	explainWith,
	validateAdapterIdentifier,
} from '../adapter.js';
import {
	copyDefaultFilters,
	getDefaultFilter,
	injectDefaultFilter,
} from '../default-filter-map.js';
import { isDeclaredNamedForeignKeyRelation } from '../foreign-key-name.js';
import {
	type AggregateIntent,
	type ColumnExpressionIntent,
	type ExpressionIntent,
	type IncludeIntent,
	isParamIntent,
	type JoinIntent,
	type OrderByIntent,
	type QueryIntent,
	type SelectAggregateIntent,
	type SelectIntent,
	type WhereIntent,
} from '../intent-ast.js';
import type { ModelIR } from '../model-ir.js';
import type { PlanOptions, PlanReport } from '../planner.js';
import {
	AmbiguousPlanError,
	planInScope,
	validateIncludeStrategy,
} from '../planner.js';
import {
	issuingReadContext,
	registerRelationalReadPlan,
	registerRelationalReadPolicy,
	type SourceClassifier,
} from '../relational-read-plans.js';
import { requireServerBoolean } from '../server-boolean.js';
import type { BatchValuesRef } from './batch-values.js';
import { isBatchValuesRef } from './batch-values.js';
import {
	coerceColumnName,
	coerceReference,
	isReferenceObject,
	isSubqueryLeafBuilder,
	type OrderByLeaf,
	toSubqueryExpression,
} from './coerce.js';
import { isRelationPathColumn } from './column-utils.js';
import type { CompileCacheReport } from './compile-cache.js';
import { readShape } from './compile-cache-key.js';
import { cacheCounters } from './compile-cache-observation.js';
import {
	AmbiguousRelationError,
	ExecutionError,
	InvalidOperationError,
	NotFoundError,
} from './errors.js';
import { buildExistsIntent } from './exists-intent.js';
import type { ExpressionReadOptions } from './expression-read-options.js';
import type { PredicateRef } from './expressions.js';
import {
	and,
	type DistinctField,
	eq,
	inArray,
	isDistinctField,
} from './filters.js';
import {
	type HookStore,
	hasAfterQueryHooks,
	hasHooks,
	normalizeHookError,
	type QueryHookContext,
	type QueryResultType,
	runAfterQueryHooks,
	runAfterQueryObservers,
	runBeforeQueryHooks,
	runOnErrorHooks,
	withReentrancyGuard,
} from './hooks.js';
import { applyHintToIncludeRecursive } from './include-hints.js';
import {
	includeOptionsToIntent,
	isRecursiveIncludeOptions,
	parseDotNotationInclude,
	type RecursiveIncludeConfig,
	validateRecursiveInclude,
} from './include-intent.js';
import { validateLimit } from './limit-validation.js';
import { emitWarning, isolateCompileWarnings } from './logger.js';
import type { WhereFilter } from './object-filter.js';
import * as paginationImpl from './pagination-impl.js';
import type { QueryBuilderContext } from './query-builder-context.js';
import type { DumpMetaInput } from './query-builder-types.js';
import { readCondition } from './read-condition.js';
import { type PreparedRead, runReadWithHooks } from './read-with-hooks.js';
import { relationJoinHops } from './relation-join-path.js';
import { ResultHydrator } from './result-hydrator.js';
import {
	buildSetOperationIntent,
	type QueryIntentSource,
	type SetOperand,
	type SetOperationBuilder,
	SetOperationBuilderImpl,
} from './set-operation-builder.js';
import * as streamImpl from './stream-impl.js';
import {
	isSubqueryExpression,
	SubqueryBuilder,
	type SubqueryExpression,
} from './subquery-builder.js';
import {
	CALLBACK_SCOPE,
	COLUMN_META,
	RAW_SUBQUERY_WHERE,
	SELECT_BUILDER_BRAND,
	TABLE_META,
} from './symbols.js';
import { type ColumnRef, isAliasedColumn, isColumnRef } from './table-ref.js';
import {
	type AggregateOptions,
	type AliasedExprColumn,
	type ColumnSpec,
	type CursorPaginatedResult,
	type CursorPaginateOptions,
	type IncludeOptionsWithRecursive,
	isExpressionSpec,
	type OrderByRecord,
	type OrderBySpec,
	type PaginatedResult,
	type PaginateOptions,
	type ProjectedRow,
	type ProjectionEntry,
	type QueryBuilder,
	type RelationHints,
	type SortDirection,
	type StreamOptions,
} from './types.js';
/**
 * True for a query builder, where a table is expected: `from()` and `join()`
 * refuse it and point to `withCte(name).as(query)`, the one way to name an
 * intermediate result.
 */
export function isQueryBuilderSource(value: unknown): boolean {
	return value instanceof QueryBuilderImpl || value instanceof SubqueryBuilder;
}

/**
 * Internal query builder implementation.
 */

export class QueryBuilderImpl<TResult = unknown>
	implements QueryBuilder<TResult>
{
	/** @internal — read by stream-impl and pagination-impl */
	readonly ctx: QueryBuilderContext;
	/** @internal — read by stream-impl */
	readonly from: string;
	/** @internal — mutated by pagination-impl on clones */
	readonly includes: IncludeIntent[] = [];
	/** @internal — mutated by pagination-impl on clones */
	readonly recursiveIncludes: RecursiveIncludeConfig[] = [];
	private readonly relationHints: RelationHints;
	/** @internal — mutated by pagination-impl on clones */
	selectIntent: SelectIntent | undefined = undefined;
	/** @internal — mutated by pagination-impl on clones */
	whereIntents: WhereIntent[] = [];
	private strictModeOverride: boolean | undefined = undefined;
	/** @internal — mutated by pagination-impl on clones */
	aggregates: AggregateIntent[] = [];
	/** @internal — read by pagination-impl */
	groupByFields: string[] = [];
	/** @internal — read by pagination-impl and cursor helpers */
	orderByIntents: OrderByIntent[] = [];
	/** @internal — mutated by pagination-impl on clones */
	limitValue: number | undefined = undefined;
	/** @internal — mutated by pagination-impl on clones */
	offsetValue: number | undefined = undefined;
	private havingIntents: WhereIntent[] = [];
	private isDistinctQuery = false;
	private distinctOnColumns: string[] = [];
	private skipDefaultFilters = false;
	private lockIntent: import('@dbsp/types').LockIntent | undefined = undefined;
	/** @internal — read by pagination-impl */
	joinIntents: JoinIntent[] = [];
	/** When set, FROM clause is a BatchValues unnest() source, not a table */
	batchValuesSource?: import('@dbsp/types').BatchValuesJoinPayload;

	constructor(
		ctx: QueryBuilderContext,
		from: string,
		relationHints: RelationHints = {},
	) {
		this.ctx = ctx;
		this.from = from;
		this.relationHints = relationHints;
		issueValue(this, SELECT_BUILDER_BRAND);
	}

	include(
		relation: string,
		options?: IncludeOptionsWithRecursive,
	): QueryBuilder<TResult> {
		const capabilities =
			this.ctx.planOptionsOverride?.dialectCapabilities ??
			this.ctx.dialectCapabilities;
		// Runtime callers may still pass an obsolete strategy outside the typed API.
		const validateOptions = (value: unknown): void => {
			if (!value || typeof value !== 'object') return;
			if (
				'strategy' in value &&
				typeof value.strategy === 'string' &&
				value.strategy !== 'flat'
			) {
				validateIncludeStrategy(value.strategy, capabilities);
			}
			if ('include' in value && Array.isArray(value.include)) {
				for (const nested of value.include) validateOptions(nested);
			}
		};
		validateOptions(options);
		const builder = this.clone();

		// Validate recursive includes (DX-017)
		if (isRecursiveIncludeOptions(options)) {
			validateRecursiveInclude(
				this.ctx.model,
				this.from,
				relation,
				options,
				capabilities,
			);
			// DX-017: No longer store separately - let includeOptionsToIntent handle conversion
		}

		// Support dot notation for nested includes: 'posts.comments.author'
		if (relation.includes('.')) {
			builder.includes.push(parseDotNotationInclude(relation, options));
		} else {
			builder.includes.push(includeOptionsToIntent(relation, options));
		}
		return builder;
	}

	// Overload: names, expressions and references → one key per entry
	columns<const T extends readonly ProjectionEntry<TResult>[]>(
		columns: T,
	): QueryBuilder<
		ProjectedRow<RowSource<string, TResult>, T>,
		TResult,
		RowSource<string, TResult>
	>;
	// Implementation — cast to TResult to match the most general overload signature.
	// The overloads above refine the type; the implementation signature is intentionally
	// broad to satisfy every overload (TypeScript requires an assignable
	// implementation signature).
	// biome-ignore lint/suspicious/noExplicitAny: implementation signature accepts erased type — public overloads above guarantee the correct narrowed return type for callers
	columns(columns: readonly unknown[]): QueryBuilder<any> {
		const builder = this.clone();

		// Build columns array (direct ExpressionIntent format - NQL compatible)
		const expressionColumns: ExpressionIntent[] = [];
		let hasExpressions = false;

		for (const col of columns) {
			const entry = columnEntry(col, this.from);
			if (isExpressionSpec(col as ColumnSpec) || entry.kind !== 'column')
				hasExpressions = true;
			expressionColumns.push(entry);
		}

		// Use SelectWithExpressionsIntent if we have any expressions
		if (hasExpressions) {
			builder.selectIntent = {
				type: 'expressions',
				columns: expressionColumns,
			};
		} else {
			// Simple fields only - extract field names
			const fields = expressionColumns.map(
				(c) => (c as ColumnExpressionIntent).column,
			);
			builder.selectIntent = { type: 'fields', fields };
		}

		// Cast is safe: the public overloads above guarantee the correct narrowed type.
		// biome-ignore lint/suspicious/noExplicitAny: implementation signature cast — public overloads above guarantee the correct narrowed type for callers
		return builder as QueryBuilder<any>;
	}

	// The interface types the added column.
	// biome-ignore lint/suspicious/noExplicitAny: the row type is set by the interface
	coalesce(fields: readonly string[], as: string): QueryBuilder<any> {
		const builder = this.clone();

		// Create CoalesceExpressionIntent
		const coalesceIntent: ExpressionIntent = {
			kind: 'coalesce',
			fields: fields as readonly string[],
			as,
		};

		// If we already have a SelectWithExpressionsIntent, add to it
		if (builder.selectIntent?.type === 'expressions') {
			builder.selectIntent = {
				type: 'expressions',
				columns: [...builder.selectIntent.columns, coalesceIntent],
			};
		} else if (builder.selectIntent?.type === 'fields') {
			// Convert fields to expressions and add coalesce
			const fieldExpressions: ExpressionIntent[] =
				builder.selectIntent.fields.map(
					(field) => ({ kind: 'column', column: field }) as ExpressionIntent,
				);
			builder.selectIntent = {
				type: 'expressions',
				columns: [...fieldExpressions, coalesceIntent],
			};
		} else {
			// No select intent yet - start with coalesce only
			// This means SELECT * plus the coalesce column
			builder.selectIntent = {
				type: 'expressions',
				columns: [coalesceIntent],
			};
		}

		// SAFETY: coalesce() adds a computed column to the result type.
		// The runtime value is identical (same QueryBuilderImpl), only the
		// phantom TResult type parameter changes — invariant in QueryBuilder,
		// hence the double cast.
		return builder as unknown as QueryBuilder<TResult>;
	}

	count(
		fieldOrOptions?:
			| AggregateOptions
			| string
			| ColumnRef<string, string, unknown>
			| DistinctField,
		as?: string,
	): QueryBuilder<TResult> {
		const builder = this.clone();

		let field: string | undefined;
		let alias: string | undefined = as;
		let distinct: boolean | undefined;

		if (fieldOrOptions === undefined) {
			// count() - COUNT(*)
		} else if (isDistinctField(fieldOrOptions)) {
			// count(distinct('field'), 'alias') - COUNT(DISTINCT field)
			field = fieldOrOptions.field;
			distinct = true;
		} else if (isPlainOptions(fieldOrOptions)) {
			// count({ field, as }) - AggregateOptions; an absent field is COUNT(*)
			if (Object.hasOwn(fieldOrOptions, 'distinct'))
				throw new InvalidOperationError(
					'count',
					'use distinct(field) for COUNT DISTINCT',
				);
			const options = fieldOrOptions as {
				readonly field?: unknown;
				readonly as?: string;
			};
			if (options.field !== undefined)
				field = coerceColumnName(
					options.field,
					'count',
					'aggregate field',
					this.from,
				);
			alias = options.as ?? as;
		} else {
			// count('field' | ColumnRef, 'alias') - COUNT(field)
			field = coerceColumnName(
				fieldOrOptions,
				'count',
				'aggregate field',
				this.from,
			);
		}

		const agg: AggregateIntent = {
			function: 'count',
			...(field !== undefined && { field }),
			...(alias !== undefined && { as: alias }),
			...(distinct !== undefined && { distinct }),
		};
		builder.aggregates.push(agg);
		return builder;
	}

	sum(
		field: string | ColumnRef<string, string, unknown> | DistinctField,
		as?: string,
	): QueryBuilder<TResult> {
		const builder = this.clone();
		const isDistinct = isDistinctField(field);
		const fieldName = isDistinct
			? field.field
			: coerceColumnName(field, 'sum', 'aggregate field', this.from);
		const agg: AggregateIntent = {
			function: 'sum',
			field: fieldName,
			...(isDistinct && { distinct: true }),
			...(as !== undefined && { as }),
		};
		builder.aggregates.push(agg);
		return builder;
	}

	avg(
		field: string | ColumnRef<string, string, unknown> | DistinctField,
		as?: string,
	): QueryBuilder<TResult> {
		const builder = this.clone();
		const isDistinct = isDistinctField(field);
		const fieldName = isDistinct
			? field.field
			: coerceColumnName(field, 'avg', 'aggregate field', this.from);
		const agg: AggregateIntent = {
			function: 'avg',
			field: fieldName,
			...(isDistinct && { distinct: true }),
			...(as !== undefined && { as }),
		};
		builder.aggregates.push(agg);
		return builder;
	}

	min(
		field: string | ColumnRef<string, string, unknown>,
		as?: string,
	): QueryBuilder<TResult> {
		const builder = this.clone();
		const agg: AggregateIntent = {
			function: 'min',
			field: coerceColumnName(field, 'min', 'aggregate field', this.from),
			...(as !== undefined && { as }),
		};
		builder.aggregates.push(agg);
		return builder;
	}

	max(
		field: string | ColumnRef<string, string, unknown>,
		as?: string,
	): QueryBuilder<TResult> {
		const builder = this.clone();
		const agg: AggregateIntent = {
			function: 'max',
			field: coerceColumnName(field, 'max', 'aggregate field', this.from),
			...(as !== undefined && { as }),
		};
		builder.aggregates.push(agg);
		return builder;
	}

	groupBy(
		fields: readonly (string | ColumnRef<string, string, unknown>)[],
	): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.groupByFields.push(
			...fields.map((f) =>
				coerceColumnName(f, 'groupBy', 'GROUP BY', this.from),
			),
		);
		return builder;
	}

	having(condition: WhereIntent): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.havingIntents.push(condition);
		return builder;
	}

	distinct(): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.isDistinctQuery = true;
		return builder;
	}

	/**
	 * Apply PostgreSQL DISTINCT ON (...) to the query.
	 *
	 * @param columns - One or more column names to deduplicate on
	 * @returns A new QueryBuilder with DISTINCT ON applied
	 *
	 * @example
	 * ```typescript
	 * orm.select('users').distinctOn('department').all();
	 * // SQL: SELECT DISTINCT ON ("department") * FROM "users"
	 *
	 * orm.select('logs').distinctOn('user_id', 'action').all();
	 * // SQL: SELECT DISTINCT ON ("user_id", "action") * FROM "logs"
	 * ```
	 */
	distinctOn(
		...columns: (string | ColumnRef<string, string, unknown>)[]
	): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.distinctOnColumns = columns.map((c) =>
			coerceColumnName(c, 'distinctOn', 'DISTINCT ON'),
		);
		return builder;
	}

	// --------------------------------------------------------------------------
	// Row-level locking (E15)
	// --------------------------------------------------------------------------

	forUpdate(): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.lockIntent = {
			strength: 'forUpdate',
			waitPolicy: builder.lockIntent?.waitPolicy ?? 'block',
		};
		return builder;
	}

	forShare(): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.lockIntent = {
			strength: 'forShare',
			waitPolicy: builder.lockIntent?.waitPolicy ?? 'block',
		};
		return builder;
	}

	forNoKeyUpdate(): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.lockIntent = {
			strength: 'forNoKeyUpdate',
			waitPolicy: builder.lockIntent?.waitPolicy ?? 'block',
		};
		return builder;
	}

	forKeyShare(): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.lockIntent = {
			strength: 'forKeyShare',
			waitPolicy: builder.lockIntent?.waitPolicy ?? 'block',
		};
		return builder;
	}

	lock(
		strength: import('@dbsp/types').LockStrength,
		waitPolicy?: import('@dbsp/types').LockWaitPolicy,
	): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.lockIntent = { strength, waitPolicy: waitPolicy ?? 'block' };
		return builder;
	}

	skipLocked(): QueryBuilder<TResult> {
		if (!this.lockIntent) {
			throw new Error(
				'skipLocked() requires a preceding lock method (forUpdate, forShare, etc.)',
			);
		}
		const builder = this.clone();
		builder.lockIntent = { ...this.lockIntent, waitPolicy: 'skipLocked' };
		return builder;
	}

	noWait(): QueryBuilder<TResult> {
		if (!this.lockIntent) {
			throw new Error(
				'noWait() requires a preceding lock method (forUpdate, forShare, etc.)',
			);
		}
		const builder = this.clone();
		builder.lockIntent = { ...this.lockIntent, waitPolicy: 'noWait' };
		return builder;
	}

	orderBy(
		fieldOrRecordOrSpecs: OrderByLeaf | OrderByRecord | readonly OrderBySpec[],
		direction?: SortDirection,
		options?: { nulls?: import('./types.js').NullsPosition },
	): QueryBuilder<TResult> {
		const builder = this.clone();

		// String form: orderBy('field') or orderBy('field', 'desc') or orderBy('field', 'desc', { nulls: 'last' })
		if (typeof fieldOrRecordOrSpecs === 'string') {
			builder.orderByIntents.push({
				field: fieldOrRecordOrSpecs,
				direction: direction ?? 'asc',
				...(options?.nulls !== undefined ? { nulls: options.nulls } : {}),
			});
			return builder;
		}

		// Array form: orderBy([{ column, direction, nulls }])
		if (Array.isArray(fieldOrRecordOrSpecs)) {
			for (const spec of fieldOrRecordOrSpecs as readonly unknown[]) {
				if (!isPlainOptions(spec) || !Object.hasOwn(spec, 'column'))
					throw new InvalidOperationError(
						'orderBy',
						'an orderBy list element must be { column, direction?, nulls? }; use orderBy(x) for a single column',
					);
				const item = spec as OrderBySpec;
				builder.orderByIntents.push(
					orderingOf(item.column, item.direction ?? 'asc', item.nulls, true),
				);
			}
			return builder;
		}

		// Object form: orderBy({ field1: 'desc', field2: 'asc' })
		if (isPlainOptions(fieldOrRecordOrSpecs)) {
			for (const [field, dir] of Object.entries(
				fieldOrRecordOrSpecs as OrderByRecord,
			)) {
				if (dir !== 'asc' && dir !== 'desc')
					throw new InvalidOperationError(
						'orderBy',
						`direction for '${field}' must be 'asc' or 'desc'`,
					);
				builder.orderByIntents.push({ field, direction: dir });
			}
			return builder;
		}

		// A single leaf (ADR 0011, reference position)
		builder.orderByIntents.push(
			orderingOf(fieldOrRecordOrSpecs, direction ?? 'asc', options?.nulls),
		);
		return builder;
	}

	limit(count: number): QueryBuilder<TResult> {
		validateLimit(count);
		const builder = this.clone();
		builder.limitValue = count;
		return builder;
	}

	offset(count: number): QueryBuilder<TResult> {
		if (!Number.isSafeInteger(count) || count < 0) {
			throw new InvalidOperationError(
				'offset',
				'offset must be a non-negative safe integer',
			);
		}
		const builder = this.clone();
		builder.offsetValue = count;
		return builder;
	}

	where(
		condition:
			| WhereIntent
			| PredicateRef
			| WhereFilter<
					[TResult] extends [never] ? Record<string, unknown> : TResult
			  >,
	): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.whereIntents.push(readCondition(condition));
		return builder;
	}

	join(
		relationOrTableOrBatch: string | BatchValuesRef,
		opts?: {
			type?: 'inner' | 'left';
			on?: WhereIntent;
			as?: string | readonly string[];
		},
	): QueryBuilder<TResult> {
		if (isQueryBuilderSource(relationOrTableOrBatch))
			throw new InvalidOperationError(
				'join',
				'join() takes a relation, a table, a CTE name or a batchValues reference; to join a query, name it with withCte(name).as(orm.select(…)) and join it by name with an on condition',
			);
		const builder = this.clone();
		const type = opts?.type ?? 'inner';
		const alias = opts?.as;

		if (isBatchValuesRef(relationOrTableOrBatch)) {
			const bv = relationOrTableOrBatch;
			if (alias !== undefined && typeof alias !== 'string')
				throw new Error(
					`join('${bv.alias}'): an alias list requires a relation path.`,
				);
			if (!opts?.on) {
				throw new Error(
					'join(batchValuesRef): an `on` condition is required for BatchValues joins',
				);
			}
			// Validate all identifiers that reach SQL as quoted names in the
			// batch range: source alias, column aliases, and the
			// explicit join alias override (opts.as).
			validateAdapterIdentifier(this.ctx.adapter, bv.alias, 'alias');
			for (const col of bv.columns) {
				validateAdapterIdentifier(this.ctx.adapter, col, 'column');
			}
			if (alias !== undefined) {
				validateAdapterIdentifier(this.ctx.adapter, alias, 'alias');
			}
			const joinIntent: JoinIntent = {
				batchValues: {
					data: bv.data,
					columns: bv.columns,
					types: bv.types,
					alias: bv.alias,
					ordinality: bv.ordinality,
				},
				on: opts.on,
				type,
				alias: alias ?? bv.alias,
			};
			builder.joinIntents.push(joinIntent);
		} else if (opts?.on) {
			// FIND-011: Validate string table argument
			validateAdapterIdentifier(
				this.ctx.adapter,
				relationOrTableOrBatch,
				'table',
			);
			if (alias !== undefined && typeof alias !== 'string')
				throw new Error(
					`join('${relationOrTableOrBatch}'): an alias list requires a relation path.`,
				);
			// FIND-008: Validate the as alias when provided
			if (alias !== undefined) {
				validateAdapterIdentifier(this.ctx.adapter, alias, 'alias');
			}
			builder.joinIntents.push({
				table: relationOrTableOrBatch,
				on: opts.on,
				type,
				...(alias !== undefined && { alias }),
			});
		} else {
			// FIND-011/FIND-008: every relation segment and every hop alias is an identifier.
			relationJoinHops(relationOrTableOrBatch, alias);
			builder.joinIntents.push({
				relation: relationOrTableOrBatch,
				type,
				...(alias !== undefined && {
					alias: typeof alias === 'string' ? alias : Object.freeze([...alias]),
				}),
			});
		}
		return builder;
	}

	withStrictMode(strict: boolean): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.strictModeOverride = strict;
		return builder;
	}

	withRelationHint(target: string, relation: string): QueryBuilder<TResult> {
		const builder = this.clone();
		(builder.relationHints as Record<string, string>)[target] = relation;
		return builder;
	}

	withPlanOptions(options: PlanOptions): QueryBuilder<TResult> {
		return this.cloneWithCtxOverride({
			planOptionsOverride: {
				...this.ctx.planOptionsOverride,
				...options,
			},
		});
	}

	/**
	 * Get effective strict mode (override takes precedence over ORM-level).
	 */
	private getEffectiveStrictMode(): boolean {
		return this.strictModeOverride !== undefined
			? this.strictModeOverride
			: this.ctx.strictMode;
	}

	private withDefaultFilterPlanOptions(options: PlanOptions): PlanOptions {
		const sealed = { ...options };
		delete sealed.defaultFilters;
		if (!this.skipDefaultFilters && this.ctx.defaultFilters)
			sealed.defaultFilters = copyDefaultFilters(this.ctx.defaultFilters);
		return sealed;
	}

	plan(localSources: readonly string[] = []): PlanReport {
		return this.planWith(
			localSources.length
				? (name) => (localSources.includes(name) ? 'local' : 'declared')
				: undefined,
			true,
		);
	}

	/**
	 * Plan this builder's query in the scope `classifySource` describes, with
	 * its own plan options, relation hints and default filters. A root that is
	 * query-local there carries no root default filter: the resolver plans a
	 * filter per declared scan, and a local root has none.
	 */
	private planWith(
		classifySource: SourceClassifier | undefined,
		warnOnLock = false,
		builtIntent?: QueryIntent,
	): PlanReport {
		const localRoot =
			!this.batchValuesSource && classifySource?.(this.from) === 'local';
		const intent = builtIntent ?? this.buildIntent(!localRoot);
		if (this.ctx.compilation?.compiler) {
			const counters = cacheCounters();
			if (counters) counters.plans++;
		}

		// E15: Warn when lock is used outside a transaction context
		if (warnOnLock && intent.lock && !this.ctx.inTransaction) {
			emitWarning(
				'[dbsp] Row-level lock (FOR UPDATE/SHARE) used outside a transaction. ' +
					'Locks are only effective within a transaction.',
			);
		}

		// Apply relation hints to includes before planning
		const intentWithHints = this.applyRelationHints(intent);

		// Build plan options: dialectCapabilities + per-query overrides
		const planOptions = this.withDefaultFilterPlanOptions({
			...(this.ctx.dialectCapabilities && {
				dialectCapabilities: this.ctx.dialectCapabilities,
			}),
			// planOptions (global + per-query) take highest precedence
			...this.ctx.planOptionsOverride,
		});

		try {
			return planInScope(intentWithHints, this.ctx.model, planOptions, {
				classifySource,
			});
		} catch (error) {
			if (error instanceof AmbiguousPlanError) {
				return this.handleAmbiguity(error, intentWithHints, planOptions);
			}
			throw error;
		}
	}

	private cacheBypass():
		| Extract<CompileCacheReport, { state: 'bypassed' }>['reason']
		| undefined {
		const compilation = this.ctx.compilation;
		if (compilation?.bypass) return compilation.bypass;
		if (!compilation?.cache) return;
		const hooks = this.ctx.hookStore;
		if (
			hooks &&
			(hooks.beforeQuery.length ||
				hooks.afterQueryObservers.length ||
				hooks.afterQuery.length ||
				hooks.beforeMutation.length ||
				hooks.afterMutationObservers.length ||
				hooks.afterMutation.length ||
				hooks.onError.length)
		)
			return 'hooks';
		if (this.ctx.defaultFilters) return 'defaultFilters';
		if (this.ctx.planOptionsOverride) return 'planOptions';
		if (this.recursiveIncludes.length || this.batchValuesSource)
			return 'construct';
		return undefined;
	}

	private compileAll(adapter: Adapter) {
		const compileOptions = this.compileOptions();

		const compilation = this.ctx.compilation;
		const cache = compilation?.cache;
		const compiler = compilation?.compiler;
		const candidate =
			cache && compiler && !this.cacheBypass() ? this.buildIntent() : undefined;
		const shape =
			candidate &&
			cache &&
			compiler &&
			readShape(
				candidate,
				this.ctx.model,
				this.getEffectiveStrictMode(),
				compiler.scope(compileOptions),
				cache.keyLimit,
			);
		const planRead = (intent: QueryIntent) =>
			this.planWith(undefined, true, intent);
		const compile = (report: PlanReport) =>
			adapter.compile(report, compileOptions);
		if (shape && typeof shape !== 'string' && cache && compiler && candidate) {
			return cache.read(
				shape,
				candidate,
				compiler,
				compileOptions,
				planRead,
				compile,
			);
		}
		const report = candidate ? planRead(candidate) : this.plan();
		return { report, query: compile(report) };
	}

	private compileOptions(): {
		schemaName?: string;
		model: ModelIR;
	} {
		const compileOptions: { schemaName?: string; model: ModelIR } = {
			model: this.ctx.model,
		};
		if (this.ctx.schemaName !== undefined) {
			compileOptions.schemaName = this.ctx.schemaName;
		}
		return compileOptions;
	}

	async all(): Promise<TResult[]> {
		const adapter = this.getConfiguredAdapter();
		if (this.ctx.hookStore && hasHooks(this.ctx.hookStore)) {
			return isolateCompileWarnings(() =>
				this.executeWithHooks(adapter, 'all'),
			);
		}
		const { report: planReport, query: compiled } = isolateCompileWarnings(() =>
			this.compileAll(adapter),
		);
		const mainResults = (await executeCompiledQuery(
			adapter,
			compiled,
			'all()',
		)) as TResult[];
		if (!planReport) return mainResults;

		// Create hydrator for result transformation (AUD-005)
		const hydrator = new ResultHydrator<TResult>(
			this.ctx.model,
			this.from,
			this.ctx.schemaName,
			this.withDefaultFilterPlanOptions({}),
		);

		hydrator.hydrateIncludes(mainResults, planReport, compiled);

		// Process recursive includes if any
		if (this.recursiveIncludes.length > 0) {
			await hydrator.processRecursiveIncludes(
				mainResults,
				this.recursiveIncludes,
				adapter,
			);
		}

		return mainResults;
	}

	async first(): Promise<TResult | undefined> {
		// E17b: Hook-aware path — hooks see resultType='first'
		if (this.ctx.hookStore && hasHooks(this.ctx.hookStore)) {
			const adapter = this.getConfiguredAdapter();
			const rows = await this.executeWithHooks<TResult[]>(adapter, 'first');
			return rows[0];
		}
		const limit = Math.min(this.limitValue ?? 1, 1);
		const builder =
			this.lockIntent !== undefined || this.limitValue === limit
				? this
				: this.limit(limit);
		const rows = await builder.all();
		return rows[0];
	}

	async firstOrThrow(): Promise<TResult> {
		const result = await this.first();
		if (result === undefined) {
			throw new NotFoundError(this.from);
		}
		return result;
	}

	async byId(
		value: string | number | Record<string, unknown>,
	): Promise<TResult | undefined> {
		const condition = this.buildPkCondition(value);
		return this.where(condition).first();
	}

	async byIdOrThrow(
		value: string | number | Record<string, unknown>,
	): Promise<TResult> {
		const result = await this.byId(value);
		if (result === undefined) {
			throw new NotFoundError(
				this.from,
				`No record found with the specified primary key`,
			);
		}
		return result;
	}

	async byIds(values: readonly (string | number)[]): Promise<TResult[]> {
		if (values.length === 0) {
			return [];
		}
		return this.where(inArray(this.getSimplePkColumn(), [...values])).all();
	}

	/**
	 * Get the simple primary key column name for the current table.
	 * Returns the first PK column if composite, falls back to 'id' if undefined.
	 */
	private getSimplePkColumn(): string {
		const table = this.ctx.model.getTable(this.from);
		const pk = table?.primaryKey;
		if (typeof pk === 'string') {
			return pk;
		}
		if (Array.isArray(pk) && pk.length > 0) {
			return pk[0]!;
		}
		return 'id'; // fallback for legacy schemas without explicit PK
	}

	/**
	 * Build a where condition for a primary key lookup.
	 * Supports simple PKs (string | number) and composite PKs (object).
	 */
	private buildPkCondition(
		value: string | number | Record<string, unknown>,
	): WhereIntent {
		if (typeof value === 'string' || typeof value === 'number') {
			// Simple PK - use schema-defined PK column
			return eq(this.getSimplePkColumn(), value);
		}
		// FIND-009: Validate composite PK keys against schema-defined primary key columns
		const table = this.ctx.model.getTable(this.from);
		if (!table) {
			throw new InvalidOperationError('byId', 'Unknown table');
		}
		const rawPk = table.primaryKey ?? [];
		const knownPkCols = new Set(typeof rawPk === 'string' ? [rawPk] : rawPk);
		// Composite PK - validate keys then build AND condition
		const entries = Object.entries(value);
		if (entries.length === 0) {
			throw new Error('Composite primary key cannot be empty');
		}
		if (knownPkCols.size > 0) {
			for (const key of Object.keys(value)) {
				if (!knownPkCols.has(key)) {
					throw new InvalidOperationError(
						'byId',
						`Unknown primary key column: ${key}`,
					);
				}
			}
		}
		if (entries.length === 1) {
			const entry = entries[0];
			if (!entry) {
				throw new Error('Composite primary key entry missing');
			}
			const [field, fieldValue] = entry;
			return eq(field, fieldValue);
		}
		const conditions = entries.map(([field, fieldValue]) =>
			eq(field, fieldValue),
		);
		return and(...conditions);
	}

	dump(meta?: DumpMetaInput): Dump {
		return isolateCompileWarnings(() => this.compileDump(meta));
	}

	private compileDump(meta: DumpMetaInput | undefined): Dump {
		const adapter = this.getConfiguredAdapter();
		const compileOptions = this.compileOptions();
		const compilation = this.ctx.compilation;
		const bypass = this.cacheBypass();
		const cache = compilation?.cache;
		const compiler = compilation?.compiler;
		const intent =
			cache && compiler && !bypass ? this.buildIntent() : undefined;
		let compileCache: CompileCacheReport | undefined = bypass && {
			state: 'bypassed',
			reason: bypass,
		};
		if (intent && cache && compiler) {
			const shape = readShape(
				intent,
				this.ctx.model,
				this.getEffectiveStrictMode(),
				compiler.scope(compileOptions),
				cache.keyLimit,
			);
			compileCache =
				typeof shape === 'string'
					? { state: 'bypassed', reason: shape }
					: cache.report(shape.key);
		}
		const planReport = intent
			? this.planWith(undefined, true, intent)
			: this.plan();

		const compiled = adapter.compile(planReport, compileOptions);

		// Build DumpMeta: adapter-level schema + caller-supplied queryName/correlationId
		const dumpMeta: DumpMetaInput = {
			...(meta?.queryName !== undefined && { queryName: meta.queryName }),
			...(meta?.correlationId !== undefined && {
				correlationId: meta.correlationId,
			}),
		};

		// Use adapter.createDump() to properly capture adapter's schema
		// Then merge with context schema if needed
		const dump = adapter.createDump(planReport, compiled, dumpMeta);

		// If adapter didn't set schema but context has one, add it
		if (dump.meta?.schema === undefined && this.ctx.schemaName !== undefined) {
			return {
				...dump,
				meta: {
					...dump.meta,
					schema: this.ctx.schemaName,
					...(compileCache && { compileCache }),
				},
			};
		}

		return compileCache
			? { ...dump, meta: { ...dump.meta, compileCache } }
			: dump;
	}

	explain(
		options?: ExplainReadOptions & { readonly format?: 'text' },
	): Promise<string>;
	explain(options?: ExplainReadOptions): Promise<unknown>;
	async explain(options?: ExplainReadOptions): Promise<unknown> {
		const adapter = this.getConfiguredAdapter();
		const explain = explainWith(adapter, options);
		return isolateCompileWarnings(() =>
			this.ctx.hookStore && hasHooks(this.ctx.hookStore)
				? this.executeWithHooks(adapter, 'all', explain)
				: explain(this.compileAll(adapter).query),
		);
	}

	async exists(): Promise<boolean> {
		const adapter = this.getConfiguredAdapter();

		// E17b: Hook-aware path for exists()
		if (this.ctx.hookStore && hasHooks(this.ctx.hookStore)) {
			// INV-07: Re-entrancy guard
			return withReentrancyGuard(this.ctx.hookStore, (s) =>
				this.existsWithHooks(adapter, s),
			);
		}

		// Fast path: no hooks
		const existsIntent = this.buildExistsIntent();
		const intentWithHints = this.applyRelationHints(existsIntent);

		const planOptions: PlanOptions = {
			...(this.ctx.dialectCapabilities && {
				dialectCapabilities: this.ctx.dialectCapabilities,
			}),
			...this.ctx.planOptionsOverride,
		};

		const planReport = this.planWithAmbiguityHandling(
			intentWithHints,
			planOptions,
		);

		const compileOptions: {
			schemaName?: string;
			model: ModelIR;
		} = { model: this.ctx.model };
		if (this.ctx.schemaName !== undefined) {
			compileOptions.schemaName = this.ctx.schemaName;
		}

		const compiled = adapter.compile(planReport, compileOptions);
		const rows = await executeCompiledQuery(adapter, compiled, 'exists()');
		return (
			rows.length > 0 &&
			requireServerBoolean(
				(rows[0] as Record<string, unknown>).exists,
				'exists()',
			)
		);
	}

	private async existsWithHooks(
		adapter: Adapter,
		store: HookStore,
	): Promise<boolean> {
		const startTime = Date.now();

		// Build raw intent (without defaultFilters) for hooks
		const rawIntent = this.buildIntent(false);
		const beforeCtx: QueryHookContext = {
			table: rawIntent.from,
			operation: 'select',
			intent: rawIntent,
			resultType: 'exists',
			...(this.ctx.schemaName !== undefined && {
				schemaName: this.ctx.schemaName,
			}),
			...(this.ctx.inTransaction && { inTransaction: true }),
		};

		// Run beforeQuery hooks
		let intent: QueryIntent;
		let afterHookCtx: QueryHookContext;
		try {
			afterHookCtx = await runBeforeQueryHooks(
				store.beforeQuery,
				beforeCtx,
				this.ctx.onHookError,
			);
			intent = afterHookCtx.intent;
		} catch (error) {
			if (store.onError.length > 0) {
				throw await runOnErrorHooks(store.onError, {
					table: this.from,
					operation: 'select',
					error: normalizeHookError(error),
					intent: rawIntent,
					phase: 'beforeQuery',
				});
			}
			throw error;
		}

		// Apply defaultFilters AFTER hooks (INV-01)
		intent = this.applyDefaultFiltersToIntent(intent);

		// Build exists-wrapped intent from the (potentially modified) intent
		const existsIntent = this.buildExistsIntentFromIntent(intent);
		const intentWithHints = this.applyRelationHints(existsIntent);
		const planOptions: PlanOptions = {
			...(this.ctx.dialectCapabilities && {
				dialectCapabilities: this.ctx.dialectCapabilities,
			}),
			...this.ctx.planOptionsOverride,
		};
		const planReport = this.planWithAmbiguityHandling(
			intentWithHints,
			planOptions,
		);
		const compileOptions: { schemaName?: string; model: ModelIR } = {
			model: this.ctx.model,
		};
		if (this.ctx.schemaName !== undefined) {
			compileOptions.schemaName = this.ctx.schemaName;
		}
		const compiled = adapter.compile(planReport, compileOptions);
		const rows = await executeCompiledQuery(adapter, compiled, 'exists()');
		const result =
			rows.length > 0 &&
			requireServerBoolean(
				(rows[0] as Record<string, unknown>).exists,
				'exists()',
			);

		// afterQuery with boolean result
		const afterCtx: QueryHookContext = {
			table: intent.from,
			operation: 'select',
			intent,
			resultType: 'exists',
			sql: compiled.sql,
			parameters: compiled.parameters,
			duration: Date.now() - startTime,
			...(this.ctx.schemaName !== undefined && {
				schemaName: this.ctx.schemaName,
			}),
			...(this.ctx.inTransaction !== undefined && {
				inTransaction: this.ctx.inTransaction,
			}),
			...(afterHookCtx.correlationId !== undefined && {
				correlationId: afterHookCtx.correlationId,
			}),
		};
		try {
			await runAfterQueryObservers(
				store.afterQueryObservers,
				afterCtx,
				result,
				this.ctx.onObserverError,
			);
			return await runAfterQueryHooks(
				store.afterQuery,
				afterCtx,
				result,
				this.ctx.onHookError,
			);
		} catch (error) {
			if (store.onError.length > 0) {
				throw await runOnErrorHooks(store.onError, {
					table: this.from,
					operation: 'select',
					error: normalizeHookError(error),
					intent,
					phase: 'afterQuery',
					sql: compiled.sql,
				});
			}
			throw error;
		}
	}

	existsDump(): Dump {
		const adapter = this.getConfiguredAdapter();
		const existsIntent = this.buildExistsIntent();
		const intentWithHints = this.applyRelationHints(existsIntent);

		const planOptions: PlanOptions = {
			...(this.ctx.dialectCapabilities && {
				dialectCapabilities: this.ctx.dialectCapabilities,
			}),
			...this.ctx.planOptionsOverride,
		};

		const planReport = this.planWithAmbiguityHandling(
			intentWithHints,
			planOptions,
		);

		const compileOptions: {
			schemaName?: string;
			model: ModelIR;
		} = { model: this.ctx.model };
		if (this.ctx.schemaName !== undefined) {
			compileOptions.schemaName = this.ctx.schemaName;
		}

		const compiled = adapter.compile(planReport, compileOptions);
		const dump = adapter.createDump(planReport, compiled);

		if (dump.meta?.schema === undefined && this.ctx.schemaName !== undefined) {
			return {
				...dump,
				meta: {
					...dump.meta,
					schema: this.ctx.schemaName,
				},
			};
		}

		return dump;
	}

	execute(): Promise<TResult[]> {
		return this.all();
	}

	stream(options?: StreamOptions): AsyncIterableIterator<TResult> {
		return streamImpl.stream(this, options);
	}

	/**
	 * Execute the query with offset-based pagination.
	 */
	async paginate(options?: PaginateOptions): Promise<PaginatedResult<TResult>> {
		return paginationImpl.paginate(this, options);
	}

	/**
	 * Execute the query with cursor-based pagination.
	 */
	async cursorPaginate(
		options?: CursorPaginateOptions,
	): Promise<CursorPaginatedResult<TResult>> {
		return paginationImpl.cursorPaginate(this, options);
	}

	/**
	 * Get configured adapter, throwing if not configured.
	 * @throws {ExecutionError} If adapter is not configured
	 * @returns The configured adapter instance
	 */
	/** @internal — called by pagination-impl and stream-impl */
	getConfiguredAdapter(): Adapter {
		if (!this.ctx.adapter) {
			throw new ExecutionError({
				operation: 'query execution',
				reason: 'Adapter not configured',
				fix: 'Pass an adapter to createOrm({ adapter: yourAdapter })',
			});
		}
		return this.ctx.adapter;
	}

	/**
	 * Apply relation hints to includes that don't have explicit `via`.
	 */
	/** @internal — called by stream-impl */
	applyRelationHints(intent: QueryIntent): QueryIntent {
		if (!intent.include || Object.keys(this.relationHints).length === 0) {
			return intent;
		}

		const updatedIncludes = intent.include.map((inc) =>
			applyHintToIncludeRecursive(inc, this.relationHints),
		);

		return {
			...intent,
			include: updatedIncludes,
		};
	}

	/**
	 * Wrap this query as a named scalar subquery for use in `.columns()`. The
	 * subquery keeps this builder's filter policy: its ORM's default filters, or
	 * none after `withoutDefaultFilters()`.
	 *
	 * @param alias - Column alias for the result
	 * @param options - `js`: the type a `bigint` or `numeric` output is returned as
	 *
	 * @example
	 * orm.select('users').columns([
	 *   'id',
	 *   orm.select('posts').where(eq('user_id', outerRef('id'))).count({ as: 'n' }).asExpr('postCount'),
	 * ])
	 */
	asExpr<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): AliasedExprColumn<TAlias> {
		// A select builder always converts: toSubqueryExpression never returns
		// undefined for it.
		return (toSubqueryExpression(this, 'asExpr') as SubqueryExpression).asExpr(
			alias,
			options,
		);
	}

	/** @internal Raw bodies resolve all scans using their issuing builder's policy. */
	buildSubqueryIntent(): QueryIntent {
		return registerRelationalReadPolicy(
			issueValue(this.buildIntent(false), RAW_SUBQUERY_WHERE),
			issuingReadContext(this.ctx.model, this.ctx.schemaName, this.ctx.adapter),
			this.skipDefaultFilters ? undefined : this.ctx.defaultFilters,
		);
	}

	/**
	 * Build the QueryIntent from current state.
	 * Handles exactOptionalPropertyTypes by only including defined properties.
	 */
	/** @internal Used by CteQueryBuilder to access query intent without executing. */
	buildIntent(applyDefaultFilters = true): QueryIntent {
		const intent: Mutable<QueryIntent> = {
			type: 'select',
			from: this.from,
			...(this.batchValuesSource && {
				batchValuesSource: this.batchValuesSource,
			}),
		};

		// String columns() replace the group-by fields beside builder aggregates;
		// an expression projection carries its aggregates itself.
		if (
			this.aggregates.length > 0 &&
			this.selectIntent?.type === 'expressions'
		) {
			throw new InvalidOperationError(
				'aggregate',
				"count(), sum(), avg(), min() and max() combine only with string columns(); with an expression projection from columns() or coalesce(), put the aggregate in columns(), e.g. columns([exprRef('a').as('x'), fn('count', star()).as('n')])",
			);
		}
		if (this.aggregates.length > 0) {
			const aggregateSelect: Mutable<SelectAggregateIntent> = {
				type: 'aggregate',
				aggregates: [...this.aggregates],
			};
			const fields =
				this.selectIntent?.type === 'fields'
					? this.selectIntent.fields
					: this.groupByFields;
			if (fields.length > 0) {
				aggregateSelect.fields = [...fields];
			}
			intent.select = aggregateSelect as SelectAggregateIntent;
		} else if (this.selectIntent !== undefined) {
			intent.select = this.selectIntent;
		}

		// Combine default filter (soft delete) with user-provided where conditions
		const allWhereIntents: WhereIntent[] = [];

		const tableDefaultFilter = applyDefaultFilters
			? this.rootDefaultFilter(intent)
			: undefined;
		if (tableDefaultFilter) allWhereIntents.push(tableDefaultFilter);

		// Add user-provided filters
		allWhereIntents.push(...this.whereIntents);

		// Combine with AND
		if (allWhereIntents.length === 1) {
			const singleWhere = allWhereIntents[0];
			if (singleWhere !== undefined) {
				intent.where = singleWhere;
			}
		} else if (allWhereIntents.length > 1) {
			intent.where = and(...allWhereIntents);
		}

		// Combine multiple having conditions with AND (DX-034)
		if (this.havingIntents.length === 1) {
			const singleHaving = this.havingIntents[0];
			if (singleHaving !== undefined) {
				intent.having = singleHaving;
			}
		} else if (this.havingIntents.length > 1) {
			intent.having = and(...this.havingIntents);
		}

		// Add SELECT DISTINCT flag (DX-034)
		if (this.isDistinctQuery) {
			intent.distinct = true;
		}

		// Add DISTINCT ON columns (PostgreSQL-specific)
		if (this.distinctOnColumns.length > 0) {
			intent.distinctOn = [...this.distinctOnColumns];
		}

		if (this.includes.length > 0) {
			intent.include = this.includes;
		}
		if (this.groupByFields.length > 0) {
			intent.groupBy = [...this.groupByFields];
		}
		if (this.orderByIntents.length > 0) {
			intent.orderBy = [...this.orderByIntents];
		}
		if (this.limitValue !== undefined) {
			intent.limit = this.limitValue;
		}
		if (this.offsetValue !== undefined) {
			intent.offset = this.offsetValue;
		}

		// Lock clause (E15)
		if (this.lockIntent) {
			if (this.groupByFields.length > 0) {
				throw new InvalidOperationError(
					'lock',
					'FOR UPDATE/SHARE is incompatible with GROUP BY',
				);
			}
			intent.lock = this.lockIntent;
		}

		// JOIN clauses (FR-10)
		if (this.joinIntents.length > 0) {
			intent.joins = [...this.joinIntents];
		}

		return intent as QueryIntent;
	}

	private rootDefaultFilter(intent: QueryIntent): WhereIntent | undefined {
		if (
			this.skipDefaultFilters ||
			!this.ctx.defaultFilters ||
			intent.batchValuesSource
		)
			return undefined;
		const filter = getDefaultFilter(this.ctx.defaultFilters, intent.from);
		return filter && injectDefaultFilter(filter);
	}

	/**
	 * Apply defaultFilters to an intent (E17b: applied AFTER hooks for INV-01).
	 * @internal
	 */
	/** @internal — called by stream-impl */
	applyDefaultFiltersToIntent(intent: QueryIntent): QueryIntent {
		const tableDefaultFilter = this.rootDefaultFilter(intent);
		if (!tableDefaultFilter) return intent;

		const existingWhere = intent.where;
		const newWhere = existingWhere
			? and(tableDefaultFilter, existingWhere)
			: tableDefaultFilter;

		return { ...intent, where: newWhere };
	}

	/**
	 * Execute a query with hook interception (E17b).
	 * Flow: buildIntent(raw) → beforeQuery → defaultFilters → plan → execute → hydrate → afterQuery
	 * @internal
	 */
	private async executeWithHooks<R>(
		adapter: Adapter,
		resultType: QueryResultType,
		explain?: ExplainRead,
	): Promise<R> {
		const store = this.ctx.hookStore;
		if (!store) throw new Error('executeWithHooks called without hookStore');
		// INV-07: Re-entrancy guard — prevent infinite loops from hooks issuing queries
		return withReentrancyGuard(store, (s) =>
			this.executeWithHooksInner<R>(adapter, resultType, s, undefined, explain),
		);
	}

	private async executeWithHooksInner<R>(
		adapter: Adapter,
		resultType: QueryResultType,
		store: HookStore,
		page?: paginationImpl.CursorPageRead<TResult>,
		explain?: ExplainRead,
	): Promise<R> {
		// Hooks see the raw intent; default filters apply after them (INV-01).
		return runReadWithHooks<R, TResult>({
			store,
			table: this.from,
			rawIntent: page?.rawIntent ?? this.buildIntent(false),
			resultType,
			schemaName: this.ctx.schemaName,
			inTransaction: this.ctx.inTransaction,
			onHookError: this.ctx.onHookError,
			onObserverError: this.ctx.onObserverError,
			explain,
			prepare: (hookedIntent) =>
				this.prepareRead(
					adapter,
					hookedIntent,
					resultType === 'first' && !hasAfterQueryHooks(store),
					page,
				),
		});
	}

	/** @internal Run a cursor read through the ordinary query hook lifecycle. */
	async executeCursorRead(
		adapter: Adapter,
		page: paginationImpl.CursorPageRead<TResult>,
	): Promise<TResult[]> {
		const store = this.ctx.hookStore;
		return isolateCompileWarnings(async () => {
			if (store && hasHooks(store)) {
				return withReentrancyGuard(store, (s) =>
					this.executeWithHooksInner<TResult[]>(adapter, 'all', s, page),
				);
			}
			const prepared = this.prepareRead(adapter, page.rawIntent, false, page);
			const rows = await prepared.execute();
			await prepared.finish?.(rows);
			return rows;
		});
	}

	private prepareRead(
		adapter: Adapter,
		hookedIntent: QueryIntent,
		capFirst: boolean,
		page: paginationImpl.CursorPageRead<TResult> | undefined,
	): PreparedRead<TResult> {
		const filtered = this.applyDefaultFiltersToIntent(hookedIntent);
		const intent =
			page !== undefined
				? paginationImpl.cursorPageIntent(filtered, page)
				: capFirst && filtered.lock === undefined
					? this.capFirstRead(filtered)
					: filtered;
		const planOptions: PlanOptions = {
			...(this.ctx.dialectCapabilities && {
				dialectCapabilities: this.ctx.dialectCapabilities,
			}),
			...this.ctx.planOptionsOverride,
		};
		const planReport =
			page !== undefined
				? this.planWith(undefined, true, intent)
				: this.planWithAmbiguityHandling(
						this.applyRelationHints(intent),
						planOptions,
					);
		const compileOptions = this.compileOptions();
		if (page !== undefined) {
			requestCursorRead(compileOptions, {
				boundary: page.boundary,
				backward: page.backward,
			});
		}
		const compiled = adapter.compile(planReport, compileOptions);
		const slots = page === undefined ? undefined : cursorSlotsOf(compiled);
		if (page !== undefined && !slots?.length) {
			throw new InvalidOperationError(
				'cursorPaginate',
				'The adapter did not compile the cursor projection',
			);
		}
		return {
			intent,
			compiled,
			sql: compiled.sql,
			parameters: compiled.parameters,
			execute: async () => {
				const rows = (await executeCompiledQuery(
					adapter,
					compiled,
					'all()',
				)) as TResult[];
				if (page !== undefined) page.capture(rows, slots!);
				return rows;
			},
			finish: async (rows) => {
				const hydrator = new ResultHydrator<TResult>(
					this.ctx.model,
					page === undefined ? this.from : intent.from,
					this.ctx.schemaName,
					this.withDefaultFilterPlanOptions({}),
				);
				hydrator.hydrateIncludes(rows, planReport, compiled);
				if (this.recursiveIncludes.length > 0) {
					await hydrator.processRecursiveIncludes(
						rows,
						this.recursiveIncludes,
						adapter,
					);
				}
			},
		};
	}

	private capFirstRead(intent: QueryIntent): QueryIntent {
		const { limit } = intent;
		if (limit === undefined) return { ...intent, limit: 1 };
		const value =
			typeof limit === 'number'
				? limit
				: isParamIntent(limit)
					? limit.value
					: undefined;
		// Preserve opaque values and let the adapter handle invalid limits.
		if (typeof value === 'number' && Number.isSafeInteger(value) && value > 1) {
			return {
				...intent,
				limit: typeof limit === 'number' ? 1 : { kind: 'param', value: 1 },
			};
		}
		return intent;
	}

	/**
	 * Build an existence-check intent from current state.
	 * Strips orderBy (irrelevant once wrapped in EXISTS), sets existsWrap and
	 * limit: 1, and keeps every include unchanged; the compiler decides which
	 * include contributions still need to be emitted (see exists-intent.ts
	 * and shouldEmitInclude() in the pgsql compiler) (#230).
	 */
	private buildExistsIntent(): QueryIntent {
		return buildExistsIntent(this.buildIntent());
	}

	/**
	 * Build exists-wrapped intent from a pre-built intent (E17b: for hook-aware path).
	 * @internal
	 */
	private buildExistsIntentFromIntent(baseIntent: QueryIntent): QueryIntent {
		return buildExistsIntent(baseIntent);
	}

	/**
	 * Handle ambiguity based on strict mode setting.
	 */

	/**
	 * Thin wrapper around the planner that applies the same ambiguity-handling
	 * logic as `plan()` (the builder method).  Used by exists/existsDump paths
	 * which build their own planOptions and therefore cannot call `this.plan()`
	 * directly (which would rebuild the intent from scratch).
	 *
	 * FIND-016: exists() / existsDump() called the raw planner function directly,
	 * bypassing the ambiguity catch that lives in the builder's plan() wrapper.
	 */
	/** @internal — called by stream-impl */
	planWithAmbiguityHandling(
		intent: QueryIntent,
		planOptions: PlanOptions,
	): PlanReport {
		planOptions = this.withDefaultFilterPlanOptions(planOptions);
		try {
			return planInScope(intent, this.ctx.model, planOptions, {});
		} catch (error) {
			if (error instanceof AmbiguousPlanError) {
				return this.handleAmbiguity(error, intent, planOptions);
			}
			throw error;
		}
	}

	private handleAmbiguity(
		error: AmbiguousPlanError,
		intent: QueryIntent,
		basePlanOptions: PlanOptions = {},
	): PlanReport {
		const candidates = this.ctx.model
			.getRelationsFrom(error.sourceTable)
			.filter(
				(relation) =>
					relation.target === error.targetTable &&
					error.options.includes(relation.name),
			);
		if (
			this.getEffectiveStrictMode() ||
			(candidates.length > 1 &&
				candidates.every((relation) =>
					isDeclaredNamedForeignKeyRelation(this.ctx.model, relation),
				))
		) {
			// Strict mode: convert to AmbiguousRelationError and throw
			throw new AmbiguousRelationError(
				error.sourceTable,
				error.targetTable,
				error.options,
			);
		}

		// Lenient mode: deterministic tie-break — sort alphabetically so that
		// schema definition order does not influence which relation is chosen.
		// This ensures stable query results across schema refactoring.
		// FIND-015: picking options[0] without sorting is non-deterministic.
		const sortedOptions = error.options.slice().sort();
		const firstRelation = sortedOptions[0];
		if (!firstRelation) {
			throw error; // Safety: should never happen
		}

		const disambiguateKey = `${error.sourceTable}.${error.targetTable}`;
		const planOptions: PlanOptions = {
			...basePlanOptions,
			disambiguate: {
				...basePlanOptions.disambiguate,
				[disambiguateKey]: firstRelation, // alphabetically-first (see sortedOptions)
			},
		};

		// Re-plan with disambiguation
		const result = planInScope(intent, this.ctx.model, planOptions, {});

		// Add warning about automatic disambiguation.
		// The chosen relation is the alphabetically-first name (deterministic
		// tie-break), not insertion order, so schema refactoring cannot silently
		// change query results.
		const warning = {
			code: 'AMBIGUOUS_RELATION' as const,
			message:
				`Ambiguous relation to '${error.targetTable}' from '${error.sourceTable}' ` +
				`was automatically resolved to '${firstRelation}' (alphabetical tie-break). ` +
				`Available options: ${sortedOptions.join(', ')}.`,
			suggestion: `Use { via: '${firstRelation}' } or another option to make this explicit.`,
		};

		return {
			...result,
			warnings: [...result.warnings, warning],
		};
	}

	/**
	 * Create a shallow clone of this builder.
	 *
	 * The cloned builder owns its own `planOptionsOverride` object reference so
	 * per-builder overrides do not leak across clones; all other ctx fields are
	 * intentionally shared by reference — model / adapter / hookStore are part
	 * of the ORM instance's stable configuration and are treated as read-only
	 * for the lifetime of the builder chain.
	 *
	 * @internal — called by pagination-impl and stream-impl
	 */
	clone(): QueryBuilderImpl<TResult> {
		// Shallow-clone planOptionsOverride so the cloned builder owns its own
		// reference and per-builder overrides do not leak across clones.
		return this.cloneWithCtxOverride(
			this.ctx.planOptionsOverride !== undefined
				? { planOptionsOverride: { ...this.ctx.planOptionsOverride } }
				: {},
		);
	}

	/**
	 * Build a new builder whose ctx merges `ctxOverride` over the source ctx.
	 * Pure merge: callers own the policy of what to spread/clone.
	 *
	 * @internal — used by clone() and withPlanOptions().
	 */
	private cloneWithCtxOverride(
		ctxOverride: Partial<QueryBuilderContext>,
	): QueryBuilderImpl<TResult> {
		const builder = new QueryBuilderImpl<TResult>(
			{ ...this.ctx, ...ctxOverride },
			this.from,
			{
				...this.relationHints,
			},
		);
		// Clone array state
		builder.includes.push(...this.includes);
		builder.recursiveIncludes.push(...this.recursiveIncludes);
		builder.whereIntents.push(...this.whereIntents);
		builder.havingIntents.push(...this.havingIntents);
		builder.aggregates.push(...this.aggregates);
		builder.groupByFields.push(...this.groupByFields);
		builder.orderByIntents.push(...this.orderByIntents);
		// Clone scalar state
		builder.selectIntent = this.selectIntent;
		builder.isDistinctQuery = this.isDistinctQuery;
		builder.distinctOnColumns = [...this.distinctOnColumns];
		builder.skipDefaultFilters = this.skipDefaultFilters;
		builder.strictModeOverride = this.strictModeOverride;
		builder.limitValue = this.limitValue;
		builder.offsetValue = this.offsetValue;
		builder.lockIntent = this.lockIntent;
		builder.joinIntents.push(...this.joinIntents);
		if (this.batchValuesSource) {
			builder.batchValuesSource = this.batchValuesSource;
		}
		return builder;
	}

	/**
	 * Disable default filters (e.g., soft delete) for this query.
	 * Use when you need to query deleted/inactive records.
	 *
	 * @example
	 * ```typescript
	 * // Query all products including soft-deleted ones
	 * const allProducts = await orm
	 *   .select('products')
	 *   .withoutDefaultFilters()
	 *   .all();
	 * ```
	 */
	// --------------------------------------------------------------------------
	// Set operations (UNION / INTERSECT / EXCEPT)
	// --------------------------------------------------------------------------

	/**
	 * @internal — issue this builder's query as a relational body: the intent,
	 * bound to its read policy and to the way to plan it in the scope it is
	 * finally compiled in (a CTE query, a CTE branch, a set-operation leaf).
	 * `bindings` are the query-local names the issuer already knows.
	 */
	buildRelationalReadIntent(
		_path: string,
		bindings: readonly string[] = [],
		localSources: readonly string[] = bindings,
	): QueryIntent {
		const filters = this.withDefaultFilterPlanOptions({}).defaultFilters;
		const context = issuingReadContext(
			this.ctx.model,
			this.ctx.schemaName,
			this.ctx.adapter,
		);
		const planIn = (classifySource: SourceClassifier) =>
			this.planWith(classifySource);
		// A root that names no model table, or a VALUES occurrence, has no plan of
		// its own here: the compile scope that declares it plans it.
		if (
			!this.ctx.model.getTable(this.from) ||
			(this.batchValuesSource !== undefined && localSources.length > 0)
		)
			return registerRelationalReadPolicy(
				this.buildIntent(false),
				context,
				filters,
				planIn,
			);
		return registerRelationalReadPlan(
			this.plan(localSources),
			context,
			filters,
			localSources,
			planIn,
		);
	}

	union(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return new SetOperationBuilderImpl(
			buildSetOperationIntent(
				'union',
				false,
				this,
				other as unknown as QueryIntentSource,
			),
			this.ctx.model,
			this.ctx.adapter,
			this.ctx.schemaName,
			this.ctx,
		);
	}

	unionAll(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return new SetOperationBuilderImpl(
			buildSetOperationIntent(
				'union',
				true,
				this,
				other as unknown as QueryIntentSource,
			),
			this.ctx.model,
			this.ctx.adapter,
			this.ctx.schemaName,
			this.ctx,
		);
	}

	intersect(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return new SetOperationBuilderImpl(
			buildSetOperationIntent(
				'intersect',
				false,
				this,
				other as unknown as QueryIntentSource,
			),
			this.ctx.model,
			this.ctx.adapter,
			this.ctx.schemaName,
			this.ctx,
		);
	}

	intersectAll(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return new SetOperationBuilderImpl(
			buildSetOperationIntent(
				'intersect',
				true,
				this,
				other as unknown as QueryIntentSource,
			),
			this.ctx.model,
			this.ctx.adapter,
			this.ctx.schemaName,
			this.ctx,
		);
	}

	except(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return new SetOperationBuilderImpl(
			buildSetOperationIntent(
				'except',
				false,
				this,
				other as unknown as QueryIntentSource,
			),
			this.ctx.model,
			this.ctx.adapter,
			this.ctx.schemaName,
			this.ctx,
		);
	}

	exceptAll(
		other: SetOperand,
		// biome-ignore lint/suspicious/noExplicitAny: the interface overloads give the row type
	): SetOperationBuilder<any> {
		return new SetOperationBuilderImpl(
			buildSetOperationIntent(
				'except',
				true,
				this,
				other as unknown as QueryIntentSource,
			),
			this.ctx.model,
			this.ctx.adapter,
			this.ctx.schemaName,
			this.ctx,
		);
	}

	withoutDefaultFilters(): QueryBuilder<TResult> {
		const builder = this.clone();
		builder.skipDefaultFilters = true;
		return builder;
	}
}

/**
 * A plain object read by its keys (an `orderBy` record or list element, a
 * `count` options object): prototype `Object.prototype` or `null`, and none
 * of the objects the leaf rule recognises.
 */
function isPlainOptions(value: unknown): value is object {
	if (typeof value !== 'object' || value === null || isReferenceObject(value))
		return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * One ordering for an `orderBy` leaf (ADR 0011, reference position). A string
 * is a field; a `ColumnRef` is a qualified field (a bare one would resolve to
 * a projection alias first); a constant that does not name a column is
 * refused; anything else is an expression ordering.
 */
export function orderingOf(
	leaf: unknown,
	direction: SortDirection,
	nulls: import('./types.js').NullsPosition | undefined,
	inList = false,
): OrderByIntent {
	const nullsPart = nulls !== undefined ? { nulls } : {};
	if (typeof leaf === 'string') return { field: leaf, direction, ...nullsPart };
	if (isColumnRef(leaf))
		return {
			field: coerceColumnName(leaf, 'orderBy', 'ORDER BY'),
			direction,
			...nullsPart,
		};
	const kind =
		leaf instanceof Date
			? 'a Date'
			: typeof leaf === 'boolean'
				? 'a boolean'
				: typeof leaf === 'bigint'
					? 'a bigint'
					: inList && Array.isArray(leaf)
						? 'an array'
						: typeof leaf === 'number' &&
								!(Number.isSafeInteger(leaf) && leaf > 0)
							? `the number ${String(leaf)}`
							: undefined;
	if (kind !== undefined)
		throw new InvalidOperationError(
			'orderBy',
			`${kind} does not name a column or an expression to order by`,
		);
	return {
		expression: coerceReference(leaf, 'orderBy'),
		direction,
		...nullsPart,
	};
}

/**
 * One `columns()` entry as a select column (ADR 0011, reference position):
 * a string or an own-table `ColumnRef` is a field column; any other leaf is
 * an expression column. Constants and a bare `SubqueryExpression` need a
 * name, since unaliased they get a name PostgreSQL chooses (#1075).
 */
export function columnEntry(col: unknown, from: string): ExpressionIntent {
	if (typeof col === 'string') return { kind: 'column', column: col };
	if (isExpressionSpec(col as ColumnSpec))
		return (col as { intent: ExpressionIntent }).intent;
	if (isColumnRef(col)) {
		if (
			!isAliasedColumn(col) &&
			!isRelationPathColumn(col) &&
			(col as { readonly [CALLBACK_SCOPE]?: object })[CALLBACK_SCOPE] ===
				undefined &&
			col[TABLE_META] === from
		)
			return { kind: 'column', column: col[COLUMN_META] };
		const intent = coerceReference(col, 'columns');
		return isAliasedColumn(col)
			? ({ ...intent, as: col._alias } as ExpressionIntent)
			: intent;
	}
	if (isSubqueryExpression(col) || isSubqueryLeafBuilder(col))
		throw new InvalidOperationError(
			'columns',
			'a subquery column needs a name; use .asExpr(alias)',
		);
	if (
		typeof col === 'number' ||
		typeof col === 'boolean' ||
		typeof col === 'bigint' ||
		Array.isArray(col) ||
		col instanceof Date
	)
		throw new InvalidOperationError(
			'columns',
			'a constant column needs a name; use literal(value).as(alias) or param(value).as(alias)',
		);
	return coerceReference(col, 'columns');
}

// ADR 0011: a select query builder passed as a scalar leaf becomes a subquery
// that keeps its filter policy (coerce.ts, toSubqueryExpression).
Object.defineProperty(QueryBuilderImpl.prototype, SELECT_BUILDER_BRAND, {
	value: true,
});
