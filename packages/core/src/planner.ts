import { NotYetSupportedError, RangeAllocator } from '@dbsp/types';
import { inheritValueMarks, tableNameTakenMessage } from '@dbsp/types/internal';
import { copyDefaultFilters, getDefaultFilter } from './default-filter-map.js';
import {
	CALLBACK_SCOPE,
	QUANTIFIER_SCOPE,
	REWRITTEN_SUBQUERY,
} from './dx/symbols.js';
import { recursivePredicateDecisions } from './recursive-predicates.js';
import type { RelationRanges } from './relation-ranges.js';
import {
	type OriginFrame,
	resolveConditionContext,
	resolveScanDefaultFilter,
	type UnreadableRange,
} from './resolved-conditions.js';
import {
	observeIncludeDecisions,
	resolveReportIncludes,
} from './resolved-includes.js';
/**
 * @module planner
 * Semantic Planner - Decision engine for query planning.
 * Transforms QueryIntent + ModelIR into PlanReport with strategic decisions.
 *
 * Type definitions live in @dbsp/types. This module re-exports them
 * and provides runtime functions.
 */

import type {
	CompilingAdapter,
	CTEDefinition,
	DecisionType,
	DialectCapabilities,
	IncludeStrategyDecision,
	IncludeStrategyRequest,
	PlanDecision,
	PlanOptions,
	PlanReport,
	PlanWarning,
	RecursivePlanOptions,
	RecursivePlanReport,
	ResolvedIncludeStrategy,
	ResolvedNestedSelect,
	ResolvedRange,
} from '@dbsp/types';
import { resolveJsonAggOrderKey, toColumnList } from '@dbsp/types';
import {
	belongsToManyTraversalRefusal,
	dropsJoinIncludeData,
	findDeclaredRelation,
	isUniqueOrder,
	markPlannedReport,
	resolveDeclaredRelationKeys,
} from '@dbsp/types/internal';
import { InvalidOperationError, unknownRelationError } from './dx/errors.js';
import { validateLimit } from './dx/limit-validation.js';
import {
	getNodeIdAlias,
	type IncludeIntent,
	isRawExpression,
	type QueryIntent,
	type RecursiveIntent,
	type WhereAndIntent,
	type WhereInIntent,
	type WhereIntent,
	type WhereNotIntent,
	type WhereOrIntent,
} from './intent-ast.js';
import type { ModelIR, RelationIR } from './model-ir.js';

// Re-export all planner types from @dbsp/types for backward compatibility
export type {
	CTEDefinition,
	DecisionType,
	PlanDecision,
	PlanOptions,
	PlanReport,
	PlanWarning,
	RecursivePlanOptions,
	RecursivePlanReport,
	ResolvedIncludeStrategy,
} from '@dbsp/types';

import { getRelationalReadPolicy } from './relational-read-plans.js';

// ============================================================================
// Warning Types
// ============================================================================

/**
 * Warning codes for planning issues
 */

/**
 * A warning about the query plan
 */

// ============================================================================
// Plan Report
// ============================================================================

/**
 * Complete plan report
 */

// ============================================================================
// Plan Options
// ============================================================================

/**
 * Planning options for customization
 */

// ============================================================================
// Errors
// ============================================================================

/**
 * Error thrown when recursive CTE base/recursive cases have incompatible shapes.
 * Per RFC-001: columns must match in count, order, and be type-compatible.
 */
export class RecursiveShapeMismatchError extends Error {
	readonly cteName: string;
	readonly baseColumns: readonly string[];
	readonly recursiveColumns: readonly string[];
	readonly mismatchDetails: string;

	constructor(
		cteName: string,
		baseColumns: readonly string[],
		recursiveColumns: readonly string[],
		mismatchDetails: string,
	) {
		super(
			`Recursive CTE "${cteName}" shape mismatch: ${mismatchDetails}. ` +
				`Base columns: [${baseColumns.join(', ')}], ` +
				`Recursive columns: [${recursiveColumns.join(', ')}]`,
		);
		this.name = 'RecursiveShapeMismatchError';
		this.cteName = cteName;
		this.baseColumns = baseColumns;
		this.recursiveColumns = recursiveColumns;
		this.mismatchDetails = mismatchDetails;
	}
}

// ============================================================================
// Recursive CTE Shape Validation Helpers
// ============================================================================

/**
 * Computes expected base case columns from RecursiveIntent.
 * Order: [node_id_alias, ...select_fields, depth (if track.depth), path (if track.path)]
 */
function computeBaseColumns(intent: RecursiveIntent): readonly string[] {
	const columns: string[] = [];

	// node_id is always first
	columns.push(getNodeIdAlias(intent.start.nodeIdExpr));

	// select fields (if specified)
	if (intent.start.select) {
		columns.push(...intent.start.select);
	}

	// tracked columns
	if (intent.track?.depth) {
		columns.push('depth');
	}
	if (intent.track?.path) {
		columns.push('path');
	}

	return Object.freeze(columns);
}

/**
 * Computes expected recursive step columns from RecursiveIntent.
 * Must match base columns in count and order.
 */
function computeRecursiveColumns(intent: RecursiveIntent): readonly string[] {
	const columns: string[] = [];

	// node_id is always first (from traversal)
	columns.push(getNodeIdAlias(intent.start.nodeIdExpr));

	// select fields must match base
	if (intent.start.select) {
		columns.push(...intent.start.select);
	}

	// tracked columns with expressions
	if (intent.track?.depth) {
		columns.push('depth'); // Will be `prev.depth + 1`
	}
	if (intent.track?.path) {
		columns.push('path'); // Will be `prev.path || id`
	}

	return Object.freeze(columns);
}

/**
 * Validates that base and recursive columns are shape-compatible.
 * Throws RecursiveShapeMismatchError if validation fails.
 */
export function validateRecursiveShape(intent: RecursiveIntent): void {
	const baseColumns = computeBaseColumns(intent);
	const recursiveColumns = computeRecursiveColumns(intent);

	// Check column count
	if (baseColumns.length !== recursiveColumns.length) {
		throw new RecursiveShapeMismatchError(
			intent.cteName,
			baseColumns,
			recursiveColumns,
			`column count mismatch: base has ${baseColumns.length}, recursive has ${recursiveColumns.length}`,
		);
	}

	// Check column order (names must match at each position)
	for (let i = 0; i < baseColumns.length; i++) {
		if (baseColumns[i] !== recursiveColumns[i]) {
			throw new RecursiveShapeMismatchError(
				intent.cteName,
				baseColumns,
				recursiveColumns,
				`column ${i} name mismatch: base has "${baseColumns[i]}", recursive has "${recursiveColumns[i]}"`,
			);
		}
	}
}

// ============================================================================
// Planner State (Internal)
// ============================================================================

/** Every option that the planner reads, with its default. */
type ResolvedPlanOptions = Required<
	Omit<PlanOptions, 'enableCTEs' | 'cteThreshold'>
>;

interface PlannerState {
	decisions: PlanDecision[];
	warnings: PlanWarning[];
	ctes: CTEDefinition[];
	relationsAnalyzed: number;
	decisionCounters: Record<DecisionType, number>;
	visitedIncludes: Set<string>; // For circular detection
	readonly includesAs?: PlanScope['includesAs'];
	readonly resolveIncludeStrategy?: PlanScope['resolveIncludeStrategy'];
	readonly dialectCapabilitiesOverride?: DialectCapabilities | undefined;
	readonly joinDropsData?: boolean;
	readonly includeLimits?: WeakMap<IncludeIntent, boolean>;
}

// ============================================================================
// Planner Implementation
// ============================================================================

/**
 * Create a query plan from an intent and model
 */
export function plan(
	intent: QueryIntent,
	model: ModelIR,
	options: PlanOptions = {},
): PlanReport {
	return planInScope(intent, model, options, {});
}

/** Where a query is planned: the local sources it can see, and for a nested body its enclosing query. */
export interface PlanScope {
	/** Whether a FROM name is a query-local source (an NQL binding or a CTE), which wins over a model table. */
	readonly classifySource?:
		| ((name: string) => ResolvedRange['source'])
		| undefined;
	/** The one strategy that the caller compiles nested includes with, whatever a hint or a default asks for. */
	readonly includesAs?: 'json_agg';
	/** The compiler that will emit ordinary includes in this scope. */
	readonly resolveIncludeStrategy?: CompilingAdapter['resolveIncludeStrategy'];
	/** The author's capability override for that compiler's policy. */
	readonly dialectCapabilitiesOverride?: DialectCapabilities | undefined;
	/** A scalar subquery body: ranges are allocated by the enclosing query's allocator. */
	readonly nested?: {
		readonly allocator: RangeAllocator;
		readonly enclosing: readonly (readonly ResolvedRange[])[];
		/** The names written for ranges of each enclosing scope (an include key), aligned with `enclosing`. */
		readonly qualifiers: readonly ReadonlyMap<string, ResolvedRange>[];
		/** The ranges that relations join in each enclosing scope, aligned with `enclosing`. */
		readonly relations: readonly (RelationRanges | undefined)[];
		readonly entryDepth: number;
		/** The enclosing position of the body, for refs resolved from their origin (#1014). */
		readonly origin?: OriginFrame;
		/** An enclosing range whose row cannot be read (an INSERT values() target). */
		readonly unreadableRange?: UnreadableRange;
	};
}

/**
 * The warning sinks of the queries being planned, innermost last. A body's
 * report hands its warnings (its own, then its bodies') to the query that
 * encloses it, in the order the resolver plans the bodies: WHERE, then SELECT,
 * ORDER BY and HAVING, each in authored order.
 */
const bodyWarningSinks: PlanWarning[][] = [];

/**
 * Plan a scalar subquery body with the root planner, inside its enclosing
 * query: one allocator, the enclosing ranges in scope.
 */
export function planNestedSelect(
	intent: QueryIntent,
	model: ModelIR,
	defaultFilters: PlanOptions['defaultFilters'],
	scope: PlanScope & { readonly nested: NonNullable<PlanScope['nested']> },
): ResolvedNestedSelect {
	const report = planInScope(
		intent,
		model,
		defaultFilters ? { defaultFilters } : {},
		scope,
	);
	bodyWarningSinks.at(-1)?.push(...report.warnings);
	if (!report.execution)
		throw new Error('Internal error: a planned body has no execution.');
	return {
		execution: report.execution,
		intent: report.executableIntent ?? report.intent,
		decisions: report.decisions,
		enclosing: scope.nested.enclosing,
		enclosingPaths: scope.nested.enclosing.map((ranges, index) =>
			ranges.map((range) => scope.nested.relations?.[index]?.includedAs(range)),
		),
	};
}

/** plan() with the local sources visible to the query and, for a body, its enclosing query. */
export function planInScope(
	intent: QueryIntent,
	model: ModelIR,
	options: PlanOptions,
	scope: PlanScope,
): PlanReport {
	const startTime = performance.now();

	const state: PlannerState = {
		decisions: [],
		warnings: [],
		ctes: [],
		relationsAnalyzed: 0,
		decisionCounters: {
			'filter-strategy': 0,
			'join-type': 0,
			'include-strategy': 0,
			'cte-extraction': 0,
			ambiguity: 0,
			'recursive-cte': 0,
			'bidirectional-edges': 0,
		},
		visitedIncludes: new Set(),
		...(scope.includesAs && { includesAs: scope.includesAs }),
		resolveIncludeStrategy: scope.resolveIncludeStrategy,
		dialectCapabilitiesOverride: scope.dialectCapabilitiesOverride,
		...(intent.include?.length && {
			joinDropsData: dropsJoinIncludeData(intent),
			includeLimits: new WeakMap<IncludeIntent, boolean>(),
		}),
	};

	const opts: ResolvedPlanOptions = {
		whereReservedNames: options.whereReservedNames ?? [],
		defaultFilters: copyDefaultFilters(
			options.defaultFilters ?? Object.create(null),
		),
		forceJoinType: options.forceJoinType as 'left' | 'inner',
		maxIncludeDepth: options.maxIncludeDepth ?? 5,
		defaultIncludeStrategy: options.defaultIncludeStrategy ?? 'auto',
		dialectCapabilities: options.dialectCapabilities as DialectCapabilities,
	};

	validateIncludeStrategy(
		opts.defaultIncludeStrategy,
		opts.dialectCapabilities,
		false,
	);

	// Validate root table — skip when the FROM is a BatchValues unnest() source
	// (the alias is not a real table; schema validation would incorrectly fail)
	// or a visible query-local source (an NQL binding or a CTE), which a nested
	// body reads like a table.
	const rootTable = intent.batchValuesSource
		? null
		: model.getTable(intent.from);
	if (
		!intent.batchValuesSource &&
		!rootTable &&
		scope.classifySource?.(intent.from) !== 'local'
	) {
		throw new Error(`Unknown table: ${intent.from}`);
	}

	// Optimize IN-subquery → EXISTS when the relation is known in schema.
	// The optimized WHERE goes into `executableIntent` (adapter compiles from it),
	// while `intent` stays as the original submitted intent (observable via dump()).
	// `plannedIntent` is only used locally to decide whether to emit executableIntent.
	const optimizedWhere = intent.where
		? optimizeInToExists(
				intent.where,
				intent.from,
				model,
				// A batch root holds caller values, even when its alias names a model table.
				intent.batchValuesSource ? () => 'local' : scope.classifySource,
			)
		: undefined;

	// Build the post-optimization intent (used as executableIntent when optimization ran)
	const plannedIntent: QueryIntent =
		optimizedWhere !== undefined && optimizedWhere !== intent.where
			? inheritValueMarks(intent, { ...intent, where: optimizedWhere })
			: intent;

	// Process where clause
	if (optimizedWhere) {
		processWhere(optimizedWhere, intent.from, model, state, opts, 'where', {
			...TOP_SCOPE,
			typedOrigin: true,
		});
	}

	// Process includes
	if (intent.include) {
		for (let i = 0; i < intent.include.length; i++) {
			const inc = intent.include[i];
			if (inc) {
				processInclude(
					inc,
					intent.from,
					model,
					state,
					opts,
					`include[${i}]`,
					0,
					undefined,
					'',
					intent,
				);
			}
		}
	}

	// An alternative changes one decision only: resolved neighbors must still
	// form a homogeneous include chain, and CTE cannot have include children.
	const includeDecisions = state.decisions.filter(
		(d) => d.type === 'include-strategy',
	);
	const decisionsByPath = new Map(
		includeDecisions.map((decision) => [
			String(decision.context.intentPath),
			decision,
		]),
	);
	const childrenByPath = new Map<string, PlanDecision[]>();
	for (const decision of includeDecisions) {
		const path = String(decision.context.intentPath);
		if (!path.includes('.')) continue;
		const parentPath = path.slice(0, path.lastIndexOf('.'));
		const children = childrenByPath.get(parentPath) ?? [];
		children.push(decision);
		childrenByPath.set(parentPath, children);
	}
	state.decisions = state.decisions.map((decision) => {
		if (decision.type !== 'include-strategy') return decision;
		const path = String(decision.context.intentPath);
		const parent = path.includes('.')
			? decisionsByPath.get(path.slice(0, path.lastIndexOf('.')))
			: undefined;
		const children = childrenByPath.get(path) ?? [];
		return {
			...decision,
			alternatives: decision.alternatives.filter(
				(candidate) =>
					(!parent ||
						(parent.choice !== 'cte' && candidate === parent.choice)) &&
					children.every(
						(child) => candidate !== 'cte' && candidate === child.choice,
					),
			),
		};
	});

	// Detect raw SQL usage and add security warnings
	detectRawSqlUsage(intent, state);

	const planningTimeMs = performance.now() - startTime;

	// PERF (FIND-051): use .slice() instead of spread ([...arr]) — avoids the extra
	// iterable-protocol overhead; semantically identical for plain arrays.
	const ambiguousDecision = state.decisions.find(
		(d) => d.type === 'ambiguity' && d.choice === 'unresolved',
	);

	const metadata: PlanReport['metadata'] = ambiguousDecision
		? Object.freeze({
				planningTimeMs,
				relationsAnalyzed: state.relationsAnalyzed,
				isAmbiguous: true,
				ambiguousOptions: ambiguousDecision.alternatives as readonly string[],
			})
		: Object.freeze({
				planningTimeMs,
				relationsAnalyzed: state.relationsAnalyzed,
				isAmbiguous: false,
			});

	// Bodies are planned while this query resolves; their warnings follow its own.
	const bodyWarnings: PlanWarning[] = [];
	bodyWarningSinks.push(bodyWarnings);
	let resolution: ReturnType<typeof resolveReportIncludes>;
	try {
		resolution = resolveReportIncludes(plannedIntent, state.decisions, model, {
			whereReservedNames: opts.whereReservedNames,
			defaultFilters: opts.defaultFilters,
			classifySource: scope.classifySource,
			...(scope.nested && { nested: scope.nested }),
		});
	} finally {
		bodyWarningSinks.pop();
	}
	state.warnings.push(...bodyWarnings);
	// Read from the resolved conditions, so every spelling of a path counts.
	state.decisions.push(
		...recursivePredicateDecisions(resolution.recursivePredicates, () =>
			generateDecisionId(state, 'filter-strategy'),
		),
	);
	const report: PlanReport = {
		rootTable: intent.from,
		execution: resolution.execution,
		decisions: Object.freeze(observeIncludeDecisions(state.decisions)),
		warnings: Object.freeze(state.warnings.slice()),
		ctes: Object.freeze(state.ctes.slice()),
		// intent is ALWAYS the original submitted intent (contract: observable via dump()).
		// executableIntent is the intent the adapter compiles: the optimized WHERE
		// (e.g. IN→EXISTS) and per-occurrence copies of shared conditions. When it
		// equals intent it is left undefined and the adapter falls back to intent.
		intent,
		...(resolution.intent !== intent && {
			executableIntent: resolution.intent,
		}),
		metadata,
	};

	// A body's execution is snapshotted once, inside its enclosing report.
	return scope.nested ? report : markPlannedReport(report);
}

// ============================================================================
// Recursive Intent Planning
// ============================================================================

/**
 * RecursivePlanReport extends PlanReport with recursive-specific metadata.
 */

/**
 * Options specific to recursive CTE planning.
 */

/**
 * `RecursiveIntent.emit` is not compiled: refuse any of its options that reads
 * as a value (ordinary property access, inherited accessors included), so a
 * walk never returns rows its emit options would have filtered or reshaped.
 */
export function assertRecursiveEmitNotSet(intent: RecursiveIntent): void {
	const emit = intent.emit;
	if (emit === undefined || emit === null) return;
	for (const key of [
		'select',
		'where',
		'orderBy',
		'joinWith',
		'distinct',
	] as const)
		if (emit[key] !== undefined)
			throw new Error(
				`RecursiveIntent.emit (${key}) is not compiled; remove it or filter the result with a query over the recursive CTE`,
			);
}

/**
 * Create a plan for a recursive CTE intent.
 * Per RFC-001: validates shape, generates decisions for traversal strategy.
 */
export function planRecursive(
	intent: RecursiveIntent,
	model: ModelIR,
	options: RecursivePlanOptions = {},
): RecursivePlanReport {
	assertRecursiveEmitNotSet(intent);
	if (model.getTable(intent.cteName) !== undefined)
		throw new InvalidOperationError(
			'recursive',
			tableNameTakenMessage(intent.cteName, intent.cteName),
		);
	const nodeTable =
		intent.traversal.kind === 'custom'
			? intent.start.from
			: intent.traversal.nodeTable;
	const startFrom = intent.start.from ?? nodeTable;
	if (startFrom !== nodeTable) {
		throw new Error(
			`Recursive start.from '${startFrom}' must match traversal.nodeTable '${nodeTable}'.`,
		);
	}

	const allocator = new RangeAllocator();
	if (
		intent.traversal.kind === 'edge-table' &&
		getDefaultFilter(options.defaultFilters, intent.traversal.edgeTable)
	)
		throw new Error(
			`Default filter for table '${intent.traversal.edgeTable}' is not supported at recursive.traversal.edgeTable.`,
		);
	if (
		intent.traversal.kind === 'custom' &&
		getDefaultFilter(options.defaultFilters, startFrom)
	)
		throw new Error(
			`Default filter for table '${startFrom}' is not supported at recursive.traversal.custom.`,
		);
	const anchorRange = allocator.allocate(startFrom, '__n', 'anchor');
	const stepRange = allocator.allocate(startFrom, '__n', 'step');
	const anchorFilter = resolveScanDefaultFilter(
		options.defaultFilters,
		anchorRange,
		model,
	);
	const stepFilter = resolveScanDefaultFilter(
		options.defaultFilters,
		stepRange,
		model,
	);
	const startTime = performance.now();

	// Step 1: Validate shape compatibility
	validateRecursiveShape(intent);

	const state: PlannerState = {
		decisions: [],
		warnings: [],
		ctes: [],
		relationsAnalyzed: 0,
		decisionCounters: {
			'filter-strategy': 0,
			'join-type': 0,
			'include-strategy': 0,
			'cte-extraction': 0,
			ambiguity: 0,
			'recursive-cte': 0,
			'bidirectional-edges': 0,
		},
		visitedIncludes: new Set(),
	};

	// Validate that start table exists
	const startTable = model.getTable(startFrom);
	if (!startTable) {
		throw new Error(`Unknown table: ${startFrom}`);
	}

	// start.where resolves like a root WHERE over the anchor range, once
	// the shape and the start table are known to be valid.
	const startWhere = intent.start.where
		? resolveConditionContext(
				intent.start.where,
				anchorRange,
				[anchorRange],
				[],
				allocator,
				model,
				0,
				[],
				{ defaultFilters: options.defaultFilters, label: 'start.where' },
			)
		: undefined;

	// Step 2: Generate recursive-cte decision
	const traversalKind = intent.traversal.kind;

	const recursiveCteDecision: PlanDecision = {
		id: generateDecisionId(state, 'recursive-cte'),
		type: 'recursive-cte',
		context: {
			sourceTable: startFrom,
			intentPath: `recursive:${intent.cteName}`,
		},
		choice: 'with-recursive',
		reasoning: generateRecursiveReasoning(intent),
		alternatives: ['with-recursive', 'iterative'],
	};
	state.decisions.push(recursiveCteDecision);

	// Step 3: Handle bidirectional edges (for edge-table traversal)
	let usesBidirectional = false;
	if (
		traversalKind === 'edge-table' &&
		intent.traversal.kind === 'edge-table'
	) {
		const edgeTraversal = intent.traversal;
		if (edgeTraversal.direction === 'both') {
			usesBidirectional = true;

			const storageHint = edgeTraversal.edgeStorageHint ?? 'unknown';
			const strategy =
				options.forceBidirectionalStrategy ??
				(storageHint === 'directed-only' ? 'union-all' : 'union');

			const bidirectionalDecision: PlanDecision = {
				id: generateDecisionId(state, 'bidirectional-edges'),
				type: 'bidirectional-edges',
				context: {
					sourceTable: startFrom,
					target: edgeTraversal.edgeTable,
					intentPath: `recursive:${intent.cteName}:edges`,
				},
				choice: strategy,
				reasoning: generateBidirectionalReasoning(storageHint, strategy),
				alternatives: ['union', 'union-all'],
			};
			state.decisions.push(bidirectionalDecision);

			// Add warning if using union-all with unknown storage
			if (strategy === 'union-all' && storageHint === 'unknown') {
				state.warnings.push({
					code: 'POTENTIAL_ROW_EXPLOSION',
					message: `Bidirectional edge traversal with UNION ALL on unknown storage hint may produce duplicates`,
					suggestion: `Set edgeStorageHint: 'directed-only' if edges are guaranteed uni-directional, or use dedupe: 'final'`,
				});
			}
		}
	}

	// Step 4: Validate maxDepth
	if (intent.maxDepth < 1) {
		throw new Error(`maxDepth must be >= 1, got ${intent.maxDepth}`);
	}

	if (intent.maxDepth > 100) {
		state.warnings.push({
			code: 'DEEP_NESTING',
			message: `maxDepth of ${intent.maxDepth} is unusually high`,
			suggestion: `Consider if you really need traversal depth > 100. Large values may cause performance issues.`,
		});
	}

	state.decisions.push(
		...recursivePredicateDecisions(allocator.recursivePredicates, () =>
			generateDecisionId(state, 'filter-strategy'),
		),
	);

	const planningTimeMs = performance.now() - startTime;

	const dedupeStrategy = intent.dedupe ?? 'none';

	// PERF (FIND-051): use .slice() instead of spread — avoids iterable-protocol overhead.
	const report: RecursivePlanReport = {
		...((anchorFilter || stepFilter || startWhere) && {
			recursiveFilters: {
				...(startWhere && { start: startWhere }),
				...(anchorFilter && { anchor: anchorFilter }),
				...(stepFilter && { step: stepFilter }),
			},
		}),
		rootTable: startFrom,
		decisions: Object.freeze(state.decisions.slice()),
		warnings: Object.freeze(state.warnings.slice()),
		ctes: Object.freeze(state.ctes.slice()),
		intent,
		metadata: Object.freeze({
			planningTimeMs,
			relationsAnalyzed: state.relationsAnalyzed,
			isAmbiguous: false,
			isRecursive: true as const,
			traversalKind,
			usesBidirectional,
			dedupeStrategy,
		}),
	};

	return Object.freeze(report) as RecursivePlanReport;
}

/**
 * Generate reasoning for recursive CTE decision.
 */
function generateRecursiveReasoning(intent: RecursiveIntent): string {
	const parts: string[] = [];

	parts.push(
		`Recursive CTE "${intent.cteName}" using ${intent.traversal.kind} traversal`,
	);

	if (intent.traversal.kind === 'adjacency') {
		parts.push(
			`direction=${intent.traversal.direction}, parentId=${intent.traversal.parentId}`,
		);
	} else if (intent.traversal.kind === 'edge-table') {
		parts.push(
			`edgeTable=${intent.traversal.edgeTable}, direction=${intent.traversal.direction}`,
		);
	}

	parts.push(`maxDepth=${intent.maxDepth}`);

	if (intent.dedupe && intent.dedupe !== 'none') {
		parts.push(`dedupe=${intent.dedupe}`);
	}

	return parts.join(', ');
}

/**
 * Generate reasoning for bidirectional edge decision.
 */
function generateBidirectionalReasoning(
	storageHint: 'unknown' | 'directed-only',
	strategy: 'union' | 'union-all',
): string {
	if (storageHint === 'directed-only') {
		return strategy === 'union-all'
			? 'edgeStorageHint=directed-only guarantees no reverse duplicates, UNION ALL is safe'
			: 'UNION used despite directed-only hint (forced or conservative)';
	}
	return strategy === 'union'
		? 'edgeStorageHint=unknown, using UNION to eliminate potential duplicates'
		: 'UNION ALL used despite unknown storage hint (may produce duplicates)';
}

// ============================================================================
// IN → EXISTS Optimization
// ============================================================================

/**
 * Optimize IN (subquery) → EXISTS when the subquery targets a known relation.
 *
 * Pattern detected:
 *   WHERE id IN (SELECT customer_id FROM orders WHERE ...)
 * Rewritten to:
 *   WHERE EXISTS (SELECT 1 FROM orders WHERE orders.customer_id = outer.id AND ...)
 *
 * This is a standard SQL optimization: EXISTS short-circuits on first match,
 * while IN materializes the full set. The rewrite is valid when the subquery
 * selects a FK column that references the outer table's PK.
 */

/**
 * Check whether the FK column resolved by a WHERE EXISTS rewrite is provably
 * non-nullable in the ModelIR.
 *
 * One of the two proofs a NOT(IN-subquery) → NOT EXISTS rewrite needs; the
 * null-safety guard of `optimizeInToExists` says why.
 *
 * Returns `false` (conservative) when the relation or column cannot be resolved.
 */
function isSubquerySelectedColumnNonNullable(
	existsIntent: { relation: string },
	sourceTable: string,
	model: ModelIR,
): boolean {
	const rel = model.getRelation(`${sourceTable}.${existsIntent.relation}`);
	if (!rel) return false;

	const fkColumns = toColumnList(rel.foreignKey);
	if (fkColumns.length !== 1) return false;
	// biome-ignore lint/style/noNonNullAssertion: fkColumns.length === 1 guaranteed by the return-false guard above
	const fk = fkColumns[0]!;

	const targetTableIR = model.getTable(rel.target);
	if (!targetTableIR) return false;

	const column = targetTableIR.columns.find((c) => c.name === fk);
	if (!column) return false;

	return !column.nullable;
}

function optimizeInToExists(
	where: WhereIntent,
	sourceTable: string,
	model: ModelIR,
	// A visible query-local source (an NQL binding, a CTE or a batch) carries none
	// of the model's nullability guarantees.
	classifySource: ((name: string) => ResolvedRange['source']) | undefined,
	// negated tracks whether this node is under an odd number of NOT wrappers.
	// It is used ONLY for the NULL-safety guard — it never determines the rewrite
	// form (exists vs notExists).
	//
	// The rewrite form is determined solely by the in-intent's OWN `not` flag:
	//   • inWhere.not === false → rewrite to { kind: 'exists' }
	//   • inWhere.not === true  → rewrite to { kind: 'notExists' }
	//
	// The outer boolean structure (not/and/or wrappers) is PRESERVED by recursion,
	// so the form must mirror only the in-intent's own polarity.  The `negated`
	// parity is XOR'd with `inWhere.not` to compute whether the rewrite would
	// occur in a negated context — used ONLY to require proof that both compared
	// columns are non-null (the rewrite is NULL-unsafe under effective negation).
	//
	// Examples at the 'in' leaf:
	//   • inSubquery(...)  at negated=false  → effectiveNeg=false, form=exists     → exists
	//   • inSubquery(...)  at negated=true   → effectiveNeg=true,  nullable?keep:form=exists  → exists (outer not preserved)
	//   • {not:true}       at negated=false  → effectiveNeg=true,  nullable?keep:form=notExists
	//   • {not:true}       at negated=true   → effectiveNeg=false, form=notExists → NOT (NOT EXISTS (...)), outer not preserved
	negated = false,
): WhereIntent {
	switch (where.kind) {
		case 'in': {
			const inWhere = where as WhereInIntent;
			if (!inWhere.subquery) return where;

			// Only rewrite when the subquery is SIMPLE: single source table, one
			// selected column (the FK), and NO modifiers that change the result set.
			// Any of the following make the subquery non-simple — keep IN unchanged:
			//   limit / orderBy   — LIMIT n restricts which rows satisfy IN, can't be
			//                       expressed in EXISTS form
			//   offset             — similar row-restriction semantics
			//   groupBy / having   — HAVING count(*)>1 restricts to duplicates etc.;
			//                       EXISTS (SELECT 1 ... GROUP BY x HAVING ...) drops
			//                       the HAVING restriction and matches MORE rows
			//   distinct / distinctOn — deduplicate semantics lost in EXISTS
			//   joins / include    — extra tables in the subquery aren't propagated
			//   batchValuesSource  — unnest() source, not a real table
			//   aggregate select   — SELECT max(price) is not a simple FK projection
			//   issued read policy — the relation predicate would carry the outer
			//                       filters instead of the body's own policy
			const sq = inWhere.subquery;
			if (
				getRelationalReadPolicy(sq) !== undefined ||
				sq.limit != null ||
				sq.orderBy?.length ||
				sq.offset != null ||
				sq.groupBy?.length ||
				sq.having != null ||
				sq.distinct ||
				sq.distinctOn?.length ||
				sq.joins?.length ||
				sq.include?.length ||
				sq.batchValuesSource != null ||
				sq.existsWrap ||
				sq.lock != null ||
				(sq.select != null && sq.select.type !== 'fields')
			) {
				return where;
			}

			// Extract the single column from the subquery's select
			const subSelect = inWhere.subquery.select;
			if (subSelect?.type !== 'fields') return where;
			const { fields } = subSelect;
			if (!Array.isArray(fields) || fields.length !== 1) return where;
			const subColumn = fields[0];
			if (
				typeof subColumn !== 'string' ||
				subColumn === '' ||
				subColumn === '*' ||
				subColumn.endsWith('.*')
			)
				return where;

			const sourceTableIR = model.getTable(sourceTable);
			const sourcePkColumns = toColumnList(sourceTableIR?.primaryKey);
			if (sourcePkColumns.length > 1) return where;
			const sourcePk = sourcePkColumns[0] ?? 'id';
			if (inWhere.field !== sourcePk) return where;

			let matchedRelation: string | undefined;

			for (const rel of model.getRelationsFrom(sourceTable)) {
				if (rel.type !== 'hasMany' || rel.recursive || rel.target !== sq.from)
					continue;
				// Compare the relation's direct endpoints in the authored order.
				const sourceKeys = toColumnList(rel.sourceKey ?? sourcePk);
				if (sourceKeys.length !== 1 || sourceKeys[0] !== inWhere.field)
					continue;
				const fkColumns = toColumnList(rel.foreignKey);
				if (fkColumns.length !== 1 || fkColumns[0] !== subColumn) continue;
				matchedRelation = rel.name;
				break;
			}

			if (!matchedRelation) return where;
			// A callback operand names its callback's range, which the relation chosen
			// from this query's table may not start from: the IN is resolved as such.
			if ((inWhere as { readonly [CALLBACK_SCOPE]?: object })[CALLBACK_SCOPE])
				return where;

			// NULL-safety guard: compute effective negation (XOR of outer context parity
			// and the in-intent's own `not` flag) to determine whether this rewrite
			// occurs under effective negation.  When no y equals x,
			// `x NOT IN (SELECT y ...)` is UNKNOWN (row excluded) if some y is NULL, or
			// if x is NULL and the subquery returns a row, whereas `NOT EXISTS` is TRUE
			// — so the rewrite would BROADEN the filter unless both columns are non-null.
			const effectiveNegated = negated !== Boolean(inWhere.not);
			if (effectiveNegated) {
				// The negated rewrite needs both compared columns non-null, which only
				// the model proves; a local source on either side proves nothing. The
				// outer operand is this query's root: a joined column is written with its
				// qualifier, which the key match above does not accept.
				if (
					classifySource?.(sourceTable) === 'local' ||
					classifySource?.(inWhere.subquery.from) === 'local'
				)
					return where;
				// A key column can be declared nullable, also when the primary key is inferred.
				const outerColumn = sourceTableIR?.columns.find(
					(c) => c.name === inWhere.field,
				);
				if (!outerColumn || outerColumn.nullable) return where;
				const existsIntent = { relation: matchedRelation };
				if (
					!isSubquerySelectedColumnNonNullable(existsIntent, sourceTable, model)
				) {
					// Nullable FK under effective negation — keep original IN (correct SQL semantics)
					return where;
				}
			}

			// Rewrite form is determined SOLELY by the in-intent's own `not` flag,
			// NOT by `effectiveNegated`.  The outer boolean structure (not/and/or
			// wrappers) is preserved by the recursion, so the form must mirror only
			// the in-intent's own polarity:
			//   • inWhere.not === false → { kind: 'exists'    } — outer NOT wraps it if present
			//   • inWhere.not === true  → { kind: 'notExists' } — outer NOT wraps it if present
			const targetKind = inWhere.not ? 'notExists' : 'exists';
			const rewritten = {
				kind: targetKind,
				relation: matchedRelation,
				...(inWhere.subquery.where && { where: inWhere.subquery.where }),
			};
			// The body's root stays a query root for the refs resolved from it (#1014).
			Object.defineProperty(rewritten, REWRITTEN_SUBQUERY, {
				value: inWhere.field,
				enumerable: false,
			});
			return rewritten as unknown as WhereIntent;
		}

		case 'and': {
			const andWhere = where as WhereAndIntent;
			// A `oneRow` condition reaches the resolver as written, which checks it.
			if (andWhere.oneRow) return where;
			const optimized = andWhere.conditions.map((c) =>
				optimizeInToExists(c, sourceTable, model, classifySource, negated),
			);
			if (optimized.every((c, i) => c === andWhere.conditions[i])) return where;
			return { kind: 'and', conditions: optimized } as WhereAndIntent;
		}

		case 'or': {
			// The adapter now compiles EXISTS inline at its boolean tree position
			// through the resolved condition tree, preserving its boolean placement.
			// Recursing here is safe: an exists inside an OR stays inside that OR.
			const orWhere = where as WhereOrIntent;
			const optimized = orWhere.conditions.map((c) =>
				optimizeInToExists(c, sourceTable, model, classifySource, negated),
			);
			if (optimized.every((c, i) => c === orWhere.conditions[i])) return where;
			return { kind: 'or', conditions: optimized } as WhereOrIntent;
		}

		case 'not': {
			const notWhere = where as WhereNotIntent;
			// Flip negation parity for the child (used only for the null-safety guard
			// inside 'case in').  The outer 'not' wrapper is ALWAYS preserved: after
			// the child rewrites its 'in' leaf to 'exists' or 'notExists', the outer
			// not() remains to produce the correct SQL structure:
			//   not(in_not=false) → child becomes exists    → not(exists)    = NOT EXISTS   ✓
			//   not(in_not=true)  → child becomes notExists → not(notExists) = NOT NOT EXISTS = EXISTS  (adapter compiles correctly)
			const optimized = optimizeInToExists(
				notWhere.condition,
				sourceTable,
				model,
				classifySource,
				!negated,
			);
			if (optimized === notWhere.condition) return where;
			return { kind: 'not', condition: optimized } as WhereNotIntent;
		}

		default:
			return where;
	}
}

// ============================================================================
// Where Processing
// ============================================================================

/**
 * Where the decision pass stands (#1014): below a relation predicate, and the
 * target table of each enclosing quantifier occurrence by its callback token,
 * so a quantifier the resolver anchors by origin is decided from that table.
 */
interface DecisionScope {
	readonly typedOrigin: boolean;
	readonly tokens: ReadonlyMap<object, string>;
}
const TOP_SCOPE: DecisionScope = { typedOrigin: false, tokens: new Map() };

function processWhere(
	where: WhereIntent,
	sourceTable: string,
	model: ModelIR,
	state: PlannerState,
	opts: ResolvedPlanOptions,
	intentPath: string,
	scope: DecisionScope = TOP_SCOPE,
): void {
	switch (where.kind) {
		case 'exists':
		case 'notExists':
			processRelationFilter(
				where.relation,
				sourceTable,
				model,
				state,
				opts,
				`${intentPath}.${where.kind}`,
				where.where,
				undefined,
				scope,
			);
			break;

		case 'relationFilter': {
			// A callback relation starts at its quantifier's target table; a
			// table-rooted one at its own table (#1014 O1, O2).
			const token = (where as { readonly [CALLBACK_SCOPE]?: object })[
				CALLBACK_SCOPE
			];
			const source =
				(token !== undefined ? scope.tokens.get(token) : undefined) ??
				(scope.typedOrigin && where.pathRef && where.pathTable !== undefined
					? where.pathTable
					: sourceTable);
			processRelationFilter(
				where.relation,
				source,
				model,
				state,
				opts,
				`${intentPath}.relationFilter`,
				where.where,
				where.mode,
				scope,
				(where as { readonly [QUANTIFIER_SCOPE]?: object })[QUANTIFIER_SCOPE],
			);
			break;
		}

		case 'and':
			for (let i = 0; i < where.conditions.length; i++) {
				const cond = where.conditions[i];
				if (cond) {
					processWhere(
						cond,
						sourceTable,
						model,
						state,
						opts,
						`${intentPath}.and[${i}]`,
						scope,
					);
				}
			}
			break;

		case 'or':
			for (let i = 0; i < where.conditions.length; i++) {
				const cond = where.conditions[i];
				if (cond) {
					processWhere(
						cond,
						sourceTable,
						model,
						state,
						opts,
						`${intentPath}.or[${i}]`,
						scope,
					);
				}
			}
			break;

		case 'not':
			processWhere(
				where.condition,
				sourceTable,
				model,
				state,
				opts,
				`${intentPath}.not`,
				scope,
			);
			break;

		// Scalar conditions don't need relation analysis
		case 'comparison':
		case 'like':
		case 'in':
		case 'any':
		case 'null':
			// No relation analysis needed
			break;

		case 'expression':
			break; // Custom expression — no relation analysis, pass through

		// Adapter-only kinds: planner records no decisions; the adapter compiles
		// them directly from the intent. Explicit cases here prevent silent
		// fallthrough and keep the switch exhaustive.

		case 'existsSubquery':
		case 'notExistsSubquery':
			// The subquery is an arbitrary QueryIntent — no FK-based relation
			// resolution to perform at plan time. The adapter handles compilation.
			break;

		case 'subquery':
			// Scalar subquery comparison — the adapter resolves the inner
			// QueryIntent directly; no planner-level relation analysis needed.
			break;

		case 'range':
			// PostgreSQL range operator — scalar field check, no relation
			// analysis required; adapter emits the range SQL.
			break;

		case 'jsonContains':
		case 'jsonExists':
			// JSON containment / key-existence operators — scalar field checks
			// compiled entirely by the adapter.
			break;

		default: {
			// Exhaustiveness guard: if a new WhereIntent kind is added to the
			// union without a matching case here, TypeScript will flag this as
			// a type error at compile time, preventing silent no-ops.
			const _exhaustive: never = where;
			throw new Error(
				`processWhere: unhandled WhereIntent kind '${(_exhaustive as { kind: string }).kind}'`,
			);
		}
	}
}

function processRelationFilter(
	relationPath: string | readonly string[],
	sourceTable: string,
	model: ModelIR,
	state: PlannerState,
	opts: ResolvedPlanOptions,
	intentPath: string,
	nestedWhere?: WhereIntent,
	mode?: 'some' | 'every' | 'none',
	scope: DecisionScope = TOP_SCOPE,
	token?: object,
): void {
	state.relationsAnalyzed++;

	// Normalize relation path to array (SPEC-002: multi-hop support)
	const relations =
		typeof relationPath === 'string' ? relationPath.split('.') : relationPath;

	// Process each relation in the chain
	let currentSource = sourceTable;
	for (let i = 0; i < relations.length; i++) {
		const relationName = relations[i];
		if (!relationName) continue;

		const isLastInChain = i === relations.length - 1;
		const chainPath = `${intentPath}[${i}]`;

		// Find the relation
		const relation = findDeclaredRelation(model, currentSource, relationName);

		// The resolver, later in this plan, refuses the name or reads a local source.
		if (!relation) return;

		// Validate traversal even for plan() callers; compilation resolves physical pairs.
		resolveDeclaredRelationKeys(model, currentSource, relation);

		// Determine filter strategy (only for last relation in chain)
		if (isLastInChain) {
			const decisionId = generateDecisionId(state, 'filter-strategy');
			// Detect self-referential relation (source === target)
			const isSelfRef = relation.source === relation.target;
			// SPEC-002: Include full path in context for multi-hop
			const context: PlanDecision['context'] = {
				sourceTable: currentSource,
				target: relation.target,
				relation: relation.name,
				intentPath: chainPath,
				...(relations.length > 1 && { relationPath: relations.join('.') }),
				...(isSelfRef && { isSelfRef }),
			};
			state.decisions.push({
				id: decisionId,
				type: 'filter-strategy',
				context,
				choice: 'exists',
				reasoning: generateFilterReasoning(relation, mode, isSelfRef),
				alternatives: [],
			});

			// Process nested where on the final target
			if (nestedWhere) {
				processWhere(
					nestedWhere,
					relation.target,
					model,
					state,
					opts,
					`${intentPath}.where`,
					{
						typedOrigin: true,
						tokens:
							token === undefined
								? scope.tokens
								: new Map([...scope.tokens, [token, relation.target]]),
					},
				);
			}
		}

		// Move to next table in chain
		currentSource = relation.target;
	}
}

// ============================================================================
// Include Processing
// ============================================================================

function processInclude(
	include: IncludeIntent,
	sourceTable: string,
	model: ModelIR,
	state: PlannerState,
	opts: ResolvedPlanOptions,
	intentPath: string,
	depth: number,
	ancestorLeftJoin?: 'left' | 'default-filter',
	parentIncludePath = '',
	queryIntent?: QueryIntent,
	/** The names the caller gave the parents, for a refusal. */
	writtenParents: readonly string[] = [],
	parent?: IncludeStrategyRequest['parent'],
): void {
	state.relationsAnalyzed++;
	const pathSegment = include.via || include.relation;
	const fullPath = parentIncludePath
		? `${parentIncludePath}.${pathSegment}`
		: pathSegment;
	validateIncludeInput(include, intentPath, fullPath);

	// Check depth
	if (depth > opts.maxIncludeDepth) {
		state.warnings.push({
			code: 'DEEP_NESTING',
			message: `Include depth ${depth} exceeds maximum ${opts.maxIncludeDepth}`,
			suggestion: 'Consider flattening the query or increasing maxIncludeDepth',
		});
	}

	const relationName = include.via ?? include.relation;
	const relation = findDeclaredRelation(model, sourceTable, relationName);
	if (!relation) {
		const path = [...writtenParents, relationName].join('.');
		throw unknownRelationError(
			model,
			sourceTable,
			relationName,
			`include('${path}')`,
		);
	}

	if (relation.type === 'belongsToMany')
		throw belongsToManyTraversalRefusal(
			`${queryIntent?.from ?? sourceTable}.${fullPath}`,
			'include',
		);

	// Check for circular includes
	const includePath = `${sourceTable}.${relation.name}`;
	const isSelfReferentialRelation = relation.source === relation.target;
	if (!isSelfReferentialRelation && state.visitedIncludes.has(includePath)) {
		throw new InvalidOperationError(
			'include',
			`Circular include detected: ${includePath}`,
		);
	}
	if (!isSelfReferentialRelation) state.visitedIncludes.add(includePath);

	const isRecursiveInclude = validateRecursiveIncludeStrategy(
		include,
		relation,
		intentPath,
		fullPath,
		opts.dialectCapabilities,
		undefined,
		queryIntent,
		false,
		false,
		model,
	);
	if (!isRecursiveInclude) {
		validateIncludeStrategy(
			relation.includeStrategy,
			opts.dialectCapabilities,
			false,
		);
	}
	// Validate runtime strategy inputs before recursive/join shortcuts can discard them.
	if (
		include.strategy !== undefined &&
		include.strategy !== 'flat' &&
		include.strategy !== 'auto'
	) {
		validateIncludeStrategy(include.strategy, opts.dialectCapabilities);
	}
	const output =
		parent?.output === 'flat' || include.strategy === 'flat'
			? 'flat'
			: 'nested';
	const resolution: PlannedIncludeStrategy = isRecursiveInclude
		? { strategy: 'cte', reason: 'recursive', alternatives: [] }
		: planOrdinaryInclude(
				include,
				relation,
				intentPath,
				fullPath,
				output,
				parent,
				state,
				opts,
			);
	const includeStrategy = resolution.equivalentTo ?? resolution.strategy;
	const optionPath = `${intentPath}(${fullPath})`;
	// An ordinary CTE include joins its target and projects none of it (#1776).
	// The message names the setting to change, not a replacement strategy:
	// which one this include accepts depends on its options and the dialect.
	if (includeStrategy === 'cte' && !isRecursiveInclude)
		throw new InvalidOperationError(
			'include',
			resolution.reason === 'relation hint'
				? `Include ${optionPath} cannot use 'cte', the includeStrategy hint of relation '${relation.name}': only a recursive include reads its relation through a CTE. Change that hint.`
				: resolution.reason === 'defaultIncludeStrategy'
					? `Include ${optionPath} cannot use 'cte', the defaultIncludeStrategy: only a recursive include reads its relation through a CTE. Remove that default.`
					: `Include ${optionPath} cannot use 'cte': only a recursive include reads its relation through a CTE.`,
		);

	// A lateral join returns one output row per related row (#1987). Checked
	// before the options, whose refusals would advise how to keep the strategy.
	if (
		includeStrategy === 'lateral' &&
		isToManyInclude(relation) &&
		output === 'nested'
	)
		throw new InvalidOperationError(
			'include',
			`Include ${optionPath} cannot use 'lateral', ${
				resolution.reason === 'relation hint'
					? `the includeStrategy hint of relation '${relation.name}'`
					: 'the defaultIncludeStrategy'
			}, for a to-many relation: a lateral join gives flat rows, not the list that nested output needs. ${
				resolution.reason === 'relation hint'
					? 'Change that hint.'
					: 'Remove that default.'
			}`,
		);

	validateIncludeOptions(include, includeStrategy, intentPath, fullPath);

	if (
		includeStrategy === 'join' &&
		isToManyInclude(relation) &&
		include.strategy !== 'flat'
	)
		throw new InvalidOperationError(
			'include',
			`Include ${optionPath} cannot use 'join' for a to-many relation. Use .join(), NQL | flat, or a json_agg include.`,
		);
	if (
		includeStrategy === 'join' &&
		include.strategy !== 'flat' &&
		state.joinDropsData
	)
		throw new InvalidOperationError(
			'include',
			`Include ${optionPath} cannot use 'join' with aggregation, groupBy or DISTINCT because its data would be dropped. Use .join() for relational columns, grouping or ordering.`,
		);
	// Pre-compute join type for include-strategy decision embedding
	// (only relevant when strategy is 'join')
	// When an ancestor used LEFT JOIN (optional relation), cascade LEFT to preserve
	// parent rows — even for relations that would normally be INNER (required).
	// An explicit join: 'inner' override on THIS hop resets the cascade for children.
	const autoJoinType = resolution.preserveParent
		? 'left'
		: determineJoinType(relation, opts, !!include.where);
	const inheritsLeftJoin =
		ancestorLeftJoin !== undefined && include.join === undefined;
	const cascadedJoinType = inheritsLeftJoin ? 'left' : autoJoinType;
	const explicitJoinType: 'inner' | 'left' | undefined =
		includeStrategy === 'join' ? (include.join ?? cascadedJoinType) : undefined;
	const leftJoinCause = resolution.preserveParent
		? 'default-filter'
		: inheritsLeftJoin && ancestorLeftJoin === 'default-filter'
			? 'ancestor-default-filter'
			: undefined;

	const includeDecisionId = generateDecisionId(state, 'include-strategy');
	const parentKey =
		relation.type === 'belongsTo' ? relation.targetKey : relation.sourceKey;
	const targetOrder = validateIncludeOrdering(
		include,
		model,
		relation.target,
		fullPath,
	);

	state.decisions.push({
		id: includeDecisionId,
		type: 'include-strategy',
		context: {
			sourceTable,
			target: relation.target,
			relation: relation.name,
			relationType: relation.type,
			includeAlias: include.relation,
			intentPath,
			...(resolution.equivalentTo && {
				includeEquivalentTo: resolution.equivalentTo,
			}),
			...(isRecursiveInclude && {
				recursiveInclude: normalizeRecursiveIncludeOptions(
					include.recursive,
					relation,
				),
			}),
			// Foreign key info for json_agg compilation (Phase 3)
			...(relation.foreignKey !== undefined && {
				foreignKey: relation.foreignKey,
			}),
			...(parentKey !== undefined && { parentKey }),
			...(targetOrder &&
				targetOrder.columns.length > 0 && {
					targetOrderKey: targetOrder.columns,
				}),
			...(targetOrder?.fallback && { orderByFallback: true }),
			...(include.orderBy && { includeOrderBy: include.orderBy }),
		},
		choice: resolution.strategy,
		// Embed joinType so the adapter's join handler can use it directly
		...(explicitJoinType !== undefined && { joinType: explicitJoinType }),
		reasoning: generateIncludeReasoning(relation, resolution),
		alternatives: resolution.alternatives,
	});

	// CLI-012/CLI-012c: a recursive include reads its relation through a CTE.
	if (includeStrategy === 'cte') {
		const cteName = `cte_${sourceTable}_${relation.name}`;
		// Check if CTE already exists (avoid duplicates from nested includes)
		const existingCte = state.ctes.find((c) => c.name === cteName);
		if (!existingCte) {
			state.ctes.push({
				name: cteName,
				purpose: `Recursive include for self-referential "${relation.name}"`,
				referencedBy: [intentPath],
				sourceIntent: `${sourceTable}.${relation.name}`,
				recursive: true,
			});
		} else {
			// Add intentPath to existing CTE's referencedBy
			(existingCte.referencedBy as string[]).push(intentPath);
		}
	}

	// Emit join-type decision (only if using join strategy)
	if (includeStrategy === 'join' && explicitJoinType !== undefined) {
		const joinDecisionId = generateDecisionId(state, 'join-type');

		state.decisions.push({
			id: joinDecisionId,
			type: 'join-type',
			context: {
				sourceTable,
				target: relation.target,
				relation: relation.name,
				intentPath,
			},
			choice: explicitJoinType,
			reasoning: generateJoinReasoning(
				relation,
				explicitJoinType,
				leftJoinCause,
			),
			alternatives: explicitJoinType === 'left' ? ['inner'] : ['left'],
		});
	}

	// Process nested where
	if (include.where) {
		processWhere(
			include.where,
			relation.target,
			model,
			state,
			opts,
			`${intentPath}.where`,
		);
	}

	// Process nested includes
	if (include.include) {
		// Propagate LEFT JOIN cascade to children based on THIS hop's actual join type.
		// - If this hop emits LEFT JOIN → children inherit the cascade
		// - If this hop emits INNER JOIN (explicit or auto) → cascade resets
		// When strategy is not 'join' (json_agg, lateral, cte), explicitJoinType is
		// undefined and no cascade (non-join strategies don't affect the chain).
		const nextAncestorLeftJoin =
			explicitJoinType === 'left'
				? leftJoinCause === undefined
					? 'left'
					: 'default-filter'
				: undefined;
		for (let i = 0; i < include.include.length; i++) {
			const nestedInc = include.include[i];
			if (nestedInc) {
				processInclude(
					nestedInc,
					relation.target,
					model,
					state,
					opts,
					`${intentPath}.include[${i}]`,
					depth + 1,
					nextAncestorLeftJoin,
					fullPath,
					queryIntent,
					[...writtenParents, include.relation],
					{
						strategy: includeStrategy,
						output,
					},
				);
			}
		}
	}

	// Remove from visited after processing (allow same relation at different depths)
	if (!isSelfReferentialRelation) state.visitedIncludes.delete(includePath);
}

// ============================================================================
// Strategy Determination
// ============================================================================

/**
 * Resolved include strategy - the actual strategy to use (never 'auto').
 * This is what the compiler receives after planner decision.
 */

/**
 * Determine the include strategy for a relation.
 *
 * Strategy selection logic (CORE-006):
 * 1. Explicit include.join (refuse conflicting concrete relation hints)
 * 2. Concrete relation hint, then applicable planner default
 * 3. Shape selection based on:
 *    - Query shape (flat output and per-parent limits)
 *    - Dialect capabilities (json_agg, lateral support)
 *    - Recursive relations → cte
 *
 * @throws {UnsupportedStrategyError} if requested strategy not supported by dialect
 */
/** Validate planner-facing inputs, including the unresolved 'auto' choice. */
export function validateIncludeStrategy(
	strategy: string,
	capabilities: DialectCapabilities | undefined,
	validateCapabilities = true,
): ResolvedIncludeStrategy {
	return validateStrategy(strategy, capabilities, validateCapabilities, true);
}

/** Validate adapter-facing decisions: only resolved strategies are accepted. */
export function validateResolvedIncludeStrategy(
	strategy: string,
	capabilities: DialectCapabilities | undefined,
): ResolvedIncludeStrategy {
	return validateStrategy(strategy, capabilities, true, false);
}

function validateStrategy(
	strategy: string,
	capabilities: DialectCapabilities | undefined,
	validateCapabilities: boolean,
	allowAuto: boolean,
): ResolvedIncludeStrategy {
	const checkCapabilities = validateCapabilities && capabilities !== undefined;
	const supported = [
		'join',
		...(!checkCapabilities || capabilities.supportsJsonAgg ? ['json_agg'] : []),
		...(!checkCapabilities || capabilities.supportsLateralJoin
			? ['lateral']
			: []),
		...(!checkCapabilities || capabilities.supportsRecursiveCTE ? ['cte'] : []),
		...(allowAuto ? ['auto'] : []),
	];
	if (!supported.includes(strategy)) {
		if (!validateCapabilities) {
			throw new UnsupportedStrategyError(
				`Unknown strategy '${strategy}'. Valid strategies: ${supported.map((s) => `'${s}'`).join(', ')}.`,
			);
		}
		throw new UnsupportedStrategyError(
			`Strategy '${strategy}' is not supported by ${capabilities?.name ?? 'a dialect without capabilities'}. Supported strategies: ${supported.map((s) => `'${s}'`).join(', ')}.`,
		);
	}
	return strategy === 'auto' ? 'join' : (strategy as ResolvedIncludeStrategy);
}

type IncludeStrategyChoice = Pick<
	IncludeStrategyDecision,
	'strategy' | 'reason'
>;
type PlannedIncludeStrategy = IncludeStrategyDecision & {
	readonly preserveParent?: boolean;
};

/** Use the same compiler instance for planning and emission. */
export function includeStrategyOf(
	compiler: Pick<CompilingAdapter, 'resolveIncludeStrategy'> | undefined,
): CompilingAdapter['resolveIncludeStrategy'] {
	const choose = compiler?.resolveIncludeStrategy;
	return (
		choose &&
		((request, override) =>
			Reflect.apply(choose, compiler, [request, override]))
	);
}

/** Shared precedence for non-recursive includes, before branch selection. */
export function resolveIncludeAuthority(
	relation: RelationIR,
	include: IncludeIntent,
	opts: Pick<PlanOptions, 'defaultIncludeStrategy'>,
	intentPath: string,
	fullPath = include.relation,
): IncludeStrategyChoice | undefined {
	if (include.join !== undefined) {
		if (
			relation.includeStrategy !== 'auto' &&
			relation.includeStrategy !== 'join'
		) {
			throw new UnsupportedStrategyError(
				`Include at ${intentPath}(${fullPath}) cannot use explicit join because relation '${relation.name}' declares includeStrategy '${relation.includeStrategy}'. Use 'auto' or 'join', or remove include.join.`,
			);
		}
		return { strategy: 'join', reason: 'explicit join' };
	}
	if (relation.includeStrategy !== 'auto') {
		return { strategy: relation.includeStrategy, reason: 'relation hint' };
	}
	const strategy = opts.defaultIncludeStrategy;
	if (
		strategy &&
		strategy !== 'auto' &&
		(include.strategy !== 'flat' ||
			strategy === 'join' ||
			strategy === 'lateral')
	) {
		return { strategy, reason: 'defaultIncludeStrategy' };
	}
	return undefined;
}

function planOrdinaryInclude(
	include: IncludeIntent,
	relation: RelationIR,
	intentPath: string,
	relationPath: string,
	output: IncludeStrategyRequest['output'],
	parent: IncludeStrategyRequest['parent'],
	state: PlannerState,
	opts: ResolvedPlanOptions,
): PlannedIncludeStrategy {
	const forced = include.strategy !== 'flat' ? state.includesAs : undefined;
	const request: IncludeStrategyRequest = {
		relation,
		include,
		output,
		hasPerParentLimit: hasPerParentLimit(include, state.includeLimits),
		defaultFilter: getDefaultFilter(opts.defaultFilters, relation.target),
		intentPath,
		relationPath,
		parent,
		joinDropsData: state.joinDropsData === true,
		requested: forced
			? undefined
			: resolveIncludeAuthority(
					relation,
					include,
					opts,
					intentPath,
					relationPath,
				),
	};
	let decision: IncludeStrategyDecision;
	let preserveParent = false;
	if (forced) {
		// NQL compiles includes on a binding as JSON regardless of ordinary preferences.
		decision = {
			strategy: forced,
			reason: 'nested output',
			alternatives: declaredIncludeAlternatives(opts.dialectCapabilities),
		};
	} else if (state.resolveIncludeStrategy) {
		decision = state.resolveIncludeStrategy(
			request,
			state.dialectCapabilitiesOverride,
		);
		const requestedStrategy = decision.equivalentTo ?? decision.strategy;
		if (request.requested && requestedStrategy !== request.requested.strategy) {
			throw new UnsupportedStrategyError(
				`Include at ${intentPath}(${relationPath}) requires strategy '${request.requested.strategy}' selected by ${request.requested.reason}, but the adapter chose '${decision.strategy}'.`,
			);
		}
		if (request.requested) {
			decision = { ...decision, reason: request.requested.reason };
		} else if (output === 'nested') {
			if (requestedStrategy === 'lateral' && isToManyInclude(relation)) {
				throw new InvalidOperationError(
					'include',
					`Include ${intentPath}(${relationPath}) cannot use 'lateral' for a nested to-many relation. Use NQL | flat or choose a strategy that returns one array per parent.`,
				);
			}
			preserveParent =
				decision.strategy === 'join' &&
				decision.equivalentTo === undefined &&
				request.defaultFilter !== undefined &&
				include.where === undefined &&
				relation.joinDefault === 'auto' &&
				opts.forceJoinType === undefined &&
				!(
					state.dialectCapabilitiesOverride &&
					decision.chosenByCapabilityOverride
				);
		}
		if (include.strategy === 'flat') checkFlatStrategy(request, decision);
	} else {
		decision = selectDeclaredIncludeStrategy(request, opts.dialectCapabilities);
	}
	return {
		...decision,
		preserveParent,
		alternatives: filterIncludeAlternatives(request, decision),
	};
}

/** Compatibility policy for standalone plans and adapters that still use the published declarations. */
export function selectDeclaredIncludeStrategy(
	request: IncludeStrategyRequest,
	capabilities: DialectCapabilities | undefined,
): IncludeStrategyDecision {
	const flat = request.include.strategy === 'flat';
	const choice: IncludeStrategyChoice =
		request.requested ??
		(flat
			? request.hasPerParentLimit
				? { strategy: 'lateral', reason: 'per-parent limit' }
				: { strategy: 'join', reason: 'flat output' }
			: {
					strategy: capabilities?.supportsJsonAgg ? 'json_agg' : 'join',
					reason: 'nested output',
				});
	if (flat) {
		checkFlatStrategy(request, choice);
		if (choice.strategy === 'lateral' && !capabilities?.supportsLateralJoin) {
			throw new UnsupportedStrategyError(
				`Flat output for relation '${request.relationPath}' requires a dialect with supportsLateralJoin; current dialect (${capabilities?.name ?? 'no capabilities'}) does not support it. Accepted strategies for flat output: 'join', 'lateral'.`,
			);
		}
	}
	validateIncludeStrategy(choice.strategy, capabilities);
	return { ...choice, alternatives: declaredIncludeAlternatives(capabilities) };
}

function checkFlatStrategy(
	{ hasPerParentLimit, relationPath }: IncludeStrategyRequest,
	{ strategy, reason }: IncludeStrategyChoice,
): void {
	if (strategy === 'json_agg' || strategy === 'cte') {
		const choice =
			reason === 'relation hint'
				? `relation includeStrategy hint '${strategy}'`
				: `'${strategy}' selected by ${reason}`;
		throw new UnsupportedStrategyError(
			`Flat output for relation '${relationPath}' cannot use ${choice}. Use 'auto', 'join', or 'lateral'.`,
		);
	}
	if (strategy === 'join' && hasPerParentLimit) {
		throw new InvalidOperationError(
			'include',
			`Flat output for relation '${relationPath}' cannot use 'join' selected by ${reason === 'relation hint' ? 'relation includeStrategy hint' : reason} because the include or a nested include has a per-parent limit. Accepted strategies for flat output: 'join', 'lateral'; per-parent limits require 'lateral' with a dialect that supports lateral joins.`,
		);
	}
}

/**
 * A flat ancestor must preserve its own limit and any descendant's limit.
 * Remember the result so strategy selection and validation share one traversal.
 */
function hasPerParentLimit(
	include: IncludeIntent,
	limits: WeakMap<IncludeIntent, boolean> | undefined,
): boolean {
	const known = limits?.get(include);
	if (known !== undefined) return known;
	const limited =
		include.limit != null ||
		include.include?.some((child) => hasPerParentLimit(child, limits)) === true;
	limits?.set(include, limited);
	return limited;
}

/**
 * Error thrown when requested include strategy is not supported by dialect.
 */
export class UnsupportedStrategyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'UnsupportedStrategyError';
	}
}

/** Validate include values even before relation/strategy resolution. */
export function validateIncludeInput(
	include: IncludeIntent,
	intentPath: string,
	fullPath: string,
): void {
	if (
		include.select?.type === 'fields' &&
		!Array.isArray(include.select.fields)
	)
		throw new Error(`Include ${fullPath} select fields must be an array`);
	if (include.limit !== undefined)
		validateLimit(include.limit, `Include ${intentPath}(${fullPath}) limit`);
}

/** Shared planner/adapter contract for every resolved include strategy. */
export function validateIncludeOptions(
	include: IncludeIntent,
	includeStrategy: string,
	intentPath: string,
	fullPath: string,
): void {
	validateIncludeInput(include, intentPath, fullPath);
	const optionPath = `${intentPath}(${fullPath})`;
	if (includeStrategy === 'join') {
		for (const option of ['limit', 'orderBy'] as const) {
			if (include[option] !== undefined) {
				throw new InvalidOperationError(
					'include',
					`Include ${optionPath} ${option} is not supported by '${includeStrategy}' strategy.` +
						(includeStrategy === 'join' && option === 'limit'
							? ' Remove the explicit join or use the json_agg strategy, which limits per parent.'
							: ''),
				);
			}
		}
	}
	if (includeStrategy === 'lateral') {
		if (include.orderBy !== undefined && include.limit === undefined)
			throw new InvalidOperationError(
				'include',
				`Include ${optionPath} orderBy requires limit with 'lateral' strategy`,
			);
	}
	if (
		include.select?.type === 'fields' &&
		include.select.fields.length > 1 &&
		include.select.fields.includes('*')
	)
		throw new Error(
			`Include ${fullPath} select cannot mix '*' with other fields`,
		);
	if (
		includeStrategy === 'json_agg' &&
		include.select !== undefined &&
		include.select.type !== 'fields' &&
		include.select.type !== 'all'
	)
		throw new Error(
			`JSON_AGG include '${fullPath}' does not support select form '${include.select.type}'`,
		);
	if (
		include.select !== undefined &&
		includeStrategy === 'join' &&
		!supportsJoinIncludeSelect(include)
	)
		throw new InvalidOperationError(
			'include',
			`Include ${optionPath} select is not supported by '${includeStrategy}' strategy.` +
				(includeStrategy === 'join'
					? ` Received select form: ${include.select.type}${include.select.type === 'fields' ? ` ${JSON.stringify(include.select.fields)}` : ''}.`
					: ''),
		);
	if (includeStrategy === 'lateral' && !selectsWholeIncludeRow(include))
		throw new InvalidOperationError(
			'include',
			`Include ${optionPath} select must select all columns with '${includeStrategy}' strategy`,
		);
}

/** Join includes honour omitted select, all, or plain field selections. */
function supportsJoinIncludeSelect(include: IncludeIntent): boolean {
	const select = include.select;
	return (
		select === undefined ||
		select.type === 'all' ||
		(select.type === 'fields' && !select.fields.includes('*'))
	);
}

/** Whether an include requests the entire related row. */
function selectsWholeIncludeRow(include: IncludeIntent): boolean {
	const select = include.select;
	return (
		!select ||
		select.type === 'all' ||
		(select.type === 'fields' &&
			select.fields.length === 1 &&
			select.fields[0] === '*')
	);
}

function isToManyInclude(relation: RelationIR): boolean {
	return relation.type === 'hasMany' || relation.type === 'belongsToMany';
}

function declaredIncludeAlternatives(
	capabilities: DialectCapabilities | undefined,
): ResolvedIncludeStrategy[] {
	const strategies: ResolvedIncludeStrategy[] = ['join'];
	if (capabilities?.supportsLateralJoin) strategies.push('lateral');
	if (capabilities?.supportsJsonAgg) strategies.push('json_agg');
	return strategies;
}

/** An adapter's alternatives still have to honor the authored result shape. */
function filterIncludeAlternatives(
	{
		include,
		relation,
		joinDropsData,
		hasPerParentLimit,
	}: IncludeStrategyRequest,
	{ strategy, alternatives }: IncludeStrategyDecision,
): ResolvedIncludeStrategy[] {
	return alternatives.filter((s) => {
		if (s === strategy || s === 'cte') return false;
		if (include.strategy === 'flat' && s === 'json_agg') return false;
		if (
			s === 'join' &&
			include.strategy !== 'flat' &&
			(isToManyInclude(relation) || joinDropsData)
		)
			return false;
		if (include.join !== undefined && s !== 'join') return false;
		// A nested lateral include of a to-many relation is refused (#1987).
		if (
			s === 'lateral' &&
			include.strategy !== 'flat' &&
			isToManyInclude(relation)
		)
			return false;
		if (include.where && s !== 'join') return false;
		if (
			(include.limit != null || include.orderBy !== undefined) &&
			s === 'join'
		)
			return false;
		if (include.strategy === 'flat' && hasPerParentLimit && s === 'join')
			return false;
		if (s === 'lateral') {
			if (include.orderBy !== undefined && include.limit === undefined)
				return false;
		}
		if (
			include.select !== undefined &&
			s === 'join' &&
			!supportsJoinIncludeSelect(include)
		)
			return false;
		if (s === 'lateral' && !selectsWholeIncludeRow(include)) return false;
		return true;
	});
}

function determineJoinType(
	relation: RelationIR,
	opts: ResolvedPlanOptions,
	hasFilter: boolean,
): 'left' | 'inner' {
	// Forced join type takes precedence
	if (opts.forceJoinType) {
		return opts.forceJoinType;
	}

	// Use relation hint if not auto
	if (relation.joinDefault !== 'auto') {
		return relation.joinDefault;
	}

	// Auto-determine based on optionality and filter presence
	if (relation.optionality === 'required') {
		return 'inner';
	}

	// Optional relation with filter implies existence
	if (hasFilter) {
		return 'inner';
	}

	// Optional without filter -> LEFT to preserve parent rows
	return 'left';
}

// ============================================================================
// Raw SQL Detection (Security Observability)
// ============================================================================

/**
 * Detects raw SQL expressions in the query intent and adds security warnings.
 * This provides observability for potentially unsafe SQL usage.
 */
function detectRawSqlUsage(intent: QueryIntent, state: PlannerState): void {
	// Check SELECT expressions for raw SQL
	if (
		intent.select &&
		'type' in intent.select &&
		intent.select.type === 'expressions'
	) {
		for (const col of intent.select.columns) {
			// Direct ExpressionIntent format - check if it's a raw expression
			if (isRawExpression(col)) {
				state.warnings.push({
					code: 'RAW_SQL_USAGE',
					message: `Raw SQL expression detected: "${col.sql}" (alias: ${col.as})`,
					suggestion:
						'Raw SQL bypasses type safety and SQL injection protection. ' +
						'Ensure the SQL is safe and consider using built-in expression helpers instead.',
				});
			}
		}
	}
}

// ============================================================================
// Utilities
// ============================================================================

function generateDecisionId(state: PlannerState, type: DecisionType): string {
	state.decisionCounters[type]++;
	const counter = state.decisionCounters[type].toString().padStart(3, '0');
	return `${type.replace('-', '')}-${counter}`;
}

function generateFilterReasoning(
	relation: RelationIR,
	mode?: 'some' | 'every' | 'none',
	isSelfRef?: boolean,
): string {
	const modeText = mode ? ` (mode: ${mode})` : '';
	const selfRefText = isSelfRef ? ' [self-referential]' : '';

	return (
		`Relation ${relation.source}.${relation.name} has cardinality "${relation.cardinality}"${modeText}${selfRefText} - ` +
		`relation predicates compile as EXISTS`
	);
}

function generateIncludeReasoning(
	relation: RelationIR,
	resolution: IncludeStrategyChoice,
): string {
	if (resolution.strategy === 'cte' && resolution.reason === 'recursive') {
		return `Recursive include on self-referential relation "${relation.name}" → forced CTE strategy`;
	}
	const prefix = `Relation ${relation.source}.${relation.name} (${relation.type}, cardinality: ${relation.cardinality})`;
	return `${prefix} - using ${resolution.strategy} selected by ${resolution.reason}`;
}

function generateJoinReasoning(
	relation: RelationIR,
	joinType: 'left' | 'inner',
	leftJoinCause?: 'default-filter' | 'ancestor-default-filter',
): string {
	if (joinType === 'inner') {
		if (relation.optionality === 'required') {
			return (
				`Relation ${relation.source}.${relation.name} is required - ` +
				`using INNER JOIN`
			);
		}
		return (
			`Relation ${relation.source}.${relation.name} has filter - ` +
			`using INNER JOIN (filter implies existence)`
		);
	}

	if (leftJoinCause === 'default-filter') {
		return `Relation ${relation.source}.${relation.name} has a default filter - using LEFT JOIN to preserve parent rows without matches`;
	}
	if (leftJoinCause === 'ancestor-default-filter') {
		return `Relation ${relation.source}.${relation.name} inherits a LEFT JOIN from a default-filtered ancestor to preserve parent rows without matches`;
	}
	return (
		`Relation ${relation.source}.${relation.name} is optional without filter - ` +
		`using LEFT JOIN to preserve parent rows without matches`
	);
}

/** Recursive includes share the same strategy contract at planning and compilation. */
export function validateRecursiveIncludeStrategy(
	include: IncludeIntent,
	relation: RelationIR,
	intentPath: string,
	fullPath: string,
	capabilities: DialectCapabilities | undefined,
	strategy?: string,
	rootIntent?: QueryIntent,
	inSetOperation = false,
	applicableDefaultFilter = false,
	model?: ModelIR,
): boolean {
	const recursive = !!include.recursive || !!relation.recursive;
	if (!recursive) return false;
	validateRecursiveIncludeRelation(include.recursive, relation);
	if (applicableDefaultFilter)
		throw new NotYetSupportedError(
			'a default filter on the traversed table',
			'recursive NQL relation column',
			1081,
		);
	if (inSetOperation)
		throw new Error('Recursive include option set operations is not supported');
	const refuse = (name: string): never => {
		throw new Error(`Recursive include option ${name} is not supported`);
	};
	if (intentPath.includes('.include['))
		refuse('include does not support nested recursive includes');
	if (include.include !== undefined) refuse('include');
	for (const [name, value] of Object.entries({
		where: include.where,
		limit: include.limit,
		orderBy: include.orderBy,
		foreignKey: include.recursive?.foreignKey,
		'track.path': include.recursive?.track?.path,
	}))
		if (value !== undefined) refuse(name);
	if (
		include.recursive?.track?.depth &&
		typeof include.recursive.track.depth !== 'boolean'
	)
		refuse('track.depth.as');
	if (
		include.recursive?.direction !== undefined &&
		!['ancestors', 'descendants'].includes(include.recursive.direction)
	)
		throw new Error(
			'Recursive include option direction must be ancestors or descendants',
		);
	const maxDepth =
		include.recursive?.maxDepth ?? relation.recursive?.maxDepth ?? 100;
	if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 2147483647)
		throw new Error(
			'Recursive include option maxDepth must be a positive integer at most 2147483647',
		);
	if (
		include.select &&
		include.select.type !== 'fields' &&
		include.select.type !== 'all'
	)
		refuse('select supports only fields or all');
	if (include.select?.type === 'fields' && include.select.fields.length === 0)
		throw new Error(
			'Recursive include option select requires at least one field',
		);
	const keys = model
		? resolveDeclaredRelationKeys(model, relation.source, relation)
		: undefined;
	const key = toColumnList(
		relation.type === 'belongsTo'
			? (keys?.targetKey ?? relation.targetKey)
			: (keys?.sourceKey ?? relation.sourceKey),
	);
	if (!key.length)
		throw new Error('Recursive include requires a declared referenced key');
	if (key.length !== 1 || toColumnList(relation.foreignKey).length !== 1)
		throw new Error(
			'Recursive include requires a single parentKey and foreignKey',
		);
	if (rootIntent) {
		if (
			rootIntent.having ||
			dropsJoinIncludeData({ ...rootIntent, distinct: false })
		)
			refuse('grouped or aggregated roots');
		if (rootIntent.distinct && !rootIntent.distinctOn?.length)
			refuse('DISTINCT');
		if (rootIntent.lock) refuse('row locks');
	}

	if (relation.includeStrategy !== 'auto' && relation.includeStrategy !== 'cte')
		throw new UnsupportedStrategyError(
			`Recursive include at ${intentPath}(${fullPath}) requires strategy 'cte', but relation '${relation.name}' declares includeStrategy '${relation.includeStrategy}'. Use 'auto' or 'cte'.`,
		);
	if (include.join !== undefined)
		throw new UnsupportedStrategyError(
			`Recursive include at ${intentPath}(${fullPath}) cannot use join: recursive includes compile as a CTE (oorabona/db-semantic-planner#894).`,
		);
	if (strategy !== undefined && strategy !== 'cte')
		throw new UnsupportedStrategyError(
			`Recursive include at ${intentPath}(${fullPath}) requires strategy 'cte', but decision declares '${strategy}'.`,
		);
	if (!capabilities?.supportsRecursiveCTE)
		throw new UnsupportedStrategyError(
			`Recursive include at ${intentPath}(${fullPath}) requires a dialect with supportsRecursiveCTE; current dialect (${capabilities?.name ?? 'no capabilities'}) does not support it.`,
		);
	return true;
}

/** Shared ordering validation before planner or adapter dispatch. */
export function validateIncludeOrdering(
	include: IncludeIntent,
	model: ModelIR | undefined,
	target: string,
	fullPath: string,
	recordedKey?: readonly string[],
): { columns: readonly string[]; fallback: boolean } | undefined {
	const targetTable = model?.getTable(target);
	let targetOrder = targetTable
		? resolveJsonAggOrderKey(targetTable)
		: undefined;

	if (recordedKey?.length) {
		for (const column of recordedKey) {
			if (
				targetTable &&
				!targetTable.columns.some((entry) => entry.name === column)
			)
				throw new Error(
					`Include ${fullPath} recorded order key "${column}" is not a column of target table "${target}"`,
				);
		}
		if (!toColumnList(targetTable?.primaryKey).length)
			targetOrder = { columns: recordedKey, fallback: false };
	}
	if (include.orderBy !== undefined || include.limit !== undefined) {
		const entries = include.orderBy ?? [];
		if (
			!Array.isArray(entries) ||
			Array.from(entries).some(
				(entry) =>
					!entry ||
					typeof entry.field !== 'string' ||
					!entry.field ||
					entry.expression !== undefined ||
					!['asc', 'desc'].includes(entry.direction) ||
					(entry.nulls !== undefined &&
						!['first', 'last'].includes(entry.nulls)),
			)
		)
			throw new Error(
				`Include ${fullPath} orderBy requires fields, asc/desc direction and first/last nulls`,
			);
		for (const entry of entries) {
			if (
				targetTable &&
				!targetTable.columns.some((column) => column.name === entry.field)
			)
				throw new Error(
					`Include ${fullPath} orderBy field "${entry.field}" is not a column of target table "${target}"`,
				);
		}
		const ordered = new Set([
			...entries.map((entry) => entry.field),
			...(targetOrder?.fallback ? [] : (targetOrder?.columns ?? [])),
		]);
		const keyed = toColumnList(targetTable?.primaryKey).length > 0;
		const unique =
			targetTable !== undefined &&
			!keyed &&
			isUniqueOrder(targetTable, ordered);
		if (
			!keyed &&
			(targetTable !== undefined || !recordedKey?.length) &&
			!unique
		)
			throw new Error(
				`Include ${fullPath} ${include.limit !== undefined ? 'limit' : 'orderBy'} requires a primary key or unique ordering for a total order`,
			);
		if (unique && targetOrder?.fallback)
			targetOrder = { columns: [...ordered], fallback: false };
	}

	return targetOrder;
}

/** Set-operation leaves cannot carry correlated recursive payloads. */
export function validateRecursiveSetOperation(
	intent: import('@dbsp/types').SetOperationIntent,
	model: ModelIR,
	capabilities: DialectCapabilities | undefined,
): void {
	const visit = (
		node: import('@dbsp/types').SetOperationIntent | QueryIntent,
	): void => {
		if ('kind' in node && node.kind === 'setOperation') {
			visit(node.left);
			visit(node.right);
			return;
		}
		const query = node as QueryIntent;
		const leafModel = getRelationalReadPolicy(query)?.model ?? model;
		const includes = (
			items: readonly IncludeIntent[],
			source: string,
			parent = '',
		): void => {
			for (const [index, include] of items.entries()) {
				const relation = findDeclaredRelation(
					leafModel,
					source,
					include.via ?? include.relation,
				);
				if (!relation) continue;
				validateRecursiveIncludeStrategy(
					include,
					relation,
					`${parent}include[${index}]`,
					include.relation,
					capabilities,
					undefined,
					query,
					true,
					false,
					leafModel,
				);
				includes(
					include.include ?? [],
					relation.target,
					`${parent}include[${index}].`,
				);
			}
		};
		includes(query.include ?? [], query.from);
	};
	visit(intent);
}

/** Canonical recursive options for every public include entry point. */
export function normalizeRecursiveIncludeOptions(
	options: IncludeIntent['recursive'],
	relation?: RelationIR,
): NonNullable<IncludeIntent['recursive']> {
	return {
		...options,
		direction:
			options?.direction ??
			(relation?.recursive
				? relation?.recursive.direction === 'up'
					? 'ancestors'
					: 'descendants'
				: relation?.type === 'belongsTo' ||
						// The inverse of a UNIQUE column has a sourceKey, and goes down.
						(relation?.type === 'hasOne' && relation.sourceKey === undefined)
					? 'ancestors'
					: 'descendants'),
		maxDepth: options?.maxDepth ?? relation?.recursive?.maxDepth ?? 100,
		flat: options?.flat ?? false,
		omitSelf: options?.omitSelf ?? false,
		track: { ...options?.track, depth: options?.track?.depth ?? false },
	};
}

/** Relation correctness is shared by DX validation and planning. */
function validateRecursiveIncludeRelation(
	options: IncludeIntent['recursive'],
	relation: RelationIR,
): void {
	if (relation.source !== relation.target)
		throw new Error(
			`Recursive include requires a self-referential relation. Relation '${relation.name}' connects '${relation.source}' to '${relation.target}', but both must be the same table for recursive traversal.`,
		);
	const expected = normalizeRecursiveIncludeOptions(
		undefined,
		relation,
	).direction;
	if (options?.direction !== undefined && options.direction !== expected)
		throw new Error(
			`Option direction '${options.direction}' conflicts with recursive relation '${relation.name}' (${expected}). Direction '${options.direction}' requires a ${options.direction === 'ancestors' ? 'to-one' : 'to-many'} relation. Relation '${relation.name}' has type '${relation.type}'.`,
		);
}
