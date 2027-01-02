// These execution primitives are deliberately reachable only through the
// internal subpath (or the admitted-operation façade), never the public API.
import type {
	MigratePgOptions,
	PgCompileOnlyAdapterOptions,
	PgMigrateApplicationStep,
	PgMigrateAssertStep,
	PgMigrateCheckLedgerMaintenance,
	PgMigrateCheckResult,
	PgMigrateInitializationFailure,
	PgMigrateLedgerMaintenance,
	PgMigrateOnceStep,
	PgMigratePlannedStep,
	PgMigrateProgram,
	PgMigrateRefusal,
	PgMigrateRefusalChange,
	PgMigrateResult,
} from '@dbsp/adapter-pgsql';
import {
	canonicalizeCheckConstraints,
	compareSchemata,
	generateDownSQL,
	generateMigrationSQL,
	comparePgDatabaseSchema as publicComparePgDatabaseSchema,
	readPgObservationContextFromClient,
	readPgObservationContextFromLessor,
} from '@dbsp/adapter-pgsql';
import {
	comparePgDatabaseSchema,
	type MigratePgInternalBaseOptions,
	type MigratePgInternalCheckOptions,
	type MigratePgInternalOptions,
	type MigratePgInternalTarget,
	migratePgInternal,
} from '@dbsp/adapter-pgsql/internal';

export type PublishedMigrationTypes = {
	readonly options: MigratePgOptions;
	readonly program: PgMigrateProgram;
	readonly apply: PgMigrateResult;
	readonly check: PgMigrateCheckResult;
	readonly applyMaintenance: PgMigrateLedgerMaintenance;
	readonly checkMaintenance: PgMigrateCheckLedgerMaintenance;
	readonly initializationFailure: PgMigrateInitializationFailure;
	readonly plannedStep: PgMigratePlannedStep;
	readonly applicationStep: PgMigrateApplicationStep;
	readonly assertStep: PgMigrateAssertStep;
	readonly onceStep: PgMigrateOnceStep;
	readonly refusal: PgMigrateRefusal;
	readonly refusalChange: PgMigrateRefusalChange;
	readonly internalBaseOptions: MigratePgInternalBaseOptions;
	readonly internalCheckOptions: MigratePgInternalCheckOptions;
};

// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error The old public base options were replaced by MigratePgOptions.
export type RemovedPublicConvergePgBaseOptions = import('@dbsp/adapter-pgsql').ConvergePgBaseOptions;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error The old public apply options were replaced by MigratePgOptions.
export type RemovedPublicConvergePgOptions = import('@dbsp/adapter-pgsql').ConvergePgOptions;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error The old public check options were replaced by MigratePgOptions.
export type RemovedPublicConvergePgCheckOptions = import('@dbsp/adapter-pgsql').ConvergePgCheckOptions;

// @ts-expect-error raw migration entry is only published through /internal
import { migratePgInternal as publicMigratePgInternal } from '@dbsp/adapter-pgsql';

void publicMigratePgInternal;

function verifyReadonlyArguments(
	program: PgMigrateProgram,
	options: MigratePgOptions,
) {
	// @ts-expect-error an admitted program cannot be retargeted through its published type
	program.physical = { ...program.physical };
	// @ts-expect-error an admitted mode cannot be changed through its published type
	options.mode = 'apply';
}
void verifyReadonlyArguments;

function runInternalMigration(
	pool: Parameters<typeof migratePgInternal>[0],
	model: PgMigrateProgram['physical']['model'],
) {
	const options: MigratePgInternalOptions = { initialize: 'pristine' };
	// @ts-expect-error a logical model has no target schema until the caller names one
	void migratePgInternal(pool, model, options);
	const checkOptions: MigratePgInternalCheckOptions = { mode: 'check' };
	// @ts-expect-error a check needs the same target
	void migratePgInternal(pool, model, checkOptions);
	// @ts-expect-error the options carry the target, so they cannot be omitted
	void migratePgInternal(pool, model);
	const target: MigratePgInternalTarget = { schema: 'internal_target' };
	return migratePgInternal(pool, model, { ...options, ...target });
}
void runInternalMigration;

function readWithoutTarget(
	adapter: Parameters<typeof comparePgDatabaseSchema>[0],
	model: PgMigrateProgram['physical']['model'],
	client: Parameters<typeof readPgObservationContextFromClient>[0],
	lessor: Parameters<typeof readPgObservationContextFromLessor>[0],
) {
	// @ts-expect-error a live comparison needs its options
	void comparePgDatabaseSchema(adapter, model);
	// @ts-expect-error a live comparison needs its target schema
	void comparePgDatabaseSchema(adapter, model, {});
	// @ts-expect-error a context read needs its target schema
	void readPgObservationContextFromClient(client);
	// @ts-expect-error a context read needs its target schema
	void readPgObservationContextFromLessor(lessor);
	// @ts-expect-error an optional setting is not a target schema
	void readPgObservationContextFromClient(client, undefined);
	// @ts-expect-error an optional setting is not a target schema
	void readPgObservationContextFromLessor(lessor, undefined);
	void readPgObservationContextFromClient(client, 'tenant');
	void readPgObservationContextFromLessor(lessor, 'tenant');
}
void readWithoutTarget;

function withoutCapabilities(
	adapter: Parameters<typeof publicComparePgDatabaseSchema>[0],
	physical: PgMigrateProgram['physical'],
	diff: Parameters<typeof generateMigrationSQL>[0],
	scope: Parameters<typeof canonicalizeCheckConstraints>[0],
) {
	const removed = { name: 'postgresql' };
	// @ts-expect-error a comparison takes no capabilities
	void compareSchemata(physical, physical, { dialectCapabilities: removed });
	void publicComparePgDatabaseSchema(adapter, physical, {
		// @ts-expect-error a live comparison takes no capabilities
		dialectCapabilities: removed,
	});
	// @ts-expect-error a migration takes no capabilities
	void generateMigrationSQL(diff, { dialectCapabilities: removed });
	// @ts-expect-error a reverse takes no capabilities
	void generateDownSQL(diff, { dialectCapabilities: removed });
	const { model } = physical;
	void canonicalizeCheckConstraints(scope, model, model, {
		// @ts-expect-error the rewrite of the CHECK constraints takes no capabilities
		dialectCapabilities: removed,
	});
}
void withoutCapabilities;

const compileOnlyOptions: PgCompileOnlyAdapterOptions = {};
void compileOnlyOptions;

const refusalChange: PgMigrateRefusalChange = {
	kind: 'drop_index',
	table: 'users',
	details: 'Drop index users_email_index',
};
void refusalChange;

// @ts-expect-error destructive compatibility bridge is not public
import { executePgDestructiveOutcome } from '@dbsp/adapter-pgsql';

void executePgDestructiveOutcome;

// @ts-expect-error ordinary callers cannot mint a locked run from the package root
import { lockPgJournalRun } from '@dbsp/adapter-pgsql';

void lockPgJournalRun;

// @ts-expect-error recovery primitive is not public
import { recoverPgOutcomeClaim } from '@dbsp/adapter-pgsql';

void recoverPgOutcomeClaim;

// @ts-expect-error raw non-transactional runner is not public
import { runPgNonTransactionalOutcome } from '@dbsp/adapter-pgsql';

void runPgNonTransactionalOutcome;

// @ts-expect-error raw destructive resolution is not public
import { resolvePgDestructiveOutcome } from '@dbsp/adapter-pgsql';

void resolvePgDestructiveOutcome;

// @ts-expect-error raw re-address runner is not public
import { executePgTableReaddress } from '@dbsp/adapter-pgsql';

void executePgTableReaddress;

// @ts-expect-error decision lowering is internal only
import { compilePlan } from '@dbsp/adapter-pgsql';

void compilePlan;

// The decision compiler and its decision types are not exported from the internal subpath either.
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalBatchValuesJoinDecision = import('@dbsp/adapter-pgsql/internal').BatchValuesJoinDecision;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalCompiledResult = import('@dbsp/adapter-pgsql/internal').CompiledResult;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalCompilePlan = typeof import('@dbsp/adapter-pgsql/internal').compilePlan;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalCompilerOptions = import('@dbsp/adapter-pgsql/internal').CompilerOptions;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalIsBatchValuesJoinDecision = typeof import('@dbsp/adapter-pgsql/internal').isBatchValuesJoinDecision;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalIsJoinDecision = typeof import('@dbsp/adapter-pgsql/internal').isJoinDecision;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalIsPrecompiledJoinDecision = typeof import('@dbsp/adapter-pgsql/internal').isPrecompiledJoinDecision;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalJoinDecision = import('@dbsp/adapter-pgsql/internal').JoinDecision;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalPlanCompiler = typeof import('@dbsp/adapter-pgsql/internal').PlanCompiler;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalPlanDecision = import('@dbsp/adapter-pgsql/internal').PlanDecision;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalPrecompiledJoinDecision = import('@dbsp/adapter-pgsql/internal').PrecompiledJoinDecision;
// biome-ignore format: the expected error must stay on the line after the directive
// @ts-expect-error decision lowering is not exported from the internal subpath
export type RemovedInternalSimplifiedPlanReport = import('@dbsp/adapter-pgsql/internal').SimplifiedPlanReport;
