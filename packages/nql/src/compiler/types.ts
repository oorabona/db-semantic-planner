/**
 * @module compiler/types
 * Shared types, interfaces, and constants for the NQL compiler.
 */

import type {
	ColumnJsReadType,
	ColumnType,
	CompiledNqlQuery,
	NqlBindingRelationFilterMetadata,
	QueryIntent,
	SetOperationIntent,
	WhereIntent,
} from '@dbsp/types';
import { NQL_INTERNAL_COMPILER_OPTIONS } from '@dbsp/types/internal';
import type { NqlExpression } from '../parser/ast.js';
import type { ColumnValidator } from './column-validator.js';

export type CompileResult = CompiledNqlQuery;
export type { CompiledNqlQuery };

/** @internal */
export interface NqlInternalCompilerOptions {
	readonly [NQL_INTERNAL_COMPILER_OPTIONS]?: {
		readonly allowInternalParams?: boolean;
	};
}

/**
 * Duck-type interface for schema-based column validation.
 * Loose coupling: ModelIR from @dbsp/core satisfies this shape without direct import.
 */
export interface ColumnValidatorPseudoColumn {
	readonly table?: string;
	readonly foreignKeyColumn?: string;
	readonly targetColumn?: string;
	readonly parentRole: string;
	readonly childRole: string;
	readonly ascendantKeyword?: string;
	readonly descendantKeyword?: string;
}

/**
 * Duck-type column shape carried by `ColumnValidatorSchema.getTable()`.
 * `type`/`originalDbType` are optional so hand-authored test schemas that
 * only supply `name` remain valid — absence makes a column's type
 * unresolvable (untypeable), never silently mismatched.
 */
export interface ColumnValidatorTableColumn {
	readonly name: string;
	readonly type?: ColumnType;
	readonly js?: ColumnJsReadType;
	readonly originalDbType?: string;
	readonly originalDbTypeSchema?: string;
	readonly originalDbTypeSchemaScope?: 'target' | 'absolute';
}

/** What a binding says of its relations, with what only an error message needs. */
export interface BindingRelationFilters
	extends NqlBindingRelationFilterMetadata {
	/** The generic words that are refused, each with the roles it may mean. */
	readonly sharedWords?: ReadonlyMap<string, readonly string[]>;
}

export interface ColumnValidatorSchema {
	getTable(name: string):
		| {
				readonly columns: readonly ColumnValidatorTableColumn[];
				readonly pseudoColumns?: readonly ColumnValidatorPseudoColumn[];
				/** The declared primary key: the key that a foreign key refers to when a relation names none, unless the relation is recursive. */
				readonly primaryKey?: string | readonly string[];
		  }
		| undefined;
	getRelationsFrom(sourceTable: string): readonly ColumnValidatorRelation[];
	getRelation?(qualifiedName: string): ColumnValidatorRelation | undefined;
}

export interface ColumnValidatorRelation {
	readonly name: string;
	readonly source?: string;
	readonly target: string;
	readonly type?: 'hasOne' | 'hasMany' | 'belongsTo' | 'belongsToMany';
	readonly foreignKey?: string | readonly string[] | undefined;
	readonly through?: string | undefined;
	readonly otherKey?: string | readonly string[] | undefined;
	readonly throughSourceKey?: string | readonly string[] | undefined;
	readonly throughTargetKey?: string | readonly string[] | undefined;
	readonly recursive?: unknown;
	readonly sourceKey?: string | readonly string[] | undefined;
	readonly targetKey?: string | readonly string[] | undefined;
}

/**
 * Options for the NQL compiler.
 * Allows dynamic pseudo-column keywords from schema configuration.
 */
export interface NqlCompilerOptions {
	readonly pseudoColumnKeywords?: readonly string[];
	readonly recursiveKeywords?: readonly string[];
	/** BATCH-001: Named parameters for ANY(:param) expressions */
	readonly params?: Readonly<Record<string, unknown>>;
	/** Maximum number of items allowed in an ANY(:param) array. Defaults to MAX_ANY_ITEMS (10000). */
	readonly maxAnyItems?: number;
	/** Permit a where-less update/delete to compile to an unfiltered, all-rows mutation. Default false — a where-less mutation throws unless this is set. */
	readonly allowUnfilteredMutations?: boolean;
}

/**
 * Mutable compilation context carried through all compiler functions.
 * Holds shared state that changes during compilation of a single statement.
 */

/**
 * Alias-aware description of one mutation RETURNING projection: the OUTPUT
 * name (post-alias), SOURCE column, and whether it was aliased. #213 B2: threaded
 * internally (never part of the public `MutationIntent.returning:
 * string[]`) so mutation-RETURNING binding output-schema typing can tell
 * `returning email as name` apart from a genuine `name` column — typing
 * off the collapsed output name alone would silently mis-type on a
 * collision (the A2 trap, mutation-side).
 */
export interface ReturningColumnInfo {
	readonly source: string;
	readonly output: string;
	readonly aliased: boolean;
}

/** A relation quantifier whose body is being compiled. */
export interface QuantifierScope {
	/** The table it starts from; undefined without schema metadata. */
	readonly source: string | undefined;
	/** The table it reaches; undefined without schema metadata. */
	readonly target: string | undefined;
	readonly alias: string | undefined;
}

/** A row that a name in a condition can read. */
export interface ConditionRow {
	/** Undefined without schema metadata. */
	readonly table: string | undefined;
	readonly alias?: string | undefined;
	/** The row of a query, not one that a quantifier reaches. */
	readonly ofQuery?: true;
}

export interface CompilerContext {
	currentFromTable: string | undefined;
	/**
	 * The row of `currentFromTable` is the table an update, a delete or an
	 * upsert writes, which a binding of the same name does not replace.
	 */
	currentFromWritten?: boolean | undefined;
	currentRelationTarget: string | undefined;
	/** The quantifiers around the current position, innermost last. */
	quantifiers?: readonly QuantifierScope[] | undefined;
	/** In a subquery, the rows of the queries around it, the nearest first. */
	enclosingRows?: readonly ConditionRow[] | undefined;
	currentHavingAliases?: ReadonlySet<string> | undefined;
	readonly pseudoColumnKeywords: ReadonlySet<string>;
	readonly recursiveKeywords: ReadonlySet<string>;
	readonly validator: ColumnValidator | null;
	/** The queries a condition can read by name: bound by `bind` or by `with`. */
	namedQueries: ReadonlyMap<string, QueryIntent>;
	readonly bindingOutputColumns: Map<string, readonly string[] | undefined>;
	/** Whether the rows of a bind are kept: a write, or a read before one. */
	keptBinding: (name: string) => boolean;
	readonly bindingRelationFilters: Map<
		string,
		NqlBindingRelationFilterMetadata
	>;
	/** BATCH-001: Named parameters for ANY(:param) expressions */
	params: Readonly<Record<string, unknown>>;
	/** Maximum number of items allowed in an ANY(:param) array. Resolved by constructor (never undefined). */
	readonly maxAnyItems: number;
	/** Permit a where-less update/delete to compile to an unfiltered, all-rows mutation. Default false — a where-less mutation throws unless this is set. */
	readonly allowUnfilteredMutations: boolean;
	/** @internal Allows generated __pN params from the core nql tag only. */
	readonly allowInternalParams: boolean;
	/**
	 * @internal #213 B2: alias-aware RETURNING items for the mutation
	 * pipeline most recently compiled via `compileMutationPipeline`.
	 * Consumed immediately after by `getMutationBindingOutputSchema` — never
	 * re-derived from the collapsed `MutationIntent.returning` names.
	 * `'star'` marks a `RETURNING *` clause (no per-item alias info).
	 */
	lastMutationReturningItems?:
		| readonly ReturningColumnInfo[]
		| 'star'
		| undefined;
}

/**
 * Cross-module function references to break circular import cycles.
 * compile-query ↔ compile-select ↔ compile-expression need each other.
 */
export interface CompilerFns {
	compileQuery: (
		query: import('../parser/ast.js').NqlQuery,
		ctx: CompilerContext,
	) => QueryIntent | SetOperationIntent;
	compileSelectClause: (
		clause: import('../parser/ast.js').NqlSelectClause,
		ctx: CompilerContext,
		fns: CompilerFns,
	) => import('@dbsp/types').SelectIntent;
	compileExpression: (
		expr: NqlExpression,
		ctx: CompilerContext,
		fns: CompilerFns,
	) => WhereIntent;
}

/**
 * Default pseudo-column keywords for self-referential traversal.
 */
export const DEFAULT_PSEUDO_COLUMN_KEYWORDS: readonly string[] = [
	'parent',
	'child',
	'ascendant',
	'descendant',
];

/**
 * Default recursive keywords that support scoped depth syntax [N].
 */
export const DEFAULT_RECURSIVE_KEYWORDS: readonly string[] = [
	'ascendant',
	'descendant',
];
