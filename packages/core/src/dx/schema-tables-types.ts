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
			dbType?: string;
			js?: ColumnJsReadType;
			nullable?: boolean;
			unique?: boolean;
			primaryKey?: boolean;
			autoIncrement?: boolean;
			/** Default value (optional). `{ sql: string }` and a string ending in `()` are emitted as SQL text; column names in that text are database names after `dbCasing`, which does not rewrite them. */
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

/** `null` when a branch of the options can make the column nullable. */
export type NullOf<Options> = Options extends unknown
	? 'nullable' extends keyof Options
		? true extends Options['nullable']
			? null
			: never
		: never
	: never;

/** The read type of each `js` a branch can hold; `Default` without one. */
type JsReadType<Js, Default> = Js extends 'number'
	? number
	: Js extends 'bigint'
		? bigint
		: Js extends 'string'
			? string
			: Default;

/** Apply a possibly absent, possibly conditional `js` option to one branch. */
export type JsReadOr<Options, Default> = 'js' extends keyof Options
	? [Options['js']] extends [never]
		? Default
		: JsReadType<Options['js'], Default>
	: Default;

type TrimDbType<S extends string> = S extends ` ${infer Rest}`
	? TrimDbType<Rest>
	: S extends `${infer Rest} `
		? TrimDbType<Rest>
		: S;

type UnquoteDbType<S extends string> = S extends `${infer Left}"${infer Right}`
	? Right extends `${infer Name}"${infer Tail}`
		? Name extends 'pg_catalog' | 'numeric' | 'int8' | 'float8' | 'float4'
			? UnquoteDbType<`${Left}${Name}${Tail}`>
			: S
		: S
	: S;

type CollapseDbTypeSpaces<S extends string> =
	S extends `${infer Left}  ${infer Right}`
		? CollapseDbTypeSpaces<`${Left} ${Right}`>
		: S;

type BuiltinDbTypeBase<S extends string> =
	Lowercase<
		TrimDbType<CollapseDbTypeSpaces<UnquoteDbType<S>>>
	> extends `pg_catalog.${infer Name}`
		? BuiltinDbTypeBase<Name>
		: Lowercase<
					TrimDbType<CollapseDbTypeSpaces<UnquoteDbType<S>>>
				> extends `${infer Name}(${string})`
			? TrimDbType<Name>
			: Lowercase<TrimDbType<CollapseDbTypeSpaces<UnquoteDbType<S>>>>;

/** A domain or widened storage spelling does not establish a driver read type. */
export type DecimalStorageReadType<D extends string> = string extends D
	? string | number
	: BuiltinDbTypeBase<D> extends
				| 'real'
				| 'float4'
				| 'double precision'
				| 'float8'
				| 'float'
		? number
		: BuiltinDbTypeBase<D> extends 'numeric' | 'decimal'
			? string
			: string | number;

type DecimalColumnStorageReadType<C> = 'dbType' extends keyof C
	? C extends { readonly dbType: infer D extends string }
		? DecimalStorageReadType<D>
		: C extends { readonly dbType?: infer D extends string }
			? string | DecimalStorageReadType<D>
			: string
	: string;

/** Preserve every read type permitted by an optional storage or js override. */
export type DecimalColumnReadType<C> = C extends { readonly js: 'number' }
	? number
	: 'js' extends keyof C
		? C extends { readonly js?: infer J }
			? 'number' extends J
				? number | DecimalColumnStorageReadType<C>
				: DecimalColumnStorageReadType<C>
			: DecimalColumnStorageReadType<C>
		: DecimalColumnStorageReadType<C>;

/**
 * Map schema column types to TypeScript types.
 */
type MapColumnTypeToTS<T extends SchemaColumnType> =
	// String types
	T extends 'string' | 'text' | 'uuid'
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
						T extends 'date' | 'time' | 'datetime' | 'timestamp'
						? Date
						: // JSON types
							T extends 'json' | 'jsonb'
							? unknown
							: // Range types
								T extends
										| 'daterange'
										| 'tsrange'
										| 'tstzrange'
										| 'int4range'
										| 'int8range'
										| 'numrange'
								? unknown
								: // Fallback
									unknown;

/**
 * Infer the non-null TypeScript type for a column definition.
 */
type InferColumnNonNullTSType<C extends ColumnDef> = C extends unknown
	? ExtractColumnType<C> extends 'bigint'
		? JsReadOr<C, bigint>
		: ExtractColumnType<C> extends 'decimal'
			? DecimalColumnReadType<C>
			: MapColumnTypeToTS<ExtractColumnType<C>>
	: never;

/**
 * Infer the non-null TypeScript type for a ref-backed FK column.
 */
type InferRefColumnNonNullTSType<Options> = Options extends unknown
	? JsReadOr<
			Options,
			Options extends { readonly type: infer T extends SchemaColumnType }
				? T extends 'decimal'
					? string
					: MapColumnTypeToTS<T>
				: number | string
		>
	: never;

/**
 * Infer the TypeScript type for a column or ref-backed FK definition.
 */
type InferColumnTSType<C> = C extends RefDefinition
	? InferRefColumnNonNullTSType<C['options']> | NullOf<C['options']>
	: C extends ColumnDef
		? InferColumnNonNullTSType<C> | NullOf<C>
		: never;

type UnknownNumericRead = unknown;

type ReferencedColumnName<R extends RefDefinition> = R['options'] extends {
	readonly references: readonly string[];
}
	? R['options'] extends {
			readonly references: readonly [infer Name extends string];
		}
		? string extends Name
			? never
			: Name
		: never
	: 'id';

type LogicalReadOfType<T extends SchemaColumnType> = T extends 'bigint'
	? bigint
	: T extends 'decimal'
		? string
		: number | string;

type ExplicitPrimaryKeyName<T extends TableDef> = {
	[K in keyof T]: T[K] extends ColumnDef & { readonly primaryKey: true }
		? K
		: never;
}[keyof T];

type InitialTargetColumnName<
	S extends SchemaDefinition,
	R extends RefDefinition,
> = R['target'] extends keyof S
	? R['options'] extends { readonly references: readonly string[] }
		? ReferencedColumnName<R>
		: [ExplicitPrimaryKeyName<S[R['target']]>] extends [never]
			? 'id'
			: ExplicitPrimaryKeyName<S[R['target']]>
	: never;

type TargetLogicalRead<
	S extends SchemaDefinition,
	C,
	Depth extends readonly unknown[] = [],
> = Depth['length'] extends 12
	? UnknownNumericRead
	: C extends ColumnDef
		? LogicalReadOfType<ExtractColumnType<C>>
		: C extends RefDefinition
			? C['options'] extends { readonly type: infer T extends SchemaColumnType }
				? LogicalReadOfType<T>
				: C['target'] extends keyof S
					? [ReferencedColumnName<C>] extends [never]
						? UnknownNumericRead
						: ReferencedColumnName<C> extends keyof S[C['target']]
							? TargetLogicalRead<
									S,
									S[C['target']][ReferencedColumnName<C>],
									[...Depth, unknown]
								>
							: number | string
					: number | string
			: number | string;

type KnownRefTargetRead<
	S extends SchemaDefinition,
	R extends RefDefinition,
> = R['target'] extends keyof S
	? [InitialTargetColumnName<S, R>] extends [never]
		? UnknownNumericRead
		: InitialTargetColumnName<S, R> extends keyof S[R['target']]
			? TargetLogicalRead<S, S[R['target']][InitialTargetColumnName<S, R>]>
			: number | string
	: number | string;

/** Resolve only the source's logical type; a target's js mode is not inherited. */
export type InferRefReadTypeFromSchema<
	S extends SchemaDefinition,
	R extends RefDefinition,
> = ReadOfRefOptions<S, R['target'], R['options']>;

type ReadOfRefOptions<
	S extends SchemaDefinition,
	Target extends string,
	Options extends RefOptionsShape,
> =
	| (Options extends { readonly type: SchemaColumnType }
			? InferRefColumnNonNullTSType<Options>
			: JsReadOr<
					Options,
					KnownRefTargetRead<S, RefDefinition<Target, Options>>
				>)
	| NullOf<Options>;

type InferColumnSqlType<C> = C extends RefDefinition
	? C['options'] extends { readonly type: 'decimal' }
		? number
		: InferColumnTSType<C>
	: C extends ColumnDef
		? ExtractColumnType<C> extends 'decimal'
			? number
			: InferColumnTSType<C>
		: never;

type LogicalSqlType<T extends SchemaColumnType> = T extends 'decimal'
	? number
	: MapColumnTypeToTS<T>;

type TargetSqlType<
	S extends SchemaDefinition,
	C,
	Depth extends readonly unknown[] = [],
> = Depth['length'] extends 12
	? unknown
	: C extends ColumnDef
		? LogicalSqlType<ExtractColumnType<C>>
		: C extends RefDefinition
			? C['options'] extends { readonly type: infer T extends SchemaColumnType }
				? LogicalSqlType<T>
				: C['target'] extends keyof S
					? [ReferencedColumnName<C>] extends [never]
						? unknown
						: ReferencedColumnName<C> extends keyof S[C['target']]
							? TargetSqlType<
									S,
									S[C['target']][ReferencedColumnName<C>],
									[...Depth, unknown]
								>
							: unknown
					: unknown
			: unknown;

export type InferRefSqlTypeFromSchema<
	S extends SchemaDefinition,
	R extends RefDefinition,
> = R['options'] extends { readonly type: infer T extends SchemaColumnType }
	? LogicalSqlType<T>
	: R['target'] extends keyof S
		? [InitialTargetColumnName<S, R>] extends [never]
			? unknown
			: InitialTargetColumnName<S, R> extends keyof S[R['target']]
				? TargetSqlType<S, S[R['target']][InitialTargetColumnName<S, R>]>
				: unknown
		: unknown;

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
				TTable[K] extends RefDefinition
					? InferRefReadTypeFromSchema<TSchema, TTable[K]>
					: InferColumnTSType<TTable[K]>,
				TTable[K] extends RefDefinition
					? InferRefSqlTypeFromSchema<TSchema, TTable[K]>
					: InferColumnSqlType<TTable[K]>
			>
		: never;
};

/**
 * Infer the row type for a table (used for relation target types).
 */
type InferRowType<TTable extends TableDef> = {
	[K in keyof ExtractColumns<TTable> as K extends string
		? K
		: never]: InferColumnTSType<TTable[K]>;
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
		RelatedRows<InferRowType<TSchema[Relation['target']]>, Relation['kind']>,
		Relation['kind'],
		InferRowType<TSchema[Relation['target']]>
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
