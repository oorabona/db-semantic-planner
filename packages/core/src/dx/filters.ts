import { EXPRESSION_BRAND } from '@dbsp/types';
import {
	brandIssuedValue,
	escapeDiagnosticText,
	issuedValueMark,
	issueValue,
	SQL_RAW_MARKER,
} from '@dbsp/types/internal';
import type {
	Bare,
	BareOf,
	BodyOf,
	LeafBare,
	LeafQualified,
	OuterOf,
	Qualified,
	QualifiedOf,
	SameUses,
	Uses,
} from './column-names.js';
/**
 * @module filters
 * Drizzle-like filter helpers for ergonomic WHERE clause building.
 *
 * These are pure factory functions that return WhereIntent objects.
 * They can be composed with and(), or(), not() for complex conditions.
 *
 * @example
 * ```typescript
 * import { eq, and, gt, like } from '@dbsp/core';
 *
 * // Simple equality
 * orm.select('users').where(eq('status', 'active'))
 *
 * // Combined conditions
 * orm.select('users').where(
 *   and(
 *     eq('status', 'active'),
 *     gt('age', 18),
 *     like('email', '%@example.com')
 *   )
 * )
 * ```
 */

import type { Mutable } from '@dbsp/types/internal';
import type {
	ComparisonOperator,
	QueryIntent,
	RecursiveExistsOptions,
	WhereAndIntent,
	WhereAnyIntent,
	WhereComparisonIntent,
	WhereExistsIntent,
	WhereExistsSubqueryIntent,
	WhereExpressionIntent,
	WhereInIntent,
	WhereIntent,
	WhereLikeIntent,
	WhereNotExistsIntent,
	WhereNotExistsSubqueryIntent,
	WhereNotIntent,
	WhereNullIntent,
	WhereOrIntent,
	WhereRelationFilterIntent,
} from '../intent-ast.js';
import {
	coerceColumnName,
	coerceLikePattern,
	coerceListElement,
	coerceReference,
	coerceValue,
	type ReferenceLeaf,
	toSubqueryExpression,
	type ValueExpression,
} from './coerce.js';
import { getColumnName, pathOrigin } from './column-utils.js';
import { InvalidOperationError, validateIdentifier } from './errors.js';
import type { PredicateRef } from './expressions.js';
import type { QueryBuilder } from './query-builder-types.js';
import { explicitWhereCondition } from './read-condition.js';
import type { JsonValue } from './schema.js';
import type {
	SubqueryBuilder,
	SubqueryExpression,
} from './subquery-builder.js';
import {
	CALLBACK_SCOPE,
	QUANTIFIER_SCOPE,
	RELATION_FROM_TABLE,
	RELATION_REROOT,
} from './symbols.js';
import {
	type ColumnRef,
	isColumnRef,
	RELATION_META,
	RELATION_PATH,
	type RelationRef,
} from './table-ref.js';
import { withCallbackScope } from './table-ref-factory.js';
import type { AliasedExprColumn } from './types.js';

// ============================================================================
// Type-Safe Column Reference Support (DX-040)
// ============================================================================

// ============================================================================
// Distinct Field Helper (for aggregates)
// ============================================================================

/**
 * Represents a field with DISTINCT modifier for aggregate functions.
 *
 * @example
 * ```typescript
 * count(distinct('customerId'))        // COUNT(DISTINCT customerId)
 * sum(distinct('amount'), 'uniqueSum') // SUM(DISTINCT amount) AS uniqueSum
 * ```
 */
export interface DistinctField {
	readonly field: string;
	readonly distinct: true;
}

/**
 * Helper to mark a field as DISTINCT for aggregate functions.
 *
 * @param field - The field name to apply DISTINCT to
 * @returns A DistinctField object that can be passed to aggregate functions
 *
 * @example
 * ```typescript
 * import { distinct } from '@dbsp/core';
 *
 * // COUNT(DISTINCT customerId)
 * orm.select('orders').count(distinct('customerId')).execute();
 *
 * // COUNT(DISTINCT customerId) AS unique_customers
 * orm.select('orders').count(distinct('customerId'), 'unique_customers').execute();
 *
 * // SUM(DISTINCT amount) - rare but valid SQL
 * orm.select('orders').sum(distinct('amount'), 'unique_total').execute();
 * ```
 */
export function distinct<
	const F extends string | ColumnRef<string, string, unknown>,
>(
	field: F,
): DistinctField & Uses<NoInfer<LeafBare<F>>, NoInfer<LeafQualified<F>>> {
	return {
		field: coerceColumnName(field, 'distinct', 'aggregate field'),
		distinct: true,
	};
}

/**
 * Type guard to check if a value is a DistinctField. Purely structural:
 * DistinctField is a public, exported interface (`{ field: string; distinct:
 * true }`), so a value built without calling distinct() — object spread,
 * `satisfies DistinctField`, JSON round-trip — is still typecheck-valid and
 * must be recognized the same way as one built by distinct() itself.
 * Recognition must stay uniform across every consumer (.count()/.sum()/
 * .avg(), fn()) — a stricter check in one and not the others would silently
 * drop DISTINCT in whichever consumer rejects it, the exact silent-wrong-
 * result class this whole guard exists to prevent.
 */
export function isDistinctField(value: unknown): value is DistinctField {
	return (
		typeof value === 'object' &&
		value !== null &&
		'field' in value &&
		typeof (value as DistinctField).field === 'string' &&
		'distinct' in value &&
		(value as DistinctField).distinct === true
	);
}

// ============================================================================
// Comparison Operators
// ============================================================================

/**
 * A left operand that is neither a column name nor a `ColumnRef`: compared
 * as an expression (ADR 0011, reference position).
 */
export type ExpressionLeftOperand = Exclude<
	ReferenceLeaf,
	string | ColumnRef<string, string, unknown>
>;

/** An object that is read is compared only when the column also takes it. */
type ComparableValue<V, TSql> = unknown extends TSql
	? V
	: TSql | Exclude<V, object> | Extract<V, Date>;

/** PostgreSQL has no array of arrays, so a list holds no array but a JSON one. */
type ListedValue<V, TSql> = [JsonValue[]] extends [TSql]
	? ComparableValue<V, TSql>
	: Exclude<ComparableValue<V, TSql>, readonly unknown[]>;

/** @internal */
export interface NamedComparison<
	C extends string,
	Q = never,
	O = never,
	B = never,
> extends WhereComparisonIntent,
		Uses<C, Q, O, B> {}
/** @internal */
export interface NamedAnd<C extends string, Q = never, O = never, B = never>
	extends WhereAndIntent,
		Uses<C, Q, O, B> {}
/** @internal */
export interface NamedOr<C extends string, Q = never, O = never, B = never>
	extends WhereOrIntent,
		Uses<C, Q, O, B> {}

type ComparisonFilter = {
	<const C extends string, V>(
		field: C,
		value: V,
	): NamedComparison<
		NoInfer<Bare<C> | BareOf<V>>,
		NoInfer<Qualified<C> | QualifiedOf<V>>,
		NoInfer<OuterOf<V>>,
		NoInfer<BodyOf<V>>
	>;
	<
		T extends string,
		C extends string,
		V,
		TSql,
		const R extends ComparableValue<V, TSql> | ValueExpression,
	>(
		field: ColumnRef<T, C, V, TSql>,
		value: R,
	): NamedComparison<
		NoInfer<BareOf<R>>,
		NoInfer<QualifiedOf<R>>,
		NoInfer<OuterOf<R>>,
		NoInfer<BodyOf<R>>
	>;
	/** With the four types written in the call, which leaves `value` unchecked until the SQL is built. */
	<T extends string, C extends string, V, TSql>(
		field: ColumnRef<T, C, V, TSql>,
		value: ComparableValue<V, TSql> | ValueExpression,
	): NamedComparison<never>;
	<const L extends ExpressionLeftOperand, const V>(
		field: L,
		value: V,
	): WhereExpressionIntent &
		Uses<
			NoInfer<LeafBare<L> | BareOf<V>>,
			NoInfer<LeafQualified<L> | QualifiedOf<V>>,
			NoInfer<OuterOf<L> | OuterOf<V>>,
			NoInfer<BodyOf<L> | BodyOf<V>>
		>;
};

function createComparisonFilter(
	operator: ComparisonOperator,
	helper: string,
): ComparisonFilter {
	return ((
		field: unknown,
		value: unknown,
	): WhereComparisonIntent | WhereExpressionIntent => {
		if (typeof field !== 'string' && !isColumnRef(field)) {
			const expr = coerceReference(field, helper);
			return {
				kind: 'expression',
				expr,
				operator,
				value: coerceValue(value, helper),
			};
		}
		return scoped(
			{
				kind: 'comparison',
				field: getColumnName(field),
				operator,
				value: coerceValue(value, helper),
				...pathOrigin(field),
			},
			field,
		);
	}) as ComparisonFilter;
}

/**
 * Equals comparison: field = value
 *
 * @example eq('status', 'active') → status = 'active'
 * @example eq(users.name, 'John') → type-safe with ColumnRef (DX-040)
 */
export const eq: ComparisonFilter = createComparisonFilter('eq', 'eq');

/**
 * Not equals comparison: field != value
 *
 * @example neq('status', 'deleted') → status != 'deleted'
 * @example neq(users.status, 'deleted') → type-safe with ColumnRef (DX-040)
 */
export const neq: ComparisonFilter = createComparisonFilter('neq', 'neq');

/**
 * Greater than comparison: field > value
 *
 * @example gt('age', 18) → age > 18
 * @example gt(users.age, 18) → type-safe with ColumnRef (DX-040)
 */
export const gt: ComparisonFilter = createComparisonFilter('gt', 'gt');

/**
 * Greater than or equal comparison: field >= value
 *
 * @example gte('age', 18) → age >= 18
 * @example gte(users.age, 18) → type-safe with ColumnRef (DX-040)
 */
export const gte: ComparisonFilter = createComparisonFilter('gte', 'gte');

/**
 * Less than comparison: field < value
 *
 * @example lt('price', 100) → price < 100
 * @example lt(products.price, 100) → type-safe with ColumnRef (DX-040)
 */
export const lt: ComparisonFilter = createComparisonFilter('lt', 'lt');

/**
 * Less than or equal comparison: field <= value
 *
 * @example lte('price', 100) → price <= 100
 * @example lte(products.price, 100) → type-safe with ColumnRef (DX-040)
 */
export const lte: ComparisonFilter = createComparisonFilter('lte', 'lte');

/**
 * Null-safe inequality: field IS DISTINCT FROM value
 *
 * Unlike neq(), returns true when one side is NULL and the other is not.
 * Standard SQL (SQL:2003).
 *
 * @example isDistinctFrom('status', 'active') → status IS DISTINCT FROM 'active'
 * @example isDistinctFrom(users.status, null) → users.status IS DISTINCT FROM NULL
 */
export const isDistinctFrom: ComparisonFilter = createComparisonFilter(
	'isDistinctFrom',
	'isDistinctFrom',
);

// ============================================================================
// String Operators
// ============================================================================

/**
 * LIKE pattern matching: field LIKE pattern
 *
 * @param field - Column name or ColumnRef (must be string type)
 * @param pattern - SQL LIKE pattern (use % for wildcards)
 * @param caseInsensitive - If true, uses ILIKE (PostgreSQL) or LOWER()
 *
 * @example like('name', '%john%') → name LIKE '%john%'
 * @example like('email', '%@example.com', true) → email ILIKE '%@example.com'
 * @example like(users.name, '%John%') → type-safe with ColumnRef (DX-040)
 */
export function like<T extends string, C extends string>(
	field: ColumnRef<T, C, string, string>,
	pattern: string,
	options?: boolean | { caseInsensitive?: boolean; escape?: string },
): WhereLikeIntent;
export function like<const C extends string>(
	field: C,
	pattern: string,
	options?: boolean | { caseInsensitive?: boolean; escape?: string },
): WhereLikeIntent & Uses<NoInfer<Bare<C>>, NoInfer<Qualified<C>>>;
export function like(
	field: ColumnRef<string, string, string> | string,
	pattern: string,
	options?: boolean | { caseInsensitive?: boolean; escape?: string },
): WhereLikeIntent {
	const caseInsensitive =
		typeof options === 'boolean' ? options : options?.caseInsensitive;
	const escapeChar = typeof options === 'object' ? options.escape : undefined;

	const intent: WhereLikeIntent = {
		kind: 'like',
		field: getColumnName(field),
		pattern: coerceLikePattern(pattern, 'like'),
		...pathOrigin(field),
	};
	const withCi =
		caseInsensitive !== undefined ? { ...intent, caseInsensitive } : intent;
	// The callback scope goes on the intent finally returned (spreads drop it).
	if (escapeChar !== undefined) {
		return scoped({ ...withCi, escape: escapeChar }, field);
	}
	return scoped(withCi, field);
}

// ============================================================================
// Array Operators
// ============================================================================

/**
 * IN array check: field IN (values)
 *
 * @example inArray('status', ['active', 'pending']) → status IN ('active', 'pending')
 * @example inArray(users.role, ['admin', 'moderator']) → type-safe (DX-040)
 */
export function inArray<T extends string, C extends string, V, TSql>(
	field: ColumnRef<T, C, V, TSql>,
	values: readonly ListedValue<V, TSql>[],
): WhereInIntent;
export function inArray<const C extends string>(
	field: C,
	values: readonly unknown[],
): WhereInIntent & Uses<NoInfer<Bare<C>>, NoInfer<Qualified<C>>>;
export function inArray(
	field: ColumnRef<string, string, unknown> | string,
	values: readonly unknown[],
): WhereInIntent {
	return scoped(
		{
			kind: 'in',
			field: getColumnName(field),
			values: Array.isArray(values)
				? values.map((v) => coerceListElement(v, 'inArray'))
				: values,
			...pathOrigin(field),
		},
		field,
	);
}

/**
 * A subquery argument of `inSubquery`, `existsSubquery` and `notExistsSubquery`
 * (ADR 0011): a select query builder (its body keeps the builder's filter
 * policy), a `subquery(table)` builder (its body inherits the enclosing
 * filters) or a `SubqueryExpression`.
 */
export type SubqueryArgument =
	| QueryBuilder<unknown, any, any>
	| SubqueryBuilder<any, any, any>
	| SubqueryExpression<any, any>;

function subqueryBody(query: unknown, helper: string): QueryIntent {
	const projected = helper === 'inSubquery';
	const subquery = toSubqueryExpression(
		query,
		helper,
		undefined,
		projected ? 'build' : 'buildExistsBody',
	);
	if (subquery === undefined)
		throw new InvalidOperationError(
			helper,
			projected
				? 'expected orm.select(...), subquery(table) or a SubqueryExpression'
				: 'expected a projection-free orm.select(...), subquery(table) or SubqueryExpression',
		);
	return subquery.intent;
}

/**
 * IN subquery: field IN (SELECT ...)
 *
 * Creates a WHERE condition that checks if a field's value exists
 * in the result set of a subquery. Accepts a select query builder
 * (`orm.select(...)`, whose body keeps its own filter policy), a
 * `subquery(table)` builder or a `SubqueryExpression`; any other builder is
 * refused.
 *
 * @param query - `orm.select(...)`, `subquery(table)` or a `SubqueryExpression`
 *
 * @example
 * // Users who have posts
 * orm.select('users').where(inSubquery('id',
 *   subquery('posts').select('userId')
 * )).all()
 * // SQL: SELECT * FROM users WHERE id = ANY(SELECT user_id FROM posts)
 */
export function inSubquery<
	const C extends ColumnRef<string, string, unknown> | string,
	Q extends SubqueryArgument,
>(
	field: C,
	query: Q,
): WhereInIntent &
	Uses<
		NoInfer<LeafBare<C>>,
		NoInfer<LeafQualified<C> | QualifiedOf<Q>>,
		never,
		NoInfer<BodyOf<Q>>
	> {
	return scoped(
		{
			kind: 'in',
			field: getColumnName(field),
			subquery: subqueryBody(query, 'inSubquery'),
			...pathOrigin(field),
		},
		field,
	);
}

/**
 * Array membership filter using PostgreSQL ANY() operator.
 * PostgreSQL normally determines the array type from the compared column.
 * On a column that dbsp knows to be an array it compiles to `IN`, with one
 * parameter per element, and an empty list to `false`.
 *
 * @example
 * orm.select('symbols').where(any('id', [1, 2, 3])).all()
 * // SQL: SELECT * FROM "symbols" WHERE "id" = ANY($1)
 */
export function any<const C extends string>(
	field: C,
	values: readonly unknown[],
): WhereAnyIntent & Uses<NoInfer<Bare<C>>, NoInfer<Qualified<C>>>;
export function any(
	field: ColumnRef<string, string, unknown>,
	values: readonly unknown[],
): WhereAnyIntent;
export function any(
	field: ColumnRef<string, string, unknown> | string,
	values: readonly unknown[],
): any {
	return scoped(
		{
			kind: 'any',
			field: getColumnName(field),
			values: Array.isArray(values)
				? values.map((v) => coerceListElement(v, 'any'))
				: values,
			...pathOrigin(field),
		},
		field,
	);
}

// ============================================================================
// Null Operators
// ============================================================================

/**
 * IS NULL check: field IS NULL
 *
 * @example isNull('deletedAt') → deletedAt IS NULL
 * @example isNull(users.deletedAt) → type-safe (DX-040)
 */
export function isNull<T extends string, C extends string, V>(
	field: ColumnRef<T, C, V>,
): WhereNullIntent;
export function isNull<const C extends string>(
	field: C,
): WhereNullIntent & Uses<NoInfer<Bare<C>>, NoInfer<Qualified<C>>>;
export function isNull(
	field: ColumnRef<string, string, unknown> | string,
): WhereNullIntent {
	return scoped(
		{
			kind: 'null',
			field: getColumnName(field),
			operator: 'isNull',
			...pathOrigin(field),
		},
		field,
	);
}

/**
 * IS NOT NULL check: field IS NOT NULL
 *
 * @example isNotNull('email') → email IS NOT NULL
 * @example isNotNull(users.email) → type-safe (DX-040)
 */
export function isNotNull<T extends string, C extends string, V>(
	field: ColumnRef<T, C, V>,
): WhereNullIntent;
export function isNotNull<const C extends string>(
	field: C,
): WhereNullIntent & Uses<NoInfer<Bare<C>>, NoInfer<Qualified<C>>>;
export function isNotNull(
	field: ColumnRef<string, string, unknown> | string,
): WhereNullIntent {
	return scoped(
		{
			kind: 'null',
			field: getColumnName(field),
			operator: 'isNotNull',
			...pathOrigin(field),
		},
		field,
	);
}

// ============================================================================
// Logical Operators
// ============================================================================

type LogicalCondition = WhereIntent | PredicateRef;
type LogicalConditions = LogicalCondition[] | [readonly LogicalCondition[]];

function logicalConditions(
	conditions: LogicalConditions,
	operation: 'and' | 'or',
): WhereIntent[] {
	const operands =
		conditions.length === 1 && Array.isArray(conditions[0])
			? [...(conditions[0] as readonly LogicalCondition[])]
			: (conditions as LogicalCondition[]);
	// Both forms now own a dense array, including iterator results from the caller.
	for (const [index, operand] of operands.entries()) {
		if (operand === undefined)
			throw new InvalidOperationError(
				operation,
				`expected a condition at position ${index + 1}`,
			);
		operands[index] = explicitWhereCondition(operand, operation);
	}
	return operands as WhereIntent[];
}

/**
 * Logical AND: all conditions must match
 *
 * Accepts variadic arguments or a single array.
 *
 * @example and(eq('a', 1), gt('b', 2)) → a = 1 AND b > 2
 * @example and([eq('a', 1), gt('b', 2)]) → a = 1 AND b > 2
 */
export function and<T extends readonly LogicalCondition[]>(
	...conditions: T
): NamedAnd<
	NoInfer<BareOf<T[number]>>,
	NoInfer<QualifiedOf<T[number]>>,
	NoInfer<OuterOf<T[number]>>,
	NoInfer<BodyOf<T[number]>>
>;
export function and<T extends LogicalCondition>(
	conditions: readonly T[],
): NamedAnd<
	NoInfer<BareOf<T>>,
	NoInfer<QualifiedOf<T>>,
	NoInfer<OuterOf<T>>,
	NoInfer<BodyOf<T>>
>;
export function and(...conditions: any[]): any {
	return { kind: 'and', conditions: logicalConditions(conditions, 'and') };
}

/**
 * Logical OR: at least one condition must match
 *
 * Accepts variadic arguments or a single array.
 *
 * @example or(eq('status', 'active'), eq('status', 'pending'))
 * @example or([eq('status', 'active'), eq('status', 'pending')])
 */
export function or<T extends readonly LogicalCondition[]>(
	...conditions: T
): NamedOr<
	NoInfer<BareOf<T[number]>>,
	NoInfer<QualifiedOf<T[number]>>,
	NoInfer<OuterOf<T[number]>>,
	NoInfer<BodyOf<T[number]>>
>;
export function or<T extends LogicalCondition>(
	conditions: readonly T[],
): NamedOr<
	NoInfer<BareOf<T>>,
	NoInfer<QualifiedOf<T>>,
	NoInfer<OuterOf<T>>,
	NoInfer<BodyOf<T>>
>;
export function or(...conditions: any[]): any {
	return { kind: 'or', conditions: logicalConditions(conditions, 'or') };
}

/**
 * Logical NOT: condition must not match
 *
 * @example not(eq('deleted', true)) → NOT (deleted = true)
 */
export function not<const T extends LogicalCondition>(
	condition: T,
): WhereNotIntent & SameUses<T> {
	return { kind: 'not', condition: explicitWhereCondition(condition, 'not') };
}

// ============================================================================
// Relation Operators
// ============================================================================

/**
 * EXISTS subquery: filter by existence of related records.
 * Root SELECT WHERE resolves declared relation paths and keys at plan(); missing
 * relations/keys, many-to-many traversal and the `recursive` option refuse there.
 * Unqualified nested fields bind to the target range. An `ancestors` or
 * `descendants` role reads every level of the hierarchy, whatever its `maxDepth`.
 *
 * @param relation - Relation name defined in schema
 * @param options - Optional nested filter on related records
 *
 * @example exists('posts') → EXISTS (SELECT 1 FROM posts WHERE ...)
 * @example exists('posts', { where: eq('published', true) })
 * @example exists('ancestors', { where: eq('name', 'Electronics') }) // at any level above
 */
export function exists(
	relation: string,
	options?: {
		where?: WhereIntent;
		recursive?: RecursiveExistsOptions;
		include?: Record<string, { join?: 'inner' | 'left' }>;
	},
): WhereExistsIntent {
	const result: Mutable<WhereExistsIntent> = { kind: 'exists', relation };
	if (options?.where !== undefined) {
		result.where = options.where;
	}
	if (options?.recursive !== undefined) {
		result.recursive = options.recursive;
	}
	if (options?.include !== undefined) {
		result.include = options.include;
	}
	return result;
}

/**
 * NOT EXISTS subquery: filter by absence of related records.
 * Root SELECT WHERE resolves relation paths and keys at plan(), with the same
 * declared-relation requirements and refusals as exists().
 *
 * @param relation - Relation name defined in schema
 * @param options - Optional nested filter on related records
 *
 * @example notExists('comments') → NOT EXISTS (SELECT 1 FROM comments WHERE ...)
 * @example notExists('ancestors', { where: eq('name', 'Obsolete') }) // at no level above
 */
export function notExists(
	relation: string,
	options?: {
		where?: WhereIntent;
		recursive?: RecursiveExistsOptions;
		include?: Record<string, { join?: 'inner' | 'left' }>;
	},
): WhereNotExistsIntent {
	const result: Mutable<WhereNotExistsIntent> = {
		kind: 'notExists',
		relation,
	};
	if (options?.where !== undefined) {
		result.where = options.where;
	}
	if (options?.recursive !== undefined) {
		result.recursive = options.recursive;
	}
	if (options?.include !== undefined) {
		result.include = options.include;
	}
	return result;
}

/**
 * EXISTS over a structured subquery that no declared relation resolves.
 *
 * The body is a structured query, not raw SQL: it follows the same quoting and
 * parameter rules as any other query.
 * Use when the subquery does not follow a declared schema relation.
 * Pass a projection-free `orm.select(...)` builder, `subquery(table)` builder or
 * `SubqueryExpression`. An `orm.select(...)` body keeps its own filter policy; a
 * `subquery(table)` body inherits the enclosing filters. To test rows produced by
 * a projection, use a separate source and query it with a projection-free body.
 *
 * Root SELECT WHERE resolves body ranges and supported options at plan();
 * unsupported modifiers refuse with the existing compilation message.
 * Correlated bodies using `outerRef()` compile in query WHERE, recursive `start.where`,
 * CASE WHEN, aggregate FILTER and SELECT-expression subquery WHERE bodies, including
 * expressions nested in `op(...)`.
 *
 * @param sq - A projection-free body
 *
 * @example
 * // EXISTS (SELECT 1 FROM audit_log WHERE audit_log.entity_type = 'login')
 * // Uncorrelated: no reference to the outer row — inner filter is a plain value.
 * existsSubquery(orm.select('audit_log').where(eq('entityType', 'login')))
 *
 * @example
 * // EXISTS with a full query builder — polymorphic table, no FK to source
 * existsSubquery(orm.select('sessions').where(and(eq('status', 'active'), gt('expiresAt', new Date()))))
 */
export function existsSubquery<Q extends SubqueryArgument>(
	sq: Q,
): WhereExistsSubqueryIntent &
	Uses<never, NoInfer<QualifiedOf<Q>>, never, NoInfer<BodyOf<Q>>> {
	return {
		kind: 'existsSubquery',
		subquery: subqueryBody(sq, 'existsSubquery'),
	};
}

/**
 * NOT EXISTS over a structured subquery that no declared relation resolves.
 *
 * The body is a structured query, not raw SQL: it follows the same quoting and
 * parameter rules as any other query.
 * Use when the subquery does not follow a declared schema relation.
 * Pass a projection-free `orm.select(...)` builder, `subquery(table)` builder or
 * `SubqueryExpression`. An `orm.select(...)` body keeps its own filter policy; a
 * `subquery(table)` body inherits the enclosing filters. To test rows produced by
 * a projection, use a separate source and query it with a projection-free body.
 *
 * Root SELECT WHERE resolves body ranges and supported options at plan();
 * unsupported modifiers refuse with the existing compilation message.
 * Correlated bodies using `outerRef()` compile in query WHERE, recursive `start.where`,
 * CASE WHEN, aggregate FILTER and SELECT-expression subquery WHERE bodies, including
 * expressions nested in `op(...)`.
 *
 * @param sq - A projection-free body
 *
 * @example
 * // NOT EXISTS (SELECT 1 FROM bans WHERE bans.reason = 'spam')
 * // Uncorrelated: inner filter is a plain value, no reference to the outer row.
 * notExistsSubquery(orm.select('bans').where(eq('reason', 'spam')))
 *
 * @example
 * // Correlated body in query WHERE
 * orm.select('users').where(notExistsSubquery(
 *   orm.select('bans').where(eq('userId', outerRef('id')))
 * ))
 */
export function notExistsSubquery<Q extends SubqueryArgument>(
	sq: Q,
): WhereNotExistsSubqueryIntent &
	Uses<never, NoInfer<QualifiedOf<Q>>, never, NoInfer<BodyOf<Q>>> {
	return {
		kind: 'notExistsSubquery',
		subquery: subqueryBody(sq, 'notExistsSubquery'),
	};
}

// ============================================================================
// Quantified Relation Filters (DX-040 Block 7)
// ============================================================================

type AnyRelationRef = RelationRef<
	string,
	unknown,
	'belongsTo' | 'hasMany' | 'hasOne',
	Record<never, never>
>;

type ToManyRelationRef = RelationRef<
	string,
	unknown[],
	'hasMany',
	Record<never, never>
>;

// Re-rooting retains the relation metadata and target columns. Model-only
// table maps expose dynamic refs, whose callbacks still receive ColumnRefs.
type QuantifierRelation<Relation extends ToManyRelationRef> = 0 extends 1 &
	Relation
	? RelationRef<string, unknown[], 'hasMany'>
	: Relation extends ToManyRelationRef
		? Pick<
				Relation,
				| keyof ToManyRelationRef
				| Extract<
						keyof Relation,
						[Relation['*']] extends [never]
							? keyof Relation['_type'][number]
							: keyof Relation['*']['_columns']
				  >
			>
		: never;

/**
 * Get the relation a quantifier traverses: the RelationRef's relation path from
 * the table it was taken from (`users.writings.replies` → `writings.replies`).
 * A RelationRef without a path names rows, not a relation, and is refused.
 * @internal
 */
function getRelationName(
	rel: AnyRelationRef,
	mode: 'every' | 'some' | 'none',
): string {
	const meta = rel[RELATION_META];
	if (!meta) {
		throw new Error('Invalid RelationRef: missing RELATION_META');
	}
	const path = (rel as { readonly [RELATION_PATH]?: readonly string[] })[
		RELATION_PATH
	];
	if (path === undefined || path.length === 0)
		throw new InvalidOperationError(
			mode,
			`${mode}() expects a declared to-many relation. This reference names the current rows of table '${escapeDiagnosticText(meta.target)}', as a quantifier's callback receives them, not a relation.`,
		);
	return path.join('.');
}

/**
 * The ref a quantifier callback receives: the related table re-rooted, so its
 * columns bind to the relation predicate's range and its relations start a new
 * path. A hand-built RelationRef without the accessor is passed unchanged.
 * @internal
 */
function rerootRelation<T extends ToManyRelationRef>(
	rel: T,
	scope: object,
): QuantifierRelation<T> {
	const reroot = (rel as { readonly [RELATION_REROOT]?: (s: object) => T })[
		RELATION_REROOT
	];
	return (reroot === undefined ? rel : reroot(scope)) as QuantifierRelation<T>;
}

/**
 * Build a quantifier's `relationFilter`. Its callback gets a re-rooted ref
 * carrying a fresh scope token, which the intent keeps as its own
 * (`QUANTIFIER_SCOPE`) so the resolver reads those refs from this occurrence's
 * range at any depth (#1014); a relation taken from a TableRef marks the intent
 * `pathRef` with its table (`pathTable`), and a relation from an enclosing
 * callback carries that callback's token.
 */
function quantify<Relation extends ToManyRelationRef>(
	mode: 'every' | 'some' | 'none',
	relation: Relation,
	filter: (rel: QuantifierRelation<NoInfer<Relation>>) => WhereIntent,
): WhereRelationFilterIntent {
	const relationName = getRelationName(relation, mode);
	const scope = {};
	const where = filter(rerootRelation(relation, scope));
	const origin = relation as {
		readonly [RELATION_FROM_TABLE]?: string;
		readonly [CALLBACK_SCOPE]?: object;
	};
	const intent: WhereRelationFilterIntent = {
		kind: 'relationFilter',
		relation: relationName,
		where,
		mode,
		...(typeof origin[RELATION_FROM_TABLE] === 'string' && {
			pathRef: true as const,
			pathTable: origin[RELATION_FROM_TABLE],
		}),
	};
	// The resolver binds the callback's own refs to this occurrence's range.
	Object.defineProperty(intent, QUANTIFIER_SCOPE, {
		value: scope,
		enumerable: false,
	});
	return withCallbackScope(intent, origin[CALLBACK_SCOPE]);
}

/** Carry a typed callback column's scope token onto the intent built from it. */
function scoped<T extends object>(intent: T, field: unknown): T {
	return typeof field === 'object' && field !== null
		? withCallbackScope(
				intent,
				(field as { readonly [CALLBACK_SCOPE]?: object })[CALLBACK_SCOPE],
			)
		: intent;
}

/**
 * EVERY quantifier: filter parent by condition that ALL related records must match.
 * In root SELECT WHERE the relationFilter path and keys resolve at plan();
 * unqualified filter fields bind to the target range.
 *
 * The related records are those the query reads. A read of a table applies its
 * default filter unless it opts out; a read of a CTE applies none. A relation
 * in the WHERE of a mutation applies none either, but a read given to that
 * WHERE keeps its own. A record for which the condition is NULL does not match
 * it, so its parent is left out. A parent without related records is kept.
 *
 * @param relation - RelationRef from schema (e.g., users.posts)
 * @param filter - Callback that receives relation and returns a filter condition
 *
 * @example
 * ```typescript
 * // The post's author FK declares inverse: { name: 'posts', many: true }.
 * // Find users where ALL their posts are published
 * orm.from(users)
 *   .where(every(users.posts, p => eq(p.published, true)))
 *
 * // Same rows as: ... WHERE NOT EXISTS (
 * //   SELECT 1 FROM posts WHERE posts.author_id = users.id AND (posts.published = true) IS NOT TRUE
 * // )
 * ```
 */
export function every<Relation extends ToManyRelationRef>(
	relation: Relation,
	filter: (rel: QuantifierRelation<NoInfer<Relation>>) => WhereIntent,
): WhereRelationFilterIntent {
	return quantify('every', relation, filter);
}

/**
 * NONE quantifier: filter parent by condition that NO related records match.
 * Root SELECT WHERE resolves the relationFilter path and declared keys at plan().
 *
 * This is equivalent to: NOT EXISTS (SELECT 1 FROM related WHERE condition)
 *
 * @param relation - RelationRef from schema (e.g., users.posts)
 * @param filter - Callback that receives relation and returns a filter condition
 *
 * @example
 * ```typescript
 * // The post's author FK declares inverse: { name: 'posts', many: true }.
 * // Find users with no flagged posts
 * orm.from(users)
 *   .where(none(users.posts, p => eq(p.flagged, true)))
 *
 * // SQL: ... WHERE NOT EXISTS (
 * //   SELECT 1 FROM posts WHERE posts.author_id = users.id AND posts.flagged = true
 * // )
 * ```
 */
export function none<Relation extends ToManyRelationRef>(
	relation: Relation,
	filter: (rel: QuantifierRelation<NoInfer<Relation>>) => WhereIntent,
): WhereRelationFilterIntent {
	return quantify('none', relation, filter);
}

/**
 * SOME quantifier: filter parent by condition that at least one related record matches.
 * Root SELECT WHERE resolves the relationFilter path and declared keys at plan().
 *
 * This is the default behavior for relation filters and is equivalent to EXISTS.
 *
 * @param relation - RelationRef from schema (e.g., users.posts)
 * @param filter - Callback that receives relation and returns a filter condition
 *
 * @example
 * ```typescript
 * // The post's author FK declares inverse: { name: 'posts', many: true }.
 * // Find users with at least one published post
 * orm.from(users)
 *   .where(some(users.posts, p => eq(p.published, true)))
 *
 * // SQL: ... WHERE EXISTS (
 * //   SELECT 1 FROM posts WHERE posts.author_id = users.id AND posts.published = true
 * // )
 * ```
 */
export function some<Relation extends ToManyRelationRef>(
	relation: Relation,
	filter: (rel: QuantifierRelation<NoInfer<Relation>>) => WhereIntent,
): WhereRelationFilterIntent {
	return quantify('some', relation, filter);
}

// ============================================================================
// Expression Helpers
// ============================================================================

/**
 * COALESCE expression: returns first non-null value from a list of fields
 *
 * Use this for locale fallback patterns (e.g., FR → EN → default)
 *
 * @param fields - Array of field names to check in order
 * @param as - Required alias for the result column
 *
 * @example
 * ```typescript
 * // Locale fallback: prefer French, fall back to English
 * coalesce(['name_fr', 'name_en'], 'display_name')
 * // → COALESCE(name_fr, name_en) AS display_name
 *
 * // Use in QueryBuilder select with expressions
 * orm.select('products')
 *   .selectWithExpressions(['id', 'sku'], [
 *     coalesce(['title_fr', 'title_en', 'title_default'], 'title')
 *   ])
 * ```
 */
export function coalesce<
	const TAlias extends string,
	const C extends string = string,
>(
	fields: readonly C[],
	as: TAlias,
): AliasedExprColumn<TAlias> & Uses<NoInfer<C>> {
	if (fields.length === 0) {
		throw new Error('coalesce() requires at least one field');
	}
	if (!as || as.trim() === '') {
		throw new Error('coalesce() requires a non-empty alias');
	}
	// FIND-008: Validate all field names and the alias as SQL identifiers
	for (const f of fields) {
		validateIdentifier(f, 'column');
	}
	validateIdentifier(as, 'column');
	return brandIssuedValue(
		{
			intent: { kind: 'coalesce', fields, as },
		},
		EXPRESSION_BRAND,
		true as const,
	) as never;
}

/**
 * Raw SQL expression (escape hatch for advanced use cases).
 *
 * @warning **SECURITY RISK: SQL INJECTION VULNERABILITY**
 *
 * This function bypasses ALL SQL injection protections. The SQL fragment
 * is inserted directly into queries without sanitization.
 *
 * **NEVER:**
 * - Interpolate user input: `raw(\`WHERE name = '\${userInput}'\`, 'x')` ❌
 * - Use request parameters: `raw(req.query.field, 'x')` ❌
 * - Trust client-side data: `raw(formData.expression, 'x')` ❌
 *
 * **SAFE USAGE:**
 * - Hardcoded expressions: `raw('NOW()', 'current_time')` ✅
 * - Constants: `raw('price_cents / 100.0', 'price_dollars')` ✅
 * - Server-controlled values only
 *
 * For user-provided values, use parameterized queries via the standard
 * filter functions (eq, gt, like, etc.) which properly escape values.
 *
 * @param sqlFragment - Raw SQL fragment. **Must be safe - no user input!**
 * @param as - Required alias for the result column
 * @returns ExpressionSpec for use in select()
 *
 * @example
 * ```typescript
 * // SAFE: Hardcoded expressions
 * raw('NOW()', 'current_time')
 * // → NOW() AS current_time
 *
 * raw('price_cents / 100.0', 'price_dollars')
 * // → price_cents / 100.0 AS price_dollars
 *
 * // DANGEROUS - SQL INJECTION RISK!
 * // raw(`WHERE name = '${userInput}'`, 'x')  // NEVER DO THIS!
 * ```
 *
 * @see {@link https://owasp.org/www-community/attacks/SQL_Injection | OWASP SQL Injection}
 * @see {@link https://cheatsheetseries.owasp.org/cheatsheets/Query_Parameterization_Cheat_Sheet.html | OWASP Parameterization}
 */
export function raw<const TAlias extends string>(
	sqlFragment: string,
	as: TAlias,
): AliasedExprColumn<TAlias> {
	if (typeof as !== 'string' || as.trim().length === 0) {
		throw new InvalidOperationError(
			'raw',
			"raw() requires an alias as second argument, e.g. raw('COUNT(*)', 'count')",
		);
	}
	// FIND-008: Validate the alias as a SQL identifier; sqlFragment is an intentional raw escape hatch
	validateIdentifier(as, 'column');
	return brandIssuedValue(
		{
			intent: { kind: 'raw', sql: sqlFragment, as },
		},
		EXPRESSION_BRAND,
		true as const,
	) as never;
}

/**
 * Creates a column alias expression as a typed dbsp expression intent.
 * Preferred over raw() for simple column aliasing as it's type-safe and dialect-portable.
 *
 * Compilers render the alias from structured column and alias fields - no raw SQL.
 *
 * @param column - Column name to select
 * @param alias - Alias for the result column
 * @returns ExpressionSpec for use in columns()
 *
 * @example
 * ```typescript
 * // Simple column alias
 * col('name', 'userName')
 * // → SELECT "name" AS "userName"
 *
 * // Multiple columns with aliases
 * orm.select('users').columns([
 *   'id',
 *   col('name', 'userName'),
 *   col('email', 'userEmail'),
 * ])
 * ```
 */
export function col<
	const TAlias extends string,
	const C extends string = string,
>(column: C, alias: TAlias): AliasedExprColumn<TAlias> & Uses<NoInfer<C>> {
	// FIND-008: Validate column name and alias as SQL identifiers (same strictness as coalesce)
	validateIdentifier(column, 'column');
	validateIdentifier(alias, 'column');
	return brandIssuedValue(
		{
			intent: { kind: 'columnAlias', column, alias },
		},
		EXPRESSION_BRAND,
		true as const,
	) as never;
}

/**
 * Creates a relation column expression for selecting a column from a related table.
 *
 * Names a relation whose JOIN the query has already emitted. The compiler resolves
 * that relation to its emitted SQL alias and renders a dialect-specific aliased
 * column. Without an emitted alias, it reports
 * `relation column "<relation>"."<column>" has no emitted alias in this query`.
 *
 * It does not derive a join: choosing its type, null behavior, and row
 * multiplication is a separate caller-owned query decision.
 *
 * @param relation - Relation path to traverse (dot-separated for multi-level)
 * @param column - Column name to select from the target relation
 * @param as - Alias for the result column
 * @returns ExpressionSpec for use in columns()
 *
 * @example
 * ```typescript
 * // A relation join supplies the emitted alias.
 * orm.select('products')
 *   .join('category')
 *   .columns(['name', relationColumn('category', 'name', 'categoryName')])
 *
 * // An include with an explicit outer join supplies the alias too. A bare
 * // include aggregates the relation instead, so the column lands inside
 * // `<relation>_json` rather than at the top level under its own alias (#793).
 * orm.select('products')
 *   .include('category', { join: 'left' })
 *   .columns(['name', relationColumn('category', 'name', 'categoryName')])
 * ```
 */
export function relationColumn<A extends string>(
	relation: string,
	column: string,
	as: A,
): AliasedExprColumn<A> {
	// FIND-008: Validate relation path segments, column, and alias as SQL identifiers.
	// relation may be dot-separated (e.g. 'category.parent') — validate each segment individually.
	// Keep the explicit empty guard so callers get the descriptive "relation path" message for ''.
	// Non-empty but invalid strings (whitespace, injection chars) are caught by validateIdentifier.
	if (!relation) {
		throw new Error('relationColumn() requires a non-empty relation path');
	}
	for (const segment of relation.split('.')) {
		validateIdentifier(segment, 'relation');
	}
	// Allow the wildcard '*' as a valid column value — the adapter compiler
	// handles it as A_Star (unquoted star) for relation.* expansion.
	// Any other column value must pass identifier validation.
	if (column !== '*') {
		validateIdentifier(column, 'column');
	}
	validateIdentifier(as as string, 'column');
	return brandIssuedValue(
		{
			intent: { kind: 'relationColumn', relation, column, as },
		},
		EXPRESSION_BRAND,
		true as const,
	) as unknown as AliasedExprColumn<A>;
}

// ============================================================================
// Raw SQL Set Expression (for doUpdate() / set() mutations)
// ============================================================================

/**
 * Symbol to identify raw SQL expression values in set() / doUpdate()
 * @internal
 */
export { SQL_RAW_MARKER };

/**
 * A raw SQL expression for use in mutation set values (doUpdate / set).
 * Created by the {@link sql} function.
 */
export interface SqlRawExpression {
	readonly [SQL_RAW_MARKER]: true;
	readonly sql: string;
}

/**
 * Create a raw SQL expression for use in `doUpdate()` and `set()` mutation values.
 *
 * @warning **SECURITY RISK: SQL INJECTION VULNERABILITY**
 * The SQL fragment is inserted **WITHOUT** parameterization.
 * Only use with hardcoded expressions — **NEVER** with user input.
 *
 * **SAFE USAGE:**
 * - Hardcoded functions: `sql('now()')` ✅
 * - Excluded references: `sql('excluded.count + 1')` ✅
 * - Server-controlled literals: `sql('gen_random_uuid()')` ✅
 *
 * **NEVER:**
 * - Interpolate user input: `` sql(`'${userInput}'`) `` ❌
 * - Use request parameters: `sql(req.query.expr)` ❌
 *
 * @param sqlFragment - Raw SQL fragment (must be safe — no user input!)
 * @returns SqlRawExpression for use in doUpdate() / set()
 *
 * @example
 * ```typescript
 * orm.upsert('files')
 *   .values({ id: 1, name: 'test' })
 *   .onConflict(['id'])
 *   .doUpdate({ last_parsed: sql('now()'), count: sql('excluded.count + 1') })
 *   .execute();
 *
 * orm.update('files')
 *   .set({ last_parsed: sql('now()') })
 *   .where(eq('id', 1))
 *   .execute();
 * ```
 *
 * @see {@link https://owasp.org/www-community/attacks/SQL_Injection | OWASP SQL Injection}
 */
export function sql(sqlFragment: string): SqlRawExpression {
	if (!sqlFragment || sqlFragment.trim() === '') {
		throw new Error('sql() requires a non-empty SQL fragment');
	}
	return issueValue(
		{ [SQL_RAW_MARKER]: true, sql: sqlFragment },
		SQL_RAW_MARKER,
	);
}

/**
 * Type guard: check if a value is a raw SQL expression created by {@link sql}.
 */
export function isSqlRaw(value: unknown): value is SqlRawExpression {
	return issuedValueMark(value, SQL_RAW_MARKER) === true;
}

// ============================================================================
// Window Functions (re-exported from window-functions.ts)
// ============================================================================

export {
	denseRank,
	lag,
	lead,
	rank,
	rowNumber,
	type WindowBuilder,
	wAvg,
	wCount,
	wMax,
	wMin,
	wSum,
} from './window-functions.js';
