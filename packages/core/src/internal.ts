/**
 * Package-internal implementation surface for adapters and CLI orchestration.
 */

export {
	type AdapterCapabilities,
	type AdapterStreamOptions,
	type CompileOnlyAdapter,
	type ConnectionAvailability,
	type DumpMeta,
	supportsExecution,
	supportsStreaming,
	supportsTransactions,
	type TransactionOptions,
} from './adapter.js';
// Adapter and CLI implementation surface (issue #860).
export {
	ASSERTION_TYPES,
	type AssertionBlock,
	assertContains,
	assertDbColumnExists,
	assertDbOutput,
	assertDbRowsEquals,
	assertDbRowsMax,
	assertDbRowsMin,
	assertDbValueEquals,
	assertIntentHasGroupBy,
	assertIntentHasOrderBy,
	assertIntentHasWhere,
	assertIntentTable,
	assertIntentType,
	assertIntentWith,
	assertMatches,
	assertParamsLength,
	assertParamsValue,
	assertSQLColumn,
	assertSQLJoin,
	assertSQLTable,
	assertSuccess,
	isOverallSuccess,
	requiresDatabase,
	resolveQueryIndex,
} from './assert/index.js';
export { copyDefaultFilters } from './default-filter-map.js';
export {
	DUCKDB_CAPABILITIES,
	MSSQL_CAPABILITIES,
	MYSQL_CAPABILITIES,
	SQLITE_CAPABILITIES,
} from './dialects/index.js';
export {
	assertCompatibleValue,
	coerceReference,
	coerceValue,
	directColumnReference,
	hasReservedValueMark,
	isValueExpression,
	leafKind,
} from './dx/coerce.js';
export { chargedReadEntry } from './dx/compile-cache.js';
export {
	compileCacheVerificationReceipt,
	enableCompileCacheVerification,
	observeCompileCache,
} from './dx/compile-cache-observation.js';
export {
	type CsvHeader,
	type CsvRecordReader,
	csvField,
	csvHeaderRecord,
	csvRecordReader,
	MAX_CSV_CELL_BYTES,
	readCsvHeader,
	resolveCsvFormat,
} from './dx/csv.js';
export {
	CsvSourceFailure,
	CsvSourceReader,
	Interruption,
} from './dx/csv-transfer.js';
export { assertNoOperandReadType } from './dx/expression-read-options.js';
export { DEFAULT_FEATURE_CHECKERS } from './dx/feature-checkers.js';
export { hydratedResultColumns } from './dx/include-payload-hydration.js';
export {
	countDistinctRelationPathsByName,
	deriveRelationPathFromIntentPath,
	isExpressionSpec,
	isWhereIntent,
	type OrderByRecord,
	objectToWhereIntent,
	stringAgg,
	validateTypeName,
} from './dx/index.js';
export {
	casingChanges,
	introspectionWarnings,
	type NotExpressed,
	notExpressedMessage,
	schemaName,
	type TranslatedSchema,
	translateIntrospectedModel,
	withoutTemporalForeignKeys,
} from './dx/introspected-schema.js';
export {
	readMutationCell,
	requiresScalarDocumentTransport,
} from './dx/mutation-capture.js';
export { unsupportedSchemaFeatures } from './dx/negotiate-features.js';
export {
	assertNqlDefaultFilters,
	compileNqlRead,
	createBindingFinalPlan,
	createBindingIncludeDecisions,
	createNqlProgram,
	type NqlProgramWatch,
} from './dx/nql.js';
export { type RefDefinition, validateSchemaIndexOptions } from './dx/schema.js';
export { copyDeclaredExtensions } from './extension-declaration.js';
export {
	describeForeignKeyProblem,
	foreignKeyAttributeProblem,
	statedForeignKeyAttributes,
} from './foreign-key-attributes.js';
export {
	readForeignKeyName,
	recordForeignKeyName,
} from './foreign-key-name.js';
export {
	type CaseExpressionIntent,
	type DeleteIntent,
	isSubqueryRef,
	type LiteralExpressionIntent,
	type SelectAllIntent,
	type UpdateIntent,
	type UpsertIntent,
	type WhereAnyIntent,
	type WhereExistsIntent,
	type WhereNotExistsIntent,
	type WhereRelationFilterIntent,
	type WhereSubqueryIntent,
} from './intent-ast.js';
export type {
	ColumnJsReadType,
	ForeignKeyIR,
	LogicalIdentity,
	OnDeleteAction,
	PartitionIR,
	RelationIR,
	RelationType,
	RequiredEnumLabelIR,
	TableReaddressDeclaration,
} from './model-ir.js';
export { inspectMutationRows } from './mutation-rows.js';
export { forEachIntentNode } from './path-ref-scan.js';
export {
	assertRecursiveEmitNotSet,
	includeStrategyOf,
	normalizeRecursiveIncludeOptions,
	type PlanScope,
	planInScope,
	type RecursivePlanReport,
	selectDeclaredIncludeStrategy,
	validateIncludeInput,
	validateIncludeOptions,
	validateIncludeOrdering,
	validateIncludeStrategy,
	validateRecursiveIncludeStrategy,
	validateRecursiveSetOperation,
	validateResolvedIncludeStrategy,
} from './planner.js';
export {
	ambiguousQualifierMessage,
	elsewhereMessage,
	invisibleQualifierMessage,
	severalBranchesMessage,
} from './range-refusals.js';
export {
	getDeclaringModel,
	getRelationalReadPlan,
	getRelationalReadPolicy,
} from './relational-read-plans.js';
export {
	isRewrittenSubqueryPredicate,
	resolveFromlessExpression,
	resolveReadWhereColumn,
	resolveSelectWhere,
	resolveValueExpression,
} from './resolved-conditions.js';
export {
	observeIncludeDecisions,
	resolveReportIncludes,
} from './resolved-includes.js';
export { requireServerBoolean } from './server-boolean.js';
export {
	type AdmittedDestructiveOutcomeClaim,
	admitDestructiveOutcomeClaim,
	attachDestructiveAuthorityPermit,
	decideDestructiveDecision,
	isDestructiveAuthorityPermit,
} from './transition/destructive-authority.js';
export { escapeDiagnosticText } from './transition/diagnostic-text.js';
export {
	type DurablyLoadedRun,
	isDurablyLoadedRun,
	mintDurablyLoadedRun,
} from './transition/durably-loaded-run.js';
export {
	assertDeclaredEnumMapIdentity,
	EnumNameMapKeyMismatchError,
} from './transition/enum-name.js';
export {
	type ApplicableEvaluation,
	type ApplyPolicy,
	acquireExclusiveTransitionLease,
	acquireTransitionLease,
	acquireTransitionTargetLease,
	advisoryObservationId,
	assertCanonicalizableJson,
	assumptionAccepted,
	assumptionId,
	bindDeclarationSet,
	bindExecutionContract,
	type CapabilityDescriptor,
	type CompareOutcome,
	canonicalJson,
	canonicalJsonDigest,
	checkDelta,
	claimId,
	classifyOutcomeRecovery,
	concludeEvidenceForObligation,
	createApplier,
	createComparator,
	createEvidenceView,
	createExclusiveTransitionTarget,
	createExecutionContract,
	createPackRegistry,
	createProver,
	createTransitionLessor,
	createTransitionRunMetadata,
	type DurableIntentRecord,
	declarationSetFromModel,
	defaultIndexName,
	type ExclusiveTransitionTarget,
	type ExecutionCoordinator,
	enumAddDelta,
	evidenceId,
	type FingerprintManifest,
	type InProcessProvenPlan,
	indexDelta,
	isExclusiveTransitionTarget,
	isTransitionLessor,
	loadVerifiedRecoveryJournal,
	type ManagedOutcomeExecutionRequest,
	type ManagedOutcomePreflightRequest,
	type NonRollbackableExecutionTracker,
	normalizedIndex,
	type ObservationContext,
	type ObservationIssuer,
	type ObservationRequest,
	type OperationEffectAssessment,
	observationContextDigest,
	outcomeClaimEventId,
	outcomeClaimId,
	PackRegistry,
	type PhysicalOperation,
	type ProvenPlanShape,
	planOperationSession,
	projectLedgerChain,
	type RecognitionResult,
	type RegisteredOperationSemantics,
	type ResourceAddress,
	type RuleEvaluation,
	resolveEnumSchemaForComparison,
	resourceScopeCovers,
	type StepJournal,
	selectorMatchesResource,
	semanticArtifactId,
	serverVersionNum,
	TRANSITION_LESSOR_REJECTION,
	type TransactionalCompletionRecord,
	type TransitionExecutionClient,
	type TransitionLeaseFailure,
	type TransitionLessor,
	type TransitionPack,
	type TransitionQueryClient,
	type TransitionRule,
	type TransitionRunMetadata,
	type TransitionRunPersister,
	type TransitionSessionClient,
	transitionPlanDigest,
	type ValidatedManagedStepManifest,
	validateDeclarationModel,
	validateNormalizedManagedStepManifest,
	validateTransitionRelationalInvariants,
} from './transition/index.js';
export {
	admitOutcomeClaim,
	claimIdForToken,
	consumeClaimToken,
	mintClaimToken,
} from './transition/outcome-protocol.js';
export { comparablePolicy } from './transition/policy-comparison.js';
export {
	markTransitionClientCompromised,
	transitionPhysicalSessionIsCompromised,
} from './transition/transition-lessor.js';
