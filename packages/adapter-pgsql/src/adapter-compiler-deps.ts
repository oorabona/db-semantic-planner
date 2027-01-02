/**
 * Shared dependencies injected into AdapterCompiler sub-modules.
 * Extracted from PgAdapter fields to enable compilation without `this`.
 *
 * @internal
 */

import type {
	CompilingAdapter,
	DbCasing,
	DialectCapabilities,
	IncludePayloadShape,
	ModelIR,
	NqlBindingOutputSchema,
	OutputDescriptor,
	PlanReport,
	RawCteIntent,
	ResolvedCondition,
	ResolvedRange,
	UnnestCteIntent,
	UpsertConflictTarget,
} from '@dbsp/types';
import type { Node } from '@pgsql/types';
import type { FkColumnDerivation } from './assert-field.js';
import type { BindingNameRegistry, QueryScope } from './binding-registry.js';
import type { CompilerDialect } from './compiler-dialect.js';
import type { DeclaredNameResolver } from './declared-name-resolver.js';
import type { PgPhysicalModel } from './physical-model/index.js';
import type { ProjectionEnvelope } from './projection-envelope.js';
import type { RelationTargetProjectionRegistry } from './relation-target-projection.js';

/**
 * All state that compilation methods need from PgAdapter.
 * Carries the effective model, naming and compiler policy of a statement.
 */
export interface AdapterCompilerDeps {
	readonly defaultFilters?: import('@dbsp/types').PlanOptions['defaultFilters'];
	readonly compilerDialect?: CompilerDialect;
	/** A dialect can prepare each SELECT in its own resolved scope. */
	readonly prepareRead?: (
		plan: PlanReport,
		enclosingDialect?: CompilerDialect,
	) => {
		readonly dialect: CompilerDialect;
		readonly includePlan?: Pick<PlanReport, 'execution' | 'decisions'>;
		readonly includePayloads?: (shapes: readonly IncludePayloadShape[]) => void;
		complete<T>(envelope: ProjectionEnvelope<T>): ProjectionEnvelope<T>;
	};
	readonly compileUnnestSource?: (
		cte: UnnestCteIntent,
		firstParameter: number,
	) => {
		readonly statement: Node;
		readonly parameters: readonly unknown[];
		readonly declaredOutputs: readonly OutputDescriptor[];
	};
	readonly authoredRecursiveRead?: {
		checkArm(
			cte: RawCteIntent,
			arm: 'anchor' | 'step',
			report: PlanReport,
		): void;
		finishArms(cte: RawCteIntent, anchor: Node, step: Node): Node;
	};
	readonly validateMutationWhere?: (
		condition: ResolvedCondition,
		root: ResolvedRange,
	) => void;
	/** The columns that stand for a named conflict target, where a dialect has no names for it. */
	readonly conflictColumns?: (
		table: string,
		target: UpsertConflictTarget,
	) => readonly string[];
	readonly mutationCtes?: {
		readonly nodes: readonly Node[];
		readonly parameters: readonly unknown[];
	};
	readonly dbCasing?: DbCasing;
	readonly schemaName: string | undefined;
	readonly model: ModelIR;
	/** Cached physical authority for the logical model used by this compile. */
	readonly physicalModel?: PgPhysicalModel | undefined;
	/** Resolves declared model objects; query-local names never go through it. */
	readonly declaredNames?: DeclaredNameResolver | undefined;
	readonly dialectCapabilities?: DialectCapabilities;
	readonly dialectCapabilitiesOverride?: DialectCapabilities;
	readonly resolveIncludeStrategy?: NonNullable<
		CompilingAdapter['resolveIncludeStrategy']
	>;
	readonly defaultPk: string;
	readonly deriveFk: FkColumnDerivation;
	/** Query-local relation authority established by the adapter boundary. */
	readonly scope?: QueryScope;
	readonly bindingNames?: BindingNameRegistry;
	readonly relationTargetProjections?: RelationTargetProjectionRegistry;
	/** Output proof for named reads that originated in NQL. */
	readonly nqlBindingOutputSchemas?: ReadonlyMap<
		string,
		NqlBindingOutputSchema
	>;
	/** The enclosing NQL bundle names fallback sources in the assembled tree. */
	readonly deferWriteSourceNaming?: boolean;
	/** The assembled recursive WITH supplies write-source type authority. */
	readonly deferWriteSourceTypes?: boolean;
}

/** Use this compiler and any explicit override for a read planned during compilation. */
export function includePlanningScope(deps: AdapterCompilerDeps) {
	return {
		resolveIncludeStrategy: deps.resolveIncludeStrategy,
		dialectCapabilitiesOverride: deps.dialectCapabilitiesOverride,
	};
}
