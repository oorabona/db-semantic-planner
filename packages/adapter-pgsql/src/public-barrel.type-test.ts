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
	type assertCreateIndexesSupported,
	type assertCreateIndexSupported,
	type canonicalizeCheckConstraints,
	type compareSchemata,
	type generateCreateIndex,
	type generateDDL,
	type generateDownSQL,
	type generateMigrationSQL,
	type comparePgDatabaseSchema as publicComparePgDatabaseSchema,
	readPgObservationContextFromClient,
	readPgObservationContextFromLessor,
	type renderCreateIndex,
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

type HasCapabilities<Options> =
	'dialectCapabilities' extends keyof NonNullable<Options> ? true : false;
const ddlWithoutCapabilities: [
	HasCapabilities<Parameters<typeof compareSchemata>[2]>,
	HasCapabilities<Parameters<typeof publicComparePgDatabaseSchema>[2]>,
	HasCapabilities<Parameters<typeof generateDDL>[1]>,
	HasCapabilities<Parameters<typeof generateMigrationSQL>[1]>,
	HasCapabilities<Parameters<typeof generateDownSQL>[1]>,
	HasCapabilities<Parameters<typeof canonicalizeCheckConstraints>[3]>,
] = [false, false, false, false, false, false];
void ddlWithoutCapabilities;
type OnlyUndefined<Argument> = [Argument] extends [undefined] ? true : false;
const indexWithoutCapabilities: [
	OnlyUndefined<Parameters<typeof generateCreateIndex>[3]>,
	OnlyUndefined<Parameters<typeof renderCreateIndex>[1]>,
	OnlyUndefined<Parameters<typeof assertCreateIndexSupported>[1]>,
	OnlyUndefined<Parameters<typeof assertCreateIndexesSupported>[1]>,
] = [true, true, true, true];
void indexWithoutCapabilities;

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
