/**
 * @module intent/mutation-intent
 * Mutation intent types for Insert, Update, Delete, Upsert (DX-010).
 */

import type { SimpleCteIntent, UnnestCteIntent } from './cte-intent.js';
import type { ParamIntent } from './expression-intent.js';
import type { QueryIntent } from './query-intent.js';
import type { WhereIntent } from './where-intent.js';

// ============================================================================
// Mutation Intents - Insert, Update, Delete (DX-010)
// ============================================================================

/** Alias-aware RETURNING projection: emitted as `"source" AS "output"`. */
export interface MutationReturningItem {
	/** Physical column on the mutation's table. */
	readonly source: string;
	/** Result field name: alias when present, otherwise the source name. */
	readonly output: string;
}

/**
 * Insert intent - insert one or more rows into a table.
 * @example { type: 'insert', table: 'users', values: [{ name: 'Alice' }] }
 */
export interface InsertIntent {
	readonly type: 'insert';
	/** Match returned rows to the values rows in input order. */
	readonly matchInput?: true;

	/** Target table name */
	readonly table: string;

	/** Values to insert (single object or array for bulk insert) */
	readonly values: readonly Record<string, unknown>[];

	/**
	 * Columns to return from inserted rows (DX-026).
	 * Requires adapter capability: supportsReturning
	 * @example ['id', 'created_at']
	 */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Insert-from intent - insert rows from a SELECT query.
 * @example { type: 'insert_from', table: 'archived_users', source: 'users', where: {...} }
 */
export interface InsertFromIntent {
	readonly type: 'insert_from';

	/** Target table to insert into */
	readonly table: string;

	/** Source table to select from (table name or bound reference) */
	readonly source: string;

	/** Lexical source selected by the NQL compiler. Omitted on legacy intents. */
	readonly sourceKind?: 'declared' | 'read-binding' | 'write-binding';

	/** Lexical bindings needed by the write and by any of its unmaterialized reads. */
	readonly requiredBindings?: {
		readonly roots: readonly string[];
		readonly reads: Readonly<Record<string, readonly string[]>>;
	};

	/** Optional source query (when source is a bound reference from `| bind`) */
	readonly sourceQuery?: QueryIntent | undefined;

	/**
	 * Optional target column names. When omitted, the PostgreSQL NQL bundle
	 * compiler pairs direct model table columns by logical name. Bound sources
	 * can infer names from a resolved `sourceQuery` projection. The standalone
	 * PostgreSQL compiler still uses position for direct copies without a list.
	 */
	readonly columns?: readonly string[] | undefined;

	/** Filter condition for source rows */
	readonly where?: WhereIntent | undefined;

	/** Limit number of rows to insert */
	readonly limit?: number | ParamIntent | undefined;

	/**
	 * Columns to return from inserted rows (DX-026).
	 * Requires adapter capability: supportsReturning
	 * @example ['id', 'created_at']
	 */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Upsert from intent - bulk upsert by selecting rows from a source table or CTE.
 * Produces: INSERT INTO target SELECT ... FROM source ON CONFLICT (columns) DO UPDATE SET ...
 * @example upsert into authors on id from counts
 */
export interface UpsertFromIntent {
	readonly type: 'upsert_from';

	/** Target table to upsert into */
	readonly table: string;

	/** Source table or bound CTE reference */
	readonly source: string;

	/** Lexical source selected by the NQL compiler. Omitted on legacy intents. */
	readonly sourceKind?: InsertFromIntent['sourceKind'];

	/** Lexical bindings needed to execute this write, including its predicate. */
	readonly requiredBindings?: InsertFromIntent['requiredBindings'];

	/** Optional source query (when source is a bound reference from `| bind`) */
	readonly sourceQuery?: QueryIntent | undefined;

	/** Conflict target columns for ON CONFLICT */
	readonly conflictColumns: readonly string[];

	/** Optional column mapping (defaults to same column names) */
	readonly columns?: readonly string[] | undefined;

	/** Filter condition for source rows */
	readonly where?: WhereIntent | undefined;

	/** Limit number of rows */
	readonly limit?: number | ParamIntent | undefined;

	/**
	 * Columns to return from affected rows.
	 * Requires adapter capability: supportsReturning
	 */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Update intent - update rows matching a condition.
 * @example { type: 'update', table: 'users', set: { name: 'Bob' }, where: ... }
 */
export interface UpdateIntent {
	readonly type: 'update';

	/** Target table name */
	readonly table: string;

	/** Fields to update with new values */
	readonly set: Record<string, unknown>;

	/** Filter condition (required for safety, unless allowAll is true) */
	readonly where?: WhereIntent;

	/** Explicitly allow update without WHERE (for updateAll) */
	readonly allowAll?: boolean;

	/**
	 * Columns to return from updated rows (DX-026).
	 * Requires adapter capability: supportsReturning
	 * @example ['id', 'updated_at']
	 */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Delete intent - delete rows matching a condition.
 * @example { type: 'delete', table: 'users', where: ... }
 */
export interface DeleteIntent {
	readonly type: 'delete';

	/** Target table name */
	readonly table: string;

	/** Filter condition (required for safety, unless allowAll is true) */
	readonly where?: WhereIntent;

	/** Explicitly allow delete without WHERE (for deleteAll) */
	readonly allowAll?: boolean;

	/**
	 * Not compiled: no adapter reads this field, so it deletes no related rows,
	 * and `DeleteBuilder.cascade()` refuses to set it. Declare
	 * `ON DELETE CASCADE` on the foreign key instead.
	 */
	readonly cascade?: boolean | readonly string[];

	/**
	 * Columns to return from deleted rows (DX-026).
	 * Requires adapter capability: supportsReturning
	 * @example ['id', 'email']
	 */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Upsert conflict target - specifies which columns determine uniqueness.
 */
export type UpsertConflictTarget =
	| { readonly columns: readonly string[] }
	| { readonly constraint: string };

/**
 * Upsert conflict action - what to do when conflict occurs.
 */
export type UpsertConflictAction =
	| { readonly type: 'doNothing' }
	| {
			readonly type: 'doUpdate';
			/** Fields to update on conflict. If undefined, updates all non-conflict columns. */
			readonly set?: Record<string, unknown>;
			/** Optional WHERE clause for conditional update */
			readonly where?: WhereIntent;
	  };

/**
 * Upsert intent - insert or update on conflict (DX-026).
 * Implements INSERT ... ON CONFLICT ... DO UPDATE/NOTHING pattern.
 *
 * @example doNothing
 * {
 *   type: 'upsert',
 *   table: 'users',
 *   values: [{ email: 'a@b.com', name: 'Alice' }],
 *   onConflict: { columns: ['email'] },
 *   action: { type: 'doNothing' }
 * }
 *
 * @example doUpdate
 * {
 *   type: 'upsert',
 *   table: 'users',
 *   values: [{ email: 'a@b.com', name: 'Alice' }],
 *   onConflict: { columns: ['email'] },
 *   action: { type: 'doUpdate', set: { name: 'Alice Updated' } }
 * }
 */
export interface UpsertIntent {
	readonly type: 'upsert';
	/** Match returned rows to the values rows, with null for skipped rows. */
	readonly matchInput?: true;

	/** Target table name */
	readonly table: string;

	/** Values to insert (single object or array for bulk upsert) */
	readonly values: readonly Record<string, unknown>[];

	/** Conflict target - columns or constraint name */
	readonly onConflict: UpsertConflictTarget;

	/** Action to take on conflict */
	readonly action: UpsertConflictAction;

	/**
	 * Columns to return from affected rows (DX-026).
	 * Requires adapter capability: supportsReturning
	 * @example ['id', 'created_at', 'updated_at']
	 */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Insert-select intent - insert the rows of a read (#1189, #1212).
 * Produces: INSERT INTO table (columns) SELECT ... FROM (SELECT pg_catalog.unnest(...) AS col, ...) AS alias [WHERE ...]
 * for a batch, or INSERT INTO table (columns) WITH ... SELECT ... FROM cte [WHERE ...]
 * for a CTE of a `withCte` chain (`ctes`).
 *
 * `select` is a read issued by the read side, for `orm.from(batch)` or for
 * `db.select(cte)` in the chain's scope, rooted at the batch or the CTE and
 * listing exactly `columns`, in order: the INSERT pairs them by position.
 * Compiled by `adapter.compileInsertSelect`.
 */
export interface InsertSelectIntent {
	readonly type: 'insert_select';

	/** Target table name */
	readonly table: string;

	/**
	 * The read whose rows are inserted: its `from` is the batch alias, or with
	 * `ctes` the name of one of them
	 */
	readonly select: QueryIntent;

	/** Target columns, in the order the read lists them */
	readonly columns: readonly string[];

	/**
	 * The CTEs of the `withCte` chain the statement ends (#1212); `select` is
	 * then rooted at one of them, and the WITH belongs to the source SELECT:
	 * `INSERT INTO table (columns) WITH … SELECT …`.
	 */
	readonly ctes?: readonly (UnnestCteIntent | SimpleCteIntent)[];

	/** Columns to return from inserted rows */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Upsert-select intent - upsert the rows of a batch or CTE read (#1189, #1212).
 * Produces: INSERT INTO table (columns) SELECT ... ON CONFLICT ... DO UPDATE/NOTHING
 * Compiled by `adapter.compileUpsertSelect`.
 */
export interface UpsertSelectIntent {
	readonly type: 'upsert_select';

	/** Target table name */
	readonly table: string;

	/**
	 * The read whose rows are upserted: its `from` is the batch alias, or with
	 * `ctes` the name of one of them
	 */
	readonly select: QueryIntent;

	/** Target columns, in the order the read lists them */
	readonly columns: readonly string[];

	/** Conflict target - columns or constraint name */
	readonly onConflict: UpsertConflictTarget;

	/** Action to take on conflict */
	readonly action: UpsertConflictAction;

	/** The CTEs of the `withCte` chain the statement ends (#1212). */
	readonly ctes?: readonly (UnnestCteIntent | SimpleCteIntent)[];

	/** Columns to return from affected rows */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];
}

/**
 * Union of all mutation intents.
 */

/**
 * Batch update intent - update multiple rows using unnest FROM strategy.
 * Generates: UPDATE "table" SET "col" = t."col" FROM (SELECT pg_catalog.unnest($1::type[]) AS "match", ...) AS t WHERE "table"."match" = t."match"
 *
 * @example { type: 'batchUpdate', table: 'calls', matchColumns: ['id'], updates: [{id: 1, callee_id: 42}] }
 */
export interface BatchUpdateIntent {
	readonly type: 'batchUpdate';

	/** Target table name */
	readonly table: string;

	/** Column(s) used to match rows (WHERE clause join condition) */
	readonly matchColumns: readonly string[];

	/** Array of row objects containing match + update column values */
	readonly updates: readonly Readonly<Record<string, unknown>>[];

	/** Optional scalar values applied to ALL rows (non-array SET clause) */
	readonly scalarSet?: Readonly<Record<string, unknown>>;

	/** Columns to return from updated rows (RETURNING clause) */
	readonly returning?: readonly string[];

	/** Alias-aware RETURNING projection items, present only when aliases are needed. */
	readonly returningItems?: readonly MutationReturningItem[];

	/** Optional WHERE guard applied in addition to match columns (e.g., AND EXISTS(...)) */
	readonly where?: WhereIntent;

	/**
	 * When `true`, the statement carries a check run by the database: it fails,
	 * changing no row, when an updated row was matched by a batch row whose key
	 * equals another batch row's key for the match columns. Present only when
	 * requested. A caller of `adapter.compileBatchUpdate()` checks
	 * `adapter.capabilities.supportsBatchDuplicateMatchCheck === true` before
	 * passing it: an adapter that does not declare the capability may ignore it.
	 */
	readonly duplicateMatchCheck?: true;
}

export type MutationIntent =
	| InsertIntent
	| InsertFromIntent
	| UpsertFromIntent
	| UpdateIntent
	| BatchUpdateIntent
	| DeleteIntent
	| UpsertIntent
	| InsertSelectIntent
	| UpsertSelectIntent;
