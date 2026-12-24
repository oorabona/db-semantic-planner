import { isDeepStrictEqual } from 'node:util';
import {
	acquireExclusiveTransitionLease,
	acquireTransitionLease,
	bindDeclarationSet,
	bindExecutionContract,
	createApplier,
	createComparator,
	createPackRegistry,
	createProver,
	createTransitionRunMetadata,
	declarationSetFromModel,
	type InProcessProvenPlan,
} from '@dbsp/core/internal';
import type {
	ApplyPolicy,
	ApplyResult,
	CompareOutcome,
	ExecutionContract,
	ForeignKeyIR,
	ModelIR,
	ObservationContext,
	PlanAssessment,
	ProvenPlanShape,
	TableIR,
	TransitionRunJournal,
	TransitionRunMetadata,
	TransitionSessionClient,
} from '@dbsp/types';
import type {
	PostgreSqlObservationTargetIdentity,
	TransitionRunAuthorization,
} from '@dbsp/types/internal';
import type { Pool } from 'pg';
import { lookupIndexHistory } from '../ddl/live-diff.js';
import {
	bindForeignKeyFacts,
	fkKey,
	hasInexpressibleForeignKeyClause,
	isCompleteForeignKeyFact,
	type LiveForeignKeyFact,
} from '../ddl/schema-diff.js';
import {
	desiredUniqueConstraints,
	uniqueConstraintAddress,
} from '../ddl/unique-constraint.js';
import {
	pgLiveForeignKeyFacts,
	readPgIndexInventory,
} from '../introspection.js';
import {
	applyPgAutomaticIndexProjection,
	observedPgIndexes,
	type PgAutomaticIndex,
	type PgIndexInventory,
} from '../physical-model/automatic-indexes.js';
import type { PgPhysicalModel } from '../physical-model/index.js';
import { resolvePgAutomaticIndexes } from '../physical-model/index.js';
import {
	groupPgUniqueConstraintsByTable,
	observedPgConstraints,
	type PgObservedUniqueConstraint,
} from '../physical-model/observed-constraints.js';
import { DBSP_META_SCHEMA, DBSP_TRANSITION_RUN_TABLE } from './constants.js';
import {
	createPgExecutionContract,
	PgExecutionContractDerivationError,
	pgTargetIdentityMismatch,
	preparePgExecutionSession,
	readPgExecutionTargetFromClient,
} from './execution-contract.js';
import {
	appendTransitionAuthorization,
	createPgTransitionRunPersister,
	ensureTransitionJournal,
	readTransitionJournal,
} from './journal.js';
import {
	acquirePgTransitionClient,
	createPgTransitionLessor,
	withPgTransitionRunLock,
} from './lessor.js';
import { validatePgManagedLedgerCurrency } from './managed-outcome-runtime.js';
import { readPgObservationContextFromLessor } from './observation-issuer.js';
import { withPgTransitionTransaction } from './outcome-protocol.js';
import { createPgTransitionPack } from './pack.js';

/** Reads the live schema from a short-lived adapter-owned PostgreSQL session. */
export type PgLiveSchemaReader = (
	client: TransitionSessionClient,
	schema: string | undefined,
) => Promise<ModelIR>;

export interface PlanPgTransitionRunOptions {
	/** False proves and binds a durable plan but leaves no journal record. */
	readonly persist?: boolean;
	/** Routing inspection leaves even a previously absent journal untouched. */
	readonly inspectOnly?: boolean;
	/** Lets a caller prepare an inspection view before durable persistence. */
	readonly beforePersist?: (
		plan: InProcessProvenPlan,
		proofContext: ObservationContext,
	) => void | Promise<void>;
}

export type PgTransitionPlanResult =
	| {
			readonly kind: 'proven';
			readonly compare: CompareOutcome;
			readonly assessment: PlanAssessment;
			readonly plan: InProcessProvenPlan;
			readonly run: TransitionRunMetadata;
			readonly proofContext: ObservationContext;
	  }
	| {
			readonly kind: 'no-drift' | 'blocked' | 'inapplicable';
			readonly compare: CompareOutcome;
			readonly assessment: PlanAssessment;
	  };

/** The run id is available even when PostgreSQL cannot confirm persistence. */
export class PgTransitionRunPersistenceIndeterminateError extends Error {
	constructor(
		readonly run: TransitionRunMetadata,
		readonly compare: CompareOutcome,
		readonly assessment: PlanAssessment,
		readonly persistenceError: unknown,
	) {
		super('PostgreSQL transition-run persistence is indeterminate', {
			cause: persistenceError,
		});
		this.name = 'PgTransitionRunPersistenceIndeterminateError';
	}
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
function executionTargetNamespaces(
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

async function buildPgExecutionContract(
	pool: Pool,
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
		if (mismatch)
			throw new Error(
				`PostgreSQL target identity changed before plan persistence: ${mismatch}`,
			);
		return createPgExecutionContract(
			plan,
			target.identity,
			target.sessionProvenance,
		);
	} finally {
		await lease.release();
	}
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

/**
 * Proves, binds, and optionally persists one PostgreSQL transition run.
 * The reader sees only an adapter-owned introspection lease; all journal,
 * evidence, and contract sessions are opened and released here.
 */
export async function planPgTransitionRun(
	physical: PgPhysicalModel,
	readLiveSchema: PgLiveSchemaReader,
	pool: Pool,
	options: PlanPgTransitionRunOptions = {},
): Promise<PgTransitionPlanResult> {
	const schema = physical.schema;
	const targetLease = await acquireTransitionLease(
		createPgTransitionLessor(pool),
	);
	let targetIdentity: PostgreSqlObservationTargetIdentity;
	try {
		targetIdentity = (
			await readPgExecutionTargetFromClient(targetLease.session, [
				schema ?? 'public',
			])
		).identity;
	} finally {
		await targetLease.release();
	}
	if (!options.inspectOnly) {
		const journalLease = await acquireTransitionLease(
			createPgTransitionLessor(pool),
		);
		try {
			await ensureTransitionJournal(journalLease.session);
		} finally {
			await journalLease.release();
		}
	}
	const introspectionLease = await acquirePgTransitionClient(pool);
	let current: ModelIR;
	let inventory: PgIndexInventory | undefined;
	let authored: ReadonlySet<string>;
	try {
		const observed = await readPgExecutionTargetFromClient(
			introspectionLease.client as unknown as TransitionSessionClient,
			[schema ?? 'public'],
		);
		const mismatch = pgTargetIdentityMismatch(
			targetIdentity,
			observed.identity,
		);
		if (mismatch)
			throw new Error(
				`PostgreSQL introspection target identity does not match the captured target: ${mismatch}`,
			);
		current = await readLiveSchema(
			introspectionLease.client as unknown as TransitionSessionClient,
			schema,
		);
		inventory = observedPgIndexes(current);
		if (
			!inventory &&
			physical.fkAutoIndex &&
			[...physical.model.tables.values()].some((table) =>
				table.foreignKeys.some((key) => key.columns.length === 1),
			)
		) {
			inventory = await readPgIndexInventory(introspectionLease.client, schema);
		}
		authored = (
			await lookupIndexHistory(
				introspectionLease.client,
				schema,
				physical.model,
			)
		).authored;
	} finally {
		introspectionLease.release();
	}
	const context = await readPgObservationContextFromLessor(
		createPgTransitionLessor(pool),
		schema,
		undefined,
		targetIdentity,
	);
	const registry = createPackRegistry([createPgTransitionPack()]);
	const automatic = resolvePgAutomaticIndexes(physical.model, current, {
		physicalIndexModel: physical,
		withdrawnIndexNames: authored,
		...(inventory === undefined ? {} : { observedIndexInventory: inventory }),
	});
	const wantedUniqueConstraints = desiredUniqueConstraints(
		physical.model.tables.values(),
		observedPgConstraints(physical.model)?.unique,
	);
	const wantedAddresses = new Set(
		wantedUniqueConstraints.map(uniqueConstraintAddress),
	);
	const compare = createComparator(registry).compare(
		uniqueConstraintView(
			transitionIndexView(physical.model, automatic),
			wantedUniqueConstraints,
		),
		observedForeignKeyView(
			physical.model,
			uniqueConstraintView(
				transitionIndexView(
					current,
					[],
					false,
					inventory === undefined ? [] : automatic,
				),
				(observedPgConstraints(current)?.unique ?? []).filter(
					(constraint) =>
						constraint.inheritedFrom === undefined ||
						wantedAddresses.has(uniqueConstraintAddress(constraint)),
				),
			),
			pgLiveForeignKeyFacts(current) ?? [],
			schema,
		),
		equivalenceContext(context),
	);
	const prove = await createProver(registry).prove(
		compare,
		createPgTransitionLessor(pool),
		context,
	);
	if (prove.kind === 'invalid-target') {
		throw new Error(
			'Transition planner rejected the declared PostgreSQL target',
		);
	}
	if (prove.kind === 'no-drift')
		return { kind: prove.kind, compare, assessment: prove.assessment };
	if (prove.kind !== 'proven')
		return { kind: prove.kind, compare, assessment: prove.assessment };
	let executionContract: ExecutionContract;
	try {
		executionContract = await buildPgExecutionContract(
			pool,
			schema,
			prove.plan,
			targetIdentity,
		);
	} catch (error) {
		if (!(error instanceof PgExecutionContractDerivationError)) throw error;
		return {
			kind: 'blocked',
			compare,
			assessment: executionContractBlockedAssessment(error),
		};
	}
	const durablePlan = bindDeclarationSet(
		bindExecutionContract(prove.plan, executionContract),
		declarationSetFromModel(
			transitionIndexView(physical.model, automatic, true),
			{
				engine: context.engine,
				database: context.databaseId,
				schema,
			},
		),
	);
	const run = createTransitionRunMetadata(durablePlan);
	const proofContext = prove.plan.observations.find(
		(observation) => observation.role === 'evidence',
	)?.context;
	if (!proofContext)
		throw new Error(
			'internal error: minted proven plan has no evidence observation context',
		);
	await options.beforePersist?.(durablePlan, proofContext);
	if (options.persist !== false && !options.inspectOnly)
		try {
			const persistLease = await acquireTransitionLease(
				createPgTransitionLessor(pool),
			);
			try {
				await createPgTransitionRunPersister(persistLease.session).persist(
					run,
					durablePlan,
				);
			} finally {
				await persistLease.release();
			}
		} catch (error) {
			throw new PgTransitionRunPersistenceIndeterminateError(
				run,
				compare,
				prove.assessment,
				error,
			);
		}
	return {
		kind: 'proven',
		compare,
		assessment: prove.assessment,
		plan: durablePlan,
		run,
		proofContext,
	};
}

/** The model with these constraints in the field where the comparator reads them. */
function uniqueConstraintView(
	model: ModelIR,
	constraints: readonly PgObservedUniqueConstraint[],
): ModelIR {
	const byTable = groupPgUniqueConstraintsByTable(constraints);
	const tables = new Map(model.tables);
	for (const [key, table] of tables) {
		const uniqueConstraints = byTable.get(table.name);
		if (uniqueConstraints !== undefined)
			tables.set(key, { ...table, uniqueConstraints });
	}
	return { ...model, tables, getTable: (name) => tables.get(name) };
}

function transitionIndexView(
	model: ModelIR,
	automatic: readonly PgAutomaticIndex[],
	forDeclaration = false,
	observed: readonly PgAutomaticIndex[] = [],
): ModelIR {
	const tables = new Map(model.tables);
	applyPgAutomaticIndexProjection(tables, forDeclaration ? automatic : []);
	if (!forDeclaration) {
		for (const { table: name, index } of automatic) {
			const table = tables.get(name)!;
			tables.set(name, { ...table, indexes: [...table.indexes, index] });
		}
		for (const { table: name, index, retained } of observed) {
			if (!retained) continue;
			const table = tables.get(name)!;
			tables.set(name, {
				...table,
				indexes: table.indexes.map((item) =>
					item.name !== index.name
						? item
						: { ...item, valid: true, ready: true },
				),
			});
		}
	}
	return {
		...model,
		tables,
		getTable: (name) => tables.get(name),
		getRelation: (name) => model.getRelation(name),
		getRelationsFrom: (name) => model.getRelationsFrom(name),
		getRelationsTo: (name) => model.getRelationsTo(name),
		isAmbiguous: (source, target) => model.isAmbiguous(source, target),
	};
}

/**
 * The observed model with the foreign-key facts its declaration states, in the declaration's order:
 * the comparator reads neither the facts nor the order as equivalent by itself.
 */
function observedForeignKeyView(
	declared: ModelIR,
	observed: ModelIR,
	facts: readonly LiveForeignKeyFact[],
	schema: string | undefined,
): ModelIR {
	const factsByTable = new Map<string, LiveForeignKeyFact[]>();
	for (const fact of facts) {
		const group = factsByTable.get(fact.table) ?? [];
		group.push(fact);
		factsByTable.set(fact.table, group);
	}
	const tables = new Map(observed.tables);
	for (const [key, table] of tables) {
		const target = declared.tables.get(key);
		if (target === undefined || table.foreignKeys.length === 0) continue;
		tables.set(key, {
			...table,
			foreignKeys: observedForeignKeys(
				target,
				table,
				factsByTable.get(table.name) ?? [],
				schema,
			),
		});
	}
	return {
		...observed,
		tables,
		getTable: (name) => tables.get(name),
	};
}

function observedForeignKeys(
	declared: TableIR,
	observed: TableIR,
	facts: readonly LiveForeignKeyFact[],
	schema: string | undefined,
): readonly ForeignKeyIR[] {
	const factOf = bindForeignKeyFacts(observed.foreignKeys, facts, schema);
	const liveName = (fk: ForeignKeyIR) => factOf.get(fk)?.name ?? fk.name;
	const declaredNames = new Set(declared.foreignKeys.map((fk) => fk.name));
	const unpaired = [...observed.foreignKeys];
	const paired = declared.foreignKeys.flatMap((declaration) => {
		const candidates = unpaired.filter(
			(fk) => fkKey(fk, schema) === fkKey(declaration, schema),
		);
		const live =
			candidates.find((fk) => liveName(fk) === declaration.name) ??
			// One that another declaration names is left to it.
			candidates.find((fk) => !declaredNames.has(liveName(fk))) ??
			candidates[0];
		if (live === undefined) return [];
		unpaired.splice(unpaired.indexOf(live), 1);
		return [observedForeignKey(declaration, live, factOf.get(live))];
	});
	return [...paired, ...unpaired];
}

function observedForeignKey(
	declaration: ForeignKeyIR,
	live: ForeignKeyIR,
	fact: LiveForeignKeyFact | undefined,
): ForeignKeyIR {
	if (
		declaration.name === undefined ||
		fact === undefined ||
		!isCompleteForeignKeyFact(fact)
	)
		return live;
	const { name: _name, notValid: _notValid, ...definition } = live;
	const expressible =
		!fact.notEnforced &&
		(!fact.deferrable || fact.initiallyDeferred) &&
		!hasInexpressibleForeignKeyClause(fact);
	if (!expressible) return definition;
	return {
		...definition,
		name: fact.name,
		...(fact.notValid
			? { notValid: true }
			: declaration.notValid === false
				? { notValid: false }
				: {}),
		// A default the declaration spells out is no difference.
		...(definition.onDelete === undefined &&
		declaration.onDelete === 'NO ACTION'
			? { onDelete: 'NO ACTION' as const }
			: {}),
		...(definition.onUpdate === undefined &&
		declaration.onUpdate === 'NO ACTION'
			? { onUpdate: 'NO ACTION' as const }
			: {}),
		...(definition.deferred === undefined && declaration.deferred === false
			? { deferred: false }
			: {}),
	};
}

export type PgTransitionRunApplyResult =
	| { readonly kind: 'busy' }
	| { readonly kind: 'settled'; readonly result: ApplyResult };

export interface ApplyPgTransitionRunOptions {
	/**
	 * Chooses a durable authorization record from a freshly read journal. Before
	 * core may execute, the adapter holds the run-row lock while it commits that
	 * exact record to this run's authorization stream, unless the same record was
	 * already present. The fresh read, choice, and commit share one transaction.
	 */
	readonly authorize: (input: {
		readonly run: TransitionRunMetadata;
		readonly plan: ProvenPlanShape;
		readonly current: TransitionRunJournal;
	}) => Promise<TransitionRunAuthorization>;
}

async function readLockedTransitionAuthorizationJournal(
	session: Parameters<typeof withPgTransitionTransaction>[0],
	runId: string,
): Promise<TransitionRunJournal & { readonly plan: ProvenPlanShape }> {
	const locked = await session.query(
		`SELECT run_id FROM "${DBSP_META_SCHEMA}"."${DBSP_TRANSITION_RUN_TABLE}" WHERE run_id = $1 FOR UPDATE`,
		[runId],
	);
	if (!locked.rows[0])
		throw new Error(`dbsp transition run ${runId} was not found`);
	return readTransitionJournal(session, runId, { ensure: false });
}

function hasExactTransitionAuthorization(
	journal: TransitionRunJournal,
	record: TransitionRunAuthorization,
): boolean {
	return (
		journal.authorizations?.some((authorization) =>
			isDeepStrictEqual(authorization, record),
		) ?? false
	);
}

/** Applies one already-persisted, non-generator PostgreSQL transition run. */
export async function applyPgTransitionRun(
	pool: Pool,
	runId: string,
	policy: ApplyPolicy,
	expectedPlanDigest: string,
	options: ApplyPgTransitionRunOptions,
): Promise<PgTransitionRunApplyResult> {
	const locked = await withPgTransitionRunLock(pool, runId, async (target) => {
		const loadCurrent = async (id: string) => {
			const lease = await acquireExclusiveTransitionLease(target);
			try {
				return await readTransitionJournal(lease.session, id, {
					ensure: false,
				});
			} finally {
				await lease.release();
			}
		};
		const applier = createApplier(
			createPackRegistry([createPgTransitionPack({})]),
			{ persist: async () => undefined },
		);
		return applier.applyDurable({
			runId,
			expectedPlanDigest,
			loadCurrent,
			prepareExecutionSession: async (session, contract, plan) => {
				const currency = await validatePgManagedLedgerCurrency(session, plan);
				if (currency)
					return { ok: false, kind: 'refused' as const, detail: currency };
				return preparePgExecutionSession(session, contract, plan);
			},
			policy,
			target,
			authorize: async (run, plan, session) => {
				await withPgTransitionTransaction(session, async (transaction) => {
					const current = await readLockedTransitionAuthorizationJournal(
						transaction,
						run.runId,
					);
					const record = await options.authorize({ run, plan, current });
					if (record.runId !== run.runId)
						throw new Error(
							`transition authorization run id ${record.runId} does not match ${run.runId}`,
						);
					if (!hasExactTransitionAuthorization(current, record))
						await appendTransitionAuthorization(transaction, record);
				});
			},
		});
	});
	return locked.kind === 'busy'
		? { kind: 'busy' }
		: { kind: 'settled', result: locked.value };
}
