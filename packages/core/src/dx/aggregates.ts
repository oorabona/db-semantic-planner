/**
 * `count()`, `sum()`, `avg()`, `min()` and `max()` as expressions.
 *
 * Each builds an aggregate expression intent (`kind: 'aggregate'`), which the
 * adapter renders with the same aggregate renderer as the builder's methods of
 * the same name, so the column is resolved in the range it names, as there.
 * The value type travels on the expression: `count()` is a `bigint`, and the
 * others are `unknown` unless `.as(alias, { js })` names a JavaScript type.
 */

import type {
	AggregateExpressionIntent,
	AggregateFunction,
	ColumnJsReadType,
	WhereIntent,
} from '../intent-ast.js';
import { coerceColumnName } from './coerce.js';
import type {
	BareOf,
	BodyOf,
	LeafUses,
	OuterOf,
	QualifiedOf,
	SameUses,
	Uses,
} from './column-names.js';
import { InvalidOperationError } from './errors.js';
import type { ExpressionReadOptions } from './expression-read-options.js';
import { ExpressionRef } from './expressions.js';
import type { DistinctField } from './filters.js';
import { isDistinctField } from './filters.js';
import type { ColumnRef } from './table-ref.js';
import type { AliasedExprColumn } from './types.js';

/** A column an aggregate reads: its name, or a reference to it. */
export type AggregateField = string | ColumnRef<string, string, unknown>;

/** The JavaScript type a `js` read option gives. */
type JsValue<TJs> = TJs extends 'bigint'
	? bigint
	: TJs extends 'number'
		? number
		: TJs extends 'string'
			? string
			: never;

/**
 * The value an aggregate reads: `TValue` without `js`, and the type `js` names
 * otherwise, with `TNull` for an aggregate that is `null` over no rows. An
 * option whose `js` may be absent, or a union with `undefined`, gives both;
 * an option without `js`, such as `{}`, gives `TValue`.
 */
type AggregateValue<TValue, TNull, TOptions> = TOptions extends {
	readonly js: infer TJs extends ColumnJsReadType;
}
	? JsValue<TJs> | TNull
	: 'js' extends keyof TOptions
		? TOptions extends { readonly js?: infer TJs extends ColumnJsReadType }
			? JsValue<TJs> | TNull | TValue
			: TValue
		: TValue;

class AggregateExpression<
	TValue = unknown,
	TNull = null,
> extends ExpressionRef {
	declare readonly intent: AggregateExpressionIntent;

	/**
	 * Name the aggregate in SELECT, and optionally the JavaScript type its
	 * `bigint` or `numeric` output is returned as.
	 *
	 * @example count().as('n')                       // bigint
	 * @example sum('total').as('s', { js: 'number' }) // number | null
	 */
	override as<const TAlias extends string>(
		alias: TAlias,
	): AggregateExpressionRef<TValue, TNull> &
		AliasedExprColumn<TAlias, TValue> &
		SameUses<this>;
	override as<
		const TAlias extends string,
		const TOptions extends ExpressionReadOptions | undefined,
	>(
		alias: TAlias,
		options: TOptions,
	): AggregateExpressionRef<TValue, TNull> &
		AliasedExprColumn<TAlias, AggregateValue<TValue, TNull, TOptions>> &
		SameUses<this>;
	override as(
		alias: string,
		options?: ExpressionReadOptions,
	): AggregateExpressionRef<TValue, TNull> {
		const named = super.as(alias, options);
		return new AggregateExpression(
			named.intent as AggregateExpressionIntent,
		) as never;
	}

	/**
	 * Count or fold only the rows that meet `condition`: `FILTER (WHERE …)`.
	 * The value type is the same before or after `.as()`.
	 *
	 * @example count().filter(eq('status', 'paid')).as('paid')
	 */
	override filter<const W extends WhereIntent>(
		condition: W,
	): (this extends AliasedExprColumn<infer TAlias, infer TRead>
		? AggregateExpressionRef<TValue, TNull> & AliasedExprColumn<TAlias, TRead>
		: AggregateExpressionRef<TValue, TNull>) &
		Uses<
			NoInfer<BareOf<this> | BareOf<W>>,
			NoInfer<QualifiedOf<this> | QualifiedOf<W>>,
			NoInfer<OuterOf<this> | OuterOf<W>>,
			NoInfer<BodyOf<this> | BodyOf<W>>
		> {
		return new AggregateExpression({
			...this.intent,
			filter: condition,
		}) as never;
	}
}

/**
 * An aggregate expression, with the type of the value it reads.
 *
 * `TValue` is the value without a `js` option; `TNull` is `null` for an
 * aggregate that gives `null` over no rows, and `never` for `count`.
 */
export interface AggregateExpressionRef<TValue = unknown, TNull = null>
	extends AggregateExpression<TValue, TNull> {}

function emptyField(helper: AggregateFunction): never {
	throw new InvalidOperationError(
		helper,
		helper === 'count'
			? 'field is empty; write count() for count(*)'
			: 'field is empty; name the column to aggregate',
	);
}

/** The column name of `field`, refused when it names none. */
function fieldName(field: unknown, helper: AggregateFunction): string {
	const name = coerceColumnName(field, helper, 'aggregate field');
	if (name === '') emptyField(helper);
	if (name === '*' && helper !== 'count')
		throw new InvalidOperationError(
			helper,
			`${helper}('*') names no column; name the column to aggregate`,
		);
	return name;
}

function aggregate(
	helper: AggregateFunction,
	field: unknown,
	acceptsDistinct: boolean,
): AggregateExpressionIntent {
	if (acceptsDistinct && isDistinctField(field)) {
		if (field.field === '') emptyField(helper);
		if (field.field === '*')
			throw new InvalidOperationError(
				helper,
				`${helper}(distinct('*')) is not valid SQL: PostgreSQL has no DISTINCT over every column; name a column`,
			);
		return {
			kind: 'aggregate',
			function: helper,
			field: fieldName(field.field, helper),
			distinct: true,
		};
	}
	return {
		kind: 'aggregate',
		function: helper,
		field: fieldName(field, helper),
	};
}

/**
 * `count(*)`, `count(field)` or `count(DISTINCT field)`.
 *
 * `count()` counts rows; `count('email')` counts the rows whose email is not
 * null. The value is a `bigint`, never `null`.
 *
 * @example count().as('n')                       // count(*) AS n
 * @example count(distinct('customerId')).as('c') // count(DISTINCT orders."customerId") AS c
 * @throws InvalidOperationError for an empty field, `distinct('*')` or `star()`
 */
export function count<const F extends AggregateField | DistinctField = '*'>(
	field?: F,
): AggregateExpressionRef<bigint, never> & LeafUses<F> {
	if (field === undefined)
		return new AggregateExpression<bigint, never>({
			kind: 'aggregate',
			function: 'count',
			field: '*',
		});
	if (field instanceof ExpressionRef && field.intent.kind === 'star')
		throw new InvalidOperationError('count', 'count(*) is written count()');
	return new AggregateExpression<bigint, never>(
		aggregate('count', field, true),
	);
}

/**
 * `sum(field)` or `sum(DISTINCT field)`. PostgreSQL chooses the result type
 * from the column's, so the value is `unknown` unless `js` names one.
 *
 * @example sum('total').as('s', { js: 'number' }) // number | null
 */
export function sum<const F extends AggregateField | DistinctField>(
	field: F,
): AggregateExpressionRef & LeafUses<F> {
	return new AggregateExpression<unknown, null>(aggregate('sum', field, true));
}

/**
 * `avg(field)` or `avg(DISTINCT field)`. The value is `unknown` unless `js`
 * names a type.
 *
 * @example avg('total').as('a', { js: 'string' }) // string | null
 */
export function avg<const F extends AggregateField | DistinctField>(
	field: F,
): AggregateExpressionRef & LeafUses<F> {
	return new AggregateExpression<unknown, null>(aggregate('avg', field, true));
}

/**
 * `min(field)`. The value is `unknown` unless `js` names a type: an
 * expression is typed `unknown`, so check or convert its value before you
 * use it.
 *
 * @example min('createdAt').as('first')
 */
export function min<const F extends AggregateField>(
	field: F,
): AggregateExpressionRef & LeafUses<F> {
	return new AggregateExpression<unknown, null>(aggregate('min', field, false));
}

/**
 * `max(field)`. The value is `unknown` unless `js` names a type.
 *
 * @example max('createdAt').as('last')
 */
export function max<const F extends AggregateField>(
	field: F,
): AggregateExpressionRef & LeafUses<F> {
	return new AggregateExpression<unknown, null>(aggregate('max', field, false));
}
