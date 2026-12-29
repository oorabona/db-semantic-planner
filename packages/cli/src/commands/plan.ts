import { isDeepStrictEqual } from 'node:util';
/**
 * dbsp plan — prove a transition and, unless previewing, retain it for a later
 * apply command.  This command intentionally stops before execution.
 */

import {
	acquirePgTransitionClient,
	createPgAdapter,
	createPgExecutionContract,
	createPgPhysicalModel,
	createPgTransitionLessor,
	createPgTransitionPack,
	createPgTransitionRunPersister,
	ensureTransitionJournal,
	escapeDiagnosticText,
	PgExecutionContractDerivationError,
	type PgPhysicalModel,
	pgTargetIdentityMismatch,
	readPgCatalogueIdentity,
	readPgExecutionTargetFromClient,
	readPgLedgerAddressChain,
	readPgObservationContextFromLessor,
} from '@dbsp/adapter-pgsql';
import {
	PgTransitionRunPersistenceIndeterminateError,
	type PlanPgTransitionRunOptions,
	planPgTransitionRun,
} from '@dbsp/adapter-pgsql/internal';
import {
	acquireTransitionLease,
	assertCanonicalizableJson,
	bindDeclarationSet,
	bindExecutionContract,
	createComparator,
	createPackRegistry,
	createProver,
	createTransitionRunMetadata,
	declarationSetFromModel,
	type InProcessProvenPlan,
	type PackRegistry,
	projectLedgerChain,
	validateDeclarationModel,
} from '@dbsp/core/internal';
import type {
	CompareOutcome,
	ExecutionContract,
	LedgerAddress,
	ModelIR,
	ObservationContext,
	PlanAssessment,
	TransitionRunMetadata,
	TransitionSessionClient,
} from '@dbsp/types';
import type { PostgreSqlObservationTargetIdentity } from '@dbsp/types/internal';
import { Command } from 'commander';
import type { Pool, PoolClient } from 'pg';
import {
	createDbConnection,
	requirePostgresLedgerUrl,
} from '../utils/db-utils.js';
import { printCliJson } from '../utils/output.js';
import { printedError } from '../utils/printed-error.js';
import { type LoadedSchema, loadSchema } from '../utils/schema-loader.js';

export type PlanFormat = 'sql' | 'json';
export type PlanPersistenceState = boolean | 'indeterminate';

export interface PlanOptions {
	readonly db: string;
	readonly schemaFile: string;
	readonly schema?: string;
	readonly dryRun?: boolean;
	readonly format?: PlanFormat;
	readonly routeExplicitAdoption?: boolean;
}

export interface PlanResult {
	readonly compareKind: CompareOutcome['kind'];
	readonly proveKind: 'proven' | 'no-drift' | 'blocked' | 'inapplicable';
	readonly assessment: PlanAssessment;
	/** true is durable, false was not attempted, and indeterminate may have committed. */
	readonly persisted: PlanPersistenceState;
	readonly runId: string | null;
	readonly planDigest: string | null;
	readonly plan?: InProcessProvenPlan;
	readonly sql?: string;
	readonly pendingExplicitAdoption?: true;
	readonly pendingAdoptionIdentityTransition?: string;
	/** The schema declares a re-address: only generator planning proves its move. */
	readonly declaredReaddress?: true;
	/** The tables a generator plan re-addresses, under their new names. */
	readonly readdressedTables?: readonly string[];
	/** What the database has, the schema file cannot declare and the plan leaves alone. */
	readonly warnings?: readonly string[];
}

function logicalIdentityTransition(
	desired: ModelIR,
	observed: ModelIR,
): string | undefined {
	for (const table of desired.tables.values()) {
		const live = observed.getTable(table.name);
		const name = escapeDiagnosticText(table.name);
		if (!isDeepStrictEqual(table.logicalIdentity, live?.logicalIdentity))
			return `a logical identity change on ${name}`;
		for (const column of table.columns) {
			const liveColumn = live?.columns.find(
				(item) => item.name === column.name,
			);
			if (
				!isDeepStrictEqual(column.logicalIdentity, liveColumn?.logicalIdentity)
			)
				return `a logical identity change on ${name}.${escapeDiagnosticText(column.name)}`;
		}
	}
	return undefined;
}

async function hasPendingTableAdoption(
	pool: Pool,
	physical: PgPhysicalModel,
): Promise<boolean> {
	const selected = [...physical.model.tables.values()].filter(
		(table) => table.adopt === true,
	);
	if (selected.length === 0) return false;
	const {
		rows: [db],
	} = await pool.query<{ database: string }>(
		'SELECT pg_catalog.current_database() AS database',
	);
	if (!db)
		throw new Error('Cannot identify the database for explicit adoption');
	for (const table of selected) {
		const address: LedgerAddress = {
			scope: 'schema',
			engine: 'postgresql',
			database: db.database,
			schema: physical.schema,
			kind: 'table',
			name: table.name,
		};
		const chain = await readPgLedgerAddressChain(
			pool,
			{ scope: 'schema', schema: physical.schema },
			address,
		).catch((error: unknown) => {
			if ((error as { code?: string }).code === '42P01') return undefined;
			throw error;
		});
		if (!chain) return true;
		const ledger = projectLedgerChain(chain);
		if (
			ledger.kind !== 'projected-ledger-chain' ||
			ledger.stableState !== 'managed'
		)
			return true;
		const current = await readPgCatalogueIdentity(pool, address);
		if (
			!current ||
			!isDeepStrictEqual(
				current.catalogueIdentity,
				chain.terminalMember?.catalogueIdentity,
			)
		)
			return true;
	}
	return false;
}

/**
 * CLI's source test alias sees the breaking physical-model signature directly.
 * The checked-in package declaration is intentionally not regenerated by this
 * source-only change, so express that same public boundary here.
 */
const planPhysicalPgTransitionRun = planPgTransitionRun as unknown as (
	physical: PgPhysicalModel,
	readLiveSchema: (
		client: TransitionSessionClient,
		schema: string | undefined,
	) => Promise<ModelIR>,
	pool: Pool,
	options?: PlanPgTransitionRunOptions,
) => ReturnType<typeof planPgTransitionRun>;

export class PlanPersistenceIndeterminateError extends Error {
	readonly runId: string;
	readonly result: PlanResult;
	readonly persistenceError: unknown;
	readonly cleanup: CleanupFailure;

	constructor(
		result: PlanResult,
		persistenceError: unknown,
		cleanup: CleanupFailure = noCleanupFailure,
	) {
		const cause =
			cleanup.kind === 'failed'
				? new AggregateError(
						[persistenceError, cleanup.error],
						'persistence and connection release both failed',
					)
				: persistenceError;
		super(
			`persistence indeterminate; inspect run ${result.runId}: ${escapeDiagnosticText(describeThrown(persistenceError))}`,
			{ cause },
		);
		this.name = 'PlanPersistenceIndeterminateError';
		this.runId = result.runId ?? '';
		this.result = result;
		this.persistenceError = persistenceError;
		this.cleanup = cleanup;
	}
}

/** A completed plan outcome whose connection release failed afterwards. */
export class PlanCleanupError extends Error {
	constructor(
		readonly result: PlanResult,
		readonly cleanupError: unknown,
	) {
		super(
			`connection release failed after the plan outcome was determined: ${escapeDiagnosticText(describeThrown(cleanupError))}`,
			{ cause: cleanupError },
		);
		this.name = 'PlanCleanupError';
	}
}

/** A planning failure whose declared connection release also failed. */
class PlanOperationAndCleanupError extends AggregateError {
	constructor(
		readonly operationError: unknown,
		readonly cleanupError: unknown,
	) {
		super(
			[operationError, cleanupError],
			'planning and connection release both failed',
			{ cause: operationError },
		);
		this.name = 'PlanOperationAndCleanupError';
	}
}

type PlanPool = Pool;

/** A release rejection is distinct from its rejection value, including undefined. */
type CleanupFailure =
	| { readonly kind: 'not-failed' }
	| { readonly kind: 'failed'; readonly error: unknown };

const noCleanupFailure: CleanupFailure = { kind: 'not-failed' };

/**
 * Physical names do not exist on a logical source model yet, but a default is
 * already a durable declaration value. Validate it before physical identifier
 * admission so its precise authored path remains the user-facing refusal.
 */
function validateSourceDeclarationValues(model: ModelIR): void {
	for (const [tableKey, table] of model.tables)
		for (const [index, column] of table.columns.entries())
			if (column.default !== undefined)
				assertCanonicalizableJson(
					column.default,
					`schema.tables[${JSON.stringify(tableKey)}].columns[${index}].default`,
				);
}

/**
 * A planning connection together with the action that returns its resource.
 *
 * The caller that supplies the pool decides whether it is owned, shared, or
 * otherwise managed; runPlan only invokes this declared release path.
 */
export interface PlanConnection {
	readonly pool: PlanPool;
	readonly release: () => Promise<void>;
}

export interface PlanDeps {
	readonly createDbConnection: (db: string) => Promise<PlanConnection>;
	readonly loadSchema: (path: string) => Promise<LoadedSchema>;
	readonly ensureTransitionJournal: (pool: PlanPool) => Promise<void>;
	readonly captureTargetIdentity: (
		pool: PlanPool,
		schema: string | undefined,
	) => Promise<PostgreSqlObservationTargetIdentity>;
	readonly loadCurrent: (
		pool: PlanPool,
		schema: string | undefined,
		expectedTargetIdentity: PostgreSqlObservationTargetIdentity,
	) => Promise<ModelIR>;
	readonly readContext: (
		pool: PlanPool,
		schema: string,
		expectedTargetIdentity?: PostgreSqlObservationTargetIdentity,
	) => Promise<ObservationContext>;
	readonly createPlanner: () => PlanPlanner;
	readonly persist: (
		pool: PlanPool,
		run: TransitionRunMetadata,
		plan: InProcessProvenPlan,
	) => Promise<void>;
	readonly buildExecutionContract: (
		pool: PlanPool,
		schema: string | undefined,
		plan: InProcessProvenPlan,
		expectedTargetIdentity: PostgreSqlObservationTargetIdentity,
	) => Promise<ExecutionContract>;
}

export interface PlanPlanner {
	readonly compare: (
		desired: ModelIR,
		current: ModelIR,
		context: ObservationContext,
	) => CompareOutcome;
	readonly prove: (
		compare: CompareOutcome,
		pool: PlanPool,
		context: ObservationContext,
	) => ReturnType<ReturnType<typeof createProver>['prove']>;
	readonly render: (
		plan: InProcessProvenPlan,
		context: ObservationContext,
	) => string;
}

function equivalenceContext(context: ObservationContext) {
	return {
		engine: context.engine,
		...(context.databaseId ? { databaseId: context.databaseId } : {}),
		...(context.targetSchema ? { targetSchema: context.targetSchema } : {}),
		...(context.searchPath ? { searchPath: context.searchPath } : {}),
		proofObservationContext: context,
	};
}

/** The only planning-time namespace derivation; apply uses the stored clause. */
export function executionTargetNamespaces(
	plan: InProcessProvenPlan,
	fallbackSchema: string | undefined,
): readonly string[] {
	const namespaces = [
		...new Set(
			plan.steps.map((step) => {
				const payload = step.operation.payload;
				if (
					payload === null ||
					typeof payload !== 'object' ||
					Array.isArray(payload) ||
					typeof (payload as Record<string, unknown>).schema !== 'string'
				)
					throw new PgExecutionContractDerivationError(
						step.operation.ref,
						step.operation.operationKind.name,
						'has no derivable target namespace',
					);
				return (payload as Record<string, unknown>).schema as string;
			}),
		),
	];
	if (namespaces.length === 0 && fallbackSchema !== undefined)
		namespaces.push(fallbackSchema);
	return namespaces;
}

/** Build the PostgreSQL contract after resolving the plan's physical target. */
export async function buildPgExecutionContract(
	pool: PlanPool,
	schema: string | undefined,
	plan: InProcessProvenPlan,
	expectedTargetIdentity: PostgreSqlObservationTargetIdentity,
): Promise<ExecutionContract> {
	const lease = await acquireTransitionLease(createPgTransitionLessor(pool));
	try {
		const target = await readPgExecutionTargetFromClient(
			lease.session,
			executionTargetNamespaces(plan, schema),
		);
		const mismatch = pgTargetIdentityMismatch(
			expectedTargetIdentity,
			target.identity,
		);
		if (mismatch) {
			throw new Error(
				`PostgreSQL target identity changed before plan persistence: ${mismatch}`,
			);
		}
		return createPgExecutionContract(
			plan,
			target.identity,
			target.sessionProvenance,
		);
	} finally {
		await lease.release();
	}
}

const defaultPlanDeps: PlanDeps = {
	async createDbConnection(db) {
		const { pool } = await createDbConnection(db);
		return { pool, release: () => pool.end() };
	},
	loadSchema,
	async ensureTransitionJournal(pool) {
		const lease = await acquireTransitionLease(createPgTransitionLessor(pool));
		try {
			await ensureTransitionJournal(lease.session);
		} finally {
			await lease.release();
		}
	},
	async captureTargetIdentity(pool, schema) {
		const lease = await acquireTransitionLease(createPgTransitionLessor(pool));
		try {
			return (
				await readPgExecutionTargetFromClient(lease.session, [
					schema ?? 'public',
				])
			).identity;
		} finally {
			await lease.release();
		}
	},
	async loadCurrent(pool, schema, expectedTargetIdentity) {
		const lease = await acquirePgTransitionClient(pool);
		try {
			const observed = await readPgExecutionTargetFromClient(
				lease.client as unknown as TransitionSessionClient,
				[schema ?? 'public'],
			);
			const mismatch = pgTargetIdentityMismatch(
				expectedTargetIdentity,
				observed.identity,
			);
			if (mismatch) {
				throw new Error(
					`PostgreSQL introspection target identity does not match the captured target: ${mismatch}`,
				);
			}
			return await createPgAdapter(lease.client, {
				borrowedClient: true,
			}).introspect(
				schema === undefined
					? { allColumns: true }
					: { schema, allColumns: true },
			);
		} finally {
			lease.release();
		}
	},
	async readContext(pool, schema, expectedTargetIdentity) {
		return readPgObservationContextFromLessor(
			createPgTransitionLessor(pool),
			schema,
			undefined,
			expectedTargetIdentity,
		);
	},
	createPlanner() {
		const registry = createPackRegistry([createPgTransitionPack()]);
		const comparator = createComparator(registry);
		const prover = createProver(registry);
		return {
			compare: (desired, current, context) =>
				comparator.compare(desired, current, equivalenceContext(context)),
			prove: (compare, pool, context) =>
				prover.prove(compare, createPgTransitionLessor(pool), context),
			render: (plan, context) => renderProvenPlanSql(registry, plan, context),
		};
	},
	async persist(pool, run, plan) {
		const lease = await acquireTransitionLease(createPgTransitionLessor(pool));
		try {
			await createPgTransitionRunPersister(lease.session).persist(run, plan);
		} finally {
			await lease.release();
		}
	},
	buildExecutionContract: buildPgExecutionContract,
};

function resolvedDeps(overrides?: Partial<PlanDeps>): PlanDeps {
	return { ...defaultPlanDeps, ...overrides };
}

function describeThrown(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function executionContractBlockedAssessment(
	error: PgExecutionContractDerivationError,
): PlanAssessment {
	return {
		decision: 'blocked',
		assurance: 'unproven',
		lifecycle: 'planned',
		continuation: 'replan-required',
		reasons: [
			{
				code: 'unsupported-transition',
				changes: [],
				scope: [],
				detail: error.message,
			},
		],
	};
}

/** Render only a complete proven plan. This is an inspection view, never apply input. */
export function renderProvenPlanSql(
	registry: PackRegistry,
	plan: InProcessProvenPlan,
	context: ObservationContext,
): string {
	const statements = plan.steps.map((step) => {
		const resolution = registry.resolveOperation(step.operation);
		if (!resolution.ok || !resolution.semantics.renderPlanSql) {
			throw new Error(
				`no SQL renderer is registered for proven operation ${step.operation.operationKind.name}`,
			);
		}
		return resolution.semantics.renderPlanSql(step.operation, context);
	});
	return [
		'-- dbsp transition plan view; apply accepts a persisted run id, never this SQL.',
		...statements.map((statement) => `${statement};`),
	].join('\n');
}

export async function runPlan(
	options: PlanOptions,
	overrides?: Partial<PlanDeps>,
): Promise<PlanResult> {
	requirePostgresLedgerUrl(options.db, 'migrateSqlite');
	const deps = resolvedDeps(overrides);
	const format = options.format ?? 'sql';
	if (format !== 'sql' && format !== 'json') {
		throw new Error(`unsupported plan format ${format}; expected sql or json`);
	}
	const loaded = await deps.loadSchema(options.schemaFile);
	validateSourceDeclarationValues(loaded.model);
	const physical = createPgPhysicalModel({
		mode: 'logical',
		model: loaded.model,
		schema: options.schema ?? 'public',
		...(loaded.dbCasing === undefined ? {} : { dbCasing: loaded.dbCasing }),
	});
	// This is deliberately before comparison: an unchanged/unsupported model is
	// still a declaration authored for durable replay and may not silently lose a
	// non-JSON default during a future plan.
	validateDeclarationModel(physical.model);
	const connection = await deps.createDbConnection(options.db);
	const { pool } = connection;
	let result: PlanResult | undefined;
	let renderedSql: string | undefined;
	let operationError: unknown;
	let failed = false;
	try {
		if (overrides === undefined) {
			const pending =
				options.routeExplicitAdoption === true &&
				(await hasPendingTableAdoption(pool, physical));
			const declaredReaddress =
				options.routeExplicitAdoption === true &&
				[...loaded.model.tables.values()].some(
					(table) => table.readdress !== undefined,
				);
			const inspect = pending || declaredReaddress;
			let pendingAdoptionIdentityTransition: string | undefined;
			const lifecycle = await planPhysicalPgTransitionRun(
				physical,
				async (client: TransitionSessionClient, schema: string | undefined) => {
					const observed = await createPgAdapter(
						client as unknown as PoolClient,
						{
							borrowedClient: true,
						},
					).introspect(
						schema === undefined
							? { allColumns: true }
							: { schema, allColumns: true },
					);
					if (pending)
						pendingAdoptionIdentityTransition ??= logicalIdentityTransition(
							physical.model,
							observed,
						);
					return observed;
				},
				pool,
				{
					persist: options.dryRun !== true && !inspect,
					...(inspect ? { inspectOnly: true } : {}),
					beforePersist: async (plan, proofContext) => {
						renderedSql = deps.createPlanner().render(plan, proofContext);
					},
				},
			);
			if (lifecycle.kind === 'proven') {
				if (renderedSql === undefined)
					throw new Error('internal error: durable plan SQL was not rendered');
				result = {
					compareKind: lifecycle.compare.kind,
					proveKind: 'proven',
					assessment: lifecycle.assessment,
					persisted: options.dryRun !== true && !inspect,
					runId:
						options.dryRun === true || inspect ? null : lifecycle.run.runId,
					planDigest: lifecycle.run.planDigest,
					plan: lifecycle.plan,
					sql: renderedSql,
					...(pending ? { pendingExplicitAdoption: true } : {}),
					...(declaredReaddress ? { declaredReaddress: true } : {}),
				};
			} else {
				result = {
					compareKind: lifecycle.compare.kind,
					proveKind: lifecycle.kind,
					assessment: lifecycle.assessment,
					persisted: false,
					runId: null,
					planDigest: null,
					...(pending ? { pendingExplicitAdoption: true } : {}),
					...(pendingAdoptionIdentityTransition === undefined
						? {}
						: { pendingAdoptionIdentityTransition }),
					...(declaredReaddress ? { declaredReaddress: true } : {}),
				};
			}
		} else {
			// This binding is deliberately first: every subsequent introspection and
			// proof lease must describe the same physical PostgreSQL target.
			const targetIdentity = await deps.captureTargetIdentity(
				pool,
				physical.schema,
			);
			await deps.ensureTransitionJournal(pool);
			const current = await deps.loadCurrent(
				pool,
				physical.schema,
				targetIdentity,
			);
			const context = await deps.readContext(
				pool,
				physical.schema,
				targetIdentity,
			);
			const planner = deps.createPlanner();
			const compare = planner.compare(physical.model, current, context);
			const prove = await planner.prove(compare, pool, context);
			if (prove.kind === 'invalid-target') {
				throw new Error(
					'Transition planner rejected the declared PostgreSQL target',
				);
			}

			if (prove.kind === 'proven') {
				let executionContract: ExecutionContract | undefined;
				try {
					executionContract = await deps.buildExecutionContract(
						pool,
						physical.schema,
						prove.plan,
						targetIdentity,
					);
				} catch (error) {
					if (!(error instanceof PgExecutionContractDerivationError))
						throw error;
					result = {
						compareKind: compare.kind,
						proveKind: 'blocked',
						assessment: executionContractBlockedAssessment(error),
						persisted: false,
						runId: null,
						planDigest: null,
					};
				}
				if (executionContract !== undefined) {
					// Order is intentional: an id exists before an indeterminate write, while
					// rendering happens before a durable record can be stranded unseen.
					const contractedPlan = bindExecutionContract(
						prove.plan,
						executionContract,
					);
					const durablePlan = bindDeclarationSet(
						contractedPlan,
						declarationSetFromModel(physical.model, {
							engine: context.engine,
							database: context.databaseId,
							schema: physical.schema,
						}),
					);
					const run = createTransitionRunMetadata(durablePlan);
					const proofContext = prove.plan.observations.find(
						(observation) => observation.role === 'evidence',
					)?.context;
					if (!proofContext) {
						throw new Error(
							'internal error: minted proven plan has no evidence observation context',
						);
					}
					const sql = planner.render(durablePlan, proofContext);
					if (!options.dryRun) {
						try {
							await deps.persist(pool, run, durablePlan);
						} catch (error) {
							throw new PlanPersistenceIndeterminateError(
								{
									compareKind: compare.kind,
									proveKind: prove.kind,
									assessment: prove.assessment,
									persisted: 'indeterminate',
									runId: run.runId,
									planDigest: run.planDigest,
								},
								error,
							);
						}
					}
					result = {
						compareKind: compare.kind,
						proveKind: prove.kind,
						assessment: prove.assessment,
						persisted: !options.dryRun,
						runId: options.dryRun ? null : run.runId,
						planDigest: run.planDigest,
						plan: durablePlan,
						sql,
					};
				}
			}

			if (prove.kind === 'no-drift') {
				result = {
					compareKind: compare.kind,
					proveKind: prove.kind,
					assessment: prove.assessment,
					persisted: false,
					runId: null,
					planDigest: null,
				};
			} else if (prove.kind !== 'proven') {
				result = {
					compareKind: compare.kind,
					proveKind: prove.kind,
					assessment: prove.assessment,
					persisted: false,
					runId: null,
					planDigest: null,
				};
			}
		}
	} catch (error) {
		failed = true;
		operationError = error;
	}

	let cleanup: CleanupFailure = noCleanupFailure;
	try {
		await connection.release();
	} catch (error) {
		cleanup = { kind: 'failed', error };
	}

	if (failed) {
		if (
			operationError instanceof PgTransitionRunPersistenceIndeterminateError
		) {
			throw new PlanPersistenceIndeterminateError(
				{
					compareKind: operationError.compare.kind,
					proveKind: 'proven',
					assessment: operationError.assessment,
					persisted: 'indeterminate',
					runId: operationError.run.runId,
					planDigest: operationError.run.planDigest,
				},
				operationError.persistenceError,
				cleanup,
			);
		}
		if (operationError instanceof PlanPersistenceIndeterminateError) {
			throw new PlanPersistenceIndeterminateError(
				operationError.result,
				operationError.persistenceError,
				cleanup,
			);
		}
		if (cleanup.kind === 'failed') {
			throw new PlanOperationAndCleanupError(operationError, cleanup.error);
		}
		throw operationError;
	}
	if (cleanup.kind === 'failed') {
		throw new PlanCleanupError(result as PlanResult, cleanup.error);
	}
	return result as PlanResult;
}

export function formatPlanJson(result: PlanResult, dryRun: boolean) {
	return {
		compareKind: result.compareKind,
		proveKind: result.proveKind,
		assessment: result.assessment,
		persisted: result.persisted,
		runId: result.runId,
		planDigest: result.planDigest,
		...(result.plan ? { plan: result.plan } : {}),
		...(result.sql ? { sql: result.sql } : {}),
		...(result.warnings ? { warnings: result.warnings } : {}),
		...(dryRun && result.proveKind === 'proven'
			? { preview: 'non-executable; no durable dbsp record' }
			: {}),
	};
}

export function formatPlanHuman(result: PlanResult, dryRun: boolean): string {
	return [
		formatPlanOutcomeHuman(result, dryRun),
		...(result.warnings ?? []).map(
			(warning) => `Warning: ${escapeDiagnosticText(warning)}`,
		),
	].join('\n');
}

function formatPlanOutcomeHuman(result: PlanResult, dryRun: boolean): string {
	if (result.proveKind === 'proven') {
		return [
			dryRun
				? 'Proven transition preview (non-executable; no durable dbsp record):'
				: 'Proven transition plan:',
			// Every operation renderer converges on result.sql before this human-only
			// view, so database-sourced SQL cannot bypass terminal escaping here.
			...(result.sql === undefined ? [] : [escapeDiagnosticText(result.sql)]),
			...(result.plan?.executionContract
				? [
						'Execution contract:',
						...result.plan.executionContract.requirements.map(
							(requirement) =>
								`  ${escapeDiagnosticText(JSON.stringify(requirement))}`,
						),
					]
				: []),
			dryRun
				? `Preview digest: ${result.planDigest}`
				: `Run id: ${result.runId}\nPlan digest: ${result.planDigest}`,
		]
			.filter((line): line is string => line !== undefined)
			.join('\n');
	}
	if (result.proveKind === 'no-drift') {
		return 'Database already matches the target; nothing was persisted.';
	}
	return `No durable plan was created.\n${escapeDiagnosticText(JSON.stringify(result.assessment, null, 2))}`;
}

function preservedPlanResult(
	error: unknown,
	fallback?: PlanResult,
): PlanResult | undefined {
	if (error instanceof PlanPersistenceIndeterminateError) return error.result;
	if (error instanceof PlanCleanupError) return error.result;
	return fallback;
}

function primaryPlanError(error: unknown): unknown {
	if (error instanceof PlanPersistenceIndeterminateError) {
		return error.persistenceError;
	}
	if (error instanceof PlanCleanupError) return error.cleanupError;
	if (error instanceof PlanOperationAndCleanupError) {
		return error.operationError;
	}
	return error;
}

function cleanupFailure(error: unknown): CleanupFailure {
	if (error instanceof PlanPersistenceIndeterminateError) {
		return error.cleanup;
	}
	if (error instanceof PlanCleanupError) {
		return { kind: 'failed', error: error.cleanupError };
	}
	if (error instanceof PlanOperationAndCleanupError) {
		return { kind: 'failed', error: error.cleanupError };
	}
	return noCleanupFailure;
}

/** The stable error contract for both planning and post-outcome failures. */
export function formatPlanFailureJson(error: unknown, fallback?: PlanResult) {
	const result = preservedPlanResult(error, fallback);
	const cleanupError = cleanupFailure(error);
	return {
		compareKind: result?.compareKind ?? null,
		proveKind: result?.proveKind ?? null,
		assessment: result?.assessment ?? null,
		persisted: result?.persisted ?? false,
		runId: result?.runId ?? null,
		planDigest: result?.planDigest ?? null,
		error: describeThrown(primaryPlanError(error)),
		...(cleanupError.kind === 'not-failed'
			? {}
			: { cleanupError: describeThrown(cleanupError.error) }),
	};
}

function formatPlanFailureHuman(error: unknown, fallback?: PlanResult): string {
	const result = preservedPlanResult(error, fallback);
	const fields = result
		? [
				result.persisted === true
					? 'A durable plan was created before this failure.'
					: result.persisted === 'indeterminate'
						? 'Persistence is indeterminate; inspect the minted run before retrying.'
						: 'No durable plan was created.',
				...(result.runId ? [`Run id: ${result.runId}`] : []),
				...(result.planDigest ? [`Plan digest: ${result.planDigest}`] : []),
			]
		: [];
	const cleanupError = cleanupFailure(error);
	return [
		`❌ ${printedError(primaryPlanError(error))}`,
		...fields,
		...(cleanupError.kind === 'not-failed'
			? []
			: [
					`Connection release also failed: ${escapeDiagnosticText(describeThrown(cleanupError.error))}`,
				]),
	].join('\n');
}

function printHumanResult(result: PlanResult, dryRun: boolean): void {
	console.log(formatPlanHuman(result, dryRun));
}

export function exitCodeForPlanResult(result: PlanResult): 0 | 1 {
	return result.proveKind === 'blocked' || result.proveKind === 'inapplicable'
		? 1
		: 0;
}

export const planCommand = new Command('plan')
	.description('Prove and persist a transition plan without applying it')
	.argument('<schema-file>', 'Schema DSL file')
	.requiredOption('-d, --db <url>', 'Database connection URL (required)')
	.option('--schema <name>', 'Database schema name', 'public')
	.option('--dry-run', 'Prove and render without persisting a transition run')
	.option('--format <format>', 'Output format: sql or json', 'sql')
	.exitOverride()
	// The root handler owns parse-error presentation. Suppress Commander's
	// eager stderr write so --format json remains a single JSON document.
	.configureOutput({ writeErr: () => {} })
	.action(
		async (
			schemaFile: string,
			options: {
				db: string;
				schema?: string;
				dryRun?: boolean;
				format?: PlanFormat;
			},
		) => {
			let result: PlanResult | undefined;
			try {
				result = await runPlan({ ...options, schemaFile });
				if (options.format === 'json') {
					printCliJson(formatPlanJson(result, options.dryRun === true));
				} else {
					printHumanResult(result, options.dryRun === true);
				}
				process.exitCode = exitCodeForPlanResult(result);
			} catch (error) {
				if (options.format === 'json') {
					printCliJson(formatPlanFailureJson(error, result));
				} else {
					console.error(formatPlanFailureHuman(error, result));
				}
				process.exitCode = 1;
			}
		},
	);
