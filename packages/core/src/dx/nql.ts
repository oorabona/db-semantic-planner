import {
	copyDefaultFilters,
	getDefaultFilter,
	injectDefaultFilter,
} from '../default-filter-map.js';
import {
	validateRecursiveIncludeStrategy,
	validateRecursiveSetOperation,
} from '../planner.js';
import { recursivePredicateDecisions } from '../recursive-predicates.js';
import {
	observeIncludeDecisions,
	resolveReportIncludes,
} from '../resolved-includes.js';
import { assertUnsupportedNqlDefaultFilters } from './default-filter-refusals.js';
import { NON_SUBQUERY_BUILDER_BRAND } from './symbols.js';
/**
 * @fileoverview NQL template literal integration for type-safe queries (DX-040 Block 8).
 *
 * Provides a type-safe way to use NQL queries with explicit type annotation:
 * ```typescript
 * const users = await orm.nql<{ name: string; email: string }>`users | select name, email`.all();
 * ```
 *
 * Each non-raw `${value}` interpolation is converted into a generated NQL named
 * parameter (`:__p0`, `:__p1`, ...) and forwarded to the compiler through its
 * params map. Values never touch NQL source text. Use `nqlRaw()` only for trusted
 * dynamic NQL fragments that must participate in parsing, such as an ORDER BY
 * clause assembled from application-controlled choices.
 *
 * @module nql
 * @since DX-040
 */

import {
	type CompiledNqlQuery,
	isNqlInsertFromTableMissing,
	isNqlNotYetSupportedError,
	type NqlCompilerOptions,
	NqlLexer,
	compile as nqlCompile,
} from '@dbsp/nql';
import type {
	ColumnListInput,
	NqlBindingRelationFilterMetadata,
	NqlBindingVirtualRelation,
} from '@dbsp/types';
import { NotYetSupportedError, resolveJsonAggOrderKey } from '@dbsp/types';
import {
	explainUnsupportedNqlBindingIncludeHop,
	getTrustedNqlRelationFilterFields,
	inheritValueMarks,
	issuedValueMark,
	issueValue,
	markPlannedReport,
	NQL_BINDING_ORDERED,
	NQL_BINDING_PRODUCER,
	NQL_BINDING_SUBMITTED_SQL,
	NQL_COMPILED_READ_PLAN,
	NQL_INTERNAL_COMPILER_OPTIONS,
	NQL_PROGRAM_STATEMENTS,
	NQL_PROGRAM_STEP,
	type NqlBindingIncludeNodeShape,
	type NqlBindingIncludeRelationShape,
	type NqlBindingProducer,
	type NqlProgramStatements,
	type NqlProgramStepScope,
	SERVER_TEXT_ANSWER,
	type ServerTextAnswer,
	type ServerTextReceiver,
} from '@dbsp/types/internal';
import {
	type Adapter,
	assertConnectionAvailable,
	type CompiledQuery,
	type CompileOnlyAdapter,
	type CompileOptions,
	type DecodedJsonColumns,
	type Dump,
	type DumpMeta,
	type DumpSequenceStep,
	type ExplainRead,
	type ExplainReadOptions,
	executeCompiledQuery,
	executeCompiledQueryWithMeta,
	explainWith,
	type NqlRuntimeBinding,
	supportsTransactions,
} from '../adapter.js';
import type { DialectCapabilities } from '../dialects/index.js';
import type {
	IncludeIntent,
	MutationIntent,
	QueryIntent,
	WhereIntent,
} from '../intent-ast.js';
import type { ModelIR, RelationIR } from '../model-ir.js';
import type { PlanDecision, PlanReport } from '../planner.js';
import {
	includeStrategyOf,
	planInScope,
	resolveIncludeAuthority,
} from '../planner.js';
import { ExecutionError, InvalidOperationError } from './errors.js';
import { and } from './filters.js';
import {
	type HookErrorHandler,
	type HookStore,
	hasHooks,
	type ObserverErrorHandler,
	type QueryResultType,
	withReentrancyGuard,
} from './hooks.js';
import {
	copyMutationIntent,
	type MutationDump,
	runMutationWithHooks,
} from './mutation-builders.js';
import type { DumpMetaInput } from './query-builder-types.js';
import {
	type FixedRead,
	leftmostOperand,
	type PreparedRead,
	runReadWithHooks,
} from './read-with-hooks.js';
import { ResultHydrator } from './result-hydrator.js';

// ============================================================================
// Types
// ============================================================================

/**
 * NQL query builder with type-safe result.
 *
 * @typeParam T - The expected result row type
 */
export interface NqlBuilder<T> {
	/** Execute query and return all results */
	all(): Promise<T[]>;
	/** Execute query or mutation and discard any returned rows */
	run(): Promise<void>;
	/** Execute query and return first result or null */
	first(): Promise<T | null>;
	/** Get the IntentIR for debugging. Throws for CTE and set-operation queries. */
	toIntentIR(): QueryIntent | MutationIntent;
	/** Get the execution plan. Throws for mutations and CTE and set-operation queries. */
	plan(): PlanReport;
	/** Get full dump. Mutations return MutationDump without a plan. */
	dump(meta?: DumpMetaInput): Dump | MutationDump;
	/**
	 * Ask the database for the plan of the read `.all()` would send. The read
	 * runs only with `analyze: true`. A program that writes is refused.
	 */
	explain(
		options?: ExplainReadOptions & { readonly format?: 'text' },
	): Promise<string>;
	explain(options?: ExplainReadOptions): Promise<unknown>;
}

/**
 * NQL template tag function type.
 *
 * @example
 * ```typescript
 * orm.nql<{ name: string }>`users | select name`
 * ```
 */
export type NqlTag = <T>(
	strings: TemplateStringsArray,
	...values: unknown[]
) => NqlBuilder<T>;

declare const NQL_RAW_FRAGMENT_TYPE: unique symbol;

/**
 * Trusted NQL source fragment for `nql` template interpolation.
 *
 * Never wrap untrusted input in `nqlRaw()`: raw fragments are spliced verbatim
 * into NQL source and parsed as query structure.
 *
 * @public
 */
export interface NqlRawFragment {
	readonly fragment: string;
	readonly [NQL_RAW_FRAGMENT_TYPE]: true;
}

// ============================================================================
// Implementation
// ============================================================================

const NQL_RAW_FRAGMENT = Symbol('NqlRawFragment');

type RuntimeNqlRawFragment = NqlRawFragment & {
	readonly [NQL_RAW_FRAGMENT]: true;
};

interface GeneratedParamRange {
	readonly name: string;
	readonly start: number;
	readonly end: number;
}

interface AssembledNqlTemplate {
	readonly query: string;
	readonly params: Readonly<Record<string, unknown>>;
	readonly hasBoundParams: boolean;
	readonly sourceError: string | undefined;
}

type UnplannedNqlRead =
	| NonNullable<CompiledNqlQuery['cteQuery']>
	| NonNullable<CompiledNqlQuery['setOperation']>;

type CompiledNqlIntent =
	| {
			readonly kind: 'query';
			readonly bundle: CompiledNqlQuery;
			readonly intent: QueryIntent;
	  }
	| {
			readonly kind: 'mutation';
			readonly bundle: CompiledNqlQuery;
			readonly intent: MutationIntent;
	  }
	| {
			/**
			 * CTE and set-operation bundles are executable reads, but do not have a
			 * QueryIntent that the semantic planner can consume.
			 */
			readonly kind: 'unplannedRead';
			readonly bundle: CompiledNqlQuery;
			readonly intent: UnplannedNqlRead;
			/** The binds that the read uses, when the program writes before it. */
			readonly bindingDependencies?: readonly string[];
	  };

const UNPLANNED_NQL_READ_PLAN_ERROR =
	'NQL CTE and set-operation queries do not have execution plans.';

const UNPLANNED_NQL_READ_INTENT_ERROR =
	'NQL CTE and set-operation queries do not have IntentIR.';

const UNPLANNED_NQL_READ_PROGRAM_ERROR =
	'NQL CTE and set-operation queries are not supported after mutation or snapshot bindings.';

/** A final `with` or set operation, and what the program does before it. */
function unplannedNqlRead(
	bundle: CompiledNqlQuery,
	intent: UnplannedNqlRead,
): CompiledNqlIntent {
	const program = issuedValueMark(bundle, NQL_PROGRAM_STATEMENTS) as
		| NqlProgramStatements
		| undefined;
	if (program === undefined) return { kind: 'unplannedRead', bundle, intent };
	return {
		kind: 'unplannedRead',
		bundle: { ...bundle, nqlProgramSequence: program.before },
		intent,
		bindingDependencies: program.bindingDependencies,
	};
}

function unplannedReadStatement(
	intent: UnplannedNqlRead,
): Pick<CompiledNqlQuery, 'cteQuery' | 'setOperation'> {
	return intent.kind === 'cteQuery'
		? { cteQuery: intent }
		: { setOperation: intent };
}

function hasNqlBindings(bundle: CompiledNqlQuery): boolean {
	return (bundle.bindings?.size ?? 0) > 0;
}

function isBindingFinalQuery(bundle: CompiledNqlQuery): boolean {
	return (
		bundle.query !== undefined &&
		(bundle.bindings?.has(bundle.query.from) ?? false)
	);
}

function formatBindingRelationPath(path: string | readonly string[]): string {
	return typeof path === 'string' ? path : path.join('.');
}

function findBindingFinalRelationFilter(
	where: WhereIntent,
): string | undefined {
	switch (where.kind) {
		case 'and':
		case 'or':
			for (const condition of where.conditions) {
				const found = findBindingFinalRelationFilter(condition);
				if (found !== undefined) return found;
			}
			return undefined;
		case 'not':
			return findBindingFinalRelationFilter(where.condition);
		case 'relationFilter':
			if (getTrustedNqlRelationFilterFields(where) !== undefined) {
				return undefined;
			}
			return formatBindingRelationPath(where.relation);
		case 'exists':
		case 'notExists':
			return where.relation;
		case 'existsSubquery':
		case 'notExistsSubquery':
			return 'EXISTS subquery';
		default:
			return undefined;
	}
}

function bindingFinalIncludeError(
	bindingName: string,
	relation: string,
	reason: string,
): Error {
	return new Error(
		`NQL binding-final query '${bindingName}' cannot use relation include '${relation}' (ref-#192): ${reason}.`,
	);
}

function getBindingRelationMetadata(
	bundle: CompiledNqlQuery,
	bindingName: string,
): NqlBindingRelationFilterMetadata | undefined {
	return bundle.bindingOutputSchemas?.get(bindingName)?.relationFilters;
}

function getScalarBindingRelationsByName(
	metadata: NqlBindingRelationFilterMetadata | undefined,
): Map<string, NqlBindingVirtualRelation> {
	const relations = new Map<string, NqlBindingVirtualRelation>();
	for (const relation of metadata?.scalarRelations ?? []) {
		relations.set(relation.relation, relation);
	}
	return relations;
}

function bindingIncludeNodeShape(
	include: IncludeIntent,
): NqlBindingIncludeNodeShape {
	return include as unknown as NqlBindingIncludeNodeShape;
}

function virtualRelationIncludeShape(
	relation: NqlBindingVirtualRelation,
): NqlBindingIncludeRelationShape {
	const relationType = relation.relationType;
	const foreignKey =
		relationType === 'belongsTo'
			? relation.sourceColumn
			: relationType === 'hasOne' || relationType === 'hasMany'
				? relation.targetColumn
				: undefined;
	return {
		type: relationType,
		foreignKey,
		source: relation.sourceTable,
		target: relation.targetTable,
		...(relation.through !== undefined && { through: relation.through }),
		...(relation.throughTargetColumn !== undefined && {
			otherKey: relation.throughTargetColumn,
		}),
	};
}

const BINDING_INCLUDE_NODE_ONLY_RELATION: NqlBindingIncludeRelationShape = {
	type: 'hasMany',
	foreignKey: '__dbsp_binding_include_node__',
	source: '__dbsp_binding_include_source__',
	target: '__dbsp_binding_include_target__',
};

function assertSupportedBindingIncludeNodeShape(
	bindingName: string,
	rootIncludeRelation: string,
	include: IncludeIntent,
	reasonPrefix = '',
): void {
	const unsupportedReason = explainUnsupportedNqlBindingIncludeHop(
		include.relation,
		BINDING_INCLUDE_NODE_ONLY_RELATION,
		bindingIncludeNodeShape(include),
	);
	if (unsupportedReason) {
		throw bindingFinalIncludeError(
			bindingName,
			rootIncludeRelation,
			`${reasonPrefix}${unsupportedReason}`,
		);
	}
}

function bindingIncludeCoversRelationPath(
	include: IncludeIntent,
	segments: readonly string[],
): boolean {
	const [head, ...tail] = segments;
	if (!head || include.relation !== head) return false;
	if (tail.length === 0) return true;
	return (include.include ?? []).some((child) =>
		bindingIncludeCoversRelationPath(child, tail),
	);
}

function bindingIncludesCoverRelationPath(
	includes: readonly IncludeIntent[] | undefined,
	relationPath: string,
): boolean {
	const segments = relationPath.split('.');
	if (segments.some((segment) => segment.length === 0)) return false;
	return (includes ?? []).some((include) =>
		bindingIncludeCoversRelationPath(include, segments),
	);
}

function trustedBindingRelationColumnIsAdmitted(
	column: Extract<
		NonNullable<QueryIntent['select']>,
		{ readonly type: 'expressions' }
	>['columns'][number],
): boolean {
	if (column.kind !== 'relationColumn') return false;
	const trusted = getTrustedNqlRelationFilterFields(column);
	if (trusted?.selectedColumn === undefined) return false;
	const isDotted = column.relation.split('.').length > 1;
	if (trusted.cardinality === 'one') {
		return !isDotted || trusted.hops.length > 0;
	}
	const hasCompleteManyToManyProof =
		(trusted.relationType === 'manyToMany' ||
			trusted.relationType === 'belongsToMany') &&
		trusted.through !== undefined &&
		trusted.throughSourceColumn !== undefined &&
		trusted.throughTargetColumn !== undefined;
	return (
		trusted.cardinality === 'many' &&
		(trusted.relationType === 'hasMany' || hasCompleteManyToManyProof) &&
		!isDotted &&
		trusted.hops.length === 0
	);
}

function assertProvenBindingInclude(
	bindingName: string,
	include: IncludeIntent,
	provenRelations: ReadonlyMap<string, NqlBindingVirtualRelation>,
): NqlBindingVirtualRelation {
	const proven = provenRelations.get(include.relation);
	if (!proven) {
		throw bindingFinalIncludeError(
			bindingName,
			include.relation,
			'the relation is not in the binding proven virtual-relation set',
		);
	}
	const unsupportedReason = explainUnsupportedNqlBindingIncludeHop(
		include.relation,
		virtualRelationIncludeShape(proven),
		bindingIncludeNodeShape(include),
	);
	if (unsupportedReason) {
		throw bindingFinalIncludeError(
			bindingName,
			include.relation,
			unsupportedReason,
		);
	}
	return proven;
}

function getProvenBindingIncludes(
	intent: QueryIntent,
	metadata: NqlBindingRelationFilterMetadata | undefined,
): Map<string, NqlBindingVirtualRelation> {
	const provenRelations = getScalarBindingRelationsByName(metadata);
	const provenIncludes = new Map<string, NqlBindingVirtualRelation>();
	for (const include of intent.include ?? []) {
		const proven = assertProvenBindingInclude(
			intent.from,
			include,
			provenRelations,
		);
		provenIncludes.set(include.relation, proven);
	}
	return provenIncludes;
}

function assertBindingFinalQueryCanUseSyntheticPlan(
	intent: QueryIntent,
	bundle: CompiledNqlQuery,
): void {
	getProvenBindingIncludes(
		intent,
		getBindingRelationMetadata(bundle, intent.from),
	);
	const relationColumns =
		intent.select?.type === 'expressions'
			? intent.select.columns.flatMap((column) => {
					if (column.kind !== 'relationColumn') return [];
					if (
						column.column === '*' &&
						bindingIncludesCoverRelationPath(intent.include, column.relation)
					) {
						return [];
					}
					if (trustedBindingRelationColumnIsAdmitted(column)) {
						return [];
					}
					return [column.relation];
				})
			: [];
	const relationFilter = intent.where
		? findBindingFinalRelationFilter(intent.where)
		: undefined;
	const havingRelationFilter = intent.having
		? findBindingFinalRelationFilter(intent.having)
		: undefined;
	if (
		relationColumns.length > 0 ||
		(intent.joins?.length ?? 0) > 0 ||
		relationFilter !== undefined ||
		havingRelationFilter !== undefined
	) {
		throw new Error(
			`NQL binding-final query '${intent.from}' cannot select relation columns, use includes, joins, or relation filters. Relation planning requires a physical model table, not a CTE binding.`,
		);
	}
}

function createBindingIncludeDecision(
	intent: QueryIntent,
	include: IncludeIntent,
	relation: NqlBindingVirtualRelation,
	index: number,
	model: ModelIR,
	resolveStrategy?: CompileOnlyAdapter['resolveIncludeStrategy'],
	defaultFilters?: CompileOptions['defaultFilters'],
): PlanDecision {
	const relationType = relation.relationType as
		| 'belongsTo'
		| 'hasOne'
		| 'hasMany';
	const foreignKey =
		relationType === 'belongsTo'
			? relation.sourceColumn
			: relation.targetColumn;
	const parentKey =
		relationType === 'belongsTo'
			? relation.targetColumn
			: relation.sourceColumn;
	const targetTable = model.getTable(relation.targetTable);
	const targetOrder = targetTable
		? resolveJsonAggOrderKey(targetTable)
		: undefined;
	const declared =
		resolveStrategy &&
		findModelRelation(model, relation.sourceTable, relation.relation);
	const intentPath = `include[${index}]`;
	const requested =
		declared && resolveIncludeAuthority(declared, include, {}, intentPath);
	const choice =
		resolveStrategy && declared
			? resolveStrategy({
					relation: {
						...declared,
						source: intent.from,
						foreignKey,
						sourceKey: relation.sourceColumn,
						targetKey: relation.targetColumn,
					},
					include,
					output: 'nested',
					hasPerParentLimit: false,
					defaultFilter: defaultFilters?.[relation.targetTable],
					intentPath,
					relationPath: include.relation,
					parent: undefined,
					joinDropsData: false,
					requested,
				})
			: undefined;
	if (
		choice &&
		requested &&
		requested.strategy !== (choice.equivalentTo ?? choice.strategy)
	)
		throw bindingFinalIncludeError(
			intent.from,
			include.relation,
			`strategy '${requested.strategy}' was requested by ${requested.reason}`,
		);
	if (choice && relationType === 'hasMany' && choice.strategy !== 'json_agg')
		throw bindingFinalIncludeError(
			intent.from,
			include.relation,
			'use the json_agg strategy for a nested to-many relation',
		);

	return {
		id: `binding-include-${index}`,
		type: 'include-strategy',
		context: {
			sourceTable: intent.from,
			target: relation.targetTable,
			relation: relation.relation,
			relationType,
			foreignKey,
			parentKey,
			...(targetOrder &&
				targetOrder.columns.length > 0 && {
					targetOrderKey: targetOrder.columns,
				}),
			...(targetOrder?.fallback && { orderByFallback: true }),
			includeAlias: include.relation,
			intentPath,
			...(choice?.equivalentTo && { includeEquivalentTo: choice.equivalentTo }),
		},
		choice: choice?.strategy ?? 'json_agg',
		reasoning:
			choice?.reason ??
			'NQL binding-final include uses proven binding virtual relation metadata and the json_agg include pipeline.',
		alternatives: choice?.alternatives ?? [],
	};
}

function findModelRelation(
	model: ModelIR,
	sourceTable: string,
	relationName: string,
): RelationIR | undefined {
	return (
		model.getRelation(`${sourceTable}.${relationName}`) ??
		model
			.getRelationsFrom(sourceTable)
			.find((relation) => relation.name === relationName)
	);
}

function parentKeyForRelation(relation: RelationIR): ColumnListInput {
	if (relation.type === 'belongsTo') return relation.targetKey;
	return relation.sourceKey;
}

function assertSupportedBindingIncludeHop(
	bindingName: string,
	rootIncludeRelation: string,
	relationName: string,
	relation: NqlBindingIncludeRelationShape,
	include: IncludeIntent,
	reasonPrefix = '',
): void {
	const unsupportedReason = explainUnsupportedNqlBindingIncludeHop(
		relationName,
		relation,
		bindingIncludeNodeShape(include),
	);
	if (unsupportedReason) {
		throw bindingFinalIncludeError(
			bindingName,
			rootIncludeRelation,
			`${reasonPrefix}${unsupportedReason}`,
		);
	}
}

function assertSupportedBindingTailIncludeTree(
	bindingName: string,
	rootInclude: IncludeIntent,
	sourceTable: string,
	includes: readonly IncludeIntent[],
	model: ModelIR,
): void {
	for (const include of includes) {
		assertSupportedBindingIncludeNodeShape(
			bindingName,
			rootInclude.relation,
			include,
			'tail ',
		);
		const relation = findModelRelation(model, sourceTable, include.relation);
		if (!relation) {
			throw bindingFinalIncludeError(
				bindingName,
				rootInclude.relation,
				`tail relation '${include.relation}' is not declared on table '${sourceTable}'`,
			);
		}
		assertSupportedBindingIncludeHop(
			bindingName,
			rootInclude.relation,
			include.relation,
			relation,
			include,
			'tail ',
		);
		assertSupportedBindingTailIncludeTree(
			bindingName,
			rootInclude,
			relation.target,
			include.include ?? [],
			model,
		);
	}
}

function rebaseBindingTailIntentPath(
	intentPath: string | undefined,
	includeIndex: number,
): string {
	return `include[${includeIndex}]${intentPath ? `.${intentPath}` : ''}`;
}

function createBindingTailIncludeDecisions(
	bindingName: string,
	include: IncludeIntent,
	firstHopRelation: NqlBindingVirtualRelation,
	includeIndex: number,
	model: ModelIR,
	firstHopUsesJoin: boolean,
	resolveStrategy?: CompileOnlyAdapter['resolveIncludeStrategy'],
	defaultFilters?: CompileOptions['defaultFilters'],
): PlanDecision[] {
	const nestedIncludes = include.include ?? [];
	if (nestedIncludes.length === 0) return [];
	assertSupportedBindingTailIncludeTree(
		bindingName,
		include,
		firstHopRelation.targetTable,
		nestedIncludes,
		model,
	);

	const tailPlan = planInScope(
		{
			type: 'select',
			from: firstHopRelation.targetTable,
			include: nestedIncludes,
		},
		model,
		resolveStrategy && defaultFilters ? { defaultFilters } : {},
		resolveStrategy
			? {
					resolveIncludeStrategy: (request, override) =>
						resolveStrategy(
							firstHopUsesJoin && request.parent === undefined
								? { ...request, parent: { strategy: 'join', output: 'nested' } }
								: request,
							override,
						),
				}
			: { includesAs: 'json_agg' },
	);

	return tailPlan.decisions
		.filter((decision) => decision.type === 'include-strategy')
		.map((decision, tailIndex) => {
			const nodes = (
				items: readonly import('@dbsp/types').ResolvedIncludeNode[],
			): readonly import('@dbsp/types').ResolvedIncludeNode[] =>
				items.flatMap((node) => [node, ...nodes(node.children)]);
			const node = nodes(tailPlan.execution?.includes ?? []).find(
				(node) => node.nodeId === decision.context.nodeId,
			);
			const sourceTable = node?.sourceRange.table;
			const relationName = node?.relationName;
			if (!relationName || !sourceTable) {
				throw bindingFinalIncludeError(
					bindingName,
					include.relation,
					'tail include planning produced a decision without a relation name',
				);
			}
			const relation = node?.path.relations[0];
			if (!relation) {
				throw bindingFinalIncludeError(
					bindingName,
					include.relation,
					`tail relation '${relationName}' is not declared on table '${sourceTable}'`,
				);
			}
			assertSupportedBindingIncludeHop(
				bindingName,
				include.relation,
				relationName,
				relation,
				{ relation: relationName },
				'tail ',
			);
			const baseContext = { ...decision.context };
			delete (baseContext as { foreignKey?: unknown }).foreignKey;
			delete (baseContext as { parentKey?: unknown }).parentKey;
			delete (baseContext as { targetOrderKey?: unknown }).targetOrderKey;
			delete (baseContext as { orderByFallback?: unknown }).orderByFallback;
			const parentKey = parentKeyForRelation(relation);
			const targetOrder = node
				? {
						columns: node.ordering.fallback,
						fallback: node.ordering.usesFallback,
					}
				: undefined;
			return {
				...decision,
				id: `binding-include-${includeIndex}-tail-${tailIndex}`,
				...(!resolveStrategy && {
					choice: 'json_agg',
					alternatives: [],
					reasoning:
						'NQL binding-final tail include uses real-table relation metadata and is forced through the json_agg include pipeline.',
				}),
				context: {
					...baseContext,
					sourceTable: relation.source,
					target: relation.target,
					relation: relation.name,
					relationType: relation.type,
					...(relation.foreignKey !== undefined && {
						foreignKey: relation.foreignKey,
					}),
					// Leave parentKey absent when RelationIR does not specify it; the
					// shared relation-key resolver supplies the referenced table's declared primary key.
					...(parentKey !== undefined && { parentKey }),
					...(targetOrder &&
						targetOrder.columns.length > 0 && {
							targetOrderKey: targetOrder.columns,
						}),
					...(targetOrder?.fallback && { orderByFallback: true }),
					intentPath: rebaseBindingTailIntentPath(
						decision.context.intentPath,
						includeIndex,
					),
				},
			};
		});
}

/** How to read the includes of a query over a binding, from the relations that the binding keeps. */
export function createBindingIncludeDecisions(
	intent: QueryIntent,
	relations: NqlBindingRelationFilterMetadata | undefined,
	model: ModelIR,
	dialectCapabilities?: DialectCapabilities,
	resolveStrategy?: CompileOnlyAdapter['resolveIncludeStrategy'],
	defaultFilters?: CompileOptions['defaultFilters'],
): PlanDecision[] {
	if (!intent.include?.length) return [];
	const provenIncludes = getProvenBindingIncludes(intent, relations);
	return intent.include.flatMap((include, index) => {
		if (!resolveStrategy && dialectCapabilities?.supportsJsonAgg === false) {
			throw bindingFinalIncludeError(
				intent.from,
				include.relation,
				'JSON aggregation for binding includes is not supported by this adapter',
			);
		}
		const proven = provenIncludes.get(include.relation);
		if (!proven) {
			throw bindingFinalIncludeError(
				intent.from,
				include.relation,
				'include relation proof was not emitted by the binding compiler',
			);
		}
		const firstHopDecision = createBindingIncludeDecision(
			intent,
			include,
			proven,
			index,
			model,
			resolveStrategy,
			defaultFilters,
		);
		return [
			firstHopDecision,
			...createBindingTailIncludeDecisions(
				intent.from,
				include,
				proven,
				index,
				model,
				firstHopDecision.choice === 'join',
				resolveStrategy,
				defaultFilters,
			),
		];
	});
}

export function createBindingFinalPlan(
	intent: QueryIntent,
	programBundle: CompiledNqlQuery,
	model: ModelIR,
	dialectCapabilities?: DialectCapabilities,
	defaultFilters?: import('./schema.js').DefaultFilters,
	/** The bindings the statement depends on; the plan sees what it emits. */
	bindingDependencies?: readonly string[],
): PlanReport {
	const bundle = statementVisibleBundle(
		programBundle,
		model,
		bindingDependencies,
	);
	assertBindingFinalQueryCanUseSyntheticPlan(intent, bundle);
	const decisions = createBindingIncludeDecisions(
		intent,
		getBindingRelationMetadata(bundle, intent.from),
		model,
		dialectCapabilities,
	);
	const resolution = resolveReportIncludes(intent, decisions, model, {
		...(defaultFilters && {
			defaultFilters: queryLocalDefaultFilters(bundle, defaultFilters),
		}),
		skipRootDefaultFilter: true,
		rootIsBinding: true,
		classifySource: localSources(bundle),
	});
	let filterIndex = 0;
	return markPlannedReport({
		rootTable: intent.from,
		execution: resolution.execution,
		decisions: [
			...observeIncludeDecisions(decisions),
			...recursivePredicateDecisions(
				resolution.recursivePredicates,
				() => `binding-filter-${filterIndex++}`,
			),
		],
		warnings: [],
		ctes: [],
		intent,
		...(resolution.intent !== intent && {
			executableIntent: resolution.intent,
		}),
		metadata: {
			planningTimeMs: 0,
			relationsAnalyzed: 0,
			isAmbiguous: false,
		},
	});
}

function compiledBindingIncludePlan(
	compiled: CompiledQuery,
): PlanReport | undefined {
	const plan = issuedValueMark(compiled, NQL_COMPILED_READ_PLAN) as
		| PlanReport
		| undefined;
	return plan && bindingFinalPlanHasIncludes(plan) ? plan : undefined;
}

function bindingFinalPlanHasIncludes(planReport: PlanReport): boolean {
	return planReport.decisions.some(
		(decision) =>
			decision.type === 'include-strategy' &&
			['json_agg', 'join', 'lateral'].includes(decision.choice),
	);
}

function createNqlStatementBundle(
	statement:
		| { readonly query: QueryIntent }
		| { readonly mutation: MutationIntent }
		| Pick<CompiledNqlQuery, 'cteQuery' | 'setOperation'>,
	bindings: ReadonlyMap<string, QueryIntent>,
	runtimeBindings: ReadonlyMap<string, NqlRuntimeBinding>,
	sourceBundle: CompiledNqlQuery,
	model: ModelIR,
	bindingDependencies?: readonly string[],
	planReport?: PlanReport,
): CompiledNqlQuery {
	const statementBindings = visibleBindings(
		bindings,
		sourceBundle,
		model,
		bindingDependencies,
	);
	const statementRuntimeBindings = filterMapByBindingDependencies(
		runtimeBindings,
		bindingDependencies,
	);
	const emittedBindingNames = new Set([
		...statementBindings.keys(),
		...statementRuntimeBindings.keys(),
	]);
	const statementBindingOutputSchemas = filterOptionalMapByNames(
		sourceBundle.bindingOutputSchemas,
		emittedBindingNames,
	);
	const statementMutationBindings = filterOptionalMapByBindingDependencies(
		sourceBundle.mutationBindings,
		bindingDependencies,
	);
	const bundle = {
		...statement,
		...(planReport !== undefined && { plan: planReport }),
		...(statementBindings.size > 0 && { bindings: statementBindings }),
		...(statementBindingOutputSchemas !== undefined && {
			bindingOutputSchemas: statementBindingOutputSchemas,
		}),
		...(statementMutationBindings !== undefined && {
			mutationBindings: statementMutationBindings,
		}),
		...(statementRuntimeBindings.size > 0 && {
			runtimeBindings: statementRuntimeBindings,
		}),
	};
	const sourceSteps = sourceBundle.nqlProgramSequence;
	return sourceSteps?.some(({ kind }) => kind === 'mutation')
		? issueValue(bundle, NQL_PROGRAM_STEP, {
				names: sourceSteps.flatMap(({ bindName }) =>
					bindName === undefined ? [] : [bindName],
				),
				...(bindingDependencies !== undefined && {
					dependencies: bindingDependencies,
				}),
			} satisfies NqlProgramStepScope)
		: bundle;
}

/**
 * The program bundle as one statement sees it: a binding materialized by an
 * earlier statement is visible only when the statement depends on it, which
 * is the rule `createNqlStatementBundle` emits by.
 */
function statementVisibleBundle(
	bundle: CompiledNqlQuery,
	model: ModelIR,
	bindingDependencies: readonly string[] | undefined,
): CompiledNqlQuery {
	if (bundle.bindings === undefined) return bundle;
	const visible = visibleBindings(
		bundle.bindings,
		bundle,
		model,
		bindingDependencies,
	);
	return visible.size === bundle.bindings.size
		? bundle
		: { ...bundle, bindings: visible };
}

/** A binding of the bundle wins over a model table of the same name. */
function localSources(
	bundle: CompiledNqlQuery,
): (name: string) => 'local' | 'declared' {
	return (name) => (bundle.bindings?.has(name) ? 'local' : 'declared');
}

/** Binding bodies retain physical filters; their consumers see derived ranges. */
function queryLocalDefaultFilters(
	bundle: CompiledNqlQuery,
	filters: import('./schema.js').DefaultFilters,
): import('./schema.js').DefaultFilters {
	return copyDefaultFilters(filters, (table) => !bundle.bindings?.has(table));
}

/** Enforce the NQL default-filter boundaries before planning a bundle. */
export function assertNqlDefaultFilters(
	bundle: CompiledNqlQuery,
	model: ModelIR,
	defaultFilters: CompileOptions['defaultFilters'],
	dialectCapabilities: DialectCapabilities | undefined,
): void {
	assertUnsupportedNqlDefaultFilters(bundle, model, defaultFilters, 'NQL');
	const { query } = bundle;
	if (!defaultFilters || !query) return;
	const inspect = (includes: QueryIntent['include'], source: string): void => {
		for (const include of includes ?? []) {
			const relation = model.getRelation(
				`${source}.${include.via ?? include.relation}`,
			);
			if (!relation) continue;
			if (getDefaultFilter(defaultFilters, relation.target))
				validateRecursiveIncludeStrategy(
					include,
					relation,
					'include',
					include.relation,
					dialectCapabilities,
					undefined,
					query,
					false,
					true,
				);
			inspect(include.include, relation.target);
		}
	};
	inspect(query.include, query.from);
}

/** Plan a final NQL query before compiling its binding/include bundle. */
export function compileNqlRead<T = unknown>(
	bundle: CompiledNqlQuery & { query: QueryIntent },
	model: ModelIR,
	adapter?: CompileOnlyAdapter,
	options?: CompileOptions,
): { planReport: PlanReport; compiled: CompiledQuery<T> | undefined } {
	const bindingFinalQuery = isBindingFinalQuery(bundle);
	const finalStep = createNqlProgramSteps({
		kind: 'query',
		bundle,
		intent: bundle.query,
	}).at(-1);
	const adapterPlansBinding =
		bindingFinalQuery && adapter?.preflightNqlProgramStep !== undefined;
	if (adapterPlansBinding) {
		const visible = statementVisibleBundle(
			bundle,
			model,
			finalStep?.bindingDependencies,
		);
		assertBindingFinalQueryCanUseSyntheticPlan(bundle.query, visible);
	}
	const legacyBindingPlan = () =>
		createBindingFinalPlan(
			bundle.query,
			bundle,
			model,
			adapter?.dialectCapabilities,
			options?.defaultFilters,
			finalStep?.bindingDependencies,
		);
	const planReport = bindingFinalQuery
		? adapterPlansBinding
			? undefined
			: legacyBindingPlan()
		: planInScope(
				bundle.query,
				model,
				{
					...(options?.defaultFilters && {
						defaultFilters: queryLocalDefaultFilters(
							bundle,
							options.defaultFilters,
						),
					}),
					...(adapter && { dialectCapabilities: adapter.dialectCapabilities }),
				},
				{
					classifySource: localSources(bundle),
					...(!hasNqlBindings(bundle) && {
						resolveIncludeStrategy: includeStrategyOf(adapter),
					}),
				},
			);
	const finalBundle = createNqlStatementBundle(
		{ query: bundle.query },
		bundle.bindings ?? new Map(),
		bundle.runtimeBindings ?? new Map(),
		bundle,
		model,
		finalStep?.bindingDependencies,
		planReport &&
			(!bindingFinalQuery || bindingFinalPlanHasIncludes(planReport))
			? planReport
			: undefined,
	);
	const compiled = adapter?.compile<T>(
		bindingFinalQuery || hasNqlBindings(finalBundle) || planReport === undefined
			? finalBundle
			: planReport,
		{ ...options, model },
	);
	const actualPlan =
		compiled && adapterPlansBinding
			? (issuedValueMark(compiled, NQL_COMPILED_READ_PLAN) as
					| PlanReport
					| undefined)
			: undefined;
	return {
		planReport: actualPlan ?? planReport ?? legacyBindingPlan(),
		compiled,
	};
}

/**
 * Mark a trusted fragment to splice verbatim into an NQL template.
 *
 * Never pass untrusted input to this function.
 *
 * @public
 */
export function nqlRaw(fragment: string): NqlRawFragment {
	if (typeof fragment !== 'string') {
		throw new TypeError('nqlRaw() expects a string fragment');
	}

	const raw = { fragment } as RuntimeNqlRawFragment;
	Object.defineProperty(raw, NQL_RAW_FRAGMENT, {
		value: true,
		enumerable: false,
	});
	return Object.freeze(raw);
}

function isNqlRawFragment(value: unknown): value is NqlRawFragment {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	if (!Object.hasOwn(value, NQL_RAW_FRAGMENT)) {
		return false;
	}
	return (
		(value as Record<typeof NQL_RAW_FRAGMENT, unknown>)[NQL_RAW_FRAGMENT] ===
		true
	);
}

function isInsideGeneratedRange(
	start: number,
	end: number,
	generatedRanges: readonly GeneratedParamRange[],
): boolean {
	return generatedRanges.some(
		(range) => start >= range.start && end <= range.end,
	);
}

function findOverlappingGeneratedRange(
	start: number,
	end: number,
	generatedRanges: readonly GeneratedParamRange[],
): GeneratedParamRange | undefined {
	return generatedRanges.find(
		(range) => start < range.end && end > range.start,
	);
}

function findExactGeneratedRange(
	name: string,
	start: number,
	end: number,
	generatedRanges: readonly GeneratedParamRange[],
): GeneratedParamRange | undefined {
	return generatedRanges.find(
		(range) =>
			range.name === name && range.start === start && range.end === end,
	);
}

function generatedParamLexError(name: string): string {
	return `Generated NQL parameter :${name} was not recognized as exactly one NamedParam token after raw-fragment assembly; check adjacent nqlRaw() fragments for quotes, comments, or identifier text that can swallow the placeholder.`;
}

function findInternalParamSourceError(
	query: string,
	generatedRanges: readonly GeneratedParamRange[],
): string | undefined {
	const lexResult = NqlLexer.tokenize(query);
	const generatedTokenCounts = new Map<string, number>(
		generatedRanges.map((range) => [range.name, 0]),
	);

	for (const token of lexResult.tokens) {
		if (token.tokenType.name !== 'NamedParam') {
			continue;
		}

		const name = token.image.slice(1);
		if (!name.startsWith('__p')) {
			continue;
		}

		const start = token.startOffset;
		const end = (token.endOffset ?? start + token.image.length - 1) + 1;
		const exactGeneratedRange = findExactGeneratedRange(
			name,
			start,
			end,
			generatedRanges,
		);
		if (exactGeneratedRange) {
			generatedTokenCounts.set(
				exactGeneratedRange.name,
				(generatedTokenCounts.get(exactGeneratedRange.name) ?? 0) + 1,
			);
			continue;
		}

		const overlappingGeneratedRange = findOverlappingGeneratedRange(
			start,
			end,
			generatedRanges,
		);
		if (overlappingGeneratedRange) {
			return generatedParamLexError(overlappingGeneratedRange.name);
		}

		if (!isInsideGeneratedRange(start, end, generatedRanges)) {
			return `Reserved NQL parameter namespace "__p" cannot be referenced by user source (${token.image}).`;
		}
	}

	for (const range of generatedRanges) {
		if (generatedTokenCounts.get(range.name) !== 1) {
			return generatedParamLexError(range.name);
		}
	}

	return undefined;
}

function assembleNqlTemplate(
	strings: TemplateStringsArray,
	values: readonly unknown[],
): AssembledNqlTemplate {
	const params = Object.create(null) as Record<string, unknown>;
	const generatedRanges: GeneratedParamRange[] = [];
	let query = strings[0] ?? '';
	let boundIndex = 0;

	for (let i = 0; i < values.length; i++) {
		const value = values[i];
		if (isNqlRawFragment(value)) {
			query += value.fragment;
		} else {
			const name = `__p${boundIndex++}`;
			const placeholder = `:${name}`;
			const start = query.length;
			query += placeholder;
			generatedRanges.push({ name, start, end: start + placeholder.length });
			params[name] = value;
		}
		query += strings[i + 1] ?? '';
	}

	return {
		query,
		params,
		hasBoundParams: boundIndex > 0,
		sourceError: findInternalParamSourceError(query, generatedRanges),
	};
}

function hasMutationBindingBodies(bundle: CompiledNqlQuery): boolean {
	return (bundle.mutationBindings?.size ?? 0) > 0;
}

function hasSnapshotReadBindingSteps(bundle: CompiledNqlQuery): boolean {
	return (
		bundle.nqlProgramSequence?.some(
			(step) => step.kind === 'query' && step.snapshot === true,
		) ?? false
	);
}

function hasExecutableNqlProgramSequence(bundle: CompiledNqlQuery): boolean {
	return (
		hasMutationBindingBodies(bundle) || hasSnapshotReadBindingSteps(bundle)
	);
}

function requireMutationBindingColumns(
	bundle: CompiledNqlQuery,
	bindName: string,
): readonly string[] {
	const columns = bundle.bindingOutputSchemas?.get(bindName)?.columns;
	if (columns === undefined || columns.length === 0) {
		throw new Error(
			`NQL mutation binding '${bindName}' cannot be materialized because its projected column schema is unavailable.`,
		);
	}
	return columns;
}

function toRuntimeBindingRow(
	bindName: string,
	row: unknown,
	columns: readonly string[],
): Readonly<Record<string, unknown>> {
	if (typeof row !== 'object' || row === null || Array.isArray(row)) {
		throw new Error(
			`NQL mutation binding '${bindName}' returned a non-object row; runtime VALUES materialization requires object rows keyed by projected column name.`,
		);
	}
	const source = row as Record<string, unknown>;
	const materialized: Record<string, unknown> = {};
	for (const column of columns) {
		if (!Object.hasOwn(source, column)) {
			throw new Error(
				`NQL mutation binding '${bindName}' returned a row without projected column '${column}'.`,
			);
		}
		// `__proto__` is a valid projected label. Assignment on a normal object
		// invokes Object.prototype's legacy setter instead of preserving it as an
		// own value, so materialize every binding field as a data property.
		Object.defineProperty(materialized, column, {
			value: source[column],
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return inheritValueMarks(source, materialized);
}

function createRuntimeBinding(
	bundle: CompiledNqlQuery,
	bindName: string,
	rows: readonly unknown[],
	decodedJsonColumns: DecodedJsonColumns | undefined,
	producer?: NqlBindingProducer,
	ordered = false,
): NqlRuntimeBinding {
	const columns = requireMutationBindingColumns(bundle, bindName);
	const outputSchema = bundle.bindingOutputSchemas?.get(bindName);
	const columnTypes = outputSchema?.columnTypes;
	const declaredOutputs = outputSchema?.declaredOutputs;
	const binding: NqlRuntimeBinding = {
		columns,
		rows: rows.map((row) => toRuntimeBindingRow(bindName, row, columns)),
		...(declaredOutputs !== undefined && { declaredOutputs }),
		...(columnTypes !== undefined && { columnTypes }),
		// The adapter's answer about the rows it returned, carried as given.
		...(decodedJsonColumns !== undefined && { decodedJsonColumns }),
	};
	if (ordered) issueValue(binding, NQL_BINDING_ORDERED);
	return producer === undefined
		? binding
		: issueValue(binding, NQL_BINDING_PRODUCER, producer);
}

function previewNqlRuntimeBinding(
	bundle: CompiledNqlQuery,
	bindName: string,
	ordered = false,
): NqlRuntimeBinding {
	return createRuntimeBinding(
		bundle,
		bindName,
		[],
		undefined,
		undefined,
		ordered,
	);
}

type NqlProgramStep =
	| {
			readonly kind: 'query';
			readonly intent: QueryIntent;
			readonly bindName?: string;
			readonly final: boolean;
			readonly snapshot?: true;
			readonly bindingDependencies?: readonly string[];
	  }
	| {
			readonly kind: 'mutation';
			readonly intent: MutationIntent;
			readonly bindName?: string;
			readonly final: boolean;
			readonly bindingDependencies?: readonly string[];
	  }
	| {
			readonly kind: 'unplannedRead';
			readonly intent: UnplannedNqlRead;
			readonly bindName?: undefined;
			readonly final: true;
			readonly bindingDependencies: readonly string[];
	  };

type NqlMutationStatementResult = {
	readonly rawRows: unknown[];
	readonly transformedRows: unknown[];
	readonly decodedJsonColumns?: DecodedJsonColumns;
};

type NqlMutationStatementExecution = NqlMutationStatementResult & {
	readonly hookRows: unknown[];
};

type NqlProgramSequenceStepWithDependencies = NonNullable<
	CompiledNqlQuery['nqlProgramSequence']
>[number] & {
	readonly bindingDependencies?: readonly string[];
};

function bindingEntryIsFinal(
	compiledIntent: CompiledNqlIntent,
	bindName: string,
	boundQuery: QueryIntent,
	sourceBundle: CompiledNqlQuery,
): boolean {
	if (compiledIntent.kind === 'query') {
		return boundQuery === compiledIntent.intent;
	}
	return (
		compiledIntent.kind === 'mutation' &&
		sourceBundle.mutationBindings?.get(bindName) === compiledIntent.intent
	);
}

function orderedSequenceStepToProgramStep(
	step: NonNullable<CompiledNqlQuery['nqlProgramSequence']>[number],
): NqlProgramStep {
	const dependencyStep = step as NqlProgramSequenceStepWithDependencies;
	if (step.kind === 'query') {
		return {
			kind: 'query',
			intent: step.query as QueryIntent,
			...(step.bindName !== undefined && { bindName: step.bindName }),
			final: step.final,
			...(step.snapshot === true && { snapshot: true }),
			...(dependencyStep.bindingDependencies !== undefined && {
				bindingDependencies: dependencyStep.bindingDependencies,
			}),
		};
	}
	return {
		kind: 'mutation',
		intent: step.mutation as MutationIntent,
		...(step.bindName !== undefined && { bindName: step.bindName }),
		final: step.final,
		...(dependencyStep.bindingDependencies !== undefined && {
			bindingDependencies: dependencyStep.bindingDependencies,
		}),
	};
}

const structuredCloneFn = (
	globalThis as {
		readonly structuredClone?: (value: unknown) => unknown;
	}
).structuredClone;

/**
 * Snapshot mutation RETURNING rows before afterMutation hooks can mutate them.
 *
 * The residual contract is per top-level column value: plain data
 * (objects/arrays/JSON values/Date/Map/Set) is deep-copied with
 * structuredClone, while values with a custom prototype are preserved by
 * reference. If structuredClone is unavailable or rejects a value, that value is
 * preserved by reference.
 */
function hasCustomSnapshotPrototype(value: unknown): boolean {
	if (value === null || typeof value !== 'object') return false;
	const prototype = Object.getPrototypeOf(value);
	return (
		prototype !== Object.prototype &&
		prototype !== null &&
		prototype !== Array.prototype &&
		prototype !== Date.prototype &&
		prototype !== Map.prototype &&
		prototype !== Set.prototype
	);
}

function cloneMutationSnapshotColumnValue(value: unknown): unknown {
	if (hasCustomSnapshotPrototype(value) || structuredCloneFn === undefined) {
		return value;
	}
	try {
		return structuredCloneFn(value);
	} catch {
		return value;
	}
}

function snapshotMutationRows(rows: readonly unknown[]): unknown[] {
	return rows.map((row) => {
		if (row === null || typeof row !== 'object') {
			return cloneMutationSnapshotColumnValue(row);
		}
		const snapshot = { ...(row as Record<PropertyKey, unknown>) } as Record<
			PropertyKey,
			unknown
		>;
		for (const key of Reflect.ownKeys(snapshot)) {
			snapshot[key] = cloneMutationSnapshotColumnValue(snapshot[key]);
		}
		return inheritValueMarks(row, snapshot);
	});
}

function assertNqlProgramSteps(
	compiledIntent: CompiledNqlIntent,
	steps: readonly NqlProgramStep[],
): void {
	if (steps.length === 0) {
		throw new Error('NQL program sequence did not contain any statements.');
	}
	const finalIndexes = steps
		.map((step, index) => (step.final ? index : -1))
		.filter((index) => index !== -1);
	if (finalIndexes.length !== 1 || finalIndexes[0] !== steps.length - 1) {
		throw new Error(
			'NQL program sequence must contain exactly one final statement at the end.',
		);
	}
	const finalStep = steps.at(-1);
	if (finalStep === undefined) {
		throw new Error('NQL program sequence did not contain a final statement.');
	}
	if (
		finalStep.kind !== compiledIntent.kind ||
		finalStep.intent !== compiledIntent.intent
	) {
		throw new Error(
			'NQL program sequence final statement does not match the compiled NQL result.',
		);
	}
	const seenBindNames = new Set<string>();
	for (const step of steps) {
		if (step.kind === 'query' && step.snapshot === true) {
			if (step.bindName === undefined || step.final) {
				throw new Error(
					'NQL program sequence query snapshots must be named non-final statements.',
				);
			}
		}
		if (step.bindName === undefined) continue;
		if (seenBindNames.has(step.bindName)) {
			throw new Error(
				`NQL program sequence contains duplicate binding '${step.bindName}'.`,
			);
		}
		seenBindNames.add(step.bindName);
		// The last read can retain its authored label without publishing a source.
		if (
			step.kind === 'query' &&
			step.final &&
			step.bindingDependencies !== undefined
		)
			continue;
		if (!(compiledIntent.bundle.bindings?.has(step.bindName) ?? false)) {
			throw new Error(
				`NQL program sequence references unknown binding '${step.bindName}'.`,
			);
		}
	}
}

function createNqlProgramSteps(
	compiledIntent: CompiledNqlIntent,
): readonly NqlProgramStep[] {
	const sourceBundle = compiledIntent.bundle;
	if (
		compiledIntent.kind === 'unplannedRead' &&
		compiledIntent.bindingDependencies === undefined
	) {
		// The compiler did not say in which order the program runs.
		throw new Error(UNPLANNED_NQL_READ_PROGRAM_ERROR);
	}
	if (sourceBundle.nqlProgramSequence !== undefined) {
		const steps: NqlProgramStep[] = sourceBundle.nqlProgramSequence.map(
			orderedSequenceStepToProgramStep,
		);
		if (
			compiledIntent.kind === 'unplannedRead' &&
			compiledIntent.bindingDependencies !== undefined
		) {
			steps.push({
				kind: 'unplannedRead',
				intent: compiledIntent.intent,
				final: true,
				bindingDependencies: compiledIntent.bindingDependencies,
			});
		}
		assertNqlProgramSteps(compiledIntent, steps);
		return steps;
	}

	const bindingEntries = [...(sourceBundle.bindings ?? new Map())];
	const steps: NqlProgramStep[] = bindingEntries.map(
		([bindName, boundQuery]) => {
			const boundMutation = sourceBundle.mutationBindings?.get(bindName);
			if (boundMutation !== undefined) {
				return {
					kind: 'mutation',
					intent: boundMutation as MutationIntent,
					bindName,
					final: false,
				};
			}
			return {
				kind: 'query',
				intent: boundQuery as QueryIntent,
				bindName,
				final: false,
			};
		},
	);

	const lastBindingEntry = bindingEntries.at(-1);
	const finalIsBound =
		lastBindingEntry !== undefined &&
		bindingEntryIsFinal(
			compiledIntent,
			lastBindingEntry[0],
			lastBindingEntry[1] as QueryIntent,
			sourceBundle,
		);

	if (finalIsBound) {
		const lastStep = steps.at(-1);
		if (lastStep === undefined) return steps;
		steps[steps.length - 1] = { ...lastStep, final: true };
		return steps;
	}

	if (compiledIntent.kind === 'query') {
		steps.push({
			kind: 'query',
			intent: compiledIntent.intent,
			final: true,
		});
	} else if (compiledIntent.kind === 'mutation') {
		steps.push({
			kind: 'mutation',
			intent: compiledIntent.intent,
			final: true,
		});
	} else {
		throw new Error(UNPLANNED_NQL_READ_PROGRAM_ERROR);
	}
	assertNqlProgramSteps(compiledIntent, steps);
	return steps;
}

/**
 * A program's statements run apart, each with its own `$1…` numbering. The
 * dump's top-level SQL and parameters are the last statement's, the one whose
 * result the program returns (ADR 0012); `sequence` holds every statement.
 */
function lastDumpSequenceStep(
	sequence: readonly DumpSequenceStep[],
): DumpSequenceStep {
	const last = sequence.at(-1);
	if (last === undefined) {
		throw new Error('NQL program sequence did not contain a final statement.');
	}
	return last;
}

function filterMapByBindingDependencies<T>(
	source: ReadonlyMap<string, T> | undefined,
	bindingDependencies: readonly string[] | undefined,
): Map<string, T> {
	if (source === undefined) return new Map();
	if (bindingDependencies === undefined) return new Map(source);
	const filtered = new Map<string, T>();
	for (const bindName of bindingDependencies) {
		const value = source.get(bindName);
		if (value !== undefined) {
			filtered.set(bindName, value);
		}
	}
	return filtered;
}

function filterOptionalMapByBindingDependencies<T>(
	source: ReadonlyMap<string, T> | undefined,
	bindingDependencies: readonly string[] | undefined,
): ReadonlyMap<string, T> | undefined {
	const filtered = filterMapByBindingDependencies(source, bindingDependencies);
	return filtered.size > 0 ? filtered : undefined;
}

function runtimeSourceBindingNames(
	sourceBundle: CompiledNqlQuery,
): ReadonlySet<string> | undefined {
	const names = new Set<string>();
	for (const name of sourceBundle.mutationBindings?.keys() ?? []) {
		names.add(name);
	}
	for (const step of sourceBundle.nqlProgramSequence ?? []) {
		if (
			step.kind === 'query' &&
			step.snapshot === true &&
			step.bindName !== undefined
		) {
			names.add(step.bindName);
		}
	}
	return names.size > 0 ? names : undefined;
}

// Inline read bindings are cheap SQL CTEs. A binding materialized into runtime
// rows is left out of a statement that does not depend on it, and so is every
// inline read binding that reads it. With a last statement that is not a `with`
// or a set operation, such a binding stays when it can read a table of that name:
// the program ran before, and its SQL does not change.
function visibleBindings(
	source: ReadonlyMap<string, QueryIntent>,
	sourceBundle: CompiledNqlQuery,
	model: ModelIR,
	bindingDependencies: readonly string[] | undefined,
): Map<string, QueryIntent> {
	const runtimeSourceBindings = runtimeSourceBindingNames(sourceBundle);
	if (
		bindingDependencies === undefined ||
		runtimeSourceBindings === undefined ||
		runtimeSourceBindings.size === 0
	) {
		return new Map(source);
	}

	const dependencies = new Set(bindingDependencies);
	const isHidden = (name: string) =>
		runtimeSourceBindings.has(name) && !dependencies.has(name);
	const ranBefore =
		sourceBundle.cteQuery === undefined &&
		sourceBundle.setOperation === undefined;
	const isUnknown = (name: string) =>
		isHidden(name) && !(ranBefore && model.getTable(name) !== undefined);
	const hidden = new Set([...runtimeSourceBindings].filter(isHidden));
	for (const step of sourceBundle.nqlProgramSequence ?? []) {
		const reads = (step as NqlProgramSequenceStepWithDependencies)
			.bindingDependencies;
		if (step.bindName !== undefined && reads?.some(isUnknown))
			hidden.add(step.bindName);
	}
	return new Map([...source].filter(([bindName]) => !hidden.has(bindName)));
}

function filterOptionalMapByNames<T>(
	source: ReadonlyMap<string, T> | undefined,
	names: Iterable<string>,
): ReadonlyMap<string, T> | undefined {
	if (source === undefined) return undefined;
	const filtered = new Map<string, T>();
	for (const name of names) {
		const value = source.get(name);
		if (value !== undefined) {
			filtered.set(name, value);
		}
	}
	return filtered.size > 0 ? filtered : undefined;
}

/**
 * Create an NQL template tag function.
 *
 * Each non-raw `${value}` in the template is bound as a generated named param.
 * Use `nqlRaw()` only for trusted dynamic NQL structure.
 *
 * @param schemaDefinition - Schema definition for validation
 * @param model - ModelIR for plan execution
 * @param adapter - Optional adapter for query execution
 * @param schemaName - Optional schema name for multi-tenant queries
 * @param hookStore - Optional hook storage for query and mutation hooks
 * @param onHookError - Optional control-flow handler for hook failures
 * @param inTransaction - Whether execution is already within a transaction
 * @param onObserverError - Optional non-fatal diagnostic sink for observer failures
 * @returns NQL template tag function
 */
export function createNqlTag(
	_schemaDefinition: unknown,
	model: ModelIR,
	adapter?: Adapter<unknown>,
	schemaName?: string,
	hookStore?: HookStore,
	onHookError?: HookErrorHandler,
	inTransaction?: boolean,
	onObserverError?: ObserverErrorHandler,
	defaultFilters?: import('./schema.js').DefaultFilters,
): NqlTag {
	defaultFilters = defaultFilters
		? copyDefaultFilters(defaultFilters)
		: undefined;
	return function nql<T>(
		strings: TemplateStringsArray,
		...values: unknown[]
	): NqlBuilder<T> {
		const assembled = assembleNqlTemplate(strings, values);

		return new NqlBuilderImpl<T>(
			assembled.query,
			assembled.params,
			assembled.hasBoundParams,
			assembled.sourceError,
			model,
			adapter,
			schemaName,
			hookStore,
			onHookError,
			onObserverError,
			inTransaction,
			defaultFilters,
		);
	};
}

/**
 * Follows the run of a program of several statements whose last answer is shown
 * as PostgreSQL sent it.
 */
export interface NqlProgramWatch {
	/** Called before each statement. A throw stops the program and undoes it. */
	beforeStatement(): void;
	/** Called after each write with the number of rows it wrote. */
	written(rowCount: number): void;
	/** The answer of the last statement, and how it returns included rows. */
	answer(
		answer: ServerTextAnswer,
		includes: NonNullable<CompiledQuery['hydrationPlan']>['includePayloads'],
	): void;
}

/** The program that `dbsp repl` shows with `dump()` and runs with `run()`. */
export function createNqlProgram(
	text: string,
	model: ModelIR,
	adapter: Adapter<unknown>,
	schemaName?: string,
	watch?: NqlProgramWatch,
): Pick<NqlBuilder<unknown>, 'dump' | 'run'> {
	return new NqlBuilderImpl<unknown>(
		text,
		{},
		false,
		findInternalParamSourceError(text, []),
		model,
		adapter,
		schemaName,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		watch,
	);
}

/**
 * NQL builder implementation.
 * @internal
 */
class NqlBuilderImpl<T> implements NqlBuilder<T> {
	private _compiled: CompiledNqlIntent | undefined;
	private readonly query: string;
	private readonly params: Readonly<Record<string, unknown>>;
	private readonly hasBoundParams: boolean;
	private readonly sourceError: string | undefined;
	private readonly model: ModelIR;
	private readonly _schemaName: string | undefined;
	private readonly adapter: Adapter<unknown> | undefined;
	private readonly hookStore: HookStore | undefined;
	private readonly onHookError: HookErrorHandler | undefined;
	private readonly onObserverError: ObserverErrorHandler | undefined;
	private readonly inTransaction: boolean | undefined;

	constructor(
		query: string,
		params: Readonly<Record<string, unknown>>,
		hasBoundParams: boolean,
		sourceError: string | undefined,
		model: ModelIR,
		adapter: Adapter<unknown> | undefined,
		schemaName: string | undefined,
		hookStore: HookStore | undefined,
		onHookError: HookErrorHandler | undefined,
		onObserverError: ObserverErrorHandler | undefined,
		inTransaction: boolean | undefined,
		private readonly defaultFilters?: import('./schema.js').DefaultFilters,
		private readonly watch?: NqlProgramWatch,
	) {
		this.query = query;
		this.params = params;
		this.hasBoundParams = hasBoundParams;
		this.sourceError = sourceError;
		this.model = model;
		this.adapter = adapter;
		this._schemaName = schemaName;
		this.hookStore = hookStore;
		this.onHookError = onHookError;
		this.onObserverError = onObserverError;
		this.inTransaction = inTransaction;
		issueValue(this, NON_SUBQUERY_BUILDER_BRAND);
	}

	private compile(): CompiledNqlIntent {
		const refusal = this.adapter?.capabilities?.nqlRefusal;
		if (refusal)
			throw new NotYetSupportedError('NQL', refusal.position, refusal.issue);
		if (this._compiled) {
			return this._compiled;
		}

		if (this.sourceError !== undefined) {
			throw new Error(`NQL compilation failed: ${this.sourceError}`);
		}

		// Extract dynamic pseudo-column keywords from model configuration
		const compilerOptions = {
			...(extractPseudoColumnKeywords(this.model) ?? {}),
			params: this.params,
			[NQL_INTERNAL_COMPILER_OPTIONS]: { allowInternalParams: true },
		} satisfies NqlCompilerOptions & {
			readonly [NQL_INTERNAL_COMPILER_OPTIONS]: {
				readonly allowInternalParams: true;
			};
		};

		// Use integrated @dbsp/nql compiler with dynamic keywords
		const result = nqlCompile(
			this.query,
			this.model,
			undefined,
			compilerOptions,
		);
		if (!result.success) {
			// A not-yet refusal reaches the caller as the typed error, without the
			// interpolation hint: it concerns a construct the text spells.
			const notYet = result.errors?.find(isNqlNotYetSupportedError);
			if (notYet)
				throw new NotYetSupportedError(
					notYet.construct,
					notYet.position,
					notYet.issue,
				);
			const missingInsertFromTable = result.errors?.find(
				isNqlInsertFromTableMissing,
			);
			if (missingInsertFromTable)
				throw new InvalidOperationError(
					'insert_from',
					missingInsertFromTable.message,
				);
			const errors =
				result.errors?.map((e) => e.message).join(', ') ?? 'Unknown error';
			const rawHint = this.hasBoundParams
				? ' If an interpolation was intended as NQL structure, wrap a trusted fragment with nqlRaw().'
				: '';
			throw new Error(`NQL compilation failed: ${errors}${rawHint}`);
		}
		const original = result.ast;
		if (!original) {
			throw new Error('NQL compilation failed: no query AST produced');
		}
		const bundle =
			this.adapter?.validateNqlBundle?.(
				original,
				this.nqlBundleCompileOptions(),
			) ?? original;
		assertNqlDefaultFilters(
			bundle,
			this.model,
			this.defaultFilters,
			this.adapter?.dialectCapabilities,
		);
		if (bundle.query) {
			// Type assertion: NQL imports QueryIntent from @dbsp/types (ARCH-007),
			// structurally identical to core's re-export.
			this._compiled = {
				kind: 'query',
				bundle,
				intent: bundle.query as QueryIntent,
			};
			return this._compiled;
		}
		if (bundle.mutation) {
			this._compiled = {
				kind: 'mutation',
				bundle,
				intent: bundle.mutation as MutationIntent,
			};
			return this._compiled;
		}
		if (bundle.cteQuery !== undefined) {
			this._compiled = unplannedNqlRead(bundle, bundle.cteQuery);
			return this._compiled;
		}
		if (bundle.setOperation !== undefined) {
			validateRecursiveSetOperation(
				bundle.setOperation,
				this.model,
				this.adapter?.dialectCapabilities,
			);
			this._compiled = unplannedNqlRead(bundle, bundle.setOperation);
			return this._compiled;
		}
		throw new Error('NQL compilation failed: no query AST produced');
	}

	toIntentIR(): QueryIntent | MutationIntent {
		const compiled = this.compile();
		if (compiled.kind === 'unplannedRead') {
			throw new Error(UNPLANNED_NQL_READ_INTENT_ERROR);
		}
		return compiled.intent;
	}

	private planInternal(compiled = this.compile()): PlanReport {
		if (compiled.kind === 'mutation') {
			throw new Error(
				'NQL mutations do not have execution plans; use dump() for SQL and parameters.',
			);
		}
		if (compiled.kind === 'unplannedRead') {
			throw new Error(UNPLANNED_NQL_READ_PLAN_ERROR);
		}
		return planInScope(
			compiled.intent,
			this.model,
			{
				...(this.defaultFilters && {
					defaultFilters: queryLocalDefaultFilters(
						compiled.bundle,
						this.defaultFilters,
					),
				}),
				...(this.adapter && {
					dialectCapabilities: this.adapter.dialectCapabilities,
				}),
			},
			{
				classifySource: localSources(compiled.bundle),
				...(!hasNqlBindings(compiled.bundle) && {
					resolveIncludeStrategy: includeStrategyOf(this.adapter),
				}),
			},
		);
	}

	plan(): PlanReport {
		const compiled = this.compile();
		if (compiled.kind === 'mutation') {
			throw new Error(
				'NQL mutations do not have execution plans; use dump() for SQL and parameters.',
			);
		}
		if (compiled.kind === 'unplannedRead') {
			throw new Error(UNPLANNED_NQL_READ_PLAN_ERROR);
		}
		if (
			isBindingFinalQuery(compiled.bundle) &&
			this.adapter?.preflightNqlProgramStep
		) {
			if (hasExecutableNqlProgramSequence(compiled.bundle)) {
				const dump = this.dumpNqlProgramSequence(compiled);
				if ('plan' in dump && dump.plan) return dump.plan;
			} else {
				return compileNqlRead(
					{ ...compiled.bundle, query: compiled.intent },
					this.model,
					this.adapter,
					this.nqlBundleCompileOptions(),
				).planReport;
			}
		}
		return isBindingFinalQuery(compiled.bundle)
			? createBindingFinalPlan(
					compiled.intent,
					compiled.bundle,
					this.model,
					this.adapter?.dialectCapabilities,
					this.defaultFilters,
					createNqlProgramSteps(compiled).at(-1)?.bindingDependencies,
				)
			: this.planInternal();
	}

	dump(meta?: DumpMetaInput): Dump | MutationDump {
		const compiledIntent = this.compile();
		if (hasExecutableNqlProgramSequence(compiledIntent.bundle)) {
			return this.dumpNqlProgramSequence(compiledIntent, meta);
		}
		if (compiledIntent.kind === 'unplannedRead') {
			return this.dumpUnplannedNqlRead(compiledIntent.bundle, meta);
		}
		if (compiledIntent.kind === 'mutation') {
			return this.dumpMutation(
				this.createFinalNqlStatementBundle(compiledIntent),
				compiledIntent.intent,
				meta,
			);
		}

		const { planReport, compiled } = compileNqlRead<T>(
			{ ...compiledIntent.bundle, query: compiledIntent.intent },
			this.model,
			this.adapter,
			this.nqlBundleCompileOptions(),
		);

		if (!this.adapter || !compiled) {
			return {
				plan: planReport,
				sql: '[No adapter - SQL not available]',
				params: [],
				...(meta !== undefined && { meta }),
			};
		}

		try {
			return this.adapter.createDump(planReport, compiled, meta);
		} catch (err) {
			if (
				err instanceof Error &&
				err.message.toLowerCase().includes('not implemented')
			) {
				// Fallback for mock adapters that don't implement createDump
				const base: Dump = {
					plan: planReport,
					sql: compiled.sql,
					params: compiled.parameters as readonly unknown[],
				};
				if (meta !== undefined) {
					return {
						...base,
						meta: {
							...(meta.queryName !== undefined && {
								queryName: meta.queryName,
							}),
							...(meta.correlationId !== undefined && {
								correlationId: meta.correlationId,
							}),
						},
					};
				}
				return base;
			}
			throw err;
		}
	}

	private dumpUnplannedNqlRead(
		bundle: CompiledNqlQuery,
		meta?: DumpMetaInput,
	): Dump {
		if (!this.adapter) {
			return {
				sql: '[No adapter - SQL not available]',
				params: [],
				...(meta !== undefined && { meta }),
			};
		}

		const compiled = this.adapter.compile<T>(
			bundle,
			this.nqlBundleCompileOptions(),
		);
		const plan = compiledBindingIncludePlan(compiled);
		return {
			...(plan && { plan }),
			sql: compiled.sql,
			params: compiled.parameters as readonly unknown[],
			meta: {
				...(this._schemaName !== undefined && { schema: this._schemaName }),
				compiledAt: new Date(),
				...meta,
			},
		};
	}

	private requireAdapter(operation: string): Adapter<unknown> {
		if (!this.adapter) {
			throw new ExecutionError({
				operation,
				reason: 'Adapter not configured',
				fix: 'Pass adapter option when creating ORM: createOrm({ model, adapter })',
			});
		}
		return this.adapter;
	}

	private mutationCompileOptions(extraOptions?: DumpMetaInput): CompileOptions {
		return {
			...(this.defaultFilters && { defaultFilters: this.defaultFilters }),
			model: this.model,
			...(this._schemaName !== undefined && { schemaName: this._schemaName }),
			...extraOptions,
		};
	}

	private nqlBundleCompileOptions(): CompileOptions {
		return {
			...(this.defaultFilters && { defaultFilters: this.defaultFilters }),
			model: this.model,
			...(this._schemaName !== undefined && { schemaName: this._schemaName }),
		};
	}

	private createFinalNqlStatementBundle(
		compiledIntent: CompiledNqlIntent,
		planReport?: PlanReport,
	): CompiledNqlQuery {
		if (compiledIntent.kind === 'unplannedRead') {
			throw new Error(UNPLANNED_NQL_READ_PROGRAM_ERROR);
		}
		const finalStep = createNqlProgramSteps(compiledIntent).at(-1);
		if (compiledIntent.kind === 'query') {
			return createNqlStatementBundle(
				{ query: compiledIntent.intent },
				compiledIntent.bundle.bindings ?? new Map(),
				compiledIntent.bundle.runtimeBindings ?? new Map(),
				compiledIntent.bundle,
				this.model,
				finalStep?.bindingDependencies,
				planReport,
			);
		}
		return createNqlStatementBundle(
			{ mutation: compiledIntent.intent },
			compiledIntent.bundle.bindings ?? new Map(),
			compiledIntent.bundle.runtimeBindings ?? new Map(),
			compiledIntent.bundle,
			this.model,
			finalStep?.bindingDependencies,
			planReport,
		);
	}

	/** Gives the answer of the last statement to the watch of the program. */
	private showAnswer(compiled: CompiledQuery): void {
		const { watch } = this;
		if (watch === undefined) return;
		const receive: ServerTextReceiver = (answer) =>
			watch.answer(answer, compiled.hydrationPlan?.includePayloads);
		issueValue(compiled, SERVER_TEXT_ANSWER, receive);
	}

	private runMutationStatement(
		adapter: Adapter<unknown>,
		bundle: CompiledNqlQuery,
		intent: MutationIntent,
		inTransaction: boolean | undefined,
		producer?: NqlBindingProducer,
		finalOfProgram = false,
	): Promise<NqlMutationStatementResult> {
		const hasReturning = (intent.returning?.length ?? 0) > 0;
		return runMutationWithHooks<NqlMutationStatementExecution, MutationIntent>({
			table: intent.table,
			// The compiled intent is cached: each run works on its own copy (#648).
			intent: copyMutationIntent(intent),
			hookStore: this.hookStore,
			onHookError: this.onHookError,
			onObserverError: this.onObserverError,
			schemaName: this._schemaName,
			inTransaction,
			model: this.model,
			nql: true,
			prepare: (executedIntent) => {
				const compiled = adapter.compile<unknown[]>(
					inheritValueMarks(bundle, { ...bundle, mutation: executedIntent }),
					this.mutationCompileOptions(),
				);
				if (producer !== undefined)
					issueValue(compiled, NQL_BINDING_PRODUCER, producer);
				if (finalOfProgram) this.showAnswer(compiled);
				return {
					get sql() {
						const submitted =
							producer === undefined
								? undefined
								: issuedValueMark(compiled, NQL_BINDING_SUBMITTED_SQL);
						return typeof submitted === 'string' ? submitted : compiled.sql;
					},
					parameters: compiled.parameters,
					execute: async () => {
						this.watch?.beforeStatement();
						if (typeof adapter.executeWithMeta === 'function') {
							const metadata = await executeCompiledQueryWithMeta(
								adapter,
								compiled,
								'nql().all()',
							);
							this.watch?.written(metadata.rowCount);
							const hookRows = metadata.rows as unknown[];
							const rawRows = snapshotMutationRows(hookRows);
							return {
								result: {
									rawRows,
									hookRows,
									transformedRows: hookRows,
									...(metadata.decodedJsonColumns !== undefined && {
										decodedJsonColumns: metadata.decodedJsonColumns,
									}),
								},
								affectedRows: metadata.rowCount,
							};
						}
						const hookRows = (await executeCompiledQuery(
							adapter,
							compiled,
							'nql().all()',
						)) as unknown[];
						const rawRows = snapshotMutationRows(hookRows);
						return {
							result: {
								rawRows,
								hookRows,
								transformedRows: hookRows,
							},
						};
					},
					getAfterMutationResult: (result) =>
						hasReturning ? result.hookRows : [],
					mapAfterMutationResult: (result, transformedRows) => ({
						rawRows: result.rawRows,
						hookRows: result.hookRows,
						transformedRows: [...transformedRows],
						...(result.decodedJsonColumns !== undefined && {
							decodedJsonColumns: result.decodedJsonColumns,
						}),
					}),
					returnAfterMutationResult: hasReturning,
				};
			},
		});
	}

	private async executeNqlProgramSequence(
		compiledIntent: CompiledNqlIntent,
		adapter: Adapter<unknown>,
		hydrateRows: boolean,
		resultType: QueryResultType,
	): Promise<T[]> {
		assertConnectionAvailable(adapter, 'nql().all()');
		if (!supportsTransactions(adapter)) {
			throw new ExecutionError({
				operation: 'nql',
				reason:
					'NQL programs with mutation bindings require adapter transaction support',
				fix: 'Use an adapter that implements transaction(fn), such as the PostgreSQL adapter.',
			});
		}

		return adapter.transaction(async (txAdapter) => {
			const sourceBundle = compiledIntent.bundle;
			const priorBindings = new Map<string, QueryIntent>();
			const runtimeBindings = new Map<string, NqlRuntimeBinding>();
			const steps = createNqlProgramSteps(compiledIntent);
			const consumedBindings = new Set(
				steps.flatMap((step) => step.bindingDependencies ?? []),
			);
			let finalRows: unknown[] = [];

			for (const step of steps) {
				const bindName = step.bindName;
				const outputSchema =
					bindName !== undefined && consumedBindings.has(bindName)
						? sourceBundle.bindingOutputSchemas?.get(bindName)
						: undefined;
				const producer =
					bindName !== undefined && outputSchema !== undefined
						? { name: bindName, schema: outputSchema }
						: undefined;
				if (step.kind === 'mutation') {
					if ((step.intent.returning?.length ?? 0) === 0 && step.bindName) {
						throw new Error(
							`NQL mutation binding '${step.bindName}' cannot execute without a RETURNING projection.`,
						);
					}
					const statementBundle = createNqlStatementBundle(
						{ mutation: step.intent },
						priorBindings,
						runtimeBindings,
						sourceBundle,
						this.model,
						step.bindingDependencies,
					);
					const rows = await this.runMutationStatement(
						txAdapter as Adapter<unknown>,
						statementBundle,
						step.intent,
						true,
						producer,
						step.final,
					);
					if (step.bindName) {
						runtimeBindings.set(
							step.bindName,
							createRuntimeBinding(
								sourceBundle,
								step.bindName,
								rows.rawRows,
								rows.decodedJsonColumns,
								producer,
							),
						);
					}
					if (step.final) {
						finalRows = rows.transformedRows;
					}
				} else if (step.kind === 'unplannedRead') {
					finalRows = await this.runUnplannedNqlRead(
						step.intent,
						createNqlStatementBundle(
							unplannedReadStatement(step.intent),
							priorBindings,
							runtimeBindings,
							sourceBundle,
							this.model,
							step.bindingDependencies,
						),
						txAdapter as Adapter<unknown>,
						hydrateRows,
						resultType,
						true,
					);
				} else if (step.snapshot === true && step.bindName !== undefined) {
					// The binding takes a copy of the rows the statement read, made
					// before any afterQuery hook sees them; an afterQuery result is
					// not fed to later statements.
					let bindingRows: unknown[] = [];
					let decodedJsonColumns: DecodedJsonColumns | undefined;
					await this.runNqlRead(
						step.intent,
						'all',
						true,
						(intent) => {
							const compiled = txAdapter.compile<unknown[]>(
								createNqlStatementBundle(
									{ query: intent },
									priorBindings,
									runtimeBindings,
									sourceBundle,
									this.model,
									step.bindingDependencies,
								),
								this.nqlBundleCompileOptions(),
							);
							if (producer !== undefined)
								issueValue(compiled, NQL_BINDING_PRODUCER, producer);
							return {
								intent,
								get sql() {
									const submitted =
										producer === undefined
											? undefined
											: issuedValueMark(compiled, NQL_BINDING_SUBMITTED_SQL);
									return typeof submitted === 'string'
										? submitted
										: compiled.sql;
								},
								compiled,
								parameters: compiled.parameters,
								execute: async () => {
									// executeWithMeta() also reports which columns were decoded
									// from JSON; an adapter without it leaves the binding
									// without that answer.
									this.watch?.beforeStatement();
									const snapshot: {
										readonly rows: readonly unknown[];
										readonly decodedJsonColumns?: DecodedJsonColumns;
									} =
										typeof txAdapter.executeWithMeta === 'function'
											? await txAdapter.executeWithMeta(compiled)
											: { rows: await txAdapter.execute(compiled) };
									bindingRows = snapshotMutationRows(snapshot.rows);
									decodedJsonColumns = snapshot.decodedJsonColumns;
									return snapshot.rows as unknown[];
								},
							};
						},
						{ kind: 'NQL program read step' },
					);
					runtimeBindings.set(
						step.bindName,
						createRuntimeBinding(
							sourceBundle,
							step.bindName,
							bindingRows,
							decodedJsonColumns,
							producer,
							Boolean(step.intent.orderBy?.length),
						),
					);
				} else if (step.final) {
					finalRows = await this.runNqlRead<T>(
						step.intent,
						resultType,
						true,
						(intent) => {
							const planReport =
								!txAdapter.preflightNqlProgramStep &&
								isBindingFinalQuery(compiledIntent.bundle) &&
								compiledIntent.kind === 'query'
									? createBindingFinalPlan(
											intent,
											sourceBundle,
											this.model,
											txAdapter.dialectCapabilities,
											this.defaultFilters,
											step.bindingDependencies,
										)
									: undefined;
							const compiled = txAdapter.compile<T>(
								createNqlStatementBundle(
									{ query: intent },
									priorBindings,
									runtimeBindings,
									sourceBundle,
									this.model,
									step.bindingDependencies,
									planReport !== undefined &&
										bindingFinalPlanHasIncludes(planReport)
										? planReport
										: undefined,
								),
								this.nqlBundleCompileOptions(),
							);
							this.showAnswer(compiled);
							return {
								intent,
								compiled,
								sql: compiled.sql,
								parameters: compiled.parameters,
								execute: async () => {
									this.watch?.beforeStatement();
									return txAdapter.execute(compiled);
								},
								finish: (rows) => {
									if (hydrateRows && compiled.hydrationPlan !== undefined) {
										this.hydrateReadRows(
											rows,
											compiled.hydrationPlan,
											compiled,
										);
									}
								},
							};
						},
						{ kind: 'NQL program read step' },
					);
				}

				if (step.bindName) {
					const boundQuery = sourceBundle.bindings?.get(step.bindName);
					if (boundQuery !== undefined) {
						priorBindings.set(step.bindName, boundQuery as QueryIntent);
					}
				}
			}

			return finalRows as T[];
		});
	}

	private dumpNqlProgramSequence(
		compiledIntent: CompiledNqlIntent,
		meta?: DumpMetaInput,
	): Dump | MutationDump {
		const adapter = this.requireAdapter('dump');
		const sourceBundle = compiledIntent.bundle;
		const priorBindings = new Map<string, QueryIntent>();
		const runtimeBindings = new Map<string, NqlRuntimeBinding>();
		const sequence: DumpSequenceStep[] = [];
		const steps = createNqlProgramSteps(compiledIntent);
		let finalPlan: PlanReport | undefined;

		for (const step of steps) {
			if (step.kind === 'mutation') {
				const statementBundle = createNqlStatementBundle(
					{ mutation: step.intent },
					priorBindings,
					runtimeBindings,
					sourceBundle,
					this.model,
					step.bindingDependencies,
				);
				const compiled = adapter.compile(
					statementBundle,
					this.mutationCompileOptions(),
				);
				sequence.push({
					kind: 'mutation',
					...(step.bindName !== undefined && { bindName: step.bindName }),
					sql: compiled.sql,
					params: compiled.parameters,
				});
				if (step.bindName !== undefined) {
					runtimeBindings.set(
						step.bindName,
						previewNqlRuntimeBinding(sourceBundle, step.bindName),
					);
				}
			} else if (step.kind === 'unplannedRead') {
				const compiled = adapter.compile(
					createNqlStatementBundle(
						unplannedReadStatement(step.intent),
						priorBindings,
						runtimeBindings,
						sourceBundle,
						this.model,
						step.bindingDependencies,
					),
					this.nqlBundleCompileOptions(),
				);
				finalPlan = compiledBindingIncludePlan(compiled);
				sequence.push({
					kind: 'query',
					sql: compiled.sql,
					params: compiled.parameters,
				});
			} else {
				const planReport =
					step.final &&
					!adapter.preflightNqlProgramStep &&
					isBindingFinalQuery(compiledIntent.bundle) &&
					compiledIntent.kind === 'query'
						? createBindingFinalPlan(
								step.intent,
								sourceBundle,
								this.model,
								adapter.dialectCapabilities,
								this.defaultFilters,
								step.bindingDependencies,
							)
						: undefined;
				const statementBundle = createNqlStatementBundle(
					{ query: step.intent },
					priorBindings,
					runtimeBindings,
					sourceBundle,
					this.model,
					step.bindingDependencies,
					planReport !== undefined && bindingFinalPlanHasIncludes(planReport)
						? planReport
						: undefined,
				);
				const compiled = adapter.compile(
					statementBundle,
					this.nqlBundleCompileOptions(),
				);
				if (step.final)
					finalPlan =
						(issuedValueMark(compiled, NQL_COMPILED_READ_PLAN) as
							| PlanReport
							| undefined) ?? planReport;
				sequence.push({
					kind: 'query',
					...(step.bindName !== undefined && { bindName: step.bindName }),
					sql: compiled.sql,
					params: compiled.parameters,
				});
				if (step.snapshot === true && step.bindName !== undefined) {
					runtimeBindings.set(
						step.bindName,
						previewNqlRuntimeBinding(
							sourceBundle,
							step.bindName,
							Boolean(step.intent.orderBy?.length),
						),
					);
				}
			}

			if (step.bindName !== undefined) {
				const boundQuery = sourceBundle.bindings?.get(step.bindName);
				if (boundQuery !== undefined) {
					priorBindings.set(step.bindName, boundQuery as QueryIntent);
				}
			}
		}

		const finalStep = steps.at(-1);
		if (finalStep?.kind === 'query' || finalStep?.kind === 'unplannedRead') {
			const planReport =
				finalStep.kind === 'unplannedRead'
					? undefined
					: (finalPlan ?? this.planInternal());
			const dumpMeta: DumpMeta = {
				compiledAt: new Date(),
				...(this._schemaName !== undefined && { schema: this._schemaName }),
				...(meta?.queryName !== undefined && { queryName: meta.queryName }),
				...(meta?.correlationId !== undefined && {
					correlationId: meta.correlationId,
				}),
			};
			const lastStatement = lastDumpSequenceStep(sequence);
			return {
				...(planReport !== undefined && { plan: planReport }),
				sql: lastStatement.sql,
				params: lastStatement.params,
				meta: dumpMeta,
				sequence,
			};
		}
		if (finalStep?.kind !== 'mutation') {
			throw new Error(
				'NQL program sequence did not contain a final statement.',
			);
		}

		const dumpMeta: DumpMeta = {
			compiledAt: new Date(),
			...(this._schemaName !== undefined && { schema: this._schemaName }),
			...(meta?.queryName !== undefined && { queryName: meta.queryName }),
			...(meta?.correlationId !== undefined && {
				correlationId: meta.correlationId,
			}),
		};

		const lastStatement = lastDumpSequenceStep(sequence);
		return {
			sql: lastStatement.sql,
			params: lastStatement.params,
			intent: copyMutationIntent(finalStep.intent),
			meta: dumpMeta,
			sequence,
		};
	}

	private dumpMutation(
		bundle: CompiledNqlQuery,
		intent: MutationIntent,
		meta?: DumpMetaInput,
	): MutationDump {
		const adapter = this.requireAdapter('dump');
		const compiled = adapter.compile(bundle, this.mutationCompileOptions(meta));

		const dumpMeta: DumpMeta = {
			compiledAt: new Date(),
			...(this._schemaName !== undefined && { schema: this._schemaName }),
			...(meta?.queryName !== undefined && { queryName: meta.queryName }),
			...(meta?.correlationId !== undefined && {
				correlationId: meta.correlationId,
			}),
		};

		return {
			sql: compiled.sql,
			params: compiled.parameters,
			intent: copyMutationIntent(intent),
			meta: dumpMeta,
		};
	}

	async all(): Promise<T[]> {
		return this.executeRead(true, 'all');
	}

	explain(
		options?: ExplainReadOptions & { readonly format?: 'text' },
	): Promise<string>;
	explain(options?: ExplainReadOptions): Promise<unknown>;
	async explain(options?: ExplainReadOptions): Promise<unknown> {
		return this.executeRead(true, 'all', (adapter) =>
			explainWith(adapter, options),
		);
	}

	private async executeRead(
		hydrateRows: boolean,
		resultType: QueryResultType,
		explainer?: (adapter: Adapter<unknown>) => ExplainRead,
	): Promise<T[]> {
		const compiledIntent = this.compile();
		const adapter = this.adapter;
		if (!adapter) {
			throw new Error(
				'Cannot execute query: no adapter configured. ' +
					(compiledIntent.kind === 'unplannedRead'
						? 'Pass an adapter to createOrm().'
						: 'Pass an adapter to createOrm() or use .toIntentIR() / .plan() for debugging.'),
			);
		}

		if (
			explainer &&
			(compiledIntent.kind === 'mutation' ||
				hasExecutableNqlProgramSequence(compiledIntent.bundle))
		) {
			throw new ExecutionError({
				operation: 'explain()',
				reason: 'this NQL program writes data, and only reads are explained',
				fix: 'Explain the reads of the program on their own.',
			});
		}
		const explain = explainer?.(adapter);
		this.preflightNqlProgram(compiledIntent, adapter);
		if (hasExecutableNqlProgramSequence(compiledIntent.bundle)) {
			return this.executeNqlProgramSequence(
				compiledIntent,
				adapter,
				hydrateRows,
				resultType,
			);
		}
		assertConnectionAvailable(adapter, 'nql().all()');
		if (compiledIntent.kind === 'unplannedRead') {
			return this.runUnplannedNqlRead(
				compiledIntent.intent,
				compiledIntent.bundle,
				adapter,
				hydrateRows,
				resultType,
				this.inTransaction,
				explain,
			);
		}
		if (compiledIntent.kind === 'mutation') {
			return (
				await this.runMutationStatement(
					adapter,
					this.createFinalNqlStatementBundle(compiledIntent),
					compiledIntent.intent,
					this.inTransaction,
				)
			).transformedRows as T[];
		}

		// A read with bindings is compiled from its source into several parts;
		// only a read compiled from its intent alone takes a hook's change.
		const withBindings = (compiledIntent.bundle.bindings?.size ?? 0) > 0;
		return (await this.runNqlRead(
			compiledIntent.intent,
			resultType,
			this.inTransaction,
			(intent) =>
				this.prepareQueryRead(
					intent === compiledIntent.intent
						? compiledIntent
						: {
								kind: 'query',
								intent,
								bundle: { ...compiledIntent.bundle, query: intent },
							},
					adapter,
					hydrateRows,
				),
			withBindings ? { kind: 'NQL read with bindings' } : undefined,
			explain,
		)) as T[];
	}

	private preflightNqlProgram(
		intent: CompiledNqlIntent,
		adapter: Adapter<unknown>,
	): void {
		const bundle = intent.bundle;
		if (
			!adapter.preflightNqlProgramStep ||
			!bundle.nqlProgramSequence?.some(({ kind }) => kind === 'mutation')
		)
			return;
		const prior = new Map<string, QueryIntent>();
		const captures = new Map<string, NqlRuntimeBinding>();
		const steps = createNqlProgramSteps(intent);
		const consumed = new Set(
			steps.flatMap(({ bindingDependencies }) => bindingDependencies ?? []),
		);
		const options = this.nqlBundleCompileOptions();
		for (const step of steps) {
			const snapshot = step.kind === 'query' && step.snapshot === true;
			if (step.final || snapshot || step.kind === 'mutation') {
				adapter.preflightNqlProgramStep(
					createNqlStatementBundle(
						step.kind === 'mutation'
							? { mutation: step.intent }
							: step.kind === 'query'
								? { query: step.intent }
								: unplannedReadStatement(step.intent),
						prior,
						captures,
						bundle,
						this.model,
						step.bindingDependencies,
					),
					options,
				);
			}
			const name = step.bindName;
			if (name === undefined) continue;
			if ((snapshot || step.kind === 'mutation') && consumed.has(name)) {
				captures.set(
					name,
					previewNqlRuntimeBinding(
						bundle,
						name,
						snapshot && Boolean(step.intent.orderBy?.length),
					),
				);
			}
			const read = bundle.bindings?.get(name);
			if (read !== undefined) prior.set(name, read);
		}
	}

	/**
	 * Execute a `with` or a set operation. Hooks see its outer read and the
	 * whole statement, and `beforeQuery` cannot replace either of the two.
	 */
	private runUnplannedNqlRead(
		statement: UnplannedNqlRead,
		bundle: CompiledNqlQuery,
		adapter: Adapter<unknown>,
		hydrateRows: boolean,
		resultType: QueryResultType,
		inTransaction: boolean | undefined,
		explain?: ExplainRead,
	): Promise<T[]> {
		const outer =
			statement.kind === 'cteQuery'
				? statement.query
				: leftmostOperand(statement);
		return this.runNqlRead<T>(
			outer,
			resultType,
			inTransaction,
			() => {
				const compiled = adapter.compile<T>(
					bundle,
					this.nqlBundleCompileOptions(),
				);
				this.showAnswer(compiled);
				return {
					intent: outer,
					compiled,
					sql: compiled.sql,
					parameters: compiled.parameters,
					execute: async () => {
						this.watch?.beforeStatement();
						return executeCompiledQuery(adapter, compiled, 'nql().all()');
					},
					finish: (rows) => {
						if (hydrateRows && compiled.hydrationPlan !== undefined) {
							this.hydrateReadRows(rows, compiled.hydrationPlan, compiled);
						}
					},
				};
			},
			{ statement },
			explain,
		);
	}

	/**
	 * Execute one read statement, through the query hooks when the ORM has
	 * any (the same sequence as a fluent read).
	 */
	private async runNqlRead<TRow>(
		rawIntent: QueryIntent,
		resultType: QueryResultType,
		inTransaction: boolean | undefined,
		prepare: (intent: QueryIntent) => PreparedRead<TRow>,
		fixed?: FixedRead,
		explain?: ExplainRead,
	): Promise<TRow[]> {
		const store = this.hookStore;
		if (store === undefined || !hasHooks(store)) {
			const prepared = prepare(rawIntent);
			if (explain) return explain(prepared.compiled) as Promise<TRow[]>;
			const rows = await prepared.execute();
			await prepared.finish?.(rows);
			return rows;
		}
		return withReentrancyGuard(store, (s) =>
			runReadWithHooks<TRow[], TRow>({
				store: s,
				table: rawIntent.from,
				rawIntent,
				...(fixed !== undefined ? { fixed } : { keepSource: true }),
				resultType,
				schemaName: this._schemaName,
				inTransaction,
				onHookError: this.onHookError,
				onObserverError: this.onObserverError,
				explain,
				prepare,
			}),
		);
	}

	private prepareQueryRead(
		compiledIntent: Extract<CompiledNqlIntent, { kind: 'query' }>,
		adapter: Adapter<unknown>,
		hydrateRows: boolean,
	): PreparedRead<T> {
		const options = this.nqlBundleCompileOptions();
		let planReport: PlanReport;
		let compiled: CompiledQuery<T> | undefined;
		if (isBindingFinalQuery(compiledIntent.bundle)) {
			({ compiled, planReport } = compileNqlRead<T>(
				{ ...compiledIntent.bundle, query: compiledIntent.intent },
				this.model,
				adapter,
				options,
			));
		} else {
			planReport = this.planInternal(compiledIntent);
			const finalBundle = this.createFinalNqlStatementBundle(
				compiledIntent,
				bindingFinalPlanHasIncludes(planReport) ? planReport : undefined,
			);
			compiled = adapter.compile<T>(
				hasNqlBindings(finalBundle) ? finalBundle : planReport,
				options,
			);
		}
		if (!compiled) throw new Error('Missing compiled NQL read.');
		return {
			intent: this.filteredRootIntent(compiledIntent),
			compiled,
			sql: compiled.sql,
			parameters: compiled.parameters,
			execute: () => executeCompiledQuery(adapter, compiled, 'nql().all()'),
			finish: (rows) => {
				if (hydrateRows) this.hydrateReadRows(rows, planReport, compiled);
			},
		};
	}

	/**
	 * The intent a hook observes after the read: the root table's default
	 * filter joined to its WHERE, as a fluent read reports it. A root that is
	 * a binding has no filter of its own.
	 */
	private filteredRootIntent(
		compiledIntent: Extract<CompiledNqlIntent, { kind: 'query' }>,
	): QueryIntent {
		const intent = compiledIntent.intent;
		// Without hooks nothing reads the reported intent.
		if (this.hookStore === undefined) return intent;
		// A root that is a binding has no default filter of its own.
		if (
			!this.defaultFilters ||
			compiledIntent.bundle.bindings?.has(intent.from)
		)
			return intent;
		const filter = getDefaultFilter(this.defaultFilters, intent.from);
		if (!filter) return intent;
		const injected = injectDefaultFilter(filter);
		return {
			...intent,
			where: intent.where ? and(injected, intent.where) : injected,
		};
	}

	private hydrateReadRows(
		rows: T[],
		planReport: PlanReport,
		compiled: CompiledQuery<T>,
	): void {
		if (!compiled.hydrationPlan?.includePayloads?.length) return;
		const hydrator = new ResultHydrator<T>(this.model, planReport.rootTable);
		hydrator.hydrateIncludes(rows, planReport, compiled);
	}

	async run(): Promise<void> {
		await this.executeRead(false, 'all');
	}

	async first(): Promise<T | null> {
		const rows = await this.executeRead(true, 'first');
		return rows[0] ?? null;
	}
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Extract pseudo-column keywords from model configuration.
 * Collects all configured roles and recursive keywords from all tables'
 * pseudoColumns metadata, falling back to defaults if no configuration exists.
 */
export function extractPseudoColumnKeywords(
	model: ModelIR,
): NqlCompilerOptions | undefined {
	const allKeywords = new Set<string>();
	const recursiveKeywords = new Set<string>();

	for (const table of model.tables.values()) {
		if (!table.pseudoColumns) continue;
		for (const pc of table.pseudoColumns) {
			allKeywords.add(pc.parentRole.toLowerCase());
			allKeywords.add(pc.childRole.toLowerCase());
			allKeywords.add(pc.ascendantKeyword.toLowerCase());
			allKeywords.add(pc.descendantKeyword.toLowerCase());
			recursiveKeywords.add(pc.ascendantKeyword.toLowerCase());
			recursiveKeywords.add(pc.descendantKeyword.toLowerCase());
		}
	}

	// No pseudo-columns configured → let compiler use defaults
	if (allKeywords.size === 0) return undefined;

	return {
		pseudoColumnKeywords: [...allKeywords],
		recursiveKeywords: [...recursiveKeywords],
	};
}

// ADR 0011: refused by name as a scalar leaf or a subquery, never planned as a
// body nor bound as a parameter (coerce.ts, toSubqueryExpression).
Object.defineProperty(NqlBuilderImpl.prototype, NON_SUBQUERY_BUILDER_BRAND, {
	value: true,
});
