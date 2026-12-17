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

import type { ColumnRef, RelationRef, TableRef } from './table-ref.js';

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
	inverse?: string;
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
 * Check if a definition is a RefDefinition.
 */
type IsRef<T> = T extends { [REF_BRAND]: 'ref' } ? true : false;

/**
 * Extract the column type from a ColumnDef.
 */
type ExtractColumnType<C> = C extends SchemaColumnType
	? C
	: C extends { readonly type: infer T extends SchemaColumnType }
		? T
		: never;

/**
 * Check if a column is nullable.
 */
type IsNullable<C> = C extends { readonly nullable: true } ? true : false;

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

type CollapseDbTypeDots<S extends string> =
	S extends `${infer Left} . ${infer Right}`
		? CollapseDbTypeDots<`${Left}.${Right}`>
		: S extends `${infer Left} .${infer Right}`
			? CollapseDbTypeDots<`${Left}.${Right}`>
			: S extends `${infer Left}. ${infer Right}`
				? CollapseDbTypeDots<`${Left}.${Right}`>
				: S;

type BuiltinDbTypeBase<S extends string> =
	Lowercase<
		TrimDbType<CollapseDbTypeDots<CollapseDbTypeSpaces<UnquoteDbType<S>>>>
	> extends `pg_catalog.${infer Name}`
		? BuiltinDbTypeBase<Name>
		: Lowercase<
					TrimDbType<CollapseDbTypeDots<CollapseDbTypeSpaces<UnquoteDbType<S>>>>
				> extends `${infer Name}(${string})`
			? TrimDbType<Name>
			: Lowercase<
					TrimDbType<CollapseDbTypeDots<CollapseDbTypeSpaces<UnquoteDbType<S>>>>
				>;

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
type InferColumnNonNullTSType<C extends ColumnDef> =
	ExtractColumnType<C> extends 'bigint'
		? C extends { readonly js: 'number' }
			? number
			: C extends { readonly js: 'bigint' }
				? bigint
				: C extends { readonly js: 'string' }
					? string
					: MapColumnTypeToTS<ExtractColumnType<C>>
		: ExtractColumnType<C> extends 'decimal'
			? DecimalColumnReadType<C>
			: MapColumnTypeToTS<ExtractColumnType<C>>;

/**
 * Infer the non-null TypeScript type for a ref-backed FK column.
 */
type InferRefColumnNonNullTSType<R extends RefDefinition> = R extends {
	readonly options: { readonly js: 'number' };
}
	? number
	: R extends { readonly options: { readonly js: 'bigint' } }
		? bigint
		: R extends { readonly options: { readonly js: 'string' } }
			? string
			: R extends {
						readonly options: {
							readonly type: infer T extends SchemaColumnType;
						};
					}
				? T extends 'decimal'
					? string
					: MapColumnTypeToTS<T>
				: number | string;

/**
 * Infer the TypeScript type for a column or ref-backed FK definition.
 */
type InferColumnTSType<C> = C extends RefDefinition
	? C extends { readonly options: { readonly nullable: true } }
		? InferRefColumnNonNullTSType<C> | null
		: InferRefColumnNonNullTSType<C>
	: C extends ColumnDef
		? IsNullable<C> extends true
			? InferColumnNonNullTSType<C> | null
			: InferColumnNonNullTSType<C>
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
> = R['options'] extends
	| { readonly js: ColumnJsReadType }
	| { readonly type: SchemaColumnType }
	? InferColumnTSType<R>
	: R['options'] extends { readonly nullable: true }
		? KnownRefTargetRead<S, R> | null
		: KnownRefTargetRead<S, R>;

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
 * Extract only ref definitions from a TableDef.
 */
type ExtractRefs<T extends TableDef> = {
	[K in keyof T as IsRef<T[K]> extends true ? K : never]: T[K];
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
 * Get the relation name for a ref (uses 'as' option or defaults to column name without 'Id' suffix).
 */
type GetRelationName<
	TColName extends string,
	TRef extends RefDefinition,
> = TRef['options'] extends { as: infer A extends string }
	? A
	: TRef['options'] extends {
				name: string;
				roles: { parent: infer Parent extends string };
			}
		? Parent
		: TColName extends `${infer Base}Id`
			? Base
			: TColName;

/**
 * Get the target table name from a ref.
 */
type GetRefTarget<TRef> = TRef extends { target: infer T extends string }
	? T
	: never;

/**
 * Infer the row type for a table (used for relation target types).
 */
type InferRowType<TTable extends TableDef> = {
	[K in keyof ExtractColumns<TTable> as K extends string
		? K
		: never]: InferColumnTSType<TTable[K]>;
};

/**
 * Build RelationRef for a local relation (belongsTo - FK in this table).
 */
type BuildLocalRelation<
	_TColName extends string,
	TRef extends RefDefinition,
	TSchema extends SchemaDefinition,
> =
	GetRefTarget<TRef> extends keyof TSchema
		? RelationRef<
				GetRefTarget<TRef> & string,
				InferRowType<TSchema[GetRefTarget<TRef>]> | null,
				'belongsTo',
				InferRowType<TSchema[GetRefTarget<TRef>]>
			>
		: never;

/**
 * Build local relations (belongsTo) for a table.
 */
type BuildLocalRelations<
	_TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
> = {
	[K in keyof ExtractRefs<TTable> as K extends string
		? GetRelationName<K, TTable[K] & RefDefinition>
		: never]: K extends string
		? BuildLocalRelation<K, TTable[K] & RefDefinition, TSchema>
		: never;
};

/**
 * Find inverse relations (hasMany/hasOne) from other tables pointing to this table.
 */
type KeysReferencing<TTable extends TableDef, TTarget extends string> = {
	[K in keyof TTable]: TTable[K] extends RefDefinition
		? GetRefTarget<TTable[K]> extends TTarget
			? K
			: never
		: never;
}[keyof TTable];

type InverseName<
	TSource extends string,
	TTarget extends string,
	TTable extends TableDef,
	K extends keyof TTable,
	TOptions,
> = TOptions extends {
	name: string;
	roles: { children: infer Children extends string };
}
	? Children
	: TOptions extends { name: string }
		?
				| (Exclude<KeysReferencing<TTable, TTarget>, K> extends never
						? TSource
						: never)
				| (TOptions extends { inverse: infer Inverse extends string }
						? Inverse
						: never)
		: TOptions extends { inverse: infer Inverse extends string }
			? Inverse
			: TSource extends `${string}s`
				? TSource
				: `${TSource}s`;

type ExplicitPrimaryKeyColumns<TTable extends TableDef> = {
	[K in keyof TTable]: TTable[K] extends
		| { primaryKey: true }
		| { options: { isPrimaryKey: true } }
		? K
		: never;
}[keyof TTable];

type InverseIsOne<
	TTable extends TableDef,
	K extends keyof TTable,
	TOptions,
> = TOptions extends { roles: unknown }
	? false
	: TOptions extends { name: string; unique: true }
		? true
		: TOptions extends { isPrimaryKey: true }
			? Exclude<ExplicitPrimaryKeyColumns<TTable>, K> extends never
				? true
				: false
			: false;

type InverseEntries<
	TSource extends string,
	TTarget extends string,
	TTable extends TableDef,
> = {
	[K in KeysReferencing<TTable, TTarget>]: TTable[K] extends RefDefinition<
		string,
		infer TOptions
	>
		? {
				name: InverseName<TSource, TTarget, TTable, K, TOptions>;
				ref: InverseIsOne<TTable, K, TOptions> extends true
					? RelationRef<
							TSource,
							InferRowType<TTable> | null,
							'hasOne',
							InferRowType<TTable>
						>
					: RelationRef<
							TSource,
							Array<InferRowType<TTable>>,
							'hasMany',
							InferRowType<TTable>
						>;
			}
		: never;
}[KeysReferencing<TTable, TTarget>];

type AllInverseEntries<
	TTarget extends string,
	TSchema extends SchemaDefinition,
> = {
	[S in keyof TSchema & string]: InverseEntries<S, TTarget, TSchema[S]>;
}[keyof TSchema & string];

type FindInverseRelations<
	TName extends string,
	TSchema extends SchemaDefinition,
> = {
	[E in AllInverseEntries<TName, TSchema> as E['name']]: E['ref'];
};

/**
 * Combine local and inverse relations for a table.
 */
type BuildAllRelations<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
> = BuildLocalRelations<TName, TTable, TSchema> &
	FindInverseRelations<TName, TSchema>;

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
	BuildAllRelations<TName, TTable, TSchema>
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
 *   posts: { id: 'uuid', authorId: ref('users'), title: 'text' },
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
