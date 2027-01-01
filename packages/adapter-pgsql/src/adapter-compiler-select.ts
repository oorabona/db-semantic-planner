import { lowerResolvedIncludes } from './resolved-include-decisions.js';
/**
 * SELECT compilation: converts PlanReport to CompiledQuery.
 * Extracted from PgAdapter.compile().
 *
 * @internal
 */

import {
	countDistinctRelationPathsByName,
	getDeclaringModel,
} from '@dbsp/core/internal';
import type {
	BatchValuesJoinPayload,
	CompiledQuery,
	CompileOptions,
	JoinIntent,
	ModelIR,
	OutputDescriptor,
	OutputValueShape,
	PlanReport,
	QueryIntent,
	ResolvedJoin,
	SelectExecution,
} from '@dbsp/types';
import { resolveOutputReadHandling } from '@dbsp/types';
import {
	type CursorRead,
	cursorReadRequested,
	getTrustedNqlRelationFilterFields,
	isPlannedReport,
	type Mutable,
	markPlannedReport,
} from '@dbsp/types/internal';
import type { Node } from '@pgsql/types';
import type { AdapterCompilerDeps } from './adapter-compiler-deps.js';
import { andExpr, sqlRangeVar } from './ast-helpers.js';
import {
	assertDeclaredTableNameable,
	type RelationBinding,
	rangeBinding,
	relationBinding,
	rootBinding,
	sourceBindingFor,
	sourceClassifier,
	withRanges,
} from './binding-registry.js';
import { guardColumnArrayNulls } from './column-array-null-guard.js';
import {
	aggregateProjectionIdentity,
	compiledProjectionLabels,
	rootProjectionLabels,
} from './column-metadata.js';
import {
	type CompilerOptions,
	compilePlan,
	PlanCompiler,
	type PlanDecision,
	type PrecompiledJoinDecision,
	type SimplifiedPlanReport,
} from './compiler.js';
import { requireParameterType, stripArraySuffix } from './compiler-utils.js';
import { serialTransportType, validateDbType } from './db-type.js';
import { declaredColumnName } from './declared-name-resolver.js';
import { type CompilerContext, createCompilerState } from './handlers/types.js';
import {
	planningNodeAtPath,
	resolveIncludePayloadShapes,
} from './include-payload-shape.js';
import { intentToDecisions } from './intent-to-decisions.js';
import {
	jsonAggColumnDescriptor,
	jsonAggContainerShape,
	resolveJsonAggColumnReadHandling,
} from './json-agg-read-handling.js';
import {
	isCatalogJsonTypeName,
	serialiseJsonArray,
} from './json-array-cells.js';
import { columnListRead, type ListRead } from './list-values.js';
import { type AssignmentInputs, createTypeCastParamRef } from './param-ref.js';
import {
	finalizeEnvelope,
	fromAstProjection,
	type ProjectionEnvelope,
	supplementOutputDescriptors,
} from './projection-envelope.js';
import { modelColumnReadSource } from './read-policy.js';
import { MAX_DEPTH_LIMIT } from './recursive/cte-compiler.js';
import {
	assertProjectedJsonContainerCanBeAggregated,
	requireRelationTargetColumn,
	resolveRelationTarget,
} from './relation-target-projection.js';
import {
	compileResolvedCondition,
	withIssuedReadDeps,
	withReadModel,
} from './resolved-condition-compiler.js';
import {
	identifierText,
	queryLocal,
	resolveDeclaredIdentifier,
} from './sql-identifier.js';
import { type StatementRange, StatementRanges } from './statement-ranges.js';
import { stableJson } from './transition/stable-json.js';
import { unnestRange } from './unnest-range.js';

/** Exact source/key duplicates have one SQL projection, including at the root. */
export function deduplicateRootProjection(
	intent: QueryIntent | undefined,
): QueryIntent | undefined {
	const select = intent?.select;
	if (!intent || !select) return intent;
	if (select.type === 'fields')
		return {
			...intent,
			select: { ...select, fields: [...new Set(select.fields)] },
		};
	if (select.type === 'aggregate') {
		const seen = new Set<string>();
		const aliased = new Map(
			select.aggregates
				.filter((aggregate) => aggregate.as !== undefined)
				.map((aggregate) => [
					aggregateProjectionIdentity(aggregate),
					aggregate,
				]),
		);
		return {
			...intent,
			select: {
				...select,
				...(select.fields !== undefined && {
					fields: [...new Set(select.fields)],
				}),
				aggregates: select.aggregates
					.map(
						(aggregate) =>
							aliased.get(aggregateProjectionIdentity(aggregate)) ?? aggregate,
					)
					.filter((aggregate) => {
						const identity = aggregateProjectionIdentity(aggregate);
						if (seen.has(identity)) return false;
						seen.add(identity);
						return true;
					}),
			},
		};
	}
	if (select.type !== 'expressions' || !Array.isArray(select.columns))
		return intent;
	const seen = new Set<string>();
	// As for builder aggregates: of two equal aggregates, the named one is kept,
	// so that its alias stays visible to ORDER BY.
	const aliasedAggregates = new Map(
		select.columns
			.filter((expr) => expr.kind === 'aggregate' && expr.as !== undefined)
			.map((expr) => [aggregateProjectionIdentity(expr), expr]),
	);
	return {
		...intent,
		select: {
			...select,
			columns: select.columns
				.map((expr) =>
					expr.kind === 'aggregate'
						? (aliasedAggregates.get(aggregateProjectionIdentity(expr)) ?? expr)
						: expr,
				)
				.filter((expr) => {
					const identity =
						expr.kind === 'column' || expr.kind === 'columnAlias'
							? stableJson([
									expr.column,
									expr.kind === 'column'
										? (expr.as ?? expr.column)
										: expr.alias,
								])
							: expr.kind === 'aggregate'
								? aggregateProjectionIdentity(expr)
								: stableJson(expr);
					if (seen.has(identity)) return false;
					seen.add(identity);
					return true;
				}),
		},
	};
}

export function batchValuesElementType(declaration: string): string {
	const element = stripArraySuffix(declaration).trimEnd();
	return serialTransportType(element) ?? element;
}

/** Establish the output authority of an unnest() range at the point it enters. */
function batchValuesBinding(
	alias: string,
	batch: BatchValuesJoinPayload,
): ReturnType<typeof relationBinding> {
	const columns = batch.ordinality ? [...batch.columns, 'ord'] : batch.columns;
	return relationBinding({
		qualifier: queryLocal(alias),
		kind: 'batch-values',
		reads: batch.alias,
		outputs: new Map(
			columns.map((column, index) => {
				const declaration =
					index < batch.columns.length
						? batch.types?.[index]?.trim()
						: undefined;
				return [
					queryLocal(column),
					{
						outputKey: queryLocal(column),
						logicalKey: column,
						source: {
							kind: 'expression',
							reason: 'BatchValues output',
							...(declaration && {
								declaredType: batchValuesElementType(declaration),
							}),
						},
						shape: { kind: 'scalar', cardinality: 'one' },
					},
				];
			}),
		),
	});
}

/** Root relations enter every SELECT scope before any JOIN/WHERE reference. */
function sourceBinding(
	rootTable: string,
	deps: AdapterCompilerDeps,
): ReturnType<typeof relationBinding> {
	return rootBinding(rootTable, deps.scope, () =>
		resolveDeclaredIdentifier(deps.declaredNames, deps.dbCasing ?? 'preserve', {
			kind: 'table',
			table: rootTable,
		}),
	);
}

// ============================================================================
// Compile-time type-name safety guard (covers forged BatchValuesRef vector)
// ============================================================================

/**
 * Validate a PostgreSQL type name at compile time using the adapter db-type guard.
 */
function assertSafeTypeName(typeName: string, colIndex: number): void {
	const raw = typeName.trim();
	if (raw.length === 0) {
		throw new Error(
			`BatchValues compile error: type name at column index ${colIndex} must not be empty.`,
		);
	}

	try {
		validateDbType(raw);
	} catch (error) {
		const reason = error instanceof Error ? ` ${error.message}` : '';
		throw new Error(
			`BatchValues compile error: unsafe type name '${typeName}' at column index ${colIndex}.${reason}`,
		);
	}
}

/**
 * Compile JoinIntent[] from a QueryIntent into PlanDecision[] of type 'join'.
 *
 * Two modes:
 * - Relation mode (no `on`): FK auto-resolved from model, like `include` but flat (no hydration).
 * - Table mode (`on` present): Explicit ON condition compiled from the resolved union.
 *
 * The resulting decisions are appended to `allDecisions` before `compilePlan()`.
 */

// ============================================================================
// Batch Values range builder (shared by JOIN and FROM cases)
// ============================================================================

type BatchValuesRangeFnResult = {
	rangeFunction: Node;
	params: unknown[];
};

/**
 * Build the batch range `(SELECT pg_catalog.unnest($1::type[]) AS col1, … [, … AS ord])
 * AS alias` (see `unnestRange`) from a BatchValuesJoinPayload.
 *
 * The returned `params` array contains the column data arrays in order, numbered
 * from `startParamIndex`. A BatchValues FROM places them first in the query; a
 * BatchValues join numbers them locally and compileJoinDecision offsets them.
 *
 * @param bv - The batch values payload (columns, data, types, alias, ordinality).
 * @param startParamIndex - The 1-based index for the first ParamRef ($N).
 *   FROM and JOIN callers start at `$1`; compileJoinDecision offsets join placeholders.
 */
function buildBatchValuesRangeFn(
	bv: import('@dbsp/types').BatchValuesJoinPayload,
	startParamIndex: number,
	aliasOverride?: string,
	describeBatch = () => `batch ${aliasOverride ?? bv.alias}`,
	assignments?: AssignmentInputs,
): BatchValuesRangeFnResult {
	const params: unknown[][] = [];
	let paramIdx = startParamIndex - 1;
	const effectiveAlias = aliasOverride ?? bv.alias;

	const unnestArgs: Node[] = bv.columns.map((col, i) => {
		const colArray: unknown[] = (bv.data[i] as unknown[]) ?? [];
		const type = requireParameterType('batchValues', col, bv.types?.[i]);
		assertSafeTypeName(type, i);
		const pgBaseType = batchValuesElementType(type);

		// A JavaScript array cell of a declared json/jsonb column is one JSON
		// value: bind its JSON text in a new array, the caller's arrays are
		// frozen (#1130).
		params.push(
			isCatalogJsonTypeName(pgBaseType)
				? colArray.map((cell) =>
						Array.isArray(cell)
							? serialiseJsonArray(cell, col, 'batchValues')
							: cell,
					)
				: colArray,
		);
		paramIdx++;
		return createTypeCastParamRef(
			paramIdx,
			pgBaseType,
			true,
			undefined,
			assignments?.get(col),
		);
	});

	const rangeFunction = unnestRange(
		effectiveAlias,
		bv.columns.map((name, index) => ({
			name,
			array: unnestArgs[index] as Node,
		})),
		bv.ordinality ? 'ord' : undefined,
		guardColumnArrayNulls(params, unnestArgs, describeBatch),
	);

	return { rangeFunction, params };
}

/**
 * Each join intent owns a contiguous run of resolved joins, in order: one per relation of a relation path,
 * one otherwise.
 */
function resolvedJoinsCoverIntents(
	joins: readonly JoinIntent[],
	resolved: readonly ResolvedJoin[],
): boolean {
	let position = 0;
	for (const [intentIndex, join] of joins.entries()) {
		const hops =
			join.relation !== undefined ? join.relation.split('.').length : 1;
		for (let hop = 0; hop < hops; hop++, position++)
			if (resolved[position]?.intentIndex !== intentIndex) return false;
	}
	return position === resolved.length;
}

function compileJoinIntents(
	joins: readonly JoinIntent[],
	execution: SelectExecution,
	schemaName: string | undefined,
	deps: AdapterCompilerDeps,
	rootBatch: BatchValuesJoinPayload | undefined,
	compilerDialect: AdapterCompilerDeps['compilerDialect'],
): PlanDecision[] {
	if (execution.joins.length === 0) return [];
	const rootTable = execution.rootRange.table;
	const rootBinding =
		rootBatch === undefined
			? sourceBinding(rootTable, deps)
			: batchValuesBinding(rootBatch.alias, rootBatch);

	const results: PlanDecision[] = [];
	// One local scope grows in execution order; each ON sees itself and prior joins.
	let joinScope = withRanges(deps.scope, [rootBinding]);
	const visible: StatementRange[] = [
		{ binding: rootBinding, written: [rootTable] },
	];
	for (const join of execution.joins) {
		const range = join.range;
		const bv =
			join.kind === 'values' ? joins[join.intentIndex]?.batchValues : undefined;
		if (join.kind === 'values' && !bv)
			throw new Error(`Join ${join.intentPath} has no values payload`);
		const binding = bv
			? batchValuesBinding(range.alias, bv)
			: rangeBinding(queryLocal(range.alias), range.table, deps.scope);
		joinScope = withRanges(joinScope, [binding]);
		visible.push({ binding, written: [range.alias] });
		const onContext: CompilerContext = {
			rootTable,
			currentAlias: rootBinding.qualifier,
			scope: joinScope,
			statementRanges: new StatementRanges([...visible]),
			...(schemaName !== undefined && { schema: schemaName }),
			dbCasing: deps.dbCasing ?? 'preserve',
			...(deps.declaredNames !== undefined && {
				declaredNames: deps.declaredNames,
			}),
			...(deps.relationTargetProjections !== undefined && {
				relationTargetProjections: deps.relationTargetProjections,
			}),
			...(deps.model !== undefined && { model: deps.model }),
			...(deps.dialectCapabilities !== undefined && {
				dialectCapabilities: deps.dialectCapabilities,
			}),
			...(compilerDialect && { compilerDialect }),
			maxRecursiveDepth: MAX_DEPTH_LIMIT,
		};
		const resolved = join;
		const alias = resolved.range.alias;

		if (alias === rootBinding.qualifier)
			throw new Error(`Query scope already binds qualifier '${alias}'.`);
		if (resolved.kind === 'relation' && !resolved.defaultFilter) {
			// A hop correlates on its own keys: the last hop of its prefix path.
			const pairs = resolved.path!.hops.at(-1)!.pairs;
			results.push({
				type: 'join',
				targetTable: resolved.range.table,
				alias,
				relationName: resolved.path!.logicalSegments.join('.'),
				sourceColumn: pairs.map((p) => p.fromColumn),
				targetColumn: pairs.map((p) => p.toColumn),
				joinType: resolved.type,
				...(resolved.sourceRange.id !== execution.rootRange.id && {
					sourceAlias: resolved.sourceRange.alias,
				}),
			});
		} else if (resolved.kind === 'values') {
			// ── BatchValues mode: (SELECT pg_catalog.unnest($N::type[]) AS col1, ...) AS alias ──
			// Compiles a batch-values join: the rarg is the batch subquery range
			// instead of a plain RangeVar.
			// Params start locally at $1; compileJoinDecision offsets both fragments.
			const bv = joins[resolved.intentIndex]?.batchValues;
			if (!bv)
				throw new Error(`Join ${resolved.intentPath} has no values payload`);
			const alias = resolved.range.alias;

			const { rangeFunction, params: bvParams } =
				compilerDialect?.compileBatchRange?.(bv, alias, 1) ??
				buildBatchValuesRangeFn(bv, 1, alias);

			// Compile the ON condition.
			// We use a minimal param state with paramIndex already advanced past bvParams
			// so that any ON condition params (rare for batch joins) get correct indices.
			// The ON params start at bvParams.length + 1 (1-indexed), after the
			// arrays: `$N` names the same value here and in the parameter list.
			const bvOnParamState = createCompilerState();
			bvOnParamState.parameters.push(...bvParams);
			bvOnParamState.paramIndex = bvParams.length;

			const onNode = compileResolvedCondition(
				resolved.on!,
				onContext,
				bvOnParamState,
			);

			// Combine bv unnest params + any ON condition params into batchValuesParams.
			// compileJoinDecision appends these together and offsets the batch range
			// and ON placeholders by the number of parameters already in the query.
			const allBvParams: unknown[] = bvOnParamState.parameters;

			results.push({
				type: 'join',
				targetTable: alias,
				alias,
				joinType: resolved.type,
				joinRarg: rangeFunction,
				joinOnNode: onNode,
				// Arrays and ON values share one local parameter sequence.
				batchValuesParams: allBvParams,
			});
		} else {
			// ── Table mode: explicit ON condition ─────────────────────────────
			// Compile the planned ON condition to an AST node.
			// ON conditions may include bound params; capture them with the precompiled
			// join so compiler.ts can merge them into the query's live param sequence.
			const paramState = createCompilerState();

			const tableAlias = resolved.range.alias;

			const conditions: Node[] = [];
			if (resolved.path) {
				for (const pair of resolved.path.hops.at(-1)!.pairs) {
					conditions.push(
						compileResolvedCondition(
							{
								kind: 'comparison',
								left: {
									kind: 'column',
									range: resolved.sourceRange,
									column: pair.fromColumn,
								},
								operator: 'eq',
								right: {
									kind: 'column',
									range: resolved.range,
									column: pair.toColumn,
								},
							},
							onContext,
							paramState,
						),
					);
				}
			}
			if (resolved.on)
				conditions.push(
					compileResolvedCondition(resolved.on, onContext, paramState),
				);
			if (resolved.defaultFilter)
				conditions.push(
					compileResolvedCondition(
						resolved.defaultFilter,
						onContext,
						paramState,
					),
				);
			const onNode =
				conditions.length === 1 ? conditions[0]! : andExpr(...conditions);

			// Store rarg + onNode separately — the 'join' case in compiler.ts wraps
			// from[0] as larg so multiple .join() calls chain correctly.
			const joinedSource = sourceBindingFor(
				deps.scope,
				queryLocal(resolved.range.table),
			);
			const joinedIsLocal = joinedSource !== undefined;
			const joinedName =
				joinedSource?.qualifier ??
				resolveDeclaredIdentifier(
					deps.declaredNames,
					deps.dbCasing ?? 'preserve',
					{ kind: 'table', table: resolved.range.table },
				);
			if (!joinedIsLocal)
				assertDeclaredTableNameable(
					resolved.range.table,
					joinedName,
					deps.scope,
					deps.bindingNames,
					schemaName !== undefined,
				);
			const joinedRangeVar = sqlRangeVar(
				joinedName,
				queryLocal(tableAlias),
				joinedIsLocal
					? undefined
					: schemaName === undefined
						? undefined
						: queryLocal(schemaName),
			);

			const joinDecision: PrecompiledJoinDecision = {
				type: 'join',
				targetTable: resolved.range.table,
				alias: tableAlias,
				// A filtered relation hop still answers to its relation path.
				...(resolved.path && {
					relationName: resolved.path.logicalSegments.join('.'),
				}),
				joinType: resolved.type,
				joinRarg: joinedRangeVar,
				joinOnNode: onNode,
				joinOnParams: paramState.parameters,
			};
			results.push(joinDecision);
		}
	}

	return results;
}

// ============================================================================
// Phase helpers — extracted from compileSelect for CC reduction
// ============================================================================

/** Visit the exact-path consumers retained in include decision trees. */
function* includeDecisions(
	decisions: readonly PlanDecision[],
): Generator<PlanDecision> {
	for (const decision of decisions) {
		if (decision.type !== 'includeStrategy') continue;
		yield decision;
		yield* includeDecisions(decision.children ?? []);
	}
}

function includedRelationPaths(
	decisions: readonly PlanDecision[],
): Set<string> {
	const paths = new Set<string>();
	for (const decision of includeDecisions(decisions)) {
		const path = decision.relationPath ?? decision.relationName;
		if (path) paths.add(path);
	}
	return paths;
}

type RelationColumnEntry = {
	col: string;
	alias?: string;
	defaultLabel?: boolean;
	nqlLabel?: boolean;
};

/**
 * Collect specific columns per relation from selectRelationColumn decisions.
 *
 * Key: full relation path (e.g. 'callee' for 1-hop, 'callee.file' for 2-hop).
 * This lets relationColumn('callee.file', 'path', 'fp') target the leaf
 * includeStrategy decision rather than the 1st-hop one.
 */
function buildRelationColumnsMap(
	decisions: PlanDecision[],
): Map<string, RelationColumnEntry[]> {
	const map = new Map<string, RelationColumnEntry[]>();
	for (const decision of includeDecisions(decisions)) {
		const requests = decision.resolvedInclude?.projectionRequests;
		const path = decision.relationPath ?? decision.relationName;
		if (requests?.length && path) map.set(path, [...requests]);
	}
	return map;
}

/**
 * Inject user-specified columns from relationColumnsMap into matching
 * includeStrategy decisions, then validate them against the model schema.
 */
function injectAndValidateRelationColumns(
	enrichedUnifiedDecisions: PlanDecision[],
	relationColumnsMap: Map<string, RelationColumnEntry[]>,
	model: import('@dbsp/types').ModelIR | undefined,
	deps: AdapterCompilerDeps,
): void {
	if (relationColumnsMap.size === 0) return;

	// Inject collected columns and aliases into matching includeStrategy decisions
	for (const d of includeDecisions(enrichedUnifiedDecisions)) {
		if (d.type === 'includeStrategy' && d.relationName) {
			const mapKey = (d.relationPath as string | undefined) ?? d.relationName;
			const entries = mapKey ? relationColumnsMap.get(mapKey) : undefined;
			if (entries) {
				const mut = d as Mutable<PlanDecision>;
				// columns: plain string array (preserves existing contract)
				mut.columns = entries.map((e) => e.col);
				mut.payloadColumnRequests = entries;
				// columnAliases: map col -> user alias (only non-trivial aliases)
				const aliasMap: Record<string, string> = {};
				mut.defaultRelationColumnLabels = Object.fromEntries(
					entries.map((e) => [e.col, e.defaultLabel === true]),
				);
				for (const { col, alias } of entries) {
					if (alias) aliasMap[col] = alias;
				}
				if (Object.keys(aliasMap).length > 0) {
					mut.columnAliases = aliasMap;
				}
			}
		}
	}

	// Validate injected columns exist in target table schema
	if (!model) return;
	for (const d of includeDecisions(enrichedUnifiedDecisions)) {
		if (
			d.type === 'includeStrategy' &&
			d.columns &&
			d.targetTable &&
			!(
				(d.columns as string[]).length === 1 &&
				(d.columns as string[])[0] === '*'
			)
		) {
			const local = resolveRelationTarget(queryLocal(d.targetTable), deps);
			if (local.cteName !== undefined) {
				for (const column of d.columns)
					if (column !== '*')
						requireRelationTargetColumn(
							local,
							queryLocal(column),
							'selected column',
							d.relationName,
						);
				continue;
			}
			const targetTable = model.getTable(d.targetTable as string);
			if (targetTable) {
				const validColumnNames = new Set(
					targetTable.columns.map((c) => c.name),
				);
				const invalid = (d.columns as string[]).filter(
					(c) => c !== '*' && !validColumnNames.has(c),
				);
				if (invalid.length > 0) {
					throw new Error(
						`Unknown column(s) ${invalid.map((c) => `'${c}'`).join(', ')} ` +
							`in relation '${d.relationName}' (table '${d.targetTable}'). ` +
							`Available: ${[...validColumnNames].join(', ')}`,
					);
				}
			}
		}
	}
}

/**
 * Set the auto-hydration prefix for join includes.
 *
 * Explicit relationColumn(..., as) aliases are preserved by columnAliases. For
 * fallback aliases, keep the historical relation-name prefix when that relation
 * name appears through a single include path; use the full relation-dotted path
 * when the same relation name appears through multiple paths.
 */
function applyJoinHydrationPrefixes(decisions: PlanDecision[]): void {
	const usages: Array<{ relationName: string; relationPath: string }> = [];
	for (const d of decisions) {
		if (
			d.type !== 'includeStrategy' ||
			d.choice !== 'join' ||
			!d.relationName
		) {
			continue;
		}
		const relationName = d.relationName as string;
		const relationPath = (d.relationPath as string | undefined) ?? relationName;
		usages.push({ relationName, relationPath });
	}

	const pathCountsByRelation = countDistinctRelationPathsByName(usages);
	for (const d of decisions) {
		if (
			d.type !== 'includeStrategy' ||
			d.choice !== 'join' ||
			!d.relationName
		) {
			continue;
		}
		const relationName = d.relationName as string;
		const relationPath = (d.relationPath as string | undefined) ?? relationName;
		const usesFullPath = (pathCountsByRelation.get(relationName) ?? 0) > 1;
		(d as Mutable<PlanDecision>).hydrationPrefix = usesFullPath
			? relationPath
			: relationName;
	}
}

/**
 * Enrich range operator decisions with `dataType` from the model.
 * Mutates `allDecisions` in place.
 */
function enrichRangeDecisions(
	allDecisions: PlanDecision[],
	model: import('@dbsp/types').ModelIR | undefined,
	rootTable: string,
): void {
	if (!model) return;
	for (let i = 0; i < allDecisions.length; i++) {
		const d = allDecisions[i];
		if (
			d &&
			d.type === 'where' &&
			(d.operator === 'contains' ||
				d.operator === 'containedBy' ||
				d.operator === 'overlaps')
		) {
			const tableName = d.table || rootTable;
			const table = model.getTable(tableName);
			if (table) {
				const col = table.columns.find((c) => c.name === d.column);
				if (col?.type.endsWith('range')) {
					allDecisions[i] = { ...d, dataType: col.type } as typeof d;
				}
			}
		}
	}
}

function jsonAggProjectedColumns(
	decision: PlanDecision,
	targetTable: string,
	model: ModelIR | undefined,
	deps?: AdapterCompilerDeps,
): readonly string[] | undefined {
	if (decision.emptyProjection === true) return [];
	const requested = decision.columns;
	const hasExplicitProjection =
		requested &&
		requested.length > 0 &&
		!(requested.length === 1 && requested[0] === '*');
	if (hasExplicitProjection) return requested;
	const projected = deps
		? resolveRelationTarget(queryLocal(targetTable), deps).outputs
		: undefined;
	if (projected !== undefined) return [...projected.keys()];

	const table = model?.getTable(targetTable);
	return table ? table.columns.map((column) => column.name) : requested;
}

function buildJsonAggOutputDescriptor(
	decision: PlanDecision,
	targetTable: string,
	model: ModelIR | undefined,
	deps?: AdapterCompilerDeps,
): OutputDescriptor | undefined {
	const relation = decision.relation ?? decision.relationName;
	if (!relation) return undefined;
	const shape = jsonAggContainerShape(decision.relationType);
	const columns = jsonAggProjectedColumns(decision, targetTable, model, deps);
	if (!columns || columns.length === 0) return undefined;
	const projected = deps
		? resolveRelationTarget(queryLocal(targetTable), deps).outputs
		: undefined;
	if (projected !== undefined) {
		for (const columnName of columns) {
			const descriptor = projected.get(columnName);
			if (!descriptor) continue;
			assertProjectedJsonContainerCanBeAggregated(
				resolveRelationTarget(queryLocal(targetTable), deps!),
				descriptor,
			);
			if (resolveOutputReadHandling({ ...descriptor, shape }).kind !== 'none') {
				return { ...descriptor, outputKey: `${relation}_json`, shape };
			}
		}
		return undefined;
	}
	const table = model?.getTable(targetTable);
	if (!table) return undefined;

	for (const columnName of columns) {
		if (columnName === '*') continue;
		const column = table.columns.find(
			(candidate) => candidate.name === columnName,
		);
		if (!column) continue;
		const descriptor = jsonAggColumnDescriptor(targetTable, column, shape);
		if (resolveJsonAggColumnReadHandling(targetTable, column, shape)) {
			return {
				...descriptor,
				outputKey: `${relation}_json`,
			};
		}
	}
	return undefined;
}

function buildJsonAggOutputDescriptors(
	decisions: readonly PlanDecision[],
	model: ModelIR | undefined,
	deps?: AdapterCompilerDeps,
): readonly OutputDescriptor[] {
	const descriptors: OutputDescriptor[] = [];
	for (const decision of decisions) {
		if (decision.type !== 'includeStrategy' || decision.choice !== 'json_agg') {
			continue;
		}
		const targetTable = decision.targetTable;
		const descriptor = targetTable
			? buildJsonAggOutputDescriptor(decision, targetTable, model, deps)
			: undefined;
		if (descriptor) descriptors.push(descriptor);
	}
	return descriptors;
}

function trustedRelationColumnShape(
	cardinality: 'one' | 'many' | undefined,
): OutputValueShape | undefined {
	if (cardinality === 'one') {
		return { kind: 'scalar', cardinality: 'one' };
	}
	if (cardinality === 'many') {
		return { kind: 'array', cardinality: 'many', aggregate: 'json_agg' };
	}
	return undefined;
}

function buildTrustedRelationColumnOutputDescriptor(
	decision: PlanDecision,
	model: ModelIR | undefined,
	deps: AdapterCompilerDeps,
): (OutputDescriptor & { readonly list?: ListRead }) | undefined {
	if (decision.type !== 'selectRelationColumn') return undefined;
	const trusted = getTrustedNqlRelationFilterFields(decision);
	if (trusted?.selectedColumn === undefined) return undefined;
	const shape = trustedRelationColumnShape(trusted.cardinality);
	if (shape === undefined) return undefined;
	const sourceTable = trusted.hops.at(-1)?.target ?? trusted.targetTable;
	const local = resolveRelationTarget(queryLocal(sourceTable), deps);
	const projected =
		local.outputs?.get(trusted.selectedColumn) ??
		local.outputsByLogicalKey?.get(trusted.selectedColumn);
	if (projected !== undefined && trusted.cardinality === 'one') {
		return {
			...projected,
			outputKey: decision.alias ?? projected.outputKey,
			logicalKey: decision.alias ?? projected.logicalKey,
		};
	}
	const table = model?.getTable(sourceTable);
	const column = table?.columns.find(
		(candidate) =>
			candidate.name === trusted.selectedColumn ||
			declaredColumnName(deps.declaredNames, sourceTable, candidate.name) ===
				trusted.selectedColumn,
	);
	if (table === undefined || column === undefined) return undefined;
	const source = modelColumnReadSource(table.name, column);
	const { js, readFamily } = source;
	// The values of a local relation are those of its body, not of the table.
	const list =
		shape.kind === 'array' &&
		local.cteName === undefined &&
		local.outputs === undefined
			? columnListRead(
					column,
					js && {
						table: source.table,
						column: source.column,
						js,
						...(readFamily && { readFamily }),
					},
				)
			: undefined;
	return {
		outputKey:
			decision.alias ??
			declaredColumnName(deps.declaredNames, table.name, column.name),
		logicalKey: decision.alias ?? column.name,
		source,
		shape,
		...(list && { list }),
	};
}

function buildTrustedRelationColumnOutputDescriptors(
	decisions: readonly PlanDecision[],
	model: ModelIR | undefined,
	deps: AdapterCompilerDeps,
): readonly OutputDescriptor[] {
	const descriptors: OutputDescriptor[] = [];
	for (const decision of decisions) {
		const descriptor = buildTrustedRelationColumnOutputDescriptor(
			decision,
			model,
			deps,
		);
		if (descriptor) descriptors.push(descriptor);
	}
	return descriptors;
}

function physicalScalarRelationColumnTarget(
	relationPath: string,
	rootTable: string,
	model: ModelIR | undefined,
): string | undefined {
	if (model === undefined) return undefined;
	const segments = relationPath.split('.').filter(Boolean);
	if (segments.length === 0) return undefined;

	let currentTable = rootTable;
	for (const segment of segments) {
		const relation = model.getRelation(`${currentTable}.${segment}`);
		if (
			relation === undefined ||
			relation.recursive !== undefined ||
			relation.cardinality !== 'one' ||
			(relation.type !== 'belongsTo' && relation.type !== 'hasOne')
		) {
			return undefined;
		}
		currentTable = relation.target;
	}
	return currentTable;
}

function buildPhysicalRelationColumnOutputDescriptor(
	decision: PlanDecision,
	rootTable: string,
	model: ModelIR | undefined,
	deps: AdapterCompilerDeps,
): OutputDescriptor | undefined {
	if (
		decision.type !== 'selectRelationColumn' ||
		decision.relation === undefined ||
		decision.column === undefined ||
		decision.column === '*' ||
		getTrustedNqlRelationFilterFields(decision) !== undefined
	) {
		return undefined;
	}

	const targetTable = physicalScalarRelationColumnTarget(
		decision.relation,
		rootTable,
		model,
	);
	if (targetTable) {
		const target = resolveRelationTarget(queryLocal(targetTable), deps);
		const descriptor =
			target.outputs?.get(decision.column) ??
			target.outputsByLogicalKey?.get(decision.column);
		if (descriptor) {
			return {
				...descriptor,
				outputKey: decision.alias ?? descriptor.outputKey,
				logicalKey:
					decision.alias ??
					(descriptor.source.kind === 'modelColumn'
						? descriptor.source.column
						: decision.column),
				shape: descriptor.shape,
			};
		}
	}
	const table = targetTable ? model?.getTable(targetTable) : undefined;
	const column = table?.columns.find(
		(candidate) =>
			candidate.name === decision.column ||
			declaredColumnName(deps.declaredNames, targetTable!, candidate.name) ===
				decision.column,
	);
	if (table === undefined || column === undefined) return undefined;

	return {
		outputKey:
			decision.alias ??
			declaredColumnName(deps.declaredNames, table.name, column.name),
		logicalKey: decision.alias ?? column.name,
		source: modelColumnReadSource(table.name, column),
		shape: { kind: 'scalar', cardinality: 'one' },
	};
}

function buildPhysicalRelationColumnOutputDescriptors(
	decisions: readonly PlanDecision[],
	rootTable: string,
	model: ModelIR | undefined,
	deps: AdapterCompilerDeps,
): readonly OutputDescriptor[] {
	const descriptors: OutputDescriptor[] = [];
	for (const decision of decisions) {
		const descriptor = buildPhysicalRelationColumnOutputDescriptor(
			decision,
			rootTable,
			model,
			deps,
		);
		if (descriptor) descriptors.push(descriptor);
	}
	return descriptors;
}

/**
 * Assemble the SimplifiedPlanReport from the compiled decisions and plan metadata.
 * Handles BatchValues FROM source construction and optional fields (existsWrap, lock, schema).
 */
function buildSimplifiedPlanReport(
	plan: PlanReport,
	allDecisions: PlanDecision[],
	schemaName: string | undefined,
	compilerDialect: AdapterCompilerDeps['compilerDialect'],
	describeBatch?: () => string,
	assignments?: AssignmentInputs,
): SimplifiedPlanReport {
	// BatchValues FROM source: the FROM clause is the batch subquery range.
	// Build the range and record params separately so compiler.ts can
	// inject them at the front of the parameter list.
	const bvFromSource = plan.intent?.batchValuesSource;
	const batchValuesFromFields = bvFromSource
		? (() => {
				const { rangeFunction, params } =
					compilerDialect?.compileBatchRange?.(
						bvFromSource,
						bvFromSource.alias,
						1,
					) ??
					buildBatchValuesRangeFn(
						bvFromSource,
						1,
						undefined,
						describeBatch,
						assignments,
					);
				return {
					batchValuesFromNode: rangeFunction,
					batchValuesFromParams: params,
					batchValuesFromAlias: bvFromSource.alias,
				};
			})()
		: {};

	return {
		rootTable: plan.rootTable,
		decisions: allDecisions,
		...(schemaName ? { schema: schemaName } : {}),
		...(plan.intent?.existsWrap ? { existsWrap: true } : {}),
		...(plan.intent?.countWrap ? { countWrap: true } : {}),
		...(plan.intent?.lock ? { lock: plan.intent.lock } : {}),
		...batchValuesFromFields,
	};
}

// ============================================================================
// compile (SELECT)
// ============================================================================

/** Public SELECT compilation requires authority from this loaded copy of dbsp (plan(), the ORM or NQL). */
export function assertPlannedReportAuthority(plan: PlanReport): void {
	if (!isPlannedReport(plan)) {
		throw new Error(
			'Adapter compilation requires a report planned by this loaded copy of dbsp (plan(), the ORM or NQL); plan the query with this loaded copy',
		);
	}
}

/**
 * Compile a PlanReport to a parameterised SELECT query.
 * Extracted body of PgAdapter.compile().
 */
export function compileSelectEnvelope<T = unknown>(
	plan: PlanReport,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
	nested?: NestedSelectScope,
	describeBatch?: () => string,
	cursorRead?: CursorRead,
	assignments?: AssignmentInputs,
): ProjectionEnvelope<T> {
	// Every route (direct compile, an NQL bundle's plan, internal callers)
	// compiles only a report this loaded copy planned, and only from its intent.
	assertPlannedReportAuthority(plan);
	if ((plan.executableIntent ?? plan.intent) === undefined)
		throw new Error('A select report without an intent reached the adapter.');
	// schemaName precedence (options > adapter ctor) is resolved in PgAdapter.buildCompileDeps; deps.schemaName is authoritative here
	const schemaName = deps.schemaName;

	const resolvedModelForCompiler = deps.model;
	if (
		[plan.intent, plan.executableIntent].some(
			(intent) =>
				intent !== undefined &&
				!resolvedJoinsCoverIntents(
					intent.joins ?? [],
					plan.execution?.joins ?? [],
				),
		)
	) {
		const error = new Error(
			'Planned joins require matching resolved execution joins',
		);
		error.name = 'InvalidResolvedJoinsError';
		throw error;
	}
	const executable = plan.executableIntent ?? plan.intent;
	const batchValuesSource = executable?.batchValuesSource;
	const batchBindings = [];
	if (batchValuesSource !== undefined)
		batchBindings.push(
			batchValuesBinding(batchValuesSource.alias, batchValuesSource),
		);
	for (const join of plan.execution?.joins ?? []) {
		if (join.kind !== 'values') continue;
		const batch = executable?.joins?.[join.intentIndex]?.batchValues;
		if (!batch)
			throw new Error(`Join ${join.intentPath} has no values payload`);
		batchBindings.push(batchValuesBinding(join.range.alias, batch));
	}
	// A local range alias can shadow a visible CTE qualifier. FROM lookups
	// still find the CTE through the parent scope's separate source registry.
	const compilerScope =
		batchBindings.length === 0
			? deps.scope
			: withRanges(deps.scope, batchBindings);
	const prepared = deps.prepareRead?.(plan, nested?.enclosingDialect);
	const compilerDialect = prepared?.dialect ?? deps.compilerDialect;
	const compilerOptions: CompilerOptions = {
		dbCasing: deps.dbCasing ?? 'preserve',
		...(compilerDialect && { compilerDialect }),
		...(deps.declaredNames !== undefined && {
			declaredNames: deps.declaredNames,
		}),
		...(schemaName && { schema: schemaName }),
		defaultPkColumnName: deps.defaultPk,
		deriveFkColumnName: deps.deriveFk,
		...(deps.bindingNames !== undefined && {
			bindingNames: deps.bindingNames,
		}),
		...(compilerScope !== undefined && { scope: compilerScope }),
		...(deps.relationTargetProjections !== undefined && {
			relationTargetProjections: deps.relationTargetProjections,
		}),
		...(deps.dialectCapabilities !== undefined && {
			dialectCapabilities: deps.dialectCapabilities,
		}),
		...(resolvedModelForCompiler != null && {
			model: resolvedModelForCompiler,
		}),
		compileNestedSelect: nestedSelectCompiler(options, deps),
	};

	const rootsResolved = plan.execution?.rootsResolved === true;
	const expressionConditions = plan.execution?.expressionConditions?.map(
		(entry) => ({
			intent: planningNodeAtPath(
				plan.executableIntent ?? plan.intent,
				entry.intentPath,
			) as import('@dbsp/types').WhereIntent,
			condition: entry.condition,
		}),
	);

	// Convert PlanReport (core) → SimplifiedPlanReport (pgsql compiler)
	// The core's plan.decisions contain observability data, not SQL instructions.
	// The actual query structure is in plan.intent (QueryIntent).
	//
	// execIntent: the intent the adapter should compile from.
	// plan.executableIntent holds the rewritten WHERE (EXISTS form) when the planner ran
	// the IN→EXISTS optimization, and a distinct copy of each repeated condition
	// occurrence that core resolved; plan.intent retains the original submitted
	// intent (observable via dump()). All SQL-generation paths below use execIntent so
	// that compiled SQL matches plan.decisions and core's per-occurrence resolutions.
	const execIntent = deduplicateRootProjection(executable);
	let hydrationPlan: PlanReport | undefined;
	// planForCompilation: a view of the plan where .intent is the executable intent.
	// Condition extraction still consumes executable WHERE until PR 3.
	// Includes consume execution nodes, independently of this intent view.
	// buildSimplifiedPlanReport also uses it for batchValuesSource / existsWrap / lock.
	const planForCompilation: PlanReport =
		plan.executableIntent !== undefined || prepared?.includePlan
			? { ...plan, ...prepared?.includePlan, intent: executable }
			: plan;
	let simplifiedPlan: SimplifiedPlanReport;

	if (execIntent) {
		const resolvedWhere = plan.execution?.where;
		const decisions = intentToDecisions(execIntent, plan.rootTable);

		const enrichedUnifiedDecisions = planForCompilation.execution
			? lowerResolvedIncludes(planForCompilation.execution, deps.defaultPk)
			: [];

		applyJoinHydrationPrefixes(enrichedUnifiedDecisions);

		// Deduplicate: remove selectRelationColumn decisions for relations
		// whose exact path is consumed by an include strategy.
		// Include handlers (json_agg, lateral, CTE, join) already compile the
		// relation's columns — emitting both would produce duplicate columns.
		// Standalone relation expressions (no matching include) are kept.
		const includedRelations = includedRelationPaths(enrichedUnifiedDecisions);

		if (includedRelations.size > 0) {
			// Collect specific columns from selectRelationColumn decisions and inject
			// them into matching includeStrategy decisions, then validate against schema.
			const relationColumnsMap = buildRelationColumnsMap(
				enrichedUnifiedDecisions,
			);
			injectAndValidateRelationColumns(
				enrichedUnifiedDecisions,
				relationColumnsMap,
				deps.model,
				deps,
			);
		}

		// Lower resolved joins; the intent is read only for values payloads.
		// These are non-hydrating SQL JOINs (flat result, no relation columns added).
		// joins are not affected by the IN→EXISTS WHERE optimization; execIntent and
		// plan.intent carry the same joins value.
		const joinIntentDecisions = plan.execution?.joins?.length
			? compileJoinIntents(
					execIntent.joins ?? [],
					plan.execution!,
					schemaName,
					deps,
					execIntent.batchValuesSource,
					execIntent.batchValuesSource ||
						plan.execution.rootRange.source === 'local' ||
						plan.execution.joins.some(
							({ kind, range }) =>
								kind === 'values' || range.source === 'local',
						)
						? compilerDialect
						: deps.compilerDialect,
				)
			: [];

		const includePayloads = resolveIncludePayloadShapes(
			enrichedUnifiedDecisions,
			planForCompilation,
			resolvedModelForCompiler,
			deps,
			(rootColumns) =>
				rootProjectionLabels(
					planForCompilation.intent?.select,
					rootColumns,
					includedRelations,
				),
			() => {
				// Lower the root projection through the SQL compiler before allocating
				// markers. Included relation columns are already owned by payload shapes.
				const withoutPayload = (d: PlanDecision): PlanDecision => {
					const relational: Mutable<PlanDecision> = {
						...d,
						columns: [],
						emptyProjection: false,
					};
					delete relational.payloadShape;
					if (d.children) relational.children = d.children.map(withoutPayload);
					return relational;
				};
				const projectionPlan: SimplifiedPlanReport = {
					rootTable: plan.rootTable,
					directConditions: true,
					...(plan.execution !== undefined && { resolvedExecution: true }),
					...(expressionConditions && { expressionConditions }),
					...(rootsResolved && { rootsResolved: true }),
					...(plan.execution?.expressionSubqueries && {
						expressionSubqueries: bindExpressionSubqueries(
							plan.executableIntent ?? plan.intent ?? execIntent,
							plan.execution.expressionSubqueries,
						),
					}),
					decisions: [
						...intentToDecisions(
							{
								type: 'select',
								from: plan.rootTable,
								...(execIntent.select && { select: execIntent.select }),
							},
							plan.rootTable,
						).filter(
							(d) =>
								d.type !== 'selectRelationColumn' ||
								!includedRelations.has(d.relation ?? ''),
						),
						...enrichedUnifiedDecisions.map(withoutPayload),
						...joinIntentDecisions,
					],
				};
				const projection = prepared?.dialect.includeJson
					? new PlanCompiler(compilerOptions).compileAst(projectionPlan)
					: compilePlan(projectionPlan, compilerOptions);
				return compiledProjectionLabels(
					projection.ast,
					plan.rootTable,
					resolvedModelForCompiler,
					deps.declaredNames,
				);
			},
		);
		prepared?.includePayloads?.(includePayloads);
		hydrationPlan =
			includePayloads.length > 0
				? markPlannedReport({
						...planForCompilation,
						intent: plan.intent,
						includePayloads,
						includePayloadsByNodeId: payloadsByNodeId(enrichedUnifiedDecisions),
					})
				: undefined;

		const deduplicatedDecisions =
			includedRelations.size > 0
				? decisions.filter((d) => {
						if (d.type === 'selectRelationColumn' && d.relation) {
							if (includedRelations.has(d.relation as string)) {
								return false; // covered by include strategy
							}
						}
						return true;
					})
				: decisions;

		// exists decisions are now inline inside deduplicatedDecisions (in their boolean
		// tree position), so we no longer spread them separately here.
		const allDecisions = [
			...deduplicatedDecisions,
			...enrichedUnifiedDecisions,
			...joinIntentDecisions,
		];

		// Enrich range operator decisions with dataType from model
		// Use deps.model as fallback so ORM queries through deps also get enriched.
		const rangeModel = deps.model;
		enrichRangeDecisions(allDecisions, rangeModel, plan.rootTable);

		// planForCompilation carries executableIntent as .intent, so
		// buildSimplifiedPlanReport reads batchValuesSource / existsWrap / lock
		// from the executable intent rather than the original.
		simplifiedPlan = buildSimplifiedPlanReport(
			planForCompilation,
			allDecisions,
			schemaName,
			compilerDialect,
			describeBatch,
			assignments,
		);
		simplifiedPlan = {
			...simplifiedPlan,
			directConditions: true,
			...(plan.execution !== undefined && { resolvedExecution: true }),
			...(expressionConditions && { expressionConditions }),
			...(rootsResolved && { rootsResolved: true }),
			...(plan.execution?.expressionSubqueries && {
				expressionSubqueries: bindExpressionSubqueries(
					plan.executableIntent ?? plan.intent ?? execIntent,
					plan.execution.expressionSubqueries,
				),
			}),
			...(execIntent.having && { rawHaving: execIntent.having }),
			...(cursorRead !== undefined && { cursorRead }),
			...(nested?.rootAlias !== undefined && { rootAlias: nested.rootAlias }),
			...(nested && {
				enclosingRanges: nested.enclosingRanges,
				enclosingBindings: nested.enclosingBindings,
			}),
		};
		if (resolvedWhere)
			simplifiedPlan = {
				...simplifiedPlan,
				resolvedWhere,
			};
	} else {
		throw new Error('A select report without an intent reached the adapter.');
	}

	const result = compilePlan(simplifiedPlan, compilerOptions);
	if (nested)
		assertScalarBodyArity(
			result.ast,
			sourceClassifier(deps.bindingNames, deps.scope)(plan.rootTable) ===
				'local'
				? undefined
				: (resolvedModelForCompiler?.getTable(plan.rootTable)?.columns.length ??
						1),
		);
	const baseEnv = fromAstProjection<T>({
		sql: result.sql,
		parameters: result.parameters,
		ast: result.ast,
		targetRecords: result.targetRecords,
		...(result.cursorSlots !== undefined && {
			cursorSlots: result.cursorSlots,
		}),
		...(result.pageSource !== undefined && { pageSource: result.pageSource }),
		rootTable: plan.rootTable,
		model: resolvedModelForCompiler,
		...(deps.relationTargetProjections !== undefined && {
			localSources: deps.relationTargetProjections,
		}),
		...(deps.declaredNames !== undefined && {
			declaredNames: deps.declaredNames,
		}),
		...(hydrationPlan ? { hydrationPlan } : {}),
	});
	// A count read returns its own `_count` only: no output of the inner read
	// describes it, whatever its name.
	if (simplifiedPlan.countWrap) return prepared?.complete(baseEnv) ?? baseEnv;
	const envelope = supplementOutputDescriptors(baseEnv, [
		...buildJsonAggOutputDescriptors(
			simplifiedPlan.decisions,
			resolvedModelForCompiler,
			deps,
		),
		...buildPhysicalRelationColumnOutputDescriptors(
			simplifiedPlan.decisions,
			plan.rootTable,
			resolvedModelForCompiler,
			deps,
		),
		...buildTrustedRelationColumnOutputDescriptors(
			simplifiedPlan.decisions,
			resolvedModelForCompiler,
			deps,
		),
	]);
	return prepared?.complete(envelope) ?? envelope;
}

export function compileSelect<T = unknown>(
	plan: PlanReport,
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
): CompiledQuery<T> {
	return finalizeEnvelope(
		compileSelectEnvelope(
			plan,
			options,
			deps,
			undefined,
			undefined,
			cursorReadRequested(options),
		),
	);
}

function payloadsByNodeId(
	decisions: readonly PlanDecision[],
): Readonly<Record<string, import('@dbsp/types').IncludePayloadShape>> {
	const result: Record<string, import('@dbsp/types').IncludePayloadShape> =
		Object.create(null);
	const visit = (items: readonly PlanDecision[]) => {
		for (const decision of items) {
			if (decision.resolvedInclude && decision.payloadShape)
				result[decision.resolvedInclude.nodeId] = decision.payloadShape;
			visit(decision.children ?? []);
		}
	};
	visit(decisions);
	return result;
}

/** Rebind resolved nested selects to authored expression objects by their planning path. */
function bindExpressionSubqueries(
	intent: QueryIntent,
	entries: NonNullable<SelectExecution['expressionSubqueries']>,
): NonNullable<SimplifiedPlanReport['expressionSubqueries']> {
	return entries.map((entry) => {
		const node = planningNodeAtPath(intent, entry.intentPath);
		const query = (node as { query: QueryIntent }).query;
		if (!query)
			throw new Error(`Missing expression subquery at ${entry.intentPath}`);
		return {
			expression: node as import('@dbsp/types').ExpressionIntent,
			select: entry.select,
		};
	});
}

/** How a nested select sits in its enclosing statement. */
export interface NestedSelectScope {
	readonly enclosingDialect?: AdapterCompilerDeps['compilerDialect'];
	/** Set when core's alias for the body differs from its table name. */
	readonly rootAlias?: string;
	/** The enclosing queries' ranges, innermost first. */
	readonly enclosingRanges: NonNullable<CompilerContext['enclosingRanges']>;
	/** Each range of the enclosing queries, and the body's own root, by core alias. */
	readonly enclosingBindings: ReadonlyMap<string, RelationBinding>;
}

/**
 * Compile core's nested select of a scalar subquery body with the root select
 * compiler, in the enclosing context: its alias, the enclosing ranges, the
 * same dependencies. Its parameters are numbered from $1.
 */
export function nestedSelectCompiler(
	options: CompileOptions | undefined,
	deps: AdapterCompilerDeps,
): NonNullable<CompilerContext['compileNestedSelect']> {
	return (select, parent) => {
		const range = select.execution.rootRange;
		const bodyDeps = withIssuedReadDeps(
			select.intent,
			withReadModel(deps, parent.model),
		);
		// Core names an enclosing range by its alias; the parent bound that range
		// to what its own FROM reads, and the body reads the same binding.
		const enclosingBindings = new Map(parent.enclosingBindings ?? []);
		for (const [alias, bound] of parent.scope?.ranges ?? [])
			enclosingBindings.set(alias, bound);
		// The names the caller gave the ranges of the enclosing statements.
		const named = new Map<string, StatementRange>();
		for (const statement of [
			...(parent.enclosingRanges ?? []),
			...(parent.statementRanges ? [parent.statementRanges] : []),
		])
			for (const known of statement.ranges)
				named.set(identifierText(known.binding.qualifier), known);
		// Core calls the root of the parent by its alias, or by its table.
		const parentRoot = parent.statementRanges?.root;
		if (parentRoot)
			for (const name of parentRoot.written) {
				if (!enclosingBindings.has(name))
					enclosingBindings.set(name, parentRoot.binding);
				if (!named.has(name)) named.set(name, parentRoot);
			}
		const enclosingRanges = select.enclosing.map(
			(scope, level) =>
				new StatementRanges(
					scope.map((enclosing, position) => {
						// A range a condition opened (a relation hop, a reduced body)
						// binds here.
						const binding =
							enclosingBindings.get(enclosing.alias) ??
							rangeBinding(
								queryLocal(enclosing.alias),
								enclosing.table,
								parent.scope,
							);
						enclosingBindings.set(enclosing.alias, binding);
						const path = select.enclosingPaths[level]?.[position];
						return {
							...(path === undefined
								? { written: [enclosing.alias] }
								: { written: [], path, included: true as const }),
							...named.get(enclosing.alias),
							binding,
							emittedAs: enclosing.alias,
							model: getDeclaringModel(enclosing),
						};
					}),
				),
		);
		// The body's own root, which a condition body inside it may correlate to.
		enclosingBindings.set(
			range.alias,
			range.alias === range.table &&
				sourceBindingFor(bodyDeps.scope, queryLocal(range.table)) === undefined
				? sourceBinding(range.table, bodyDeps)
				: rangeBinding(queryLocal(range.alias), range.table, bodyDeps.scope),
		);
		const envelope = compileSelectEnvelope(
			markPlannedReport({
				rootTable: select.intent.from,
				decisions: select.decisions,
				warnings: [],
				ctes: [],
				intent: select.intent,
				execution: select.execution,
				metadata: {
					planningTimeMs: 0,
					relationsAnalyzed: 0,
					isAmbiguous: false,
				},
			}),
			options,
			bodyDeps,
			{
				...(range.alias !== range.table && { rootAlias: range.alias }),
				...(parent.compilerDialect && {
					enclosingDialect: parent.compilerDialect,
				}),
				enclosingRanges,
				enclosingBindings,
			},
		);
		if (envelope.ast === undefined)
			throw new Error('A nested select produced no AST.');
		return {
			ast:
				parent.compilerDialect?.lowerScalarSubquery?.(
					envelope.ast,
					select.intent,
				) ?? envelope.ast,
			parameters: envelope.parameters,
		};
	};
}

/**
 * A scalar subquery yields one value: the target list the nested select
 * emits holds one column. A star stands for every column of the body's model
 * table (a body has no join); existsWrap emits one EXISTS target. A star over
 * a query-local source is not counted here: the outputs its projection names
 * are not the columns it emits (#1123), so PostgreSQL's own one-column check
 * applies to it.
 */
function assertScalarBodyArity(ast: Node, star: number | undefined): void {
	const targets =
		(ast as { SelectStmt?: { targetList?: readonly unknown[] } }).SelectStmt
			?.targetList ?? [];
	let columns = 0;
	for (const target of targets) {
		const fields = (
			target as { ResTarget?: { val?: { ColumnRef?: { fields?: unknown } } } }
		).ResTarget?.val?.ColumnRef?.fields;
		const last = Array.isArray(fields) ? fields.at(-1) : undefined;
		if (last === null || typeof last !== 'object' || !('A_Star' in last)) {
			columns += 1;
			continue;
		}
		if (star === undefined) return;
		columns += star;
	}
	if (columns !== 1)
		throw new Error(
			`scalar subquery body projects ${columns} columns; a scalar subquery yields one value.`,
		);
}
