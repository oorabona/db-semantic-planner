/**
 * @fileoverview QueryBuilder interface and directly-related types.
 *
 * The QueryBuilder is the core chainable API for constructing SELECT queries.
 * It supports column selection, filtering, ordering, pagination, aggregation,
 * includes (relations), streaming, and execution.
 *
 * @module query-builder-types
 * @since R01
 */

import type { Dump, DumpMeta, ExplainReadOptions } from '../adapter.js';
import type {
	AllNames,
	BareNames,
	BodyReads,
	NameArg,
	NoReads,
	OuterNames,
	QualifiedArg,
	RangeMap,
	Reads,
	VALUE_ONLY,
} from './column-names.js';
import type { RefDefinition } from './schema.js';
import type { CombinedRow, SameRowOperand } from './set-operation-builder.js';

/**
 * Caller-supplied subset of DumpMeta accepted by `.dump(meta?)`.
 * Contains only the fields the caller can set — `schema` and `compiledAt`
 * are populated by the adapter.
 */
export type DumpMetaInput = Pick<DumpMeta, 'queryName' | 'correlationId'>;

import type {
	LockStrength,
	LockWaitPolicy,
	WhereIntent,
} from '../intent-ast.js';
import type { PlanOptions, PlanReport } from '../planner.js';
import type { OrderByLeaf } from './coerce.js';
import type { ExpressionReadOptions } from './expression-read-options.js';
import type { ExpressionRef, PredicateRef } from './expressions.js';
import type { DistinctField } from './filters.js';
import type { WhereFilter } from './object-filter.js';
import type {
	CursorPaginatedResult,
	CursorPaginateOptions,
	PaginatedResult,
	PaginateOptions,
	StreamOptions,
} from './pagination-types.js';
import type {
	SetOperand,
	SetOperationBuilder,
} from './set-operation-builder.js';
import type { ColumnRef } from './table-ref.js';
import type {
	AliasedExprColumn,
	CoalescedColumn,
	ExpressionSpec,
	IncludeOptionsWithRecursive,
	OrderByRecord,
	OrderBySpec,
	ProjectedRow,
	Projection,
	ProjectionEntry,
	RowSource,
	SortDirection,
} from './types.js';

/**
 * Utility type for picking fields from an object type.
 * Used for type inference in select().
 */
export type SelectFields<TTable, K extends keyof TTable> = Pick<TTable, K>;

type KeysOf<T> = T extends unknown ? keyof T & string : never;
/** One object type for every condition, so that it is not rebuilt per table. */
type ConditionParts = {
	readonly [K in Exclude<KeysOf<WhereIntent>, 'kind'>]?: unknown;
};
/** `kind` or `intent` is required: without one, the object is a filter by column. */
interface CheckedIntent<TNames extends string, TRanges, TBody, TOuter>
	extends Reads<TNames, TRanges, TBody>,
		OuterNames<TOuter>,
		ConditionParts {
	readonly kind: WhereIntent['kind'];
	readonly [VALUE_ONLY]?: false;
}
interface CheckedPredicate<TNames extends string, TRanges, TBody, TOuter>
	extends Reads<TNames, TRanges, TBody>,
		OuterNames<TOuter> {
	readonly kind?: undefined;
	readonly intent: unknown;
	readonly [VALUE_ONLY]?: false;
}
export type CheckedCondition<
	TNames extends string,
	TRanges = unknown,
	TBody = unknown,
	TOuter = unknown,
> =
	| CheckedIntent<TNames, TRanges, TBody, TOuter>
	| CheckedPredicate<TNames, TRanges, TBody, TOuter>;

/** `intent` may be absent: an object that shares no key with it is still refused. */
interface GivenPredicate<TNames extends string, TRanges, TBody, TOuter>
	extends Reads<TNames, TRanges, TBody>,
		OuterNames<TOuter> {
	readonly intent?: unknown;
	readonly [VALUE_ONLY]?: false;
}
/**
 * What `where()` of a query takes. With `CheckedCondition`, the compiler
 * compares every method of each query passed to a function.
 */
type QueryCondition<TNames extends string, TRanges, TBody, TOuter> =
	| CheckedIntent<TNames, TRanges, TBody, TOuter>
	| GivenPredicate<TNames, TRanges, TBody, TOuter>;

/** `true` for `any` alone. */
type IsAny<T> = 0 extends 1 & T ? true : false;

/** Column names; any string where the source is `any`, never another type. */
type Names<T extends string> = unknown extends T ? string : T;

declare const TABLE_ROW: unique symbol;
/** The row of the table read, as far as a `QueryBuilder<T>` says it. */
interface ReadsRow<TRow> {
	readonly [TABLE_ROW]?: TRow;
}
/** With it, a row that has none of the names of `T` is accepted too. */
// biome-ignore lint/suspicious/noEmptyInterface: a type literal `{}` would be removed from the intersection
interface NoCommonName {}
/**
 * What a query says of the row of its table. Written without its source, a
 * `QueryBuilder<T>` takes a query on a table where a column with a name of `T`
 * has the type it has in `T`: `columns()` and `coalesce()` read that column.
 */
type TableRow<TResult, TInput, TSource extends RowSource> =
	IsAny<TSource> extends true
		? IsAny<TInput> extends true
			? TInput
			: unknown extends TResult
				? // biome-ignore lint/suspicious/noExplicitAny: nothing is known of the row
					any
				: Partial<TResult> & NoCommonName
		: unknown extends TSource['row']
			? // biome-ignore lint/suspicious/noExplicitAny: nothing is known of the row
				any
			: NoInfer<TSource['row']>;

/**
 * What a query reads. A `QueryBuilder<T>` written without it returns `T`, and
 * a column of its table with a name of `T` has the type it has there; nothing
 * is known of an `AnyQueryBuilder`.
 */
type Known<TSource extends RowSource, TInput, TResult> =
	IsAny<TSource> extends true
		? IsAny<TInput> extends true
			? TSource
			: RowSource<string, TResult>
		: TSource;

type BareName<N> = N extends `${string}.${infer C}` ? BareName<C> : N;
/** The names of a list that the row does not have. */
type OtherNames<TRow, E> = string extends E
	? never
	: Exclude<BareName<Exclude<Extract<E, string>, '*'>>, keyof TRow>;
/**
 * The row of `columns()` on a `QueryBuilder<T>` written without its source.
 * Some keys of `T` may be aliases that the new list replaces: they are certain
 * only when the list names them.
 */
type HelperRow<TResult, TInput, TList extends readonly unknown[]> =
	IsAny<TInput> extends true
		? // biome-ignore lint/suspicious/noExplicitAny: nothing is known of the query
			ColumnsRow<TResult, any, TList>
		: unknown extends TResult
			? TResult
			: HelperList<
					ProjectedRow<
						RowSource<
							string,
							TResult & { [K in OtherNames<TResult, TList[number]>]: unknown }
						>,
						TList
					>,
					TList
				>;
type HelperList<
	TRow,
	TList extends readonly unknown[],
> = TList extends readonly []
	? Partial<TRow>
	: '*' extends TList[number]
		? Partial<TRow>
		: TRow;

/** The row with an aggregate: alone when nothing else is selected. */
type Aggregates<A, V = unknown> = [Extract<A, Perhaps>] extends [never]
	? { readonly [K in Extract<A, string>]: V }
	: { readonly [K in Extract<A, string>]: V } & {
			readonly [K in PerhapsName<A>]?: V;
		};
type SureKeys<T> = keyof {
	// biome-ignore lint/complexity/noBannedTypes: only an optional key accepts an empty object
	[K in keyof T as {} extends Pick<T, K> ? never : K]: 1;
};
/** Adds outputs to a row. A name both may give has the value of either. */
type Plus<R, A> = [keyof R & keyof A] extends [never]
	? R & A
	: Omit<R, keyof A> &
			Omit<A, keyof R> & {
				[K in keyof R & keyof A & (SureKeys<R> | SureKeys<A>)]:
					| Required<R>[K]
					| Required<A>[K];
			} & {
				[K in Exclude<keyof R & keyof A, SureKeys<R> | SureKeys<A>>]?:
					| Required<R>[K]
					| Required<A>[K];
			};
/** A key the row may lack: a name chosen among several, or one of a list of unknown length. */
type Perhaps<K extends string = string> = { readonly perhaps: K };
type PerhapsName<A> = A extends Perhaps<infer K> ? K : never;
/** An alias as a key of the row: none when it is unknown, open like `p_${string}`, or empty. */
type Key<A extends string> =
	IsUnion<A> extends true
		? Perhaps<KnownKey<A>>
		: [KnownKey<A>] extends [never]
			? NoKey
			: KnownKey<A>;
/** An aggregate whose name is not known: it adds no key, but it is there. */
type NoKey = Perhaps<never> & { readonly unnamed: true };
type KnownKey<A extends string> = A extends ''
	? never
	: // biome-ignore lint/complexity/noBannedTypes: only an index signature accepts an empty object
		{} extends Record<A, 1>
		? never
		: A;
type Any<T> = 0 extends 1 & T ? true : false;
type IsUnion<T, U = T> = T extends unknown
	? [U] extends [T]
		? false
		: true
	: never;
type OrderNames<N extends string> = string extends N
	? OrderByRecord
	: { readonly [K in N | `${string}.${string}`]?: SortDirection };
/** The columns of the table that `groupBy()` was given; all of them, possibly absent, when a reference does not say which. */
type GroupedRow<TRow, G> = [G] extends [never]
	? unknown
	: string extends G
		? Partial<TRow>
		: [Extract<G, Perhaps>] extends [never]
			? Pick<TRow, Extract<G, keyof TRow>>
			: Pick<TRow, Extract<G, keyof TRow>> &
					Partial<Pick<TRow, Extract<PerhapsName<G>, keyof TRow>>>;
/** A reference to a column of a joined table adds no key. */
type GroupedKey<G, TTable extends string> = G extends string
	? G
	: G extends ColumnRef<TTable, infer C, unknown>
		? C
		: never;
/** The keys of `groupBy(list)`: sure when an entry can be no other, `Perhaps` when chosen among several or in a list of unknown length. */
type GroupKeys<L extends readonly unknown[], TTable extends string> =
	IsUnion<L> extends true
		? ChosenKeys<ListKeys<L, TTable>, L, TTable>
		: ListKeys<L, TTable>;
type ListKeys<
	L extends readonly unknown[],
	TTable extends string,
> = number extends L['length']
	? Maybe<GroupedKey<L[number], TTable>>
	: { [I in keyof L]: OneKey<GroupedKey<L[I], TTable>> }[number];
/** One list chosen among several: only a key that each of them has is sure. */
type ChosenKeys<
	K,
	L extends readonly unknown[],
	TTable extends string,
> = K extends string
	? [Lacks<L, K, TTable>] extends [never]
		? K
		: Maybe<K>
	: K;
type Lacks<L, K, TTable extends string> = L extends readonly unknown[]
	? [K] extends [ListKeys<L, TTable>]
		? never
		: true
	: never;
type OneKey<K extends string> = IsUnion<K> extends true ? Maybe<K> : K;
type Maybe<K extends string> = string extends K ? string : Perhaps<K>;
/** After a choice between lists, one of them empty: what the others project is there or not. */
type PerhapsProjected<TResult, TSource extends RowSource> = OneOfRows<
	| NotWhole<TResult, TSource['row']>
	| ([Extract<TSource['projection'], 'star' | 'every'>] extends [never]
			? never
			: TSource['row'])
>;
/** `[]` leaves the row of the table; the projection tells a list of every column from it. */
type NotWhole<T, TRow> = T extends unknown
	? (<X>() => X extends T ? 1 : 2) extends <X>() => X extends TRow ? 1 : 2
		? never
		: T
	: never;
type OneOfRows<T> = { readonly [K in KeysOf<T>]?: ValueIn<T, K> };
type ValueIn<T, K> = T extends unknown
	? K extends keyof T
		? T[K]
		: never
	: never;
/** Without `columns()`, the first aggregate replaces the row by the grouped columns; a later one adds to it. */
export type AggregateRow<
	TResult,
	TSource extends RowSource,
	A,
	V = unknown,
> = unknown extends TResult
	? TResult
	: Any<TSource['projection']> extends true
		? Partial<TResult> & Aggregates<A, V>
		: TSource['projection'] extends 'some' | 'every' | 'star'
			? Plus<TResult, Aggregates<A, V>>
			: [TSource['aggregates']] extends [never]
				? TSource['projection'] extends 'all'
					? Plus<
							GroupedRow<TSource['row'], TSource['grouped']>,
							Aggregates<A, V>
						>
					: TSource['projection'] extends 'none'
						? Aggregates<A, V>
						: Plus<PerhapsProjected<TResult, TSource>, Aggregates<A, V>>
				: Plus<TResult, Aggregates<A, V>>;
type GroupRow<TResult, TSource extends RowSource, G> = unknown extends TResult
	? TResult
	: Any<TSource['projection']> extends true
		? TResult
		: TSource['projection'] extends 'all'
			? [TSource['aggregates']] extends [never]
				? TResult
				: Plus<TResult, GroupedRow<TSource['row'], G>>
			: TResult;
type Kept<TResult, A> = Pick<
	TResult,
	Extract<Extract<A, string> | PerhapsName<A>, keyof TResult>
>;
/** `columns()` replaces what was projected and keeps the aggregates. */
type ColumnsRow<
	TResult,
	TSource extends RowSource,
	T extends readonly unknown[],
> =
	Any<TSource['aggregates']> extends true
		? ProjectedRow<TSource, T>
		: [TSource['aggregates']] extends [never]
			? ProjectedRow<TSource, T>
			: unknown extends TSource['row']
				? TSource['row']
				: T extends readonly []
					? Kept<TResult, TSource['aggregates']>
					: ProjectedRow<TSource, T> & Kept<TResult, TSource['aggregates']>;
type CoalesceRow<
	TResult,
	TSource extends RowSource,
	C,
> = unknown extends TResult
	? TResult
	: Any<TSource['projection']> extends true
		? Partial<TResult> & C
		: TSource['projection'] extends 'some' | 'every' | 'star'
			? Plus<TResult, C>
			: TSource['projection'] extends 'all' | 'none'
				? C
				: Plus<PerhapsProjected<TResult, TSource>, C>;
/** `never` when an output has no name known at compile time: then any is accepted. */
type OutputOf<E> = E extends { readonly __alias: infer A }
	? Extract<A, string>
	: E extends string
		? never
		: E extends { readonly _alias: infer A extends string }
			? A
			: E extends ColumnRef<string, infer C, unknown>
				? C
				: string;
type UnknownAlias<E> = E extends { readonly __alias: infer A }
	? string extends A
		? true
		: false
	: false;
/** The names the aggregates give, which `columns()` keeps. */
type AggregateNames<A> =
	Any<A> extends true
		? string
		: [Extract<A, { readonly unnamed: true }>] extends [never]
			? Extract<A, string> | PerhapsName<A>
			: string;
type With<
	TSource extends RowSource,
	TOut extends string,
	TRanges = TSource['ranges'],
	TOuter = TSource['outer'],
	TAliases extends string = TSource['aliases'],
	TProjection extends Projection = TSource['projection'],
	TGrouped = TSource['grouped'],
	TAggregates = TSource['aggregates'],
	TNames extends string = TSource['names'],
	TOutputs extends string = TSource['outputs'] | TOut,
> = RowSource<
	TSource['table'],
	TSource['row'],
	TNames,
	TRanges,
	TSource['db'],
	TProjection,
	TOuter,
	TOutputs,
	TAliases,
	TGrouped,
	TAggregates
>;
/** What an expression may read without a qualifier: a column, or a whole row by the name of its range. */
type Projected<TSource extends RowSource, TOut extends string> = With<
	TSource,
	TOut,
	TSource['ranges'],
	TSource['outer'],
	TSource['aliases'],
	TSource['projection'] extends 'star' ? 'star' : 'some'
>;
/** `columns()` replaces the names of the projection before it. */
type Listed<
	TSource extends RowSource,
	TOut extends string,
	TProjection extends Projection,
> = With<
	TSource,
	never,
	TSource['ranges'],
	TSource['outer'],
	TSource['aliases'],
	TProjection,
	TSource['grouped'],
	TSource['aggregates'],
	TSource['names'],
	TOut | AggregateNames<TSource['aggregates']>
>;
type Aggregated<TSource extends RowSource, A extends string> = With<
	TSource,
	A,
	TSource['ranges'],
	TSource['outer'],
	TSource['aliases'],
	TSource['projection'],
	TSource['grouped'],
	TSource['aggregates'] | Key<A>
>;
/** After `columns()` the grouped columns change nothing in the row: the query keeps its type. */
type Grouped<TSource extends RowSource, G> = TSource['projection'] extends 'all'
	? With<
			TSource,
			never,
			TSource['ranges'],
			TSource['outer'],
			TSource['aliases'],
			TSource['projection'],
			TSource['grouped'] | G
		>
	: TSource;
/** An object filter on a row the type does not know takes the names it knows. */
type FilterRow<TInput, TSource extends RowSource> = [TInput] extends [never]
	? Record<string, unknown>
	: unknown extends TInput
		? string extends TSource['names']
			? Record<string, unknown>
			: Record<TSource['names'], unknown>
		: TInput;
type KeysOfEach<T> = T extends unknown ? keyof T : never;
/**
 * An object filter. A condition is an object too: on a table with a column
 * named like one of its fields (`kind`, `field`, `intent`), it would pass for a
 * filter, its names unchecked. Only there is it told apart: a mark on every
 * filter would make those of any two tables comparable.
 */
type ObjectFilter<TRow> = string extends keyof TRow
	? WhereFilter<TRow>
	: [
				Extract<
					KeysOfEach<TRow>,
					KeysOfEach<
						| WhereIntent
						| PredicateRef
						| ExpressionRef
						| ExpressionSpec
						| AliasedExprColumn<string>
					>
				>,
			] extends [never]
		? WhereFilter<TRow>
		: WhereFilter<TRow> & NoReads;
/** From a CTE, whose columns the library may not know, an unqualified name may be a column of a joined range. */
type NamesAfterJoin<
	TSource extends RowSource,
	T extends string,
> = unknown extends TSource['row']
	? TSource['names'] | BareNames<JoinedRow<TSource, T>>
	: TSource['names'];
/** An alias in a variable says nothing of the names a clause may read. */
type KnownAlias<A extends string> = string extends A ? never : A;
/** The ranges a relation path joins: each hop is named by its path, joined with `_`. */
type HopNames<
	T extends string,
	TBefore extends string = '',
> = T extends `${infer H}.${infer R}`
	? `${TBefore}${H}` | HopNames<R, `${TBefore}${H}_`>
	: `${TBefore}${T}`;
/** The same without the last hop. */
type FirstHops<
	T extends string,
	TBefore extends string = '',
> = T extends `${infer H}.${infer R}`
	? `${TBefore}${H}` | FirstHops<R, `${TBefore}${H}_`>
	: never;
/** The names a relation join gives its ranges: `as`, or the hops it leaves unnamed. */
type RelationAliases<T extends string, A> = string extends T
	? never
	: [A] extends [never]
		? HopNames<T>
		: A extends readonly string[]
			? KnownAlias<A[number]>
			: A extends string
				? KnownAlias<A> | FirstHops<T>
				: never;
type JoinCondition<
	TSource extends RowSource,
	T extends string,
	A extends string,
> = WhereIntent &
	Reads<
		TSource['names'] | TSource['aliases'] | KnownAlias<A>,
		TSource['ranges'] & RangeMap<A, JoinedRow<TSource, T>>,
		AllNames<TSource['db']>
	>;
type JoinedRow<
	TSource extends RowSource,
	T extends string,
> = T extends keyof TSource['db'] ? TSource['db'][T] : unknown;

/** Without the names of the table, the row says which fields there are. */
type CoalesceField<TSource extends RowSource> = string extends TSource['names']
	? unknown extends TSource['row']
		? string
		: keyof TSource['row'] & string
	: TSource['names'];
/** What an ORDER BY expression reads. */
type OrderReads<TSource extends RowSource> = Reads<
	TSource['names'] | TSource['outputs'] | TSource['aliases'],
	TSource['ranges'],
	AllNames<TSource['db']>
>;
/** A name to sort by. An output of unknown name leaves open the plain names only. */
type OrderName<
	TSource extends RowSource,
	F extends string,
> = string extends TSource['outputs']
	? F extends `${string}.${string}`
		? NameArg<F, TSource['names'], TSource['ranges']>
		: F
	: NameArg<F, TSource['names'] | TSource['outputs'], TSource['ranges']>;

/** The names to sort by that the type can list. */
type PlainOrder<TSource extends RowSource> =
	| Names<TSource['names']>
	| (string extends Names<TSource['outputs']> ? never : TSource['outputs']);

type CheckedEntry<TSource extends RowSource> = string extends TSource['names']
	? ProjectionEntry<TSource['row']>
	:
			| TSource['names']
			| '*'
			| (ExpressionSpec &
					Reads<
						TSource['names'] | TSource['aliases'],
						TSource['ranges'],
						AllNames<TSource['db']>
					>)
			| ColumnRef<string, string, unknown>
			| RefDefinition;

/**
 * Chainable query builder for constructing queries.
 *
 * @typeParam TResult - The inferred result type for execution methods.
 *   Defaults to `unknown` for backward compatibility.
 *   Can be narrowed by:
 *   - Providing explicit type: `orm.query<User>('users')`
 *   - Using typed select: `orm.select('users').select<User, 'id' | 'name'>(['id', 'name'])`
 *
 * @example
 * ```typescript
 * // Explicit table type
 * type User = { id: number; name: string; email: string };
 * const users = await orm.query<User>('users').all();
 * // users is User[]
 *
 * // With select narrowing
 * const partialUsers = await orm.query<User>('users')
 *   .select<User, 'id' | 'name'>(['id', 'name'])
 *   .all();
 * // partialUsers is Pick<User, 'id' | 'name'>[]
 * ```
 */
export interface QueryBuilder<
	TResult = unknown,
	TInput = TResult,
	// `any`: a function that takes a `QueryBuilder<T>` compares the row returned
	// and the row of the table, not the methods.
	// biome-ignore lint/suspicious/noExplicitAny: a comparison of the source repeats every method for each query
	TSource extends RowSource = any,
	TTableRow = TableRow<TResult, TInput, TSource>,
> extends BodyReads<TSource['outer']>,
		ReadsRow<TTableRow> {
	/**
	 * Include a related entity in the query results.
	 *
	 * Supports dot notation for nested includes:
	 * - `'posts'` - include posts
	 * - `'posts.comments'` - include posts and their comments
	 * - `'posts.comments.author'` - include posts, their comments, and comment authors
	 *
	 * @param relation - The relation name (dot notation for nested)
	 * @param options - Optional configuration for the include
	 * @returns A new QueryBuilder with the include added
	 *
	 * @example
	 * ```typescript
	 * query('users')
	 *   .include('posts')  // Simple include
	 *   .include('posts.comments.author')  // Dot notation for nested
	 *   .include('profile', { select: { fields: ['bio'] } })  // With options
	 *   .include('posts', { via: 'authoredPosts' })  // Disambiguated
	 * ```
	 */
	include(
		relation: string,
		options?: IncludeOptionsWithRecursive,
	): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Select specific columns from the root entity.
	 * Accepts both simple field names and expression specs (from coalesce(), raw(), etc.)
	 *
	 * The row type has one key per entry:
	 * - a column name keeps the type of the column;
	 * - an expression with an alias adds that alias, typed `unknown`;
	 * - a column reference adds its column or its alias, with its own type, and
	 *   `null` when it belongs to another table, because a join can yield it;
	 * - an expression without an alias adds no key: the database names it.
	 *
	 * `'*'` or an empty list selects every column of the table. A name that is
	 * not one of its columns does not compile. The keys of a list of unknown
	 * length are optional, and so are those of an entry or an alias chosen among
	 * several. A second call replaces the first one.
	 *
	 * @param columns - Array of field names or expression specs
	 * @returns A new QueryBuilder with the column selection applied
	 *
	 * @example
	 * ```typescript
	 * import { coalesce, raw } from '@dbsp/core';
	 *
	 * // Simple fields
	 * orm.select('users').columns(['id', 'name']).all();
	 *
	 * // Mix of fields and expressions
	 * orm.select('products')
	 *   .columns([
	 *     'id',
	 *     'sku',
	 *     coalesce(['title_fr', 'title_en'], 'title')
	 *   ])
	 *   .all();
	 * // → SELECT id, sku, COALESCE(title_fr, title_en) AS title FROM products
	 * ```
	 */
	columns<
		const T extends readonly CheckedEntry<Known<TSource, TInput, TResult>>[],
	>(
		columns: T,
	): QueryBuilder<
		IsAny<TSource> extends true
			? HelperRow<TResult, TInput, T>
			: ColumnsRow<TResult, TSource, T>,
		TInput,
		Listed<
			Known<TSource, TInput, TResult>,
			OutputOf<T[number]>,
			T extends readonly []
				? 'none'
				: '*' extends T[number]
					? 'star'
					: true extends UnknownAlias<T[number]>
						? 'star'
						: [keyof Known<TSource, TInput, TResult>['row']] extends [T[number]]
							? 'every'
							: 'some'
		>
	>;

	/**
	 * Wrap this query as a named scalar subquery for use in `.columns()`
	 * (ADR 0011). The subquery keeps this builder's filter policy: its ORM's
	 * default filters, or none after `withoutDefaultFilters()`. The builder
	 * itself, passed where an expression or a comparison value is expected,
	 * is the same subquery without a name.
	 *
	 * @param alias - Column alias for the result
	 *
	 * @example
	 * ```typescript
	 * orm.select('users').columns([
	 *   'id',
	 *   orm.select('posts')
	 *     .where(eq('user_id', outerRef('id')))
	 *     .count({ as: 'n' })
	 *     .asExpr('postCount'),
	 * ]);
	 * ```
	 */
	asExpr<const TAlias extends string>(
		alias: TAlias,
		options?: ExpressionReadOptions,
	): AliasedExprColumn<TAlias>;

	/**
	 * Add a COALESCE expression to the select, with full type inference.
	 *
	 * Returns the first non-null value from the specified fields.
	 * Its type is the union of the types of the fields. It includes `null` unless
	 * the type shows that one of them cannot be `null`.
	 *
	 * @typeParam TFields - The list of fields, columns of the table the query reads
	 * @typeParam Alias - The alias for the result column; the row type has it when
	 * it is a string literal
	 * @param fields - Array of field names to check (first non-null wins)
	 * @param as - Alias for the resulting column
	 * @returns A new QueryBuilder with the coalesced column added to TResult
	 *
	 * @example
	 * ```typescript
	 * // Basic coalesce - fallback from bio to name
	 * const users = await orm.select('users')
	 *   .columns(['id', 'email'])
	 *   .coalesce(['bio', 'name'], 'displayText')
	 *   .all();
	 * // Type when `name` cannot be null:
	 * // { id: number; email: string; displayText: string }[]
	 *
	 * // Chain multiple coalesces
	 * const products = await orm.select('products')
	 *   .columns(['id'])
	 *   .coalesce(['title_fr', 'title_en'], 'title')
	 *   .coalesce(['desc_fr', 'desc_en'], 'description')
	 *   .all();
	 * // Type when every field can be null:
	 * // { id: number; title: string | null; description: string | null }[]
	 * ```
	 */
	coalesce<
		const TFields extends readonly CoalesceField<
			Known<TSource, TInput, TResult>
		>[],
		Alias extends string,
	>(
		fields: TFields,
		as: Alias,
	): QueryBuilder<
		CoalesceRow<
			TResult,
			Known<TSource, TInput, TResult>,
			CoalescedColumn<Known<TSource, TInput, TResult>['row'], TFields, Alias>
		>,
		TInput,
		Projected<Known<TSource, TInput, TResult>, Alias>
	>;

	/**
	 * Count rows, optionally counting a specific field.
	 * Supports DISTINCT counting via the distinct() helper.
	 *
	 * @param fieldOrOptions - Optional field, DistinctField, or options object
	 * @param as - Optional alias (when using field or DistinctField as first arg)
	 * @returns A new QueryBuilder configured for COUNT
	 *
	 * @example
	 * ```typescript
	 * import { distinct } from '@dbsp/core';
	 *
	 * // COUNT(*)
	 * orm.select('users').count().execute();
	 *
	 * // COUNT(email)
	 * orm.select('users').count('email').execute();
	 *
	 * // COUNT(email) AS email_count
	 * orm.select('users').count('email', 'email_count').execute();
	 *
	 * // COUNT(DISTINCT customerId)
	 * orm.select('orders').count(distinct('customerId')).execute();
	 *
	 * // COUNT(DISTINCT customerId) AS unique_customers
	 * orm.select('orders').count(distinct('customerId'), 'unique_customers').execute();
	 * ```
	 */
	count<
		const A extends string = 'count',
		const F extends string = never,
	>(options?: {
		readonly field?:
			| TSource['names']
			| '*'
			| QualifiedArg<F, TSource['ranges']>
			| ColumnRef<string, string, unknown>;
		readonly as?: A;
	}): QueryBuilder<
		AggregateRow<TResult, TSource, Key<NoInfer<A>>, bigint>,
		TInput,
		Aggregated<TSource, NoInfer<A>>
	>;
	count<const F extends string, const A extends string = 'count'>(
		field:
			| TSource['names']
			| '*'
			| QualifiedArg<F, TSource['ranges']>
			| ColumnRef<string, string, unknown>
			| (DistinctField & Reads<TSource['names'], TSource['ranges']>),
		as?: A,
	): QueryBuilder<
		AggregateRow<TResult, TSource, Key<NoInfer<A>>, bigint>,
		TInput,
		Aggregated<TSource, NoInfer<A>>
	>;

	/**
	 * Calculate sum of a field.
	 * Supports DISTINCT summing via the distinct() helper (rare but valid SQL).
	 *
	 * @param field - Field or DistinctField to sum
	 * @param as - Optional alias for result column
	 * @returns A new QueryBuilder configured for SUM
	 *
	 * @example
	 * ```typescript
	 * orm.select('orders').sum('total', 'order_total').execute();
	 * orm.select('orders').sum(distinct('amount'), 'unique_total').execute();
	 * ```
	 */
	sum<const F extends string, const A extends string = 'sum'>(
		field:
			| TSource['names']
			| QualifiedArg<F, TSource['ranges']>
			| ColumnRef<string, string, unknown>
			| (DistinctField & Reads<TSource['names'], TSource['ranges']>),
		as?: A,
	): QueryBuilder<
		AggregateRow<TResult, TSource, Key<NoInfer<A>>>,
		TInput,
		Aggregated<TSource, NoInfer<A>>
	>;

	/**
	 * Calculate average of a field.
	 * Supports DISTINCT averaging via the distinct() helper.
	 *
	 * @param field - Field or DistinctField to average
	 * @param as - Optional alias for result column
	 * @returns A new QueryBuilder configured for AVG
	 */
	avg<const F extends string, const A extends string = 'avg'>(
		field:
			| TSource['names']
			| QualifiedArg<F, TSource['ranges']>
			| ColumnRef<string, string, unknown>
			| (DistinctField & Reads<TSource['names'], TSource['ranges']>),
		as?: A,
	): QueryBuilder<
		AggregateRow<TResult, TSource, Key<NoInfer<A>>>,
		TInput,
		Aggregated<TSource, NoInfer<A>>
	>;

	/**
	 * Find minimum value of a field.
	 *
	 * @param field - Field to find minimum
	 * @param as - Optional alias for result column
	 * @returns A new QueryBuilder configured for MIN
	 */
	min<const F extends string, const A extends string = 'min'>(
		field:
			| TSource['names']
			| QualifiedArg<F, TSource['ranges']>
			| ColumnRef<string, string, unknown>,
		as?: A,
	): QueryBuilder<
		AggregateRow<TResult, TSource, Key<NoInfer<A>>>,
		TInput,
		Aggregated<TSource, NoInfer<A>>
	>;

	/**
	 * Find maximum value of a field.
	 *
	 * @param field - Field to find maximum
	 * @param as - Optional alias for result column
	 * @returns A new QueryBuilder configured for MAX
	 */
	max<const F extends string, const A extends string = 'max'>(
		field:
			| TSource['names']
			| QualifiedArg<F, TSource['ranges']>
			| ColumnRef<string, string, unknown>,
		as?: A,
	): QueryBuilder<
		AggregateRow<TResult, TSource, Key<NoInfer<A>>>,
		TInput,
		Aggregated<TSource, NoInfer<A>>
	>;

	/**
	 * Group results by specified fields.
	 * Used with aggregate functions like count(), sum(), etc.
	 *
	 * @param fields - Fields to group by
	 * @returns A new QueryBuilder with GROUP BY applied
	 *
	 * @example
	 * ```typescript
	 * // Count posts per author
	 * orm.select('posts')
	 *   .count({ as: 'post_count' })
	 *   .groupBy(['authorId'])
	 *   .execute();
	 * ```
	 */
	groupBy<
		const L extends readonly (
			| TSource['names']
			| `${string}.${string}`
			| ColumnRef<string, string, unknown>
		)[],
	>(
		fields: L,
	): QueryBuilder<
		GroupRow<TResult, TSource, GroupKeys<L, TSource['table']>>,
		TInput,
		Grouped<TSource, GroupKeys<L, TSource['table']>>
	>;

	/**
	 * Filter grouped results based on aggregate values.
	 * Applied after GROUP BY, similar to WHERE but for aggregates.
	 *
	 * @param condition - Filter condition (typically using aggregate comparisons)
	 * @returns A new QueryBuilder with HAVING applied
	 *
	 * @example
	 * ```typescript
	 * // Authors with more than 5 posts
	 * orm.select('posts')
	 *   .columns(['authorId'])
	 *   .count({ as: 'postCount' })
	 *   .groupBy(['authorId'])
	 *   .having(gt('postCount', 5))
	 *   .execute();
	 *
	 * // Categories with average price > 100
	 * orm.select('products')
	 *   .columns(['categoryId'])
	 *   .avg('price', 'avgPrice')
	 *   .groupBy(['categoryId'])
	 *   .having(gt('avgPrice', 100))
	 *   .execute();
	 * ```
	 */
	having(
		condition: NoInfer<WhereIntent & OrderReads<TSource>>,
	): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Apply SELECT DISTINCT to deduplicate result rows.
	 *
	 * @returns A new QueryBuilder with DISTINCT applied
	 *
	 * @example
	 * ```typescript
	 * // Get unique author IDs
	 * orm.select('posts')
	 *   .distinct()
	 *   .columns(['authorId'])
	 *   .execute();
	 *
	 * // Unique combinations
	 * orm.select('orders')
	 *   .distinct()
	 *   .columns(['customerId', 'status'])
	 *   .execute();
	 * ```
	 */
	distinct(): QueryBuilder<TResult, TInput, TSource>;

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
	distinctOn<const F extends string>(
		...columns: (
			| NameArg<F, TSource['names'], TSource['ranges']>
			| ColumnRef<string, string, unknown>
		)[]
	): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Acquire a FOR UPDATE lock on selected rows.
	 * Default wait policy is 'block' (wait for the lock).
	 *
	 * @example
	 * ```typescript
	 * // Job queue pattern: claim next pending job
	 * const job = await orm.select('jobs')
	 *   .where(eq('status', 'pending'))
	 *   .limit(1)
	 *   .forUpdate()
	 *   .skipLocked()
	 *   .first();
	 * ```
	 */
	forUpdate(): QueryBuilder<TResult, TInput, TSource>;

	/** Acquire a FOR SHARE lock on selected rows. */
	forShare(): QueryBuilder<TResult, TInput, TSource>;

	/** Acquire a FOR NO KEY UPDATE lock on selected rows. */
	forNoKeyUpdate(): QueryBuilder<TResult, TInput, TSource>;

	/** Acquire a FOR KEY SHARE lock on selected rows. */
	forKeyShare(): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Acquire a row-level lock with explicit strength and optional wait policy.
	 *
	 * @param strength - The lock strength
	 * @param waitPolicy - The wait policy (default: 'block')
	 */
	lock(
		strength: LockStrength,
		waitPolicy?: LockWaitPolicy,
	): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Set the wait policy to SKIP LOCKED.
	 * Must be called after a lock method (forUpdate, forShare, etc.).
	 *
	 * Rows that are already locked by other transactions are skipped
	 * instead of waiting. Essential for job queue patterns.
	 */
	skipLocked(): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Set the wait policy to NOWAIT.
	 * Must be called after a lock method (forUpdate, forShare, etc.).
	 *
	 * Throws an error immediately if any selected row is already locked
	 * by another transaction.
	 */
	noWait(): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Sort results by one or more fields.
	 *
	 * Supports multiple signatures for convenience:
	 * - Single field with optional direction: `.orderBy('name')` or `.orderBy('name', 'desc')`
	 * - Object form for multiple fields: `.orderBy({ created_at: 'desc', name: 'asc' })`
	 * - Array form for advanced options: `.orderBy([{ column: 'name', direction: 'desc', nulls: 'last' }])`
	 *
	 * @example
	 * ```typescript
	 * // Simple ascending sort (default)
	 * orm.select('users').orderBy('name').all();
	 *
	 * // Descending sort
	 * orm.select('users').orderBy('createdAt', 'desc').all();
	 *
	 * // Multiple fields (chained)
	 * orm.select('users')
	 *   .orderBy('lastName', 'asc')
	 *   .orderBy('firstName', 'asc')
	 *   .all();
	 *
	 * // Object form - multiple fields at once
	 * orm.select('users')
	 *   .orderBy({ created_at: 'desc', name: 'asc' })
	 *   .all();
	 *
	 * // Array form - advanced with nulls handling
	 * orm.select('users')
	 *   .orderBy([{ column: 'created_at', direction: 'desc', nulls: 'last' }])
	 *   .all();
	 * ```
	 */
	orderBy(
		field: PlainOrder<TSource>,
		direction?: SortDirection,
		options?: { nulls?: import('./types.js').NullsPosition },
	): QueryBuilder<TResult, TInput, TSource>;
	orderBy(
		fields: OrderNames<Names<TSource['names'] | TSource['outputs']>>,
	): QueryBuilder<TResult, TInput, TSource>;
	orderBy(
		specs: readonly (Omit<OrderBySpec, 'column'> & {
			readonly column:
				| TSource['names']
				| TSource['outputs']
				| `${string}.${string}`
				| Exclude<OrderByLeaf, string | ExpressionRef | ExpressionSpec>
				| ((ExpressionRef | ExpressionSpec) & OrderReads<TSource>);
		})[],
	): QueryBuilder<TResult, TInput, TSource>;
	orderBy(
		expr: ExpressionRef & OrderReads<TSource>,
		direction?: SortDirection,
		options?: { nulls?: import('./types.js').NullsPosition },
	): QueryBuilder<TResult, TInput, TSource>;
	orderBy(
		expr: ExpressionSpec & OrderReads<TSource>,
		direction?: SortDirection,
		options?: { nulls?: import('./types.js').NullsPosition },
	): QueryBuilder<TResult, TInput, TSource>;
	/**
	 * Order by an expression, a `ColumnRef` (kept qualified), a `SubqueryExpression`, a schema
	 * `ref()` or an output-column position (a positive integer). ADR 0011.
	 */
	orderBy(
		leaf:
			| Exclude<OrderByLeaf, string | ExpressionRef | ExpressionSpec>
			| (ExpressionSpec & OrderReads<TSource>),
		direction?: SortDirection,
		options?: { nulls?: import('./types.js').NullsPosition },
	): QueryBuilder<TResult, TInput, TSource>;
	orderBy<const F extends string>(
		field: OrderName<TSource, F>,
		direction?: SortDirection,
		options?: { nulls?: import('./types.js').NullsPosition },
	): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Limit the number of results returned.
	 *
	 * @param count - Maximum number of rows to return
	 * @returns A new QueryBuilder with the limit applied
	 *
	 * @example
	 * ```typescript
	 * // Get first 10 users
	 * orm.select('users').limit(10).all();
	 *
	 * // Pagination with limit and offset
	 * orm.select('users')
	 *   .orderBy('id')
	 *   .limit(20)
	 *   .offset(40)
	 *   .all();
	 * ```
	 */
	limit(count: number): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Skip a number of results (for pagination).
	 *
	 * @param count - Number of rows to skip
	 * @returns A new QueryBuilder with the offset applied
	 *
	 * @example
	 * ```typescript
	 * // Skip first 20 results
	 * orm.select('users').offset(20).all();
	 *
	 * // Pagination: page 3 with 10 items per page
	 * orm.select('users')
	 *   .orderBy('id')
	 *   .limit(10)
	 *   .offset(20)
	 *   .all();
	 * ```
	 */
	offset(count: number): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Filter the root entity records.
	 *
	 * Supports two syntax forms:
	 * 1. WhereIntent (from filter helpers): `where(eq('status', 'active'))`
	 * 2. Object filter (Prisma-like): `where({ status: 'active' })`
	 *
	 * Object filter syntax:
	 * - Simple equality: `{ status: 'active' }` → `eq('status', 'active')`
	 * - Operators: `{ age: { $gt: 18 } }` → `gt('age', 18)`
	 * - Multiple fields: `{ a: 1, b: 2 }` → `and(eq('a', 1), eq('b', 2))`
	 * - Null check: `{ deletedAt: null }` → `isNull('deletedAt')`
	 *
	 * @param condition - Where condition (WhereIntent or object filter)
	 * @returns A new QueryBuilder with the filter applied
	 *
	 * @example
	 * ```typescript
	 * // Using filter helpers (legacy)
	 * orm.select('users').where(eq('status', 'active'))
	 *
	 * // Using object syntax (new)
	 * orm.select('users').where({ status: 'active' })
	 *
	 * // With operators
	 * orm.select('users').where({ age: { $gte: 18, $lt: 65 } })
	 *
	 * // Multiple conditions (implicit AND)
	 * orm.select('users').where({ active: true, role: 'admin' })
	 * ```
	 */
	// A dynamically named source has no known input row to constrain its filter.
	where<O = never>(
		condition:
			| QueryCondition<
					TSource['names'] | TSource['aliases'],
					TSource['ranges'],
					AllNames<TSource['db']>,
					O
			  >
			| ObjectFilter<FilterRow<TInput, TSource>>,
	): QueryBuilder<
		TResult,
		TInput,
		With<TSource, never, TSource['ranges'], TSource['outer'] | O>
	>;

	/**
	 * Add an explicit SQL JOIN clause to the query (non-hydrating, flat result).
	 *
	 * Two modes based on whether `opts.on` is provided:
	 * - **Relation mode** (no `on`): FK auto-resolved from the model, like `include` but flat. A dotted relation
	 *   path joins one range per relation, each correlated to the previous one on its declared keys.
	 * - **Table mode** (`on` required): Explicit table + ON condition. Use `as` for self-joins.
	 *
	 * @param relationOrTable - Relation name or dotted relation path (FK mode) or table name (explicit mode)
	 * @param opts - Optional join configuration
	 * @param opts.type - Join type: `'inner'` (default) or `'left'`, applied to every hop of a path
	 * @param opts.on - ON condition (required for table mode, absent for relation mode)
	 * @param opts.as - Alias for the joined table (required for self-joins). In relation mode, a string names the
	 *   last hop and a list names every hop; unnamed hops are aliased by their path prefix joined with `_`.
	 * @returns A new QueryBuilder with the join appended
	 *
	 * @example
	 * ```typescript
	 * // Relation mode — FK auto-resolved
	 * orm.from(calls).join('caller')
	 * orm.from(calls).join('callerFile', { type: 'left' })
	 * // Relation path — JOIN symbols AS callee …, JOIN files AS callee_file ON callee.file_id = callee_file.id
	 * orm.from(calls).join('callee.file', { type: 'left' })
	 * orm.from(calls).join('callee.file', { as: ['c', 'cf'] })
	 *
	 * // Table mode — explicit ON condition
	 * orm.from(embeddings).join('embeddings', {
	 *   on: lt(ref('embeddings.id'), ref('e2.id')),
	 *   as: 'e2',
	 *   type: 'inner',
	 * })
	 * ```
	 */
	join<
		const T extends string,
		const A extends string | readonly string[] = never,
	>(
		relationPath: T,
		opts?: {
			type?: 'inner' | 'left';
			as?: A;
			on?: never;
		},
	): QueryBuilder<
		TResult,
		TInput,
		With<
			TSource,
			never,
			TSource['ranges'],
			TSource['outer'],
			TSource['aliases'] | RelationAliases<T, A>
		>
	>;
	/**
	 * Join a BatchValuesRef (unnest-backed virtual table) with an explicit ON condition.
	 *
	 * @param batchRef - A BatchValuesRef created via `orm.batchValues(...)`
	 * @param opts - Must include `on` condition; optionally `type` and `as`
	 * @returns A new QueryBuilder with the batch join appended
	 */
	join(
		batchRef: import('./batch-values.js').BatchValuesRef,
		opts: { type?: 'inner' | 'left'; on: WhereIntent; as?: string },
	): QueryBuilder<TResult, TInput, TSource>;
	join<const T extends string, const A extends string = T>(
		table: T,
		opts: {
			type?: 'inner' | 'left';
			as?: A;
			on: JoinCondition<TSource, T, NoInfer<A>>;
		},
	): QueryBuilder<
		TResult,
		TInput,
		With<
			TSource,
			never,
			TSource['ranges'] & RangeMap<A, JoinedRow<TSource, T>>,
			TSource['outer'],
			TSource['aliases'] | KnownAlias<A>,
			TSource['projection'],
			TSource['grouped'],
			TSource['aggregates'],
			NamesAfterJoin<TSource, T>
		>
	>;
	/** Options that choose between the two modes. The type keeps what both of them give. */
	join<const T extends string, const A extends string = T>(
		relationOrTable: T,
		opts: {
			type?: 'inner' | 'left';
			as?: A;
			on?: JoinCondition<TSource, T, NoInfer<A>>;
		},
	): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Set a relation hint for this query: an include written with this name and
	 * without `via` uses the given relation.
	 *
	 * @param target - The name written in `include()`
	 * @param relation - The declared relation to use
	 * @returns A new QueryBuilder with the hint added
	 *
	 * @example
	 * ```typescript
	 * orm.select('users')
	 *   .withRelationHint('posts', 'authoredPosts')
	 *   .include('posts')  // Uses 'authoredPosts' relation
	 *   .plan();
	 * ```
	 */
	withRelationHint(
		target: string,
		relation: string,
	): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Override plan options for this specific query.
	 * Merges with global planOptions from createOrm(), with per-query values taking precedence.
	 *
	 * @param options - Plan options to apply to this query
	 * @returns A new QueryBuilder with the plan options applied
	 *
	 * @example
	 * ```typescript
	 * orm.select('users')
	 *   .withPlanOptions({ defaultIncludeStrategy: 'json_agg', maxIncludeDepth: 3 })
	 *   .include('posts')
	 *   .all();
	 * ```
	 */
	withPlanOptions(options: PlanOptions): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Disable default filters (e.g., soft delete) for this query.
	 * Use when you need to query deleted/inactive records.
	 *
	 * Default filters are defined at schema level using the `defaultFilters` option
	 * in `schema()`. They are applied automatically to the root of a query-builder SELECT unless disabled.
	 *
	 * @returns A new QueryBuilder with default filters disabled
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
	withoutDefaultFilters(): QueryBuilder<TResult, TInput, TSource>;

	/**
	 * Combine with another query using UNION (deduplicates rows).
	 *
	 * Both queries must select compatible columns.
	 *
	 * @param other - The query to union with
	 * @returns A SetOperationBuilder for further chaining or execution
	 *
	 * @example
	 * ```typescript
	 * const result = await orm.select('employees')
	 *   .union(orm.select('contractors'))
	 *   .all();
	 * // SQL: (SELECT ...) UNION (SELECT ...)
	 * ```
	 */
	union(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	union(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/**
	 * Combine with another query using UNION ALL (keeps duplicate rows).
	 *
	 * @param other - The query to union with
	 * @returns A SetOperationBuilder for further chaining or execution
	 *
	 * @example
	 * ```typescript
	 * const result = await orm.select('employees')
	 *   .unionAll(orm.select('contractors'))
	 *   .all();
	 * // SQL: (SELECT ...) UNION ALL (SELECT ...)
	 * ```
	 */
	unionAll(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	unionAll(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/**
	 * Combine with another query using INTERSECT (rows present in both).
	 *
	 * @param other - The query to intersect with
	 * @returns A SetOperationBuilder for further chaining or execution
	 *
	 * @example
	 * ```typescript
	 * const result = await orm.select('active_users')
	 *   .intersect(orm.select('verified_users'))
	 *   .all();
	 * // SQL: (SELECT ...) INTERSECT (SELECT ...)
	 * ```
	 */
	intersect(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	intersect(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/**
	 * Combine with another query using INTERSECT ALL (rows present in both, with duplicates).
	 *
	 * @param other - The query to intersect with
	 * @returns A SetOperationBuilder for further chaining or execution
	 */
	intersectAll(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	intersectAll(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/**
	 * Combine with another query using EXCEPT (rows in this query but not in other).
	 *
	 * @param other - The query to subtract
	 * @returns A SetOperationBuilder for further chaining or execution
	 *
	 * @example
	 * ```typescript
	 * const result = await orm.select('all_users')
	 *   .except(orm.select('banned_users'))
	 *   .all();
	 * // SQL: (SELECT ...) EXCEPT (SELECT ...)
	 * ```
	 */
	except(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	except(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/**
	 * Combine with another query using EXCEPT ALL (rows in this query but not in other, with duplicates).
	 *
	 * @param other - The query to subtract
	 * @returns A SetOperationBuilder for further chaining or execution
	 */
	exceptAll(other: SameRowOperand<TResult>): SetOperationBuilder<TResult>;
	exceptAll(other: SetOperand): SetOperationBuilder<CombinedRow<TResult>>;

	/**
	 * Generate the execution plan for this query.
	 *
	 * @returns The plan report with decisions, warnings, and query intent
	 * @throws {RelationNotFoundError} When a name is not a relation of its table
	 */
	plan(): PlanReport;

	/**
	 * Get the complete dump for this query including plan, SQL, and parameters.
	 *
	 * Provides full observability without executing the query.
	 * Requires `db` to be configured in createOrm() options.
	 *
	 * @returns The complete dump with plan, sql, params, and meta
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const dump = orm.select('products')
	 *   .where(eq('active', true))
	 *   .dump();
	 *
	 * console.log(dump.sql);       // SELECT * FROM products WHERE active = $1
	 * console.log(dump.params);    // [true]
	 * console.log(dump.plan);      // { rootTable: 'products', decisions: [...] }
	 * console.log(dump.meta);      // { tenant: 'acme', compiledAt: Date }
	 * ```
	 */
	dump(meta?: DumpMetaInput): Dump;

	/**
	 * Ask the database for the plan of the read `.all()` would send: same pool,
	 * client or transaction, schema, parameters and `beforeQuery` hooks.
	 *
	 * The read runs only with `analyze: true`. The plan is text by default;
	 * `format: 'json'` returns it as data, in the database's own shape.
	 *
	 * @throws {ExecutionError} If the adapter cannot explain a read
	 *
	 * @example
	 * ```typescript
	 * const plan = await orm.select('employees').where(eq('managerId', 3)).explain();
	 * ```
	 */
	explain(
		options?: ExplainReadOptions & { readonly format?: 'text' },
	): Promise<string>;
	explain(options?: ExplainReadOptions): Promise<unknown>;

	/**
	 * Check whether any matching rows exist.
	 *
	 * Compiles to `SELECT EXISTS(SELECT 1 FROM ... WHERE ...)`.
	 * Strips `orderBy`; every include is kept and compiled exactly as for the
	 * full query — nothing is pruned. The `SELECT 1` wrap then discards the
	 * target list, so target-list hydration (the default `json_agg`) vanishes
	 * for free while FROM joins (`inner`/`left`/`lateral`/`cte`, incl. recursive)
	 * ride along and filter/multiply the root rows just as they would in the full
	 * query. `groupBy`, `having`, and `offset` are preserved (they affect the
	 * result). A recursive include therefore builds its CTE here (and throws on a
	 * dialect without `supportsRecursiveCTE`) rather than a cheaper shortcut.
	 *
	 * Requires `db` to be configured in createOrm() options.
	 *
	 * @returns Promise resolving to `true` if at least one row matches, `false` otherwise
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const hasActive = await orm.select('users')
	 *   .where(eq('active', true))
	 *   .exists();
	 * // → true | false
	 * ```
	 */
	exists(): Promise<boolean>;

	/**
	 * Get the SQL dump for an existence check without executing.
	 *
	 * Same as exists() but returns the Dump instead of executing the query.
	 *
	 * @returns The complete dump with plan, sql, params, and meta
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const dump = orm.select('users')
	 *   .where(eq('active', true))
	 *   .existsDump();
	 * // dump.sql → 'SELECT EXISTS(SELECT 1 FROM "users" AS "t0" WHERE ...)'
	 * ```
	 */
	existsDump(): Dump;

	/**
	 * Execute the query and return all matching rows.
	 *
	 * Semantic alias for all() - use for clearer intent in code.
	 * Requires `db` to be configured in createOrm() options.
	 *
	 * @returns Promise resolving to array of rows (may be empty)
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const products = await orm.select('products')
	 *   .where(eq('active', true))
	 *   .execute();
	 * ```
	 */
	execute(): Promise<TResult[]>;

	/**
	 * Execute the query and return all matching rows.
	 *
	 * Requires `db` to be configured in createOrm() options.
	 *
	 * @returns Promise resolving to array of rows (may be empty)
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const users = await orm.select('users')
	 *   .where(eq('status', 'active'))
	 *   .all();
	 * ```
	 */
	all(): Promise<TResult[]>;

	/**
	 * Execute the query and return the first matching row.
	 *
	 * Requires `db` to be configured in createOrm() options.
	 *
	 * @returns Promise resolving to first row or undefined if none
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const user = await orm.select('users')
	 *   .where(eq('id', 1))
	 *   .first();
	 * ```
	 */
	first(): Promise<TResult | undefined>;

	/**
	 * Execute the query and return the first matching row, or throw if none.
	 *
	 * Requires `db` to be configured in createOrm() options.
	 *
	 * @returns Promise resolving to first row
	 * @throws {NotFoundError} If no rows match
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const user = await orm.select('users')
	 *   .where(eq('id', 1))
	 *   .firstOrThrow();
	 * ```
	 */
	firstOrThrow(): Promise<TResult>;

	/**
	 * Execute the query and stream results row by row.
	 *
	 * Requires PostgreSQL with pg-cursor installed.
	 * Breaking out of the loop early releases the connection.
	 *
	 * Requires `db` to be configured in createOrm() options.
	 *
	 * @param options - Stream options (chunkSize, onStart callback)
	 * @returns AsyncIterableIterator for row-by-row iteration
	 * @throws {ExecutionError} If db is not configured
	 * @throws {MissingDependencyError} If pg-cursor not installed
	 * @throws {UnsupportedOperationError} If streaming not supported by dialect
	 *
	 * @example
	 * ```typescript
	 * for await (const user of orm.select('users').stream()) {
	 *   console.log(user.name);
	 *   if (shouldStop) break; // Connection released automatically
	 * }
	 * ```
	 */
	stream(options?: StreamOptions): AsyncIterableIterator<TResult>;

	/**
	 * Execute the query with offset-based pagination.
	 *
	 * Returns the data for the requested page along with pagination metadata.
	 * By default, includes a COUNT query to determine total pages.
	 *
	 * @param options - Pagination options (page, perPage, withCount)
	 * @returns Promise resolving to paginated result with data and metadata
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const result = await orm.select('users')
	 *   .where(eq('active', true))
	 *   .orderBy('created_at', 'desc')
	 *   .paginate({ page: 2, perPage: 20 });
	 *
	 * // result = {
	 * //   data: User[],
	 * //   pagination: { page: 2, perPage: 20, total: 100, totalPages: 5, hasNextPage: true, hasPrevPage: true }
	 * // }
	 * ```
	 */
	paginate(options?: PaginateOptions): Promise<PaginatedResult<TResult>>;

	/**
	 * Execute the query with cursor-based pagination.
	 *
	 * Returns the data along with cursors for navigating to next/previous pages.
	 * Requires an orderBy clause to ensure stable ordering.
	 *
	 * @param options - Cursor pagination options (cursor, limit, direction)
	 * @returns Promise resolving to cursor-paginated result
	 * @throws {ExecutionError} If db is not configured
	 * @throws {InvalidOperationError} If the query has no orderBy clause after its
	 *   beforeQuery hooks, or if the adapter does not declare that it returns the database
	 *   values that order the page
	 *
	 * @example
	 * ```typescript
	 * // First page
	 * const page1 = await orm.select('users')
	 *   .orderBy('id')
	 *   .cursorPaginate({ limit: 20 });
	 *
	 * // Next page
	 * const page2 = await orm.select('users')
	 *   .orderBy('id')
	 *   .cursorPaginate({ cursor: page1.nextCursor, limit: 20 });
	 * ```
	 */
	cursorPaginate(
		options?: CursorPaginateOptions,
	): Promise<CursorPaginatedResult<TResult>>;

	/**
	 * Find a single record by its primary key.
	 *
	 * Shortcut for `.where(eq('id', value)).first()` for simple PKs,
	 * or `.where(and(eq('a', 1), eq('b', 2))).first()` for composite PKs.
	 *
	 * @param value - Simple PK value (string | number) or composite PK object
	 * @returns Promise resolving to the record or undefined if not found
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * // Simple primary key
	 * const user = await orm.select('users').byId(42);
	 *
	 * // Composite primary key
	 * const orderLine = await orm.select('order_lines').byId({
	 *   orderId: 1,
	 *   productId: 42
	 * });
	 * ```
	 */
	byId(
		value: string | number | Record<string, unknown>,
	): Promise<TResult | undefined>;

	/**
	 * Find a single record by its primary key, or throw if not found.
	 *
	 * @param value - Simple PK value (string | number) or composite PK object
	 * @returns Promise resolving to the record
	 * @throws {NotFoundError} If no record found
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const user = await orm.select('users').byIdOrThrow(42);
	 * ```
	 */
	byIdOrThrow(
		value: string | number | Record<string, unknown>,
	): Promise<TResult>;

	/**
	 * Find multiple records by their primary keys.
	 *
	 * Shortcut for `.where(inArray('id', values)).all()`.
	 * Only supports simple (non-composite) primary keys.
	 *
	 * @param values - Array of primary key values
	 * @returns Promise resolving to array of records (may be empty)
	 * @throws {ExecutionError} If db is not configured
	 *
	 * @example
	 * ```typescript
	 * const users = await orm.select('users').byIds([1, 2, 3]);
	 * ```
	 */
	byIds(values: readonly (string | number)[]): Promise<TResult[]>;
}

/**
 * A query given to the library, known by the names of its methods and its rows:
 * the compiler does not compare the methods again for each query.
 */
export type GivenQuery<TRow = unknown> = {
	readonly [K in Exclude<keyof QueryBuilder & string, 'all'>]: unknown;
} & { all(): Promise<TRow[]> };

/** Any query whose rows are `TRow`, whatever it reads: the type of a parameter that takes a query. */
// biome-ignore lint/suspicious/noExplicitAny: whatever it reads and filters
export type AnyQueryBuilder<TRow = any> = QueryBuilder<TRow, any, any>;
