/**
 * Handler Types for adapter-pgsql
 *
 * Defines interfaces for WHERE, EXPRESSION, and INCLUDE handlers.
 * Each handler transforms a specific decision type into PostgreSQL AST nodes.
 */

import type {
	ColumnListInput,
	DbCasing,
	DialectCapabilities,
	ModelIR,
	ParamIntent,
} from '@dbsp/types';
import type { JsonAggOrderByEntry } from '@dbsp/types/internal';
import { unknownColumnMessage } from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import type { FkColumnDerivation } from '../assert-field.js';
import { sqlColumnRef, sqlColumnRefStar } from '../ast-helpers.js';
import {
	type BindingNameRegistry,
	declaredRelationBindingFor,
	localColumnSource,
	type QueryScope,
	type RelationBinding,
	relationBinding,
	relationBindingFor,
	requirePendingOutputName,
} from '../binding-registry.js';
import { isKnownNativeArrayType } from '../column-array-null-guard.js';
import { arrayAssignmentBaseType, renderColumnDbType } from '../db-type.js';
import type { DeclaredNameResolver } from '../declared-name-resolver.js';
import type {
	AliasColumnAuthority,
	RelationTargetProjectionRegistry,
} from '../relation-target-projection.js';
import {
	identifierText,
	queryLocal,
	resolveDeclaredIdentifier,
	type SqlIdentifier,
} from '../sql-identifier.js';

/** Built-in include strategies, shared by the runtime registry and public types. */
export const INCLUDE_STRATEGIES = Object.freeze([
	'join',
	'lateral',
	'json_agg',
	'cte',
] as const);

/** The four strategies this adapter implements handlers for, distinct from @dbsp/types' five-member IncludeStrategy, which includes auto. */
export type IncludeHandlerStrategy = (typeof INCLUDE_STRATEGIES)[number];

// ============================================================================
// Compiler Context (immutable, passed to all handlers)
// ============================================================================

/**
 * Immutable context passed to all handlers during compilation.
 */
export interface CompilerContext {
	/** The plan's conditions were resolved by core at plan(); compile them through the resolved route. */
	readonly resolvedExecution?: boolean;
	/** Core resolved every HAVING, CASE WHEN and FILTER root. */
	readonly rootsResolved?: boolean;
	readonly compileCaseCondition?: (
		intent: import('@dbsp/types').WhereIntent,
		ctx: CompilerContext,
		state: CompilerState,
	) => Node;
	readonly compileSubqueryCondition?: (
		intent: import('@dbsp/types').WhereIntent,
		ctx: CompilerContext,
		state: CompilerState,
	) => Node;
	readonly directRootWhere?: boolean;
	/** Comparison type for an ANY operand on an explicit write-source range. */
	readonly writeSourceAnyType?: (
		operand: import('@dbsp/types').ResolvedColumnOperand,
	) => 'pg_catalog.uuid' | 'deferred' | undefined;
	readonly position?: import('../condition-context.js').ConditionPosition;
	/** Addressed authority for model-backed identifiers. */
	readonly declaredNames?: DeclaredNameResolver;
	/** Casing policy applied when a model is unavailable. */
	readonly dbCasing?: DbCasing;
	/** Schema name for table qualification (optional) */
	readonly schema?: string;
	/** Dialect capabilities for adapter-layer SQL surface gates */
	readonly dialectCapabilities?: DialectCapabilities;
	/** Root table name for the query */
	readonly rootTable: string;
	/** Current table alias (for JOINs) */
	readonly currentAlias?: string;
	/** Final relation path/name → SQL join alias map for relation-aware expression contexts */
	readonly aliases?: ReadonlyMap<string, string>;
	/** Maximum recursive depth (default: 100) */
	readonly maxRecursiveDepth: number;
	/** Optional callback for raw SQL audit trail */
	readonly onRawSQL?: (sql: string) => void;
	/** Default primary key column name for convention fallbacks (default: 'id') */
	readonly defaultPkColumnName?: string;
	/** Convention for deriving FK column names: (tableName, pkName) => fkColumnName */
	readonly deriveFkColumnName?: FkColumnDerivation;
	/** Alias of the outer (parent) query — used for FieldRef scope:'outer' resolution in EXISTS subqueries */
	readonly outerAlias?: string;
	/** Query-local CTE/binding names that must not be schema-qualified. */
	readonly bindingNames?: BindingNameRegistry;
	/** Query-local relation authority; bindings and their outputs never hit the model resolver. */
	readonly scope?: QueryScope;
	/** Enclosing query ranges, nearest query first; excludes the current query. */
	readonly enclosingRanges?: readonly (readonly RelationBinding[])[];
	/** Ranges emitted by the current query, separate from available CTE bindings. */
	readonly queryRanges?: readonly RelationBinding[];
	/**
	 * The binding that owns unqualified expression columns.  New callers provide
	 * this directly; the string fields above remain only at pre-lot-4 compiler
	 * boundaries while they are converted to bindings.
	 */
	readonly currentBinding?: RelationBinding;
	/** Known projections for visible CTE/binding relation targets. */
	readonly relationTargetProjections?: RelationTargetProjectionRegistry;
	/** Lexically visible SQL aliases that expose a known CTE projection. */
	readonly aliasColumnAuthorities?: AliasColumnAuthority;
	/**
	 * Optional callback to compile a QueryIntent into an AST Node (SubLink subselect).
	 * Set by PlanCompiler when compiling selectCustomExpression — enables SubqueryExpressionIntent
	 * to embed a fully compiled sub-SELECT into the parent SELECT column list.
	 *
	 * @param query - The inner QueryIntent to compile
	 * @param paramOffset - Current outer paramIndex; inner $N are renumbered by this offset
	 * @returns The compiled SelectStmt AST node and the inner parameters
	 */
	readonly resolvedConditions?: ReadonlyMap<
		import('@dbsp/types').WhereIntent,
		import('@dbsp/types').ResolvedCondition
	>;
	readonly compileSubquery?: (
		query: import('@dbsp/types').QueryIntent,
		paramOffset: number,
		parent?: CompilerContext,
		expression?: import('@dbsp/types').ExpressionIntent,
	) => { ast: Node; parameters: readonly unknown[] };
	/**
	 * Compile a scalar subquery body that core resolved as a nested select, with
	 * the root select compiler, inside `parent`. Its parameters are numbered from
	 * $1; the caller renumbers them into its own sequence.
	 */
	readonly compileNestedSelect?: NestedSelectCompiler;
	/** In a nested select: the emitted qualifier of each enclosing root range, by its core alias. */
	readonly enclosingQualifiers?: ReadonlyMap<string, string>;
	/** In a nested select whose alias differs from its table: the core alias of its root range. */
	readonly rootRangeAlias?: string;
	/**
	 * Optional recursive compiler for NQL-origin SELECT expression values nested
	 * inside handler arguments, such as coalesce(upper(name), :fallback) or
	 * (price + :a) * :b.
	 */
	readonly compileNqlSelectExpression?: (
		value: unknown,
		ctx: CompilerContext,
		state: CompilerState,
	) => Node;
	/**
	 * Optional callback to compile a custom fn() FILTER (WHERE ...) condition.
	 * Set by PlanCompiler so expression handlers apply FILTER through the resolved
	 * condition compiler in every expression position.
	 */
	readonly compileCustomFnFilter?: (
		filterIntent: import('@dbsp/types').WhereIntent,
		ctx: CompilerContext,
		state: CompilerState,
	) => Node | undefined;
	/**
	 * Optional ModelIR for declarations that parameter transport or guards need.
	 */
	readonly model?: ModelIR;
	readonly typeLookupModel?: ModelIR | undefined;
}

/**
 * The expression boundary deliberately excludes the legacy transform policy.
 * Expressions receive addressed declared names and query scope/bindings instead.
 */
export type ExpressionCompilerContext = Omit<CompilerContext, never>;

/** Native-array authority carried by a visible modeled or CTE column. */
export function expressionNativeArrayType(
	column: string,
	ctx: ExpressionCompilerContext,
): string | undefined {
	const dot = column.indexOf('.');
	const binding =
		dot < 0
			? currentExpressionBinding(ctx)
			: expressionRelationBinding(column.slice(0, dot), ctx);
	const nameInBinding = dot < 0 ? column : column.slice(dot + 1);
	const output =
		binding.outputs?.get(queryLocal(nameInBinding)) ??
		binding.outputsByLogicalKey?.get(nameInBinding);
	if (output?.nativeArrayType !== undefined) return output.nativeArrayType;
	const source = output?.source;
	const table =
		source?.kind === 'modelColumn'
			? source.table
			: binding.kind === 'declared-table'
				? binding.logicalTable
				: binding.pendingOutputNames !== undefined
					? identifierText(binding.qualifier)
					: undefined;
	const name = source?.kind === 'modelColumn' ? source.column : nameInBinding;
	const metadata =
		output?.producerColumn ??
		(table === undefined
			? undefined
			: (ctx.typeLookupModel ?? ctx.model)
					?.getTable(table)
					?.columns.find((item) => item.name === name));
	if (metadata?.originalDbType === undefined) return undefined;
	const type = renderColumnDbType(metadata, ctx.schema);
	return isKnownNativeArrayType(type)
		? arrayAssignmentBaseType(type)
		: undefined;
}

export function expressionHasArrayFamily(
	column: string,
	ctx: ExpressionCompilerContext,
): boolean {
	const dot = column.indexOf('.');
	const binding =
		dot < 0
			? currentExpressionBinding(ctx)
			: expressionRelationBinding(column.slice(0, dot), ctx);
	const name = dot < 0 ? column : column.slice(dot + 1);
	const output =
		binding.outputs?.get(queryLocal(name)) ??
		binding.outputsByLogicalKey?.get(name);
	return binding.kind !== 'declared-table' && output?.arrayFamily === true;
}

/**
 * Resolve the current relation once, before an expression reaches the AST
 * façade.  A local binding owns its output identifiers verbatim; a declared
 * binding addresses its columns through the physical-name resolver.
 */
export function currentExpressionBinding(
	ctx: ExpressionCompilerContext,
): RelationBinding {
	if (ctx.currentBinding !== undefined) return ctx.currentBinding;
	return expressionRelationBinding(ctx.currentAlias ?? ctx.rootTable, ctx);
}

/** Resolve one logical expression column through an authoritative binding. */
export function expressionColumnIdentifier(
	column: string,
	binding: RelationBinding,
	resolver: DeclaredNameResolver | undefined,
	dbCasing: DbCasing = 'preserve',
): SqlIdentifier {
	if (binding.kind === 'declared-table') {
		if (binding.logicalTable === undefined) {
			throw new Error(
				'Declared expression binding is missing its logical table.',
			);
		}
		// Include handlers not yet converted to addressed columns can carry the
		// resolver's already-emitted spelling (e.g. parent_id). Recover its
		// declared address from the physical inventory, never by casing guesswork.
		const logicalColumn =
			resolver?.column(binding.logicalTable, column) !== undefined
				? column
				: (resolver?.logicalColumn(binding.logicalTable, column) ?? column);
		return resolveDeclaredIdentifier(resolver, dbCasing, {
			kind: 'column',
			table: binding.logicalTable,
			column: logicalColumn,
		});
	}
	const output =
		binding.outputs?.get(queryLocal(column)) ??
		binding.outputsByLogicalKey?.get(column);
	if (binding.ambiguousOutputs?.has(column))
		throw new Error(
			`Local relation '${binding.qualifier}' has ambiguous output '${column}'. Select distinct aliases.`,
		);
	requirePendingOutputName(binding, column);
	// A raw/legacy CTE can enter scope without an output list.  Its columns are
	// still query-local SQL vocabulary; only a known list authorizes rejection.
	if (binding.outputs === undefined) {
		return queryLocal(column);
	}
	if (output === undefined) {
		if (binding.openOutputs) return queryLocal(column);
		throw new Error(unknownColumnMessage(localColumnSource(binding), column));
	}
	return output.outputKey;
}

/** Build an expression column reference without a transform-policy dependency. */
export function expressionColumnRef(
	column: string,
	ctx: ExpressionCompilerContext,
	binding: RelationBinding = currentExpressionBinding(ctx),
): Node {
	return expressionResolvedColumnRef(
		expressionColumnIdentifier(
			column,
			binding,
			ctx.declaredNames,
			ctx.dbCasing,
		),
		binding,
	);
}

/** Build a reference only from an already-classified expression identifier. */
export function expressionResolvedColumnRef(
	column: SqlIdentifier,
	binding: RelationBinding,
): Node {
	return sqlColumnRef(column, binding.qualifier);
}

/** Resolve a column through its binding but retain an intentionally bare ref. */
export function expressionUnqualifiedColumnRef(
	column: string,
	ctx: ExpressionCompilerContext,
	binding: RelationBinding = currentExpressionBinding(ctx),
): Node {
	return sqlColumnRef(
		expressionColumnIdentifier(
			column,
			binding,
			ctx.declaredNames,
			ctx.dbCasing,
		),
	);
}

/** Resolve a qualified relation from scope, retaining local spelling verbatim. */
export function expressionRelationBinding(
	qualifier: string,
	ctx: ExpressionCompilerContext,
): RelationBinding {
	return (
		resolvedExpressionRelationBinding(qualifier, ctx) ??
		relationBinding({
			qualifier: queryLocal(qualifier),
			kind: 'declared-table',
			logicalTable: qualifier,
		})
	);
}

/**
 * The scope binding a qualifier names, or `undefined` when it names none. A
 * binding may be a visible source the query does not read (an unread CTE);
 * callers that need a read range check `queryRanges`.
 */
function resolvedExpressionRelationBinding(
	qualifier: string,
	ctx: ExpressionCompilerContext,
): RelationBinding | undefined {
	const identifier = queryLocal(qualifier);
	// A body emitted under an alias: its table's name names the body's own range.
	if (
		ctx.rootRangeAlias !== undefined &&
		ctx.rootRangeAlias !== ctx.rootTable &&
		qualifier === ctx.rootTable
	) {
		const own = relationBindingFor(ctx.scope, queryLocal(ctx.rootRangeAlias));
		if (own !== undefined) return own;
	}
	const bound = relationBindingFor(ctx.scope, identifier);
	if (bound !== undefined) return bound;
	const declaredBound = declaredRelationBindingFor(ctx.scope, qualifier);
	if (declaredBound !== undefined) return declaredBound;
	const aliasAuthority = ctx.aliasColumnAuthorities?.get(qualifier);
	if (
		(aliasAuthority?.logicalTable !== undefined ||
			aliasAuthority?.target !== undefined) &&
		aliasAuthority.outputs === undefined
	) {
		return relationBinding({
			qualifier: identifier,
			kind: 'declared-table',
			logicalTable: aliasAuthority.logicalTable ?? aliasAuthority.target,
		});
	}
	if (aliasAuthority?.outputs !== undefined) {
		return relationBinding({
			qualifier: identifier,
			kind: 'join-alias',
			...(aliasAuthority.source && { source: aliasAuthority.source }),
			...(aliasAuthority.openOutputs && { openOutputs: true }),
			...(aliasAuthority.openPhysicalRow && { openPhysicalRow: true }),
			...(aliasAuthority.hasUnnamed && { hasUnnamed: true }),
			...(aliasAuthority.ambiguousOutputs && {
				ambiguousOutputs: aliasAuthority.ambiguousOutputs,
			}),
			outputs: new Map(
				[...aliasAuthority.outputs].map(([key, output]) => [
					queryLocal(key),
					{
						...output,
						outputKey: queryLocal(output.outputKey),
						logicalKey: output.logicalKey,
					},
				]),
			),
		});
	}
	for (const [logicalTable, emittedAlias] of ctx.aliases ?? []) {
		if (emittedAlias === qualifier) {
			const relationTarget = ctx.model
				?.getRelationsFrom(ctx.rootTable)
				.find((relation) => relation.name === logicalTable)?.target;
			return relationBinding({
				qualifier: identifier,
				kind: 'declared-table',
				logicalTable: relationTarget ?? logicalTable,
			});
		}
	}
	return undefined;
}

/** Build a qualified expression reference after resolving its relation binding. */
export function expressionQualifiedColumnRef(
	column: string,
	qualifier: string,
	ctx: ExpressionCompilerContext,
): Node {
	const binding = expressionRelationBinding(qualifier, ctx);
	return expressionColumnRef(column, ctx, binding);
}

/**
 * Compile a field the user wrote as `qualifier.column` (window arguments,
 * `ref()`, `aggOrderBy()`). A qualifier naming a scope binding, or the root's
 * logical table, resolves as {@link expressionQualifiedColumnRef} does; a table
 * name bound by more than one range of the scope is refused rather than bound to
 * whichever range was registered first.
 */
export function expressionUserQualifiedColumnRef(
	column: string,
	qualifier: string,
	ctx: ExpressionCompilerContext,
): Node {
	assertQualifierNotAmbiguous(qualifier, ctx);
	return expressionQualifiedColumnRef(column, qualifier, ctx);
}

/**
 * Refuse a table name bound by more than one range of the scope, unless it is
 * itself a range's name or the root's logical table.
 */
function assertQualifierNotAmbiguous(
	qualifier: string,
	ctx: ExpressionCompilerContext,
): void {
	if (
		relationBindingFor(ctx.scope, queryLocal(qualifier)) !== undefined ||
		qualifier === ctx.rootTable
	)
		return;
	const sameTable = [...(ctx.scope?.bindings.values() ?? [])].filter(
		(binding) =>
			binding.kind === 'declared-table' && binding.logicalTable === qualifier,
	);
	if (sameTable.length > 1) {
		const aliases = sameTable
			.map((binding) => `'${identifierText(binding.qualifier)}'`)
			.sort()
			.join(', ');
		throw new Error(
			`Qualifier '${qualifier}' is ambiguous between ${aliases}.`,
		);
	}
}

/**
 * Build a whole-row reference from a relation binding.
 *
 * PostgreSQL's ParadeDB `relation @@@ query` form is not a column reference:
 * its sole identifier is the relation/range-variable qualifier.  In
 * particular, a root `documents` binding must not be addressed as the
 * declared column `documents.documents`.
 */
export function expressionWholeRowRef(
	qualifier: string,
	ctx: ExpressionCompilerContext,
	/** Written `qualifier.*`: it must name a range the query reads. */
	explicitStar = false,
): Node {
	// A range is addressed as `qualifier.*`, never by its bare name, which
	// PostgreSQL would bind to a same-named column first (#1145). A name that
	// is no range stays the bare reference the caller wrote.
	assertQualifierNotAmbiguous(qualifier, ctx);
	const resolved = resolvedExpressionRelationBinding(qualifier, ctx);
	// A visible source the query does not read (an unread CTE) is no range.
	const binding =
		resolved !== undefined &&
		ctx.queryRanges !== undefined &&
		!ctx.queryRanges.some(
			(range) =>
				identifierText(range.qualifier) === identifierText(resolved.qualifier),
		)
			? undefined
			: resolved;
	// A range of an enclosing query, read by a correlated body, is a range too.
	const enclosing =
		binding === undefined
			? (ctx.enclosingRanges ?? [])
					.flat()
					.find(
						(range) =>
							identifierText(range.qualifier) ===
								identifierText(queryLocal(qualifier)) ||
							(range.kind === 'declared-table' &&
								range.logicalTable === qualifier),
					)
			: undefined;
	if (enclosing !== undefined) return sqlColumnRefStar(enclosing.qualifier);
	if (binding === undefined && explicitStar)
		throw new Error(`Qualifier '${qualifier}' is not visible in this query.`);
	return binding === undefined
		? sqlColumnRef(queryLocal(qualifier))
		: sqlColumnRefStar(binding.qualifier);
}

/** Build a qualified expression star from the current relation binding. */
export function expressionColumnRefStar(
	ctx: ExpressionCompilerContext,
	binding: RelationBinding = currentExpressionBinding(ctx),
): Node {
	return sqlColumnRefStar(binding.qualifier);
}

// ============================================================================
// Compiler State (mutable, maintains compilation state)
// ============================================================================

/**
 * Mutable state maintained during compilation.
 */
export interface CompilerState {
	/** The statement resolves some parameter types in PostgreSQL at Parse. */
	requiresUnnamedExecution?: true;
	/** Addressed metadata shared across contexts for this compilation. */
	addressedColumns?: Map<
		string,
		Map<string, import('@dbsp/types').ColumnIR | undefined>
	>;
	/** Collected parameters in order */
	parameters: unknown[];
	/** Current parameter index (1-based for PostgreSQL) */
	paramIndex: number;
	/** Registered CTEs for the query */
	ctes: Map<string, Node>;
	/** Table aliases in use */
	aliases: Map<string, string>;
	/** JOIN clauses accumulated */
	joins: Node[];
}

/**
 * Creates a fresh compiler state.
 */
export function createCompilerState(): CompilerState {
	return {
		parameters: [],
		paramIndex: 0,
		ctes: new Map(),
		aliases: new Map(),
		joins: [],
	};
}

// ============================================================================
// Decision Types (from PlanReport)
// ============================================================================

/**
 * Base decision interface matching core's PlanDecision structure.
 */
export interface Decision {
	readonly resolvedInclude?: import('@dbsp/types').ResolvedIncludeNode;
	readonly type: string;
	readonly table?: string;
	readonly column?: string;
	readonly alias?: string;
	readonly operator?: string;
	readonly value?: unknown;
	readonly paramIndex?: number;
	readonly dataType?: string;
	readonly direction?: 'ASC' | 'DESC';
	readonly nulls?: 'FIRST' | 'LAST';
	readonly joinType?: 'inner' | 'left';
	readonly sourceColumn?: ColumnListInput;
	readonly targetColumn?: ColumnListInput;
	readonly targetTable?: string;
	readonly function?: string;
	/** Apply DISTINCT to a SELECT-list aggregate (e.g. COUNT(DISTINCT col)). */
	readonly distinct?: boolean;
	readonly args?: readonly unknown[];
	readonly conditions?: readonly Decision[];
	readonly columns?: readonly string[];
	/** An include explicitly selected zero fields, distinct from legacy empty columns. */
	readonly emptyProjection?: boolean;
	readonly payloadColumnRequests?: readonly {
		readonly col: string;
		readonly alias?: string | undefined;
	}[];
	/** Original include select form, retained for strategy validation. */
	readonly includeSelectForm?: string;
	readonly values?: readonly unknown[];
	readonly set?: readonly { column: string; value: unknown }[];
	readonly limit?: number | ParamIntent | { paramIndex: number };
	readonly offset?: number | ParamIntent | { paramIndex: number };
	// Include-specific
	readonly strategy?: IncludeHandlerStrategy;
	readonly relation?: string;
	readonly relationName?: string;
	readonly relationPath?: string;
	readonly hydrationPrefix?: string;
	readonly include?: readonly Decision[];
	// Relation metadata (for json_agg nesting)
	readonly relationType?: 'belongsTo' | 'hasMany' | 'hasOne';
	readonly foreignKey?: ColumnListInput;
	readonly parentKey?: ColumnListInput;
	readonly includeOrderBy?: readonly import('@dbsp/types').IncludeOrderByIntent[];
	readonly orderByFallback?: boolean;
	readonly children?: readonly Decision[];
	// Window function specific
	readonly partition?: readonly string[];
	readonly orderBy?:
		| readonly { column: string; direction?: 'ASC' | 'DESC' }[]
		| readonly JsonAggOrderByEntry[];
	readonly frame?: string;
	// Recursive specific
	readonly recursiveInclude?: import('@dbsp/types').IncludeRecursiveOptions;
	readonly maxDepth?: number;
	readonly pathColumn?: string;
	readonly cycleDetection?: boolean;
	// Subquery specific
	readonly selectColumn?: string;
	readonly aggregate?: string;
	/**
	 * Apply DISTINCT to a scalar subquery's aggregate (e.g. AVG(DISTINCT price)).
	 * Deliberately NOT named `distinct`, which would read as the subquery's own
	 * query-level DISTINCT modifier. This field is scoped to the aggregate
	 * projection only.
	 */
	readonly aggregateDistinct?: boolean;
	// Pseudo-column specific
	readonly traversal?: string;
	readonly traversals?: readonly {
		traversal: string;
		targetColumn?: string;
	}[];
	readonly isRecursive?: boolean;
	readonly fkColumn?: string;
	readonly pkColumn?: string;
	// Relation expansion specific
	readonly expandRelation?: string;
	readonly relationColumns?: readonly string[];
	// User-supplied aliases for specific relation columns (col -> alias).
	// Populated when selectRelationColumn decisions carry an `alias` field.
	readonly columnAliases?: Readonly<Record<string, string>>;
	readonly defaultRelationColumnLabels?: Readonly<Record<string, boolean>>;
	readonly payloadShape?: import('@dbsp/types').IncludePayloadShape;
	// JSON-specific
	readonly jsonPath?: readonly unknown[];
	readonly jsonMode?: 'json' | 'text';
	// Pre-compiled FILTER (WHERE ...) node for aggregate expressions (set by compiler)
	readonly filterWhere?: import('@pgsql/types').Node;
	// Custom expression intent for selectCustomExpression, WHERE expression, and ORDER BY expression
	// Also carries QueryIntent for existsSubquery/notExistsSubquery (operator discriminates the kind).
	readonly expressionIntent?: unknown;
	// LIKE escape character
	readonly escape?: string;
}

// ============================================================================
// Handler Interfaces
// ============================================================================

/**
 * Handler for SELECT expressions.
 * Transforms expression decisions into PostgreSQL AST nodes.
 */
export interface ExpressionHandler {
	/** Expression type(s) this handler supports */
	readonly types: readonly string[];
	/**
	 * Safe to use when a function name comes from NQL text.
	 *
	 * Raw/escape-hatch handlers must not set this. NQL-origin function names use
	 * this opt-in surface only, then fall back to generic FuncCall emission.
	 */
	readonly nqlSafe?: boolean;

	/**
	 * Compile an expression to AST.
	 * @param decision The expression decision
	 * @param ctx Immutable compiler context
	 * @param state Mutable compiler state
	 * @returns PostgreSQL AST node for the expression
	 */
	compile(
		decision: Decision,
		ctx: ExpressionCompilerContext,
		state: CompilerState,
	): Node;
}

/**
 * Handler for include/relation strategies.
 * Transforms include decisions into PostgreSQL constructs (JOIN, LATERAL, json_agg, CTE).
 */
export interface IncludeHandler {
	/** Strategy this handler implements */
	readonly strategy: IncludeHandlerStrategy;

	/**
	 * Compile an include to AST.
	 * @param decision The include decision
	 * @param ctx Immutable compiler context
	 * @param state Mutable compiler state
	 * @returns Object with modifications to apply
	 */
	compile(
		decision: Decision,
		ctx: CompilerContext,
		state: CompilerState,
	): IncludeResult;
}

/**
 * Result of include compilation.
 */
export interface IncludeResult {
	/** Additional target list items (SELECT columns) */
	targets?: Node[];
	/** JOIN to add to FROM clause */
	join?: Node;
	/** Additional JOINs for cascaded includes (e.g., flat deep nesting) */
	additionalJoins?: Node[];
	/** CTE to add to WITH clause */
	cte?: Node;
	/** Subquery for LATERAL */
	lateral?: Node;
}

// ============================================================================
// Operator Constants
// ============================================================================

/**
 * Standard comparison operators.
 */
export const COMPARISON_OPERATORS = {
	EQ: '=',
	NEQ: '!=',
	IS_DISTINCT_FROM: 'isDistinctFrom',
	LT: '<',
	LTE: '<=',
	GT: '>',
	GTE: '>=',
	// Aliases
	eq: '=',
	ne: '!=',
	isDistinctFrom: 'isDistinctFrom',
	lt: '<',
	lte: '<=',
	gt: '>',
	gte: '>=',
} as const;

/**
 * Pattern matching operators.
 */
export const PATTERN_OPERATORS = {
	LIKE: 'like',
	ILIKE: 'ilike',
	NOT_LIKE: 'notLike',
	NOT_ILIKE: 'notIlike',
} as const;

/**
 * Null check operators.
 */
export const NULL_OPERATORS = {
	IS_NULL: 'isNull',
	IS_NOT_NULL: 'isNotNull',
} as const;

/**
 * Collection operators.
 */
export const COLLECTION_OPERATORS = {
	IN: 'in',
	NOT_IN: 'notIn',
	ANY: 'any',
} as const;

/**
 * Logical operators.
 */
export const LOGICAL_OPERATORS = {
	AND: 'and',
	OR: 'or',
	NOT: 'not',
} as const;

/**
 * All supported operators.
 */
export const ALL_OPERATORS = {
	...COMPARISON_OPERATORS,
	...PATTERN_OPERATORS,
	...NULL_OPERATORS,
	...COLLECTION_OPERATORS,
	...LOGICAL_OPERATORS,
} as const;

// ============================================================================
// Helper Types (eliminates unsafe `as {}` casts)
// ============================================================================

/**
 * SQL expression object returned by SqlDefault utility.
 */
export interface SqlExpression {
	readonly sql: string;
}

/**
 * Range value for BETWEEN operations or range types.
 */
export interface RangeValue {
	readonly lower?: unknown;
	readonly upper?: unknown;
}

/**
 * Parameter reference with pre-assigned index.
 */
export interface ParamRef {
	readonly paramIndex: number;
	readonly value?: unknown;
}

/**
 * Window specification for window functions.
 */
export interface WindowOver {
	readonly partitionBy?: readonly string[];
	readonly orderBy?: readonly { field: string; direction?: 'asc' | 'desc' }[];
}

/**
 * PostgreSQL AST ResTarget node shape.
 */
export interface ResTargetNode {
	readonly ResTarget?: {
		readonly val: Node;
		readonly name?: string;
	};
}

/**
 * PostgreSQL AST SelectStmt node shape.
 */
export interface SelectStmtNode {
	readonly SelectStmt?: Record<string, unknown>;
}

/**
 * PostgreSQL AST JoinExpr node shape.
 */
export interface JoinExprNode {
	readonly JoinExpr?: Record<string, unknown>;
}

/**
 * PostgreSQL AST InsertStmt node shape.
 */
export interface InsertStmtNode {
	readonly InsertStmt: Record<string, unknown>;
}

// ============================================================================
// Type Guards
// ============================================================================

/**
 * Type guard for SqlExpression.
 */
export function isSqlExpression(value: unknown): value is SqlExpression {
	return (
		typeof value === 'object' &&
		value !== null &&
		'sql' in value &&
		typeof (value as Record<string, unknown>).sql === 'string'
	);
}

/**
 * Type guard for ParamRef.
 */
export function isParamRef(value: unknown): value is ParamRef {
	return (
		typeof value === 'object' &&
		value !== null &&
		'paramIndex' in value &&
		typeof (value as Record<string, unknown>).paramIndex === 'number'
	);
}

/** Compiles core's nested select of a scalar subquery body inside its enclosing context. */
export type NestedSelectCompiler = (
	select: import('@dbsp/types').ResolvedNestedSelect,
	parent: CompilerContext,
) => { ast: Node; parameters: readonly unknown[] };
