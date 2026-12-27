/**
 * Shared dependencies injected into AdapterCompiler sub-modules.
 * Extracted from PgAdapter fields to enable compilation without `this`.
 *
 * @internal
 */

import type {
	ColumnIR,
	DbCasing,
	DialectCapabilities,
	ModelIR,
} from '@dbsp/types';
import type { FkColumnDerivation } from './assert-field.js';
import type { BindingNameRegistry, QueryScope } from './binding-registry.js';
import type { DeclaredNameResolver } from './declared-name-resolver.js';
import type { PgPhysicalModel } from './physical-model/index.js';
import type { RelationTargetProjectionRegistry } from './relation-target-projection.js';

/**
 * All state that compilation methods need from PgAdapter.
 * Passed by reference — constructed once in PgAdapter constructor.
 */
export interface AdapterCompilerDeps {
	readonly defaultFilters?: import('@dbsp/types').PlanOptions['defaultFilters'];
	/** Bind a scalar comparison using another adapter's declared storage. */
	readonly encodeComparison?: (column: ColumnIR, value: unknown) => unknown;
	readonly dbCasing?: DbCasing;
	readonly schemaName: string | undefined;
	readonly model: ModelIR;
	/** Cached physical authority for the logical model used by this compile. */
	readonly physicalModel?: PgPhysicalModel | undefined;
	/** Resolves declared model objects; query-local names never go through it. */
	readonly declaredNames?: DeclaredNameResolver | undefined;
	readonly dialectCapabilities?: DialectCapabilities;
	readonly defaultPk: string;
	readonly deriveFk: FkColumnDerivation;
	/** Query-local relation authority established by the adapter boundary. */
	readonly scope?: QueryScope;
	readonly bindingNames?: BindingNameRegistry;
	readonly relationTargetProjections?: RelationTargetProjectionRegistry;
	/** The enclosing NQL bundle names fallback sources in the assembled tree. */
	readonly deferWriteSourceNaming?: boolean;
	/** The assembled recursive WITH supplies write-source type authority. */
	readonly deferWriteSourceTypes?: boolean;
}
