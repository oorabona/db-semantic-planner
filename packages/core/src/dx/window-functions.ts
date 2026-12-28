import { EXPRESSION_BRAND } from '@dbsp/types';
import { brandIssuedValue } from '@dbsp/types/internal';
import type { LeafBare, LeafQualified, Uses } from './column-names.js';
/**
 * @module window-functions
 * Fluent builders for SQL window functions (ROW_NUMBER, RANK, SUM OVER, etc.).
 *
 * Extracted from filters.ts for SRP (Audit #19).
 *
 * @example
 * ```typescript
 * import { rowNumber, wSum, rank } from '@dbsp/core';
 *
 * // Ranking
 * rowNumber().orderBy('created_at', 'desc').as('rn')
 *
 * // Running total with partition
 * wSum('amount').partitionBy('user_id').orderBy('date').as('running_total')
 * ```
 */

import type { Mutable } from '@dbsp/types/internal';
import type {
	AggregateWindowIntent,
	OffsetWindowIntent,
	RankingWindowIntent,
	WindowIntent,
} from '../intent-ast.js';
import { coerceColumnName } from './coerce.js';
import {
	type ExpressionReadOptions,
	outputNameFields,
} from './expression-read-options.js';
import type { ColumnRef } from './table-ref.js';
import type { AliasedExprColumn } from './types.js';

// ============================================================================
// Internal Helpers
// ============================================================================

// ============================================================================
// WindowBuilder
// ============================================================================

/**
 * Internal state for WindowBuilder.
 * Distinguishes between ranking (no field), aggregate (requires field), and offset (requires field).
 */
type WindowFunctionKind =
	| { type: 'ranking'; fn: 'row_number' | 'rank' | 'dense_rank' }
	| {
			type: 'aggregate';
			fn: 'sum' | 'avg' | 'count' | 'min' | 'max';
			field?: string;
	  }
	| { type: 'offset'; fn: 'lag' | 'lead'; field: string };

class WindowBuilderClass<C extends string = never, Q = never> {
	private constructor(
		private readonly fnKind: WindowFunctionKind,
		private readonly partitions: readonly string[] = [],
		private readonly orders: readonly {
			field: string;
			direction: 'asc' | 'desc';
		}[] = [],
	) {}

	/**
	 * Create a ranking window builder (row_number, rank, dense_rank)
	 * @internal Use factory functions instead: rowNumber(), rank(), denseRank()
	 */
	static ranking(fn: 'row_number' | 'rank' | 'dense_rank'): WindowBuilder {
		return new WindowBuilderClass({ type: 'ranking', fn });
	}

	/**
	 * Create an aggregate window builder (sum, avg, count, min, max)
	 * @internal Use factory functions instead: sum(field), avg(field), etc.
	 */
	static aggregate(
		fn: 'sum' | 'avg' | 'count' | 'min' | 'max',
		field?: string,
	): WindowBuilder {
		return new WindowBuilderClass({
			type: 'aggregate',
			fn,
			...(field !== undefined ? { field } : {}),
		});
	}

	/**
	 * Create an offset window builder (lag, lead)
	 * @internal Use factory functions instead: lag(field), lead(field)
	 */
	static offset(fn: 'lag' | 'lead', field: string): WindowBuilder {
		return new WindowBuilderClass({ type: 'offset', fn, field });
	}

	/**
	 * Add partition field(s) to the OVER clause.
	 * Multiple calls APPEND fields (not replace).
	 * Supports both string field names and ColumnRef (DX-040).
	 *
	 * @example
	 * sum('amount').partitionBy('user_id').partitionBy('category')
	 * // → PARTITION BY "user_id", "category"
	 *
	 * @example DX-040 with ColumnRef
	 * rank().partitionBy(users.dept).orderBy(users.salary, 'desc')
	 */
	partitionBy<
		const F extends readonly (string | ColumnRef<string, string, unknown>)[],
	>(
		...fields: F
	): WindowBuilder<C | LeafBare<F[number]>, Q | LeafQualified<F[number]>> {
		const fieldNames = fields.map((f) =>
			coerceColumnName(f, 'partitionBy', 'window partition'),
		);
		return new WindowBuilderClass(
			this.fnKind,
			[...this.partitions, ...fieldNames],
			this.orders,
		);
	}

	/**
	 * Add order field to the OVER clause.
	 * Multiple calls APPEND fields (not replace).
	 * Supports both string field names and ColumnRef (DX-040).
	 *
	 * @param field - Column name or ColumnRef to order by
	 * @param direction - Sort direction: 'asc' (default) or 'desc'
	 *
	 * @example
	 * rowNumber().orderBy('created_at').orderBy('id', 'desc')
	 * // → ORDER BY "created_at" ASC, "id" DESC
	 *
	 * @example DX-040 with ColumnRef
	 * rank().partitionBy(users.dept).orderBy(users.salary, 'desc')
	 */
	orderBy<const F extends string | ColumnRef<string, string, unknown>>(
		field: F,
		direction: 'asc' | 'desc' = 'asc',
	): WindowBuilder<C | LeafBare<F>, Q | LeafQualified<F>> {
		const fieldName = coerceColumnName(field, 'orderBy', 'window order');
		return new WindowBuilderClass(this.fnKind, this.partitions, [
			...this.orders,
			{ field: fieldName, direction },
		]);
	}

	/**
	 * Finalize the window expression with an alias.
	 * Returns ExpressionSpec for use in columns().
	 *
	 * @param alias - Required alias for the result column
	 * @param options - `js`: the type a `bigint` or `numeric` output is returned as
	 *
	 * @example
	 * columns(['id', rowNumber().orderBy('date').as('rn')])
	 */
	as<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): AliasedExprColumn<TAlias> & Uses<NoInfer<C>, NoInfer<Q>> {
		const { js } = outputNameFields('as', alias, options);
		return brandIssuedValue(
			{
				intent: {
					...this.toWindowIntent(alias),
					...(js !== undefined && { js }),
				},
			},
			EXPRESSION_BRAND,
			true as const,
		) as unknown as AliasedExprColumn<TAlias> & Uses<C, Q>;
	}

	/**
	 * Convert builder state to WindowIntent — produces the correct discriminated branch.
	 * - ranking → RankingWindowIntent (no field)
	 * - aggregate → AggregateWindowIntent (field required; COUNT uses '*' when omitted)
	 * - offset → OffsetWindowIntent (field required)
	 */
	private toWindowIntent(alias: string): WindowIntent {
		const over: Mutable<RankingWindowIntent['over']> = {};
		if (this.partitions.length > 0) {
			over.partitionBy = this.partitions;
		}
		if (this.orders.length > 0) {
			over.orderBy = this.orders;
		}

		if (this.fnKind.type === 'ranking') {
			return {
				kind: 'window',
				function: this.fnKind.fn,
				alias,
				over,
			} satisfies RankingWindowIntent;
		}

		if (this.fnKind.type === 'offset') {
			return {
				kind: 'window',
				function: this.fnKind.fn,
				field: this.fnKind.field,
				alias,
				over,
			} satisfies OffsetWindowIntent;
		}

		// aggregate — COUNT(*) omits field (undefined); sum/avg/min/max always have a field
		const { field } = this.fnKind;
		return {
			kind: 'window',
			function: this.fnKind.fn,
			...(field !== undefined && { field }),
			alias,
			over,
		} satisfies AggregateWindowIntent;
	}
}

/**
 * Fluent builder for window functions.
 *
 * Create via factory functions: rowNumber(), rank(), sum(field), etc.
 * Chain with .partitionBy(), .orderBy(), then finalize with .as(alias).
 *
 * @example
 * ```typescript
 * // Ranking
 * rowNumber().orderBy('created_at', 'desc').as('rn')
 *
 * // Aggregate with partition
 * sum('amount').partitionBy('user_id').orderBy('date').as('running_total')
 *
 * // Multiple partition/order fields (chaining appends)
 * rank().partitionBy('dept').partitionBy('team').orderBy('salary', 'desc').as('rank')
 * ```
 */
export interface WindowBuilder<C extends string = never, Q = never>
	extends WindowBuilderClass<C, Q> {}

// ============================================================================
// Window Function Factory Functions
// ============================================================================

/**
 * ROW_NUMBER window function: sequential row number within partition
 *
 * @example
 * rowNumber().orderBy('created_at', 'desc').as('rn')
 * // → ROW_NUMBER() OVER (ORDER BY "created_at" DESC) AS "rn"
 */
export function rowNumber(): WindowBuilder {
	return WindowBuilderClass.ranking('row_number');
}

/**
 * RANK window function: rank with gaps for ties
 *
 * @example
 * rank().partitionBy('category').orderBy('price').as('price_rank')
 * // → RANK() OVER (PARTITION BY "category" ORDER BY "price" ASC) AS "price_rank"
 */
export function rank(): WindowBuilder {
	return WindowBuilderClass.ranking('rank');
}

/**
 * DENSE_RANK window function: rank without gaps
 *
 * @example
 * denseRank().partitionBy('dept').orderBy('salary', 'desc').as('salary_rank')
 * // → DENSE_RANK() OVER (PARTITION BY "dept" ORDER BY "salary" DESC) AS "salary_rank"
 */
export function denseRank(): WindowBuilder {
	return WindowBuilderClass.ranking('dense_rank');
}

/**
 * SUM window function: running/cumulative sum
 *
 * @param field - Field to sum
 *
 * @example
 * wSum('amount').partitionBy('user_id').orderBy('date').as('running_total')
 * // → SUM("amount") OVER (PARTITION BY "user_id" ORDER BY "date" ASC) AS "running_total"
 */
export function wSum<
	const F extends string | ColumnRef<string, string, unknown> = ColumnRef<
		string,
		string,
		unknown
	>,
>(field: F): WindowBuilder<LeafBare<F>, LeafQualified<F>> {
	return WindowBuilderClass.aggregate(
		'sum',
		coerceColumnName(field, 'wSum', 'window field'),
	);
}

/**
 * AVG window function: running/cumulative average
 *
 * @param field - Field to average
 *
 * @example
 * wAvg('price').partitionBy('category').as('avg_price')
 * // → AVG("price") OVER (PARTITION BY "category") AS "avg_price"
 */
export function wAvg<
	const F extends string | ColumnRef<string, string, unknown> = ColumnRef<
		string,
		string,
		unknown
	>,
>(field: F): WindowBuilder<LeafBare<F>, LeafQualified<F>> {
	return WindowBuilderClass.aggregate(
		'avg',
		coerceColumnName(field, 'wAvg', 'window field'),
	);
}

/**
 * COUNT window function: count within partition.
 * When called with no argument, produces COUNT(*) OVER (...).
 *
 * @param field - Optional field to count. Omit for COUNT(*).
 *
 * @example COUNT(*) OVER()
 * wCount().over({ partitionBy: ['project_id'] }).as('total')
 * // → COUNT(*) OVER (PARTITION BY "project_id") AS "total"
 *
 * @example COUNT(field) OVER()
 * wCount('id').partitionBy('category').as('items_in_category')
 * // → COUNT("id") OVER (PARTITION BY "category") AS "items_in_category"
 */
export function wCount<
	const F extends string | ColumnRef<string, string, unknown> = ColumnRef<
		string,
		string,
		unknown
	>,
>(field?: F): WindowBuilder<LeafBare<F>, LeafQualified<F>> {
	return WindowBuilderClass.aggregate(
		'count',
		field === undefined
			? undefined
			: coerceColumnName(field, 'wCount', 'window field'),
	);
}

/**
 * MIN window function: minimum value within partition
 *
 * @param field - Field to find minimum of
 *
 * @example
 * wMin('price').partitionBy('category').as('min_price')
 * // → MIN("price") OVER (PARTITION BY "category") AS "min_price"
 */
export function wMin<
	const F extends string | ColumnRef<string, string, unknown> = ColumnRef<
		string,
		string,
		unknown
	>,
>(field: F): WindowBuilder<LeafBare<F>, LeafQualified<F>> {
	return WindowBuilderClass.aggregate(
		'min',
		coerceColumnName(field, 'wMin', 'window field'),
	);
}

/**
 * MAX window function: maximum value within partition
 *
 * @param field - Field to find maximum of
 *
 * @example
 * wMax('price').partitionBy('category').as('max_price')
 * // → MAX("price") OVER (PARTITION BY "category") AS "max_price"
 */
export function wMax<
	const F extends string | ColumnRef<string, string, unknown> = ColumnRef<
		string,
		string,
		unknown
	>,
>(field: F): WindowBuilder<LeafBare<F>, LeafQualified<F>> {
	return WindowBuilderClass.aggregate(
		'max',
		coerceColumnName(field, 'wMax', 'window field'),
	);
}

/**
 * LAG window function: access previous row value
 *
 * @param field - Field to access from previous row
 *
 * @example
 * lag('amount').orderBy('date').as('prev_amount')
 * // → LAG("amount") OVER (ORDER BY "date" ASC) AS "prev_amount"
 */
export function lag<
	const F extends string | ColumnRef<string, string, unknown> = ColumnRef<
		string,
		string,
		unknown
	>,
>(field: F): WindowBuilder<LeafBare<F>, LeafQualified<F>> {
	return WindowBuilderClass.offset(
		'lag',
		coerceColumnName(field, 'lag', 'window field'),
	);
}

/**
 * LEAD window function: access next row value
 *
 * @param field - Field to access from next row
 *
 * @example
 * lead('amount').orderBy('date').as('next_amount')
 * // → LEAD("amount") OVER (ORDER BY "date" ASC) AS "next_amount"
 */
export function lead<
	const F extends string | ColumnRef<string, string, unknown> = ColumnRef<
		string,
		string,
		unknown
	>,
>(field: F): WindowBuilder<LeafBare<F>, LeafQualified<F>> {
	return WindowBuilderClass.offset(
		'lead',
		coerceColumnName(field, 'lead', 'window field'),
	);
}
