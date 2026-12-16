import {
	assertRecursiveEmitNotSet,
	getRelationalReadPlan,
	getRelationalReadPolicy,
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
	ExpressionIntent,
	ModelIR,
	OutputDescriptor,
	PlanReport,
	QueryIntent,
	RawCteIntent,
	RecursivePlanReport,
	SelectIntent,
	SimpleCteIntent,
	UnnestCteIntent,
} from '@dbsp/types';
import type { Node, SelectStmt } from '@pgsql/types';
import type { AdapterCompilerDeps } from './adapter-compiler-deps.js';
import {
	compileSelectEnvelope,
	deduplicateRootProjection,
	nestedSelectCompiler,
} from './adapter-compiler-select.js';
import {
	binaryExpr,
	integerNode,
	sqlColumnRef,
	stringNode,
} from './ast-helpers.js';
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
} from './json-array-cells.js';
import { createParamRef, createTypeCastParamRef } from './param-ref.js';
import {
	finalizeEnvelope,
	foldPositionalUnion,
	fromModelColumns,
	fromOutputDescriptors,
	type ProjectionEnvelope,
	type ProjectNamedFieldsExpression,
	type ProjectNamedFieldsSelection,
	preserveOneToOne,
	projectNamedFields,
	sourceOutputKey,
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

export function createPlanReportForQuery(
	query: QueryIntent,
	model: ModelIR | undefined,
	defaultFilters?: CompileOptions['defaultFilters'],
	classifySource?: (name: string) => 'local' | 'declared',
): PlanReport {
	const resolution = resolveReportIncludes(query, [], model, {
		...(defaultFilters && { defaultFilters }),
		skipRootDefaultFilter: true,
		classifySource,
	});
	return markPlannedReport({
		rootTable: query.from,
		decisions: [],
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
 *   options, relation hints and default filters.
 * - An intent with a policy and no issuer plan (a raw CTE's outer query) is
 *   planned with that policy's filters; one with no policy, with the compile
 *   options' filters.
 */
export function issuedReadPlan(
	query: QueryIntent,
	bindingNames: AdapterCompilerDeps['bindingNames'],
	scope: AdapterCompilerDeps['scope'],
	fallbackFilters: CompileOptions['defaultFilters'],
	hasRegisteredSource = false,
):
	| { readonly report: PlanReport }
	| { readonly filters: CompileOptions['defaultFilters'] } {
	const entry = getRelationalReadPolicy(query);
	if (entry === undefined) return { filters: fallbackFilters };
	const scopeHasLocalNames =
		hasRegisteredSource ||
		(bindingNames?.size ?? 0) > 0 ||
		(scope?.sources.size ?? 0) > 0;
	const issued = scopeHasLocalNames ? undefined : getRelationalReadPlan(query);
	const report =
		issued ?? entry.planIn?.(sourceClassifier(bindingNames, scope));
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
		deps.bindingNames,
		deps.scope,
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
		{ classifySource },
	);
}

function dbOutputKey(name: string): string {
	// CTE projection labels are query-local, including labels that happen to
	// have the same spelling as a declared model column.
	return name;
}

function addSelection(
	selections: ProjectNamedFieldsSelection[],
	inputKey: string,
	outputKey: string,
): void {
	selections.push({ inputKey, outputKey });
}

function addExpression(
	expressions: ProjectNamedFieldsExpression[],
	outputKey: string | undefined,
	reason: string,
): void {
	if (outputKey === undefined) return;
	expressions.push({ outputKey, reason });
}

function addStarSelections(
	source: ProjectionEnvelope,
	selections: ProjectNamedFieldsSelection[],
): void {
	if (source.projection.kind === 'dropped') return;
	for (const outputKey of source.projection.outputs.keys()) {
		addSelection(selections, outputKey, outputKey);
	}
}

function aliasOutputKey(value: unknown): string | undefined {
	return typeof value === 'string' ? dbOutputKey(value) : undefined;
}

function expressionOutputKey(expr: ExpressionIntent): string | undefined {
	const record = expr as unknown as Record<string, unknown>;
	return aliasOutputKey(record.as ?? record.alias);
}

function buildCteProjectionShape(
	source: ProjectionEnvelope,
	select: SelectIntent | undefined,
	/** The name the body's FROM gives the source; a qualified ref may use it. */
	sourceName: string,
): {
	selections: ProjectNamedFieldsSelection[];
	expressions: ProjectNamedFieldsExpression[];
	preserveOneToOne: boolean;
} {
	if (
		!select ||
		typeof select !== 'object' ||
		!('type' in select) ||
		select.type === 'all'
	) {
		return { selections: [], expressions: [], preserveOneToOne: true };
	}

	const selections: ProjectNamedFieldsSelection[] = [];
	const expressions: ProjectNamedFieldsExpression[] = [];

	if (select.type === 'fields') {
		for (const field of select.fields) {
			if (field === '*') {
				addStarSelections(source, selections);
				continue;
			}
			const outputKey = sourceOutputKey(source, dbOutputKey(field));
			addSelection(selections, outputKey, outputKey);
		}
		return { selections, expressions, preserveOneToOne: false };
	}

	if (select.type === 'aggregate') {
		for (const field of select.fields ?? []) {
			const outputKey = sourceOutputKey(source, dbOutputKey(field));
			addSelection(selections, outputKey, outputKey);
		}
		for (const aggregate of select.aggregates) {
			addExpression(
				expressions,
				aliasOutputKey(aggregate.as),
				'aggregate projection has no raw column provenance',
			);
		}
		return { selections, expressions, preserveOneToOne: false };
	}

	for (const expr of select.columns) {
		const record = expr as unknown as Record<string, unknown>;
		switch (expr.kind) {
			case 'column': {
				const column = record.column;
				if (column === '*') {
					addStarSelections(source, selections);
					break;
				}
				if (typeof column !== 'string') {
					addExpression(
						expressions,
						expressionOutputKey(expr),
						'column projection could not be resolved',
					);
					break;
				}
				const inputKey = sourceOutputKey(source, dbOutputKey(column));
				addSelection(
					selections,
					inputKey,
					aliasOutputKey(record.as) ?? inputKey,
				);
				break;
			}
			case 'columnAlias': {
				const column = record.column;
				const alias = record.alias;
				if (typeof column !== 'string' || typeof alias !== 'string') {
					addExpression(
						expressions,
						expressionOutputKey(expr),
						'column alias projection could not be resolved',
					);
					break;
				}
				addSelection(
					selections,
					sourceOutputKey(source, dbOutputKey(column)),
					dbOutputKey(alias),
				);
				break;
			}
			case 'ref': {
				// `exprRef('raw.amount')` or `exprRef('amount')` reading the
				// source is a column of it; a ref to any other range stays an
				// expression.
				const column = sourceRefColumn(record.column, sourceName);
				const inputKey =
					column === undefined ? undefined : sourceProjectsKey(source, column);
				if (inputKey === undefined) {
					addExpression(
						expressions,
						expressionOutputKey(expr),
						'expression projection has no raw column provenance',
					);
					break;
				}
				addSelection(
					selections,
					inputKey,
					aliasOutputKey(record.as) ?? inputKey,
				);
				break;
			}
			default:
				addExpression(
					expressions,
					expressionOutputKey(expr),
					'expression projection has no raw column provenance',
				);
				break;
		}
	}

	return { selections, expressions, preserveOneToOne: false };
}

/** The column a ref names on the source, when it names the source at all. */
function sourceRefColumn(ref: unknown, sourceName: string): string | undefined {
	if (typeof ref !== 'string') return undefined;
	const dot = ref.indexOf('.');
	if (dot === -1) return ref;
	if (ref.slice(0, dot) !== sourceName) return undefined;
	const column = ref.slice(dot + 1);
	return column.includes('.') ? undefined : column;
}

/** The source label of `column`, when the source projects it. */
function sourceProjectsKey(
	source: ProjectionEnvelope,
	column: string,
): string | undefined {
	const key = sourceOutputKey(source, dbOutputKey(column));
	return source.projection.kind === 'known' &&
		source.projection.outputs.has(key)
		? key
		: undefined;
}

function projectCteQueryEnvelope<T = unknown>(
	source: ProjectionEnvelope<T>,
	query: QueryIntent,
	sql: string,
	parameters: readonly unknown[],
	hydrationPlan: PlanReport | undefined,
	ast: Node | undefined,
	resultProjection: ProjectionEnvelope['resultProjection'],
): ProjectionEnvelope<T> {
	const shape = buildCteProjectionShape(source, query.select, query.from);
	if (shape.preserveOneToOne) {
		return preserveOneToOne<T>(source, {
			sql,
			parameters,
			...(ast !== undefined ? { ast } : {}),
			...(hydrationPlan !== undefined ? { hydrationPlan } : {}),
			preserveHydrationPlan: false,
		});
	}
	return projectNamedFields<T>(source, {
		sql,
		parameters,
		...(ast !== undefined ? { ast } : {}),
		...(resultProjection !== undefined && {
			resultProjection:
				!query.existsWrap &&
				query.select?.type === 'fields' &&
				query.select.fields.length === 1 &&
				query.select.fields[0] === '*'
					? (source.resultProjection ?? resultProjection)
					: resultProjection,
		}),
		selections: shape.selections,
		expressions: shape.expressions,
		...(hydrationPlan !== undefined ? { hydrationPlan } : {}),
		preserveHydrationPlan: false,
	});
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
	if (registeredSource) {
		return projectCteQueryEnvelope(
			registeredSource,
			query,
			compiled.sql,
			compiled.parameters,
			compiled.hydrationPlan,
			compiled.ast,
			compiled.resultProjection,
		);
	}
	return compiled;
}

function rehomeQueryEnvelope(
	source: ProjectionEnvelope,
	query: QueryIntent,
	compiled: ProjectionEnvelope,
	sql: string,
	parameters: readonly unknown[],
	ast: Node,
): ProjectionEnvelope {
	return projectCteQueryEnvelope(
		source,
		query,
		sql,
		parameters,
		compiled.hydrationPlan,
		ast,
		compiled.resultProjection,
	);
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
		addSelection(finalSelections, outputKey, outputKey);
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
		addExpression(finalExpressions, depthAlias, 'recursive depth tracker');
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
		addExpression(finalExpressions, pathAlias, 'recursive path tracker');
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
	const sql = deparseQuoted({ SelectStmt: selectStmt });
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

export function compileCteQueryEnvelope<T = unknown>(
	intent: CteQueryIntent,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	initialProjectionByName?: CteProjectionRegistry,
	/**
	 * Sees the plan of each simple body (with its CTE's name) and of the outer
	 * query (with none) before it is compiled.
	 */
	checkPlan?: CtePlanCheck,
): ProjectionEnvelope<T> {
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
		const emittedCteName = emittedBindName(queryLocal(cte.name));
		if (cte.kind === 'unnestCte') {
			// Unnest-backed CTE: its counter starts after the earlier CTEs' parameters
			const beforeUnnestParamCount = state.parameters.length;
			state.paramIndex = allCteParams.length;
			const { node, declaredOutputs } = buildUnnestCte(cte, state);
			const cteParams = state.parameters.slice(beforeUnnestParamCount);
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
				innerCte.query,
				options,
				bodyScope(cte.name),
				cteProjectionByName,
				checkPlan,
				cte.name,
			);
			assertRelationalOutput(innerCompiled.hydrationPlan, 'Relational bodies');
			cteNodes.push(
				commonTableExpression(
					emittedCteName,
					shiftParameters(
						requireStatementAst(innerCompiled, `CTE '${cte.name}'`),
						allCteParams.length,
					),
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

		visibleCteDeps = withBindingProjectionScope(
			visibleCteDeps,
			withBindingName(visibleCteDeps.bindingNames, queryLocal(cte.name)),
			cteProjectionByName,
		);
	}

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
	const sql = deparseQuoted(ast);
	const parameters = [...allCteParams, ...outerCompiled.parameters];
	return outerRegisteredSource
		? projectCteQueryEnvelope<T>(
				outerRegisteredSource as ProjectionEnvelope<T>,
				intent.query,
				sql,
				parameters,
				outerCompiled.hydrationPlan,
				ast,
				outerCompiled.resultProjection,
			)
		: preserveOneToOne<T>(outerCompiled, { sql, parameters, ast });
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
		if (!json && colArray.some(Array.isArray))
			throw new Error(
				`${operation}: column '${col}' has an array cell. Use a JSON declaration for JSON cells or a typed SQL source for native array cells.`,
			);
		const values = json
			? Array.from({ length: colArray.length }, (_, index) => {
					const cell = colArray[index];
					return Array.isArray(cell)
						? serialiseJsonArray(cell, col, 'fromUnnest')
						: cell;
				})
			: colArray;
		state.parameters.push(values);
		state.paramIndex++;
		nativeArrays.push(values);
		return {
			name: col,
			array: createTypeCastParamRef(state.paramIndex, pgBaseType, true),
			declaredType: pgBaseType,
		};
	});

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
		node: {
			CommonTableExpr: {
				ctename: emittedBindName(queryLocal(cte.name)),
				ctequery: { SelectStmt: cteSelectStmt },
			},
		},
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
	const rawStepCompiled = compileSelectEnvelope(
		createPlanReportForCteQuery(
			stepQuery,
			issuedStepDeps,
			getRegisteredProjection(stepProjectionRegistry, stepQuery.from) !==
				undefined,
		),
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
		// Depth guard: "depthColumn" < $N, ANDed with the step's own WHERE
		allParams.push(cte.maxDepth);
		stepAst = withDepthGuard(
			shiftedStepAst,
			cte.depthColumn ?? 'depth',
			allParams.length,
			cte.name,
		);
	}
	const stepSql = deparseQuoted(stepAst);
	const stepRegisteredSource =
		stepQuery.from === cte.name
			? baseCompiled
			: getRegisteredProjection(stepProjectionRegistry, stepQuery.from);
	const stepCompiled = stepRegisteredSource
		? rehomeQueryEnvelope(
				stepRegisteredSource,
				stepQuery,
				rawStepCompiled,
				stepSql,
				allParams,
				stepAst,
			)
		: preserveOneToOne(rawStepCompiled, {
				sql: stepSql,
				parameters: allParams,
				ast: stepAst,
			});

	const ast = commonTableExpression(
		emittedBindName(queryLocal(cte.name)),
		setOperationStatement('union', cte.unionAll === true, baseAst, stepAst),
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

/** AND `"depthColumn" < $paramNumber` into a step's WHERE, read from its tree. */
function withDepthGuard(
	stepAst: Node,
	depthColumn: string,
	paramNumber: number,
	cteName: string,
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
		{ ColumnRef: { fields: [stringNode(depthColumn)] } },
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
