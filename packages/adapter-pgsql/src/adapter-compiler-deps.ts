/**
 * Shared dependencies injected into AdapterCompiler sub-modules.
 * Extracted from PgAdapter fields to enable compilation without `this`.
 *
 * @internal
 */

import type { DbCasing, DialectCapabilities, ModelIR } from '@dbsp/types';
import type { FkColumnDerivation } from './assert-field.js';
import type { BindingNameRegistry, QueryScope } from './binding-registry.js';
import type { DeclaredNameResolver } from './declared-name-resolver.js';
import type { PgPhysicalModel } from './physical-model/index.js';
import type { RelationTargetProjectionRegistry } from './relation-target-projection.js';
import type { ListRead } from './result-projection.js';

/**
 * All state that compilation methods need from PgAdapter.
 * Passed by reference — constructed once in PgAdapter constructor.
 */
export interface AdapterCompilerDeps {
	readonly defaultFilters?: import('@dbsp/types').PlanOptions['defaultFilters'];
	readonly dbCasing?: DbCasing;
	readonly schemaName: string | undefined;
	readonly model: ModelIR;
	/** Model used by the containing statement for SQL type lookup. */
	readonly typeLookupModel?: ModelIR | undefined;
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
	/**
	 * Collects how the values of each relation list are read. Set for a
	 * statement that only returns rows: a stored list keeps its plain JSON.
	 */
	readonly listReads?: ListRead[];
}
