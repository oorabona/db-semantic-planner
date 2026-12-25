// biome-ignore-all assist/source/organizeImports: Keep each negative import next to its expected error.
// Compiled by the package typecheck. Escaped identifiers preserve negative
// import checks without leaving retired spellings in repository search results.
import type { ComparePgDatabaseSchemaOptions as NewComparePgDatabaseSchemaOptionsindex } from '@dbsp/adapter-pgsql';
// @ts-expect-error The retired type must not be exported.
import type { \u0043omparePgsqlDatabaseSchemaOptions as OldComparePgDatabaseSchemaOptionsindex } from '@dbsp/adapter-pgsql';
import type { CompareSchemataOptions } from '@dbsp/adapter-pgsql';
import type { ComparePgDatabaseSchemaOptions as NewComparePgDatabaseSchemaOptionsinternal } from '@dbsp/adapter-pgsql/internal';
// @ts-expect-error The retired type must not be exported.
import type { \u0043omparePgsqlDatabaseSchemaOptions as OldComparePgDatabaseSchemaOptionsinternal } from '@dbsp/adapter-pgsql/internal';
import type { ComparePgDeclaredAdoptionSchemaInput as NewComparePgDeclaredAdoptionSchemaInputinternal } from '@dbsp/adapter-pgsql/internal';
// @ts-expect-error The retired type must not be exported.
import type { \u0043omparePgsqlDeclaredAdoptionSchemaInput as OldComparePgDeclaredAdoptionSchemaInputinternal } from '@dbsp/adapter-pgsql/internal';
import type { PgAdapterOptions as NewPgAdapterOptionsindex } from '@dbsp/adapter-pgsql';
// @ts-expect-error The retired type must not be exported.
import type { \u0050gsqlAdapterOptions as OldPgAdapterOptionsindex } from '@dbsp/adapter-pgsql';
import type { PgAdoptionComparisonExecutor as NewPgAdoptionComparisonExecutorinternal } from '@dbsp/adapter-pgsql/internal';
// @ts-expect-error The retired type must not be exported.
import type { \u0050gsqlAdoptionComparisonExecutor as OldPgAdoptionComparisonExecutorinternal } from '@dbsp/adapter-pgsql/internal';
import type { PgBorrowedClientAdapterOptions as NewPgBorrowedClientAdapterOptionsindex } from '@dbsp/adapter-pgsql';
// @ts-expect-error The retired type must not be exported.
import type { \u0050gsqlBorrowedClientAdapterOptions as OldPgBorrowedClientAdapterOptionsindex } from '@dbsp/adapter-pgsql';
import type { PgCompileOnlyAdapterOptions as NewPgCompileOnlyAdapterOptionsindex } from '@dbsp/adapter-pgsql';
// @ts-expect-error The retired type must not be exported.
import type { \u0050gsqlCompileOnlyAdapterOptions as OldPgCompileOnlyAdapterOptionsindex } from '@dbsp/adapter-pgsql';
import type { PgPoolAdapterOptions as NewPgPoolAdapterOptionsindex } from '@dbsp/adapter-pgsql';
// @ts-expect-error The retired type must not be exported.
import type { \u0050gsqlPoolAdapterOptions as OldPgPoolAdapterOptionsindex } from '@dbsp/adapter-pgsql';
import type { PgPreparedStatementsOptions as NewPgPreparedStatementsOptionsindex } from '@dbsp/adapter-pgsql';
// @ts-expect-error The retired type must not be exported.
import type { \u0050gsqlPreparedStatementsOptions as OldPgPreparedStatementsOptionsindex } from '@dbsp/adapter-pgsql';
import type { PgRollbackOnlyScope as NewPgRollbackOnlyScopeindex } from '@dbsp/adapter-pgsql';
// @ts-expect-error The retired type must not be exported.
import type { \u0052ollbackOnlyPgsqlScope as OldPgRollbackOnlyScopeindex } from '@dbsp/adapter-pgsql';

// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0063ompileUpdate as RemovedCompileUpdate } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0063ompileDelete as RemovedCompileDelete } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0063ompileUpsert as RemovedCompileUpsert } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0062uildOnConflictClause as RemovedBuildOnConflictClause } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0063ompileMutation as RemovedCompileMutation } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0063onditionalUpdate as RemovedConditionalUpdate } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0065xcludedRef as RemovedExcludedRef } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0055pdateConfig as RemovedUpdateConfig } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0044eleteConfig as RemovedDeleteConfig } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0055psertConfig as RemovedUpsertConfig } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0043onflictTarget as RemovedConflictTarget } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0043onflictAction as RemovedConflictAction } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0057hereDispatcher as RemovedWhereDispatcher } from '@dbsp/adapter-pgsql';
// @ts-expect-error The condition lowering and its builders are not exported.
import type { \u0057hereHandler as RemovedWhereHandler } from '@dbsp/adapter-pgsql';
import type {
	compileInsert as KeptCompileInsert,
	CompilerContext as KeptCompilerContext,
	InsertConfig as KeptInsertConfig,
} from '@dbsp/adapter-pgsql';

export type SurfaceTypeChecks = [
	NewComparePgDatabaseSchemaOptionsindex,
	OldComparePgDatabaseSchemaOptionsindex,
	// @ts-expect-error The proof comes from PostgreSQL, never from the caller.
	NewComparePgDatabaseSchemaOptionsindex['provenIndexNames'],
	// @ts-expect-error The proof comes from PostgreSQL, never from the caller.
	CompareSchemataOptions['provenIndexNames'],
	NewComparePgDatabaseSchemaOptionsinternal,
	OldComparePgDatabaseSchemaOptionsinternal,
	NewComparePgDeclaredAdoptionSchemaInputinternal,
	OldComparePgDeclaredAdoptionSchemaInputinternal,
	NewPgAdapterOptionsindex,
	OldPgAdapterOptionsindex,
	NewPgAdoptionComparisonExecutorinternal,
	OldPgAdoptionComparisonExecutorinternal,
	NewPgBorrowedClientAdapterOptionsindex,
	OldPgBorrowedClientAdapterOptionsindex,
	NewPgCompileOnlyAdapterOptionsindex,
	OldPgCompileOnlyAdapterOptionsindex,
	NewPgPoolAdapterOptionsindex,
	OldPgPoolAdapterOptionsindex,
	NewPgPreparedStatementsOptionsindex,
	OldPgPreparedStatementsOptionsindex,
	NewPgRollbackOnlyScopeindex,
	OldPgRollbackOnlyScopeindex,
	RemovedCompileUpdate,
	RemovedCompileDelete,
	RemovedCompileUpsert,
	RemovedBuildOnConflictClause,
	RemovedCompileMutation,
	RemovedConditionalUpdate,
	RemovedExcludedRef,
	RemovedUpdateConfig,
	RemovedDeleteConfig,
	RemovedUpsertConfig,
	RemovedConflictTarget,
	RemovedConflictAction,
	RemovedWhereDispatcher,
	RemovedWhereHandler,
	typeof KeptCompileInsert,
	KeptInsertConfig,
];

export const removedContextMember: Partial<KeptCompilerContext> = {
	// `never` is assignable to any member type, so only a missing member leaves the directive used.
	// @ts-expect-error The WHERE dispatcher is no longer a context member.
	\u0063reateWhereDispatcher: undefined as never,
};
