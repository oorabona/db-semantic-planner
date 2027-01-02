import type {
	DialectCapabilities,
	FeatureBehaviorConfig,
	UnsupportedFeatureBehavior,
} from '@dbsp/types';
import type { Adapter } from '../adapter.js';
import { copyDefaultFilters } from '../default-filter-map.js';
import type { ModelIR } from '../model-ir.js';
import type { PlanOptions } from '../planner.js';
import { refuseDialectCapabilities } from '../removed-options.js';
import {
	type CompileCacheLimits,
	compileCacheLimits,
	ReadCompileCache,
} from './compile-cache.js';
import { cacheCounters } from './compile-cache-observation.js';
import { captureAdapter, withCapturedCompiler } from './compiler-snapshot.js';
import { NamingConventionMismatchError } from './errors.js';
import {
	getHookStore,
	type HookErrorHandler,
	type HookManager,
	type ObserverErrorHandler,
} from './hooks.js';
import { stageModelSnapshots } from './model-snapshot.js';
import {
	applySchemaFeaturePolicy,
	negotiateFeatures,
} from './negotiate-features.js';
import { createOrmInstance } from './orm-instance.js';
import type {
	DefaultFilters,
	InferDB,
	InferDBInput,
	Schema,
	SchemaDefinition,
} from './schema.js';
import { createTablesProxy } from './table-ref-factory.js';
import type { OrmInstance } from './types.js';

type OptionalProfile<Operations> = Omit<
	Operations,
	'dialectCapabilities' | 'resolveIncludeStrategy'
> & {
	readonly dialectCapabilities?: DialectCapabilities | undefined;
	/** Without it, includes are planned as by `plan()` without an adapter. */
	readonly resolveIncludeStrategy?:
		| Adapter['resolveIncludeStrategy']
		| undefined;
};

type AdapterCompiler = NonNullable<
	ReturnType<NonNullable<Adapter['captureCompiler']>>
>;

type OrmConstructionOptions<T extends SchemaDefinition> = Omit<
	SimplifiedOrmOptions<T>,
	'adapter'
> & {
	readonly adapter: OptionalProfile<Omit<Adapter, 'captureCompiler'>> & {
		captureCompiler?(
			captureModel: (source: ModelIR) => ModelIR | undefined,
		): OptionalProfile<AdapterCompiler> | undefined;
	};
};

// ============================================================================
// ARCH-006: Simplified ORM Entry Point
// ============================================================================

/**
 * ARCH-006: Simplified ORM options.
 *
 * Uses the unified Schema API with required schema and adapter.
 * The schema must be created with `schema()` + `ref()`.
 *
 * @example Full ORM with adapter
 * ```typescript
 * const orm = createOrm({ schema: mySchema, adapter });
 * const users = await orm.select('users').all();
 * ```
 *
 * @example Tests with mock adapter
 * ```typescript
 * import { createMockAdapter } from './test-utils.js';
 * const orm = createOrm({ schema: mySchema, adapter: createMockAdapter() });
 * ```
 */
export interface SimplifiedOrmOptions<
	T extends SchemaDefinition = SchemaDefinition,
> {
	/**
	 * Schema created with schema() + ref().
	 * Either schema or model is required.
	 */
	readonly schema?: Schema<T>;

	/**
	 * ModelIR directly (alternative to schema).
	 * Use this when you have ModelIR from introspection or external source.
	 * Either schema or model is required.
	 */
	readonly model?: ModelIR;

	/**
	 * Adapter for database operations.
	 *
	 * Required — provides dialect capabilities for planner strategy selection.
	 * For compile-only usage (no DB), use `createMockAdapter()` from test-utils
	 * or `createPgCompileOnlyAdapter()` from adapter-pgsql.
	 */
	readonly adapter: Adapter<unknown>;

	// ============================================================
	// Global Limits (NQL-ALIGN Block 3)
	// ============================================================

	/**
	 * Maximum depth for recursive CTE queries.
	 * Prevents infinite recursion in tree/graph traversals.
	 * @default 10
	 */
	readonly maxDepth?: number;

	/**
	 * Maximum number of relation hops in a single query.
	 * Limits paths like `user.posts.comments.author.profile`.
	 * @default 5
	 */
	readonly maxTableHops?: number;

	/**
	 * Maximum nesting depth for CASE expressions.
	 * Prevents overly complex conditional logic.
	 * @default 10
	 */
	readonly maxNestedCase?: number;

	/**
	 * Global plan options passed to the semantic planner for every query.
	 * Per-query overrides via `.withPlanOptions()` take precedence.
	 *
	 * @example
	 * ```typescript
	 * const orm = createOrm({
	 *   schema,
	 *   adapter,
	 *   planOptions: {
	 *     defaultIncludeStrategy: 'json_agg',
	 *     maxIncludeDepth: 3,
	 *   },
	 * });
	 * ```
	 */
	readonly planOptions?: PlanOptions;
	/** Reuse compiled fluent reads by default. Pass false to compile each read. */
	readonly compileCache?: boolean | CompileCacheLimits;

	/**
	 * Hook manager for query/mutation interception (E17b).
	 * Created via `createHookManager()`.
	 * Hooks are frozen on ORM creation — no hooks can be added after.
	 */
	readonly hooks?: HookManager;

	/**
	 * Error handler for hook failures (E17b).
	 * Called when a hook throws. Returns 'continue' to skip the failed hook,
	 * or 'abort' to propagate the error.
	 */
	readonly onHookError?: HookErrorHandler;

	/**
	 * Non-fatal diagnostic sink for observer failures and snapshot skips.
	 * Its return value is ignored and it can never abort query or mutation work.
	 */
	readonly onObserverError?: ObserverErrorHandler;

	/**
	 * Behavior when schema uses features the adapter doesn't support.
	 * Default: 'warning' (emit warning + skip).
	 * Use 'error' for strict environments, 'ignore' to suppress.
	 * Pass FeatureBehaviorConfig for per-feature overrides.
	 */
	readonly unsupportedFeatures?:
		| UnsupportedFeatureBehavior
		| FeatureBehaviorConfig;
}

const snapshotTables = new WeakMap<ModelIR, object>();

function tablesForSnapshot(model: ModelIR): object {
	let tables = snapshotTables.get(model);
	if (!tables) {
		tables = createTablesProxy(model, [...model.tables.keys()]);
		snapshotTables.set(model, tables);
	}
	return tables;
}

/**
 * Create an ORM instance with the specified configuration.
 *
 * @typeParam DB - Database row map type.
 *   Keys are table names, values are row types.
 *   When provided, query() provides autocomplete and type inference.
 *
 * @param options - Configuration options including the model and the adapter
 * @returns An ORM instance for building and planning queries
 *
 * @example With schema() + ref() API (recommended)
 * ```typescript
 * import { schema, ref, createOrm } from '@dbsp/core';
 *
 * const mySchema = schema({
 *   users: {
 *     id: 'uuid',
 *     name: 'string',
 *   },
 *   posts: {
 *     id: 'uuid',
 *     title: 'string',
 *     authorId: ref('users.id'),
 *   },
 * });
 *
 * const orm = createOrm({ schema: mySchema, adapter });
 *
 * // Table names autocomplete, results are typed!
 * const users = await orm.select('users').all();
 *
 * // Include relations with type inference
 * const usersWithPosts = await orm.select('users').include('posts').all();
 * ```
 */
/**
 * ARCH-006: Creates an ORM instance from a schema.
 *
 * This is the single entry point for creating ORM instances.
 * The schema must be created with `schema()` + `ref()`.
 *
 * For database introspection (when available), use the adapter's introspect method:
 * ```typescript
 * const model = await adapter.introspect({ schema: 'public' });
 * const orm = createOrm({ schema: model, adapter });
 * ```
 *
 * @param options - ORM options with required schema
 * @returns ORM instance for querying
 *
 * @example With database adapter
 * ```typescript
 * const orm = createOrm({ schema: mySchema, adapter });
 * const users = await orm.select('users').all();
 * ```
 */
export function createOrm<T extends SchemaDefinition>(
	options: Omit<OrmConstructionOptions<T>, 'schema'> & {
		readonly schema: Schema<T>;
	},
): OrmInstance<InferDB<T>, InferDBInput<T>, T>;
export function createOrm<T extends SchemaDefinition>(
	options: OrmConstructionOptions<T>,
): OrmInstance<InferDB<T>, InferDBInput<T>>;
export function createOrm<T extends SchemaDefinition>(
	options: OrmConstructionOptions<T>,
): OrmInstance<InferDB<T>, InferDBInput<T>> {
	const globalPlanOptions = options.planOptions;
	refuseDialectCapabilities(
		globalPlanOptions,
		'createOrm planOptions',
		'Use defaultIncludeStrategy to choose how to read the includes.',
	);
	const {
		schema: schemaObj,
		model: modelDirect,
		hooks: hookManager,
		onHookError,
		onObserverError,
		unsupportedFeatures,
		compileCache,
	} = options;
	// The ORM already treats an absent live or captured profile as unavailable.
	const adapter = options.adapter as Adapter<unknown>;
	const cacheLimits = compileCacheLimits(compileCache);

	// ARCH-006: Either schema or model is required
	// Schema provides full type inference; model is simpler for introspection/tests
	let model: ModelIR;
	let schemaDefinition: unknown;
	let defaultFilters: DefaultFilters | undefined;
	let schemaCasing: Adapter['dbCasing'] | undefined;

	if (schemaObj && 'model' in schemaObj) {
		// Full schema object provided
		model = schemaObj.model;
		schemaDefinition = schemaObj.definition;
		schemaCasing = schemaObj.dbCasing;
		defaultFilters = schemaObj.defaultFilters
			? copyDefaultFilters(schemaObj.defaultFilters)
			: undefined;
	} else if (modelDirect) {
		// ModelIR provided directly (simpler API for introspection/tests)
		model = modelDirect;
		schemaDefinition = undefined; // NQL will work without schema validation
		defaultFilters = undefined;
	} else {
		throw new Error(
			'Invalid options: must provide either schema (from schema() function) ' +
				'or model (ModelIR). For database introspection, use getSchemaFromDb() ' +
				'from the adapter (e.g. adapter.introspect()).',
		);
	}
	if (!adapter) throw new TypeError('createOrm requires an adapter.');
	const sourceModel = model;
	const staged = stageModelSnapshots();
	try {
		const snapshot = staged.capture(model);
		const compiler = snapshot && captureAdapter(adapter, staged.capture);
		const executionAdapter = compiler
			? withCapturedCompiler(adapter, compiler)
			: adapter;
		if (compiler && snapshot) {
			model = snapshot;
			const counters = cacheCounters();
			if (counters) counters.compilerCaptures++;
		}
		if (schemaCasing) {
			const adapterCasing = executionAdapter.dbCasing;
			if (adapterCasing && adapterCasing !== schemaCasing) {
				throw new NamingConventionMismatchError({
					schemaCasing,
					adapterCasing,
				});
			}
		}

		const profile = executionAdapter?.dialectCapabilities;
		const behavior = unsupportedFeatures ?? 'warning';
		const admission = executionAdapter?.schemaFeatureAdmission?.(
			model,
			profile ?? (compiler ? adapter?.dialectCapabilities : undefined),
		);
		const negotiation = admission
			? applySchemaFeaturePolicy(admission, behavior)
			: profile && negotiateFeatures(model, profile, behavior);
		for (const warning of negotiation?.warnings ?? []) {
			console.warn(`[dbsp] ${warning.message}`);
		}

		// E17b: Freeze hook manager on ORM creation — no hooks can be added after
		const frozenHookStore = hookManager
			? getHookStore(hookManager.freeze())
			: undefined;

		// DX-040-SURFACE: Build tables proxy for type-safe table access
		// Use schema's pre-built proxy if available, otherwise build from model.
		const tablesProxy: object = compiler
			? tablesForSnapshot(model)
			: schemaObj && 'tables' in schemaObj
				? (schemaObj.tables as object)
				: createTablesProxy(
						model,
						model.tables ? [...model.tables.keys()] : [],
					);

		// Create ORM instance with ModelIR
		// Cast to InferDB<T> since createOrmInstance uses internal types
		const orm = createOrmInstance(
			model,
			{}, // relationHints removed in ARCH-006
			executionAdapter,
			undefined, // schemaName
			schemaDefinition,
			globalPlanOptions,
			defaultFilters,
			frozenHookStore,
			onHookError,
			undefined, // inTransaction
			tablesProxy,
			onObserverError,
			{
				sourceModel,
				compiler,
				cache:
					cacheLimits && compiler
						? new ReadCompileCache(cacheLimits)
						: undefined,
				bypass:
					cacheLimits && !compiler
						? snapshot
							? 'adapter'
							: 'model'
						: undefined,
			},
		);
		if (compiler) staged.publish();
		return orm as unknown as OrmInstance<InferDB<T>, InferDBInput<T>>;
	} finally {
		staged.release();
	}
}
