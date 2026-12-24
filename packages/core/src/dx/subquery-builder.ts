import { EXPRESSION_BRAND } from '@dbsp/types';
import {
	brandIssuedValue,
	issueValue,
	OUTER_REF_BRAND,
	SUBQUERY_EXPRESSION_BRAND,
} from '@dbsp/types/internal';
import type {
	// biome-ignore lint/correctness/noUnusedImports: the key of a declared field, which the rule does not see
	BODY,
	InBody,
	OuterName,
	OuterOf,
	// biome-ignore lint/correctness/noUnusedImports: the key of a declared field, which the rule does not see
	QUALIFIED,
	Uses,
} from './column-names.js';
import { BRAND, RAW_SUBQUERY_WHERE } from './symbols.js';
/**
 * @module subquery-builder
 * Subquery builder for scalar subquery expressions in WHERE clauses.
 * DX-012 Block 3
 */

import type {
	ComparisonOperator,
	ExpressionIntent,
	QueryIntent,
	SubqueryRefIntent,
	WhereIntent,
	WhereSubqueryIntent,
} from '../intent-ast.js';
import { andWhere } from './builder-utils.js';
import {
	coerceColumnName,
	coerceReference,
	type ReadProperty,
	type ReferenceLeaf,
} from './coerce.js';
import { isRelationPathColumn } from './column-utils.js';
import { Errors } from './errors.js';
import {
	type ExpressionReadOptions,
	outputNameFields,
} from './expression-read-options.js';
import { CALLBACK_SCOPE } from './symbols.js';
import {
	COLUMN_META,
	type ColumnRef,
	isColumnRef,
	TABLE_META,
} from './table-ref.js';
import type { AliasedExprColumn } from './types.js';

/** An aggregate field of a subquery: a column name or a `ColumnRef`. */
type SubqueryField = string | ColumnRef<string, string, unknown>;

// ============================================================================
// Subquery Builder
// ============================================================================

type AggregateFn = 'count' | 'sum' | 'avg' | 'min' | 'max';

/**
 * Fluent builder for scalar subqueries.
 * Produces a SubqueryExpression that can be used with comparison operators.
 *
 * @example
 * // Basic scalar subquery
 * query('products')
 *   .where({
 *     price: {
 *       $eq: subquery('prices')
 *         .select('max_price')
 *         .where(eq('categoryId', outerRef('categoryId')))
 *         .build(),
 *     },
 *   })
 *
 * // With aggregate
 * query('products')
 *   .where({
 *     avgRating: {
 *       $gt: subquery('reviews').where(eq('productId', outerRef('id'))).avg('rating'),
 *     },
 *   })
 */
export class SubqueryBuilder<
	T extends string = string,
	B = any,
	O = any,
	S = any,
> {
	/** Type only: the table read, the names its conditions (`B`) and its selection (`S`) read, those of the enclosing query (`O`). */
	declare readonly _table?: T;
	declare readonly [QUALIFIED]?: O;
	declare readonly [BODY]?: B | S;
	private readonly _from: string;
	private _select?: string;
	private _selectExpression?: ExpressionIntent;
	private _where?: WhereIntent;
	private _aggregate?: { fn: AggregateFn; field: string };

	constructor(table: string) {
		this._from = table;
		issueValue(this, BRAND, 'SubqueryBuilder');
	}

	/**
	 * Specify what the subquery selects (ADR 0011 reference leaf). A column
	 * name or a `ColumnRef` of this table is a field; any other leaf (an
	 * expression, a constant, another table's `ColumnRef`) is an expression
	 * column. `inSubquery` takes a field only.
	 */
	select<const L extends ReferenceLeaf>(
		field: L,
	): SubqueryBuilder<T, B, O, InBody<T, L>> {
		const clone = this.clone();
		if (typeof field === 'string') {
			clone._select = field;
			delete clone._selectExpression;
		} else if (this.isOwnColumn(field)) {
			clone._select = (field as ColumnRef<string, string, unknown>)[
				COLUMN_META
			];
			delete clone._selectExpression;
		} else {
			clone._selectExpression = coerceReference(field, 'select');
			delete clone._select;
		}
		return clone;
	}

	/** A `ColumnRef` of this table, reached without a relation path or callback scope. */
	private isOwnColumn(field: unknown): boolean {
		return (
			typeof field === 'object' &&
			field !== null &&
			isColumnRef(field) &&
			field[TABLE_META] === this._from &&
			!isRelationPathColumn(field) &&
			(field as { readonly [CALLBACK_SCOPE]?: object })[CALLBACK_SCOPE] ===
				undefined
		);
	}

	/**
	 * An aggregate takes the place of the selection, so it reads the selected
	 * column. `count()` counts the rows, whatever they select.
	 */
	private aggregate(fn: AggregateFn, input: unknown): SubqueryExpression {
		const field = coerceColumnName(input, fn, 'aggregate field', this._from);
		const selected = this._select ?? this.selectedColumn();
		const replaced =
			(selected !== undefined || this._selectExpression !== undefined) &&
			selected !== '*' &&
			field !== '*' &&
			this.ownColumnName(selected) !== this.ownColumnName(field);
		if (replaced)
			throw Errors.invalidOperation(
				fn,
				`subquery('${this._from}') selects ${
					selected === undefined ? 'an expression' : `'${selected}'`
				} and aggregates '${field}', but an aggregate replaces the selection. Drop .select() and aggregate a column of '${this._from}'.`,
			);
		const clone = this.clone();
		clone._aggregate = { fn, field };
		return clone.build();
	}

	/** The column an expression selection names; undefined when it computes one. */
	private selectedColumn(): string | undefined {
		const expression = this._selectExpression;
		if (expression?.kind === 'star') return '*';
		return expression?.kind === 'ref' ||
			expression?.kind === 'column' ||
			expression?.kind === 'columnAlias'
			? expression.column
			: undefined;
	}

	/** A column of this table, without the table's name in front. */
	private ownColumnName(name: string | undefined): string | undefined {
		const prefix = `${this._from}.`;
		return name?.startsWith(prefix) ? name.slice(prefix.length) : name;
	}

	/**
	 * Add a WHERE condition to the subquery. Successive calls are combined with
	 * AND. Can include outerRef() to create correlated subqueries.
	 */
	where<const W extends WhereIntent>(
		condition: W,
	): SubqueryBuilder<T, B | InBody<T, W>, O | OuterOf<W>, S> {
		const clone = this.clone();
		clone._where = andWhere(this._where, condition);
		return clone;
	}

	// ========================================================================
	// Aggregate Methods
	// ========================================================================

	/**
	 * COUNT aggregate - count rows in subquery
	 */
	count<const L extends SubqueryField = '*'>(
		field: L = '*' as L,
	): SubqueryExpression<B | S | InBody<T, L>, O> {
		return this.aggregate('count', field);
	}

	/**
	 * SUM aggregate - sum values in subquery
	 */
	sum<const L extends SubqueryField>(
		field: L,
	): SubqueryExpression<B | S | InBody<T, L>, O> {
		return this.aggregate('sum', field);
	}

	/**
	 * AVG aggregate - average values in subquery
	 */
	avg<const L extends SubqueryField>(
		field: L,
	): SubqueryExpression<B | S | InBody<T, L>, O> {
		return this.aggregate('avg', field);
	}

	/**
	 * MIN aggregate - minimum value in subquery
	 */
	min<const L extends SubqueryField>(
		field: L,
	): SubqueryExpression<B | S | InBody<T, L>, O> {
		return this.aggregate('min', field);
	}

	/**
	 * MAX aggregate - maximum value in subquery
	 */
	max<const L extends SubqueryField>(
		field: L,
	): SubqueryExpression<B | S | InBody<T, L>, O> {
		return this.aggregate('max', field);
	}

	// ========================================================================
	// Build Methods
	// ========================================================================

	/**
	 * Build the SubqueryExpression for use in WHERE conditions.
	 * Called automatically by aggregate methods or explicitly when using select().
	 */
	build(): SubqueryExpression<B | S, O> {
		if (!this._select && !this._selectExpression && !this._aggregate) {
			throw new Error(
				'Subquery must have either select() or an aggregate function',
			);
		}

		// Build a full QueryIntent — subqueries are queries with contextual validation
		const selectField = this._select ?? this._aggregate?.field ?? '*';

		const intent: QueryIntent = {
			type: 'select',
			from: this._from,
			// Aggregate overrides plain field select
			select: this._aggregate
				? {
						type: 'aggregate',
						aggregates: [
							{
								function: this._aggregate.fn,
								field: this._aggregate.field,
							},
						],
					}
				: this._selectExpression !== undefined
					? { type: 'expressions', columns: [this._selectExpression] }
					: { type: 'fields', fields: [selectField] },
			...(this._where && { where: this._where }),
		};

		return new SubqueryExpression(issueValue(intent, RAW_SUBQUERY_WHERE));
	}

	/**
	 * @internal The body of an EXISTS, which tests rows and needs no projection.
	 * A body given a projection goes through `build()`: an empty one is refused
	 * there, any other when the predicate is resolved.
	 */
	buildExistsBody(): SubqueryExpression<any, any> {
		if (
			this._select !== undefined ||
			this._selectExpression !== undefined ||
			this._aggregate !== undefined
		)
			return this.build();
		return new SubqueryExpression(
			issueValue(
				{
					type: 'select',
					from: this._from,
					...(this._where && { where: this._where }),
				} satisfies QueryIntent,
				RAW_SUBQUERY_WHERE,
			),
		);
	}

	/**
	 * Get the intent for debugging/inspection.
	 */
	dump(): QueryIntent {
		return this.build().toIntent();
	}

	/**
	 * Wrap this subquery as an ExpressionSpec for use as a SELECT column.
	 * Shorthand for `.build().asExpr(alias)`.
	 *
	 * @param alias - Column alias for the result
	 * @param options - `js`: the type a `bigint` or `numeric` output is returned as
	 * @returns ExpressionSpec suitable for passing to .columns()
	 *
	 * @example
	 * // SELECT id, (SELECT count(*) FROM calls WHERE symbol_id = s.id) AS call_count
	 * query('symbols').columns([
	 *   'id',
	 *   subquery('calls').where(eq('symbolId', outerRef('id'))).count().asExpr('call_count'),
	 * ])
	 */
	asExpr<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): AliasedExprColumn<TAlias> {
		return this.build().asExpr(alias, options);
	}

	/**
	 * Create a clone of this builder (immutable pattern).
	 */
	private clone(): SubqueryBuilder<any, any, any, any> {
		const clone = new SubqueryBuilder(this._from);
		if (this._select !== undefined) clone._select = this._select;
		if (this._selectExpression !== undefined)
			clone._selectExpression = this._selectExpression;
		if (this._where !== undefined) clone._where = this._where;
		if (this._aggregate !== undefined) clone._aggregate = this._aggregate;
		return clone;
	}
}

// ============================================================================
// Subquery Expression
// ============================================================================

/**
 * Result of building a subquery.
 * This can be used as a value in comparison operations.
 */
/**
 * Brand of a genuine `SubqueryExpression`. `Symbol.for` keeps it recognised
 * across copies of the package, and a plain object (a JSON value with a
 * `_type: 'subquery'` key) never carries it.
 */
export class SubqueryExpression<B = any, O = any> {
	/** Type only: the names the body reads and those of the enclosing query. */
	declare readonly [QUALIFIED]?: O;
	declare readonly [BODY]?: B;
	readonly _type = 'subquery' as const;
	readonly [SUBQUERY_EXPRESSION_BRAND] = true as const;
	readonly intent: QueryIntent;

	constructor(intent: QueryIntent) {
		this.intent = intent;
		issueValue(this, SUBQUERY_EXPRESSION_BRAND);
	}

	/**
	 * Get the underlying intent.
	 */
	toIntent(): QueryIntent {
		return this.intent;
	}

	/**
	 * Create a WhereSubqueryIntent for comparison.
	 */
	toWhereIntent(
		field: string,
		operator: ComparisonOperator,
	): WhereSubqueryIntent {
		return {
			kind: 'subquery',
			field,
			operator,
			subquery: this.intent,
		};
	}

	/**
	 * Wrap this subquery as an ExpressionSpec for use as a SELECT column.
	 *
	 * @param alias - Column alias for the result (required: SELECT expressions need a name)
	 * @param options - `js`: the type a `bigint` or `numeric` output is returned as
	 * @returns ExpressionSpec suitable for passing to .columns()
	 *
	 * @example
	 * // SELECT id, (SELECT count(*) FROM calls WHERE calls.symbol_id = s.id) AS call_count
	 * // FROM symbols s
	 * query('symbols').columns([
	 *   'id',
	 *   subquery('calls').count().asExpr('call_count'),
	 * ])
	 */
	asExpr<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): AliasedExprColumn<TAlias> {
		return brandIssuedValue(
			{
				intent: {
					kind: 'subquery',
					query: this.intent,
					...outputNameFields('asExpr', alias, options),
				},
			},
			EXPRESSION_BRAND,
			true as const,
		) as unknown as AliasedExprColumn<TAlias>;
	}
}

// ============================================================================
// Factory Functions
// ============================================================================

/**
 * Create a scalar subquery builder.
 *
 * @param table - Table name for the subquery
 * @returns SubqueryBuilder for method chaining
 *
 * @example
 * // Find products where price equals max price in category
 * query('products').where({
 *   price: {
 *     $eq: subquery('products')
 *       .select('price')
 *       .where(eq('categoryId', outerRef('categoryId')))
 *       .max('price')
 *   }
 * })
 */
export function subquery<const T extends string>(
	table: T,
): SubqueryBuilder<T, never, never, never> {
	return new SubqueryBuilder(table);
}

/**
 * Create a reference to a parent query column.
 * Used in subquery WHERE conditions to create correlated subqueries.
 * Root SELECT WHERE resolves it at plan(). Unqualified names bind to the
 * immediately enclosing query; qualified names search nearest scopes first.
 * Exact aliases win; a logical table with multiple visible ranges is refused.
 *
 * @param column - Column name (e.g., 'id') or qualified name (e.g., 't0.id')
 * @returns SubqueryRefIntent
 *
 * @example
 * // Reference parent 'id' column in subquery
 * subquery('reviews').where(eq('productId', outerRef('id')))
 */
export function outerRef<const C extends string>(
	column: C,
): SubqueryRefIntent & Uses<never, never, NoInfer<OuterName<C>>> {
	// `outer: true` is the discriminator that distinguishes this genuine
	// outer-query reference from an inner `ref()` (RefExpressionIntent), which
	// has the same structural shape `{ kind: 'ref', column }`.  Without the
	// marker, any subquery using `ref('a').gt(ref('b'))` as an inner WHERE
	// condition would be falsely rejected as "correlated subquery not supported".
	//
	// `SubqueryRefIntent` now declares `readonly outer?: true` so the object
	// literal is type-safe and no cast is needed.
	return brandIssuedValue(
		{ kind: 'ref', column, outer: true } satisfies SubqueryRefIntent,
		OUTER_REF_BRAND,
		true,
	);
}

// ============================================================================
// Type Guard
// ============================================================================

/**
 * Check if a value is a SubqueryExpression, by its brand: a plain object with
 * the same keys is data, not a subquery.
 */
export function isSubqueryExpression(
	value: unknown,
): value is SubqueryExpression {
	return (
		typeof value === 'object' &&
		value !== null &&
		hasSubqueryExpressionBrand(value, Reflect.get)
	);
}

/** @internal */
export function hasSubqueryExpressionBrand(
	value: object,
	read: ReadProperty,
): value is SubqueryExpression {
	return read(value, SUBQUERY_EXPRESSION_BRAND) === true;
}
