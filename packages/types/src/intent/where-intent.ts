/**
 * @module intent/where-intent
 * Where intent types for filter conditions.
 */

import type { ColumnListInput } from '../column-list.js';
import type { RangeValue } from '../shared/utils.js';
import type {
	ExpressionIntent,
	ParamIntent,
	StandaloneWhereExpressionIntent,
} from './expression-intent.js';
import type { ComparisonOperator, NullOperator } from './operators.js';
import type { QueryIntent } from './query-intent.js';
import type { RecursiveExistsOptions } from './recursive-types.js';

export type { RangeValue };

// ============================================================================
// Where Intent - Filter Conditions
// ============================================================================

/**
 * The row a name in a condition is read from, by its distance: 0 is the row
 * the condition tests, 1 the row the nearest quantifier starts from, 2 the one
 * the next quantifier out starts from. Every quantifier counts.
 */
export interface WhereFieldRow {
	readonly row?: number;
	/**
	 * The name was written without the alias of a quantifier, so its first word
	 * can be the table of a row; that row is then read instead of `row`.
	 */
	readonly rowByName?: true;
}

/**
 * Typed field reference for cross-table column comparisons in relation filters.
 *
 * When using aliased relation filters like `some(orders as o, o.total > minOrder)`,
 * the RHS `minOrder` is a reference to the parent table's column, not a literal value.
 * FieldRef captures this distinction so the adapter can compile it as a column reference
 * instead of a parameterized value.
 *
 * @example
 * // some(rel as r, r.col > bareCol) → value: { kind: 'fieldRef', column: 'bareCol', scope: 'outer', row: 1 }
 * // some(rel as r, r.col > r.otherCol) → value: { kind: 'fieldRef', column: 'otherCol', scope: 'inner' }
 * // some(a as x, some(b as y, y.f > x.g)) → value: { kind: 'fieldRef', column: 'g', scope: 'outer', row: 1 }
 */
export interface FieldRef extends WhereFieldRow {
	readonly kind: 'fieldRef';
	readonly column: string;
	readonly scope: 'inner' | 'outer';
	/** The name of an enclosing row, for a reference that carries no `row`. */
	readonly alias?: string;
}

/**
 * Type guard for FieldRef values
 */
export function isFieldRef(value: unknown): value is FieldRef {
	return (
		value !== null &&
		typeof value === 'object' &&
		(value as Record<string, unknown>).kind === 'fieldRef'
	);
}

/** A row a nested condition can read: its table or binding, and its alias. */
export interface PredicateScope {
	readonly table: string;
	readonly alias?: string | undefined;
}

/** The rows of a relation predicate's condition: the related one comes first. */
export function predicateScopes(
	node: WhereExistsIntent | WhereNotExistsIntent | WhereRelationFilterIntent,
	table: string,
	enclosing: readonly PredicateScope[],
): readonly PredicateScope[] {
	return [
		{ table, ...('alias' in node && { alias: node.alias }) },
		...enclosing,
	];
}

/**
 * The row a name is read from, as an index in `scopes`, and the relations and
 * column that follow. The first word of a `rowByName` name can be the table of
 * a row. As in SQL, an alias takes the place of that name, so the nearest row
 * of the table without an alias is read. A single row of the table is read even
 * if it has an alias; between several that each have one, the name is refused.
 *
 * A `rowByName` name of row 0 is written in a quantifier without an alias. It
 * reads the related row first: its own table, then its relations. A table
 * around it comes after.
 */
export function namedRow(
	name: string,
	{ row = 0, rowByName }: WhereFieldRow,
	scopes: readonly PredicateScope[],
	isRelation: (table: string, name: string) => boolean,
): {
	readonly row: number;
	readonly names: readonly string[];
	readonly byTable: boolean;
} {
	if (!Number.isInteger(row) || row < 0 || row >= scopes.length)
		throw new Error(
			`Column '${name}' is read from row ${String(row)}, and the condition has ${scopes.length}.`,
		);
	const names = name.split('.');
	const [first] = names as [string];
	const tested = scopes[0] as PredicateScope;
	if (
		rowByName &&
		names.length > 1 &&
		(row > 0 || tested.table === first || !isRelation(tested.table, first))
	) {
		const rest = names.slice(1);
		const named = scopes.flatMap(({ table, alias }, index) =>
			table === first ? [{ index, alias }] : [],
		);
		const found =
			named.find(({ alias }) => alias === undefined) ??
			(named.length === 1 ? named[0] : undefined);
		if (found) return { row: found.index, names: rest, byTable: true };
		if (named.length > 0) {
			const aliases = new Set(named.map(({ alias }) => alias));
			const advice =
				aliases.size < named.length
					? 'Give each of them its own alias, then write the one you mean.'
					: `Write the one you mean: ${[...aliases].map((alias) => `'${[alias, ...rest].join('.')}'`).join(' or ')}.`;
			throw new Error(
				`'${name}' can be read from ${named.length} rows of '${first}', and each of them has an alias. ${advice}`,
			);
		}
	}
	return { row, names, byTable: false };
}

/** The relations a condition's dotted `field` follows, and their first table. */
export function predicateFieldPath(
	node: WhereFieldRow & { readonly field: string },
	scopes: readonly PredicateScope[],
	isRelation: (table: string, name: string) => boolean,
): { readonly table: string; readonly relations: readonly string[] } {
	const { row, names } = namedRow(node.field, node, scopes, isRelation);
	const { table } = scopes[row] as PredicateScope;
	const relations = names.slice(0, -1);
	if (node.row === undefined && !node.rowByName && relations[0] === table)
		relations.shift();
	return { table, relations };
}

export interface WhereComparisonIntent extends WhereFieldRow {
	readonly kind: 'comparison';
	readonly field: string;
	/**
	 * Set when `field` came from a typed column ref reached through a relation
	 * (`orm.tables.nodes.parent.label`, or `c.parent.label` from a quantifier
	 * callback). Inside a relation predicate, quantifier callback or subquery
	 * body core resolves its path from the range the ref came from (#1014).
	 */
	readonly pathRef?: true;
	/**
	 * The model name of the table a TableRef-rooted `pathRef` path starts at
	 * (`nodes` for `orm.tables.nodes.parent.label`); a callback ref carries its
	 * callback's scope token instead.
	 */
	readonly pathTable?: string;
	readonly operator: ComparisonOperator;
	readonly value: unknown;
	/** JSON path extraction before comparison (e.g., data->'key' = 'val') */
	readonly jsonPath?: readonly (string | ParamIntent)[];
	/** JSON extraction mode: 'json' = ->, 'text' = ->> */
	readonly jsonMode?: 'json' | 'text';
}

/**
 * String filter: field like pattern
 */
export interface WhereLikeIntent extends WhereFieldRow {
	readonly kind: 'like';
	readonly field: string;
	/**
	 * Set when `field` came from a typed column ref reached through a relation
	 * (`orm.tables.nodes.parent.label`, or `c.parent.label` from a quantifier
	 * callback). Inside a relation predicate, quantifier callback or subquery
	 * body core resolves its path from the range the ref came from (#1014).
	 */
	readonly pathRef?: true;
	/**
	 * The model name of the table a TableRef-rooted `pathRef` path starts at
	 * (`nodes` for `orm.tables.nodes.parent.label`); a callback ref carries its
	 * callback's scope token instead.
	 */
	readonly pathTable?: string;
	readonly pattern: string | ParamIntent;
	/**
	 * Keys of a JSON value: the pattern matches the text that `->` then `->>`
	 * extract from `field` along them (`data ->> 'x' LIKE 'a%'`).
	 */
	readonly jsonPath?: readonly (string | ParamIntent)[];
	/** Case-insensitive matching */
	readonly caseInsensitive?: boolean;
	/** Escape character for LIKE pattern (e.g. '\\' to escape _ and %) */
	readonly escape?: string;
}

/**
 * Array filter: field in [values]
 */
/**
 * Array filter (values branch): field IN (v1, v2, ...)
 */
export interface WhereInValueIntent extends WhereFieldRow {
	readonly kind: 'in';
	readonly field: string;
	/**
	 * Set when `field` came from a typed column ref reached through a relation
	 * (`orm.tables.nodes.parent.label`, or `c.parent.label` from a quantifier
	 * callback). Inside a relation predicate, quantifier callback or subquery
	 * body core resolves its path from the range the ref came from (#1014).
	 */
	readonly pathRef?: true;
	/**
	 * The model name of the table a TableRef-rooted `pathRef` path starts at
	 * (`nodes` for `orm.tables.nodes.parent.label`); a callback ref carries its
	 * callback's scope token instead.
	 */
	readonly pathTable?: string;
	readonly values: readonly unknown[];
	readonly subquery?: never;
	readonly not?: boolean;
}

/**
 * Array filter (subquery branch): field IN (SELECT ...)
 */
export interface WhereInSubqueryIntent extends WhereFieldRow {
	readonly kind: 'in';
	readonly field: string;
	/**
	 * Set when `field` came from a typed column ref reached through a relation
	 * (`orm.tables.nodes.parent.label`, or `c.parent.label` from a quantifier
	 * callback). Inside a relation predicate, quantifier callback or subquery
	 * body core resolves its path from the range the ref came from (#1014).
	 */
	readonly pathRef?: true;
	/**
	 * The model name of the table a TableRef-rooted `pathRef` path starts at
	 * (`nodes` for `orm.tables.nodes.parent.label`); a callback ref carries its
	 * callback's scope token instead.
	 */
	readonly pathTable?: string;
	readonly subquery: QueryIntent;
	readonly values?: never;
	readonly not?: boolean;
}

/**
 * Array filter: field in [values] OR field IN (subquery)
 * XOR: exactly one of `values` or `subquery` must be present.
 */
export type WhereInIntent = WhereInValueIntent | WhereInSubqueryIntent;

/**
 * Array membership filter using PostgreSQL ANY() operator.
 * Compiles to: "col" = ANY($N::type[])
 */
export interface WhereAnyIntent extends WhereFieldRow {
	readonly kind: 'any';
	readonly field: string;
	/**
	 * Set when `field` came from a typed column ref reached through a relation
	 * (`orm.tables.nodes.parent.label`, or `c.parent.label` from a quantifier
	 * callback). Inside a relation predicate, quantifier callback or subquery
	 * body core resolves its path from the range the ref came from (#1014).
	 */
	readonly pathRef?: true;
	/**
	 * The model name of the table a TableRef-rooted `pathRef` path starts at
	 * (`nodes` for `orm.tables.nodes.parent.label`); a callback ref carries its
	 * callback's scope token instead.
	 */
	readonly pathTable?: string;
	readonly values: readonly unknown[] | ParamIntent;
}

/**
 * Operand accepted by range WHERE filters.
 * - RangeValue: for range-to-range operators (overlaps, contains, containedBy)
 * - string: ISO date/timestamp literals (e.g. '2025-01-15', '2025-01-15T08:00:00Z')
 * - number: integer/numeric point values (e.g. 50000 for salary_range @> 50000)
 * - boolean: rarely used but valid PostgreSQL range operand
 */
export type RangeOperand = RangeValue | string | number | boolean;

/**
 * Range operator for PostgreSQL range types.
 * - overlaps: && (ranges have common points)
 * - contains: @> (range contains value or range)
 * - containedBy: <@ (range is contained by another range)
 */
export type RangeOperator = 'overlaps' | 'contains' | 'containedBy' | 'between';

/**
 * Range filter: field overlaps/contains/containedBy range value
 * PostgreSQL range types: daterange, tsrange, tstzrange, int4range, int8range, numrange
 *
 * @example
 * // Check if booking dates overlap a period
 * { kind: 'range', field: 'dates', operator: 'overlaps', value: { lower: '2025-01-15', upper: '2025-01-20' } }
 *
 * // Check if salary range contains a value
 * { kind: 'range', field: 'salary_range', operator: 'contains', value: 50000 }
 */
/**
 * Range filter: field overlaps/contains/containedBy range value
 * PostgreSQL range types: daterange, tsrange, tstzrange, int4range, int8range, numrange
 *
 * @example
 * // Check if booking dates overlap a period
 * { kind: 'range', field: 'dates', operator: 'overlaps', value: { lower: '2025-01-15', upper: '2025-01-20' } }
 *
 * // Check if salary range contains a value
 * { kind: 'range', field: 'salary_range', operator: 'contains', value: 50000 }
 */
export interface WhereRangeIntent extends WhereFieldRow {
	readonly kind: 'range';
	readonly field: string;
	readonly operator: RangeOperator;
	/** Authored operand shape, independent of its PostgreSQL type. */
	readonly operandRole?: 'array' | 'range' | 'element';
	/** Operand: RangeValue for range-to-range ops, or a scalar (string | number | boolean) for point-in-range ops */
	readonly value: RangeOperand;
}

/**
 * Null filter: field is null / is not null
 */
export interface WhereNullIntent extends WhereFieldRow {
	readonly kind: 'null';
	readonly field: string;
	/**
	 * Set when `field` came from a typed column ref reached through a relation
	 * (`orm.tables.nodes.parent.label`, or `c.parent.label` from a quantifier
	 * callback). Inside a relation predicate, quantifier callback or subquery
	 * body core resolves its path from the range the ref came from (#1014).
	 */
	readonly pathRef?: true;
	/**
	 * The model name of the table a TableRef-rooted `pathRef` path starts at
	 * (`nodes` for `orm.tables.nodes.parent.label`); a callback ref carries its
	 * callback's scope token instead.
	 */
	readonly pathTable?: string;
	readonly operator: NullOperator;
}

/**
 * Logical AND: all conditions must match
 */
export interface WhereAndIntent {
	readonly kind: 'and';
	readonly conditions: readonly WhereIntent[];
	/**
	 * One row holds all of the conditions: where their columns are reached
	 * through a relation, one related row meets every one of them. NQL sets it
	 * on the two bounds of a period; by hand, write `some(relation, condition)`.
	 * Every condition must be a comparison naming its field by name, all
	 * through the same relation path from the same row, or the condition is
	 * refused; with no relation path (a column of the row, or an alias the
	 * query selects) it is a plain `and`.
	 */
	readonly oneRow?: true;
}

/**
 * Logical OR: at least one condition must match
 */
export interface WhereOrIntent {
	readonly kind: 'or';
	readonly conditions: readonly WhereIntent[];
}

/**
 * Logical NOT: condition must not match
 */
export interface WhereNotIntent {
	readonly kind: 'not';
	readonly condition: WhereIntent;
}

/**
 * Relation exists filter: filter by existence of related records
 * Critical for Q1 golden test - enables EXISTS subquery strategy
 *
 * @example
 * // Find users who have at least one published post
 * { kind: 'exists', relation: 'posts', where: { kind: 'comparison', field: 'status', operator: 'eq', value: 'published' } }
 */
export interface WhereExistsIntent {
	readonly kind: 'exists';
	/** Relation name to check existence */
	readonly relation: string;
	/** Optional filter on related records */
	readonly where?: WhereIntent;
	/**
	 * Recursive options for ancestor/descendant existence checks.
	 * When present, `plan()` refuses this recursive WHERE relation predicate.
	 */
	readonly recursive?: RecursiveExistsOptions;
	/**
	 * Optional JOIN declarations inside the EXISTS subquery.
	 * Keys are relation names (used as aliases), values specify join type.
	 * Enables filtering on joined tables inside the subquery.
	 *
	 * @example
	 * exists('callers', {
	 *   include: { callerFile: { join: 'inner' } },
	 *   where: eq('callerFile.project_id', projectId)
	 * })
	 */
	readonly include?: Readonly<Record<string, { join?: 'inner' | 'left' }>>;
}

/**
 * Relation not exists filter: filter by absence of related records
 *
 * @example
 * // Find users who have no posts
 * { kind: 'notExists', relation: 'posts' }
 */
export interface WhereNotExistsIntent {
	readonly kind: 'notExists';
	/** Relation name to check absence */
	readonly relation: string;
	/** Optional filter on related records */
	readonly where?: WhereIntent;
	/**
	 * Recursive options for ancestor/descendant absence checks.
	 * When present, `plan()` refuses this recursive WHERE relation predicate.
	 */
	readonly recursive?: RecursiveExistsOptions;
	/**
	 * Optional JOIN declarations inside the NOT EXISTS subquery.
	 * Keys are relation names (used as aliases), values specify join type.
	 * Enables filtering on joined tables inside the subquery.
	 *
	 * @example
	 * notExists('callers', {
	 *   include: { callerFile: { join: 'inner' } },
	 *   where: eq('callerFile.project_id', projectId)
	 * })
	 */
	readonly include?: Readonly<Record<string, { join?: 'inner' | 'left' }>>;
}

/**
 * EXISTS filter over a structured subquery. The body carries no projection, and
 * a clause that an existence test cannot carry (LIMIT, ORDER BY, GROUP BY…) is refused.
 * Unlike WhereExistsIntent (which uses FK-resolved relation names),
 * this wraps a fully-specified subquery for correlated EXISTS checks.
 *
 * @example
 * // EXISTS (SELECT 1 FROM symbols WHERE symbols.id = calls.symbol_id AND ...)
 * existsSubquery(subquery('symbols').where(eq('id', outerRef('calls.symbol_id'))))
 */
export interface WhereExistsSubqueryIntent {
	readonly kind: 'existsSubquery';
	/** The subquery producing rows for the EXISTS check */
	readonly subquery: QueryIntent;
}

/**
 * NOT EXISTS filter over a structured subquery, with the body rules of
 * {@link WhereExistsSubqueryIntent}.
 *
 * @example
 * // NOT EXISTS (SELECT 1 FROM symbols WHERE ...)
 * notExistsSubquery(subquery('symbols').where(...))
 */
export interface WhereNotExistsSubqueryIntent {
	readonly kind: 'notExistsSubquery';
	/** The subquery producing rows for the NOT EXISTS check */
	readonly subquery: QueryIntent;
}

/**
 * Relation filter: filter parent by conditions on related records
 * More flexible than exists - allows filtering by related record attributes
 *
 * @example
 * // Find users whose latest post was created in 2024
 * { kind: 'relationFilter', relation: 'posts', where: {...}, mode: 'some' }
 */
export interface WhereRelationFilterIntent {
	readonly kind: 'relationFilter';
	/**
	 * Set when the quantifier's RelationRef was taken from a TableRef
	 * (`orm.tables.users.writings`): its path starts at that table.
	 */
	readonly pathRef?: true;
	/**
	 * The model name of the table a `pathRef` quantifier's path starts at. Inside
	 * a relation predicate, quantifier callback or subquery body, core starts the
	 * path from that table's range (#1014).
	 */
	readonly pathTable?: string;
	/**
	 * Relation path for filtering.
	 * - Single relation: 'posts' or ['posts']
	 * - Multi-hop (SPEC-002): ['author', 'company'] for author.company traversal
	 */
	readonly relation: string | readonly string[];
	/** Filter conditions on related records */
	readonly where: WhereIntent;
	/**
	 * Match mode:
	 * - 'some': At least one related record matches (default)
	 * - 'every': All related records match
	 * - 'none': No related records match
	 */
	readonly mode: 'some' | 'every' | 'none';
	/** Optional alias for complex conditions (SPEC-002) */
	readonly alias?: string | undefined;
	/**
	 * Optional display/debug metadata for pre-resolved relation filters.
	 * These fields are not trusted for compilation. Internal compiler paths that
	 * prove a virtual source maps to a real model relation use a module-private
	 * proof payload instead.
	 */
	readonly targetTable?: string | undefined;
	readonly sourceColumn?: ColumnListInput;
	readonly targetColumn?: ColumnListInput;
}

// ============================================================================
// Subquery Intent - Scalar Subquery in WHERE
// ============================================================================

/**
 * Reference to a parent query column in a subquery.
 * Used to create correlated subqueries.
 *
 * The `outer` field is a discriminator set by `outerRef()` in
 * `@dbsp/core` to distinguish a genuine outer-query reference from an
 * inner `ref()` expression (RefExpressionIntent), which has the same
 * structural shape `{ kind: 'ref', column }`.  Converters that need to
 * detect correlated subqueries check `outer === true`; an intent built
 * without `outer` (i.e. a plain `{ kind: 'ref', column }`) is treated
 * as a non-correlated inner expression reference.
 *
 * @example
 * // Outer reference produced by outerRef('id'):
 * { kind: 'ref', column: 'id', outer: true }
 *
 * // Inner column reference (not a correlated outer ref):
 * { kind: 'ref', column: 'id' }  // outer is absent / undefined
 */
export interface SubqueryRefIntent {
	readonly kind: 'ref';
	/** Column name or aliased column (e.g., 'id' or 't0.id') */
	readonly column: string;
	/**
	 * Discriminator that marks this as a genuine outer-query reference
	 * (set by `outerRef()`).  Absent on plain inner expression refs.
	 * Optional so that existing raw intents built per the type without
	 * this field remain valid (non-breaking addition).
	 */
	readonly outer?: true;
}

/**
 * Subquery intent for scalar subquery comparisons.
 * Produces correlated subqueries in SQL.
 *
 * @example
 * // Find products where price equals max price of category
 * {
 *   kind: 'subquery',
 *   field: 'price',
 *   operator: 'eq',
 *   subquery: { from: 'products', select: { kind: 'aggregate', fn: 'max', field: 'price' } }
 * }
 */
export interface WhereSubqueryIntent extends WhereFieldRow {
	readonly kind: 'subquery';
	/** Field to compare on the parent query */
	readonly field: string;
	/** Comparison operator */
	readonly operator: ComparisonOperator;
	/** Subquery producing scalar value */
	readonly subquery: QueryIntent;
}

// ============================================================================
// JSON/JSONB WHERE Intents (E13)
// ============================================================================

/**
 * JSON containment filter: col @> value or col <@ value.
 * @example { kind: 'jsonContains', field: 'data', value: '{"active":true}', reversed: false }
 *          → WHERE "data" @> $1
 */
export interface WhereJsonContainsIntent extends WhereFieldRow {
	readonly kind: 'jsonContains';
	readonly field: string;
	readonly value: unknown;
	/** false = @> (field contains value), true = <@ (field contained by value) */
	readonly reversed: boolean;
}

/**
 * JSON key existence filter: col ? 'key'.
 * @example { kind: 'jsonExists', field: 'data', key: 'email' }
 *          → WHERE "data" ? $1
 */
export interface WhereJsonExistsIntent extends WhereFieldRow {
	readonly kind: 'jsonExists';
	readonly field: string;
	readonly key: string | ParamIntent;
}

/** WHERE clause using a custom expression, optionally compared to a value. */
export type WhereExpressionIntent =
	| {
			readonly kind: 'expression';
			readonly expr: ExpressionIntent;
			readonly operator: ComparisonOperator;
			readonly value: unknown;
	  }
	| {
			readonly kind: 'expression';
			readonly expr: StandaloneWhereExpressionIntent;
			/** Resolve qualified refs in the expression and its nested conditions against visible include ranges. */
			readonly qualifierScope?: 'visible';
			/** A standalone expression that is already a SQL predicate. */
			readonly operator?: never;
			readonly value?: never;
	  };

/**
 * Where intent - filter conditions union type
 * Discriminated union using 'kind' field
 */
export type WhereIntent =
	| WhereComparisonIntent
	| WhereLikeIntent
	| WhereInIntent
	| WhereAnyIntent
	| WhereNullIntent
	| WhereRangeIntent
	| WhereAndIntent
	| WhereOrIntent
	| WhereNotIntent
	| WhereExistsIntent
	| WhereNotExistsIntent
	| WhereExistsSubqueryIntent
	| WhereNotExistsSubqueryIntent
	| WhereRelationFilterIntent
	| WhereSubqueryIntent
	| WhereJsonContainsIntent
	| WhereJsonExistsIntent
	| WhereExpressionIntent;
