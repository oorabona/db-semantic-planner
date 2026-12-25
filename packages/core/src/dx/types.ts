import { EXPRESSION_BRAND } from '@dbsp/types';
import type { OrderByLeaf } from './coerce.js';
import type { PredicateRef } from './expressions.js';
import type { RefDefinition } from './schema.js';
import type { ColumnRef } from './table-ref.js';
/**
 * @fileoverview Core DX layer type definitions.
 *
 * Contains shared types used across the query builder, ORM instance,
 * and other DX components: column specs, ordering, includes, hierarchy, etc.
 *
 * Split files are re-exported for backward compatibility:
 * - pagination-types.ts: Pagination and streaming types
 * - query-builder-types.ts: QueryBuilder interface
 * - orm-instance-types.ts: OrmInstance and OrmOptions
 *
 * @module types
 * @since DX-001
 */

import type {
	ExpressionIntent,
	IncludeIntent,
	IncludeOrderByIntent,
	SelectIntent,
	WhereIntent,
} from '../intent-ast.js';

// ============================================================================
// Re-exports from split files (backward compatibility)
// ============================================================================

export type {
	OrmInstance,
	OrmInstanceInternal,
	OrmOptions,
	OrmOptionsWithAdapter,
	OrmOptionsWithModel,
	SelectExpressionResult,
} from './orm-instance-types.js';
export type {
	CursorPaginatedResult,
	CursorPaginateOptions,
	PaginatedResult,
	PaginateOptions,
	StreamOptions,
} from './pagination-types.js';
export type {
	AnyQueryBuilder,
	DumpMetaInput,
	QueryBuilder,
} from './query-builder-types.js';

// ============================================================================
// Expression & Column Types
// ============================================================================

/**
 * A wrapper around an ExpressionIntent that marks it for use in columns().
 * The expression symbol marker allows runtime detection of expression vs string columns.
 *
 * Create these using helper functions like coalesce() or raw().
 */
export interface ExpressionSpec {
	readonly [EXPRESSION_BRAND]: true;
	readonly intent: ExpressionIntent;
}

/**
 * An ExpressionSpec that carries its alias as a phantom type parameter.
 * This allows .columns() to extend the result type with the aliased property.
 *
 * Created by relationColumn(relation, column, alias) when the alias is a
 * string literal — TypeScript captures the exact string type, enabling
 * .columns() to extend TResult with { [alias]: TValue }.
 *
 * @typeParam TAlias - The string literal type of the alias
 * @typeParam TValue - The value type (defaults to unknown)
 * @internal
 */
export interface AliasedExprColumn<TAlias extends string, TValue = unknown>
	extends ExpressionSpec {
	/** @internal phantom brand — never set at runtime */
	readonly __alias: TAlias;
	/** @internal phantom brand — never set at runtime */
	readonly __value: TValue;
}

/** One entry of `columns()`: a name, an expression or a column reference. */
export type ProjectionEntry<TResult> =
	| (keyof TResult & string)
	| (string & {})
	| ExpressionSpec
	| ColumnRef<string, string, unknown>
	| RefDefinition;

/** `all`: not called; `none`: `columns([])`; `some`: columns or expressions. */
/** `'star'`: outputs that the type cannot list, from a star or an alias in a variable. `'every'`: a list that names each column of the table. */
export type Projection = 'all' | 'none' | 'some' | 'every' | 'star';

/**
 * What a query reads: the name of its table and the full row of that table.
 * A projection replaces the row of the result, never the source.
 * @internal
 */
export interface RowSource<
	TTable extends string = string,
	TRow = unknown,
	TNames extends string = string,
	TRanges = any,
	TDb = unknown,
	TProjection extends Projection = any,
	TOuter = unknown,
	TOutputs extends string = string,
	TAliases extends string = any,
	TGrouped = any,
	TAggregates = any,
> {
	readonly table: TTable;
	readonly row: TRow;
	/** The unqualified names of the table read. */
	readonly names: TNames;
	/** The qualified names of the ranges this type knows. */
	readonly ranges: TRanges;
	readonly db: TDb;
	/** Which columns `columns()` chose. */
	readonly projection: TProjection;
	readonly outer: TOuter;
	/** The names the projection gives to its outputs. */
	readonly outputs: TOutputs;
	/** The table and aliases, each readable as a whole row. */
	readonly aliases: TAliases;
	/** The columns given to `groupBy()`, names or references. */
	readonly grouped: TGrouped;
	/** The keys the aggregates add to the row. */
	readonly aggregates: TAggregates;
}

/** `T` when it is one known name; `never` for `string`, a pattern or a union. */
type OneName<T> = [T] extends [string]
	? IsUnion<T> extends false
		? // biome-ignore lint/complexity/noBannedTypes: only an index signature accepts an empty object
			{} extends Record<T, 1>
			? never
			: T
		: never
	: never;

/** `TTable` when it is certainly the table the query reads, else `never`. */
type SourceTable<TSource extends RowSource, TTable> = [
	OneName<TTable>,
] extends [never]
	? never
	: [TSource['table']] extends [TTable]
		? TTable
		: never;

/** A name the type knows; `null` for an open or empty one. */
type KnownName<T extends string> = T extends ''
	? null
	: // biome-ignore lint/complexity/noBannedTypes: only an index signature accepts an empty object
		{} extends Record<T, 1>
		? null
		: T;

/** Every column of the table: not the string `'*'`, which can be an alias. */
declare const EVERY_COLUMN: unique symbol;
type EveryColumn = typeof EVERY_COLUMN;

/**
 * The key an entry adds to the row: `EveryColumn` for all of them, and
 * `null` when it adds none the type can tell. The database names an expression
 * without an alias, and an empty alias is not written in the SQL. A `ref()` is
 * known when it names a column of the table the query reads.
 */
type EntryKey<TSource extends RowSource, E> = E extends string
	? E extends keyof TSource['row']
		? E extends '*'
			? string extends keyof TSource['row']
				? EveryColumn
				: E
			: E
		: KnownName<E> extends null
			? EveryColumn | null
			: EveryColumn
	: E extends AliasedExprColumn<infer TAlias>
		? KnownName<TAlias>
		: E extends { readonly _alias: infer TAlias extends string }
			? KnownName<TAlias>
			: E extends ColumnRef<string, infer TColumn, unknown>
				? KnownName<TColumn>
				: E extends RefDefinition<infer TTarget>
					? RefColumn<TSource, TTarget>
					: null;

type TableOf<TTarget extends string> =
	TTarget extends `${infer TTable}.${string}` ? TTable : string;

/** The column a `ref()` names; `null` when it may name one of another table. */
type RefColumn<TSource extends RowSource, TTarget extends string> = [
	SourceTable<TSource, TableOf<TTarget>>,
] extends [never]
	? null
	: TTarget extends `${string}.${infer TColumn}`
		? TColumn extends keyof TSource['row']
			? TColumn
			: null
		: null;

type IsUnion<T, TAll = T> = [T] extends [never]
	? false
	: T extends T
		? [TAll] extends [T]
			? false
			: true
		: never;

/** A column of another table comes from a join, which can yield `null`. */
type EntryValue<TSource extends RowSource, E> =
	E extends AliasedExprColumn<string, infer TValue>
		? TValue
		: E extends ColumnRef<infer TTable, string, infer TValue>
			? [SourceTable<TSource, TTable>] extends [never]
				? TValue | null
				: TValue
			: E extends RefDefinition
				? TSource['row'][EntryKey<TSource, E> & keyof TSource['row']]
				: unknown;

/** The columns of the table behind keys that can include `EveryColumn`. */
type ColumnKeys<TRow, TKey> = EveryColumn extends TKey
	? keyof TRow
	: Extract<TKey, keyof TRow>;

/** The columns that the names of a list select. */
type NamedColumns<TSource extends RowSource, E> = ColumnKeys<
	TSource['row'],
	EntryKey<TSource, Extract<E, string>>
>;

/** A key that several entries can add has the value of any of them. */
type EntriesRow<TSource extends RowSource, E> = [E] extends [string]
	? Pick<TSource['row'], NamedColumns<TSource, E>>
	: Pick<
			TSource['row'],
			Exclude<NamedColumns<TSource, E>, EntryKey<TSource, Exclude<E, string>>>
		> & {
			[Entry in Exclude<E, string> as Exclude<EntryKey<TSource, Entry>, null>]:
				| EntryValue<TSource, Entry>
				| TSource['row'][EntryKey<TSource, Entry> & NamedColumns<TSource, E>];
		};

/** The key of each entry that can only add that one, `null` for the others. */
type CertainKeys<
	TSource extends RowSource,
	TList extends readonly unknown[],
> = {
	[Index in keyof TList]: IsUnion<EntryKey<TSource, TList[Index]>> extends true
		? 'choice' & { readonly choice: true }
		: EntryKey<TSource, TList[Index]>;
}[number];

/** Makes optional the keys of `TRow` that are not in `TKeys`. */
type Certain<TRow, TKeys> = Pick<TRow, Extract<keyof TRow, TKeys>> &
	Partial<Omit<TRow, TKeys & string>>;

/**
 * The row of `columns(list)`. An empty list or `'*'` selects every column. A
 * name the type does not know has the same row type; the query is refused when
 * the table has no such column. A key is certain when an entry can
 * add no other. The keys of an entry chosen among several, or of a list of
 * unknown length, are optional.
 */
export type ProjectedRow<
	TSource extends RowSource,
	TList extends readonly unknown[],
> = unknown extends TSource['row']
	? TSource['row']
	: TList extends readonly []
		? TSource['row']
		: number extends TList['length']
			? Partial<EntriesRow<TSource, TList[number]>>
			: [
						Extract<CertainKeys<TSource, TList>, { readonly choice: true }>,
					] extends [never]
				? EntriesRow<TSource, TList[number]>
				: Certain<
						EntriesRow<TSource, TList[number]>,
						| CertainKeys<TSource, TList>
						| (EveryColumn extends CertainKeys<TSource, TList>
								? keyof TSource['row']
								: never)
					>;

/**
 * The key and value `coalesce(fields, alias)` adds. The key is optional when
 * the alias is chosen among several, and absent when the type cannot tell it.
 */
export type CoalescedColumn<
	TRow,
	TFields extends readonly unknown[],
	TAlias extends string,
> = [OneName<TAlias>] extends [never]
	? {
			[Key in Extract<KnownName<TAlias>, string>]?: CoalescedValue<
				TRow,
				TFields
			>;
		}
	: {
			[Key in Extract<KnownName<TAlias>, string>]: CoalescedValue<
				TRow,
				TFields
			>;
		};

/**
 * `null` stays possible unless one position can only hold a non-null field, in
 * each of the lists the fields can be.
 */
type CoalescedValue<
	TRow,
	TFields extends readonly unknown[],
> = TFields extends unknown
	?
			| NonNullable<TRow[TFields[number] & keyof TRow]>
			| ([Exclude<TFields[number], keyof TRow>] extends [never]
					? never
					: unknown)
			| (number extends TFields['length']
					? null extends TRow[TFields[number] & keyof TRow]
						? null
						: never
					: true extends {
								[Index in keyof TFields]: null extends TRow[TFields[Index] &
									keyof TRow]
									? false
									: true;
							}[number]
						? never
						: null)
	: never;

/**
 * A column specification - either a field name or an expression.
 *
 * @example
 * ```typescript
 * // Simple field
 * 'id'
 *
 * // Expression (via coalesce helper)
 * coalesce(['name_fr', 'name_en'], 'name')
 * ```
 */
export type ColumnSpec = string | ExpressionSpec;

/**
 * Type guard to check if a ColumnSpec is an ExpressionSpec.
 */
export function isExpressionSpec(spec: ColumnSpec): spec is ExpressionSpec {
	return (
		typeof spec === 'object' &&
		spec !== null &&
		EXPRESSION_BRAND in spec &&
		spec[EXPRESSION_BRAND] === true
	);
}

// ============================================================================
// Aggregate Types
// ============================================================================

/**
 * Options for aggregate functions.
 */
export interface AggregateOptions {
	/**
	 * Field to aggregate (required for SUM, AVG, MIN, MAX; optional for COUNT).
	 */
	readonly field?: string | ColumnRef<string, string, unknown>;
	/**
	 * Alias for the result column.
	 */
	readonly as?: string;
}

// ============================================================================
// Relation Hints
// ============================================================================

/**
 * Mapping of target table to preferred relation name.
 * Used to resolve ambiguous relations automatically.
 *
 * @example
 * ```typescript
 * const hints: RelationHints = {
 *   posts: 'authoredPosts',  // When including 'posts', use 'authoredPosts' relation
 * };
 * ```
 */
export type RelationHints = Readonly<Record<string, string>>;

// ============================================================================
// OrderBy Shorthand Types (DX-024)
// ============================================================================

/**
 * Sort direction for orderBy (re-exported from @dbsp/types).
 */
import type { SortDirection } from '@dbsp/types';

export type { SortDirection } from '@dbsp/types';

/**
 * Where to place NULL values in sort order.
 */
export type NullsPosition = 'first' | 'last';

/**
 * Object form for orderBy - map of field to direction.
 *
 * @example
 * ```typescript
 * { created_at: 'desc', name: 'asc' }
 * ```
 */
export type OrderByRecord = Readonly<Record<string, SortDirection>>;

/**
 * Advanced orderBy specification with nulls handling.
 *
 * @example
 * ```typescript
 * { column: 'created_at', direction: 'desc', nulls: 'last' }
 * ```
 */
export interface OrderBySpec {
	readonly column: OrderByLeaf;
	readonly direction?: SortDirection;
	readonly nulls?: NullsPosition;
}

/**
 * All valid orderBy input types.
 */
export type OrderByInput =
	| OrderByLeaf // Single: 'field', a ColumnRef, an expression, a position
	| OrderByRecord // Object: { field: 'desc' }
	| readonly OrderBySpec[]; // Array: [{ column, direction, nulls }]

// ============================================================================
// Include Types
// ============================================================================

/**
 * Options for the include() method on QueryBuilder.
 * Maps to IncludeIntent fields with developer-friendly naming.
 */
export interface IncludeOptions {
	/** Non-negative safe integer per-parent limit; json_agg/lateral only. */
	readonly limit?: IncludeIntent['limit'];
	/** Field-only total order: json_agg, or lateral with limit; join/CTE refuse. */
	readonly orderBy?: readonly IncludeOrderByIntent[];
	/**
	 * Explicit relation name for disambiguation.
	 * Use when multiple relations exist between same tables.
	 *
	 * @example
	 * ```typescript
	 * // User has authoredPosts and reviewedPosts relations to Post
	 * query('users').include('posts', { via: 'authoredPosts' })
	 * ```
	 */
	readonly via?: string;

	/**
	 * Added to the root WHERE. Accepted only when the include compiles as a join;
	 * other include strategies refuse it (#892).
	 */
	readonly where?: WhereIntent | PredicateRef;

	/**
	 * What columns to select from related records.
	 */
	readonly select?: SelectIntent;

	/**
	 * Nested includes for deep loading.
	 */
	readonly include?: readonly NestedInclude[];

	/**
	 * Join type for the include when using the 'join' strategy.
	 * - 'left' (default): LEFT JOIN — all root rows returned, NULL for unmatched relations
	 * - 'inner': INNER JOIN — only root rows WITH a matching related record are returned
	 *
	 * Forces the 'join' include strategy (overrides auto-selection).
	 * Recursive includes compile as a CTE and refuse join (#894).
	 *
	 * @example
	 * include('file', { join: 'inner' })
	 * // → INNER JOIN files ON files.id = symbols.file_id
	 */
	readonly join?: 'inner' | 'left';
}

/**
 * Options for recursive include traversal on self-referential relations.
 *
 * @example
 * ```typescript
 * // Traverse ancestors (nested format)
 * query('categories').where(eq('id', 5)).include('parent', {
 *   recursive: true,
 *   direction: 'ancestors'
 * })
 *
 * // Traverse descendants (flat format with depth)
 * query('categories').where(eq('id', 1)).include('children', {
 *   recursive: true,
 *   direction: 'descendants',
 *   flat: true,
 *   maxDepth: 10
 * })
 * ```
 */
export interface RecursiveIncludeOptions extends IncludeOptions {
	/**
	 * Enable recursive CTE traversal.
	 * MUST be `true` when using recursive options.
	 */
	readonly recursive: true;

	/**
	 * Direction of traversal.
	 * - 'ancestors': Traverse up the hierarchy (parent → grandparent → ...)
	 * - 'descendants': Traverse down the hierarchy (children → grandchildren → ...)
	 *
	 * REQUIRED when `recursive: true`.
	 */
	readonly direction: 'ancestors' | 'descendants';

	/**
	 * Output format.
	 * - false (default): Nested object structure (parent: { parent: { ... } })
	 * - true: Flat array with depth field ([{ id: 2, depth: 1 }, { id: 1, depth: 2 }])
	 *
	 * The property retains the requested include name in every mode (parent, children, or an alias).
	 */
	readonly flat?: boolean;

	/**
	 * Exclude the source node from results.
	 * @default false
	 */
	readonly omitSelf?: boolean;

	/**
	 * Maximum traversal depth.
	 * @default 100 (safety limit)
	 */
	readonly maxDepth?: number;

	/**
	 * Include depth column in results.
	 * Automatically true when flat=true.
	 */
	readonly includeDepth?: boolean;
}

/**
 * Union type for include options: regular or recursive.
 */
export type IncludeOptionsWithRecursive =
	| IncludeOptions
	| RecursiveIncludeOptions;

/**
 * Include with relation name for nested includes.
 * Used when building nested include hierarchies.
 */
export interface NestedInclude extends IncludeOptions {
	/**
	 * The relation name or target table for this nested include.
	 */
	readonly relation: string;
}

// ============================================================================
// Hierarchy Types (DX-022)
// ============================================================================

/**
 * Options for hierarchy traversal shortcuts (ancestors, descendants, subtree).
 */
export interface HierarchyOptions {
	/**
	 * The column that references the parent node (for adjacency list pattern).
	 * @example 'parentCategoryId', 'parentId', 'managerId'
	 */
	readonly parentId: string;

	/**
	 * The column that identifies a node (default: 'id').
	 */
	readonly nodeId?: string;

	/**
	 * Optional CTE name (default: auto-generated based on table name).
	 */
	readonly cteName?: string;
}

/**
 * Options for listAncestors/listDescendants methods (DX-022).
 * These methods execute immediately and return flat arrays.
 */
export interface ListHierarchyOptions {
	/**
	 * The self-referencing foreign key column to follow, as declared in the
	 * schema. On a table with several self-references it selects the
	 * hierarchy; a column that is not a single-column self-referencing foreign
	 * key with a relation in the direction asked is refused with the columns
	 * that are.
	 * @example 'parentCategoryId', 'parentId', 'managerId'
	 */
	readonly parentId: string;

	/**
	 * The column that identifies a node (default: 'id').
	 */
	readonly nodeId?: string;

	/**
	 * Maximum depth to traverse (default: 100).
	 */
	readonly maxDepth?: number;
}
