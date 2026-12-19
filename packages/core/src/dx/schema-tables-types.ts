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

type OptionalName<Options, Key extends PropertyKey> = Key extends keyof Options
	? undefined extends Options[Key]
		? Exclude<Extract<Options[Key], string>, ''> extends never
			? never
			: undefined
		: never
	: never;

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
	true extends IsUnion<GetRefTarget<TRef>>
		? AnyRelationRef
		: GetRefTarget<TRef> extends keyof TSchema
			? SchemaRelation<TSchema, GetRefTarget<TRef> & string, 'belongsTo'>
			: AnyRelationRef;

type LocalNameAbsence<Options> = Options extends { roles: unknown }
	? never
	: OptionalName<Options, 'as'>;

/**
 * Build local relations (belongsTo) for a table.
 */
type BuildLocalRelations<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
> = {
	[K in keyof ExtractRefs<TTable> &
		(string | number) as TTable[K] extends RefDefinition
		? GetRelationName<`${K}`, TTable[K]>
		: never]: TTable[K] extends RefDefinition
		? Record<never, never> extends Record<
				GetRelationName<`${K}`, TTable[K]>,
				unknown
			>
			? DynamicProperty<TName, GetRelationName<`${K}`, TTable[K]>> | undefined
			:
					| BuildLocalRelation<TTable[K], TSchema>
					| LocalNameAbsence<TTable[K]['options']>
		: never;
};

type KnownTargets<
	Target extends string,
	Tables extends string,
> = string extends Target
	? never
	: BroadNames<Target> extends never
		? Extract<Target, Tables>
		: Extract<Tables, Target>;

type OutgoingForeignKeys<
	Source extends string,
	Table extends TableDef,
	Tables extends string,
> = {
	[Column in keyof Table &
		(string | number)]: Table[Column] extends RefDefinition
		? {
				source: Source;
				column: Column;
				target: KnownTargets<GetRefTarget<Table[Column]>, Tables>;
				ref: Table[Column];
			}
		: never;
}[keyof Table & (string | number)];

/** Index declared foreign keys once so each target can read its inbound claims. */
type IncomingForeignKeys<
	Schema extends SchemaDefinition,
	Tables extends keyof Schema & string = keyof Schema & string,
	Claims extends { target: string } = {
		[Source in Tables]: OutgoingForeignKeys<Source, Schema[Source], Tables>;
	}[Tables],
> = {
	[Claim in Claims as Claim['target']]: Claim;
};

// The fallback keeps absent targets empty without recomputing the remapped keys.
type IncomingFor<
	Schema extends SchemaDefinition,
	Target extends string,
> = (IncomingForeignKeys<Schema> & Record<string, never>)[Target];

type InverseName<
	TSource extends string,
	TColumn extends string,
	TRef extends RefDefinition,
	Options = TRef['options'],
> = NameFromOption<
	Options,
	'inverse',
	`${GetRelationName<TColumn, TRef>}_${TSource}`
>;

type InverseNameAbsence<Options> =
	| OptionalName<Options, 'inverse'>
	| (Options extends { inverse: infer Name extends string }
			? '' extends Name
				? OptionalName<Options, 'as'>
				: never
			: OptionalName<Options, 'as'>);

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

type InverseIsOne<
	TTable extends TableDef,
	K extends keyof TTable,
	TOptions,
> = TOptions extends { roles: unknown }
	? false
	: TOptions extends { unique: true }
		? true
		: OptionCanBeTrue<TOptions, 'unique'> extends true
			? boolean
			: OptionCanBeTrue<TOptions, 'isPrimaryKey'> extends true
				? Exclude<ExplicitPrimaryKeyColumns<TTable>, K> extends never
					? // The definition's type can hide another primary-key column.
						boolean
					: false
				: false;

type InverseClaims<
	Source extends keyof Schema & string,
	Target extends string,
	Table extends TableDef,
	Schema extends SchemaDefinition,
	Column extends keyof Table & (string | number),
	Ref extends RefDefinition,
	Options = Ref['options'],
> = Options extends { roles: infer Roles extends { children: string } }
	? {
			[Role in 'children' | 'ancestors' | 'descendants']: {
				name: NameFromOption<Roles, Role, Role>;
				source: Source;
				column: Column;
				role: Role;
				ref:
					| SchemaRelation<Schema, Source, 'hasMany'>
					| OptionalName<Roles, Role>;
			};
		}['children' | 'ancestors' | 'descendants']
	: {
			name: InverseName<Source, `${Column}`, Ref>;
			source: Source;
			column: Column;
			ref:
				| InverseRelation<Source, Schema, InverseIsOne<Table, Column, Options>>
				| InverseNameAbsence<Options>
				| (GetRefTarget<Ref> extends Target ? never : undefined);
		};

type InverseRelation<
	TSource extends keyof TSchema & string,
	TSchema extends SchemaDefinition,
	IsOne extends boolean,
> = IsOne extends true
	? SchemaRelation<TSchema, TSource, 'hasOne'>
	: SchemaRelation<TSchema, TSource, 'hasMany'>;

type AllInverseEntries<
	Target extends string,
	Schema extends SchemaDefinition,
	Incoming = IncomingFor<Schema, Target>,
> = Incoming extends {
	source: infer Source extends keyof Schema & string;
	column: infer Column extends string | number;
	ref: infer Ref extends RefDefinition;
}
	? InverseClaims<
			Source,
			Target,
			Schema[Source],
			Schema,
			Column & keyof Schema[Source],
			Ref
		>
	: never;

type FindInverseRelations<
	TName extends string,
	Entries extends { name: string; ref: unknown },
	Ambiguous extends string,
> = {
	[E in Entries as Exclude<E['name'], Ambiguous>]: Record<
		never,
		never
	> extends Record<E['name'], unknown>
		? DynamicProperty<TName, E['name']> | undefined
		: E['ref'];
};

type InverseClaimIndex<Entries extends { name: string }> = {
	[Entry in Entries as FiniteNames<Entry['name']>]: Entry;
};

type AmbiguousInverseNames<
	Entries extends { name: string },
	Claims = InverseClaimIndex<Entries>,
	DynamicEntries = BroadInverseEntry<Entries>,
	Entry extends Entries = Entries,
> = Entry extends unknown
	? AmbiguousInverseName<Claims, DynamicEntries, FiniteNames<Entry['name']>>
	: never;

type AmbiguousInverseName<
	Claims,
	DynamicEntries,
	Name extends string,
> = Name extends unknown
	? true extends IsUnion<
			| (Claims & Record<string, never>)[Name]
			| EntriesByName<DynamicEntries, Name>
		>
		? Name
		: never
	: never;

type BroadInverseEntry<Entry> = Entry extends {
	name: infer Name extends string;
}
	? BroadNames<Name> extends never
		? never
		: Entry
	: never;

type BroadNames<Name extends string> = Name extends unknown
	? Record<never, never> extends Record<Name, unknown>
		? Name
		: never
	: never;

type FiniteNames<Name extends string> = Name extends unknown
	? Record<never, never> extends Record<Name, unknown>
		? never
		: Name
	: never;

type EntriesByName<Entries, Name extends string> = Entries extends {
	name: infer Claimed extends string;
}
	? Name extends Claimed
		? Entries
		: never
	: never;

type IsUnion<Value, Whole = Value> = Value extends unknown
	? [Whole] extends [Value]
		? false
		: true
	: never;

type AlternativeNames<Name extends string> =
	true extends IsUnion<Name> ? Name : never;

type AlternativeLocalNames<TTable extends TableDef> = {
	[K in keyof ExtractRefs<TTable> &
		(string | number)]: TTable[K] extends RefDefinition
		? AlternativeNames<GetRelationName<`${K}`, TTable[K]>>
		: never;
}[keyof ExtractRefs<TTable> & (string | number)];

type AlternativeInverseNames<Entry> = Entry extends {
	name: infer Name extends string;
}
	? AlternativeNames<Name>
	: never;

type ShortcutTargets<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
	Targets extends string =
		| ReferenceSide<
				OutgoingForeignKeys<TName, TTable, keyof TSchema & string>,
				'target'
		  >
		| ReferenceSide<IncomingFor<TSchema, TName>, 'source'>,
> = [TName] extends [never] ? never : Exclude<Targets, TName>;

type ReferenceSide<Claim, Side extends 'source' | 'target'> =
	Claim extends Record<Side, infer Table extends string> ? Table : never;

type DeclaredKeys<T> = keyof {
	[K in keyof T as Record<never, never> extends Record<K, unknown>
		? never
		: K]: T[K];
};

type WithoutKeys<Relations, Keys> = {
	[K in keyof Relations as K extends Keys ? never : K]: Relations[K];
};

type DynamicProperty<Table extends string, Key extends string> =
	| AnyRelationRef
	| ColumnRef<Table, Key, unknown>;

type ShortcutColumn<Ref> = Extract<Ref, ColumnRef<string, string, unknown>>;

type DynamicRelations<Table extends string, Refs> = {
	readonly [K in keyof Refs & string]?: DynamicProperty<Table, K>;
};

/**
 * A shortcut defers to the canonical names. Two canonical declarations claiming
 * the same name do not prove which relation the model resolves.
 */
type BuildAllRelations<
	TName extends string,
	TTable extends TableDef,
	TSchema extends SchemaDefinition,
	Local = BuildLocalRelations<TName, TTable, TSchema>,
	Entries extends { name: string; ref: unknown } = AllInverseEntries<
		TName,
		TSchema
	>,
	Shortcuts extends keyof TSchema & string = ShortcutTargets<
		TName,
		TTable,
		TSchema
	>,
	InverseCollisions extends string = AmbiguousInverseNames<Entries>,
	Inverse = FindInverseRelations<TName, Entries, InverseCollisions>,
	Ambiguous =
		| InverseCollisions
		| (DeclaredKeys<Local> & keyof Inverse)
		| (DeclaredKeys<Inverse> & keyof Local)
		| (Shortcuts &
				(AlternativeLocalNames<TTable> | AlternativeInverseNames<Entries>)),
> = WithoutKeys<Local, Ambiguous> &
	WithoutKeys<Inverse, Ambiguous> & {
		readonly [K in Ambiguous & string]?:
			| AnyRelationRef
			| (K extends Shortcuts ? ColumnRef<TName, K, unknown> : never);
	} & {
		readonly [K in Exclude<
			Shortcuts,
			DeclaredKeys<Local> | DeclaredKeys<Inverse> | Ambiguous
		>]?: DynamicProperty<TName, K>;
	};

type RelatedTable<T> = T extends {
	readonly [RELATION_META]: { target: infer Target extends string };
}
	? Target
	: never;

type RelationPath<
	TSchema extends SchemaDefinition,
	T extends string,
> = string extends T
	? Record<never, never>
	: T extends keyof TSchema & string
		? WithoutKeys<
				InferTableRelations<TSchema, T>,
				| `${keyof ExtractColumns<TSchema[T]> & (string | number)}`
				| ReservedRefKey
				| '_type'
			>
		: Record<never, never>;

/** Infer the declared relations and their navigable paths for a schema table. */
export type InferTableRelations<
	TSchema extends SchemaDefinition,
	TName extends keyof TSchema & string,
	NamesProven extends boolean = true,
	TRelations = BuildAllRelations<TName, TSchema[TName], TSchema>,
> = [NamesProven] extends [true]
	? {
			readonly [K in keyof TRelations]:
				| (Extract<TRelations[K], AnyRelationRef> &
						RelationPath<TSchema, RelatedTable<TRelations[K]>>)
				| ShortcutColumn<TRelations[K]>
				| Extract<TRelations[K], undefined>;
		}
	: DynamicRelations<TName, TRelations>;

/**
 * Build a complete TableRef for a table in the schema.
 */
type BuildTableRef<
	TName extends keyof TSchema & string,
	TSchema extends SchemaDefinition,
	NamesProven extends boolean,
> = TableRef<
	TName,
	BuildColumnRefs<TName, TSchema[TName], TSchema>,
	InferTableRelations<TSchema, TName, NamesProven>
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
 * // s.tables.users.id is ColumnRef<'users', 'id', string>
 * // s.tables.users.author_posts is the canonical hasMany relation to posts.
 * // Check s.tables.users.posts with isRelationRef before using the shortcut.
 * ```
 */
export type InferTables<
	TSchema extends SchemaDefinition,
	NamesProven extends boolean = true,
> = {
	[TName in keyof TSchema as TName extends string
		? TName
		: never]: TName extends string
		? BuildTableRef<TName, TSchema, NamesProven>
		: never;
};
