import type { ColumnJsReadType, REF_BRAND } from '@dbsp/types';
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
	ColumnDef,
	InferDB,
	InferDBInput,
	RefDefinition,
	SchemaColumnType,
	SchemaDefinition,
	TableDef,
} from './schema.js';
import type {
	AnyRelationRef,
	ColumnRef,
	RELATION_META,
	RelationRef,
	RelationType,
	ReservedRefKey,
	TableRef,
} from './table-ref.js';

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
	[K in keyof ExtractColumns<TTable> as K extends string | number
		? `${K}`
		: never]: K extends string | number
		? ColumnRef<
				TName,
				`${K}`,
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
 * Get the local relation name from role metadata, an alias, or the column name.
 */
type GetRelationName<
	TColName extends string,
	TRef extends RefDefinition,
> = LocalNameFromOptions<TRef['options'], DefaultRelationName<TColName>>;

type LocalNameFromOptions<Options, Fallback extends string> = Options extends {
	roles: { parent: infer Parent extends string };
}
	? Parent
	: NameFromOption<Options, 'as', Fallback>;

type NameFromOption<
	Options,
	Key extends PropertyKey,
	Fallback extends string,
> = Key extends keyof Options
	? [Options[Key]] extends [never]
		? Fallback
		: AliasOrFallback<Options[Key], Fallback>
	: Fallback;

type AliasOrFallback<Alias, Fallback extends string> = Alias extends string
	? Alias extends ''
		? Fallback
		: Alias
	: Fallback;

type DefaultRelationName<TColumn extends string> =
	TColumn extends `${infer Base}Id`
		? Base
		: TColumn extends `${infer Base}_id`
			? Base
			: TColumn;

/**
 * Get the target table name from a ref.
 */
type GetRefTarget<TRef> = TRef extends { target: infer T extends string }
	? T
	: never;

type SchemaRelation<
	TSchema extends SchemaDefinition,
	TTarget extends keyof TSchema & string,
	TKind extends RelationType,
	TRow extends Record<string, unknown> = InferDB<TSchema>[TTarget],
> = RelationRef<
	TTarget,
	TKind extends 'hasMany' ? TRow[] : TRow | null,
	TKind,
	TRow,
	InferDBInput<TSchema>[TTarget]
>;

/**
 * Build RelationRef for a local relation (belongsTo - FK in this table).
 */
type BuildLocalRelation<
	TRef extends RefDefinition,
	TSchema extends SchemaDefinition,
> =
	GetRefTarget<TRef> extends keyof TSchema
		? SchemaRelation<TSchema, GetRefTarget<TRef> & string, 'belongsTo'>
		: never;

/**
 * Build local relations (belongsTo) for a table.
 */
type BuildLocalRelations<
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
> = {
	[K in keyof ExtractRefs<TTable> &
		(string | number) as TTable[K] extends RefDefinition
		? GetRelationName<`${K}`, TTable[K]>
		: never]: TTable[K] extends RefDefinition
		? BuildLocalRelation<TTable[K], TSchema>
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
	TColumn extends string,
	TRef extends RefDefinition,
	TOptions = TRef['options'],
> = TOptions extends {
	roles: { children: infer Children extends string };
}
	? Children | RecursiveRelationNames<TOptions['roles']>
	: NameFromOption<
			TOptions,
			'inverse',
			`${GetRelationName<TColumn, TRef>}_${TSource}`
		>;

type RecursiveRelationNames<Roles> =
	| NameFromOption<Roles, 'ancestors', 'ancestors'>
	| NameFromOption<Roles, 'descendants', 'descendants'>;

type ExplicitPrimaryKeyColumns<TTable extends TableDef> = {
	[K in keyof TTable]: TTable[K] extends
		| { primaryKey: true }
		| { options: { isPrimaryKey: true } }
		? K
		: never;
}[keyof TTable];

type OptionCanBeTrue<
	Options,
	Key extends PropertyKey,
> = Key extends keyof Options
	? true extends Options[Key]
		? true
		: false
	: false;

type PossiblePrimaryKeyColumns<TTable extends TableDef> = {
	[K in keyof TTable]: TTable[K] extends RefDefinition
		? OptionCanBeTrue<TTable[K]['options'], 'isPrimaryKey'> extends true
			? K
			: never
		: OptionCanBeTrue<TTable[K], 'primaryKey'> extends true
			? K
			: never;
}[keyof TTable];

type MayBeUnique<Options> =
	OptionCanBeTrue<Options, 'unique'> extends true ? boolean : false;

type InverseIsOne<
	TTable extends TableDef,
	K extends keyof TTable,
	TOptions,
> = TOptions extends { roles: unknown }
	? false
	: TOptions extends { unique: true }
		? true
		: OptionCanBeTrue<TOptions, 'isPrimaryKey'> extends true
			? Exclude<ExplicitPrimaryKeyColumns<TTable>, K> extends never
				? TOptions extends { isPrimaryKey: true }
					? Exclude<PossiblePrimaryKeyColumns<TTable>, K> extends never
						? true
						: boolean
					: boolean
				: MayBeUnique<TOptions>
			: MayBeUnique<TOptions>;

type InverseEntries<
	TSource extends keyof TSchema & string,
	TTarget extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
	Shortcuts extends boolean,
> = {
	[K in KeysReferencing<TTable, TTarget> &
		(string | number)]: TTable[K] extends RefDefinition
		? Shortcuts extends true
			? InverseShortcut<
					TSource,
					TTarget,
					TTable,
					TSchema,
					K,
					TTable[K]['options']
				>
			: {
					name: InverseName<TSource, `${K}`, TTable[K]>;
					source: TSource;
					column: K;
					ref: InverseRelation<
						TSource,
						TSchema,
						InverseIsOne<TTable, K, TTable[K]['options']>
					>;
				}
		: never;
}[KeysReferencing<TTable, TTarget> & (string | number)];

type InverseRelation<
	TSource extends keyof TSchema & string,
	TSchema extends SchemaDefinition,
	IsOne extends boolean,
> = IsOne extends true
	? SchemaRelation<TSchema, TSource, 'hasOne'>
	: SchemaRelation<TSchema, TSource, 'hasMany'>;

type InverseShortcut<
	TSource extends keyof TSchema & string,
	TTarget extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
	K extends keyof TTable,
	TOptions,
> = TSource extends TTarget
	? never
	: TOptions extends { name: string }
		? Exclude<KeysReferencing<TTable, TTarget>, K> extends never
			? {
					name: TSource;
					ref: InverseRelation<
						TSource,
						TSchema,
						InverseIsOne<TTable, K, TOptions>
					>;
				}
			: never
		: { name: TSource; ref: InverseRelation<TSource, TSchema, false> };

type AllInverseEntries<
	TTarget extends string,
	TSchema extends SchemaDefinition,
	Shortcuts extends boolean,
> = {
	[S in keyof TSchema & string]: InverseEntries<
		S,
		TTarget,
		TSchema[S],
		TSchema,
		Shortcuts
	>;
}[keyof TSchema & string];

type FindInverseRelations<
	TName extends string,
	TSchema extends SchemaDefinition,
	Shortcuts extends boolean = false,
	Entries extends { name: string; ref: unknown } = AllInverseEntries<
		TName,
		TSchema,
		Shortcuts
	>,
> = {
	[E in Entries as Shortcuts extends true
		? E['name']
		: Exclude<E['name'], AmbiguousInverseNames<Entries>>]: Record<
		never,
		never
	> extends Record<E['name'], unknown>
		? DynamicRelation<E['ref']>
		: E['ref'];
};

type AmbiguousInverseNames<
	Entries extends { name: string },
	Entry extends Entries = Entries,
> = Entry extends unknown
	? AmbiguousInverseName<Entries, Entry['name']>
	: never;

type AmbiguousInverseName<
	Entries extends { name: string },
	Name extends string,
> = Name extends string
	? Record<never, never> extends Record<Name, unknown>
		? never
		: true extends IsUnion<EntriesByName<Entries, Name>>
			? Name
			: never
	: never;

type EntriesByName<
	Entries extends { name: string },
	Name extends string,
> = Entries extends unknown
	? Name extends Entries['name']
		? Entries
		: never
	: never;

type IsUnion<Value, Whole = Value> = Value extends unknown
	? [Whole] extends [Value]
		? false
		: true
	: never;

type OutgoingShortcut<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
	K extends keyof TTable & (string | number),
> =
	TTable[K] extends RefDefinition<infer Target, infer Options>
		? Target extends keyof TSchema & string
			? Target extends TName
				? never
				: KeysReferencing<TSchema[Target], TName> extends never
					? Options extends { name: string }
						? Exclude<KeysReferencing<TTable, Target>, K> extends never
							? { name: Target; ref: BuildLocalRelation<TTable[K], TSchema> }
							: never
						: {
								name: Target;
								ref: InverseRelation<Target, TSchema, false>;
							}
					: never
			: never
		: never;

type FindOutgoingShortcuts<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
> = {
	[K in keyof ExtractRefs<TTable> & (string | number) as OutgoingShortcut<
		TName,
		TTable,
		TSchema,
		K
	>['name']]: OutgoingShortcut<TName, TTable, TSchema, K>['ref'];
};

type DeclaredKeys<T> = keyof {
	[K in keyof T as Record<never, never> extends Record<K, unknown>
		? never
		: K]: T[K];
};

type WithoutKeys<Relations, Keys> = {
	[K in keyof Relations as K extends Keys ? never : K]: Relations[K];
};

type RelationAt<Relations, Key> = Key extends keyof Relations
	? Relations[Key]
	: never;

type DynamicRelation<Ref> = AnyRelationRef & {
	readonly [K in keyof NonNullable<Ref> &
		string as K extends keyof AnyRelationRef ? never : K]?: ColumnRef<
		string,
		K,
		unknown
	>;
};

type DynamicRelations<Refs> = {
	readonly [K in keyof Refs]?: DynamicRelation<Refs[K]>;
};

type ShortcutProperties<Shortcuts, Proven extends boolean> = [Proven] extends [
	true,
]
	? Shortcuts
	: DynamicRelations<Shortcuts>;

/**
 * A shortcut defers to the canonical names. Two canonical declarations claiming
 * the same name do not prove which relation the model resolves.
 */
type BuildAllRelations<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
	Proven extends boolean,
	Local = BuildLocalRelations<TTable, TSchema>,
	Inverse = FindInverseRelations<TName, TSchema>,
	Entries extends { name: string; ref: unknown } = AllInverseEntries<
		TName,
		TSchema,
		false
	>,
	Ambiguous =
		| AmbiguousInverseNames<Entries>
		| (DeclaredKeys<Local> & keyof Inverse)
		| (DeclaredKeys<Inverse> & keyof Local),
> = WithoutKeys<Local, Ambiguous> &
	WithoutKeys<Inverse, Ambiguous> & {
		readonly [K in Ambiguous & string]?: DynamicRelation<
			| RelationAt<Local, K>
			| RelationAt<Inverse, K>
			| EntriesByName<Entries, K>['ref']
		>;
	} & ShortcutProperties<
		WithoutKeys<
			FindInverseRelations<TName, TSchema, true> &
				FindOutgoingShortcuts<TName, TTable, TSchema>,
			DeclaredKeys<Local> | DeclaredKeys<Inverse> | Ambiguous
		>,
		Proven
	>;

type RelatedTable<T> = T extends {
	readonly [RELATION_META]: { target: infer Target extends string };
}
	? Target
	: never;

type RelationPath<
	TSchema extends SchemaDefinition,
	T extends string,
	Proven extends boolean,
> = string extends T
	? Record<never, never>
	: T extends keyof TSchema & string
		? WithoutKeys<
				InferTableRelations<TSchema, T, Proven, true>,
				| `${keyof ExtractColumns<TSchema[T]> & (string | number)}`
				| ReservedRefKey
				| '_type'
			>
		: Record<never, never>;

/** Infer the declared relations and their navigable paths for a schema table. */
export type InferTableRelations<
	TSchema extends SchemaDefinition,
	TName extends keyof TSchema & string,
	Proven extends boolean,
	NamesProven extends boolean = true,
	TRelations = BuildAllRelations<TName, TSchema[TName], TSchema, Proven>,
> = [NamesProven] extends [true]
	? {
			readonly [K in keyof TRelations]: TRelations[K] &
				AnyRelationRef &
				RelationPath<TSchema, RelatedTable<TRelations[K]>, Proven>;
		}
	: DynamicRelations<TRelations>;

/**
 * Build a complete TableRef for a table in the schema.
 */
type BuildTableRef<
	TName extends keyof TSchema & string,
	TSchema extends SchemaDefinition,
	Proven extends boolean,
	NamesProven extends boolean,
> = TableRef<
	TName,
	BuildColumnRefs<TName, TSchema[TName], TSchema>,
	InferTableRelations<TSchema, TName, Proven, NamesProven>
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
export type InferTables<
	TSchema extends SchemaDefinition,
	ShortcutsProven extends boolean = boolean,
	NamesProven extends boolean = true,
> = {
	[TName in keyof TSchema as TName extends string
		? TName
		: never]: TName extends string
		? BuildTableRef<TName, TSchema, ShortcutsProven, NamesProven>
		: never;
};
