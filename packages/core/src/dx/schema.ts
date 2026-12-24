import { NotYetSupportedError, RangeAllocator, REF_BRAND } from '@dbsp/types';
import { brandIssuedValue } from '@dbsp/types/internal';
import { copyDefaultFilters, getDefaultFilter } from '../default-filter-map.js';
/**
 * ARCH-005: Unified Schema API
 *
 * Provides the schema() + ref() API. Relations are auto-inferred from FK
 * declarations.
 *
 * @example
 * ```typescript
 * import { schema, ref } from '@dbsp/core';
 *
 * const db = schema({
 *   users: { id: 'uuid', email: { type: 'text', unique: true } },
 *   posts: { id: 'uuid', authorId: ref('users') },
 * });
 * ```
 */

import type { ExtensionIR, WhereIntent } from '@dbsp/types';
import type { Mutable } from '@dbsp/types/internal';
import type { DbCasing } from '../adapter.js';
import { copyDeclaredExtensions } from '../extension-declaration.js';
import {
	describeForeignKeyProblem,
	type ForeignKeyAttributes,
	foreignKeyAttributeProblem,
	foreignKeyAttributeTypeProblem,
	statedForeignKeyAttributes,
} from '../foreign-key-attributes.js';
import {
	readForeignKeyName,
	recordForeignKeyName,
} from '../foreign-key-name.js';
import { ModelIRImpl } from '../model-impl.js';
import type {
	CheckConstraintIR,
	ColumnIR,
	ColumnJsReadType,
	ColumnType,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	OnDeleteAction,
	PseudoColumnMetadata,
	RelationIR,
	RelationType,
	TableIR,
	TableReaddressDeclaration,
	UniqueConstraintIR,
} from '../model-ir.js';
import { createPseudoColumnMetadata } from '../model-ir.js';
import {
	assertScanDefaultFilter,
	resolveConditionContext,
} from '../resolved-conditions.js';
import { isWhereIntent } from './object-filter.js';
import type {
	DecimalColumnReadType,
	InferRefInputFromSchema,
	InferRefOptionsReadType,
	InferRefReadTypeFromSchema,
	InferTables,
	JsReadOr,
	NullInputOf,
	NullOf,
} from './schema-tables-types.js';
import { createTablesProxy } from './table-ref-factory.js';

export type { ColumnJsReadType } from '../model-ir.js';

// ============================================================================
// Public Types
// ============================================================================

/**
 * Supported column types in schema definitions.
 * Maps to ColumnType from ModelIR.
 */
export type SchemaColumnType = ColumnType;

/**
 * Column definition - short form (just type) or long form (with options).
 */
export type ColumnDef =
	| SchemaColumnType
	| {
			type: SchemaColumnType;
			js?: ColumnJsReadType;
			dbType?: string;
			/** Assert that dbType is a named, schema-qualified PostgreSQL composite. */
			dbTypeKind?: 'composite';
			nullable?: boolean;
			unique?: boolean;
			primaryKey?: boolean;
			autoIncrement?: boolean;
			/** Default value (optional). `{ sql: string }` and a string ending in `()` are emitted as SQL text; column names in that text are database names after `dbCasing`, which does not rewrite them. */
			default?: unknown;
			index?: boolean;
	  };

/**
 * Self-referential relation role names.
 * Required when declaring a ref() to the same table.
 */
export interface SelfRefRoles {
	/** Name for the direct parent relation (e.g., 'parent', 'manager') */
	parent: string;
	/** Name for the direct children relation (e.g., 'children', 'directReports') */
	children: string;
	/** Name for recursive ancestors (default: 'ancestors') */
	ancestors?: string;
	/** Name for recursive descendants (default: 'descendants') */
	descendants?: string;
}

/**
 * Options for ref() foreign key declarations.
 */
export interface RefOptions {
	/** Physical constraint name carried by this declaration. */
	name?: string;
	/** `MATCH FULL`: a key is entirely null or entirely set. Leave it out for `MATCH SIMPLE`. */
	match?: 'FULL';
	/** Whether the foreign key is deferrable; `INITIALLY IMMEDIATE` unless `deferred` is true. */
	deferrable?: boolean;
	/** Whether the foreign key is deferrable and initially deferred. */
	deferred?: boolean;
	/** Whether PostgreSQL does not check the foreign key (`NOT ENFORCED`, PostgreSQL 18 and later). */
	notEnforced?: boolean;
	/** Whether existing rows are left unchecked when the foreign key is added (`NOT VALID`). */
	notValid?: boolean;
	/** Marks a column-level ref as an explicit primary key column. */
	isPrimaryKey?: boolean;
	/** Target schema name (omit for same-schema references). The target table and `references` are then database names, which `dbCasing` does not map. */
	schema?: string;

	// FK column constraints
	/** Overrides the inferred type of a column-level ref(). */
	type?: SchemaColumnType;
	/** Is this FK nullable? → optional relation */
	nullable?: boolean;
	/** Is this FK unique? → 1:1 instead of 1:N */
	unique?: boolean;
	/** Generate values for an integer column declared with ref(). */
	autoIncrement?: boolean;
	/** Optional read-side JavaScript representation for bigint/int8 FK columns */
	js?: ColumnJsReadType;

	// FK behavior
	/** ON DELETE action */
	onDelete?: OnDeleteAction;
	/** The columns that `onDelete: 'SET NULL'` or `'SET DEFAULT'` changes. Leave it out for every column of the key. */
	onDeleteColumns?: readonly string[];
	/** ON UPDATE action */
	onUpdate?: OnDeleteAction;

	// Relation naming
	/** Local relation name (e.g., 'createdBy' for createdById column) */
	as?: string;
	/** Inverse name, or a name and declared cardinality on a column ref. */
	inverse?: string | { readonly name: string; readonly many: boolean };

	// Self-ref only (MANDATORY when source === target)
	/** Role names for self-referential relations */
	roles?: SelfRefRoles;

	/**
	 * Source columns of a table-level foreign key.
	 */
	columns?: readonly string[];

	/**
	 * Target columns the FK references.
	 * - For column-level `ref()`: the target column on the referenced
	 *   table. Defaults to `['id']` by convention; the actual target
	 *   PK column is not auto-resolved. Length must be exactly 1.
	 * - For table-level FKs: the ordered list of target columns.
	 */
	references?: readonly string[];
}

/**
 * Marker type for ref() declarations in schema.
 * Generic over target and options to preserve literal types for inference.
 * @internal
 */
export interface RefDefinition<
	TTarget extends string = string,
	TOptions extends RefOptions = RefOptions,
> {
	readonly [REF_BRAND]: 'ref';
	readonly target: TTarget;
	readonly options: TOptions;
}

/**
 * Table definition - a record of column names to column or ref definitions.
 */
export type TableDef = Record<string, ColumnDef | RefDefinition>;

/**
 * Schema definition - a record of table names to table definitions.
 */
export type SchemaDefinition = Record<string, TableDef>;

/**
 * Table-level constraints for composite indexes and foreign keys.
 * Used as the 2nd argument to schema() for constraints that span multiple columns.
 *
 * @example
 * ```typescript
 * schema({
 *   orderItems: {
 *     orderId: 'uuid',
 *     productId: 'uuid',
 *     quantity: 'integer',
 *   },
 * }, {
 *   orderItems: {
 *     indexes: [
 *       { columns: ['orderId', 'productId'], unique: true },
 *     ],
 *     foreignKeys: [
 *       ref('orders', { columns: ['orderId', 'productId'], references: ['orderId', 'productId'] }),
 *     ],
 *   },
 * });
 * ```
 */
export interface SchemaIndexOptions {
	/** Columns included in the index */
	columns: string[];
	/** Whether this is a unique index */
	unique?: boolean;
	/**
	 * PG15+ — for a UNIQUE index, treat NULLs as not distinct
	 * (`NULLS NOT DISTINCT`); true is rejected for non-unique indexes. Emitted
	 * as declared; coherent server-version capability gating for all index
	 * features is tracked together in #245.
	 */
	nullsNotDistinct?: boolean;
	/** Custom index name (auto-generated if not provided) */
	name?: string;
	/** Index access method (default: btree). E.g. 'gin', 'gist', 'hnsw', 'bm25' */
	method?: string;
	/** Partial index predicate (WHERE clause). Column names in this physical SQL use database names after `dbCasing`; identifiers inside it are not rewritten. */
	where?: string;
	/**
	 * Non-key columns to include (INCLUDE clause, PG11+).
	 * Emitted as declared; coherent server-version capability gating for all
	 * index features is tracked together in #245.
	 */
	include?: string[];
	/** Per-column operator class overrides. Key = column name, value = opclass name */
	opclass?: Record<string, string>;
	/** Index storage parameters (WITH clause). Key = param name, value = param value */
	with?: Record<string, string>;
}

export interface SchemaIndexValidationInput {
	readonly columns: readonly string[];
	readonly unique?: boolean;
	readonly nullsNotDistinct?: boolean;
	readonly name?: string;
}

/** A UNIQUE constraint over several columns. A single column uses `unique: true` instead. */
export interface SchemaUniqueConstraintOptions {
	/** Constraint name in the database, used exactly as written: `dbCasing` does not map it. */
	name: string;
	/** Key columns, in order (two or more). */
	columns: string[];
	/** Non-key columns to include (INCLUDE clause). */
	include?: string[];
	/** Treat NULLs as equal (NULLS NOT DISTINCT). */
	nullsNotDistinct?: boolean;
	/** Allow the check to be deferred to the end of the transaction (DEFERRABLE). */
	deferrable?: boolean;
	/** Defer the check by default (INITIALLY DEFERRED). Makes the constraint deferrable. */
	initiallyDeferred?: boolean;
}

export interface SchemaTableOptions {
	/** Indexes for this table (simple, composite, partial, GIN, HNSW, BM25, etc.) */
	indexes?: SchemaIndexOptions[];
	/** CHECK constraints for this table */
	checkConstraints?: Array<{
		name: string;
		/** CHECK expression. Column names in this physical SQL use database names after `dbCasing`; identifiers inside it are not rewritten. */
		expression: string;
	}>;
	/** UNIQUE constraints over several columns of this table */
	uniqueConstraints?: SchemaUniqueConstraintOptions[];
	/** Composite foreign keys for this table (use ref() with columns/references) */
	foreignKeys?: RefDefinition[];
	/** Explicit rename or schema move for this desired table. */
	readdress?: TableReaddressDeclaration;
	/** Explicitly bring this existing table under managed state. */
	adopt?: true;
	/** Request a reviewed retire-and-create replacement of this table. */
	replace?: true;
}

/**
 * Per-table constraint options, keyed by table name.
 */
export type SchemaConstraints = Record<string, SchemaTableOptions>;

/**
 * Top-level schema-wide DDL objects: extensions, sequences.
 */
export interface SchemaExtras {
	/**
	 * PostgreSQL extensions to ensure, each with the schema that holds it, for
	 * example `{ name: 'hstore', schema: 'public' }`. The schema must exist; it is
	 * used as written. The implicit plpgsql extension is unmanaged.
	 */
	extensions?: readonly ExtensionIR[];
	/**
	 * Sequences to create (CREATE SEQUENCE), or, with `adopt: true`, an existing standalone
	 * sequence for `migratePg` to take into management. Key = sequence name
	 */
	sequences?: Record<
		string,
		{
			startWith?: number | string;
			incrementBy?: number | string;
			minValue?: number | string;
			maxValue?: number | string;
			cycle?: boolean;
			/** Explicitly bring an existing standalone sequence under managed state. */
			adopt?: true;
		}
	>;
}

/**
 * Result of schema() function with strongly-typed table/column info.
 */
/**
 * Per-table default filters applied to reads. See SchemaOptions.defaultFilters.
 * Commonly used for soft delete filtering.
 *
 * @example
 * ```typescript
 * import { isNull } from '@dbsp/core';
 *
 * const db = schema(tables, undefined, {
 *   defaultFilters: {
 *     products: isNull('deletedAt'),
 *     users: isNull('deletedAt'),
 *   },
 * });
 * ```
 */
export type DefaultFilters = Record<string, WhereIntent>;

/** Junction foreign keys for an explicitly declared many-to-many relation. */
export interface ManyToManyOptions {
	readonly through: string;
	readonly sourceForeignKey: readonly string[];
	readonly targetForeignKey: readonly string[];
	readonly inverse: string;
}
export interface ManyToManyDefinition {
	readonly target: string;
	readonly options: ManyToManyOptions;
}
export function manyToMany(
	target: string,
	options: ManyToManyOptions,
): ManyToManyDefinition {
	return { target, options };
}

/** Options for schema() function. */
export interface SchemaOptions {
	/** Explicit many-to-many declarations indexed by source table and relation name. */
	relations?: Record<string, Record<string, ManyToManyDefinition>>;
	/**
	 * Default filters are helper-built conditions over their table's own range.
	 * Self-qualified columns are allowed; anything reaching another range, including
	 * a self-relation, is refused. Structurally marked aggregate expressions and aggregate
	 * modifiers (FILTER, ORDER BY, DISTINCT) are refused at schema() construction.
	 * A generic fn('count', ...) is not identifiable as an aggregate without catalog
	 * information and is left to PostgreSQL. Context-only expression leaves are refused.
	 * Filters apply to every table scan of a read. Opt out with a builder's
	 * `withoutDefaultFilters()` or `orm.withoutDefaultFilters()`.
	 * NQL insert and upsert apply the default filter of an unambiguous physical
	 * source within PostgreSQL's bind limit. Mutation targets, raw SQL, and reads
	 * introduced by NQL mutation conditions are unfiltered. A supplied read
	 * builder retains its own filter policy. Many-to-many junction tables (#787)
	 * and, in NQL, pseudo-column projections, binding relation-column projections
	 * and relation reads from projected CTEs refuse applicable filters by table and
	 * query path. Fluent reads under a CTE plan each declared table's filter and
	 * leave the CTE unfiltered.
	 */
	defaultFilters?: Record<string, WhereIntent>;
	/**
	 * Column name treated as the implicit primary key for short-form column
	 * declarations. When set (default `'id'`), `inferPrimaryKey` resolves the
	 * implicit PK BEFORE falling back to FK columns: a column matching this name
	 * is treated as the PK whenever no explicit `primaryKey: true` flag is present
	 * on any column — regardless of whether the table also has FK columns.
	 *
	 * Default: `'id'` (matches existing codebase convention).
	 *
	 * Set to `null` to disable the implicit-PK convention entirely. Primary
	 * keys must then be declared explicitly with `primaryKey: true` (or are
	 * inferred from FK columns for junction tables). Empty string (`''`) and
	 * whitespace-only strings are rejected eagerly at `schema()` time
	 * (before any per-table processing) with a `SchemaValidationError`.
	 *
	 * Match the adapter's `defaultPkColumnName` if your project uses a
	 * different naming scheme (e.g. `'pk_uuid'`).
	 *
	 * @remarks
	 * `inferPrimaryKey` resolves PKs in this order:
	 *   1. Explicit `primaryKey: true` on column(s)
	 *   2. Column matching `defaultPkColumnName` (this option) — skipped when set to `null`
	 *   3. FK columns (composite, for junction tables — applies regardless of this option)
	 *   4. No primary key
	 *
	 * @example
	 * // Default — 'id' is implicit PK
	 * schema({ users: { id: 'uuid' } });
	 *
	 * // Custom convention
	 * schema({ users: { pk_uuid: 'uuid' } }, undefined, { defaultPkColumnName: 'pk_uuid' });
	 *
	 * // Strict — no implicit PK convention
	 * schema({ users: { id: 'uuid' } }, undefined, { defaultPkColumnName: null });
	 * // ↑ no PK declared — FKs targeting users.id will fail validation.
	 */
	defaultPkColumnName?: string | null;
}

export interface Schema<T extends SchemaDefinition> {
	/** The raw schema definition */
	readonly definition: T;
	/** Table-level constraints supplied to schema() or reconstructed from introspection */
	readonly constraints?: SchemaConstraints;
	/** Schema-wide objects supplied to schema(); retained for durable declarations. */
	readonly extras?: SchemaExtras;
	/** Planning inputs supplied to schema(); retained without changing model semantics. */
	readonly options?: SchemaOptions;
	/** Converted ModelIR for use with ORM */
	readonly model: ModelIR;
	/** Table names */
	readonly tableNames: (keyof T)[];
	/**
	 * Type-safe table references for query building.
	 *
	 * Provides typed access to tables, columns, and relations:
	 * - `schema.tables.users` returns a TableRef with typed columns
	 * - `schema.tables.users.id` returns a ColumnRef
	 * - `schema.tables.users.posts` types the inverse declared with `{ name: 'posts', many: true }`
	 * - `schema.tables.users['*']` returns AllColumns for SELECT *
	 *
	 * @example
	 * ```typescript
	 * const { users, posts } = schema.tables;
	 *
	 * // Type-safe column access
	 * users.id        // ColumnRef<'users', 'id', string>
	 * users.name      // ColumnRef<'users', 'name', string>
	 *
	 * // Type-safe relation access
	 * users.posts     // RelationRef<'posts', Post[], 'hasMany'>
	 *
	 * // Wildcard for SELECT *
	 * users['*']      // AllColumns<'users', {...}>
	 * ```
	 *
	 * @since DX-040
	 */
	readonly tables: InferTables<T>;
	/**
	 * DB column casing — describes what casing the database uses.
	 * @see DbCasing
	 */
	readonly dbCasing?: DbCasing;
	/**
	 * Timestamp when this schema was introspected from the database.
	 * Only present for schemas created via getSchemaFromDb().
	 * Useful for detecting schema drift.
	 */
	readonly introspectedAt?: Date;
	/**
	 * Default filters per table. See SchemaOptions.defaultFilters for scope and opt-outs.
	 */
	readonly defaultFilters?: DefaultFilters;
}

// ============================================================================
// Type Inference Helpers
// ============================================================================

/**
 * JSON-compatible value type for json/jsonb columns.
 */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| JsonValue[]
	| { [key: string]: JsonValue };

/**
 * Range value type for PostgreSQL range types.
 */
export interface InferredRangeValue<T> {
	readonly start: T | null;
	readonly end: T | null;
	readonly startInclusive?: boolean;
	readonly endInclusive?: boolean;
}

/**
 * Maps a ColumnType string to its TypeScript type.
 */
export type InferColumnType<T extends SchemaColumnType> =
	// String types; PostgreSQL's `time` has no date, so it is read as text
	T extends 'string' | 'text' | 'uuid' | 'time'
		? string
		: // Numeric types
			T extends 'number' | 'integer' | 'decimal'
			? number
			: // BigInt
				T extends 'bigint'
				? bigint
				: // Boolean
					T extends 'boolean'
					? boolean
					: // Date/time types
						T extends 'date' | 'datetime' | 'timestamp'
						? Date
						: // JSON types
							T extends 'json' | 'jsonb'
							? JsonValue
							: // PostgreSQL range types
								T extends 'daterange'
								? InferredRangeValue<Date>
								: T extends 'tsrange' | 'tstzrange'
									? InferredRangeValue<Date>
									: T extends 'int4range' | 'int8range'
										? InferredRangeValue<number>
										: T extends 'numrange'
											? InferredRangeValue<number>
											: // Fallback
												unknown;

/**
 * Extracts the type string from a ColumnDef (handles short and long forms).
 */
type ExtractColumnType<C extends ColumnDef> = C extends SchemaColumnType
	? C
	: C extends { readonly type: infer T extends SchemaColumnType }
		? T
		: never;

/**
 * Infers the non-null TypeScript type for a single column definition.
 * Exact decimal columns read as text by default; bigint columns read as bigint.
 * Floating storage reads as number.
 */
export type InferColumnNonNull<C extends ColumnDef> = C extends unknown
	? ColumnReadOfType<ExtractColumnType<C>, C>
	: never;

type ColumnReadOfType<Type extends SchemaColumnType, C> = Type extends 'bigint'
	? JsReadOr<C, bigint>
	: Type extends 'decimal'
		? DecimalColumnReadType<C>
		: InferColumnType<Type>;

/**
 * Infers the TypeScript type for a single column definition.
 * Handles both short form ('string') and long form ({ type: 'string', nullable: true }).
 * A conditional `type`, `js` or `nullable` contributes the type of each choice.
 */
export type InferColumn<C extends ColumnDef> =
	| InferColumnNonNull<C>
	| NullOf<C>;

/**
 * Infers the FK column type from a RefDefinition.
 *
 * Without an explicit type, FK columns are typed as `number | string` because
 * inferring the target PK type at compile time would require resolving cross-table
 * references, which creates circular type dependencies in TypeScript.
 *
 * **Why not infer from target table?**
 * Given `ref('users')`, we'd need to:
 * 1. Find `users` table in the schema
 * 2. Find column with `primaryKey: true`
 * 3. Get its type
 *
 * This creates circular refs when tables reference each other (A→B→A).
 *
 * **Pragmatic trade-off:** `number | string` covers 99% of PKs (auto-increment int or UUID).
 *
 * @example
 * authorId: ref('users')                        // Type: number | string
 * editorId: ref('users', { nullable: true })    // Type: number | string | null
 */
export type InferRefColumn<R extends RefDefinition> =
	| InferRefOptionsReadType<R['options']>
	| NullOf<R['options']>;

/**
 * Infers the row type for a single table definition.
 * Maps each column to its TypeScript type.
 */
export type InferRow<T extends TableDef> = {
	[K in keyof T]: T[K] extends RefDefinition
		? InferRefColumn<T[K]>
		: T[K] extends ColumnDef
			? InferColumn<T[K]>
			: unknown;
};

/**
 * Infers the complete database type from a schema definition.
 * Maps each table name to its row type.
 *
 * @example
 * ```typescript
 * const mySchema = schema({
 *   users: { id: 'integer', email: 'string', bio: { type: 'text', nullable: true } },
 *   posts: { id: 'integer', title: 'string', authorId: ref('users') },
 * });
 *
 * type DB = InferDB<typeof mySchema.definition>;
 * // DB = {
 * //   users: { id: number; email: string; bio: string | null };
 * //   posts: { id: number; title: string; authorId: number | string };
 * // }
 * ```
 */
export type InferDB<S extends SchemaDefinition> = {
	[TableName in keyof S]: {
		[K in keyof S[TableName]]: S[TableName][K] extends RefDefinition
			? InferRefReadTypeFromSchema<S, S[TableName][K]>
			: S[TableName][K] extends ColumnDef
				? InferColumn<S[TableName][K]>
				: unknown;
	};
};

type ColumnInputOfType<
	Type extends SchemaColumnType,
	C,
> = Type extends 'decimal'
	? C extends {
			readonly dbType:
				| 'real'
				| 'float4'
				| 'double precision'
				| 'float8'
				| 'float';
		}
		? number
		: number | string
	: ColumnReadOfType<Type, C> | (Type extends 'bigint' ? bigint : never);

type InferColumnInput<C extends ColumnDef> =
	| (C extends unknown ? ColumnInputOfType<ExtractColumnType<C>, C> : never)
	| NullInputOf<C>;

type InferRefColumnInput<S extends SchemaDefinition, R extends RefDefinition> =
	| InferRefInputFromSchema<S, R>
	| NullInputOf<R['options']>;

/** Values accepted for writes and predicates; exact numeric reads remain strings. */
export type InferDBInput<S extends SchemaDefinition> = {
	[TableName in keyof S]: {
		[K in keyof S[TableName]]: S[TableName][K] extends RefDefinition
			? InferRefColumnInput<S, S[TableName][K]>
			: S[TableName][K] extends ColumnDef
				? InferColumnInput<S[TableName][K]>
				: unknown;
	};
};

/**
 * Helper type to extract the inferred DB type from a Schema instance.
 */
export type InferSchemaDB<S extends Schema<SchemaDefinition>> =
	S extends Schema<infer T> ? InferDB<T> : never;

// ============================================================================
// Public API
// ============================================================================

function normalizeReferenceSchema(
	schemaName: string | null | undefined,
): string | undefined {
	if (schemaName == null) return undefined;
	const t = schemaName.trim();
	return t.length > 0 ? t : undefined;
}

function hasExternalSchema(schemaName: string | null | undefined): boolean {
	return normalizeReferenceSchema(schemaName) !== undefined;
}

function normalizeRefOptions<TOptions extends RefOptions>(
	options: TOptions,
): TOptions {
	const problem = foreignKeyAttributeTypeProblem(options);
	if (problem !== undefined) throw new SchemaValidationError(problem);
	const schemaName = normalizeReferenceSchema(options.schema);
	if (schemaName === options.schema) return options;

	const { schema: _schema, ...rest } = options;
	return (
		schemaName === undefined ? rest : { ...rest, schema: schemaName }
	) as TOptions;
}

/**
 * Declares a foreign key reference to another table.
 *
 * @param target - Target table name (must exist in schema)
 * @param options - Optional FK constraints and relation naming
 * @returns RefDefinition for use in table definitions
 *
 * @example
 * ```typescript
 * // Simple FK (1:N)
 * authorId: ref('users')
 *
 * // Optional FK
 * editorId: ref('users', { nullable: true })
 *
 * // 1:1 relation (unique FK)
 * userId: ref('users', { unique: true })
 *
 * // Custom naming
 * createdById: ref('users', { as: 'createdBy', inverse: 'createdDocuments' })
 *
 * // Self-ref (requires roles)
 * parentId: ref('categories', { roles: { parent: 'parent', children: 'children' } })
 * ```
 */
export function ref<const TTarget extends string>(
	target: TTarget,
): RefDefinition<TTarget, Record<string, never>>;
export function ref<
	const TTarget extends string,
	const TOptions extends RefOptions = Record<string, never>,
>(target: TTarget): RefDefinition<TTarget, TOptions>;
export function ref<
	const TTarget extends string,
	const TOptions extends RefOptions | undefined = undefined,
>(
	target: TTarget,
	options: TOptions,
): RefDefinition<
	TTarget,
	TOptions extends undefined ? Record<string, never> : NonNullable<TOptions>
>;
export function ref<
	const TTarget extends string,
	const TOptions extends RefOptions,
>(
	target: TTarget,
	options: NoInfer<TOptions> | undefined,
): RefDefinition<TTarget, TOptions | Record<string, never>>;
export function ref(target: string, options?: RefOptions): RefDefinition {
	return brandIssuedValue(
		{
			target,
			options: options ? normalizeRefOptions(options) : {},
		},
		REF_BRAND,
		'ref' as const,
	);
}

/**
 * Type guard for RefDefinition.
 */
export function isRef(
	value: ColumnDef | RefDefinition,
): value is RefDefinition {
	return (
		typeof value === 'object' &&
		value !== null &&
		REF_BRAND in value &&
		value[REF_BRAND] === 'ref'
	);
}

function validateDefaultFilter(
	intent: WhereIntent,
	table: string,
	model: ModelIR,
): void {
	const allocator = new RangeAllocator();
	const range = allocator.bind(table, table);
	try {
		const resolved = resolveConditionContext(
			intent,
			range,
			[range],
			[],
			allocator,
			model,
		);
		if (resolved) assertScanDefaultFilter(resolved, range, model);
		else throw new Error('missing condition kind');
	} catch (error) {
		if (error instanceof NotYetSupportedError) throw error;
		throw new SchemaValidationError(
			`Default filter for table '${table}': ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Creates a type-safe schema definition and converts it to ModelIR.
 *
 * @param definition - Schema definition with tables and columns
 * @returns Schema object with definition, model, and table names
 *
 * @example
 * ```typescript
 * const db = schema({
 *   users: {
 *     id: 'uuid',
 *     email: { type: 'text', unique: true },
 *   },
 *   posts: {
 *     id: 'uuid',
 *     title: 'text',
 *     authorId: ref('users'),
 *   },
 * });
 *
 * // Use with ORM
 * const orm = createOrm({ model: db.model, adapter });
 * ```
 */
export function schema<const T extends SchemaDefinition>(
	definition: T,
	constraints?: SchemaConstraints,
	options?: SchemaOptions,
	extras?: SchemaExtras,
): Schema<T> {
	// Validate and convert to ModelIR
	const model = schemaToModelIR(definition, constraints, extras, options);
	const tableNames = Object.keys(definition) as (keyof T)[];

	// Validate default filters reference existing tables
	const defaultFilters = options?.defaultFilters
		? (copyDefaultFilters(options.defaultFilters) as Record<
				string,
				WhereIntent
			>)
		: undefined;
	if (defaultFilters) {
		const tableNameSet = new Set(tableNames as string[]);
		for (const tableName of Object.keys(defaultFilters)) {
			if (!tableNameSet.has(tableName)) {
				throw new SchemaValidationError(
					`Default filter for non-existent table '${tableName}'. ` +
						`Available: ${[...tableNameSet].join(', ')}`,
				);
			}
			const intent = getDefaultFilter(defaultFilters, tableName);
			if (!isWhereIntent(intent)) {
				throw new SchemaValidationError(
					`Default filter for table '${tableName}': expected a condition intent built with condition helpers, for example isNull('deletedAt')`,
				);
			}
			validateDefaultFilter(intent, tableName, model);
		}
	}

	// Create type-safe tables proxy (DX-040)
	const tables = createTablesProxy(
		model,
		tableNames as string[],
	) as InferTables<T>;

	return {
		definition,
		...(constraints !== undefined ? { constraints } : {}),
		...(extras !== undefined ? { extras } : {}),
		...(options !== undefined ? { options } : {}),
		model,
		tableNames,
		tables,
		...(defaultFilters
			? { defaultFilters: defaultFilters as DefaultFilters }
			: {}),
	};
}

// ============================================================================
// Conversion to ModelIR
// ============================================================================

/**
 * Validation error during schema conversion.
 */
export class SchemaValidationError extends Error {
	constructor(
		message: string,
		public readonly table?: string,
		public readonly column?: string,
	) {
		super(message);
		this.name = 'SchemaValidationError';
	}
}

export function validateSchemaIndexOptions(
	tableName: string,
	idx: SchemaIndexValidationInput,
): void {
	if (idx.nullsNotDistinct === true && idx.unique !== true) {
		throw new SchemaValidationError(
			`Index "${idx.name ?? `idx_${tableName}_${idx.columns.join('_')}`}" on "${tableName}" cannot use nullsNotDistinct unless unique is true`,
		);
	}
}

/**
 * Converts a schema definition to ModelIR.
 *
 * @internal
 */
export function schemaToModelIR(
	definition: SchemaDefinition,
	authoredConstraints?: SchemaConstraints,
	extras?: SchemaExtras,
	options?: SchemaOptions,
): ModelIR {
	// R6-L1: fail-fast before any per-table work. Empty / whitespace-only
	// defaultPkColumnName is rejected here (once) rather than per-table in
	// inferPrimaryKey, because the error is a schema-level misconfiguration
	// and should be reported at the earliest possible point.
	if (
		typeof options?.defaultPkColumnName === 'string' &&
		options.defaultPkColumnName.trim().length === 0
	) {
		throw new SchemaValidationError(
			`defaultPkColumnName cannot be an empty or whitespace-only string. Pass null to disable the implicit-PK convention or omit the option for the default 'id'.`,
		);
	}

	const tableNames = Object.keys(definition);

	// Phase 1: Validate refs point to existing tables (existence + roles only)
	validateRefs(definition, tableNames);

	// Phase 2: Collect all refs and validate constraints
	const refsByTable = collectRefs(definition);
	const constraintsByTable = readConstraintEntries(authoredConstraints);
	validateConstraintInverseOptions(tableNames, constraintsByTable);

	// Phase 3: Build tables (columns, PKs, FKs, indexes) — inferPrimaryKey runs here
	const tables = buildTables(
		definition,
		refsByTable,
		tableNames,
		constraintsByTable,
		options,
	);

	// Phase 3.5: Validate FK targets exist and are referenceable (post-build, uses resolved PKs)
	validateFkTargets(tables);

	// Phase 4: Build relations from refs and table-level composite FK constraints
	const relations = new SchemaRelations();
	const inverseCardinalityError = buildRelations(
		relations,
		tables,
		refsByTable,
		tableNames,
		definition,
		constraintsByTable,
	);

	buildManyToManyRelations(tables, relations, options?.relations);
	validateLegacyLocalRelationNames(refsByTable, relations);
	relations.validate(tables);
	if (inverseCardinalityError) throw inverseCardinalityError;

	// Phase 5: Build ModelIR
	const tableMap = new Map<string, TableIR>();
	for (const table of tables) {
		tableMap.set(table.name, table);
	}

	// Phase 6: Build extras (extensions, sequences)
	const extensions =
		extras?.extensions &&
		copyDeclaredExtensions(
			extras.extensions,
			(message) => new SchemaValidationError(message),
		);
	const sequenceMap = extras?.sequences
		? new Map(
				Object.entries(extras.sequences).map(([name, seq]) => {
					const { adopt, ...shape } = seq;
					return [
						name,
						{
							name,
							...shape,
							...(adopt === true ? { adopt: true as const } : {}),
						},
					];
				}),
			)
		: undefined;

	return new ModelIRImpl(
		tableMap,
		relations.modelRelations,
		undefined,
		extensions,
		sequenceMap,
	);
}

// ============================================================================
// Validation
// ============================================================================

function validateRefs(
	definition: SchemaDefinition,
	tableNames: string[],
): void {
	const tableSet = new Set(tableNames);

	for (const [tableName, tableDef] of Object.entries(definition)) {
		for (const [columnName, columnDef] of Object.entries(tableDef)) {
			if (isRef(columnDef)) {
				// Check target exists
				if (
					!hasExternalSchema(columnDef.options.schema) &&
					!tableSet.has(columnDef.target)
				) {
					throw new SchemaValidationError(
						`Foreign key '${columnName}' references non-existent table '${columnDef.target}'`,
						tableName,
						columnName,
					);
				}

				// Self-ref requires roles
				if (
					!hasExternalSchema(columnDef.options.schema) &&
					columnDef.target === tableName &&
					!columnDef.options.roles
				) {
					throw new SchemaValidationError(
						`Self-referential FK '${columnName}' must have 'roles' option with parent/children names`,
						tableName,
						columnName,
					);
				}

				// Roles only valid for self-ref
				if (
					(hasExternalSchema(columnDef.options.schema) ||
						columnDef.target !== tableName) &&
					columnDef.options.roles
				) {
					throw new SchemaValidationError(
						`'roles' option is only valid for self-referential FKs, but '${columnName}' references '${columnDef.target}'`,
						tableName,
						columnName,
					);
				}
			}
		}
	}
}

/**
 * PostgreSQL UNIQUE constraints only support btree and hash index methods.
 * Other methods (gin, gist, brin, spgist, hnsw, bm25, etc.) cannot enforce
 * uniqueness and therefore cannot back a foreign key target column.
 * Treat undefined as 'btree' (the PostgreSQL default).
 */
const UNIQUE_CAPABLE_INDEX_METHODS = new Set(['btree', 'hash']);

/**
 * Validates FK target columns exist and are referenceable.
 *
 * For ALL FKs (single-column and composite):
 *   - Source and target column counts must match.
 *
 * For local-target FKs:
 *   - Every referenced column must exist on the target table.
 *
 * For single-column FKs only (the case `buildRefColumn` produces where both
 * `fk.columns.length === 1` AND `fk.references.columns.length === 1`):
 *   - Referenced column must be referenceable: singleton primary key,
 *     column-level `unique: true`, or a single-column UNIQUE index declared
 *     via SchemaConstraints covering exactly the referenced column with no
 *     partial-index `WHERE` clause, no expression columns, and using a
 *     uniqueness-capable index method (btree or hash).
 *   - Mirrors PostgreSQL error 42830 ("there is no unique constraint matching
 *     given keys for referenced table") at schema()-time instead of at DDL
 *     apply time.
 *
 * Composite PK members alone do not qualify as referenceable (matches PG strict
 * semantics): a column that is part of a composite PK still needs an explicit
 * UNIQUE constraint to be the target of an FK.
 */
function validateFkTargets(tables: readonly TableIR[]): void {
	const tableMap = new Map(tables.map((t) => [t.name, t]));

	for (const table of tables) {
		for (const fk of table.foreignKeys) {
			// R4-1: Source-column existence — guard against constraint-level FKs that
			// declare `columns: [...]` referencing local columns that don't exist on
			// the source table. Column-level FKs (via buildRefColumn) can't trigger
			// this because the source column IS the column being declared, but
			// SchemaConstraints.foreignKeys does not validate this elsewhere.
			for (const srcCol of fk.columns) {
				if (!table.columns.some((c) => c.name === srcCol)) {
					throw new SchemaValidationError(
						`Foreign key in '${table.name}' uses non-existent source column '${srcCol}'`,
						table.name,
						srcCol,
					);
				}
			}

			// Validate column counts. Zero-length arrays on either side are malformed
			// and should be flagged here rather than silently passed to PG.
			if (fk.columns.length === 0 || fk.references.columns.length === 0) {
				throw new SchemaValidationError(
					`Foreign key in '${table.name}' has zero-length \`columns\` or \`references\` array`,
					table.name,
					fk.columns[0],
				);
			}

			// R6-3a: source and target column counts must match for ALL FKs (composite included).
			// PostgreSQL requires a 1-to-1 mapping between source and referenced columns.
			if (fk.columns.length !== fk.references.columns.length) {
				throw new SchemaValidationError(
					`Foreign key in '${table.name}' has mismatched column counts: ` +
						`${fk.columns.length} source column(s) but ${fk.references.columns.length} referenced column(s)`,
					table.name,
					fk.columns[0],
				);
			}

			if (hasExternalSchema(fk.references.schema)) continue;

			const target = tableMap.get(fk.references.table);
			// Defensive: column-level FKs are pre-validated by validateRefs (Phase 1),
			// but table-level constraints.foreignKeys bypass that — so this gate is
			// the only barrier against constraint-based FKs to non-existent tables.
			// Throw rather than skip silently.
			if (!target) {
				throw new SchemaValidationError(
					`Foreign key in '${table.name}' references non-existent table '${fk.references.table}'`,
					table.name,
					fk.columns[0],
				);
			}

			// R6-3b: every referenced column must exist on local target tables.
			for (const refCol of fk.references.columns) {
				if (!target.columns.some((c) => c.name === refCol)) {
					throw new SchemaValidationError(
						`Foreign key in '${table.name}' references non-existent column '${target.name}.${refCol}'`,
						table.name,
						fk.columns[0],
					);
				}
			}

			// Uniqueness check is single-column-only — composites left to PostgreSQL.
			if (fk.columns.length !== 1 || fk.references.columns.length !== 1)
				continue;

			for (const refCol of fk.references.columns) {
				// Existence already validated by R6-3b above for all FKs — targetCol is guaranteed defined here.
				const targetCol = target.columns.find((c) => c.name === refCol);
				if (!targetCol) continue; // defensive
				// Uniqueness — a column is referenceable when any of the following holds:
				//   1. It is the table's singleton resolved primaryKey (covers explicit column-level PK,
				//      table-level singleton PK, and the implicit-id convention resolved by inferPrimaryKey).
				//   2. It has explicit `unique: true`.
				//   3. It is the sole column of a non-partial, non-expression single-column UNIQUE index
				//      declared via SchemaConstraints (partial indexes with a WHERE clause, or expression
				//      indexes, do NOT make a column referenceable — PG error 42830).
				// Members of a composite PK alone do not qualify (matches PG strict semantics).
				const isSingletonPk =
					typeof target.primaryKey === 'string' && target.primaryKey === refCol;
				const isUnique = targetCol.unique === true;
				// R2-F2: PG only allows UNIQUE constraints on btree/hash indexes —
				// gin/gist/brin/spgist/hnsw/bm25 cannot enforce uniqueness even when
				// `unique: true` is declared. Fail at schema() time instead of DDL apply.
				const isUniqueIndex =
					target.indexes?.some((idx) => {
						const method = idx.method ?? 'btree';
						return (
							idx.unique === true &&
							idx.columns.length === 1 &&
							idx.columns[0] === refCol &&
							idx.where === undefined &&
							(idx.expressions === undefined || idx.expressions.length === 0) &&
							UNIQUE_CAPABLE_INDEX_METHODS.has(method)
						);
					}) ?? false;
				if (!isSingletonPk && !isUnique && !isUniqueIndex) {
					// R2-F1: tailor the remediation hint based on the target's PK shape.
					// - composite PK (string[]): no single PK column to target; suggest
					//   marking unique or using a table-level composite FK.
					// - resolved single PK (string): point at the existing PK column.
					// - no PK at all: suggest the defaultPkColumnName convention.
					const isCompositePk = Array.isArray(target.primaryKey);
					const hasSingleResolvedPk = typeof target.primaryKey === 'string';
					const suggestion = isCompositePk
						? `Either mark '${target.name}.${refCol}' with \`unique: true\` or add a single-column unique index via SchemaConstraints — '${target.name}' has a composite primary key, so a single-column FK cannot target the PK directly (use a table-level composite FK referencing all PK columns if that is the intent).`
						: hasSingleResolvedPk
							? `Either mark the target column with \`unique: true\`, add a single-column unique index via SchemaConstraints, or change the FK to target the existing primary key column '${target.primaryKey as string}'.`
							: `Either mark the target column with \`unique: true\`, add a single-column unique index via SchemaConstraints, or — if '${refCol}' is your primary-key column convention — pass \`{ defaultPkColumnName: '${refCol}' }\` as the third argument to \`schema()\` (or omit the option entirely if '${refCol}' is 'id').`;
					throw new SchemaValidationError(
						`Foreign key in '${table.name}' targets '${target.name}.${refCol}' which is neither primary key nor unique. ${suggestion}`,
						table.name,
						fk.columns[0],
					);
				}
			}
		}
	}
}

/**
 * Collected ref info for a table.
 */
interface CollectedRef {
	columnName: string;
	target: string;
	options: RefOptions;
	localRelation: string; // Derived relation name
	inverseRelation: string; // Derived inverse relation name
	inverse: { name: string; many?: boolean } | undefined;
}

function parseColumnInverse(
	inverse: RefOptions['inverse'],
	table: string,
	column: string,
): CollectedRef['inverse'] {
	if (inverse === undefined) return undefined;
	if (typeof inverse === 'string') return { name: inverse };
	if (
		inverse !== null &&
		typeof inverse === 'object' &&
		Reflect.ownKeys(inverse).length === 2 &&
		Object.hasOwn(inverse, 'name') &&
		Object.hasOwn(inverse, 'many')
	) {
		const { name, many } = inverse;
		if (typeof name === 'string' && typeof many === 'boolean')
			return { name, many };
	}
	throw new SchemaValidationError(
		`Foreign key ${qualifiedClaim(table, column)} requires an inverse object with exactly a string name and a boolean many.`,
		table,
		column,
	);
}

function readConstraintEntries(
	constraints: SchemaConstraints | undefined,
): ReadonlyMap<string, SchemaTableOptions> {
	const entries = new Map<string, SchemaTableOptions>();
	if (constraints) {
		for (const table of Object.keys(constraints)) {
			if (!Object.hasOwn(constraints, table)) continue;
			const entry = constraints[table];
			if (entry !== undefined) entries.set(table, entry);
		}
	}
	return entries;
}

function validateConstraintInverseOptions(
	tableNames: readonly string[],
	constraintsByTable: ReadonlyMap<string, SchemaTableOptions>,
): void {
	if (constraintsByTable.size === 0) return;
	const names = new Set([...tableNames, ...constraintsByTable.keys()]);
	for (const table of names) {
		for (const fk of constraintsByTable.get(table)?.foreignKeys ?? []) {
			const { inverse } = fk.options;
			if (inverse !== undefined && typeof inverse !== 'string') {
				throw new SchemaValidationError(
					`The ${constraintForeignKeyLabel(table, fk)} only accepts a string inverse.`,
					table,
				);
			}
		}
	}
}

/**
 * Collects refs per table and validates multi-FK constraints.
 */
function collectRefs(
	definition: SchemaDefinition,
): Map<string, CollectedRef[]> {
	const refsByTable = new Map<string, CollectedRef[]>();

	for (const [tableName, tableDef] of Object.entries(definition)) {
		const refs: CollectedRef[] = [];
		const refsByTarget = new Map<string, CollectedRef[]>();

		for (const [columnName, columnDef] of Object.entries(tableDef)) {
			if (isRef(columnDef)) {
				const inverse = parseColumnInverse(
					columnDef.options.inverse,
					tableName,
					columnName,
				);
				// Derive relation names
				const localRelation = deriveLocalRelation(
					columnName,
					columnDef.options,
				);
				const inverseRelation = deriveInverseRelation(
					localRelation,
					tableName,
					inverse?.name,
					columnDef.target === tableName,
				);

				const ref = {
					columnName,
					target: columnDef.target,
					options: columnDef.options,
					localRelation,
					inverseRelation,
					inverse,
				};
				refs.push(ref);
				const byTarget = refsByTarget.get(ref.target);
				if (byTarget) byTarget.push(ref);
				else refsByTarget.set(ref.target, [ref]);
			}
		}

		// Validate multi-FK to same table requires explicit naming
		for (const [target, group] of refsByTarget) {
			if (group.length > 1 && target !== tableName) {
				// Multiple FKs to same non-self table - all must have 'as'
				for (const { columnName, options } of group) {
					if (!options.as) {
						throw new SchemaValidationError(
							`Multiple FKs to '${target}' require explicit 'as' naming. Column '${columnName}' has no 'as' option.`,
							tableName,
							columnName,
						);
					}
				}
			}
		}

		refsByTable.set(tableName, refs);
	}

	return refsByTable;
}

// Preserve the historical local check when there is no declared claim. When
// there is one, admission reports all the candidates for that key.
function validateLegacyLocalRelationNames(
	refsByTable: ReadonlyMap<string, CollectedRef[]>,
	relations: SchemaRelations,
): void {
	for (const [tableName, refs] of refsByTable) {
		const seenRelations = new Set<string>();
		for (const ref of refs) {
			const { roles } = ref.options;
			const names = roles
				? [
						roles.parent,
						roles.children,
						roles.ancestors ?? 'ancestors',
						roles.descendants ?? 'descendants',
					]
				: [ref.options.as ?? ref.localRelation];
			for (const name of names) {
				if (
					seenRelations.has(name) &&
					!relations.hasDeclaredClaim(tableName, name)
				) {
					throw new SchemaValidationError(
						`Duplicate relation name '${name}'`,
						tableName,
						ref.columnName,
					);
				}
				seenRelations.add(name);
			}
		}
	}
}

// ============================================================================
// Naming Derivation
// ============================================================================

/**
 * Derives local relation name from column name.
 * authorId -> author, user_id -> user
 */
function deriveLocalRelation(columnName: string, options: RefOptions): string {
	if (options.as) {
		return options.as;
	}

	// Remove 'Id' suffix (camelCase)
	if (columnName.endsWith('Id')) {
		return columnName.slice(0, -2);
	}

	// Remove '_id' suffix (snake_case - shouldn't happen but handle it)
	if (columnName.endsWith('_id')) {
		return columnName.slice(0, -3);
	}

	// Fallback: use column name as-is
	return columnName;
}

/**
 * Derives inverse relation name.
 * Default pattern: {localRelation}_{tableName}
 */
function deriveInverseRelation(
	localRelation: string,
	sourceTable: string,
	name: string | undefined,
	isSelfRef: boolean,
): string {
	// Self-ref doesn't use standard inverse naming
	if (isSelfRef) {
		return ''; // Handled via roles
	}

	return name || `${localRelation}_${sourceTable}`;
}

// ============================================================================
// Table Building
// ============================================================================

/**
 * Returns the ColumnType of the primary key in the target table definition.
 * Falls back to 'uuid' if the target is not found or has no explicit PK.
 */
function getTargetPkType(
	definition: SchemaDefinition,
	target: string,
): ColumnType {
	const targetDef = definition[target];
	if (!targetDef) return 'uuid';

	for (const [, colDef] of Object.entries(targetDef)) {
		if (isRef(colDef)) continue;
		const def = normalizeColumnDef(colDef);
		if (def.primaryKey) return def.type;
	}

	if ('id' in targetDef) {
		const idDef = targetDef.id;
		if (idDef)
			return isRef(idDef)
				? (idDef.options.type ?? 'uuid')
				: normalizeColumnDef(idDef).type;
	}
	return 'uuid';
}

/**
 * Returns the ColumnType for a specific named column in a target table definition.
 * Used by buildRefColumn to derive the source column type when `references` points
 * to a non-PK unique column. For a ref without an explicit type, follow the
 * referenced column to infer its type. Returns `undefined` when unresolved.
 */
function getReferencedColumnType(
	targetDef: TableDef,
	referencedCol: string,
	definition?: SchemaDefinition,
	visited?: Set<string>,
): ColumnType | undefined {
	const colDef = targetDef[referencedCol];
	if (!colDef) return undefined;
	if (isRef(colDef)) {
		if (colDef.options.type !== undefined) return colDef.options.type;
		// R6-5 (chained ref): follow the chain to resolve the final concrete type.
		// Guard against cycles and runaway chains with a visited-key accumulator.
		if (!definition) return undefined;
		const chainedTableName = colDef.target;
		const chainedTargetDef = definition[chainedTableName];
		if (!chainedTargetDef) return undefined;
		// The chained ref's referenced column: options.references[0] ?? 'id'
		const chainedRefCols = colDef.options.references;
		const firstChainedRefCol =
			chainedRefCols && chainedRefCols.length === 1
				? chainedRefCols[0]
				: undefined;
		const chainedRefCol: string = firstChainedRefCol ?? 'id';
		// Visited key uniquely identifies the (tableDef, column) pair in the chain.
		const visitedKey = `${chainedTableName}.${chainedRefCol}`;
		const seen = visited ?? new Set<string>();
		if (seen.has(visitedKey)) return undefined; // cycle detected
		seen.add(visitedKey);
		return getReferencedColumnType(
			chainedTargetDef,
			chainedRefCol,
			definition,
			seen,
		);
	}
	return normalizeColumnDef(colDef).type;
}

/**
 * Builds a FK column + ForeignKeyIR pair from a ref definition.
 */
function buildRefColumn(
	tableName: string,
	columnName: string,
	columnDef: RefDefinition,
	definition: SchemaDefinition,
): { col: ColumnIR; fk: ForeignKeyIR } {
	// R5-1: When options.references specifies a single target column, derive the
	// source column type from THAT column's type rather than the target's PK type.
	// This prevents a type mismatch when the FK points at a unique non-PK column
	// that has a different type than the table's PK (e.g. email:string vs id:uuid).
	const targetDef = definition[columnDef.target];
	const externalSchema = normalizeReferenceSchema(columnDef.options.schema);
	if (externalSchema !== undefined) {
		throw new SchemaValidationError(
			`Cannot infer column type for foreign key column '${columnName}' to external table '${externalSchema}.${columnDef.target}'. Declare the source column with an explicit type and add the external foreign key at the table level with SchemaConstraints.foreignKeys.`,
			undefined,
			columnName,
		);
	}
	const targetCol =
		columnDef.options.references?.length === 1
			? columnDef.options.references[0]
			: undefined;
	const type =
		columnDef.options.type ??
		(targetCol && targetDef
			? (getReferencedColumnType(targetDef, targetCol, definition) ??
				getTargetPkType(definition, columnDef.target))
			: getTargetPkType(definition, columnDef.target));
	const col: Mutable<ColumnIR> = {
		name: columnName,
		type,
		nullable: columnDef.options.nullable ?? false,
	};
	if (columnDef.options.js !== undefined) {
		validateColumnJsReadType(columnName, type, columnDef.options.js);
		col.js = columnDef.options.js;
	}
	if (columnDef.options.unique) col.unique = true;
	if (columnDef.options.autoIncrement) col.autoIncrement = true;

	if (
		columnDef.options.references &&
		columnDef.options.references.length !== 1
	) {
		throw new SchemaValidationError(
			`FK column '${columnName}' got 'references' with ${columnDef.options.references.length} columns; column-level FK requires exactly one target column (use table-level foreignKeys for composite FKs).`,
		);
	}
	const fk: Mutable<ForeignKeyIR> = {
		columns: [columnName],
		references: {
			table: columnDef.target,
			columns: columnDef.options.references ?? ['id'],
			...(externalSchema !== undefined ? { schema: externalSchema } : {}),
		},
	};
	return {
		col: col as ColumnIR,
		fk: completeForeignKey(tableName, fk, columnDef.options, columnName),
	};
}

/** The key with the actions, attributes and name of its `ref()`. */
function completeForeignKey(
	tableName: string,
	fk: Mutable<ForeignKeyIR>,
	options: RefOptions,
	columnName?: string,
): ForeignKeyIR {
	if (options.onDelete) fk.onDelete = options.onDelete;
	if (options.onUpdate) fk.onUpdate = options.onUpdate;
	const { match, onDeleteColumns, deferrable, deferred } = options;
	const { notEnforced, notValid } = options;
	const attributes = {
		...(match === undefined ? {} : { match }),
		...(onDeleteColumns === undefined ? {} : { onDeleteColumns }),
		...(deferrable === undefined ? {} : { deferrable }),
		...(deferred === undefined ? {} : { deferred }),
		...(notEnforced === undefined ? {} : { notEnforced }),
		...(notValid === undefined ? {} : { notValid }),
	};
	const problem = foreignKeyAttributeProblem({ ...fk, ...attributes });
	if (problem !== undefined)
		throw new SchemaValidationError(
			describeForeignKeyProblem(tableName, fk, problem),
			tableName,
			columnName,
		);
	return nameForeignKey(
		{ ...fk, ...statedForeignKeyAttributes(attributes) },
		options,
	);
}

function nameForeignKey(
	fk: Mutable<ForeignKeyIR>,
	{ name }: RefOptions,
): ForeignKeyIR {
	if (name === undefined) return fk;
	fk.name = name;
	return recordForeignKeyName(fk, { name, source: 'declaration' });
}

function validateAutoIncrementDefault(
	tableName: string,
	columnName: string,
	options: { autoIncrement?: boolean; default?: unknown },
): void {
	if (options.autoIncrement && options.default !== undefined) {
		throw new SchemaValidationError(
			`Column "${tableName}.${columnName}" cannot combine autoIncrement with an authored default`,
		);
	}
}

/**
 * Builds a regular ColumnIR from a normalized column definition.
 */
function buildRegularColumn(
	tableName: string,
	columnName: string,
	columnDef: ColumnDef,
): { col: ColumnIR; isPk: boolean } {
	const def = normalizeColumnDef(columnDef);
	validateAutoIncrementDefault(tableName, columnName, def);
	const col: Mutable<ColumnIR> = {
		name: columnName,
		type: def.type,
		nullable: def.nullable ?? false,
	};
	if (def.js !== undefined) {
		validateColumnJsReadType(columnName, def.type, def.js, def.dbType);
		col.js = def.js;
	}
	if (def.dbType?.trim()) col.originalDbType = def.dbType.trim();
	if (def.dbTypeKind === 'composite')
		Object.defineProperty(col, 'originalDbTypeKind', { value: def.dbTypeKind });
	if (def.unique) col.unique = def.unique;
	if (def.autoIncrement) col.autoIncrement = def.autoIncrement;
	if (def.default !== undefined) col.default = def.default;
	return { col: col as ColumnIR, isPk: def.primaryKey ?? false };
}

/**
 * Builds columns, foreign keys, and explicit primary key list for a table.
 */
function buildColumnsForTable(
	tableName: string,
	tableDef: TableDef,
	definition: SchemaDefinition,
): { columns: ColumnIR[]; foreignKeys: ForeignKeyIR[]; primaryKey: string[] } {
	const columns: ColumnIR[] = [];
	const foreignKeys: ForeignKeyIR[] = [];
	const primaryKey: string[] = [];

	for (const [columnName, columnDef] of Object.entries(tableDef)) {
		if (isRef(columnDef)) {
			validateAutoIncrementDefault(tableName, columnName, columnDef.options);
			const { col, fk } = buildRefColumn(
				tableName,
				columnName,
				columnDef,
				definition,
			);
			columns.push(col);
			foreignKeys.push(fk);
			if (columnDef.options.isPrimaryKey) primaryKey.push(columnName);
		} else {
			const { col, isPk } = buildRegularColumn(
				tableName,
				columnName,
				columnDef,
			);
			columns.push(col);
			if (isPk) primaryKey.push(columnName);
		}
	}
	return { columns, foreignKeys, primaryKey };
}

/**
 * Infers the final primary key from explicit declarations, the implicit-PK name
 * convention, or FK columns (for junction tables).
 *
 * Resolution order:
 *   1. Explicit `primaryKey: true` on column(s)
 *   2. Column matching `defaultPkColumnName` (options.defaultPkColumnName) — skipped
 *      when set to `null` (strict mode)
 *   3. FK columns (composite PK for junction tables — applies regardless of option)
 *   4. No primary key
 */
function inferPrimaryKey(
	primaryKey: string[],
	foreignKeys: ForeignKeyIR[],
	columns: ColumnIR[],
	options?: { defaultPkColumnName?: string | null },
): string | readonly string[] | undefined {
	if (primaryKey.length > 0) {
		return primaryKey.length === 1 ? (primaryKey[0] as string) : primaryKey;
	}
	// Implicit PK convention BEFORE FK fallback. Honoured unless explicitly
	// disabled with `defaultPkColumnName: null`. Empty/whitespace-only strings
	// are rejected at schemaToModelIR() time (R6-L1 guard fires before this runs).
	const pkColName =
		options?.defaultPkColumnName === undefined
			? 'id'
			: options.defaultPkColumnName;
	if (pkColName !== null && columns.some((c) => c.name === pkColName)) {
		return pkColName;
	}
	// FK fallback for junction tables (applies regardless of the option above).
	const fkColumns = foreignKeys.flatMap((fk) => fk.columns);
	if (fkColumns.length > 0) {
		return fkColumns.length === 1 ? fkColumns[0] : fkColumns;
	}
	return undefined;
}

/**
 * Builds pseudo-columns for self-referential FKs with roles.
 */
function buildPseudoColumns(
	tableName: string,
	refsByTable: Map<string, CollectedRef[]>,
	finalPk: string | readonly string[] | undefined,
): PseudoColumnMetadata[] {
	const pseudoColumns: PseudoColumnMetadata[] = [];
	const refs = refsByTable.get(tableName) ?? [];
	const pkColumn =
		typeof finalPk === 'string' ? finalPk : (finalPk?.[0] ?? 'id');

	for (const ref of refs) {
		if (
			!hasExternalSchema(ref.options.schema) &&
			ref.options.roles &&
			ref.target === tableName
		) {
			pseudoColumns.push(
				createPseudoColumnMetadata(
					tableName,
					ref.columnName,
					pkColumn,
					ref.options.roles.parent,
					ref.options.roles.children,
				),
			);
		}
	}
	return pseudoColumns;
}

/**
 * Builds IndexIR entries from column-level `index: true` declarations.
 */
function buildColumnIndexes(tableName: string, tableDef: TableDef): IndexIR[] {
	const indexes: IndexIR[] = [];
	for (const [columnName, columnDef] of Object.entries(tableDef)) {
		if (isRef(columnDef)) continue;
		const def = normalizeColumnDef(columnDef);
		if (def.index) {
			indexes.push({
				name: `idx_${tableName}_${columnName}`,
				columns: [columnName],
				unique: false,
			});
		}
	}
	return indexes;
}

/** Refuses a constraint that no PostgreSQL column set can satisfy, and writes the absent form of each unset option. */
function buildUniqueConstraints(
	tableName: string,
	declared: readonly SchemaUniqueConstraintOptions[],
	columns: readonly ColumnIR[],
): UniqueConstraintIR[] {
	const known = new Set(columns.map((column) => column.name));
	const names = new Set<string>();
	return declared.map((constraint) => {
		const { name } = constraint;
		const refuse = (message: string): never => {
			throw new SchemaValidationError(
				`UNIQUE constraint "${name}" on "${tableName}" ${message}`,
				tableName,
			);
		};
		if (!name) refuse('needs a name');
		if (names.has(name)) refuse('is declared twice');
		names.add(name);
		if (constraint.columns.length < 2)
			refuse(
				"needs at least two columns; for one column, use the column option 'unique: true'",
			);
		for (const [option, listed] of [
			['columns', constraint.columns],
			['include', constraint.include ?? []],
		] as const)
			for (const column of listed)
				if (!known.has(column))
					refuse(`names unknown column "${column}" in '${option}'`);
		const repeated = constraint.columns.find(
			(column, index) => constraint.columns.indexOf(column) !== index,
		);
		if (repeated !== undefined)
			refuse(`repeats column "${repeated}" in 'columns'`);
		if (
			constraint.initiallyDeferred === true &&
			constraint.deferrable === false
		)
			refuse(
				"cannot combine 'initiallyDeferred: true' with 'deferrable: false'",
			);
		return {
			name,
			columns: [...constraint.columns],
			...(constraint.include?.length
				? { include: [...constraint.include] }
				: {}),
			...(constraint.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
			...(constraint.deferrable || constraint.initiallyDeferred
				? { deferrable: true }
				: {}),
			...(constraint.initiallyDeferred ? { initiallyDeferred: true } : {}),
		};
	});
}

/**
 * Processes table-level constraints (indexes, CHECK constraints, composite FKs).
 */
function buildTableConstraints(
	tableName: string,
	tableConstraints: SchemaTableOptions | undefined,
): {
	extraIndexes: IndexIR[];
	checkConstraints: CheckConstraintIR[];
	extraForeignKeys: ForeignKeyIR[];
} {
	const extraIndexes: IndexIR[] = [];
	const checkConstraints: CheckConstraintIR[] = [];
	const extraForeignKeys: ForeignKeyIR[] = [];

	if (!tableConstraints) {
		return { extraIndexes, checkConstraints, extraForeignKeys };
	}

	if (tableConstraints.indexes) {
		for (const idx of tableConstraints.indexes) {
			validateSchemaIndexOptions(tableName, idx);
			const indexIR: Mutable<IndexIR> = {
				name: idx.name ?? `idx_${tableName}_${idx.columns.join('_')}`,
				columns: idx.columns,
				unique: idx.unique ?? false,
			};
			if (idx.nullsNotDistinct !== undefined) {
				indexIR.nullsNotDistinct = idx.nullsNotDistinct;
			}
			if (idx.method) indexIR.method = idx.method;
			if (idx.where) indexIR.where = idx.where;
			if (idx.include !== undefined) indexIR.include = idx.include;
			if (idx.opclass) indexIR.opclass = idx.opclass;
			if (idx.with) indexIR.with = idx.with;
			extraIndexes.push(indexIR as IndexIR);
		}
	}

	if (tableConstraints.checkConstraints) {
		for (const chk of tableConstraints.checkConstraints) {
			checkConstraints.push({
				name: chk.name,
				expression: `CHECK (${chk.expression})`,
			});
		}
	}

	if (tableConstraints.foreignKeys) {
		for (const fkRef of tableConstraints.foreignKeys) {
			if (fkRef.options.isPrimaryKey !== undefined) {
				throw new SchemaValidationError(
					"Table-level foreignKeys cannot use 'isPrimaryKey'.",
					tableName,
				);
			}
			if (fkRef.options.js !== undefined) {
				throw new SchemaValidationError(
					`Table-level foreignKeys cannot use 'js'; declare js on a column-level ref() instead.`,
					tableName,
				);
			}
			if (!fkRef.options.columns?.length) {
				throw new SchemaValidationError(
					`Composite FK on "${tableName}" → "${fkRef.target}" requires 'columns' option`,
					tableName,
				);
			}
			const externalSchema = normalizeReferenceSchema(fkRef.options.schema);
			const fk: Mutable<ForeignKeyIR> = {
				columns: [...fkRef.options.columns],
				references: {
					table: fkRef.target,
					columns: fkRef.options.references
						? [...fkRef.options.references]
						: ['id'],
					...(externalSchema !== undefined ? { schema: externalSchema } : {}),
				},
			};
			extraForeignKeys.push(completeForeignKey(tableName, fk, fkRef.options));
		}
	}

	return { extraIndexes, checkConstraints, extraForeignKeys };
}

/**
 * Builds TableIR objects from schema definition.
 */
function buildTables(
	definition: SchemaDefinition,
	refsByTable: Map<string, CollectedRef[]>,
	tableNames: string[],
	constraintsByTable: ReadonlyMap<string, SchemaTableOptions>,
	options?: SchemaOptions,
): TableIR[] {
	const tables: TableIR[] = [];

	for (const tableName of tableNames) {
		const tableDef = definition[tableName];
		if (!tableDef) continue;
		const tableConstraints = constraintsByTable.get(tableName);
		const lifecycleDirectives = [
			tableConstraints?.adopt === true ? 'adopt' : undefined,
			tableConstraints?.replace === true ? 'replace' : undefined,
			tableConstraints?.readdress === undefined ? undefined : 'readdress',
		].filter((directive): directive is string => directive !== undefined);
		if (lifecycleDirectives.length > 1)
			throw new Error(
				`schema table ${tableName} cannot set more than one lifecycle directive (${lifecycleDirectives.join(', ')})`,
			);

		const { columns, foreignKeys, primaryKey } = buildColumnsForTable(
			tableName,
			tableDef,
			definition,
		);
		const finalPk = inferPrimaryKey(primaryKey, foreignKeys, columns, options);
		const pseudoColumns = buildPseudoColumns(tableName, refsByTable, finalPk);
		const columnIndexes = buildColumnIndexes(tableName, tableDef);
		const { extraIndexes, checkConstraints, extraForeignKeys } =
			buildTableConstraints(tableName, tableConstraints);
		const uniqueConstraints = buildUniqueConstraints(
			tableName,
			tableConstraints?.uniqueConstraints ?? [],
			columns,
		);

		const table: TableIR = {
			name: tableName,
			...(tableConstraints?.adopt === true ? { adopt: true as const } : {}),
			...(tableConstraints?.replace === true ? { replace: true as const } : {}),
			...(tableConstraints?.readdress
				? { readdress: tableConstraints.readdress }
				: {}),
			columns,
			...(finalPk !== undefined ? { primaryKey: finalPk } : {}),
			foreignKeys: [...foreignKeys, ...extraForeignKeys],
			indexes: [...columnIndexes, ...extraIndexes],
			...(checkConstraints.length > 0 ? { checkConstraints } : {}),
			...(uniqueConstraints.length > 0 ? { uniqueConstraints } : {}),
			...(pseudoColumns.length > 0 ? { pseudoColumns } : {}),
		};
		tables.push(table);
	}

	return tables;
}

/**
 * Normalizes column definition to object form.
 */
function normalizeColumnDef(def: ColumnDef): {
	type: SchemaColumnType;
	js?: ColumnJsReadType;
	dbType?: string;
	dbTypeKind?: 'composite';
	nullable?: boolean;
	unique?: boolean;
	primaryKey?: boolean;
	autoIncrement?: boolean;
	default?: unknown;
	index?: boolean;
} {
	if (typeof def === 'string') {
		return { type: def };
	}
	return def;
}

function formatJsReadType(js: unknown): string {
	return typeof js === 'string' ? js : String(js);
}

function validateColumnJsReadType(
	columnName: string,
	columnType: ColumnType,
	js: unknown,
	dbType?: string,
): asserts js is ColumnJsReadType {
	if (js !== 'bigint' && js !== 'number' && js !== 'string') {
		throw new SchemaValidationError(
			`column '${columnName}': invalid \`js\` value '${formatJsReadType(js)}'; expected 'bigint' | 'number' | 'string'`,
			undefined,
			columnName,
		);
	}
	if (columnType === 'decimal' && js === 'bigint') {
		throw new SchemaValidationError(
			`column '${columnName}': decimal read type must be 'number' or 'string'`,
			undefined,
			columnName,
		);
	}
	const quotedNativeNames = new Set([
		'pg_catalog',
		'numeric',
		'int8',
		'float8',
		'float4',
	]);
	const storageName = dbType
		?.trim()
		.replace(/\s+/g, ' ')
		.replace(/"([a-z][a-z0-9_]*)"/g, (quoted, name: string) =>
			quotedNativeNames.has(name) ? name : quoted,
		);
	if (
		columnType === 'decimal' &&
		storageName !== undefined &&
		/^(?:pg_catalog\.)?(?:real|float4|double precision|float8|float)(?:\s*\(\s*\d+\s*\))?$/i.test(
			storageName,
		)
	) {
		throw new SchemaValidationError(
			`column '${columnName}': \`js\` read type is unavailable for floating storage`,
			undefined,
			columnName,
		);
	}
	if (
		storageName !== undefined &&
		(columnType === 'decimal' || columnType === 'bigint')
	) {
		const exactDecimal =
			/^(?:pg_catalog\.)?(?:numeric|decimal)(?:\s*\(\s*\d+\s*(?:,\s*-?\d+\s*)?\))?$/i.test(
				storageName,
			);
		const exactBigint =
			/^(?:(?:pg_catalog\.)?(?:bigint|int8)|bigserial|serial8)$/i.test(
				storageName,
			) || /^"(?:bigserial|serial8)"$/.test(storageName);
		if (
			(columnType === 'decimal' && !exactDecimal) ||
			(columnType === 'bigint' && !exactBigint && !exactDecimal)
		)
			throw new SchemaValidationError(
				`column '${columnName}': \`js\` read type requires scalar exact storage`,
				undefined,
				columnName,
			);
	}
	if (columnType !== 'bigint' && columnType !== 'decimal') {
		throw new SchemaValidationError(
			`column '${columnName}': \`js\` read type is only valid on \`type: 'bigint'\` or \`type: 'decimal'\` columns (got type '${columnType}')`,
			undefined,
			columnName,
		);
	}
}

// ============================================================================
// Relation Building
// ============================================================================

/**
 * Builds RelationIR objects from collected refs.
 */
const RESERVED_RELATION_NAMES = new Set([
	'*',
	'truncate',
	'vacuum',
	'storageSize',
	'alterColumn',
	'indexes',
	...Object.getOwnPropertyNames(Object.prototype),
]);

interface RelationNameClaim {
	table: string;
	name: string;
	label: string;
	declared: boolean;
	violation?: string;
}

function qualifiedClaim(table: string, name: string): string {
	return `${JSON.stringify(table)}.${JSON.stringify(name)}`;
}

function compareClaimNames(a: RelationNameClaim, b: RelationNameClaim): number {
	if (a.table !== b.table) return a.table < b.table ? -1 : 1;
	if (a.name === b.name) return 0;
	return a.name < b.name ? -1 : 1;
}

class SchemaRelations {
	readonly modelRelations = new Map<string, RelationIR>();
	private readonly claims = new Map<
		string,
		{ claims: RelationNameClaim[]; declared: boolean; modelKey: boolean }
	>();

	hasDeclaredClaim(table: string, name: string): boolean {
		return (
			this.claims.get(`relation:${table}.${name}`)?.declared === true ||
			this.claims.has(`refusal:${qualifiedClaim(table, name)}`)
		);
	}

	private record(claim: RelationNameClaim, modelKey: boolean): void {
		// Only candidates that contribute a relation compete for the model's
		// serialized index key. Rejected options group by their exact address.
		const key = modelKey
			? `relation:${claim.table}.${claim.name}`
			: `refusal:${qualifiedClaim(claim.table, claim.name)}`;
		const existing = this.claims.get(key);
		if (existing) {
			existing.claims.push(claim);
			existing.declared ||= claim.declared;
		} else {
			this.claims.set(key, {
				claims: [claim],
				declared: claim.declared,
				modelKey,
			});
		}
	}

	refuse(table: string, name: string, label: string, violation: string): void {
		this.record({ table, name, label, declared: true, violation }, false);
	}

	add(
		relation: RelationIR,
		label: string,
		declared: string | undefined,
		keepExisting = false,
		violation?: string,
	): void {
		const { source, name } = relation;
		const usesDeclaredName = declared === name;
		if (declared !== undefined && !usesDeclaredName) {
			// Legacy derivation can fall back from an explicitly empty name.
			this.refuse(
				source,
				declared,
				label,
				violation ?? 'the declared name is empty',
			);
		}
		this.record(
			{
				table: source,
				name,
				label,
				declared: usesDeclaredName,
				...(usesDeclaredName && violation !== undefined ? { violation } : {}),
			},
			true,
		);
		const key = `${source}.${name}`;
		if (!keepExisting || !this.modelRelations.has(key)) {
			this.modelRelations.set(key, relation);
		}
	}

	validate(tables: readonly TableIR[]): void {
		const columns = new Map(
			tables.map((table) => [
				table.name,
				new Set(table.columns.map(({ name }) => name)),
			]),
		);
		let first:
			| {
					claim: RelationNameClaim;
					claims: RelationNameClaim[];
					reasons: Set<string>;
			  }
			| undefined;
		for (const { claims, declared, modelKey } of this.claims.values()) {
			if (!declared) continue;
			const reasons = new Set<string>();
			let earliest: RelationNameClaim | undefined;
			if (modelKey && claims.length > 1)
				reasons.add('collides with another relation name');
			for (const claim of claims) {
				const { table, name } = claim;
				if (columns.get(table)?.has(name)) {
					reasons.add('collides with a column');
				}
				if (claim.declared) {
					if (claim.violation) reasons.add(claim.violation);
					if (name === '') reasons.add('the declared name is empty');
					if (name.includes('.'))
						reasons.add('the declared name contains a dot');
					if (RESERVED_RELATION_NAMES.has(name))
						reasons.add('the declared name is reserved');
				}
				if (!earliest || compareClaimNames(claim, earliest) < 0)
					earliest = claim;
			}
			if (!earliest || !reasons.size) continue;
			const order = first ? compareClaimNames(earliest, first.claim) : -1;
			if (!first || order < 0) {
				first = { claim: earliest, claims, reasons };
			} else if (order === 0) {
				first.claims = [...first.claims, ...claims];
				for (const reason of reasons) first.reasons.add(reason);
			}
		}
		if (first) {
			const { table, name } = first.claim;
			const reported = new Set(first.claims);
			// An actual candidate at the rejected option's exact address still
			// belongs in the diagnostic even if it is valid in isolation.
			for (const key of [
				`relation:${table}.${name}`,
				`refusal:${qualifiedClaim(table, name)}`,
			]) {
				for (const claim of this.claims.get(key)?.claims ?? []) {
					if (claim.table === table && claim.name === name) reported.add(claim);
				}
			}
			const columnLabels = new Set<string>();
			const labels: string[] = [];
			for (const claim of reported) {
				const address = qualifiedClaim(claim.table, claim.name);
				if (columns.get(claim.table)?.has(claim.name))
					columnLabels.add(`column ${address}`);
				const kind = claim.declared ? 'declared' : 'derived';
				labels.push(`${claim.label} claims ${address} (${kind})`);
			}
			throw new SchemaValidationError(
				`Duplicate or invalid relation name ${qualifiedClaim(table, name)}: ${[...first.reasons].sort().join(', ')}. Claims: ${[...columnLabels, ...labels].sort().join('. ')}.`,
				table,
			);
		}
	}
}

function buildRelations(
	relations: SchemaRelations,
	tables: readonly TableIR[],
	refsByTable: Map<string, CollectedRef[]>,
	tableNames: string[],
	definition: SchemaDefinition,
	constraintsByTable: ReadonlyMap<string, SchemaTableOptions>,
): SchemaValidationError | undefined {
	const tablesByName = new Map(tables.map((table) => [table.name, table]));
	let inverseCardinalityError: SchemaValidationError | undefined;

	for (const tableName of tableNames) {
		const refs = refsByTable.get(tableName) || [];

		for (const ref of refs) {
			// RelationIR has no schema field; schema-qualified refs are DDL FKs only.
			if (hasExternalSchema(ref.options.schema)) continue;

			const foreignKey = tablesByName
				.get(tableName)
				?.foreignKeys.find(
					(fk) =>
						fk.columns.length === 1 &&
						fk.columns[0] === ref.columnName &&
						fk.references.table === ref.target,
				);
			if (!foreignKey) {
				throw new Error(
					`Missing built foreign key for '${tableName}.${ref.columnName}'`,
				);
			}
			const referencedKey = [...foreignKey.references.columns];
			const provenance = `foreign key ${qualifiedClaim(tableName, ref.columnName)}`;

			if (ref.options.roles) {
				// Self-referential - generate 4 relations
				const roles = ref.options.roles;
				for (const option of ['as', 'inverse'] as const) {
					const name = option === 'as' ? ref.options.as : ref.inverse?.name;
					if (name !== undefined) {
						relations.refuse(
							tableName,
							name,
							`${provenance} ${option}`,
							`${option} cannot be used with roles`,
						);
					}
				}

				// 1. Direct parent (belongsTo)
				relations.add(
					{
						name: roles.parent,
						type: 'belongsTo',
						source: tableName,
						target: tableName,
						foreignKey: ref.columnName,
						sourceKey: referencedKey,
						targetKey: referencedKey,
						cardinality: 'one',
						optionality: ref.options.nullable ? 'optional' : 'required',
						includeStrategy: 'auto',
						joinDefault: 'auto',
					},
					`${provenance} roles.parent`,
					roles.parent,
				);

				// 2. Direct children (hasMany)
				relations.add(
					{
						name: roles.children,
						type: 'hasMany',
						source: tableName,
						target: tableName,
						foreignKey: ref.columnName,
						sourceKey: referencedKey,
						targetKey: referencedKey,
						cardinality: 'many',
						optionality: 'optional', // Children are always optional
						includeStrategy: 'auto',
						joinDefault: 'auto',
					},
					`${provenance} roles.children`,
					roles.children,
				);

				// 3. Recursive ancestors (hasMany with recursive metadata)
				const ancestorsName = roles.ancestors || 'ancestors';
				relations.add(
					{
						name: ancestorsName,
						type: 'hasMany',
						source: tableName,
						target: tableName,
						foreignKey: ref.columnName,
						sourceKey: referencedKey,
						targetKey: referencedKey,
						cardinality: 'many',
						optionality: 'optional',
						includeStrategy: 'auto',
						joinDefault: 'auto',
						recursive: {
							direction: 'up',
							maxDepth: 10,
							through: roles.parent,
						},
					},
					`${provenance} roles.ancestors`,
					roles.ancestors,
				);

				// 4. Recursive descendants (hasMany with recursive metadata)
				const descendantsName = roles.descendants || 'descendants';
				relations.add(
					{
						name: descendantsName,
						type: 'hasMany',
						source: tableName,
						target: tableName,
						foreignKey: ref.columnName,
						sourceKey: referencedKey,
						targetKey: referencedKey,
						cardinality: 'many',
						optionality: 'optional',
						includeStrategy: 'auto',
						joinDefault: 'auto',
						recursive: {
							direction: 'down',
							maxDepth: 10,
							through: roles.children,
						},
					},
					`${provenance} roles.descendants`,
					roles.descendants,
				);
			} else {
				// Standard relation - generate belongsTo and inverse hasMany/hasOne
				const isUnique =
					ref.options.unique === true ||
					(ref.options.isPrimaryKey === true &&
						tablesByName.get(tableName)?.primaryKey === ref.columnName);

				// 1. belongsTo from source to target
				relations.add(
					{
						name: ref.localRelation,
						type: 'belongsTo',
						source: tableName,
						target: ref.target,
						foreignKey: ref.columnName,
						targetKey: referencedKey,
						cardinality: 'one',
						optionality: ref.options.nullable ? 'optional' : 'required',
						includeStrategy: 'auto',
						joinDefault: 'auto',
					},
					`${provenance} as`,
					ref.options.as,
				);

				// 2. Inverse relation from target to source
				const inverseType: RelationType = isUnique ? 'hasOne' : 'hasMany';
				const inverseCardinality = isUnique ? 'one' : 'many';
				if (
					!inverseCardinalityError &&
					ref.inverse?.many !== undefined &&
					ref.inverse.many !== (inverseType === 'hasMany')
				) {
					inverseCardinalityError = new SchemaValidationError(
						`Foreign key ${qualifiedClaim(tableName, ref.columnName)} declares inverse ${qualifiedClaim(ref.target, ref.inverse.name)} as ${ref.inverse.many ? 'hasMany' : 'hasOne'}, but the foreign key produces ${inverseType}.`,
						tableName,
						ref.columnName,
					);
				}

				relations.add(
					{
						name: ref.inverseRelation,
						type: inverseType,
						source: ref.target,
						target: tableName,
						foreignKey: ref.columnName,
						sourceKey: referencedKey,
						cardinality: inverseCardinality,
						optionality: 'optional', // Inverse is always optional
						includeStrategy: 'auto',
						joinDefault: 'auto',
					},
					`${provenance} inverse`,
					ref.inverse?.name,
				);
			}
		}
	}

	addCompositeConstraintRelations(relations, tableNames, constraintsByTable);
	addExportedSingletonRelations(
		relations,
		tablesByName,
		definition,
		constraintsByTable,
	);
	return inverseCardinalityError;
}

function deriveCompositeConstraintRelationName(
	fkColumn: string,
	options: RefOptions,
): string {
	return deriveLocalRelation(fkColumn, options);
}

function constraintForeignKeyLabel(
	table: string,
	{ target, options }: RefDefinition,
): string {
	const { columns = [], name, references = ['id'], schema } = options;
	const list = (keys: readonly string[]) =>
		`(${keys.map((key) => JSON.stringify(key)).join(', ')})`;
	const source = `${JSON.stringify(table)} ${list(columns)}`;
	const destination =
		schema === undefined
			? JSON.stringify(target)
			: qualifiedClaim(schema, target);
	const label =
		name === undefined
			? `constraint foreign key ${source}`
			: `constraint foreign key ${JSON.stringify(name)} on ${source}`;
	return `${label} referencing ${destination} ${list(references)}`;
}

function addCompositeConstraintRelations(
	relations: SchemaRelations,
	tableNames: readonly string[],
	constraintsByTable: ReadonlyMap<string, SchemaTableOptions>,
): void {
	if (constraintsByTable.size === 0) return;

	const tableSet = new Set(tableNames);

	for (const tableName of tableNames) {
		const foreignKeys = constraintsByTable.get(tableName)?.foreignKeys;
		if (!foreignKeys) continue;

		for (const fkRef of foreignKeys) {
			const { columns, roles } = fkRef.options;
			if (roles) {
				const entries = Object.entries(roles).filter(
					([, value]) => typeof value === 'string',
				);
				if (!entries.length) entries.push(['roles', 'roles']);
				const label = constraintForeignKeyLabel(tableName, fkRef);
				for (const [role, declaredName] of entries) {
					relations.refuse(
						tableName,
						declaredName,
						`${label} roles.${role}`,
						'roles are not allowed on constraint foreign keys',
					);
				}
			}
			if (hasExternalSchema(fkRef.options.schema)) continue;
			if (!tableSet.has(fkRef.target)) continue;

			if (!columns?.length) continue;
			const references = fkRef.options.references ?? ['id'];

			// Column-level ref() already derives navigable single-column relations.
			if (columns.length === 1 && references.length === 1) continue;

			const foreignKey = [...columns];
			const referencedKey = [...references];
			const belongsToName = deriveCompositeConstraintRelationName(
				// biome-ignore lint/style/noNonNullAssertion: foreignKey copies columns whose length is guaranteed >= 1 by the "if (!columns?.length) continue;" guard above
				foreignKey[0]!,
				fkRef.options,
			);
			const inverse =
				typeof fkRef.options.inverse === 'string'
					? fkRef.options.inverse
					: undefined;
			const inverseName = inverse ?? tableName;
			const isUnique = fkRef.options.unique ?? false;
			const inverseType: RelationType = isUnique ? 'hasOne' : 'hasMany';
			const inverseCardinality = isUnique ? 'one' : 'many';
			const label = constraintForeignKeyLabel(tableName, fkRef);

			relations.add(
				{
					name: belongsToName,
					type: 'belongsTo',
					source: tableName,
					target: fkRef.target,
					foreignKey,
					targetKey: referencedKey,
					cardinality: 'one',
					optionality: fkRef.options.nullable ? 'optional' : 'required',
					includeStrategy: 'auto',
					joinDefault: 'auto',
				},
				`${label} as`,
				fkRef.options.as,
				true,
				roles && fkRef.options.as !== undefined
					? 'as cannot be used with roles'
					: undefined,
			);

			relations.add(
				{
					name: inverseName,
					type: inverseType,
					source: fkRef.target,
					target: tableName,
					foreignKey,
					sourceKey: referencedKey,
					cardinality: inverseCardinality,
					optionality: 'optional',
					includeStrategy: 'auto',
					joinDefault: 'auto',
				},
				`${label} inverse`,
				inverse,
				true,
				roles && inverse !== undefined
					? 'inverse cannot be used with roles'
					: undefined,
			);
		}
	}
}

function addExportedSingletonRelations(
	relations: SchemaRelations,
	tablesByName: ReadonlyMap<string, TableIR>,
	definition: SchemaDefinition,
	constraintsByTable: ReadonlyMap<string, SchemaTableOptions>,
): void {
	if (constraintsByTable.size === 0) return;
	for (const [tableName, table] of tablesByName) {
		for (const fkRef of constraintsByTable.get(tableName)?.foreignKeys ?? []) {
			const { target, options } = fkRef;
			const { as, inverse, columns, references = ['id'] } = options;
			// A catalog export supplies both aliases. Leave historical table-level
			// declarations to the composite relation builder.
			if (
				options.name === undefined ||
				as === undefined ||
				typeof inverse !== 'string' ||
				columns?.length !== 1 ||
				references.length !== 1 ||
				hasExternalSchema(options.schema) ||
				!tablesByName.has(target)
			)
				continue;
			const column = table.columns.find(({ name }) => name === columns[0]);
			if (column === undefined) continue;
			if (
				options.nullable !== undefined &&
				options.nullable !== column.nullable
			)
				throw new SchemaValidationError(
					`Foreign key nullability contradicts source column '${tableName}.${column.name}'.`,
					tableName,
					column.name,
				);
			const columnDef = definition[tableName]?.[column.name];
			const explicitPrimaryKey =
				columnDef !== undefined &&
				(isRef(columnDef)
					? columnDef.options.isPrimaryKey
					: typeof columnDef === 'object' && columnDef.primaryKey);
			const isUnique =
				(explicitPrimaryKey && table.primaryKey === column.name) ||
				column.unique === true;
			const label = constraintForeignKeyLabel(tableName, fkRef);
			relations.add(
				{
					name: as,
					type: 'belongsTo',
					source: tableName,
					target,
					foreignKey: column.name,
					targetKey: [...references],
					cardinality: 'one',
					optionality: column.nullable ? 'optional' : 'required',
					includeStrategy: 'auto',
					joinDefault: 'auto',
				},
				`${label} as`,
				as,
				true,
				options.roles ? 'as cannot be used with roles' : undefined,
			);
			relations.add(
				{
					name: inverse,
					type: isUnique ? 'hasOne' : 'hasMany',
					source: target,
					target: tableName,
					foreignKey: column.name,
					sourceKey: [...references],
					cardinality: isUnique ? 'one' : 'many',
					optionality: 'optional',
					includeStrategy: 'auto',
					joinDefault: 'auto',
				},
				`${label} inverse`,
				inverse,
				true,
				options.roles ? 'inverse cannot be used with roles' : undefined,
			);
		}
	}
}

// ============================================================================
// Database Introspection → Schema
// ============================================================================

/**
 * Options for getSchemaFromDb.
 */
export interface GetSchemaFromDbOptions {
	/** Catalog schema name to introspect. Omission uses the adapter's default. */
	readonly schema?: string;
	/** Tables to include (default: all). */
	readonly tables?: readonly string[];
	/** Tables to exclude (glob patterns supported). */
	readonly exclude?: readonly string[];
}

/**
 * Map ColumnType from ModelIR to JS-friendly runtime type strings.
 * Used by getSchemaFromDb to create user-friendly schema definitions.
 *
 * Tests expect: 'serial/integer' → 'number', 'varchar/text' → 'string'
 */
function columnTypeToJsType(type: ColumnType): SchemaColumnType {
	switch (type) {
		// Numeric types → 'number' (includes integer, bigint, decimal)
		case 'integer':
		case 'bigint':
		case 'decimal':
			return 'number';
		// String types → 'string' (includes text, uuid)
		case 'text':
		case 'uuid':
			return 'string';
		// All other types pass through as-is (they're valid SchemaColumnType)
		default:
			return type;
	}
}

/**
 * Adapter interface for introspection.
 * Must have introspect() method and optionally dbCasing.
 */
interface IntrospectableAdapter {
	readonly dbCasing?: DbCasing;
	introspect(options?: {
		schema?: string;
		include?: readonly string[];
		exclude?: readonly string[];
	}): Promise<ModelIR & { introspectedAt?: Date }>;
}

/**
 * Create a Schema from database introspection.
 *
 * This function introspects the database schema and returns a Schema<T>
 * that can be used with createOrm().
 *
 * @example
 * ```typescript
 * const adapter = createPgAdapter(pool);
 * const schema = await getSchemaFromDb(adapter, { schema: 'public' });
 * const orm = createOrm({ schema, adapter });
 * ```
 *
 * @param adapter - An adapter that implements introspect()
 * @param options - Introspection options (schema name, table filters)
 * @returns A Schema<T> with definition, model, and type-safe tables
 */
export async function getSchemaFromDb<
	T extends SchemaDefinition = SchemaDefinition,
>(
	adapter: IntrospectableAdapter,
	options?: GetSchemaFromDbOptions,
): Promise<Schema<T>> {
	// Build introspection options, only including defined values
	const introspectOptions: {
		schema?: string;
		include?: readonly string[];
		exclude?: readonly string[];
	} = {};
	if (options?.schema !== undefined) introspectOptions.schema = options.schema;
	if (options?.tables !== undefined) introspectOptions.include = options.tables;
	if (options?.exclude !== undefined)
		introspectOptions.exclude = options.exclude;

	// Call adapter introspection
	const introspectionResult = await adapter.introspect(introspectOptions);

	const model = introspectionResult;
	const introspectedAt = introspectionResult.introspectedAt;

	// Build FK lookup: column name → target table
	// ForeignKeyIR uses columns[] array and references.table
	const fkLookup = new Map<
		string,
		Map<
			string,
			{
				target: string;
				refs: readonly string[];
				schema?: string;
				nullable: boolean;
				unique: boolean;
				onDelete?: OnDeleteAction;
				onUpdate?: RefOptions['onUpdate'];
				name?: string;
				attributes: ForeignKeyAttributes;
			}
		>
	>();
	const tableLevelFkLookup = new Map<string, ForeignKeyIR[]>();
	for (const table of model.tables.values()) {
		// A schema cannot declare a temporal key; the model keeps it.
		const foreignKeys = table.foreignKeys.filter((fk) => fk.period !== true);
		const localSingletons = new Map<string, number>();
		for (const fk of foreignKeys) {
			const column = fk.columns[0];
			if (
				column !== undefined &&
				fk.columns.length === 1 &&
				fk.references.columns.length === 1 &&
				!hasExternalSchema(fk.references.schema)
			) {
				localSingletons.set(column, (localSingletons.get(column) ?? 0) + 1);
			}
		}
		const tableFks = new Map<
			string,
			{
				target: string;
				refs: readonly string[];
				schema?: string;
				nullable: boolean;
				unique: boolean;
				onDelete?: OnDeleteAction;
				onUpdate?: RefOptions['onUpdate'];
				name?: string;
				attributes: ForeignKeyAttributes;
			}
		>();
		for (const fk of foreignKeys) {
			const externalSchema = normalizeReferenceSchema(fk.references.schema);
			const name = readForeignKeyName(fk)?.name ?? fk.name;
			if (
				(externalSchema !== undefined && fk.columns.length > 1) ||
				(localSingletons.get(fk.columns[0] ?? '') ?? 0) > 1
			) {
				const tableFks = tableLevelFkLookup.get(table.name) ?? [];
				tableFks.push(fk);
				tableLevelFkLookup.set(table.name, tableFks);
				continue;
			}

			// Existing per-column emission path for same-schema FKs and single-column external FKs.
			const fkColumn = fk.columns[0];
			if (!fkColumn) continue;

			// Find the column to check nullable/unique
			const column = table.columns.find((c) => c.name === fkColumn);
			tableFks.set(fkColumn, {
				target: fk.references.table,
				refs: fk.references.columns,
				...(externalSchema !== undefined ? { schema: externalSchema } : {}),
				nullable: column?.nullable ?? true,
				unique: column?.unique ?? false,
				...(name === undefined ? {} : { name }),
				attributes: statedForeignKeyAttributes(fk),
				...(fk.onDelete !== undefined ? { onDelete: fk.onDelete } : {}),
				...(fk.onUpdate !== undefined ? { onUpdate: fk.onUpdate } : {}),
			});
		}
		fkLookup.set(table.name, tableFks);
	}

	// Convert ModelIR to SchemaDefinition
	const definition: Record<string, TableDef> = {};
	const constraints: SchemaConstraints = {};

	for (const table of model.tables.values()) {
		const tableDef: TableDef = {};
		const tableFks = fkLookup.get(table.name) ?? new Map();
		const tableLevelFks = tableLevelFkLookup.get(table.name) ?? [];
		const promotedColumns = new Set(
			tableLevelFks
				.filter(
					(fk) =>
						fk.columns.length === 1 && !hasExternalSchema(fk.references.schema),
				)
				.flatMap((fk) => fk.columns),
		);

		for (const column of table.columns) {
			const fk = tableFks.get(column.name);

			if (fk) {
				if (fk.schema !== undefined) {
					const sourceColumn: Mutable<Exclude<ColumnDef, SchemaColumnType>> = {
						type: columnTypeToJsType(column.type),
						nullable: fk.nullable,
					};
					if (fk.unique) sourceColumn.unique = true;
					tableDef[column.name] = sourceColumn;
					constraints[table.name] ??= {};
					// biome-ignore lint/style/noNonNullAssertion: constraints entry is initialized above
					const tableConstraints = constraints[table.name]!;
					tableConstraints.foreignKeys ??= [];
					const foreignKeys = tableConstraints.foreignKeys;
					foreignKeys.push(
						ref(fk.target, {
							schema: fk.schema,
							...(fk.name === undefined ? {} : { name: fk.name }),
							...fk.attributes,
							columns: [column.name],
							references: fk.refs,
							...(fk.onDelete !== undefined ? { onDelete: fk.onDelete } : {}),
							...(fk.onUpdate !== undefined ? { onUpdate: fk.onUpdate } : {}),
						}),
					);
					continue;
				}

				// FK column → ref() definition
				const usesDefaultReferences =
					fk.refs.length === 1 && fk.refs[0] === 'id';
				tableDef[column.name] = ref(fk.target, {
					nullable: fk.nullable,
					unique: fk.unique,
					...(fk.name === undefined ? {} : { name: fk.name }),
					...fk.attributes,
					...(!usesDefaultReferences ? { references: fk.refs } : {}),
					...(fk.onDelete !== undefined && fk.onDelete !== 'NO ACTION'
						? { onDelete: fk.onDelete }
						: {}),
					...(fk.onUpdate !== undefined && fk.onUpdate !== 'NO ACTION'
						? { onUpdate: fk.onUpdate }
						: {}),
				});
			} else if (promotedColumns.has(column.name)) {
				const keys =
					typeof table.primaryKey === 'string'
						? [table.primaryKey]
						: table.primaryKey;
				tableDef[column.name] = {
					type: columnTypeToJsType(column.type),
					nullable: column.nullable,
					...(keys?.includes(column.name) ? { primaryKey: true } : {}),
					...(column.unique ? { unique: true } : {}),
					...(column.autoIncrement ? { autoIncrement: true } : {}),
				};
			} else {
				// Regular column → JS type
				tableDef[column.name] = columnTypeToJsType(column.type);
			}
		}

		for (const fk of tableLevelFks) {
			const externalSchema = normalizeReferenceSchema(fk.references.schema);
			const name = readForeignKeyName(fk)?.name ?? fk.name;
			constraints[table.name] ??= {};
			// biome-ignore lint/style/noNonNullAssertion: constraints entry is initialized above
			const tableConstraints = constraints[table.name]!;
			tableConstraints.foreignKeys ??= [];
			const foreignKeys = tableConstraints.foreignKeys;
			foreignKeys.push(
				ref(fk.references.table, {
					...(externalSchema === undefined ? {} : { schema: externalSchema }),
					...(name === undefined ? {} : { name }),
					...statedForeignKeyAttributes(fk),
					columns: fk.columns,
					references: fk.references.columns,
					...(fk.onDelete !== undefined ? { onDelete: fk.onDelete } : {}),
					...(fk.onUpdate !== undefined ? { onUpdate: fk.onUpdate } : {}),
				}),
			);
		}

		definition[table.name] = tableDef;
	}

	const tableNames = Object.keys(definition) as (keyof T)[];
	const generatedConstraints =
		Object.keys(constraints).length > 0 ? constraints : undefined;

	// Create type-safe tables proxy
	const tables = createTablesProxy(
		model,
		tableNames as string[],
	) as InferTables<T>;

	// Build result with optional properties only if defined
	const result: Mutable<Schema<T>> = {
		definition: definition as T,
		model,
		tableNames,
		tables,
	};

	// Add optional properties only if they have values
	if (generatedConstraints !== undefined) {
		result.constraints = generatedConstraints;
	}
	if (adapter.dbCasing !== undefined) {
		result.dbCasing = adapter.dbCasing;
	}
	if (introspectedAt !== undefined) {
		result.introspectedAt = introspectedAt;
	}

	return result;
}

function buildManyToManyRelations(
	tables: readonly TableIR[],
	relations: SchemaRelations,
	declarations: SchemaOptions['relations'],
): void {
	const list = (
		key: string | readonly string[] | undefined,
	): readonly string[] => (typeof key === 'string' ? [key] : (key ?? []));
	const uniqueKeys = (table: TableIR): readonly (readonly string[])[] => [
		list(table.primaryKey),
		...table.indexes
			.filter(
				(i) =>
					i.unique &&
					i.where === undefined &&
					(!i.method || i.method === 'btree'),
			)
			.map((i) => i.columns),
		...(table.uniqueConstraints ?? [])
			.filter((constraint) => !constraint.deferrable)
			.map((constraint) => constraint.columns),
		...table.columns.filter((c) => c.unique).map((c) => [c.name]),
	];
	const equal = (a: readonly string[], b: readonly string[]) =>
		a.length === b.length && a.every((c, i) => c === b[i]);
	for (const [source, entries] of Object.entries(declarations ?? {})) {
		for (const [name, { target, options }] of Object.entries(entries)) {
			const label = `${source}.${name}`;
			const fail = (message: string): never => {
				throw new SchemaValidationError(
					`Many-to-many relation '${label}': ${message}`,
				);
			};
			const table = (role: string, value: string): TableIR =>
				tables.find((t) => t.name === value) ??
				fail(`unknown ${role} table '${value}'.`);
			const from = table('source', source),
				to = table('target', target),
				junction = table('junction', options.through);
			const fk = (columns: readonly string[], referenced: TableIR) => {
				if (
					!columns.length ||
					(junction.foreignKeys.some(
						(f) =>
							!hasExternalSchema(f.references.schema) &&
							f.references.table === referenced.name,
					) &&
						!junction.foreignKeys.some(
							(f) =>
								!hasExternalSchema(f.references.schema) &&
								f.references.table === referenced.name &&
								f.references.columns.length === columns.length,
						))
				)
					fail(
						`arity mismatch for junction foreign key to '${referenced.name}'.`,
					);
				const match = junction.foreignKeys.find(
					(f) =>
						equal(f.columns, columns) &&
						!hasExternalSchema(f.references.schema) &&
						f.references.table === referenced.name,
				);
				if (!match)
					return fail(
						`junction foreign key [${columns}] is not a declared foreign key referencing '${referenced.name}' key vector.`,
					);
				if (match.columns.length !== match.references.columns.length)
					fail(
						`arity mismatch for junction foreign key to '${referenced.name}'.`,
					);
				if (
					!uniqueKeys(referenced).some(
						(k) =>
							k.length === match.references.columns.length &&
							k.every((c) => match.references.columns.includes(c)),
					)
				)
					return fail(
						`junction foreign key [${columns}] does not reference a key vector of '${referenced.name}'.`,
					);
				return match.references.columns;
			};
			const sourceKey = fk(options.sourceForeignKey, from),
				targetKey = fk(options.targetForeignKey, to);
			const union = [
				...new Set([...options.sourceForeignKey, ...options.targetForeignKey]),
			];
			const keys = uniqueKeys(junction);
			if (!keys.some((k) => k.length > 0 && k.every((c) => union.includes(c))))
				fail(
					`junction '${junction.name}' foreign keys are not covered by a primary key or unique constraint.`,
				);
			const add = (
				src: TableIR,
				dst: TableIR,
				relationName: string,
				foreignKey: readonly string[],
				otherKey: readonly string[],
				srcKey: readonly string[],
				dstKey: readonly string[],
				option: 'declaration' | 'inverse',
			) => {
				relations.add(
					{
						name: relationName,
						source: src.name,
						target: dst.name,
						type: 'belongsToMany',
						through: junction.name,
						foreignKey: [...foreignKey],
						otherKey: [...otherKey],
						sourceKey: [...srcKey],
						targetKey: [...dstKey],
						throughSourceKey: [...foreignKey],
						throughTargetKey: [...otherKey],
						cardinality: 'many',
						optionality: 'optional',
						includeStrategy: 'auto',
						joinDefault: 'auto',
					},
					`many-to-many ${qualifiedClaim(source, name)} ${option}`,
					relationName,
				);
			};
			add(
				from,
				to,
				name,
				options.sourceForeignKey,
				options.targetForeignKey,
				sourceKey,
				targetKey,
				'declaration',
			);
			add(
				to,
				from,
				options.inverse,
				options.targetForeignKey,
				options.sourceForeignKey,
				targetKey,
				sourceKey,
				'inverse',
			);
		}
	}
}
