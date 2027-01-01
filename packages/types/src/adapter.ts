/**
 * @module adapter
 * Adapter interface type definitions.
 *
 * Runtime functions (assertCapability, supportsExecution, etc.) and
 * error classes (AdapterRequiredError, UnsupportedCapabilityError)
 * remain in @dbsp/core.
 */

import type { DialectCapabilities } from './dialects.js';
import type {
	BatchUpdateIntent,
	CteQueryIntent,
	DeleteIntent,
	ExpressionIntent,
	IncludeIntent,
	InsertFromIntent,
	InsertIntent,
	InsertSelectIntent,
	MutationIntent,
	QueryIntent,
	SetOperationIntent,
	UpdateIntent,
	UpsertFromIntent,
	UpsertIntent,
	UpsertSelectIntent,
	WhereIntent,
} from './intent-ast.js';
import type {
	CheckConstraintIR,
	ColumnDefaultFacts,
	ColumnIR,
	ColumnJsReadType,
	ColumnReadFamily,
	ColumnType,
	EnumIR,
	ForeignKeyIR,
	HierarchyIR,
	IndexIR,
	ModelIR,
	NqlBindingRelationType,
	PartitionIR,
	RelationIR,
	SchemaBinding,
	SequenceIR,
	TableIR,
	UniqueConstraintIR,
} from './model-ir.js';
import type { OutputDescriptor } from './output-provenance.js';
import type {
	PlanReport,
	RecursivePlanReport,
	ResolvedIncludeStrategy,
} from './planner.js';

declare const compiledQueryBrand: unique symbol;

// ============================================================================
// Logger
// ============================================================================

/**
 * Minimal logger interface for adapter debug/error logging.
 * Adapters accept an optional logger for observability without
 * coupling to any specific logging framework.
 */
export interface AdapterLogger {
	debug?(message: string, ...args: unknown[]): void;
	warn?(message: string, ...args: unknown[]): void;
	error?(message: string, ...args: unknown[]): void;
}

// ============================================================================
// Capabilities
// ============================================================================

/**
 * Adapter capabilities - what the underlying database/ORM supports.
 * Used for feature detection and graceful degradation.
 */
export interface AdapterCapabilities {
	/** Withhold this adapter's NQL path before planning. */
	readonly nqlRefusal?: { readonly position: string; readonly issue: number };
	/** Describes support for returned mutation columns. The mutation compiler decides. */
	readonly supportsReturning: boolean;
	/** Describes schema support. The adapter's `withSchema()` method decides. */
	readonly supportsSchemas: boolean;
	readonly supportsStreaming: boolean;
	readonly supportsTransactions: boolean;
	/**
	 * When true, transaction() and stream-owned cursor transactions honor
	 * transaction-scope options. When absent/false, the adapter ignores them and
	 * core rejects non-empty options.
	 */
	readonly supportsTransactionOptions?: boolean;
	/**
	 * When true, the adapter can pin one physical connection for a bounded
	 * callback via withPinnedConnection(). When absent/false, core rejects
	 * withPinnedConnection().
	 */
	readonly supportsPinnedConnections?: boolean;
	/**
	 * When true, compileBatchUpdate() honours `duplicateMatchCheck: true` on a
	 * batch update intent. When absent/false, core refuses the option for the
	 * mutation builders; a direct caller of compileBatchUpdate() checks this
	 * flag itself.
	 */
	readonly supportsBatchDuplicateMatchCheck?: boolean;
	/** Whether values inserts and do-nothing upserts support matching RETURNING rows to inputs. */
	readonly supportsInsertMatchInput?: boolean;
	/**
	 * When true, compileSetOperation() honours `orderBy`, `limit` and
	 * `offset` on a set-operation intent. When absent/false, core refuses
	 * those methods on the set-operation builder; a direct caller of
	 * compileSetOperation() checks this flag itself.
	 */
	readonly supportsSetOperationTail?: boolean;
	readonly supportsRecursiveCTE: boolean;
	/** Describes window support. The SQL compiler decides which expressions it accepts. */
	readonly supportsWindowFunctions: boolean;
	/** Describes native array support. The SQL compiler decides which syntax it accepts. */
	readonly supportsArrayType: boolean;
}

/**
 * Per-instance connection state for adapters whose compile surface can exist
 * without a live database connection.
 *
 * This is deliberately separate from AdapterCapabilities: a database can
 * support a feature such as transactions even when this adapter instance has
 * no connection with which to execute one.
 */
export type ConnectionAvailability =
	| { readonly status: 'available' }
	| {
			readonly status: 'unavailable';
			readonly reason: string;
			readonly fix: string;
	  };

// ============================================================================
// Compiled Query
// ============================================================================

export interface CompiledColumnMetadata {
	readonly table: string;
	readonly column: string;
	readonly js: ColumnJsReadType;
	/** Logical conversion family; absent on legacy bigint metadata. */
	readonly readFamily?: ColumnReadFamily;
}

/**
 * A compiled query ready for execution.
 *
 * @typeParam T - The expected result type (phantom type for inference)
 */
export interface CompiledQuery<T = unknown> {
	readonly [compiledQueryBrand]: true;
	readonly sql: string;
	/**
	 * Parameters exposed for inspection. PostgreSQL adapter compilation captures
	 * its execution values when it creates this query; editing this list or its
	 * nested arrays does not change a later execute() or stream() call. Compile
	 * again to send different values.
	 */
	readonly parameters: readonly unknown[];
	/** Compile-time metadata for named outputs with declared conversions. */
	readonly columnMetadata?: ReadonlyMap<string, CompiledColumnMetadata>;
	/** Maps compiler-known output identifiers to their public keys for inspection. */
	readonly outputKeyMap?: ReadonlyMap<string, string>;
	/** Opaque result projection owned by the compiling and executing adapter. */
	readonly resultProjection?: string;
	/** Required for hydratable includes: carries adapter-resolved includePayloads.
	 * Hydration without this shape throws MissingIncludePayloadShapeError.
	 */
	readonly hydrationPlan?: PlanReport;
	/** Phantom type for result inference - not used at runtime */
	readonly __resultType?: T;
}

// ============================================================================
// Options
// ============================================================================

/**
 * Base compile options shared across all adapters.
 * Adapters can extend this with adapter-specific options.
 */
export interface CompileOptionsBase {
	/** Read policy carried to plans issued while compiling an NQL bundle. */
	readonly defaultFilters?: import('./planner.js').PlanOptions['defaultFilters'];
	/** Schema name for schema-scoped/multi-tenant queries */
	readonly schemaName?: string;

	/**
	 * Dialect capabilities for adapter-layer SQL surface gates.
	 * When absent, adapters preserve historical behavior and assume supported.
	 */
	readonly dialectCapabilities?: DialectCapabilities;

	/** Query name for logging */
	readonly queryName?: string;

	/** Correlation ID for distributed tracing */
	readonly correlationId?: string;

	/**
	 * Row count threshold for switching INSERT compilation from VALUES to unnest strategy.
	 * Rows <= threshold use VALUES ($1,$2),... Rows > threshold use SELECT unnest($1::type[]),...
	 * Set to 0 to make every non-empty batch eligible for unnest. A batch with an
	 * array-typed, `box`, `geometry` or `geography` column, a binary cell outside
	 * a `bytea` column, or cells unnest cannot carry uses VALUES at any size,
	 * within the parameter limit.
	 * @default 50
	 */
	readonly batchThreshold?: number;

	/**
	 * Maximum allowed batch size for INSERT operations.
	 * If set and the number of rows exceeds this limit, an InvalidOperationError is thrown.
	 * Useful to prevent accidental unbounded inserts. An insert or upsert
	 * whose source is a CTE of a `withCte` chain is refused when it is set:
	 * its rows are not known when it compiles (#1212).
	 * @default undefined (no limit)
	 */
	readonly maxBatchSize?: number;
}

export interface TransactionBeginOptions {
	readonly isolationLevel?:
		| 'read committed'
		| 'repeatable read'
		| 'serializable';
	readonly readOnly?: boolean;
	readonly lockTimeoutMs?: number;
	readonly statementTimeoutMs?: number;
}

export interface TransactionOptions extends TransactionBeginOptions {
	/** PostgreSQL idle-in-transaction limit in milliseconds. Expiry ends the session. */
	readonly idleInTransactionTimeoutMs?: number;
	/** PostgreSQL 17+ physical transaction limit in milliseconds, starting when set. Expiry ends the session. */
	readonly transactionTimeoutMs?: number;
	/** Rejects the transaction when it aborts before the commit starts, including while it waits for a pool connection. */
	readonly signal?: AbortSignal;
}

export interface PinnedConnectionOptions {
	/** Rejects the call when it aborts before the callback completes, including while it waits for a pool connection. */
	readonly signal?: AbortSignal;
}

/**
 * Adapter-facing NQL compile bundle.
 */
export interface NqlBindingVirtualRelationHop {
	readonly target: string;
	readonly fkColumn: readonly string[];
	readonly joinColumn: readonly string[];
}

export interface NqlBindingVirtualRelationRecursive {
	readonly direction: 'up' | 'down';
	readonly maxDepth: number;
	readonly selfRefColumn: string;
	readonly targetKeyColumn: string;
}

export interface NqlBindingVirtualRelation {
	readonly relation: string;
	readonly sourceTable: string;
	readonly targetTable: string;
	readonly sourceColumn: readonly string[];
	readonly targetColumn: readonly string[];
	readonly hops: readonly NqlBindingVirtualRelationHop[];
	readonly through?: string;
	readonly throughSourceColumn?: string;
	readonly throughTargetColumn?: string;
	readonly cardinality?: 'one' | 'many';
	readonly relationType?: NqlBindingRelationType;
	readonly recursive?: NqlBindingVirtualRelationRecursive;
}

export interface NqlBindingColumnLineage {
	readonly kind: 'directProjection';
	readonly sourceTable: string;
	readonly sourceColumn: string;
	readonly outputColumn: string;
}

export interface NqlBindingRelationFilterMetadata {
	readonly sourceTable?: string;
	readonly unsafeReason?: string;
	readonly directProjectionLineage?: readonly NqlBindingColumnLineage[];
	readonly relations: readonly NqlBindingVirtualRelation[];
	readonly scalarRelations?: readonly NqlBindingVirtualRelation[];
}

/**
 * Neutral per-column type info for a binding's output schema.
 * ARCH-001: dialect-neutral — the adapter maps `type`/`fn` to a PG type name.
 */
export type NqlBindingColumnTypeInfo =
	| {
			readonly kind: 'column';
			readonly type: ColumnType;
			readonly originalDbType?: string;
			readonly originalDbTypeSchema?: string;
			readonly originalDbTypeSchemaScope?: 'target' | 'absolute';
	  }
	| { readonly kind: 'aggregate'; readonly fn: 'count' };

/** Reason a binding output column's type could not be statically resolved. */
export type NqlBindingColumnUntypeableReason =
	| 'computed-expression'
	| 'unsupported-aggregate'
	| 'unresolvable-source'
	| 'duplicate-output-name'
	| 'aliased-returning'
	| 'relation-column';

export interface NqlBindingOutputSchema {
	readonly columns: readonly string[];
	/** The read forwards a wildcard whose physical columns can exceed the model. */
	readonly openPhysicalWildcard?: true;
	/**
	 * Neutral output descriptors declared by the compiler for runtime/materialized
	 * binding rows. Only scalar model-column descriptors are eligible for scalar
	 * read conversion; unresolved/non-scalar descriptors are intentionally
	 * metadata-free.
	 */
	readonly declaredOutputs?: readonly OutputDescriptor[];
	readonly relationFilters?: NqlBindingRelationFilterMetadata;
	/**
	 * Present when EVERY projected column's type is statically resolvable
	 * (completeness invariant — complete or absent, never partial). Keyed by
	 * output column name (post-alias). Deep-frozen at build.
	 */
	readonly columnTypes?: Readonly<Record<string, NqlBindingColumnTypeInfo>>;
	/**
	 * Present ONLY when `columnTypes` is absent: names the first untypeable
	 * output column and why. Computed once at schema build — consumers
	 * (the snapshot gate) must never re-derive it.
	 */
	readonly columnTypesUnavailable?: {
		readonly column: string;
		readonly reason: NqlBindingColumnUntypeableReason;
	};
}

/**
 * The returned columns an adapter's driver decoded from JSON, by output key:
 * `json` for a JSON value, `jsonArray` for an array of JSON values. It is the
 * adapter's own answer about a result; core carries it without reading it.
 * The PostgreSQL adapter reports the columns pg's default json/jsonb parsers
 * decode; a runtime binding sends those back as `JSON.stringify` of the value,
 * which assumes those default parsers.
 */
export type DecodedJsonColumns = Readonly<Record<string, 'json' | 'jsonArray'>>;

export interface NqlRuntimeBinding {
	readonly columns: readonly string[];
	readonly rows: readonly Readonly<Record<string, unknown>>[];
	/**
	 * What `executeWithMeta()` reported for the statement that returned
	 * `rows`. Present whenever the adapter reported it, even when empty; absent
	 * for an adapter without that metadata.
	 */
	readonly decodedJsonColumns?: DecodedJsonColumns;
	readonly declaredOutputs?: readonly OutputDescriptor[];
	/** Per-column type info carried from the binding's output schema (absent → fall back to model-walk anchor resolution). */
	readonly columnTypes?: Readonly<Record<string, NqlBindingColumnTypeInfo>>;
}

export type NqlProgramSequenceStep =
	| {
			readonly kind: 'query';
			readonly query: QueryIntent;
			readonly bindName?: string;
			readonly final: boolean;
			readonly snapshot?: true;
	  }
	| {
			readonly kind: 'mutation';
			readonly mutation: MutationIntent;
			readonly bindName?: string;
			readonly final: boolean;
	  };

export interface CompiledNqlQuery {
	readonly query?: QueryIntent;
	/** Optional prebuilt plan for the final query leaf. Used when NQL binding-final queries need synthetic planner decisions. */
	readonly plan?: PlanReport;
	/** CTE query (WITH clause): wraps outer QueryIntent in CteQueryIntent */
	readonly cteQuery?: CteQueryIntent;
	readonly mutation?: MutationIntent;
	readonly returning?: readonly string[];
	/** Named bindings from `| bind X` clauses (CTE source queries) */
	readonly bindings?: ReadonlyMap<string, QueryIntent>;
	/** Output column schemas for named NQL bindings. Required for direct bundle validation. */
	readonly bindingOutputSchemas?: ReadonlyMap<string, NqlBindingOutputSchema>;
	/** Named mutation bindings from `mutation | select cols | bind X` clauses. */
	readonly mutationBindings?: ReadonlyMap<string, MutationIntent>;
	/** Runtime row bindings materialized as typed CTEs by the adapter. */
	readonly runtimeBindings?: ReadonlyMap<string, NqlRuntimeBinding>;
	/** Source-ordered NQL statements for multi-statement program execution. */
	readonly nqlProgramSequence?: readonly NqlProgramSequenceStep[];
	/** Set operation (UNION/INTERSECT/EXCEPT) wrapping two queries */
	readonly setOperation?: SetOperationIntent;
}

/**
 * Options for streaming query results.
 *
 * Streaming adapters that own the cursor transaction may apply the transaction
 * begin options to that cursor transaction. `statementTimeoutMs` is PostgreSQL's
 * per-command timeout: it bounds each DECLARE/FETCH/CLOSE separately, not the
 * whole stream wall-clock. Time spent by a slow consumer between chunks is idle
 * time in transaction and is not counted; a single slow FETCH past the bound
 * cancels the stream.
 *
 * Serializable streams can fail late, including after rows have already been
 * yielded. Consumers must not treat side effects driven by streamed rows as
 * committed until iteration completes cleanly.
 */
export interface AdapterStreamOptions extends TransactionBeginOptions {
	/** Number of rows to fetch per chunk */
	readonly chunkSize?: number;
	/** AbortSignal is intentionally unsupported on stream-owned transactions. */
	readonly signal?: never;
}

/** Options for a typed read stream. Adapters validate the options they accept. */
export interface AdapterTypedStreamOptions
	extends Omit<AdapterStreamOptions, 'signal'> {
	readonly signal?: AbortSignal;
}

/**
 * Alias mode for included relation columns.
 *
 * - `'always'` (default): Alias all columns from included tables (e.g., `"author.id"`, `"author.name"`)
 * - `'onCollision'`: Only alias columns that exist in multiple tables (e.g., `id`, `createdAt`)
 *
 * Note: `'never'` is intentionally excluded as it would cause data loss from duplicate column names.
 */
export type AliasIncludedColumnsMode = 'always' | 'onCollision';

/**
 * Describes the casing convention used for column names in the database.
 * This is the intuitive "what does your DB look like?" type:
 *
 * - `'snake_case'`: DB columns use snake_case → adapter transforms to camelCase for JS
 * - `'camelCase'`: DB columns use camelCase → no transformation needed
 * - `'preserve'`: No transformation applied
 */
export type DbCasing = 'snake_case' | 'camelCase' | 'preserve';

/**
 * Options for query compilation.
 * Extends CompileOptionsBase with core-specific options.
 */
export interface CompileOptions extends CompileOptionsBase {
	/** Model IR for relation lookups during compilation */
	readonly model?: ModelIR;
	/**
	 * Alias mode for included relation columns.
	 * @default 'always'
	 */
	readonly aliasIncludedColumns?: AliasIncludedColumnsMode;
}

// ============================================================================
// Dump (Observability)
// ============================================================================

/**
 * Metadata for a query dump.
 */
export interface DumpMeta {
	readonly schema?: string;
	readonly queryName?: string;
	readonly correlationId?: string;
	readonly compiledAt?: Date;
	readonly compileCache?: CompileCacheReport;
}

/** State of the compiled statement cache for a fluent read's dump. */
type CompileCacheReport =
	| { readonly state: 'new' | 'seen' | 'stored' }
	| {
			readonly state: 'bypassed';
			readonly reason:
				| 'model'
				| 'adapter'
				| 'hooks'
				| 'defaultFilters'
				| 'planOptions'
				| 'construct'
				| 'value'
				| 'size';
	  }
	| {
			readonly state: 'notReusable';
			readonly reason: 'warning' | 'error' | 'refused' | 'mismatch' | 'size';
	  };

/**
 * A dump contains the plan, compiled SQL, and parameters for observability.
 */
export interface DumpSequenceStep {
	readonly sql: string;
	readonly params: readonly unknown[];
	readonly bindName?: string;
	readonly kind?: 'query' | 'mutation';
}

export interface Dump {
	readonly plan?: PlanReport | undefined;
	readonly sql: string;
	readonly params: readonly unknown[];
	readonly meta?: DumpMeta;
	readonly sequence?: readonly DumpSequenceStep[];
}

// ============================================================================
// Split Adapter Interfaces (DX-104: ISP Compliance)
// ============================================================================

/**
 * Base adapter interface - core capabilities all adapters must have.
 */
export interface BaseAdapter {
	/** Adapter capabilities for feature detection */
	readonly capabilities: AdapterCapabilities;

	/**
	 * Optional per-instance connection state.
	 *
	 * Adapters that omit this retain the existing capability-only execution
	 * checks. Adapters that declare an unavailable connection let core return
	 * their actionable refusal before any capability preflight.
	 */
	readonly connectionAvailability?: ConnectionAvailability;

	/**
	 * Optional side-effect-free execution availability check.
	 *
	 * When omitted, core checks the execution members on the adapter port.
	 */
	executionAvailable?(): boolean;

	/**
	 * Whether this adapter instance is scoped inside a transaction.
	 * Compile-only adapters and adapters without an active transaction report false.
	 */
	readonly inTransaction: boolean;

	/**
	 * Dialect capabilities for planner strategy selection.
	 * Determines which SQL features the adapter's database supports
	 * (LATERAL JOIN, json_agg, window functions, etc.).
	 */
	readonly dialectCapabilities: DialectCapabilities;

	/**
	 * Validate an identifier (table name, column name, schema name).
	 * Throws if the identifier contains unsafe characters.
	 */
	validateIdentifier(value: string, type: string): void;
}

/** A resolved relation and its authored result shape, before the compiler chooses SQL. */
export interface IncludeStrategyRequest {
	readonly relation: RelationIR;
	/** Selection, filter, order and limits, including those of descendant includes. */
	readonly include: IncludeIntent;
	/** The requested output after inheriting a flat parent. */
	readonly output: 'flat' | 'nested';
	/** This include or one of its descendants limits rows per parent. */
	readonly hasPerParentLimit: boolean;
	/** The active default filter on the target table. */
	readonly defaultFilter: WhereIntent | undefined;
	readonly intentPath: string;
	readonly relationPath: string;
	readonly parent:
		| {
				readonly strategy: ResolvedIncludeStrategy;
				readonly output: 'flat' | 'nested';
		  }
		| undefined;
	readonly joinDropsData: boolean;
	/** Binding choice from the explicit join, relation hint or applicable planner default. */
	readonly requested:
		| Pick<IncludeStrategyDecision, 'strategy' | 'reason'>
		| undefined;
}

/** The chosen SQL strategy, its cause and other candidates in preference order. */
export interface IncludeStrategyDecision {
	readonly strategy: ResolvedIncludeStrategy;
	readonly reason: string;
	readonly alternatives: readonly ResolvedIncludeStrategy[];
	/** The requested strategy whose validation and result shape this decision preserves. */
	readonly equivalentTo?: ResolvedIncludeStrategy;
	/** The author's capability override changed which strategy the compiler chose. */
	readonly chosenByCapabilityOverride?: true;
}

/**
 * Compiling adapter - can compile plans to SQL queries.
 */
export interface CompilingAdapter extends BaseAdapter {
	/** Validate the original NQL bundle and optionally return its normalized form. */
	validateNqlBundle?(
		bundle: CompiledNqlQuery,
		options?: CompileOptions,
		// biome-ignore lint/suspicious/noConfusingVoidType: An adapter may validate the bundle without replacing it.
	): CompiledNqlQuery | void;
	/** Check a program step's read shape before execution opens a transaction or runs hooks. */
	preflightNqlProgramStep?(
		bundle: CompiledNqlQuery,
		options: CompileOptions,
	): void;

	/**
	 * Choose how to realize an ordinary include. The compiler emits the chosen
	 * strategy. A free choice for nested output must preserve root cardinality.
	 * An explicit author choice retains its semantics.
	 */
	resolveIncludeStrategy?(
		request: IncludeStrategyRequest,
		dialectCapabilitiesOverride?: DialectCapabilities,
	): IncludeStrategyDecision;

	/** Compile a plan to executable SQL. */
	compile<T = unknown>(
		plan: PlanReport | CompiledNqlQuery,
		options?: CompileOptions,
	): CompiledQuery<T>;

	/** Compile an insert intent to executable SQL. */
	compileInsert(intent: InsertIntent, options?: CompileOptions): CompiledQuery;

	/** Compile an insert-from intent to executable SQL (NQL-ALIGN). */
	compileInsertFrom(
		intent: InsertFromIntent,
		options?: CompileOptions,
	): CompiledQuery;

	/** Compile an update intent to executable SQL. */
	compileUpdate(intent: UpdateIntent, options?: CompileOptions): CompiledQuery;

	/**
	 * Compile a batch update intent to executable SQL (BATCH-001). An intent
	 * carrying `duplicateMatchCheck: true` is honoured only by an adapter whose
	 * capabilities declare `supportsBatchDuplicateMatchCheck`; a direct caller
	 * checks that flag before passing the option.
	 */
	compileBatchUpdate(
		intent: BatchUpdateIntent,
		options?: CompileOptions,
	): CompiledQuery;

	/** Compile a delete intent to executable SQL. */
	compileDelete(intent: DeleteIntent, options?: CompileOptions): CompiledQuery;

	/** Compile an upsert intent to executable SQL (DX-026). */
	compileUpsert(intent: UpsertIntent, options?: CompileOptions): CompiledQuery;

	/** Compile an upsert-from intent to executable SQL (NQL-BIND). */
	compileUpsertFrom(
		intent: UpsertFromIntent,
		options?: CompileOptions,
	): CompiledQuery;

	/**
	 * Compile an insert-select intent (the rows of a batch read, or of a CTE of
	 * a `withCte` chain) to executable SQL (#1189, #1212). Optional: core
	 * refuses the intent for an adapter without it.
	 */
	compileInsertSelect?(
		intent: InsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery;

	/**
	 * Compile an upsert-select intent (the rows of a batch read, or of a CTE of
	 * a `withCte` chain) to executable SQL (#1189, #1212). Optional: core
	 * refuses the intent for an adapter without it.
	 */
	compileUpsertSelect?(
		intent: UpsertSelectIntent,
		options?: CompileOptions,
	): CompiledQuery;

	/** Compile a recursive CTE plan to executable SQL. */
	compileRecursive<T = unknown>(
		report: RecursivePlanReport,
		model: ModelIR,
		options?: CompileOptions,
	): CompiledQuery<T>;

	/** Compile a CTE query backed by unnest() arrays (BATCH-001). */
	compileCteQuery<T = unknown>(
		intent: CteQueryIntent,
		options?: CompileOptions,
	): CompiledQuery<T>;

	/** Compile a set operation (UNION / INTERSECT / EXCEPT) to SQL. */
	compileSetOperation<T = unknown>(
		intent: SetOperationIntent,
		model: ModelIR,
		options?: CompileOptions,
	): CompiledQuery<T>;

	/**
	 * Compile a FROM-less SELECT expression to SQL (e.g. SELECT nextval('seq')).
	 * The expression has no row: a column or relation read outside a subquery
	 * body is refused.
	 */
	compileSelectExpression<T = unknown>(
		expr: ExpressionIntent,
		options?: CompileOptions,
	): CompiledQuery<T>;

	/** Create a dump for observability. */
	createDump(plan: PlanReport, query: CompiledQuery, meta?: DumpMeta): Dump;
}

/**
 * Executing adapter - can execute compiled queries.
 */
export interface ExecutingAdapter extends BaseAdapter {
	/** Execute a query and return all results. */
	execute<T>(query: CompiledQuery<T>): Promise<T[]>;

	/** Execute a compiled query and return the rows plus result metadata, when the adapter supports it. */
	executeWithMeta?(query: CompiledQuery): Promise<{
		readonly rows: readonly unknown[];
		readonly rowCount: number;
		readonly command?: string;
		/** The returned columns the driver decoded from JSON, when the adapter knows. */
		readonly decodedJsonColumns?: DecodedJsonColumns;
	}>;

	/**
	 * Return the database's plan of a compiled read, when the adapter supports
	 * it: a string for `'text'`, data in the database's own shape for `'json'`.
	 *
	 * The query runs only with `analyze: true`. As with `execute()`, the caller
	 * answers for what the query does; the builders send reads only.
	 */
	explain?(
		query: CompiledQuery,
		options?: ExplainReadOptions,
	): Promise<unknown>;

	/** Execute a query and return the first result or null. */
	executeOne<T>(query: CompiledQuery<T>): Promise<T | null>;

	/** Execute a query and return the first result or throw. */
	executeOneOrThrow<T>(query: CompiledQuery<T>): Promise<T>;
}

/** What to ask of the database's plan. */
export interface ExplainReadOptions {
	/** Run the read and report what was measured. Off by default. */
	readonly analyze?: boolean;
	/** `'text'` (default) for reading, `'json'` for the plan as data. */
	readonly format?: 'text' | 'json';
}

/**
 * Streaming adapter - can stream query results.
 */
export interface StreamingAdapter extends BaseAdapter {
	/**
	 * Validate typed stream options before preparing the stream or invoking
	 * query hooks. Adapters implementing this method participate in typed
	 * stream cancellation, including closure while a query hook is pending.
	 */
	validateStreamOptions?(options: AdapterTypedStreamOptions | undefined): void;

	/** Stream query results as an async iterable iterator. */
	stream<T>(
		query: CompiledQuery<T>,
		options?: AdapterTypedStreamOptions,
	): AsyncIterableIterator<T>;
}

/**
 * Options for database introspection.
 */
export interface IntrospectionOptions {
	/** Catalog schema name to introspect. Omission uses the adapter's default. */
	readonly schema?: string;
	/** Tables to include (default: all). Applied before exclude. */
	readonly include?: readonly string[];
	/** Tables to exclude, as names or as patterns the adapter describes. */
	readonly exclude?: readonly string[];
	/** Also give `catalogNames` in the result. */
	readonly catalogNames?: boolean;
	/** Also give `unsaid` in the result. */
	readonly unsaid?: boolean;
}

/**
 * What a fact is about. The order of the warnings depends on it. `rowSecurity`
 * says that row-level security is enabled: for a table of the model, one warning
 * with its policies replaces the text of the fact.
 */
export type UnsaidFactKind =
	| 'rowSecurity'
	| 'forcedRowSecurity'
	| 'trigger'
	| 'rule'
	| 'exclusion'
	| 'keyOption'
	| 'primaryKey'
	| 'partitioning'
	| 'inheritance'
	| 'materializedView'
	| 'view'
	| 'foreignTable'
	| 'sequence'
	| 'enum'
	| 'generated'
	| 'identity'
	| 'indexOrder'
	| 'collation'
	| 'storage'
	| 'notNull'
	| 'comment';

/** Something that the database has and that a declared schema does not say. */
export interface UnsaidFact {
	/** The whole warning, with the names of the database. */
	readonly text: string;
	readonly kind?: UnsaidFactKind;
	/** The table, or the relation of another kind, that has it. */
	readonly relation?: string;
}

/**
 * Result of database introspection.
 * Extends ModelIR with introspection-specific metadata.
 */
export interface IntrospectionResult extends ModelIR {
	/** Timestamp when introspection was performed */
	readonly introspectedAt: Date;
	/** Warnings from introspection (e.g., unsupported types) */
	readonly warnings?: readonly string[];
	/** Those of `warnings` that are about the relations of this model only. */
	readonly relationWarnings?: readonly string[];
	/**
	 * The tables, views and sequences of the catalog schema with all their
	 * columns, also those that the options leave out. Only when asked for.
	 */
	readonly catalogNames?: ReadonlyMap<string, readonly string[]>;
	/**
	 * The tables whose primary key the role of the connection cannot read whole, so
	 * that the model gives them none. Absent when there is no such table.
	 */
	readonly unreadPrimaryKeys?: readonly string[];
	/** Hierarchy patterns detected during introspection (adjacency-list / edge-table) */
	readonly hierarchies?: readonly HierarchyIR[];
	/**
	 * The UNIQUE constraints over several columns that the database has, by table.
	 * `TableIR.uniqueConstraints` holds declared ones, so it stays absent here.
	 */
	readonly uniqueConstraints?: ReadonlyMap<
		string,
		readonly UniqueConstraintIR[]
	>;
	/** The CHECK constraints that the database has, by table, to declare them. */
	readonly checkConstraints?: ReadonlyMap<
		string,
		readonly IntrospectedCheckConstraint[]
	>;
	/** The defaults that are exactly a label of an enum or the next value of a sequence. */
	readonly defaultFacts?: ColumnDefaultFacts;
	/** The columns whose type is an object of the schema that was read. */
	readonly schemaTypes?: SchemaBinding;
	/**
	 * What the database has and the model does not say. An empty list says that
	 * there is none. Without a list, the adapter does not read them, or was not asked.
	 */
	readonly unsaid?: readonly UnsaidFact[];
}

/** A CHECK constraint of the database. */
export interface IntrospectedCheckConstraint {
	readonly name: string;
	/** The condition alone, in SQL that the adapter accepts in a declaration. */
	readonly expression: string;
	/** The columns that the condition uses, by their database names. */
	readonly columns: readonly string[];
	/** The condition uses the whole row, by the name of the table. */
	readonly wholeRow?: true;
	readonly notValid?: true;
	readonly noInherit?: true;
	readonly notEnforced?: true;
}

/**
 * A database-neutral schema change reported by a live schema comparison.
 */
export interface SchemaChange {
	readonly kind: string;
	readonly table: string;
	readonly column?: string;
	readonly destructive: boolean;
	readonly details: string;
	readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Aggregate counts for a schema diff.
 */
export interface DiffSummary {
	readonly tables: { readonly added: number; readonly dropped: number };
	readonly columns: {
		readonly added: number;
		readonly dropped: number;
		readonly altered: number;
	};
	readonly indexes: { readonly added: number; readonly dropped: number };
	readonly constraints: {
		readonly added: number;
		readonly dropped: number;
		readonly altered: number;
	};
}

/**
 * Database-neutral schema diff returned by live schema comparison.
 */
export interface SchemaDiff {
	readonly changes: readonly SchemaChange[];
	readonly hasDestructive: boolean;
	readonly summary: DiffSummary;
}

/**
 * Introspecting adapter - can introspect database schema.
 */
export interface IntrospectingAdapter extends BaseAdapter {
	/** Database column casing convention */
	readonly dbCasing?: DbCasing;
	/**
	 * Introspect the database schema and return a ModelIR. It keeps the database
	 * names of tables and columns, and has its own relation names, which differ
	 * from those of getSchemaFromDb() and of an exported file.
	 */
	introspect(options?: IntrospectionOptions): Promise<IntrospectionResult>;

	/** What a schema made from the introspected model asks of this database. */
	readonly schemaTranslation?: SchemaTranslationAnswers;
}

/** The rules of the database that a schema made from it must respect. */
export interface SchemaTranslationAnswers {
	/** The database name written for a name of the schema. */
	readonly databaseName?: (name: string, casing: DbCasing) => string;
	/** The name computed for the primary key of a table. */
	readonly primaryKeyName?: (table: string) => string;
	/** The name computed for the UNIQUE constraint of a `unique: true` column. */
	readonly uniqueConstraintName?: (table: string, column: string) => string;
	/** A seed for relation aliases when the catalogue has multiple unnamed keys to one table. */
	readonly unnamedForeignKeyIdentity?: (key: ForeignKeyIR) => string;
	/** Why the adapter cannot create this index, or nothing. */
	readonly indexRefusal?: (table: string, index: IndexIR) => string | undefined;
	/** How to declare the type of a column, with the enums that are declared. */
	readonly columnType?: (
		column: ColumnIR,
		enums: readonly EnumIR[],
	) => {
		/** The `dbType` to write. Absent when the schema type is enough. */
		readonly dbType?: string | { readonly enum: string; readonly array?: true };
		/** A type that the adapter does not create. */
		readonly missing?: string;
		/** Why the type cannot be written. */
		readonly refusal?: string;
	};
	/** Why the adapter cannot create this enum, or nothing. */
	readonly enumRefusal?: (value: EnumIR) => string | undefined;
	/** Why the adapter cannot create a sequence of this name, or nothing. */
	readonly sequenceRefusal?: (name: string) => string | undefined;
	/** Why the adapter cannot write this default from a declaration, or nothing. */
	readonly defaultRefusal?: (value: unknown) => string | undefined;
	/** Why the adapter cannot create this CHECK constraint, or nothing. */
	readonly checkRefusal?: (
		name: string,
		expression: string,
	) => string | undefined;
}

/**
 * Transactional adapter - supports database transactions.
 */
export interface TransactionalAdapter<DB = unknown> extends BaseAdapter {
	/** Execute a callback within a database transaction. */
	transaction<T>(
		fn: (adapter: Adapter<DB>) => Promise<T>,
		options?: TransactionOptions,
	): Promise<T>;

	/**
	 * Execute a callback on one pinned physical connection without opening a
	 * transaction.
	 */
	withPinnedConnection?<T>(
		fn: (adapter: Adapter<DB>) => Promise<T>,
		options?: PinnedConnectionOptions,
	): Promise<T>;

	/** Create a schema-scoped adapter for multi-tenant queries. */
	withSchema(schemaName: string): Adapter<DB>;
}

/**
 * Raw SQL adapter - can execute raw SQL directly.
 *
 * @warning **SECURITY RISK: POTENTIAL SQL INJECTION**
 * Use the adapter dialect's parameter placeholders for all values.
 */
export interface RawSqlAdapter extends BaseAdapter {
	/**
	 * Execute raw SQL directly - the ultimate escape hatch.
	 *
	 * @param sql - Raw SQL string with parameter placeholders
	 * @param parameters - Parameter values (safely bound by driver)
	 */
	executeRaw<T = unknown>(
		sql: string,
		parameters?: readonly unknown[],
	): Promise<T[]>;

	/** Stream a raw SQL query, if the adapter exposes a raw streaming escape hatch. */
	streamRaw?<T = unknown>(
		sql: string,
		parameters?: readonly unknown[],
		options?: AdapterStreamOptions,
	): AsyncIterableIterator<T>;
}

// ============================================================================
// Table DDL Operation Types (DDL-TABLE-001)
// Defined here so adapter.ts can reference them without importing from @dbsp/core.
// ============================================================================

/** A column reference in an index: either a column name or an expression. */
export type IndexColumnDef<DialectOptions = unknown> =
	| string
	| {
			/** Caller-authored SQL expression using physical column names. */
			readonly expression: string;
			readonly dialectOptions?: DialectOptions;
	  };

/** Options for CREATE INDEX. */
export type CreateIndexOptions<
	DialectOptions = unknown,
	ColumnDialectOptions = unknown,
> = {
	readonly name: string;
	readonly columns: readonly IndexColumnDef<ColumnDialectOptions>[];
	readonly unique?: boolean;
	readonly ifNotExists?: boolean;
	/** Options interpreted by the chosen adapter. */
	readonly dialectOptions?: DialectOptions;
};

/** Options for DROP INDEX. */
export type DropIndexOptions = {
	readonly ifExists?: boolean;
	readonly cascade?: boolean;
	readonly concurrently?: boolean;
};

/** Options for VACUUM. */
export type VacuumOptions = {
	readonly full?: boolean;
	readonly analyze?: boolean;
};

/** Options for TRUNCATE. */
export type TruncateOptions = {
	readonly cascade?: boolean;
	readonly restartIdentity?: boolean;
};

/** Options for ALTER COLUMN. */
export type AlterColumnOptions = {
	readonly type?: string;
	/** USING expression for the type conversion. Column names in this physical SQL use database names after `dbCasing`; identifiers inside it are not rewritten. */
	readonly using?: string;
	readonly setNotNull?: boolean;
	/** New column default. `{ sql: string }` and a string ending in `()` are emitted as SQL text, not parameterized; column names in that text are database names after `dbCasing`, which does not rewrite them. */
	readonly setDefault?: unknown;
	readonly dropDefault?: boolean;
};

/** Index metadata returned by listIndexes(). */
export type IndexInfo = {
	/** Adapter identity for checked drops. PostgreSQL gives a recreated index a new identity. SQLite checks the table and definition. */
	readonly id: string;
	readonly name: string;
	readonly definition: string;
	readonly unique: boolean;
	readonly method: string;
};

// ============================================================================
// Table DDL Generator Adapter (DDL-TABLE-001)
// ============================================================================

/**
 * Mixin for adapters that can generate table-scoped DDL SQL strings.
 * When present on an adapter, buildTableDDL in core delegates SQL generation
 * to these methods instead of generating SQL inline.
 *
 * Each method takes an optional last `model`: the model of the calling ORM, which
 * declares the names in the other arguments. It takes precedence over a model of
 * the adapter, as `CompileOptions.model` does. A direct call can omit it.
 */
export interface TableDDLGeneratorAdapter {
	/** Truncate a table when the adapter must check live state within the write. */
	truncateTable?(
		table: string,
		schemaName: string,
		options?: TruncateOptions,
		model?: ModelIR,
	): Promise<void>;

	/** Alter a column when the adapter must check live state within the write. */
	alterTableColumn?(
		table: string,
		schemaName: string,
		column: string,
		options: AlterColumnOptions,
		model?: ModelIR,
	): Promise<void>;

	/**
	 * Generate SQL for TRUNCATE TABLE.
	 */
	generateTruncate?(
		table: string,
		schemaName: string,
		options?: TruncateOptions,
		model?: ModelIR,
	): string;

	/**
	 * Generate SQL for VACUUM.
	 */
	generateVacuum?(
		table: string,
		schemaName: string,
		options?: VacuumOptions,
		model?: ModelIR,
	): string;

	/**
	 * Generate SQL for ALTER TABLE ... ALTER COLUMN.
	 */
	generateAlterColumn?(
		table: string,
		schemaName: string,
		column: string,
		options: AlterColumnOptions,
		model?: ModelIR,
	): string;

	/**
	 * Generate SQL for CREATE INDEX.
	 * An executing helper supplies `purpose: 'execute'` so the adapter
	 * can enforce execution restrictions for its dialect options.
	 */
	generateCreateIndex(
		table: string,
		schemaName: string,
		options: CreateIndexOptions,
		purpose?: 'execute',
		model?: ModelIR,
	): string;

	/**
	 * Drop one index of `schemaName`, or one index of `table` in that schema.
	 *
	 * A string designates the live index of that exact name or the index that the
	 * model declares under it. With an entry from `listIndexes()`, the adapter
	 * checks the live identity and refuses a different table or schema. The adapter
	 * reads the live indexes first and refuses when the target designates two indexes,
	 * or none and `ifExists` is not set.
	 */
	dropIndex?(
		target: string | IndexInfo,
		schemaName: string,
		options?: DropIndexOptions,
		table?: string,
		model?: ModelIR,
	): Promise<void>;

	/**
	 * List all indexes on a table, with optional name pattern filter.
	 */
	listIndexes?(
		table: string,
		schema?: string,
		options?: { namePattern?: string },
		model?: ModelIR,
	): Promise<IndexInfo[]>;

	/**
	 * Check whether the table has an index that the name designates, with the
	 * same matching as `dropIndex()`.
	 */
	indexExists?(
		name: string,
		table: string,
		schema?: string,
		model?: ModelIR,
	): Promise<boolean>;

	/**
	 * Return the total storage size of a table in bytes.
	 * Requires a live pool connection — compile-only adapters must throw.
	 */
	storageSize?(
		table: string,
		schema?: string,
		model?: ModelIR,
	): Promise<number>;
}

// ============================================================================
// Table Transfer Adapter
// ============================================================================

/** Format of the CSV file of `exportCsv()` and `importCsv()`. */
export type CsvOptions = {
	/** Character between two cells. Default: `,`. */
	readonly delimiter?: string;
	/** Character around a cell. Default: `"`. */
	readonly quote?: string;
	/** Text of a NULL, written without quotes. Default: empty. */
	readonly nullText?: string;
	/** Whether the first record holds the declared column names. Default: `true`. */
	readonly header?: boolean;
};

/** CSV options that core has checked and completed with their defaults. */
export type CsvFormat = Required<CsvOptions>;

/** Bytes of an export. They can be read once. */
export interface CsvExport extends AsyncIterable<Uint8Array> {
	/**
	 * Number of rows, once the iteration has ended normally and the database has
	 * confirmed the export. `undefined` in every other state.
	 */
	readonly rowCount: number | undefined;
}

/** Bytes of a CSV file. */
export type CsvSource = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

/**
 * Mixin for adapters that can write a table to CSV and read it back.
 *
 * `table` and the names of a header are declared names, which `model`, the model
 * of the calling ORM, resolves. Core has checked `format`, and that the table has
 * at least one declared column.
 */
export interface TableTransferAdapter {
	/** Sends nothing and takes no connection before the first read. */
	exportCsv?(
		table: string,
		schemaName: string,
		format: CsvFormat,
		model: ModelIR,
	): CsvExport;

	/** Insert all the rows of `source`, or none, and return their number. */
	importCsv?(
		table: string,
		schemaName: string,
		source: CsvSource,
		format: CsvFormat,
		model: ModelIR,
	): Promise<number>;
}

// ============================================================================
// Convenience Composed Types (DX-104)
// ============================================================================

// ============================================================================
// Full Adapter Interface
// ============================================================================

/**
 * Database adapter interface - full adapter with all capabilities.
 *
 * @typeParam DB - Database schema type for type inference
 */
export interface Adapter<DB = unknown>
	extends CompilingAdapter,
		ExecutingAdapter,
		StreamingAdapter,
		IntrospectingAdapter,
		TransactionalAdapter<DB>,
		RawSqlAdapter,
		TableDDLGeneratorAdapter,
		TableTransferAdapter {
	/**
	 * Naming convention used by this adapter.
	 *
	 * @since ARCH-006
	 */
	readonly dbCasing: DbCasing;

	/** Capture compiler inputs for a new ORM. An absent result keeps live compilation. */
	captureCompiler?(
		captureModel: (source: ModelIR) => ModelIR | undefined,
	): CapturedCompiler | undefined;

	/** Report unsupported uses of DDL features for a new ORM. */
	schemaFeatureAdmission?(
		model: ModelIR,
		profile?: DialectCapabilities,
	): SchemaFeatureAdmission;

	/**
	 * Execute a DDL statement directly (e.g. TRUNCATE, VACUUM, ALTER TABLE, CREATE INDEX).
	 * Optional — adapters that do not provide DDL execution omit this method.
	 *
	 * @since DDL-TABLE-001
	 */
	executeDDL?(sql: string): Promise<void>;
}

/** Detached statement data and zero-based parameter positions for every slot. */
interface CompiledReadTemplate {
	readonly sql: string;
	readonly columnMetadata:
		| readonly (readonly [string, CompiledColumnMetadata])[]
		| undefined;
	readonly outputKeyMap: readonly (readonly [string, string])[] | undefined;
	readonly resultProjection?: string;
	readonly parameterCount: number;
	readonly positions: readonly (readonly number[])[];
}

/** Compiler-only adapter operations backed by inputs owned at ORM creation. */
interface CapturedCompiler
	extends Omit<
		CompilingAdapter,
		'capabilities' | 'inTransaction' | 'validateIdentifier'
	> {
	readonly schemaName: string | undefined;
	readonly dbCasing: DbCasing;
	readonly compileCapabilities: Pick<
		AdapterCapabilities,
		| 'supportsReturning'
		| 'supportsSchemas'
		| 'supportsRecursiveCTE'
		| 'supportsWindowFunctions'
		| 'supportsArrayType'
		| 'supportsBatchDuplicateMatchCheck'
		| 'supportsInsertMatchInput'
		| 'supportsSetOperationTail'
	>;
	/** Encode the effective schema scope for a read on this captured compiler. */
	scope(options: CompileOptions): string;
	compileTemplate(
		plan: PlanReport,
		options: CompileOptions,
		slots: readonly object[],
	):
		| {
				readonly query: CompiledQuery;
				readonly positions: readonly (readonly number[])[];
		  }
		| undefined;
	bind(
		template: CompiledReadTemplate,
		values: readonly unknown[],
	): CompiledQuery;
}

/**
 * @deprecated Existing `CompileOnlyAdapter` annotations remain valid. Use
 * `Adapter` when direct execution calls are needed.
 */
export type CompileOnlyAdapter<DB = unknown> = CompilingAdapter &
	TableDDLGeneratorAdapter & {
		/** Naming convention used by this adapter. */
		readonly dbCasing: DbCasing;

		/** Create a schema-scoped compile-only adapter. */
		withSchema(schemaName: string): CompileOnlyAdapter<DB>;
	};

// ============================================================================
// DDL Feature Negotiation (CAPS-001/002)
// ============================================================================

/** Behavior when schema uses features the adapter doesn't support */
export type UnsupportedFeatureBehavior = 'error' | 'warning' | 'ignore';

/** Aligned with DialectCapabilities supportsDDL* flags (1:1 mapping) */
export type DDLFeature =
	| 'enum'
	| 'sequence'
	| 'extension'
	| 'partition'
	| 'checkConstraint'
	| 'onUpdateFK'
	| 'deferredFK'
	| 'identity'
	| 'collation'
	| 'comment'
	| 'indexMethod'
	| 'indexOpclass'
	| 'indexInclude'
	| 'partialIndex'
	| 'expressionIndex'
	| 'indexNullsNotDistinct'
	| 'rowLevelSecurity';

/** A declared schema feature that an adapter cannot support. */
export interface UnsupportedSchemaFeature {
	readonly feature: DDLFeature;
	readonly element: string;
}

/** Ordered adapter diagnostics before ORM warning and error policy is applied. */
export interface SchemaFeatureAdmission {
	readonly adapter: string;
	readonly unsupported: Iterable<UnsupportedSchemaFeature>;
}

/** Version range for a DDL feature — resolved at createDialectCapabilities() time */
export interface DDLFeatureVersionRange {
	/** Minimum database version required (inclusive). E.g., '8.0.16' */
	readonly min?: string;
	/** Maximum database version supported (inclusive, optional). For deprecation. */
	readonly max?: string;
}

/** Per-feature behavior overrides (global default + optional per-feature) */
export interface FeatureBehaviorConfig {
	/** Global default behavior (default: 'warning') */
	readonly default: UnsupportedFeatureBehavior;
	/** Per-feature overrides */
	readonly overrides?: Partial<Record<DDLFeature, UnsupportedFeatureBehavior>>;
}

/** Warning emitted when behavior = 'warning' */
export interface FeatureWarning {
	readonly feature: string;
	readonly adapter: string;
	readonly element: string;
	readonly message: string;
}

// ============================================================================
// Feature Translation Interface (CAPS-005 — design only)
// ============================================================================

/** Type-safe element map: DDLFeature → IR type (INV-12) */
export interface DDLFeatureElementMap {
	enum: EnumIR;
	sequence: SequenceIR;
	extension: string;
	partition: PartitionIR;
	checkConstraint: CheckConstraintIR;
	onUpdateFK: ForeignKeyIR;
	deferredFK: ForeignKeyIR;
	identity: ColumnIR;
	collation: ColumnIR;
	comment: { target: 'table' | 'column'; name: string; comment: string };
	indexMethod: IndexIR;
	indexOpclass: IndexIR;
	indexInclude: IndexIR;
	partialIndex: IndexIR;
	expressionIndex: IndexIR;
	indexNullsNotDistinct: IndexIR;
	/** Table with rlsEnabled and/or policies (ENABLE ROW LEVEL SECURITY + CREATE POLICY) */
	rowLevelSecurity: TableIR;
}

/**
 * Interface for translating IR features to dialect-specific SQL.
 * Adapters register translators to handle features their way.
 *
 * @example PG enum translator
 * ```typescript
 * const pgEnumTranslator: FeatureTranslator<'enum'> = {
 *   feature: 'enum',
 *   translate(element, context) {
 *     return [`CREATE TYPE "${element.name}" AS ENUM (${element.values.map(v => `'${v}'`).join(', ')})`];
 *   },
 * };
 * ```
 */
export interface FeatureTranslator<F extends DDLFeature = DDLFeature> {
	/** Which IR feature this translator handles */
	readonly feature: F;
	/** Generate SQL for this feature. Return null to skip (use default behavior). */
	translate(
		element: DDLFeatureElementMap[F],
		context: TranslationContext,
	): string[] | null;
}

export interface TranslationContext {
	readonly schemaName?: string;
	readonly tableName?: string;
	readonly dialectCapabilities: DialectCapabilities;
}
