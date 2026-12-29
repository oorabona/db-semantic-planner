/**
 * @module planner
 * Planner type definitions - PlanReport, PlanDecision, PlanWarning, etc.
 *
 * Runtime functions (plan(), planRecursive(), etc.) remain in @dbsp/core.
 */

import type { ColumnListInput } from './column-list.js';
import type { DialectCapabilities } from './dialects.js';
import type { QueryIntent, RecursiveIntent } from './intent-ast.js';
import type { IncludeStrategy, RelationType } from './model-ir.js';
import type { NestedOutputReadHandling } from './output-provenance.js';

// ============================================================================
// Decision Types
// ============================================================================

/**
 * Aggregate ORDER BY key for deterministic json_agg include arrays.
 * Core keeps this dialect-neutral: entries are column names only. When
 * `ResolvedIncludeNode.ordering.usesFallback` is true, adapters decide how to
 * realize the PK-less deterministic fallback for their dialect.
 */
export type JsonAggOrderByEntry = string;

/**
 * Decision types made by the planner
 */
export type DecisionType =
	| 'filter-strategy'
	| 'join-type'
	| 'include-strategy'
	/** Not produced: no relation is lifted into a CTE. */
	| 'cte-extraction'
	| 'ambiguity'
	| 'recursive-cte'
	| 'bidirectional-edges';

// ============================================================================
// Plan Decision
// ============================================================================

export interface PlanDecision {
	/** Unique identifier for the decision */
	readonly id: string;

	/** Type of decision */
	readonly type: DecisionType;

	/** Context: what triggered this decision */
	readonly context: {
		/** Source table in the decision */
		readonly sourceTable?: string;
		/** Target table or relation name */
		readonly target?: string;
		/** Relation name if applicable */
		readonly relation?: string;
		/** Relation type (belongsTo, hasMany, hasOne, belongsToMany) */
		readonly relationType?: RelationType;
		/** Intent path (e.g., "where.exists.posts") */
		readonly intentPath?: string;
		/** Full relation path for multi-hop (SPEC-002), e.g., "author.company" */
		readonly relationPath?: string;
		/** User-provided include alias (e.g., 'author' from .include('author')) */
		readonly includeAlias?: string;
		/** The requested include strategy preserved by an equivalent adapter choice. */
		readonly includeEquivalentTo?: Exclude<IncludeStrategy, 'auto'>;
		/** Foreign key column(s) for include-strategy (Phase 3) */
		readonly foreignKey?: string | readonly string[];
		/** Parent/source key override for include-strategy correlation */
		readonly parentKey?: ColumnListInput;
		/**
		 * Stable target order key for json_agg arrays and lateral includes.
		 * Uses the primary key, authored fields proven to give a unique order without a PK,
		 * or all target columns for the unordered no-PK deterministic fallback.
		 */
		readonly targetOrderKey?: readonly JsonAggOrderByEntry[];
		/** Authored include ordering, preserved separately from the fallback key. */
		readonly includeOrderBy?: readonly import('./intent/include-intent.js').IncludeOrderByIntent[];
		/** True when the target order key is the no-PK deterministic fallback. */
		readonly orderByFallback?: boolean;
		/** Whether the relation is self-referential (source === target) */
		readonly recursiveInclude?: import('./intent/include-intent.js').IncludeRecursiveOptions;
		readonly isSelfRef?: boolean;
		readonly nodeId?: string;
	};

	/** The choice made */
	readonly choice: string;

	/**
	 * Join type for include-strategy decisions using the 'join' strategy.
	 * Set when the user explicitly requests 'inner' or 'left' via IncludeIntent.join.
	 * When absent, the join handler defaults to LEFT JOIN.
	 */
	readonly joinType?: 'inner' | 'left';

	/** Human-readable reasoning */
	readonly reasoning: string;

	/** Other options that were available */
	readonly alternatives: readonly string[];
}

// ============================================================================
// Plan Warning
// ============================================================================

export type PlanWarningCode =
	| 'POTENTIAL_ROW_EXPLOSION'
	| 'CIRCULAR_INCLUDE'
	| 'MISSING_INDEX_HINT'
	| 'DEEP_NESTING'
	| 'INVALID_RECURSIVE_INCLUDE'
	| 'RAW_SQL_USAGE';

export interface PlanWarning {
	/** Warning code for programmatic handling */
	readonly code: PlanWarningCode;

	/** Human-readable message */
	readonly message: string;

	/** Suggested action to resolve */
	readonly suggestion?: string;

	/** Related decision ID if applicable */
	readonly relatedDecision?: string;
}

// ============================================================================
// CTE Definition
// ============================================================================

export interface CTEDefinition {
	/** Name in the report; the statement names its CTEs itself */
	readonly name: string;

	/** Purpose of this CTE */
	readonly purpose: string;

	/** Which query parts reference this CTE */
	readonly referencedBy: readonly string[];

	/** The intent fragment this CTE represents */
	readonly sourceIntent: string;

	/**
	 * CLI-012c: Whether this CTE should use WITH RECURSIVE.
	 * Set when include.recursive is specified and relation is self-referential.
	 */
	readonly recursive?: boolean;
}

// ============================================================================
// Plan Report
// ============================================================================

/** Adapter-resolved public payload contract, shared by SQL and hydration. */
export interface IncludePayloadShape {
	readonly path: string;
	readonly publicKey: string;
	readonly strategy: 'json_agg' | 'lateral' | 'join' | 'cte';
	/** Requested public shape, independent of the physical strategy. */
	readonly outputMode: 'nested' | 'flat';
	readonly table: string;
	readonly isToOne: boolean;
	readonly outputLabel: string;
	/** The adapter returns the values already read: hydration only places them. */
	readonly valuesRead?: true;
	/** Private null-extension witness; never a public payload key. */
	readonly presence?: {
		readonly outputLabel: string;
		readonly physicalName?: string;
	};
	readonly columns: readonly {
		readonly logicalName: string;
		readonly physicalName: string;
		readonly publicKey: string;
		readonly outputLabel: string;
		readonly readHandling?: NestedOutputReadHandling;
		/** Adapter-owned: the value travels with its database type, read this way. */
		readonly typedCell?: Readonly<Record<string, unknown>>;
	}[];
	readonly privateFields?: readonly {
		readonly role: 'node' | 'parent' | 'depth';
		readonly jsonKey: string;
		readonly physicalName: string;
	}[];
	readonly recursive?: {
		readonly direction: 'ancestors' | 'descendants';
		readonly flat: boolean;
		readonly omitSelf: boolean;
		readonly includeDepth: boolean;
	};
	readonly children: readonly IncludePayloadShape[];
}

export interface PlanReport {
	/** Normative SELECT execution (root, explicit joins and includes) planned by this loaded copy of dbsp (plan(), the ORM or NQL). */
	readonly execution?: import('./resolved-includes.js').SelectExecution;
	/** Adapter-owned payload descriptors indexed by resolved include identity. */
	readonly includePayloadsByNodeId?: Readonly<
		Record<string, IncludePayloadShape>
	>;
	/** Required at hydration time for json_agg, join and lateral include decisions. */
	readonly includePayloads?: readonly IncludePayloadShape[];
	/** Root table for the query */
	readonly rootTable: string;

	/** All decisions made during planning */
	readonly decisions: readonly PlanDecision[];

	/** Warnings about the plan */
	readonly warnings: readonly PlanWarning[];

	/** One entry for each self-referential relation that recursive includes read */
	readonly ctes: readonly CTEDefinition[];

	/** Original intent (for reference) */
	readonly intent: QueryIntent;

	/**
	 * The intent the adapter compiles: the optimized WHERE when the planner rewrote it
	 * (e.g. IN-subquery → EXISTS), and a distinct copy of each condition object that
	 * occurs more than once outside `where`, so each occurrence compiles on its own.
	 * Falls back to `intent` when absent (neither applied).
	 * `intent` always stays the original submitted intent — never mutated by the planner.
	 */
	readonly executableIntent?: QueryIntent;

	/** Planning metadata */
	readonly metadata: {
		/** Planning duration in ms */
		readonly planningTimeMs: number;
		/** Number of relations traversed */
		readonly relationsAnalyzed: number;
		/** Whether the plan is ambiguous */
		readonly isAmbiguous: boolean;
		/** Ambiguous relation options (if isAmbiguous) */
		readonly ambiguousOptions?: readonly string[];
	};
}

// ============================================================================
// Plan Options
// ============================================================================

export interface PlanOptions {
	/** Per-table read predicates supplied by the issuing ORM. */
	defaultFilters?: Readonly<
		Record<string, import('./intent-ast.js').WhereIntent>
	>;
	/** Emitted root names reserved by the issuing adapter before WHERE range allocation. */
	whereReservedNames?: readonly string[];
	/**
	 * Force a specific join type (overrides auto-detection)
	 */
	forceJoinType?: 'left' | 'inner';

	/**
	 * Changes neither the plan nor the SQL: a relation that several conditions read is
	 * not lifted into a CTE. Like every plan option, it bypasses the compile cache.
	 * @deprecated Remove it.
	 */
	enableCTEs?: boolean;

	/**
	 * Changes neither the plan nor the SQL: a relation that several conditions read is
	 * not lifted into a CTE. Like every plan option, it bypasses the compile cache.
	 * @deprecated Remove it.
	 */
	cteThreshold?: number;

	/**
	 * Maximum include depth before warning
	 * @default 5
	 */
	maxIncludeDepth?: number;

	/**
	 * Default include strategy for relations when set to 'auto'.
	 * - 'join': Use JOIN (single query, database optimizes) - RECOMMENDED for to-one
	 * - 'cte': refused when it is the strategy selected for a non-recursive
	 *   include (an explicit join or a relation hint is selected before this
	 *   default); an include node whose own strategy is 'flat' does not apply
	 *   it (NQL `| flat` marks every node), and recursive includes use 'cte'
	 *   regardless
	 * - 'lateral': Use LATERAL JOIN (PostgreSQL) / CROSS APPLY (MSSQL); a nested
	 *   to-many include repeats the root row (#1987)
	 * - 'json_agg': Use JSON aggregation (PostgreSQL/MySQL/DuckDB)
	 * - 'auto': Smart selection based on relation type + dialect capabilities
	 * Applies only to non-recursive includes. Recursive includes always use 'cte',
	 * regardless of this default; their relation hint must be 'auto' or 'cte'.
	 * @default 'auto'
	 */
	defaultIncludeStrategy?: IncludeStrategy;

	/**
	 * Dialect capabilities for smart strategy selection.
	 * When provided, 'auto' strategy uses dialect-aware selection.
	 * When absent, 'auto' falls back to 'join'.
	 */
	dialectCapabilities?: DialectCapabilities;
}

// ============================================================================
// Recursive Plan Types
// ============================================================================

export interface RecursivePlanReport
	extends Omit<PlanReport, 'intent' | 'metadata'> {
	readonly intent: RecursiveIntent;
	/**
	 * Conditions core resolved for the walk. `start` is the resolved
	 * `intent.start.where`, present whenever the intent has one, with or without
	 * default filters; the adapter compiles it instead of `intent.start.where`, so
	 * a report whose intent changes must be planned again. `anchor` and `step` are
	 * the default filters of the anchor and recursive scans.
	 */
	readonly recursiveFilters?: {
		readonly start?: import('./resolved-conditions.js').ResolvedCondition;
		readonly anchor?: import('./resolved-conditions.js').ResolvedCondition;
		readonly step?: import('./resolved-conditions.js').ResolvedCondition;
	};
	readonly metadata: PlanReport['metadata'] & {
		readonly isRecursive: true;
		readonly traversalKind: 'adjacency' | 'edge-table' | 'custom';
		readonly usesBidirectional: boolean;
		readonly dedupeStrategy: 'none' | 'final';
	};
}

export interface RecursivePlanOptions {
	readonly defaultFilters?: PlanOptions['defaultFilters'];
	/** Force bidirectional edge handling strategy */
	readonly forceBidirectionalStrategy?: 'union' | 'union-all';
}

// ============================================================================
// Resolved Strategy
// ============================================================================

/** Include strategy after 'auto' has been resolved to a concrete strategy */
export type ResolvedIncludeStrategy = Exclude<IncludeStrategy, 'auto'>;
