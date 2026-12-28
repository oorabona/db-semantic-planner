/**
 * Raw CTE builder — WITH RECURSIVE support via explicit base/step query builders (FR-8).
 *
 * Provides a fluent API for building arbitrary WITH RECURSIVE queries from
 * a base (anchor) QueryBuilder and a step (recursive) QueryBuilder.
 *
 * @example
 * ```typescript
 * const chain = orm.recursive('parent_chain', {
 *   base: orm.select('symbols').where(eq('id', rootId)),
 *   step: orm.select('parent_chain'),
 *   maxDepth: 10,
 *   unionAll: true,
 * });
 * const results = await chain.columns(['id', 'name', 'depth']).orderBy('depth').all();
 * ```
 */

import type {
	Adapter,
	CompiledQuery,
	CteQueryIntent,
	ExpressionIntent,
	ModelIR,
	OrderByIntent,
	QueryIntent,
	RawCteIntent,
	SelectWithExpressionsIntent,
	SortDirection,
	WhereIntent,
} from '@dbsp/types';
import { issueValue } from '@dbsp/types/internal';
import { executeCompiledQuery } from '../adapter.js';
import {
	issuingReadContext,
	registerRelationalReadPolicy,
} from '../relational-read-plans.js';
import {
	andWhere,
	requireAdapter as requireAdapterUtil,
} from './builder-utils.js';
import type { OrderByLeaf } from './coerce.js';
import { InvalidOperationError } from './errors.js';
import type { PredicateRef } from './expressions.js';
import {
	columnEntry,
	orderingOf,
	type QueryBuilderImpl,
} from './query-builder.js';
import type { AnyQueryBuilder } from './query-builder-types.js';
import { assertExpressionSupport } from './query-capabilities.js';
import { explicitWhereCondition } from './read-condition.js';
import { readHooksOf, runStatementRead } from './read-with-hooks.js';
import type { DefaultFilters, RefDefinition } from './schema.js';
import { NON_SUBQUERY_BUILDER_BRAND } from './symbols.js';
import { type ColumnRef, isColumnRef } from './table-ref.js';
import type { ColumnSpec } from './types.js';

/**
 * Options for `orm.recursive()`.
 */
export interface RecursiveOptions {
	/** Base (anchor) query — produces the starting rows. */
	readonly base: AnyQueryBuilder;
	/** Recursive step query — references the CTE name as its FROM table. */
	readonly step: AnyQueryBuilder;
	/** Maximum recursion depth (guards against infinite loops). */
	readonly maxDepth?: number;
	/**
	 * Column name in the step query that tracks depth (used with maxDepth).
	 * When set, injects WHERE <depthColumn> < maxDepth into the step during compilation.
	 * @default 'depth'
	 */
	readonly depthColumn?: string;
	/** When true (default), use UNION ALL. When false, use UNION (deduplicates). */
	readonly unionAll?: boolean;
}

/**
 * Result of compiling a recursive CTE query.
 */
export interface RecursiveDump {
	readonly sql: string;
	readonly params: readonly unknown[];
	readonly intent: CteQueryIntent;
}

/**
 * Fluent builder for constructing and executing a WITH RECURSIVE query.
 *
 * Obtain via `orm.recursive(name, options)`.
 */
export class RawCteQueryBuilder<TResult = unknown> {
	private readonly cteName: string;
	private readonly rawCteIntent: RawCteIntent;
	private readonly adapter: Adapter | undefined;
	private readonly schemaName: string | undefined;
	private readonly model: ModelIR | undefined;
	/** The issuing ORM's filters in force; undefined after `withoutDefaultFilters()`. */
	private readonly defaultFilters: DefaultFilters | undefined;

	private outerSelect: SelectWithExpressionsIntent | undefined;
	private outerWhere: WhereIntent | undefined;
	private outerDistinct = false;
	private outerDistinctOn: string[] = [];
	private readonly outerGroupBy: string[] = [];
	private outerOrderBy: OrderByIntent[] | undefined;
	private outerLimit: number | undefined;
	private outerOffset: number | undefined;

	constructor(
		cteName: string,
		rawCteIntent: RawCteIntent,
		adapter?: Adapter,
		schemaName?: string,
		model?: ModelIR,
		defaultFilters?: DefaultFilters,
	) {
		this.cteName = cteName;
		this.rawCteIntent = rawCteIntent;
		this.adapter = adapter;
		this.schemaName = schemaName;
		this.model = model;
		this.defaultFilters = defaultFilters;
		issueValue(this, NON_SUBQUERY_BUILDER_BRAND);
	}

	/**
	 * Select columns from the CTE result (ADR 0011 reference leaves): a column
	 * name, an expression named with `.as(alias)`, or a schema `ref()`. A
	 * `ColumnRef` and `null` are refused. A subquery built by an ORM keeps its own
	 * filter policy; any other subquery reads under this query's default filters.
	 */
	columns(
		cols: readonly (
			| ColumnSpec
			| ColumnRef<string, string, unknown>
			| RefDefinition
		)[],
	): this {
		this.outerSelect = {
			type: 'expressions',
			columns: cols.map((column) => this.outerColumn(column)),
		};
		return this;
	}

	/**
	 * One outer `columns()` entry, under `QueryBuilder.columns`'s leaf rule
	 * (ADR 0011). A `ColumnRef` names a model table, never the CTE.
	 */
	private outerColumn(column: unknown): ExpressionIntent {
		this.refuseColumnRef(column, 'columns');
		return columnEntry(column, this.cteName);
	}

	private refuseColumnRef(
		leaf: unknown,
		helper: string,
		recommendation = 'a column name or an expression',
	): void {
		if (typeof leaf === 'object' && leaf !== null && isColumnRef(leaf))
			throw new InvalidOperationError(
				helper,
				`a ColumnRef names a model table; the recursive query reads only '${this.cteName}', so use ${recommendation}`,
			);
	}

	private outerKey(leaf: unknown, helper: 'distinctOn' | 'groupBy'): string {
		this.refuseColumnRef(leaf, helper, 'a column name');
		if (typeof leaf !== 'string' || leaf.length === 0) {
			throw new InvalidOperationError(
				helper,
				'use a column name from the recursive CTE',
			);
		}
		return leaf;
	}

	/**
	 * Filter the outer query result. Successive calls are combined with AND.
	 */
	where(condition: WhereIntent | PredicateRef): this {
		this.outerWhere = andWhere(
			this.outerWhere,
			explicitWhereCondition(condition, 'recursive where'),
		);
		return this;
	}

	/** Deduplicate the projected rows of the outer query. */
	distinct(): this {
		this.outerDistinct = true;
		return this;
	}

	/** Keep one outer row per key. A non-empty list takes precedence over DISTINCT. */
	distinctOn(...columns: string[]): this {
		this.outerDistinctOn = columns.map((column) =>
			this.outerKey(column, 'distinctOn'),
		);
		return this;
	}

	/** Append columns of the CTE to the outer GROUP BY. */
	groupBy(columns: readonly string[]): this {
		if (!Array.isArray(columns)) {
			throw new InvalidOperationError(
				'groupBy',
				'use an array of column names',
			);
		}
		// Validate by index so a hole is refused before any key is appended.
		const keys: string[] = [];
		for (let index = 0; index < columns.length; index += 1) {
			const key = this.outerKey(
				Object.hasOwn(columns, index) ? columns[index] : undefined,
				'groupBy',
			);
			keys.push(key);
		}
		for (const key of keys) this.outerGroupBy.push(key);
		return this;
	}

	/**
	 * Order the outer query result by a column name, an expression or an
	 * output-column position. A `ColumnRef` and `null` are refused. A subquery
	 * built by an ORM keeps its own filter policy; any other subquery reads under
	 * this query's default filters.
	 */
	orderBy(column: OrderByLeaf, direction: SortDirection = 'asc'): this {
		this.refuseColumnRef(column, 'orderBy');
		const clause: OrderByIntent = orderingOf(column, direction, undefined);
		this.outerOrderBy = [...(this.outerOrderBy ?? []), clause];
		return this;
	}

	/**
	 * Limit the number of rows returned.
	 */
	limit(n: number): this {
		this.outerLimit = n;
		return this;
	}

	/**
	 * Skip the first N rows.
	 */
	offset(n: number): this {
		this.outerOffset = n;
		return this;
	}

	/**
	 * Build the CteQueryIntent AST. The outer query carries this builder's
	 * default filters as its read policy: every declared table a subquery of
	 * it scans is filtered, and the CTE itself is not. A builder issued by an
	 * ORM keeps its own policy.
	 */
	buildIntent(): CteQueryIntent {
		const outerIntent: QueryIntent = {
			type: 'select',
			from: this.cteName,
			...(this.outerSelect !== undefined && { select: this.outerSelect }),
			...(this.outerWhere !== undefined && { where: this.outerWhere }),
			...(this.outerDistinct && { distinct: true }),
			...(this.outerDistinctOn.length > 0 && {
				distinctOn: [...this.outerDistinctOn],
			}),
			...(this.outerGroupBy.length > 0 && { groupBy: [...this.outerGroupBy] }),
			...(this.outerOrderBy !== undefined && { orderBy: this.outerOrderBy }),
			...(this.outerLimit !== undefined && { limit: this.outerLimit }),
			...(this.outerOffset !== undefined && { offset: this.outerOffset }),
		};
		// Without a model there is no policy to register: the intent then takes
		// the filters of the compile options.
		if (this.model !== undefined)
			registerRelationalReadPolicy(
				outerIntent,
				issuingReadContext(this.model, this.schemaName, this.adapter),
				this.defaultFilters,
			);

		return {
			kind: 'cteQuery',
			ctes: [this.rawCteIntent],
			query: outerIntent,
		};
	}

	private requireAdapter(): Adapter {
		return requireAdapterUtil(this.adapter, 'recursive');
	}

	/**
	 * Compile to SQL and return an observability dump.
	 */
	dump(): RecursiveDump {
		const adapter = this.requireAdapter();
		const intent = this.buildIntent();
		const compileOptions =
			this.schemaName !== undefined || this.model !== undefined
				? {
						...(this.schemaName !== undefined && {
							schemaName: this.schemaName,
						}),
						...(this.model !== undefined && { model: this.model }),
					}
				: undefined;
		assertExpressionSupport(adapter, intent, true);
		const compiled: CompiledQuery = adapter.compileCteQuery(
			intent,
			compileOptions,
		);
		return {
			sql: compiled.sql,
			params: compiled.parameters,
			intent,
		};
	}

	/**
	 * Execute the recursive CTE query and return all matching rows.
	 */
	async all(): Promise<TResult[]> {
		const adapter = this.requireAdapter();
		const intent = this.buildIntent();
		const compileOptions =
			this.schemaName !== undefined || this.model !== undefined
				? {
						...(this.schemaName !== undefined && {
							schemaName: this.schemaName,
						}),
						...(this.model !== undefined && { model: this.model }),
					}
				: undefined;
		return runStatementRead<TResult>({
			hooks: readHooksOf(this),
			statement: intent,
			rawIntent: intent.query,
			resultType: 'all',
			schemaName: this.schemaName,
			compile: () => {
				assertExpressionSupport(adapter, intent, true);
				return adapter.compileCteQuery<TResult>(intent, compileOptions);
			},
			execute: (compiled) =>
				executeCompiledQuery(
					adapter,
					compiled as CompiledQuery<TResult>,
					'recursive().all()',
				),
		});
	}

	/**
	 * Alias for `all()`.
	 */
	execute(): Promise<TResult[]> {
		return this.all();
	}
}

/**
 * Create a RawCteQueryBuilder from named builder instances. The outer query
 * reads under `defaultFilters`; without them it reads unfiltered, as after
 * `withoutDefaultFilters()`. `orm.recursive()` passes the ORM's filters.
 */
export function createRawCteBuilder<TResult = unknown>(
	cteName: string,
	options: RecursiveOptions,
	adapter?: Adapter,
	schemaName?: string,
	model?: ModelIR,
	defaultFilters?: DefaultFilters,
): RawCteQueryBuilder<TResult> {
	const baseIntent = (
		options.base as unknown as QueryBuilderImpl<unknown>
	).buildRelationalReadIntent('raw CTE');
	const stepIntent = (
		options.step as unknown as QueryBuilderImpl<unknown>
	).buildRelationalReadIntent('raw CTE');

	const rawCteIntent: RawCteIntent = {
		kind: 'rawCte',
		name: cteName,
		base: baseIntent,
		step: stepIntent,
		unionAll: options.unionAll ?? true,
		...(options.maxDepth !== undefined && { maxDepth: options.maxDepth }),
		...(options.depthColumn !== undefined && {
			depthColumn: options.depthColumn,
		}),
	};

	return new RawCteQueryBuilder<TResult>(
		cteName,
		rawCteIntent,
		adapter,
		schemaName,
		model,
		defaultFilters,
	);
}

// ADR 0011: refused by name as a scalar leaf or a subquery, never planned as a
// body nor bound as a parameter (coerce.ts, toSubqueryExpression).
Object.defineProperty(
	RawCteQueryBuilder.prototype,
	NON_SUBQUERY_BUILDER_BRAND,
	{ value: true },
);
