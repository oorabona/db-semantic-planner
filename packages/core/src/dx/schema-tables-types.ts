import { REF_BRAND } from '@dbsp/types';
/**
 * @fileoverview Type utilities for inferring TableRef types from schema definitions.
 *
 * This module provides the type-level infrastructure for DX-040's type-safe query API.
 * It infers ColumnRef, RelationRef, and TableRef types from schema definitions.
 *
 * @module schema-tables-types
 * @since DX-040
 */

import type { DbTypeReadType, WritableReadType } from './db-type-read-type.js';
import type { JsonValue } from './schema.js';
import type {
	ColumnRef,
	RelationRef,
	RelationType,
	TableRef,
} from './table-ref.js';

// ============================================================================
// Import schema types (we'll use type-only imports to avoid circular deps)
// ============================================================================

/**
 * Supported column types in schema definitions.
 * Matches SchemaColumnType from schema.ts.
 */
type SchemaColumnType =
	| 'string'
	| 'text'
	| 'uuid'
	| 'number'
	| 'integer'
	| 'decimal'
	| 'bigint'
	| 'boolean'
	| 'date'
	| 'time'
	| 'datetime'
	| 'timestamp'
	| 'json'
	| 'jsonb'
	| 'daterange'
	| 'tsrange'
	| 'tstzrange'
	| 'int4range'
	| 'int8range'
	| 'numrange';

/** JavaScript read-side representation for PostgreSQL bigint/int8 values. */
type ColumnJsReadType = 'bigint' | 'number' | 'string';

/**
 * Column definition - short form or long form.
 */
type ColumnDef =
	| SchemaColumnType
	| {
			type: SchemaColumnType;
			dbType?: string | { readonly enum: string; readonly array?: true };
			js?: ColumnJsReadType;
			nullable?: boolean;
			unique?: boolean;
			primaryKey?: boolean;
			autoIncrement?: boolean;
			/** Default value (optional). `{ sql: string }` and a string ending in `()` are emitted as SQL text; column names in that text are database names after `dbCasing`, which does not rewrite them. `{ sequence: string }` is the next value of a sequence of `sequences`. */
			default?: unknown;
			index?: boolean;
	  };

/**
 * Ref definition marker.
 * Generic over target and options to preserve literal types for inference.
 */
interface RefDefinition<
	TTarget extends string = string,
	TOptions extends RefOptionsShape = RefOptionsShape,
> {
	readonly [REF_BRAND]: 'ref';
	readonly target: TTarget;
	readonly options: TOptions;
}

/** Shape of ref options (structural, avoids importing RefOptions). */
interface RefOptionsShape {
	name?: string;
	isPrimaryKey?: boolean;
	as?: string;
	inverse?: string | { readonly name: string; readonly many: boolean };
	type?: SchemaColumnType;
	nullable?: boolean;
	unique?: boolean;
	js?: ColumnJsReadType;
	dbType?: string | { readonly enum: string; readonly array?: true };
	default?: unknown;
	references?: readonly string[];
	onDelete?: string;
	onUpdate?: string;
	roles?: unknown;
}

/**
 * Table definition - columns and refs.
 */
type TableDef = Record<string, ColumnDef | RefDefinition>;

/**
 * Schema definition - tables.
 */
type SchemaDefinition = Record<string, TableDef>;

// ============================================================================
// Type utilities
// ============================================================================

/**
 * Extract the column type from a ColumnDef.
 */
type ExtractColumnType<C> = C extends SchemaColumnType
	? C
	: C extends { readonly type: infer T extends SchemaColumnType }
		? T
		: never;

/** What an option can hold over every branch; `undefined` when it may be absent. */
export type Held<Options, Key extends PropertyKey> = Options extends unknown
	? Key extends keyof Options
		? [Options[Key]] extends [never]
			? undefined
			: Options[Key]
		: undefined
	: never;

/** `null` when a branch of the options can make the column nullable. */
export type NullOf<Options> =
	true extends Held<Options, 'nullable'> ? null : never;

/** `null` when every branch of the options makes the column nullable. */
export type NullInputOf<Options> = [Options] extends [
	{ readonly nullable: true },
]
	? null
	: never;

type JsReadType<Js, Default> = Js extends 'number'
	? number
	: Js extends 'bigint'
		? bigint
		: Js extends 'string'
			? string
			: Default;

/** The read type of each `js` the options can hold; `Default` when absent. */
export type JsReadOr<Options, Default> = JsReadType<
	Held<Options, 'js'>,
	Default
>;

/** The read type a `dbType` gives, one part per choice; `Unknown` without one. */
export type StorageReadType<C, Unknown> =
	Held<C, 'dbType'> extends infer D
		? D extends string
			? DbTypeReadType<D, Unknown>
			: Unknown
		: never;

/** An exact decimal is read as text; a storage dbsp does not know, as either. */
export type DecimalStorageReadType<C> =
	Held<C, 'dbType'> extends infer D
		? D extends string
			? DbTypeReadType<D, string | number>
			: string
		: never;

/**
 * Map schema column types to TypeScript types.
 */
type MapColumnTypeToTS<T extends SchemaColumnType> =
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
							? unknown
							: // A range is read as its text, `[1,3)`
								T extends
										| 'daterange'
										| 'tsrange'
										| 'tstzrange'
										| 'int4range'
										| 'int8range'
										| 'numrange'
								? string
								: // Fallback
									unknown;

type ColumnReadOfType<Type, C> = Type extends 'bigint'
	? JsReadOr<C, StorageReadType<C, bigint>>
	: Type extends 'decimal'
		? JsReadOr<C, DecimalStorageReadType<C>>
		: Type extends SchemaColumnType
			? StorageReadType<C, MapColumnTypeToTS<Type>>
			: never;

/**
 * The logical types a declaration can take, one per choice: 'missing' when the
 * target is not in the schema, 'unresolved' when the declaration does not say
 * which column it references.
 */
type ResolveColumn<
	S extends SchemaDefinition,
	C,
	Depth extends readonly unknown[],
	Field extends 'type' | 'dbType',
> = Depth['length'] extends 13
	? UnknownTarget<Field, 'unresolved'>
	: C extends RefDefinition
		? ResolveRef<S, C['target'], C['options'], Depth, Field>
		: Field extends 'type'
			? ExtractColumnType<C>
			: Extract<Held<C, 'dbType'>, string>;

type UnknownTarget<Field, Reason> = Field extends 'type' ? Reason : never;

type ResolveInTable<
	S extends SchemaDefinition,
	Table,
	References,
	Depth extends readonly unknown[],
	Field extends 'type' | 'dbType',
> = Table extends TableDef
	? References extends readonly string[]
		? References extends readonly [infer Name extends string]
			? string extends Name
				? UnknownTarget<Field, 'unresolved'>
				: ResolveNamed<S, Table, Name, Depth, Field>
			: UnknownTarget<Field, 'unresolved'>
		: ResolveNamed<S, Table, 'id', Depth, Field>
	: never;

type ResolveNamed<
	S extends SchemaDefinition,
	Table extends TableDef,
	Name,
	Depth extends readonly unknown[],
	Field extends 'type' | 'dbType',
> = Name extends keyof Table
	? ResolveColumn<S, Table[Name], [...Depth, unknown], Field>
	: UnknownTarget<Field, 'missing'>;

type ResolveTarget<
	S extends SchemaDefinition,
	Target,
	References,
	Depth extends readonly unknown[],
	Field extends 'type' | 'dbType' = 'type',
> = Target extends keyof S
	? ResolveInTable<S, S[Target], References, Depth, Field>
	: UnknownTarget<Field, 'missing'>;

type ResolveDeclared<
	S extends SchemaDefinition,
	Target,
	Declared,
	References,
	Depth extends readonly unknown[],
> = Declared extends SchemaColumnType
	? Declared
	: ResolveTarget<S, Target, References, Depth>;

type ResolveRef<
	S extends SchemaDefinition,
	Target,
	Options,
	Depth extends readonly unknown[],
	Field extends 'type' | 'dbType' = 'type',
> = Options extends unknown
	? Field extends 'dbType'
		? RefDbTypeOf<Options> extends infer D
			? D extends undefined
				? InheritedRefDbType<S, Target, Options, Depth, D>
				: Extract<D, string>
			: never
		: ResolveDeclared<
				S,
				Target,
				Held<Options, 'type'>,
				Held<Options, 'references'>,
				Depth
			>
	: never;

type NonblankDbType<D> = D extends
	| ` ${infer Rest}`
	| `\t${infer Rest}`
	| `\n${infer Rest}`
	| `\r${infer Rest}`
	? NonblankDbType<Rest> extends undefined
		? undefined
		: D
	: D extends ''
		? undefined
		: D;

export type RefDbTypeOf<Options> = NonblankDbType<Held<Options, 'dbType'>>;

type InheritedRefDbType<
	S extends SchemaDefinition,
	Target,
	Options,
	Depth extends readonly unknown[],
	D = RefDbTypeOf<Options>,
	T = Held<Options, 'type'>,
> = T extends undefined
	? D extends undefined
		? ResolveTarget<S, Target, Held<Options, 'references'>, Depth, 'dbType'>
		: never
	: never;

type DbTypesRead<D, ForInput extends boolean = false> = D extends string
	? ForInput extends true
		? WritableReadType<DbTypeReadType<D, never>>
		: DbTypeReadType<D, never>
	: never;

/** The schema type of a ref, or why it is not known. */
export type RefTypeFromSchema<
	S extends SchemaDefinition,
	Target,
	Options,
> = ResolveRef<S, Target, Options, []>;

type TargetReadOfType<Type, Json> = Type extends 'bigint'
	? bigint
	: Type extends 'decimal'
		? string
		: Type extends 'unresolved'
			? unknown
			: Type extends 'json' | 'jsonb'
				? Json
				: Type extends 'boolean' | 'date' | 'datetime' | 'timestamp' | 'time'
					? MapColumnTypeToTS<Type>
					: number | string;

/** PostgreSQL also takes a boolean, a date or a time as text. */
type TextInputOfType<Type> = Type extends
	| 'boolean'
	| 'date'
	| 'datetime'
	| 'timestamp'
	| 'time'
	? number | string
	: never;

/** The read type of a ref option `type`; `Default` when it may be absent. */
type DeclaredReadOr<Declared, Default> = Declared extends 'decimal'
	? string
	: Declared extends SchemaColumnType
		? MapColumnTypeToTS<Declared>
		: Default;

/**
 * With a `dbType`, a ref is read as a plain column of its type. `Default` when
 * the `dbType` may be absent, or the type is not known.
 */
type RefStorageReadType<Options, Type, Default, Json> =
	RefDbTypeOf<Options> extends infer D
		? D extends string
			? Type extends 'json' | 'jsonb'
				? DbTypeReadType<D, Json>
				: Type extends 'missing' | 'unresolved' | undefined
					? DbTypeReadType<D, Default>
					: ColumnReadOfType<Type, { readonly dbType: D }>
			: Default
		: never;

/** The read type of a ref whose schema is not known. */
export type InferRefOptionsReadType<Options> = Options extends unknown
	? JsReadOr<
			Options,
			RefStorageReadType<
				Options,
				Held<Options, 'type'>,
				DeclaredReadOr<Held<Options, 'type'>, number | string>,
				JsonValue
			>
		>
	: never;

type ReadOfRefOptions<
	S extends SchemaDefinition,
	Target,
	Options,
	Json,
	ForInput extends boolean,
> = Options extends unknown
	? JsReadOr<
			Options,
			RefStorageReadType<
				Options,
				ResolveRef<S, Target, Options, []>,
				| DeclaredReadOr<
						Held<Options, 'type'>,
						TargetReadOfType<
							ResolveTarget<S, Target, Held<Options, 'references'>, []>,
							Json
						>
				  >
				| DbTypesRead<InheritedRefDbType<S, Target, Options, []>, ForInput>,
				Json
			>
		>
	: never;

/** A ref keeps its own js mode. The former storage remains readable. */
type InferRefNonNullReadType<
	S extends SchemaDefinition,
	R extends RefDefinition,
	Json = JsonValue,
	ForInput extends boolean = false,
> = R extends RefDefinition
	? ReadOfRefOptions<S, R['target'], R['options'], Json, ForInput>
	: never;

export type InferRefReadTypeFromSchema<
	S extends SchemaDefinition,
	R extends RefDefinition,
> = InferRefNonNullReadType<S, R> | NullOf<R['options']>;

type SqlOfType<Type> = Type extends 'missing' | 'unresolved'
	? unknown
	: Type extends 'decimal'
		? number
		: Type extends SchemaColumnType
			? MapColumnTypeToTS<Type>
			: never;

/** One part per type: `unknown` from one choice must not hide the others. */
type NumericSqlOfType<Type> = Type extends unknown
	? Extract<SqlOfType<Type>, number | bigint>
	: never;

export type InferRefSqlTypeFromSchema<
	S extends SchemaDefinition,
	R extends RefDefinition,
> = R extends RefDefinition
	?
			| SqlOfType<ResolveRef<S, R['target'], R['options'], []>>
			| TextInputOfType<ResolveRef<S, R['target'], R['options'], []>>
			| DbTypesRead<InheritedRefDbType<S, R['target'], R['options'], []>, true>
	: never;

/**
 * What a write to a ref accepts, `null` apart: the values of every choice. When
 * only some choices leave the column unknown, any value except `null`. A ref
 * to a JSON column takes a number or JSON text; JSON's `null` is the text `'null'`.
 */
export type InferRefInputFromSchema<
	S extends SchemaDefinition,
	R extends RefDefinition,
> =
	unknown extends InferRefNonNullReadType<S, R, number | string, true>
		? [ResolveRef<S, R['target'], R['options'], []>] extends ['unresolved']
			? unknown
			: NonNullable<unknown>
		:
				| InferRefNonNullReadType<S, R, number | string, true>
				| NumericSqlOfType<ResolveRef<S, R['target'], R['options'], []>>
				| TextInputOfType<ResolveRef<S, R['target'], R['options'], []>>;

/** The read type of a column, one part per branch of its declaration. */
type InferColumnReadType<
	S extends SchemaDefinition,
	C,
> = C extends RefDefinition
	? InferRefReadTypeFromSchema<S, C>
	: C extends ColumnDef
		? ColumnReadOfType<ExtractColumnType<C>, C> | NullOf<C>
		: never;

/** The values of `type`, and those read from `dbType` that can be sent back. */
type ColumnSqlOfType<Type, C> = Type extends 'decimal'
	? number | Extract<WritableReadType<StorageReadType<C, never>>, object>
	:
			| (Type extends 'bigint'
					? JsReadOr<C, bigint>
					: Type extends SchemaColumnType
						? MapColumnTypeToTS<Type>
						: never)
			| WritableReadType<StorageReadType<C, never>>
			| NullOf<C>;

/** With a `dbType`, a ref is compared as a plain column of its type. */
type RefSqlOfChoice<
	S extends SchemaDefinition,
	Target extends string,
	Options,
> = Options extends RefDefinition['options']
	?
			| (undefined extends RefDbTypeOf<Options>
					? InferRefSqlTypeFromSchema<S, RefDefinition<Target, Options>>
					: never)
			| ([RefDbTypeOf<Options>] extends [undefined]
					? never
					: ColumnSqlOfType<ResolveRef<S, Target, Options, []>, Options>)
	: never;

type InferColumnSqlType<S extends SchemaDefinition, C> = C extends RefDefinition
	? RefSqlOfChoice<S, C['target'], C['options']>
	: C extends ColumnDef
		? ColumnSqlOfType<ExtractColumnType<C>, C>
		: never;

/**
 * Extract user-visible column definitions, including ref-backed FK columns.
 */
type ExtractColumns<T extends TableDef> = {
	[K in keyof T as T[K] extends ColumnDef | RefDefinition ? K : never]: T[K];
};

/**
 * Build ColumnRef types for all columns in a table.
 */
type BuildColumnRefs<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
> = {
	[K in keyof ExtractColumns<TTable> as K extends string
		? K
		: never]: K extends string
		? ColumnRef<
				TName,
				K,
				InferColumnReadType<TSchema, TTable[K]>,
				InferColumnSqlType<TSchema, TTable[K]>
			>
		: never;
};

/**
 * Infer the row type for a table (used for relation target types).
 */
type InferRowType<TSchema extends SchemaDefinition, TTable extends TableDef> = {
	[K in keyof ExtractColumns<TTable> as K extends string
		? K
		: never]: InferColumnReadType<TSchema, TTable[K]>;
};

type IsUnion<T, Whole = T> = T extends unknown
	? [Whole] extends [T]
		? false
		: true
	: never;

type SingleName<Name extends string> =
	Record<never, never> extends Record<Name, unknown>
		? never
		: true extends IsUnion<Name>
			? never
			: Name;

type RelationDeclaration<
	Source extends string,
	Name extends string,
	Target extends string,
	Kind extends RelationType,
> = [SingleName<Name>] extends [never]
	? never
	: {
			source: Source;
			name: Name;
			target: Target;
			kind: Kind;
		};

type ForwardDeclaration<
	Source extends string,
	Target extends string,
	Options,
> = [Options] extends [{ readonly as: infer Name extends string }]
	? RelationDeclaration<Source, Name, Target, 'belongsTo'>
	: never;

type InverseDeclaration<
	Source extends string,
	Target extends string,
	Options,
> = [Options] extends [
	{
		readonly inverse: {
			readonly name: infer Name extends string;
			readonly many: infer Many extends boolean;
		};
	},
]
	? boolean extends Many
		? never
		: [Many] extends [never]
			? never
			: [Many] extends [true]
				? RelationDeclaration<Target, Name, Source, 'hasMany'>
				: RelationDeclaration<Target, Name, Source, 'hasOne'>
	: never;

type RoleDeclarations<Table extends string, Options> = [Options] extends [
	{
		readonly roles: {
			readonly parent: infer Parent extends string;
			readonly children: infer Children extends string;
		};
	},
]
	?
			| RelationDeclaration<Table, Parent, Table, 'belongsTo'>
			| RelationDeclaration<Table, Children, Table, 'hasMany'>
	: never;

type ColumnRelationDeclarations<Source extends string, Value> = [
	Value,
] extends [RefDefinition<infer Target, infer Options>]
	? [SingleName<Target>] extends [never]
		? never
		: [Target] extends [Source]
			? RoleDeclarations<Source, Options>
			:
					| ForwardDeclaration<Source, Target, Options>
					| InverseDeclaration<Source, Target, Options>
	: never;

type RelationDeclarations<TSchema extends SchemaDefinition> = {
	[Table in keyof TSchema & string]: {
		[Column in keyof TSchema[Table] & string]: ColumnRelationDeclarations<
			Table,
			TSchema[Table][Column]
		>;
	}[keyof TSchema[Table] & string];
}[keyof TSchema & string];

export type DeclaredRelationsFor<
	Table extends string,
	TSchema extends SchemaDefinition,
> = Extract<
	RelationDeclarations<TSchema>,
	{ source: Table; target: keyof TSchema & string }
>;

export type RelatedRows<Row, Kind extends RelationType> = Kind extends 'hasMany'
	? Row[]
	: Row | null;

type BuildDeclaredRelations<
	Table extends string,
	TSchema extends SchemaDefinition,
> = {
	[Relation in DeclaredRelationsFor<
		Table,
		TSchema
	> as Relation['name']]: RelationRef<
		Relation['target'],
		RelatedRows<
			InferRowType<TSchema, TSchema[Relation['target']]>,
			Relation['kind']
		>,
		Relation['kind'],
		InferRowType<TSchema, TSchema[Relation['target']]>
	>;
};

/**
 * Build a complete TableRef for a table in the schema.
 */
type BuildTableRef<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
> = TableRef<
	TName,
	BuildColumnRefs<TName, TTable, TSchema>,
	BuildDeclaredRelations<TName, TSchema>
>;

/**
 * Infer the tables property type from a schema definition.
 *
 * @typeParam TSchema - The schema definition type
 * @returns A record mapping table names to their TableRef types
 *
 * @example
 * ```typescript
 * const s = schema({
 *   users: { id: 'uuid', name: 'text' },
 *   posts: { id: 'uuid', authorId: ref('users', { inverse: { name: 'posts', many: true } }), title: 'text' },
 * });
 *
 * // s.tables.users is TableRef<'users', { id: ColumnRef<...>, name: ColumnRef<...> }, { posts: RelationRef<...> }>
 * // s.tables.users.id is ColumnRef<'users', 'id', string>
 * // s.tables.users.posts is RelationRef<'posts', Post[], 'hasMany'>
 * ```
 */
export type InferTables<TSchema extends SchemaDefinition> = {
	[TName in keyof TSchema as TName extends string
		? TName
		: never]: TName extends string
		? BuildTableRef<TName, TSchema[TName], TSchema>
		: never;
};
