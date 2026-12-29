import {
	assertRecursiveEmitNotSet,
	createBindingIncludeDecisions,
	getRelationalReadPlan,
	getRelationalReadPolicy,
	observeIncludeDecisions,
	planInScope,
	resolveReportIncludes,
} from '@dbsp/core/internal';
import { isPlannedReport, markPlannedReport } from '@dbsp/types/internal';
import { andExpr } from './ast-helpers.js';
import { assertRelationalOutput } from './relational-output.js';
import {
	compileResolvedCondition,
	withIssuedReadDeps,
} from './resolved-condition-compiler.js';
/**
 * Recursive CTE and unnest-CTE compilation.
 * Extracted from PgAdapter.compileRecursive(), compileCteQuery(),
 * and buildUnnestCte().
 *
 * @internal
 */

import { InvalidOperationError } from '@dbsp/core';
import type {
	CompiledQuery,
	CompileOptions,
	CteQueryIntent,
	DialectCapabilities,
	ModelIR,
	NqlBindingRelationFilterMetadata,
	OutputDescriptor,
	PlanReport,
	QueryIntent,
	RawCteIntent,
	RecursivePlanReport,
	ResolvedRange,
	SelectExecution,
	SimpleCteIntent,
	UnnestCteIntent,
} from '@dbsp/types';
import type { Node, SelectStmt } from '@pgsql/types';
import {
	type AdapterCompilerDeps,
	includePlanningScope,
} from './adapter-compiler-deps.js';
import {
	compileSelectEnvelope,
	deduplicateRootProjection,
	nestedSelectCompiler,
} from './adapter-compiler-select.js';
import { binaryExpr, integerNode, sqlColumnRef } from './ast-helpers.js';
import {
	emittedBindName,
	hasBindingName,
	queryScope,
	shadowedTableMessage,
	sourceClassifier,
	withBindingName,
} from './binding-registry.js';
import { guardColumnArrayNulls } from './column-array-null-guard.js';
import { buildCustomFnFilter } from './compiler.js';
import { requireParameterType, stripArraySuffix } from './compiler-utils.js';
import {
	nonCommaDelimiterType,
	serialTransportType,
	validateDbType,
} from './db-type.js';
import { deparseQuoted } from './deparse.js';
import type { CompilerContext } from './handlers/index.js';
import { createCompilerState } from './handlers/index.js';
import {
	isCatalogJsonTypeName,
	serialiseJsonArray,
	validateJsonCollection,
} from './json-array-cells.js';
import {
	type AssignmentInputs,
	createParamRef,
	createTypeCastParamRef,
} from './param-ref.js';
import {
	assertNqlProjectionNames,
	finalizeEnvelope,
	foldPositionalUnion,
	fromModelColumns,
	fromOutputDescriptors,
	type ProjectionEnvelope,
	type ProjectNamedFieldsExpression,
	type ProjectNamedFieldsSelection,
	preserveOneToOne,
	projectNamedFields,
} from './projection-envelope.js';
import {
	buildRecursiveCte,
	type RecursiveCteConfig,
} from './recursive/index.js';
import { queryScopeForBindingProjections } from './relation-target-projection.js';
import {
	identifierText,
	queryLocal,
	resolveDeclaredIdentifier,
} from './sql-identifier.js';
import {
	commonTableExpression,
	requireStatementAst,
	setOperationStatement,
	shiftParameters,
	withLeadingCtes,
} from './statement-ast.js';
import { unnestRange } from './unnest-range.js';
import { validateIdentifier } from './validate.js';

type CteProjectionRegistry = ReadonlyMap<string, ProjectionEnvelope>;

/** Observes a CTE query's plans before they are compiled. */
export type CtePlanCheck = (
	report: PlanReport,
	/** The simple body's CTE name; undefined for the outer query. */
	cteName: string | undefined,
) => void;

function withBindingProjectionScope(
	deps: AdapterCompilerDeps,
	bindingNames: AdapterCompilerDeps['bindingNames'],
	projections: CteProjectionRegistry,
	pendingNames?: ReadonlyMap<string, ReadonlySet<string>>,
): AdapterCompilerDeps {
	const scope = queryScopeForBindingProjections(
		bindingNames,
		projections,
		pendingNames,
	);
	return {
		...deps,
		...(bindingNames !== undefined && { bindingNames }),
		relationTargetProjections: projections,
		...(scope !== undefined && { scope }),
	};
}

/** An unbuilt SELECT proves only aliases it declares explicitly. */
export function explicitSelectNames(
	query: QueryIntent | undefined,
): ReadonlySet<string> {
	const select = deduplicateRootProjection(query)?.select;
	if (select?.type === 'aggregate')
		return new Set(
			select.aggregates.flatMap(({ as }) => (as === undefined ? [] : [as])),
		);
	if (select?.type !== 'expressions') return new Set();
	return new Set(
		select.columns.flatMap((column) => {
			const alias =
				column.kind === 'columnAlias'
					? column.alias
					: 'as' in column
						? column.as
						: undefined;
			return alias === undefined ? [] : [alias];
		}),
	);
}

export function explicitCteOutputNames(
	ctes: CteQueryIntent['ctes'],
): ReadonlyMap<string, ReadonlySet<string>> {
	return new Map(
		ctes.map((cte) => [
			cte.name,
			cte.kind === 'unnestCte'
				? new Set([
						...Object.keys(cte.columns),
						...(cte.indexColumn ? [cte.indexColumn] : []),
					])
				: explicitSelectNames(cte.kind === 'simpleCte' ? cte.query : cte.base),
		]),
	);
}

function getRegisteredProjection(
	registry: CteProjectionRegistry,
	name: string,
): ProjectionEnvelope | undefined {
	if (registry.size === 0) return undefined;
	return registry.get(name);
}

/** What the binding that a query reads keeps of its table's relations. */
export function bindingOf(query: QueryIntent, deps: AdapterCompilerDeps) {
	const source = deps.relationTargetProjections?.get(query.from);
	return {
		relations: source?.bindingRelations,
		besideWrite: source?.besideWrite,
		dialectCapabilities: deps.dialectCapabilities,
		resolveIncludeStrategy: deps.nqlBindingOutputSchemas
			? deps.resolveIncludeStrategy
			: undefined,
		declaredBindingTargets: deps.nqlBindingOutputSchemas !== undefined,
	};
}

/** The plan of a query over a name of the statement: a binding or a WITH. */
export function createPlanReportForQuery(
	query: QueryIntent,
	model: ModelIR | undefined,
	defaultFilters?: CompileOptions['defaultFilters'],
	classifySource?: (name: string) => 'local' | 'declared',
	binding?: {
		readonly relations: NqlBindingRelationFilterMetadata | undefined;
		readonly besideWrite: true | undefined;
		readonly dialectCapabilities: DialectCapabilities | undefined;
		readonly resolveIncludeStrategy?: AdapterCompilerDeps['resolveIncludeStrategy'];
		readonly declaredBindingTargets?: boolean;
	},
): PlanReport {
	// Only a binding keeps relations; another local name has none to include.
	const relations = binding?.relations;
	const included = query.include?.[0];
	if (binding?.besideWrite && included)
		throw new InvalidOperationError(
			'NQL relation read after a write',
			`'${included.relation}' of the binding '${query.from}' would be read as it was before the write, because both are in one statement. The write must run in an earlier statement.`,
		);
	const decisions =
		model && relations
			? createBindingIncludeDecisions(
					query,
					relations,
					model,
					binding.dialectCapabilities,
					binding.resolveIncludeStrategy,
					defaultFilters,
				)
			: [];
	const resolution = resolveReportIncludes(query, decisions, model, {
		...(defaultFilters && { defaultFilters }),
		skipRootDefaultFilter: true,
		...(relations && { rootIsBinding: true }),
		...(binding?.declaredBindingTargets &&
			relations && { declaredBindingTargets: true }),
		classifySource,
	});
	return markPlannedReport({
		rootTable: query.from,
		decisions: observeIncludeDecisions(decisions),
		warnings: [],
		ctes: [],
		intent: query,
		...(resolution.intent !== query && {
			executableIntent: resolution.intent,
		}),
		execution: resolution.execution,
		metadata: {
			planningTimeMs: 0,
			relationsAnalyzed: 0,
			isAmbiguous: false,
		},
	});
}

/**
 * How an issued intent is planned in the scope it is compiled in.
 *
 * - The plan made when it was issued is reused only when it was planned with
 *   no query-local name and this scope has none either.
 * - Otherwise its issuer plans it here (`planIn`), with the issuer's own plan
 *   options, relation hints and default filters, and the receiving compiler's strategies.
 * - An intent with a policy and no issuer plan (a raw CTE's outer query) is
 *   planned with that policy's filters; one with no policy, with the compile
 *   options' filters.
 */
export function issuedReadPlan(
	query: QueryIntent,
	deps: AdapterCompilerDeps,
	fallbackFilters: CompileOptions['defaultFilters'],
	hasRegisteredSource = false,
):
	| { readonly report: PlanReport }
	| { readonly filters: CompileOptions['defaultFilters'] } {
	const entry = getRelationalReadPolicy(query);
	if (entry === undefined) return { filters: fallbackFilters };
	const { bindingNames, scope } = deps;
	const scopeHasLocalNames =
		hasRegisteredSource ||
		(bindingNames?.size ?? 0) > 0 ||
		(scope?.sources.size ?? 0) > 0;
	const issued = scopeHasLocalNames ? undefined : getRelationalReadPlan(query);
	const report =
		issued ?? entry.planIn?.(sourceClassifier(bindingNames, scope), deps);
	// This entry comes from a compatible builder in the shared read registry.
	// The public direct-report entry point still checks local plan authority.
	if (report)
		return {
			report: isPlannedReport(report) ? report : markPlannedReport(report),
		};
	return { filters: entry.filters };
}

export function createPlanReportForCteQuery(
	query: QueryIntent,
	deps: AdapterCompilerDeps,
	hasRegisteredSource = false,
): PlanReport {
	const queryLocalSource =
		hasRegisteredSource || hasBindingName(deps.bindingNames, query.from);
	const classifySource = sourceClassifier(deps.bindingNames, deps.scope);
	const issued = issuedReadPlan(
		query,
		deps,
		deps.defaultFilters,
		hasRegisteredSource,
	);
	if ('report' in issued) return issued.report;
	if (queryLocalSource || deps.model.getTable(query.from) === undefined) {
		return createPlanReportForQuery(
			query,
			deps.model,
			issued.filters,
			classifySource,
			bindingOf(query, deps),
		);
	}
	return planInScope(
		query,
		deps.model,
		{
			...(issued.filters && { defaultFilters: issued.filters }),
			...(deps.dialectCapabilities !== undefined && {
				dialectCapabilities: deps.dialectCapabilities,
			}),
		},
		{ classifySource, ...includePlanningScope(deps) },
	);
}

function compileQueryEnvelope(
	query: QueryIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	registry: CteProjectionRegistry,
	checkPlan?: CtePlanCheck,
	cteName?: string,
): ProjectionEnvelope {
	const registeredSource = getRegisteredProjection(registry, query.from);
	const readDeps = withIssuedReadDeps(query, deps);
	const report = createPlanReportForCteQuery(
		query,
		readDeps,
		registeredSource !== undefined,
	);
	checkPlan?.(report, cteName);
	const compiled = compileSelectEnvelope(report, options, {
		...readDeps,
		relationTargetProjections: registry,
	});
	return compiled;
}

// ============================================================================
// compileRecursive
// ============================================================================

/**
 * Compile a recursive CTE plan to executable SQL.
 * Supports adjacency-list and edge-table traversal modes.
 * Extracted body of PgAdapter.compileRecursive().
 */
export function compileRecursive<T = unknown>(
	report: RecursivePlanReport,
	model: ModelIR,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
): CompiledQuery<T> {
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const schemaName = deps.schemaName;
	const state = createCompilerState();
	const intent = report.intent;
	// A report built without planRecursive reaches here too.
	assertRecursiveEmitNotSet(intent);
	const traversal = intent.traversal;

	const trackPath = intent.track?.path !== undefined;
	const trackDepth = intent.track?.depth !== undefined;

	// Older direct reports omit start.from; their anchor source is the node table.
	if (traversal.kind !== 'edge-table' && traversal.kind !== 'adjacency') {
		throw new Error(
			`PgAdapter.compileRecursive: Unsupported traversal kind '${traversal.kind}'`,
		);
	}
	const startTable = intent.start.from ?? traversal.nodeTable;

	if (startTable !== traversal.nodeTable) {
		throw new Error(
			`Recursive start.from '${startTable}' must match traversal.nodeTable '${traversal.nodeTable}'.`,
		);
	}

	// A report planRecursive issued carries start.where resolved (recursiveFilters.start).
	if (intent.start.where && !report.recursiveFilters?.start)
		throw new Error(
			"A recursive report's start.where reached the adapter without core's resolution; plan it with planRecursive() or the ORM.",
		);

	let config: RecursiveCteConfig;

	if (traversal.kind === 'edge-table') {
		const table = traversal.nodeTable;
		const pkColumn = traversal.nodeId;
		const ctx = {
			...deps,
			rootTable: table,
			...(schemaName !== undefined && { schema: schemaName }),
			maxRecursiveDepth: intent.maxDepth,
			compileCustomFnFilter: buildCustomFnFilter,
			compileNestedSelect: nestedSelectCompiler(options, deps),
		} as CompilerContext;

		// Get columns to select
		const startSelect = intent.start.select ?? [];
		const nodeIdColumn =
			intent.start.nodeIdExpr.kind === 'column'
				? intent.start.nodeIdExpr.name
				: pkColumn;
		const selectColumns = Array.from(
			new Set([nodeIdColumn, ...startSelect]),
		).map((column) =>
			resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'column',
					table,
					column,
				},
			),
		);
		const logicalSelectColumns = Array.from(
			new Set([nodeIdColumn, ...startSelect]),
		);

		// Edge-table traversal: join through a junction table
		const edgeFrom =
			traversal.direction === 'in' ? traversal.edgeTo : traversal.edgeFrom;
		const edgeTo =
			traversal.direction === 'in' ? traversal.edgeFrom : traversal.edgeTo;

		const base: RecursiveCteConfig = {
			cteAlias: queryLocal(intent.cteName),
			table: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'table',
					table,
				},
			),
			pkColumn: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'column',
					table,
					column: pkColumn,
				},
			),
			anchor: { mode: 'standalone' },
			isAncestors: false,
			maxDepth: intent.maxDepth,
			selectColumns,
			logicalTable: table,
			logicalSelectColumns,
			trackPath,
			usePg14Cycle: false,
			edgeTable: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'table',
					table: traversal.edgeTable,
				},
			),
			edgeFrom: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'column',
					table: traversal.edgeTable,
					column: edgeFrom,
				},
			),
			edgeTo: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'column',
					table: traversal.edgeTable,
					column: edgeTo,
				},
			),
			ctx,
		};

		// Add optional properties only when defined
		if (traversal.direction === 'both') {
			base.bidirectionalStrategy =
				traversal.edgeStorageHint === 'directed-only' ? 'union-all' : 'union';
		}

		config = base;
	} else if (traversal.kind === 'adjacency') {
		const table = traversal.nodeTable;
		const pkColumn = traversal.nodeId;
		const ctx = {
			...deps,
			rootTable: table,
			...(schemaName !== undefined && { schema: schemaName }),
			maxRecursiveDepth: intent.maxDepth,
			compileCustomFnFilter: buildCustomFnFilter,
			compileNestedSelect: nestedSelectCompiler(options, deps),
		} as CompilerContext;

		const startSelect = intent.start.select ?? [];
		const nodeIdColumn =
			intent.start.nodeIdExpr.kind === 'column'
				? intent.start.nodeIdExpr.name
				: pkColumn;
		const selectColumns = Array.from(
			new Set([nodeIdColumn, ...startSelect]),
		).map((column) =>
			resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'column',
					table,
					column,
				},
			),
		);
		const logicalSelectColumns = Array.from(
			new Set([nodeIdColumn, ...startSelect]),
		);

		// Adjacency-list traversal: self-referencing FK
		config = {
			cteAlias: queryLocal(intent.cteName),
			table: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'table',
					table,
				},
			),
			pkColumn: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'column',
					table,
					column: pkColumn,
				},
			),
			fkColumn: resolveDeclaredIdentifier(
				deps.declaredNames,
				deps.dbCasing ?? 'preserve',
				{
					kind: 'column',
					table,
					column: traversal.parentId,
				},
			),
			anchor: { mode: 'standalone' },
			isAncestors: traversal.direction === 'ancestors',
			maxDepth: intent.maxDepth,
			selectColumns,
			logicalTable: table,
			logicalSelectColumns,
			trackPath,
			usePg14Cycle: false,
			ctx,
		};
	} else {
		// Exhaustive check: both supported traversal kinds are handled above.
		const _exhaustive: never = traversal;
		throw new Error(
			`PgAdapter.compileRecursive: Unsupported traversal kind '${(_exhaustive as { kind: string }).kind}'`,
		);
	}

	// Build the recursive CTE
	if (report.recursiveFilters?.start)
		config.anchorWhere = compileResolvedCondition(
			report.recursiveFilters.start,
			config.ctx,
			state,
		);
	if (report.recursiveFilters?.anchor) {
		const predicate = compileResolvedCondition(
			report.recursiveFilters.anchor,
			config.ctx,
			state,
		);
		config.anchorWhere = config.anchorWhere
			? andExpr(config.anchorWhere, predicate)
			: predicate;
	}
	if (report.recursiveFilters?.step)
		config.stepWhere = compileResolvedCondition(
			report.recursiveFilters.step,
			config.ctx,
			state,
		);
	const { cte, extraCtes } = buildRecursiveCte(config);

	// Build final target list (include __depth and __path when tracked)
	const finalSelections: ProjectNamedFieldsSelection[] = [];
	const finalExpressions: ProjectNamedFieldsExpression[] = [];
	const finalTargets: Node[] = config.selectColumns.map((col: string) => {
		const outputKey = col;
		finalSelections.push({ inputKey: outputKey, outputKey });
		return {
			ResTarget: {
				val: {
					ColumnRef: {
						fields: [
							{ String: { sval: config.cteAlias } },
							{ String: { sval: outputKey } },
						],
					},
				},
				name: outputKey,
			},
		};
	});

	if (trackDepth) {
		const depthAlias = intent.track?.depth?.as ?? '__depth';
		finalExpressions.push({
			outputKey: depthAlias,
			reason: 'recursive depth tracker',
		});
		finalTargets.push({
			ResTarget: {
				val: {
					ColumnRef: {
						fields: [
							{ String: { sval: config.cteAlias } },
							{ String: { sval: '__depth' } },
						],
					},
				},
				name: depthAlias,
			},
		});
	}

	if (trackPath) {
		const pathAlias = intent.track?.path?.as ?? '__path';
		finalExpressions.push({
			outputKey: pathAlias,
			reason: 'recursive path tracker',
		});
		finalTargets.push({
			ResTarget: {
				val: {
					ColumnRef: {
						fields: [
							{ String: { sval: config.cteAlias } },
							{ String: { sval: '__path' } },
						],
					},
				},
				name: pathAlias,
			},
		});
	}

	// Assemble all CTEs (extra CTEs like __edges_bidir go first)
	const ctes: Node[] = [];
	if (extraCtes) {
		ctes.push(...extraCtes);
	}
	ctes.push(cte);

	// Build the final SELECT that uses the CTE
	const selectStmt: SelectStmt = {
		targetList: finalTargets,
		fromClause: [
			{
				RangeVar: {
					relname: config.cteAlias,
					inh: true,
					relpersistence: 'p',
				},
			},
		],
		withClause: {
			ctes,
			recursive: true,
		},
	};

	// Deparse AST to SQL
	const ast: Node = { SelectStmt: selectStmt };
	const sql = deparseQuoted(ast);
	const sourceEnv = fromModelColumns<T>({
		sql,
		parameters: state.parameters,
		table: config.logicalTable ?? config.table,
		columns: config.logicalSelectColumns ?? config.selectColumns,
		model,
		...(deps.declaredNames !== undefined && {
			declaredNames: deps.declaredNames,
		}),
	});
	const env = projectNamedFields<T>(sourceEnv, {
		sql,
		ast,
		parameters: state.parameters,
		selections: finalSelections,
		...(finalExpressions.length > 0 ? { expressions: finalExpressions } : {}),
	});

	return finalizeEnvelope<T>(env);
}

// ============================================================================
// compileCteQuery
// ============================================================================

/**
 * Compile a CTE query: simple, unnest-backed and raw recursive CTEs, then the
 * outer query, as one `SelectStmt` with a `WithClause` (ADR 0012).
 *
 * Each CTE body and the outer query are compiled with parameters from $1; each
 * subtree's `ParamRef` nodes are shifted in the tree by the parameters of the
 * CTEs before it, and the statement is deparsed once.
 *
 * Extracted body of PgAdapter.compileCteQuery().
 */
export function compileCteQuery<T = unknown>(
	intent: CteQueryIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	initialProjectionByName?: CteProjectionRegistry,
): CompiledQuery<T> {
	return finalizeEnvelope<T>(
		compileCteQueryEnvelope<T>(intent, options, deps, initialProjectionByName),
	);
}

export function compileCteDefinitions(
	intent: Pick<CteQueryIntent, 'ctes'>,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	initialProjectionByName?: CteProjectionRegistry,
	/**
	 * Sees the plan of each simple body (with its CTE's name) and of the outer
	 * query (with none) before it is compiled.
	 */
	checkPlan?: CtePlanCheck,
	assignmentSource?: {
		readonly name: string;
		readonly inputs: AssignmentInputs;
	},
	prepareProducer?: (query: QueryIntent, name: string) => QueryIntent,
) {
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const state = createCompilerState();

	// All parameters accumulated from all CTEs (in declaration order)
	const allCteParams: unknown[] = [];

	// 1. Build CTE nodes, accumulating parameters
	const cteNodes: Node[] = [];
	const cteProjectionByName = new Map<string, ProjectionEnvelope>(
		initialProjectionByName,
	);
	const isRecursive = intent.ctes.some((cte) => cte.kind === 'rawCte');
	const pendingNames = isRecursive
		? explicitCteOutputNames(intent.ctes)
		: undefined;
	const cteByName = new Map(intent.ctes.map((cte) => [cte.name, cte] as const));
	const previewing = new Set<string>();
	const previewed = new Set<string>();
	const builtCtes = new Set<string>();
	const previewForwardSource = (name: string): void => {
		if (
			pendingNames === undefined ||
			previewed.has(name) ||
			builtCtes.has(name)
		)
			return;
		const cte = cteByName.get(name);
		if (cte?.kind !== 'simpleCte') return;
		if (previewing.has(name))
			throw new Error(
				`Recursive binding '${name}' has an insoluble producer dependency.`,
			);
		previewing.add(name);
		try {
			previewForwardSource(cte.query.from);
			const names = new Set(deps.bindingNames);
			for (const other of pendingNames.keys()) {
				if (other !== name) names.add(other);
			}
			const compiled = compileQueryEnvelope(
				cte.query,
				options,
				withBindingProjectionScope(
					deps,
					names,
					cteProjectionByName,
					pendingNames,
				),
				cteProjectionByName,
			);
			const explicit = pendingNames.get(name) ?? new Set<string>();
			const sourcePending =
				cteProjectionByName.get(cte.query.from)?.pendingOutputNames !==
				undefined;
			const provisional =
				cte.query.select?.type === 'expressions' &&
				(sourcePending || pendingNames.has(name));
			cteProjectionByName.set(name, {
				...(provisional
					? projectNamedFields(compiled, {
							sql: compiled.sql,
							parameters: compiled.parameters,
							...(compiled.ast !== undefined && { ast: compiled.ast }),
							selections: [...explicit].map((key) => ({
								inputKey: key,
								outputKey: key,
							})),
							...(compiled.resultProjection !== undefined && {
								resultProjection: compiled.resultProjection,
							}),
						})
					: compiled),
				...(provisional && {
					pendingOutputNames: explicit,
				}),
			});
			previewed.add(name);
		} finally {
			previewing.delete(name);
		}
	};
	// Ordinary WITH only sees preceding declarations. The completed projections
	// stay authoritative when WITH RECURSIVE also exposes later names.
	let visibleCteDeps = withBindingProjectionScope(
		deps,
		deps.bindingNames,
		cteProjectionByName,
	);
	const bodyScope = (name: string): AdapterCompilerDeps => {
		if (pendingNames === undefined) return visibleCteDeps;
		const names = new Set(visibleCteDeps.bindingNames);
		for (const cteName of pendingNames.keys()) {
			if (cteName !== name) names.add(cteName);
		}
		return withBindingProjectionScope(
			visibleCteDeps,
			names,
			cteProjectionByName,
			pendingNames,
		);
	};

	for (const cte of intent.ctes) {
		validateIdentifier(cte.name, 'table');
		if (cte.kind === 'simpleCte') previewForwardSource(cte.query.from);
		if (cte.kind === 'rawCte') {
			previewForwardSource(cte.base.from);
			previewForwardSource(cte.step.from);
		}
		const emittedCteName = emittedBindName(queryLocal(cte.name));
		if (cte.kind === 'unnestCte') {
			// Unnest-backed CTE: its counter starts after the earlier CTEs' parameters
			const beforeUnnestParamCount = state.parameters.length;
			state.paramIndex = allCteParams.length;
			const source = deps.compileUnnestSource?.(cte, allCteParams.length + 1);
			const { node, declaredOutputs } = source
				? {
						node: commonTableExpression(emittedCteName, source.statement, {
							materialized: cte.materialized,
						}),
						declaredOutputs: source.declaredOutputs,
					}
				: buildUnnestCte(
						cte,
						state,
						assignmentSource?.name === cte.name
							? assignmentSource.inputs
							: undefined,
					);
			const cteParams =
				source?.parameters ?? state.parameters.slice(beforeUnnestParamCount);
			allCteParams.push(...cteParams);
			cteNodes.push(node);
			cteProjectionByName.set(
				emittedCteName,
				fromOutputDescriptors({
					sql: deparseQuoted(node),
					parameters: cteParams,
					declaredOutputs,
					columns: [
						...Object.keys(cte.columns),
						...(cte.indexColumn !== undefined ? [cte.indexColumn] : []),
					],
				}),
			);
		} else if (cte.kind === 'rawCte') {
			// Raw WITH RECURSIVE CTE: base UNION [ALL] step as one tree
			const bodyDeps = bodyScope(cte.name);
			const rawCteStepDeps = withBindingProjectionScope(
				bodyDeps,
				withBindingName(bodyDeps.bindingNames, queryLocal(cte.name)),
				cteProjectionByName,
				pendingNames,
			);
			const rawCte = buildRawCte(
				cte,
				bodyDeps,
				rawCteStepDeps,
				options,
				cteProjectionByName,
				pendingNames,
			);
			cteNodes.push(shiftParameters(rawCte.ast, allCteParams.length));
			allCteParams.push(...rawCte.params);
			cteProjectionByName.set(emittedCteName, rawCte.bindingProjection);
		} else if (cte.kind === 'simpleCte') {
			// Simple named subquery CTE: ctename AS (inner query tree)
			const innerCte = cte as SimpleCteIntent;
			const innerCompiled = compileQueryEnvelope(
				prepareProducer?.(innerCte.query, cte.name) ?? innerCte.query,
				options,
				bodyScope(cte.name),
				cteProjectionByName,
				checkPlan,
				cte.name,
			);
			assertNqlProjectionNames(innerCompiled.resultProjection);
			assertRelationalOutput(innerCompiled.hydrationPlan, 'Relational bodies');
			cteNodes.push(
				commonTableExpression(
					emittedCteName,
					shiftParameters(
						requireStatementAst(innerCompiled, `CTE '${cte.name}'`),
						allCteParams.length,
					),
					{ materialized: innerCte.materialized },
				),
			);
			allCteParams.push(...innerCompiled.parameters);
			cteProjectionByName.set(
				emittedCteName,
				preserveOneToOne(innerCompiled, {
					sql: innerCompiled.sql,
					parameters: innerCompiled.parameters,
					...(innerCompiled.ast !== undefined && { ast: innerCompiled.ast }),
					preserveHydrationPlan: false,
				}),
			);
		} else {
			const kind = (cte as { kind: string }).kind;
			throw new Error(
				`PgAdapter.compileCteQuery: Unsupported CTE kind '${kind}'`,
			);
		}
		const relationProof = deps.nqlBindingOutputSchemas?.get(
			cte.name,
		)?.relationFilters;
		const projection = cteProjectionByName.get(emittedCteName);
		if (relationProof && projection)
			cteProjectionByName.set(emittedCteName, {
				...projection,
				bindingRelations: relationProof,
			});
		builtCtes.add(cte.name);

		visibleCteDeps = withBindingProjectionScope(
			visibleCteDeps,
			withBindingName(visibleCteDeps.bindingNames, queryLocal(cte.name)),
			cteProjectionByName,
		);
	}
	return {
		cteNodes,
		allCteParams,
		cteProjectionByName,
		visibleCteDeps,
		isRecursive,
	};
}

export function compileCteQueryEnvelope<T = unknown>(
	intent: CteQueryIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	initialProjectionByName?: CteProjectionRegistry,
	checkPlan?: CtePlanCheck,
	assignmentSource?: {
		readonly name: string;
		readonly inputs: AssignmentInputs;
	},
	prepareProducer?: (query: QueryIntent, name: string) => QueryIntent,
): ProjectionEnvelope<T> {
	const {
		cteNodes,
		allCteParams,
		cteProjectionByName,
		visibleCteDeps,
		isRecursive,
	} = compileCteDefinitions(
		intent,
		options,
		deps,
		initialProjectionByName,
		checkPlan,
		assignmentSource,
		prepareProducer,
	);
	// 2. Compile outer query independently ($1, $2, ... relative to outer)
	const outerRegisteredSource = getRegisteredProjection(
		cteProjectionByName,
		intent.query.from,
	);
	const outerDeps = withIssuedReadDeps(intent.query, visibleCteDeps);
	const outerPlan = createPlanReportForCteQuery(
		intent.query,
		outerDeps,
		outerRegisteredSource !== undefined,
	);
	checkPlan?.(outerPlan, undefined);
	const outerCompiled = compileSelectEnvelope(outerPlan, options, {
		...outerDeps,
		relationTargetProjections: cteProjectionByName,
	});

	// 3. Shift the outer query's parameters after the CTEs' and attach the CTEs
	const ast = withLeadingCtes(
		shiftParameters(
			requireStatementAst(outerCompiled, 'the outer query of a CTE query'),
			allCteParams.length,
		),
		cteNodes,
		isRecursive,
	);
	const sql = deps.compilerDialect?.render(ast) ?? deparseQuoted(ast);
	const parameters = [...allCteParams, ...outerCompiled.parameters];
	return {
		...preserveOneToOne<T>(outerCompiled, { sql, parameters, ast }),
		localCteProjections: new Map(cteProjectionByName),
	};
}

// ============================================================================
// buildUnnestCte (internal)
// ============================================================================

/**
 * Build a CommonTableExpr AST node for an unnest-backed CTE.
 * Produces: CommonTableExpr { ctename: 'name', ctequery: SelectStmt {...} }
 * Extracted body of PgAdapter.buildUnnestCte().
 */
function buildUnnestCte(
	cte: UnnestCteIntent,
	state: ReturnType<typeof createCompilerState>,
	assignments?: AssignmentInputs,
): { node: Node; declaredOutputs: OutputDescriptor[] } {
	const columns = Object.keys(cte.columns);
	if (columns.length === 0)
		throw new InvalidOperationError(
			'withCte',
			`fromUnnest CTE '${cte.name}' has no columns`,
		);
	const nativeArrays: (readonly unknown[])[] = [];
	const inputs = columns.map((col) => {
		const operation = `fromUnnest ${cte.name}`;
		const type = requireParameterType(
			operation,
			col,
			cte.types && Object.hasOwn(cte.types, col) ? cte.types[col] : undefined,
		);
		const element = stripArraySuffix(validateDbType(type)).trimEnd();
		const pgBaseType = serialTransportType(element) ?? element;
		const colArray = cte.columns[col];
		if (!Array.isArray(colArray))
			throw new Error(`${operation}: column '${col}' must be an array.`);
		if (nonCommaDelimiterType(pgBaseType))
			throw new Error(
				`${operation}: column '${col}' uses a non-comma array delimiter. Use a typed SQL source with individual cells.`,
			);
		const json = isCatalogJsonTypeName(pgBaseType);
		const assignment = assignments?.get(col);
		const observed =
			assignment === undefined
				? colArray
				: Array.from(
						{ length: colArray.length },
						(_, index) => colArray[index],
					);
		if (!json && observed.some(Array.isArray))
			throw new Error(
				`${operation}: column '${col}' has an array cell. Use a JSON declaration for JSON cells or a typed SQL source for native array cells.`,
			);
		const values = json
			? Array.from({ length: observed.length }, (_, index) => {
					const cell = observed[index];
					return Array.isArray(cell)
						? serialiseJsonArray(cell, col, 'fromUnnest')
						: cell;
				})
			: observed;
		state.parameters.push(values);
		state.paramIndex++;
		nativeArrays.push(values);
		return {
			name: col,
			array: createTypeCastParamRef(
				state.paramIndex,
				pgBaseType,
				true,
				undefined,
				assignment,
			),
			declaredType: pgBaseType,
		};
	});

	if (assignments !== undefined) {
		for (const [index, column] of columns.entries()) {
			const assignment = assignments.get(column);
			if (assignment === undefined) continue;
			for (const cell of nativeArrays[index]!)
				validateJsonCollection(cell, assignment.column, assignment.operation);
		}
	}
	let ordinal = 'ordinality';
	for (let suffix = 1; Object.hasOwn(cte.columns, ordinal); suffix++)
		ordinal = `dbsp_ordinal_${suffix}`;
	const targets: Node[] = columns.map((col) => ({
		ResTarget: {
			val: sqlColumnRef(queryLocal(col), queryLocal('t')),
			name: col,
		},
	}));
	if (cte.indexColumn !== undefined) {
		targets.push({
			ResTarget: {
				val: binaryExpr(
					'-',
					sqlColumnRef(queryLocal(ordinal), queryLocal('t')),
					integerNode(1),
				),
				name: cte.indexColumn,
			},
		});
	}

	const guard = guardColumnArrayNulls(
		nativeArrays,
		inputs.map(({ array }) => array),
		() => `fromUnnest ${cte.name}`,
	);
	const cteSelectStmt: SelectStmt = {
		targetList: targets,
		fromClause: [
			unnestRange(
				't',
				inputs,
				cte.indexColumn === undefined ? undefined : ordinal,
				guard,
				'series',
			),
		],
	};

	return {
		node: commonTableExpression(
			emittedBindName(queryLocal(cte.name)),
			{ SelectStmt: cteSelectStmt },
			{ materialized: cte.materialized },
		),
		declaredOutputs: inputs.map(({ name, declaredType }) => ({
			outputKey: name,
			source: { kind: 'expression', reason: 'fromUnnest output', declaredType },
			shape: { kind: 'scalar', cardinality: 'one' },
		})),
	};
}

/**
 * Build a `name AS (base UNION [ALL] step)` CTE node for a raw recursive CTE.
 *
 * Strategy:
 *   1. Compile base QueryIntent independently → base tree + base params
 *   2. Compile step QueryIntent independently → step tree ($1-relative)
 *   3. Shift the step's ParamRefs after the base's, in the tree
 *   4. AND the depth guard into the step's WHERE, read from its tree
 *
 * The CTE's parameters are numbered from $1; compileCteQuery() shifts them.
 */
/**
 * In the non-recursive term, an unqualified FROM spelled like the CTE is a
 * self-reference PostgreSQL rejects. The base's table stays the declared
 * table: it is emitted qualified when a schema is known, refused otherwise.
 */
function assertBaseDoesNotReadItsOwnName(
	cteName: string,
	base: QueryIntent,
	deps: AdapterCompilerDeps,
	options: CompileOptions | undefined,
): void {
	if (base.batchValuesSource || (options?.schemaName ?? deps.schemaName))
		return;
	if (
		deps.model.getTable(base.from) === undefined ||
		sourceClassifier(deps.bindingNames, deps.scope)(base.from) === 'local'
	)
		return;
	const emitted = identifierText(
		resolveDeclaredIdentifier(deps.declaredNames, deps.dbCasing ?? 'preserve', {
			kind: 'table',
			table: base.from,
		}),
	);
	if (emitted === cteName)
		throw new Error(shadowedTableMessage(base.from, emitted));
}

function buildRawCte(
	cte: RawCteIntent,
	anchorDeps: AdapterCompilerDeps,
	stepDeps: AdapterCompilerDeps,
	options: CompileOptions | undefined,
	registry: CteProjectionRegistry,
	pendingNames?: ReadonlyMap<string, ReadonlySet<string>>,
): {
	ast: Node;
	params: readonly unknown[];
	projection: ProjectionEnvelope;
	bindingProjection: ProjectionEnvelope;
} {
	// Compile base (anchor) query
	const baseQuery = cte.base as QueryIntent;
	assertBaseDoesNotReadItsOwnName(cte.name, baseQuery, anchorDeps, options);
	// Inside the anchor the CTE's own name is not readable, yet PostgreSQL
	// resolves an unqualified table of that name to it: the scope records the
	// name so every declared scan of the anchor is checked against it.
	const anchorScope = anchorDeps.scope ?? queryScope();
	const authoredRead = anchorDeps.authoredRecursiveRead;
	const baseCompiled = compileQueryEnvelope(
		baseQuery,
		options,
		{
			...anchorDeps,
			scope: {
				...anchorScope,
				captures: new Set([...(anchorScope.captures ?? []), cte.name]),
			},
		},
		registry,
		authoredRead && ((report) => authoredRead.checkArm(cte, 'anchor', report)),
	);
	// The recursive name enters the step query with the anchor's projected
	// labels. A name-only binding cannot safely resolve `chain.name`.
	const stepProjectionRegistry = new Map(registry);
	stepProjectionRegistry.set(
		emittedBindName(queryLocal(cte.name)),
		baseCompiled,
	);
	const scopedStepDeps = withBindingProjectionScope(
		stepDeps,
		stepDeps.bindingNames,
		stepProjectionRegistry,
		pendingNames,
	);

	// Compile step (recursive) query
	const stepQuery = cte.step as QueryIntent;
	const issuedStepDeps = withIssuedReadDeps(stepQuery, scopedStepDeps);
	const stepPlan = createPlanReportForCteQuery(
		stepQuery,
		issuedStepDeps,
		getRegisteredProjection(stepProjectionRegistry, stepQuery.from) !==
			undefined,
	);
	authoredRead?.checkArm(cte, 'step', stepPlan);
	const rawStepCompiled = compileSelectEnvelope(
		stepPlan,
		options,
		issuedStepDeps,
	);

	const baseAst = requireStatementAst(
		baseCompiled,
		`the base of recursive CTE '${cte.name}'`,
	);
	const shiftedStepAst = shiftParameters(
		requireStatementAst(
			rawStepCompiled,
			`the step of recursive CTE '${cte.name}'`,
		),
		baseCompiled.parameters.length,
	);
	const allParams: unknown[] = [
		...baseCompiled.parameters,
		...rawStepCompiled.parameters,
	];
	let stepAst = shiftedStepAst;
	if (cte.maxDepth !== undefined) {
		const recursiveRange = recursiveStepRange(
			stepPlan,
			baseCompiled,
			stepProjectionRegistry,
		);
		allParams.push(cte.maxDepth);
		stepAst = withDepthGuard(
			shiftedStepAst,
			cte.depthColumn ?? 'depth',
			allParams.length,
			cte.name,
			recursiveRange ? queryLocal(recursiveRange.alias) : undefined,
		);
	}
	const stepSql = deparseQuoted(stepAst);
	const stepCompiled = preserveOneToOne(rawStepCompiled, {
		sql: stepSql,
		parameters: allParams,
		ast: stepAst,
	});

	const ast = commonTableExpression(
		emittedBindName(queryLocal(cte.name)),
		setOperationStatement(
			'union',
			cte.unionAll === true,
			authoredRead?.finishArms(cte, baseAst, stepAst) ?? baseAst,
			stepAst,
		),
	);
	const cteSql = deparseQuoted(ast);

	const merged = foldPositionalUnion([baseCompiled, stepCompiled], {
		sql: cteSql,
		parameters: allParams,
		reason: 'raw-recursive-cte-positional-merge',
	});
	return {
		ast,
		params: allParams,
		projection: merged,
		// The CTE relation binding takes the merged outputs: the anchor's labels,
		// with a `js` read type only where anchor and step agree.
		bindingProjection: preserveOneToOne(merged, {
			sql: cteSql,
			parameters: allParams,
			...(merged.ast !== undefined && { ast: merged.ast }),
			preserveHydrationPlan: false,
		}),
	};
}

function recursiveStepRange(
	plan: PlanReport,
	anchor: ProjectionEnvelope,
	bindings: CteProjectionRegistry,
): ResolvedRange | undefined {
	const execution = plan.execution;
	if (!execution) return;
	const isRecursive = (range: ResolvedRange) =>
		range.source === 'local' &&
		getRegisteredProjection(bindings, range.table) === anchor;
	// A batch can use the spelling of a CTE without reading that binding.
	if (
		!(plan.executableIntent ?? plan.intent)?.batchValuesSource &&
		isRecursive(execution.rootRange)
	)
		return execution.rootRange;
	const join = execution.joins.find(
		({ kind, range }) => kind !== 'values' && isRecursive(range),
	);
	if (join) return join.range;
	const findJoinedInclude = (
		includes: SelectExecution['includes'],
	): ResolvedRange | undefined => {
		for (const include of includes) {
			if (include.strategy !== 'join') continue;
			if (isRecursive(include.targetRange)) return include.targetRange;
			const child = findJoinedInclude(include.children);
			if (child) return child;
		}
	};
	return findJoinedInclude(execution.includes);
}

/** AND `"depthColumn" < $paramNumber` into a step's WHERE, read from its tree. */
function withDepthGuard(
	stepAst: Node,
	depthColumn: string,
	paramNumber: number,
	cteName: string,
	qualifier?: ReturnType<typeof queryLocal>,
): Node {
	const step = (stepAst as { SelectStmt?: SelectStmt }).SelectStmt;
	if (
		step === undefined ||
		(step.op !== undefined && step.op !== 'SETOP_NONE')
	) {
		throw new Error(
			`Cannot add the depth guard of recursive CTE '${cteName}': its step is not a plain SELECT.`,
		);
	}
	const guard = binaryExpr(
		'<',
		sqlColumnRef(queryLocal(depthColumn), qualifier),
		createParamRef(paramNumber),
	);
	return {
		SelectStmt: {
			...step,
			whereClause:
				step.whereClause !== undefined
					? andExpr(step.whereClause, guard)
					: guard,
		},
	};
}
