/**
 * Published `@dbsp/adapter-pgsql/internal` export for the DBSP-managed facade
 * and adapter tests. It is unsupported for external integrations: in-process
 * callers are trusted by declaration, and this export is not a security
 * boundary. Supported integrations use the public managed execution/recovery
 * facades.
 */

export type { AdapterCompilerDeps } from './adapter-compiler-deps.js';
export {
	compileBatchUpdate,
	compileDelete,
	compileInsert,
	compileInsertSelect,
	compileUpdate,
	compileUpsert,
	compileUpsertSelect,
	declaresPostgresArray,
	prepareBatchSelect,
	resolvedMutationWhere,
	validateMutationRowCount,
} from './adapter-compiler-mutations.js';
export {
	compileCteDefinitions,
	compileCteQueryEnvelope,
	createPlanReportForCteQuery,
} from './adapter-compiler-recursive.js';
export {
	batchValuesElementType,
	compileSelect,
	deduplicateRootProjection,
} from './adapter-compiler-select.js';
export { defaultFkDerivation } from './assert-field.js';
export {
	andExpr,
	binaryExpr,
	booleanConstNode,
	eqExpr,
	funcCall,
	integerNode,
	notExpr,
	selectStmt,
	sqlColumnRef,
	sqlColumnRefStar,
	sqlResTarget,
	stringConstNode,
	typeCast,
} from './ast-helpers.js';
export { compileCursorSeek } from './compiler.js';
export type { CompilerDialect, CursorOrder } from './compiler-dialect.js';
export {
	type GenerateDDLOptions,
	generateCreatePolicy,
	generateDDL,
} from './ddl/ddl-generator.js';
export { shouldEmitAutoFkIndex } from './ddl/fk-index-coverage.js';
export { foreignKeyDifference } from './ddl/foreign-key-definition.js';
export { provePgIndexDefinition } from './ddl/index-definition-proof.js';
export {
	type ComparePgDatabaseSchemaOptions,
	type ComparePgDeclaredAdoptionSchemaInput,
	comparePgDatabaseSchema,
	comparePgDeclaredAdoptionSchema,
	lookupIndexHistory,
	modelForDeclaredAdoption,
	modelForRecordedAdoption,
	type PgAdoptionComparisonExecutor,
} from './ddl/live-diff.js';
export {
	addressForChange,
	createPgDeclaredAdoptionStep,
	createPgDeclaredSequenceAdoptionStep,
	pgDeclaredAdoptionDeclaration,
	pgDeclaredSequenceAdoptionDeclaration,
} from './ddl/managed-step-manifest.js';
export {
	formatPgIndexRemovalPrecondition,
	generateDownSQL,
	generateMigrationSQL,
	getPhase,
	type MigrationSQLOptions,
} from './ddl/migration-sql.js';
export {
	type CompareSchemataOptions,
	collectReferencedKeyRemovalConflicts,
	compareSchemata,
	managedSchemaDiff,
	needsDataMigration,
} from './ddl/schema-diff.js';
export {
	createDeclaredNameResolver,
	type DeclaredNameResolver,
	getCachedPgPhysicalModel,
} from './declared-name-resolver.js';
export { includedValueShapes, showIncludedValues } from './included-values.js';
export { unwrapIssuedParamIntent } from './param-intent.js';
export { poolClientTransactionOpen } from './pgsql-adapter.js';
export { deparseSqlite } from './pgsql-deparser.js';
export { truncatePgIdentifier } from './physical-model/automatic-indexes.js';
export { assertPgExportedForeignKeyNames } from './physical-model/index.js';
export {
	connectPgCheckout,
	keepPgCheckoutExclusive,
	lostPgCheckout,
	queryPgCheckout,
	releasePgCheckout,
} from './pool-checkout.js';
export {
	compiledStatementAst,
	finalizeEnvelope,
} from './projection-envelope.js';
export { assertQueryNamesFree, nqlQueryNames } from './query-names.js';
export { resultProjectionFor } from './result-projection.js';
export { rowSecurityOf } from './row-security.js';
export { pgSchemaTranslationAnswers } from './schema-translation.js';
export { queryLocal } from './sql-identifier.js';
export {
	setOperationStatement,
	shiftParameters,
	withLeadingCtes,
} from './statement-ast.js';
export type {
	PgApplicationStepTx,
	PgMigrateApplicationStep,
	PgMigrateAssertStep,
	PgMigrateOnceStep,
} from './transition/application-step.js';
export { readSqlKeyword } from './transition/application-step.js';
export {
	type MigratePgInternalBaseOptions,
	type MigratePgInternalCheckOptions,
	type MigratePgInternalOptions,
	type MigratePgInternalTarget,
	migratePgInternal,
	type PgMigrateCheckResult,
	type PgMigrateInitializationFailure,
	type PgMigratePlannedStep,
	type PgMigrateRefusalChange,
	PgMigrateRefusalError,
	type PgMigrateResult,
} from './transition/converge.js';
export { readStaleIndexCandidates } from './transition/converge-index-plan.js';
export {
	type CreationUnverifiedEntry,
	type CreationUnverifiedReason,
	executeGeneratorPlan,
	type GeneratorExecutionResult,
} from './transition/generator-execution.js';
export {
	appendPgLedgerClaim,
	appendPgLedgerClaimGroup,
	appendPgLedgerProgress,
	appendPgLedgerRelease,
	appendPgLedgerResolution,
	appendPgLedgerResolutionGroup,
	classifyPgLedgerPhysicalShape,
	createPgLedgerShapeAllowance,
	type PgLedgerPhysicalShapeOutcome,
	type PgLedgerShapeAllowance,
	readPgLedgerReservationsForPair,
} from './transition/ledger.js';
export {
	type ApplyPgTransitionRunOptions,
	applyPgTransitionRun,
	type PgLiveSchemaReader,
	type PgTransitionPlanResult,
	type PgTransitionRunApplyResult,
	PgTransitionRunPersistenceIndeterminateError,
	type PlanPgTransitionRunOptions,
	planPgTransitionRun,
} from './transition/lifecycle.js';
export {
	appendPgOutcomeResolution,
	executePgDestructiveOutcome,
	lockPgJournalRun,
	openPgOutcomeClaim,
	openPgOutcomeClaimGroup,
	PgCommitAcknowledgementAmbiguousError,
	recoverPgAdmittedReaddressPair,
	recoverPgOutcomeClaim,
	resolvePgDestructiveOutcome,
	resolvePgOutcomeClaimGroup,
} from './transition/outcome-protocol.js';
export {
	createPostLockAdmissionEvidence,
	isPostLockAdmissionEvidence,
	type PostLockAdmissionEvidence,
} from './transition/post-lock-admission-evidence.js';
export {
	pgRowSecurityOffDeclaration,
	readPgReplacementRowSecurityRefusal,
} from './transition/removal-containment.js';
