/**
 * @dbsp/core
 * Schema definition and query planning for db-semantic-planner.
 */

// ============================================================================
// ModelIR Types
// ============================================================================

export type {
	Cardinality,
	ColumnIR,
	ColumnType,
	IncludeStrategy,
	IndexIR,
	ModelIR,
	Optionality,
	TableIR,
} from './model-ir.js';

// CLI-NQL: Relation kind helpers and pseudo-column factory

// ============================================================================
// IntentAST Types
// ============================================================================

export type {
	AggregateExpressionIntent,
	AggregateIntent,
	ExpressionIntent,
	IncludeIntent,
	InsertFromIntent,
	InsertIntent,
	JoinIntent,
	MutationIntent,
	OrderByIntent,
	QueryIntent,
	RecursiveIntent,
	SelectAggregateIntent,
	SelectFieldsIntent,
	SelectIntent,
	SelectWithExpressionsIntent,
	SubqueryRefIntent,
	UpsertFromIntent,
	WhereAndIntent,
	WhereComparisonIntent,
	WhereInIntent,
	WhereIntent,
	WhereLikeIntent,
	WhereNotIntent,
	WhereNullIntent,
	WhereOrIntent,
	WhereRangeIntent,
	WindowIntent,
} from './intent-ast.js';
export {
	isDeleteIntent,
	isInsertIntent,
	isUpdateIntent,
	isUpsertIntent,
} from './intent-ast.js';

// ============================================================================
// Schema DSL (User-facing API)
// ============================================================================

// The values of columns whose dbType is an interval, a point or a circle
export type {
	CircleValue,
	IntervalValue,
	PointValue,
} from './dx/db-type-read-type.js';
// ARCH-005: Unified Schema API
export {
	type ColumnDef,
	isRef,
	type JsonValue,
	type ManyToManyDefinition,
	type ManyToManyOptions,
	manyToMany,
	type RefOptions,
	ref,
	type Schema,
	type SchemaColumnType,
	type SchemaDefinition,
	type SchemaPrimaryKeyOptions,
	type SchemaTableOptions,
	type SchemaUniqueConstraintOptions,
	type SelfRefRoles,
	schema,
	type TableDef,
} from './dx/schema.js';
// ARCH-006: Database introspection → Schema
export { getSchemaFromDb } from './dx/schema-from-db.js';

// ============================================================================
// Conventions (pluralization and casing)
// ============================================================================

export {
	IRREGULAR_PLURALS,
	pluralize,
	singularize,
} from './conventions.js';

// ============================================================================
// Semantic Planner
// ============================================================================

export { NotYetSupportedError } from '@dbsp/types';
export type {
	PlanDecision,
	PlanOptions,
	PlanReport,
	PlanWarning,
} from './planner.js';
export {
	plan,
	planRecursive,
} from './planner.js';

// ============================================================================
// ADR-0003 Transition Planner Interfaces
// ============================================================================

export type {
	Assumption,
	ProvenPlanStep,
} from './transition/index.js';
export {
	admitRecordedIdentity,
	createStagedTransitionOrchestrator,
	isOperationRuntime,
} from './transition/index.js';

// ============================================================================
// Implementation (for advanced use cases)
// ============================================================================

export { ModelIRImpl } from './model-impl.js';

// ============================================================================
// Adapter Interface (for multi-adapter support)
// ============================================================================

export type {
	Adapter,
	AdapterLogger,
	BaseAdapter,
	CompiledAnswer,
	CompiledQuery,
	CompileOptions,
	CompilingAdapter,
	DbCasing,
	Dump,
	ExecutingAdapter,
	ExplainReadOptions,
	IntrospectingAdapter,
	RawSqlAdapter,
	StreamingAdapter,
	TransactionalAdapter,
} from './adapter.js';

// ============================================================================
// DX Layer (Developer Experience)
// ============================================================================

export {
	type AfterMutationHook,
	type AfterMutationObserver,
	type AfterQueryHook,
	type AfterQueryObserver,
	type AggregateExpressionRef,
	type AggregateField,
	type AggregateOptions,
	type AlterColumnOptions,
	type AnyQueryBuilder,
	aggOrderBy,
	and,
	any,
	array,
	arrayAgg,
	avg,
	type BatchValuesOptions,
	type BatchValuesRef,
	type BeforeMutationHook,
	type BeforeQueryHook,
	batchValues,
	boolFn,
	CaseBuilder,
	type CaseValue,
	ColumnNotFoundError,
	type ColumnRef,
	type ColumnSpec,
	type CreateIndexOptions,
	type CsvExport,
	type CsvOptions,
	type CsvSource,
	CteBuilder,
	CteQueryBuilder,
	type CursorPaginatedResult,
	type CursorPaginateOptions,
	caseWhen,
	cast,
	coalesce,
	col,
	columnName,
	count,
	createHookManager,
	createOrm,
	createRawCteBuilder,
	DeleteBuilder,
	type DistinctField,
	type DropIndexOptions,
	denseRank,
	distinct,
	ErrorCode,
	Errors,
	ExecutionError,
	type ExpressionReadOptions,
	ExpressionRef,
	type ExpressionSpec,
	emitWarning,
	eq,
	every,
	exists,
	existsSubquery,
	exprRef,
	extractPseudoColumnKeywords,
	type FullTextSearchField,
	fn,
	fullTextSearch,
	getLogger,
	gt,
	gte,
	type HookManager,
	type IncludeOptions,
	type IndexColumnDef,
	type IndexInfo,
	type InferColumnValue,
	type InferTableRow,
	InsertBuilder,
	InvalidOperationError,
	inArray,
	inSubquery,
	isBatchValuesRef,
	isDistinctFrom,
	isNotNull,
	isNull,
	isSqlRaw,
	type Logger,
	lag,
	lead,
	like,
	literal,
	lt,
	lte,
	type MutationDump,
	type MutationHookContext,
	max,
	min,
	NotFoundError,
	type NqlBuilder,
	type NqlTag,
	namedArg,
	neq,
	none,
	not,
	notExists,
	notExistsSubquery,
	nqlRaw,
	type OnErrorHook,
	type OrmInstance,
	type OrmOf,
	op,
	or,
	outerRef,
	type PaginatedResult,
	type PaginateOptions,
	type PredicateExpressionRef,
	type PredicateRef,
	param,
	type QueryBuilder,
	type QueryHookContext,
	type RangeType,
	type RangeValue,
	RawCteQueryBuilder,
	type RecursiveOptions,
	type ReferenceLeaf,
	type RelationHints,
	RelationNotFoundError,
	type RelationRef,
	ResultHydrator,
	rangeContainedBy,
	rangeContains,
	rangeOverlaps,
	rank,
	raw,
	relationColumn,
	resetLogger,
	rowNumber,
	type SchemaIndexOptions,
	type SchemaOptions,
	type SetOperationBuilder,
	type SetOperationOrderBySpec,
	type SqlRawExpression,
	type StreamOptions,
	SubqueryBuilder,
	SubqueryExpression,
	setLogger,
	silentLogger,
	some,
	sql,
	star,
	subquery,
	sum,
	TABLE_META,
	type TableDDL,
	type TableIndexes,
	TableNotFoundError,
	type TableRef,
	type TruncateOptions,
	textScore,
	UnsafeOperationError,
	UpdateBuilder,
	UpsertBuilder,
	unary,
	unsafeAsPredicate,
	type VacuumOptions,
	wAvg,
	wCount,
	wMax,
	wMin,
	wSum,
} from './dx/index.js';

// ============================================================================
// Dialect Capabilities (CORE-004)
// ============================================================================

export type { DialectCapabilities } from './dialects/index.js';
export { POSTGRESQL_CAPABILITIES } from './dialects/index.js';

// ============================================================================
// SQL Utilities
// ============================================================================

export { normalizeSQL } from './sql-utils.js';

// ============================================================================
// Assertion System (.assert.dbsp)
// ============================================================================

export type {
	Assertion,
	AssertionOutcome,
	AssertionQueryResult,
	AssertionSummary,
	IntentSummary,
	ParseError,
	ParseResult,
	QueryAssertionResult,
} from './assert/index.js';
export {
	assertEquals,
	assertParamsEquals,
	assertParamsType,
	assertSQLEquals,
	parseAssertionFile,
	runAssertions,
	validateAssertionBlocks,
} from './assert/index.js';

export { InvalidJsonAggPayloadError } from './dx/include-payload-hydration.js';

// ============================================================================
// Types named by inferred declarations
// ============================================================================

// A project that emits declarations must be able to name the type of what it
// exports without writing it: a query, a condition, a helper of its own.
// `export-surface.test.ts` says which types that takes. Those marked
// `@internal` where they are declared may change shape in any release.
export type { NqlCompilerOptions } from '@dbsp/nql';
export type {
	AggOrderByArg,
	RecursivePlanReport,
	WhereAnyIntent,
	WhereExistsIntent,
	WhereExistsSubqueryIntent,
	WhereExpressionIntent,
	WhereNotExistsIntent,
	WhereNotExistsSubqueryIntent,
	WhereRelationFilterIntent,
} from '@dbsp/types';
export type { ValueExpression } from './dx/coerce.js';
export type {
	BareOf,
	BodyOf,
	LeafBare,
	LeafQualified,
	LeafUses,
	OuterOf,
	QualifiedOf,
	SameUses,
	Uses,
} from './dx/column-names.js';
export type { WhereOnlyPredicate } from './dx/expressions.js';
export type { NamedAnd, NamedComparison, NamedOr } from './dx/filters.js';
export type { NqlRawFragment } from './dx/nql.js';
export type {
	RawReadOptions,
	RawSqlStatement,
	SelectExpressionResult,
} from './dx/orm-instance-types.js';
export type { InferDB, InferDBInput, RefDefinition } from './dx/schema.js';
export type {
	AllColumns,
	ColumnRefBase,
	TableRefBase,
} from './dx/table-ref.js';
export type {
	AliasedExprColumn,
	ListHierarchyOptions,
	RowSource,
} from './dx/types.js';
export type { WindowBuilder } from './dx/window-functions.js';
export type { StagedTransitionOrchestrator } from './transition/index.js';
