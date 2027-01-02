/** Unit 11: one shared sequential PostgreSQL container, isolated schemas. */

import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
	appendIntentJournal,
	appendTransitionAuthorization,
	classifyGeneratedMutation,
	classifyRemovalEffectsClosure,
	createAlterColumnSetNotNullOperationRuntime,
	createPgGeneratedManagedStep,
	createPgTransitionRunPersister,
	DBSP_LEDGER_EVENT_TABLE,
	DBSP_LEDGER_MARKER_TABLE,
	DBSP_TRANSITION_AUTHORIZATION_TABLE,
	DBSP_TRANSITION_JOURNAL_TABLE,
	DBSP_TRANSITION_RUN_PLAN_TABLE,
	DBSP_TRANSITION_RUN_TABLE,
	openPgTransitionJournalRun,
	type PgTransitionJournalRun,
	readPgCatalogueIdentity,
	readPgLedgerAddressChain,
	readPgRemovalEffectsClosure,
	readTransitionJournal,
	runPgReinitializePreflight,
} from '@dbsp/adapter-pgsql';
import {
	appendPgLedgerResolution,
	executeGeneratorPlan,
	lockPgJournalRun,
	lookupIndexHistory,
	openPgOutcomeClaimGroup,
	resolvePgOutcomeClaimGroup,
} from '@dbsp/adapter-pgsql/internal';
import {
	mintDurablyLoadedRun,
	outcomeClaimId,
	semanticArtifactId,
	transitionPlanDigest,
} from '@dbsp/core/internal';
import type {
	DurableIntentRecord,
	LedgerAddress,
	NormalizedManagedStep,
	ProvenPlanShape,
	ProvenPlanStep,
	StepJournal,
	TransactionalCompletionRecord,
	TransitionRunMetadata,
} from '@dbsp/types';
import type {
	CascadeCoveredOutcomeClaimPlan,
	LedgerReservationRow,
	TransitionRunAuthorization,
} from '@dbsp/types/internal';
import pg from 'pg';
import {
	afterAll,
	afterEach,
	describe,
	expect,
	expectTypeOf,
	it,
	vi,
} from 'vitest';
import {
	applyCommand,
	runApply,
	runNoArgumentApply,
} from '../../packages/cli/src/commands/apply.js';
import type { GeneratorDurablePlan } from '../../packages/cli/src/commands/generator-plan.js';
import { runReconcile } from '../../packages/cli/src/commands/reconcile.js';
import { spawnCheckpointChild } from './harness/index.js';
import {
	fixtureOutcomeClaim,
	openFixtureOutcomeClaim,
} from './outcome-claim-fixture.js';
import { executeCli } from './testkit/cli.js';
import { dropSchema, getTestPool } from './testkit/index.js';

const schemas: string[] = [];
const schemaFiles: string[] = [];
const intentFixtureRunIds = new Set<string>();

let afterIndexRemovalRecheck: (() => Promise<void>) | undefined;
vi.mock('@dbsp/adapter-pgsql/internal', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@dbsp/adapter-pgsql/internal')>();
	return {
		...actual,
		executeGeneratorPlan: (
			input: Parameters<typeof actual.executeGeneratorPlan>[0],
		) => {
			const recheck = afterIndexRemovalRecheck;
			return actual.executeGeneratorPlan(
				recheck === undefined
					? input
					: {
							...input,
							indexOperations: {
								proveAdoption: () => {
									throw new Error('Unexpected index adoption');
								},
								recheckRemoval: async () => {
									await recheck();
									return undefined;
								},
							},
						},
			);
		},
	};
});

function isNormalizedManagedStep(
	step: ProvenPlanStep,
): step is ProvenPlanStep & NormalizedManagedStep {
	return 'plannedClaimKeys' in step && 'statementBundle' in step;
}

function quote(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

async function database(): Promise<string> {
	const result = await getTestPool().then((pool) =>
		pool.query('SELECT current_database() AS database_id'),
	);
	return String(result.rows[0]?.database_id);
}

async function fixture(): Promise<{
	readonly schema: string;
	readonly database: string;
}> {
	const schema = `destructive_generator_${randomUUID().replaceAll('-', '')}`;
	const pool = await getTestPool();
	await pool.query(`CREATE SCHEMA ${quote(schema)}`);
	const preflight = await runPgReinitializePreflight({
		pool,
		schemas: [schema],
		declarations: {
			version: 1,
			digest: `destructive-generator-${schema}`,
			declarations: [],
		},
		writeAdoptionFile: async () => {},
	});
	if (
		preflight.scopes.some(
			(scope) => scope.outcome !== 'current' && scope.outcome !== 'unchanged',
		)
	)
		throw new Error('fixture could not initialize a current ledger lineage');
	schemas.push(schema);
	return { schema, database: await database() };
}

const intentPlan: ProvenPlanShape = {
	observations: [],
	claims: [],
	assumptions: [],
	preconditions: [],
	segments: [],
	steps: [],
	postconditions: [],
};
const intentJournalTable = `dbsp_meta.${DBSP_TRANSITION_JOURNAL_TABLE}`;

function persistedIntentFixture(databaseId: string) {
	const run: TransitionRunMetadata = {
		runId: `journal intent '${randomUUID()}`,
		planDigest: transitionPlanDigest(intentPlan),
		targetContextDigest: 'native-intent-fixture',
		databaseId,
		coreVersion: 'native-intent-fixture',
		startedAt: '2026-12-19T00:00:00.123456Z',
	};
	const record: DurableIntentRecord = {
		runId: run.runId,
		run,
		stepId: 'native-intent',
		operation: {
			ref: 'postgresql:native-intent-fixture',
			operationKind: {
				artifact: { id: semanticArtifactId('dbsp.e2e'), version: '1' },
				name: 'NativeIntentFixture',
			},
			payload: {},
		},
		recordedAt: run.startedAt,
	};
	intentFixtureRunIds.add(run.runId);
	return { run, record };
}

const authorizationTable = `dbsp_meta.${DBSP_TRANSITION_AUTHORIZATION_TABLE}`;

type StoredRun = ReturnType<typeof persistedIntentFixture>;
type LedgerExecutor = Parameters<typeof openPgTransitionJournalRun>[0];
type LedgerWrite = (
	executor: LedgerExecutor,
	stored: StoredRun,
) => Promise<void>;

/** What can become of a run between its opening and a write. */
const runChanges: readonly {
	readonly name: string;
	readonly change?: Partial<TransitionRunMetadata>;
	readonly replacementPlan?: ProvenPlanShape;
	readonly planChange?: 'delete' | 'rebind';
}[] = [
	{ name: 'context', change: { targetContextDigest: 'replacement-context' } },
	{ name: 'database', change: { databaseId: 'replacement-database' } },
	{ name: 'core version', change: { coreVersion: 'replacement-version' } },
	{
		name: 'replayability',
		change: { replayability: 'non-replayable-generator-removal' as const },
	},
	{
		name: 'start microseconds',
		change: { startedAt: '2026-12-19T00:00:00.123457Z' },
	},
	{
		name: 'plan digest',
		replacementPlan: {
			...intentPlan,
			segments: [
				{
					segmentId: 'replacement',
					stepIds: [],
					transaction: 'joins-current' as const,
					commitBoundaryBefore: false,
					commitBoundaryAfter: false,
				},
			],
		},
	},
	{ name: 'plan deletion', planChange: 'delete' },
	{ name: 'plan rebinding', planChange: 'rebind' },
];

function completionOf({ record }: StoredRun): TransactionalCompletionRecord {
	return {
		runId: String(record.runId),
		stepId: record.stepId,
		committedWithDdl: true,
		recordedAt: '2026-12-19T00:00:01.000Z',
	};
}

function observationOf({ record }: StoredRun, withRun: boolean): StepJournal {
	const { run, ...intent } = record;
	return {
		intent: withRun && run ? { ...intent, run } : intent,
		outcome: 'guard-failed',
		observedOutcome: {
			stepId: record.stepId,
			observations: [],
			recordedAt: '2026-12-19T00:00:02.000Z',
		},
		recovery: [],
	};
}

function authorizationOf(
	run: TransitionRunMetadata,
): TransitionRunAuthorization {
	return {
		runId: run.runId,
		policy: [{ class: 'user-blast-radius' }],
		grants: [{ assumptionId: 'assumption', grant: 0 }],
		digest: 'approval',
		actor: 'operator',
		authorizedAt: '2026-12-19T00:00:03.000Z',
	};
}

const journalRuntime = createAlterColumnSetNotNullOperationRuntime();
const asExecutionClient = (executor: LedgerExecutor) =>
	({
		opaqueClient: executor,
		markClientCompromised() {},
	}) as unknown as Parameters<typeof journalRuntime.writeCompletionJournal>[0];
const writeCompletion: LedgerWrite = (executor, stored) =>
	journalRuntime.writeCompletionJournal(
		asExecutionClient(executor),
		stored.record.operation,
		completionOf(stored),
		stored.run,
	);
const writeObservation: LedgerWrite = (executor, stored) =>
	journalRuntime.writeObservedJournal(
		asExecutionClient(executor),
		observationOf(stored, true),
	);
const writeCompletionById: LedgerWrite = (executor, stored) =>
	journalRuntime.writeCompletionJournal(
		asExecutionClient(executor),
		stored.record.operation,
		completionOf(stored),
	);
const writeObservationById: LedgerWrite = (executor, stored) =>
	journalRuntime.writeObservedJournal(
		asExecutionClient(executor),
		observationOf(stored, false),
	);
const writeAuthorization: LedgerWrite = async (executor, { run }) =>
	appendTransitionAuthorization(
		await openPgTransitionJournalRun(executor, run.runId),
		authorizationOf(run),
	);

const runChanged = (runId: string) =>
	`dbsp transition run ${runId} no longer matches the opened journal run and bound plan`;
const idUnproven = (event: string) => (runId: string) =>
	`dbsp transition run ${runId} no longer has a run row, a proven plan and an earlier step event under this ID; pass the run metadata with the ${event} record`;
const runMissing = () => 'dbsp transition run metadata was not persisted';
const idMissing = (runId: string) =>
	`dbsp transition run ${runId} was not persisted`;

const eventWrites = [
	{
		name: 'completion with run',
		event: 'completion',
		write: writeCompletion,
		byId: false,
		changed: runChanged,
		missing: runMissing,
	},
	{
		name: 'observation with run',
		event: 'observed',
		write: writeObservation,
		byId: false,
		changed: runChanged,
		missing: runMissing,
	},
	{
		name: 'completion, ID only',
		event: 'completion',
		write: writeCompletionById,
		byId: true,
		changed: idUnproven('completion'),
		missing: idMissing,
	},
	{
		name: 'observation, ID only',
		event: 'observed',
		write: writeObservationById,
		byId: true,
		changed: idUnproven('observed'),
		missing: idMissing,
	},
] as const;

/** Runs `interrupt` once, just before the ledger row is sent through `client`. */
function interruptedExecutor(
	client: pg.PoolClient,
	interrupt: () => Promise<void>,
) {
	const state = { interrupted: false };
	const executor: LedgerExecutor = {
		async query(sql, parameters = []) {
			if (
				!state.interrupted &&
				[
					DBSP_TRANSITION_JOURNAL_TABLE,
					DBSP_TRANSITION_AUTHORIZATION_TABLE,
				].some((table) => sql.includes(`INSERT INTO "dbsp_meta"."${table}"`))
			) {
				state.interrupted = true;
				await interrupt();
			}
			return client.query(sql, [...parameters]);
		},
	};
	return { executor, state };
}

/** The events of a run and the context of the run that holds them, as another connection reads them. */
async function storedEvents(runId: string) {
	const result = await (await getTestPool()).query(
		`SELECT j.event, j.seq, r.target_context_digest AS context
		 FROM ${intentJournalTable} j JOIN dbsp_meta.dbsp_transition_run r USING (run_id)
		 WHERE run_id = $1 ORDER BY seq`,
		[runId],
	);
	return result.rows;
}

async function storedAuthorizations(runId: string) {
	const result = await (await getTestPool()).query(
		`SELECT seq, policy, grants, digest FROM ${authorizationTable} WHERE run_id = $1 ORDER BY seq`,
		[runId],
	);
	return result.rows;
}

async function appendIntent(
	executor: LedgerExecutor,
	record: DurableIntentRecord,
): Promise<void> {
	await appendIntentJournal(
		await openPgTransitionJournalRun(executor, String(record.runId)),
		record,
	);
}

async function removeIntentFixtures(): Promise<void> {
	if (intentFixtureRunIds.size === 0) return;
	const pool = await getTestPool();
	const ids = [...intentFixtureRunIds];
	for (const table of [
		DBSP_TRANSITION_AUTHORIZATION_TABLE,
		DBSP_TRANSITION_JOURNAL_TABLE,
		DBSP_TRANSITION_RUN_PLAN_TABLE,
		DBSP_TRANSITION_RUN_TABLE,
	]) {
		await pool.query(
			`DELETE FROM dbsp_meta.${table} WHERE run_id = ANY($1::text[])`,
			[ids],
		);
	}
	intentFixtureRunIds.clear();
}

function tableAddress(
	schema: string,
	databaseId: string,
	name: string,
): LedgerAddress {
	return {
		scope: 'schema',
		engine: 'postgresql',
		database: databaseId,
		schema,
		kind: 'table',
		name,
	};
}

function reservation(
	address: LedgerAddress,
	claimId: string,
	claimKind: 'adopt-intent' | 'retire-intent',
): LedgerReservationRow {
	return {
		address,
		claimKind,
		executionId: claimId,
		rootClaimId: claimId,
		homeLedger: { scope: 'schema', schema: address.schema! },
	};
}

async function adopt(address: LedgerAddress, pool?: pg.Pool): Promise<void> {
	const executor = pool ?? (await getTestPool());
	const claimId = `adopt:${address.name}:${randomUUID()}`;
	const admission = await openFixtureOutcomeClaim(executor, {
		claimId,
		address,
		claimKind: 'adopt-intent',
		statements: ['SELECT 1'],
		reservations: [reservation(address, claimId, 'adopt-intent')],
	});
	if (admission.kind !== 'admitted-outcome-claim')
		throw new Error(admission.reason);
	const live = await readPgCatalogueIdentity(executor, address);
	if (!live?.catalogueIdentity)
		throw new Error(`fixture could not read ${address.name}`);
	await appendPgLedgerResolution(
		executor,
		{ scope: 'schema', schema: address.schema! },
		{
			eventId: `${claimId}:adopted`,
			address,
			eventKind: 'adopt',
			predecessor: claimId,
			catalogueIdentity: live.catalogueIdentity,
			observed: {
				value: { table: address.name },
				digest: `fixture:${address.name}`,
			},
		},
		claimId,
		[reservation(address, claimId, 'adopt-intent')],
	);
}

function generatorPlan(
	change: GeneratorDurablePlan['generator']['changes'][number],
	database?: string,
	schema?: string,
): GeneratorDurablePlan {
	return {
		observations: [],
		claims: [],
		assumptions: [],
		preconditions: [],
		segments: [],
		steps:
			database && schema
				? [
						createPgGeneratedManagedStep({
							change: {
								...change,
								destructive: change.classification !== 'non-destructive',
							} as Parameters<typeof createPgGeneratedManagedStep>[0]['change'],
							database,
							schema,
							stepKey: 'generator:0',
							order: 0,
							statements: change.statements,
						}),
					]
				: [],
		postconditions: [],
		generator: {
			kind: 'schema-differ-generator',
			...(schema === undefined ? {} : { planningSchema: schema }),
			changes: [change],
			statements: change.statements,
		},
	} as unknown as GeneratorDurablePlan;
}

async function applyPersistedGenerator(input: {
	readonly plan: GeneratorDurablePlan;
	readonly database: string;
	readonly schema: string;
	readonly accepts?: readonly string[];
}) {
	const pool = await getTestPool();
	const runId = `generator:${randomUUID()}`;
	const planDigest = transitionPlanDigest(input.plan);
	await createPgTransitionRunPersister(pool).persist(
		{
			runId,
			planDigest,
			targetContextDigest: `fixture:${input.database}:${input.schema}`,
			databaseId: input.database,
			coreVersion: 'destructive-generator-e2e',
			startedAt: new Date().toISOString(),
			replayability: 'replayable',
		},
		input.plan,
	);
	const applied = await runApply(
		runId,
		{
			db: process.env.DATABASE_URL!,
			planDigest,
			...(input.accepts === undefined ? {} : { accept: input.accepts }),
		},
		pool,
	);
	if (!('result' in applied))
		throw new Error(
			`apply did not execute persisted generator run: ${applied.outcome}`,
		);
	return applied.result;
}

async function executeDrop(input: {
	schema: string;
	database: string;
	name: string;
	accepts?: readonly string[];
	/** The schema module; a schema without any object by default. */
	source?: string;
	replace?: readonly string[];
	/** The scope that the acceptance is limited to; an empty list sets no limit. */
	scope?: readonly { kind?: string; name?: string; within?: string }[];
	/** Receives the refusal that the command prints. */
	onRefusal?: (refusal: unknown) => void;
}) {
	const path = `${process.cwd()}/.unit11-${randomUUID()}.mjs`;
	await writeFile(
		path,
		input.source ??
			"import { schema } from '@dbsp/core';\nexport default schema({});\n",
	);
	schemaFiles.push(path);
	const pool = await getTestPool();
	const applied = await runNoArgumentApply(
		{
			db: process.env.DATABASE_URL!,
			schemaFile: path,
			schema: input.schema,
			yes: true,
			...(input.replace ? { replace: input.replace } : {}),
		},
		async () => true,
		async (runId, options) => {
			const policy = `${path}.json`;
			if (input.scope) {
				await writeFile(
					policy,
					JSON.stringify([
						{
							class: `destructive-plan-accepted:${options.planDigest}`,
							withinScope: input.scope.map(({ within, ...selector }) => ({
								...selector,
								schema: input.schema,
								...(within === undefined
									? {}
									: {
											within: {
												engine: 'postgresql',
												database: input.database,
												schema: input.schema,
												kind: 'table',
												name: within,
											},
										}),
							})),
						},
					]),
				);
				schemaFiles.push(policy);
			}
			return runApply(
				runId,
				{
					...options,
					...(input.scope ? { acceptPolicy: policy } : {}),
					...(input.accepts?.length
						? {
								accept: [
									...(options.accept ?? []),
									`destructive-plan-accepted:${options.planDigest}`,
								],
							}
						: {}),
				},
				pool,
			);
		},
	);
	if (!('result' in applied))
		throw new Error(
			`no-argument apply did not execute removal: ${applied.outcome}`,
			{ cause: applied },
		);
	input.onRefusal?.(
		(applied.result as { readonly refusal?: unknown } | undefined)?.refusal,
	);
	return applied.result &&
		typeof applied.result === 'object' &&
		'result' in applied.result
		? applied.result.result
		: applied.result;
}
/** Assert topology, not timestamp order: every address is one closed line. */
async function expectSingleChildChain(
	pool: Awaited<ReturnType<typeof getTestPool>>,
	schema: string,
	addressName: string,
	expectedKinds: readonly string[],
): Promise<void> {
	const result = await pool.query<{
		event_id: string;
		event_kind: string;
		predecessor: string | null;
	}>(
		`SELECT event_id, event_kind, predecessor FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = $1`,
		[addressName],
	);
	const children = new Map<string, string[]>();
	for (const event of result.rows) {
		if (event.predecessor === null) continue;
		const members = children.get(event.predecessor) ?? [];
		members.push(event.event_id);
		children.set(event.predecessor, members);
	}
	expect([...children.values()].every((members) => members.length === 1)).toBe(
		true,
	);
	const roots = result.rows.filter((event) => event.predecessor === null);
	expect(roots).toHaveLength(1);
	const ordered = [] as typeof result.rows;
	let current = roots[0];
	while (current) {
		ordered.push(current);
		const [child] = children.get(current.event_id) ?? [];
		current = child
			? result.rows.find((event) => event.event_id === child)
			: undefined;
	}
	expect(ordered).toHaveLength(result.rows.length);
	expect(ordered.map((event) => event.event_kind)).toEqual(expectedKinds);
}

afterEach(async () => {
	try {
		await removeIntentFixtures();
	} finally {
		const schema = schemas.pop();
		if (schema) await dropSchema(schema);
		while (schemaFiles.length) await unlink(schemaFiles.pop()!).catch(() => {});
	}
});
afterAll(async () => {
	try {
		await removeIntentFixtures();
	} finally {
		while (schemas.length) await dropSchema(schemas.pop()!);
		while (schemaFiles.length) await unlink(schemaFiles.pop()!).catch(() => {});
	}
});

describe('unit 11 destructive generator authority (SC-46…52)', {
	concurrent: false,
}, () => {
	it('SC-46: parent-accounted extension members do not gain per-member reservations', () => {
		const root = tableAddress('public', 'db', 'extension-root');
		const closure = classifyRemovalEffectsClosure({
			root: { ...root, scope: 'database', kind: 'extension', name: 'hstore' },
			effects: [
				{
					address: { ...root, kind: 'undeclarable', name: 'hstore_type' },
					extensionMember: true,
				},
			],
			isManaged: () => false,
		});
		expect(closure.kind).toBe('all-contained-or-managed');
	});

	it('OBL-AUTH8 operator acceptance: absent digest-bound acceptance names its withheld authority before DROP', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE ${quote(schema)}.victim (id integer)`);
		await adopt(tableAddress(schema, databaseId, 'victim'));
		const result = await executeDrop({
			schema,
			database: databaseId,
			name: 'victim',
		});
		expect(result).toEqual({
			outcome: 'destructive-authority-refused',
			detail: 'operator acceptance is absent',
			refusal: {
				withheldAuthority: 'destructive operator acceptance authority',
			},
		});
		await expect(
			pool.query('SELECT to_regclass($1) AS object', [`${schema}.victim`]),
		).resolves.toMatchObject({ rows: [{ object: `${schema}.victim` }] });
	});

	it.each([
		[
			'ownership',
			async (
				pool: Awaited<ReturnType<typeof getTestPool>>,
				address: LedgerAddress,
			) => {
				// Deliberately leave the live table outside the ledger.
				void pool;
				void address;
			},
			'destructive ownership authority',
		],
		[
			'catalogue identity',
			async (
				pool: Awaited<ReturnType<typeof getTestPool>>,
				address: LedgerAddress,
			) => {
				await adopt(address);
				await pool.query(
					`DROP TABLE ${quote(address.schema!)}.${quote(address.name)}; CREATE TABLE ${quote(address.schema!)}.${quote(address.name)} (id integer)`,
				);
			},
			'destructive catalogue identity authority',
		],
		[
			'ledger lineage',
			async (
				pool: Awaited<ReturnType<typeof getTestPool>>,
				address: LedgerAddress,
			) => {
				await adopt(address);
				await pool.query(
					`UPDATE ${quote(address.schema!)}.dbsp_ledger_identity SET database_oid = '0' WHERE id = true`,
				);
			},
			'destructive ledger lineage authority',
		],
	] as const)(
		'OBL-AUTH8 %s: public generated removal refuses with the withheld-authority tuple',
		async (_axis, arrange, withheldAuthority) => {
			const { schema, database: databaseId } = await fixture();
			const pool = await getTestPool();
			const name = `auth8_${randomUUID().replaceAll('-', '')}`;
			const address = tableAddress(schema, databaseId, name);
			await pool.query(
				`CREATE TABLE ${quote(schema)}.${quote(name)} (id integer)`,
			);
			await arrange(pool, address);
			await expect(
				executeDrop({
					schema,
					database: databaseId,
					name,
					accepts: ['accept'],
				}),
			).resolves.toMatchObject({
				outcome: 'destructive-authority-refused',
				refusal: { withheldAuthority },
			});
			await expect(
				pool.query('SELECT to_regclass($1) AS object', [`${schema}.${name}`]),
			).resolves.toMatchObject({ rows: [{ object: `${schema}.${name}` }] });
		},
	);

	describe('managed plans whose removal reaches more than its address', () => {
		type Fields = Record<string, unknown>;
		const table = (
			name: string,
			columns: Fields = {},
			fields: Fields = {},
		) => ({
			name,
			columns: Object.entries({ id: { type: 'integer' }, ...columns }).map(
				([column, facts]) => ({
					name: column,
					nullable: false,
					...(facts as Fields),
				}),
			),
			foreignKeys: [],
			indexes: [],
			...fields,
		});
		const byId = { partition: { strategy: 'RANGE', columns: ['id'] } };
		const source = (
			tables: readonly { name: string }[],
			enums: unknown[] = [],
			sequences?: unknown[],
		) =>
			[
				"import { ModelIRImpl, schema } from '@dbsp/core';",
				`const named = (items) => new Map(items.map((item) => [item.name, item]));`,
				`const model = new ModelIRImpl(named(${JSON.stringify(tables)}), new Map(), named(${JSON.stringify(enums)}), undefined, ${sequences && `named(${JSON.stringify(sequences)})`});`,
				'export default { ...schema({}), model };',
			].join('\n');
		const tree = [
			'CREATE TABLE $S.parent (id integer NOT NULL) PARTITION BY RANGE (id)',
			'CREATE TABLE $S.leaf PARTITION OF $S.parent FOR VALUES FROM (0) TO (5)',
			'INSERT INTO $S.parent VALUES (1)',
		];
		// A NOT NULL is a dependency of its own on PostgreSQL 18.
		const nullable = tree.map((sql) => sql.replace(' NOT NULL', ''));
		const undecidable = (detail = '') => ({
			outcome: 'destructive-authority-refused',
			detail: `containment closure is undecidable${detail}`,
			refusal: { withheldAuthority: 'destructive containment authority' },
		});

		// The schema of the run is written $S.
		const keepsPartition = (
			table: string,
			partition: string,
			reason: string,
			parent: string,
			advice: string,
			partitionSchema = '$S',
		) => ({
			outcome: 'destructive-authority-refused',
			detail: `table "$S"."${table}" cannot be removed: PostgreSQL also removes its partition "${partitionSchema}"."${partition}", which ${reason}. To keep the partition, run ALTER TABLE "$S"."${parent}" DETACH PARTITION "${partitionSchema}"."${partition}"${advice}`,
			refusal: {
				withheldAuthority: 'destructive containment authority',
				address: expect.objectContaining({
					kind: 'table',
					schema: '$S',
					name: table,
				}),
			},
		});
		const unnamed = (result: unknown, schema: string) =>
			JSON.parse(JSON.stringify(result).replaceAll(schema, '$S'));
		const notRemoved = 'this plan does not remove';
		const notRemovedFirst = 'this plan does not remove first';
		const removeToo = '; otherwise remove it from the schema too';
		const notManaged = 'dbsp does not manage';
		const dropYourself = '; otherwise drop it yourself';
		const twoLevels = [
			'CREATE TABLE $S.parent (id integer) PARTITION BY RANGE (id)',
			'CREATE TABLE $S.middle PARTITION OF $S.parent FOR VALUES FROM (0) TO (9) PARTITION BY RANGE (id)',
			'CREATE TABLE $S.leaf PARTITION OF $S.middle FOR VALUES FROM (0) TO (5)',
			'INSERT INTO $S.parent VALUES (1)',
		];

		async function run(input: {
			ddl: readonly string[];
			managed: readonly (readonly [string, string, string?])[];
			source: string;
			replace?: readonly string[];
			scope?: readonly { kind?: string; name?: string; within?: string }[];
		}) {
			const { schema, database: databaseId } = await fixture();
			const pool = await getTestPool();
			const at = (sql: string) => sql.replaceAll('$S', quote(schema));
			for (const sql of input.ddl) await pool.query(at(sql));
			for (const [kind, name, parent] of input.managed)
				await adopt({
					...tableAddress(schema, databaseId, name),
					kind,
					...(parent === undefined
						? {}
						: { parent: tableAddress(schema, databaseId, parent) }),
				} as LedgerAddress);
			const rows = async (sql: string) => (await pool.query(at(sql))).rows;
			const plans = () =>
				rows(
					`SELECT count(*)::int AS plans FROM dbsp_meta.${DBSP_TRANSITION_RUN_PLAN_TABLE}`,
				);
			const before = await plans();
			let refusal: unknown;
			const result = await executeDrop({
				schema,
				database: databaseId,
				name: '',
				...(input.scope ? { scope: input.scope } : { accepts: ['accept'] }),
				source: input.source,
				...(input.replace ? { replace: input.replace } : {}),
				onRefusal: (value) => {
					refusal = value;
				},
			}).catch((error: unknown) => error);
			return {
				result,
				refusal,
				rows,
				schema,
				persisted: JSON.stringify(await plans()) !== JSON.stringify(before),
			};
		}

		it.each([
			{
				name: 'a parent and its partition, both managed, go',
				ddl: nullable,
				managed: [
					['table', 'parent'],
					['table', 'leaf'],
				] as const,
				tables: [],
				outcome: { outcome: 'completed' },
				read: "SELECT to_regclass('$S.parent') AS parent, to_regclass('$S.leaf') AS leaf",
				left: [{ parent: null, leaf: null }],
			},
			{
				name: 'a removed table with row security goes',
				ddl: [
					'CREATE TABLE $S.secured (id integer)',
					'ALTER TABLE $S.secured ENABLE ROW LEVEL SECURITY',
				],
				managed: [['table', 'secured']] as const,
				tables: [],
				outcome: { outcome: 'completed' },
				read: "SELECT to_regclass('$S.secured') AS secured",
				left: [{ secured: null }],
			},
			{
				name: 'a parent and its partition go when the name of the parent comes first',
				ddl: nullable.map((sql) => sql.replaceAll('.parent', '.a_parent')),
				managed: [
					['table', 'a_parent'],
					['table', 'leaf'],
				] as const,
				tables: [],
				outcome: { outcome: 'completed' },
				read: "SELECT to_regclass('$S.a_parent') AS parent, to_regclass('$S.leaf') AS leaf",
				left: [{ parent: null, leaf: null }],
			},
			{
				name: 'a parent, its partition and the partition of that one, all managed, go',
				ddl: twoLevels.map((sql) =>
					sql.replaceAll('.middle', '.a_middle').replaceAll('.leaf', '.z_leaf'),
				),
				managed: [
					['table', 'parent'],
					['table', 'a_middle'],
					['table', 'z_leaf'],
				] as const,
				tables: [],
				outcome: { outcome: 'completed' },
				read: "SELECT to_regclass('$S.parent') AS parent, to_regclass('$S.a_middle') AS middle, to_regclass('$S.z_leaf') AS leaf",
				left: [{ parent: null, middle: null, leaf: null }],
			},
			{
				name: 'two tables joined by a foreign key stay',
				ddl: [
					'CREATE TABLE $S.a (id integer PRIMARY KEY)',
					'CREATE TABLE $S.b (id integer PRIMARY KEY, a integer CONSTRAINT b_a_fkey REFERENCES $S.a)',
				],
				managed: [
					['table', 'a'],
					['table', 'b'],
					['constraint', 'b_a_fkey', 'b'],
				] as const,
				tables: [],
				outcome: {
					...undecidable(),
					detail: expect.stringMatching(
						/^containment closure is undecidable: undecidable: unhandled catalogue class pg_trigger for [^;]*\bRI_ConstraintTrigger_[ac]_\d+\b[^;]*\bdestructive_generator_[0-9a-f]+\.[ab]\b[^;]*$/,
					),
				},
				read: "SELECT to_regclass('$S.a') IS NOT NULL AS a, to_regclass('$S.b') IS NOT NULL AS b",
				left: [{ a: true, b: true }],
			},
			{
				name: 'an enum used by a declared column stays',
				ddl: [
					"CREATE TYPE $S.shade AS ENUM ('red')",
					'CREATE TABLE $S.painted (id integer NOT NULL, color $S.shade NOT NULL)',
					"INSERT INTO $S.painted VALUES (1, 'red')",
				],
				managed: [
					['enum', 'shade'],
					['table', 'painted'],
					['column', 'color', 'painted'],
				] as const,
				tables: [table('painted', { color: { type: 'string' } })],
				outcome: undecidable(),
				read: "SELECT id, color::text AS color, to_regtype('$S.shade') IS NOT NULL AS shade FROM $S.painted",
				left: [{ id: 1, color: 'red', shade: true }],
			},
			{
				name: 'a column goes with its index',
				ddl: [
					'CREATE TABLE $S.kept (id integer NOT NULL, gone integer)',
					'CREATE INDEX kept_gone ON $S.kept (gone)',
					'INSERT INTO $S.kept VALUES (1, 2)',
				],
				managed: [
					['table', 'kept'],
					['column', 'gone', 'kept'],
					['index', 'kept_gone', 'kept'],
				] as const,
				tables: [table('kept')],
				outcome: { outcome: 'completed' },
				read: "SELECT (SELECT array_agg(id) FROM $S.kept) AS ids, to_regclass('$S.kept_gone') AS index, (SELECT array_agg(attname::text) FROM pg_attribute WHERE attrelid = '$S.kept'::regclass AND attnum > 0 AND NOT attisdropped) AS columns",
				left: [{ ids: [1], index: null, columns: ['id'] }],
			},
			{
				name: 'a NOT NULL column goes',
				ddl: [
					'CREATE TABLE $S.kept (id integer NOT NULL, gone integer NOT NULL)',
					'INSERT INTO $S.kept VALUES (1, 2)',
				],
				managed: [
					['table', 'kept'],
					['column', 'gone', 'kept'],
				] as const,
				tables: [table('kept')],
				outcome: { outcome: 'completed' },
				read: 'SELECT * FROM $S.kept',
				left: [{ id: 1 }],
			},
			{
				name: 'a column goes from the partitions, with the copies of what the parent has',
				ddl: [
					'CREATE TABLE $S.parent (id integer NOT NULL, gone integer NOT NULL DEFAULT 1 CONSTRAINT positive CHECK (gone > 0)) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf PARTITION OF $S.parent (gone DEFAULT 2) FOR VALUES FROM (0) TO (5)',
					'CREATE INDEX parent_gone ON $S.parent (gone)',
					'CREATE INDEX leaf_id ON $S.leaf (id)',
					'INSERT INTO $S.parent VALUES (1, 3)',
				],
				managed: [
					['table', 'parent'],
					['column', 'gone', 'parent'],
					['constraint', 'positive', 'parent'],
					['index', 'parent_gone', 'parent'],
				] as const,
				tables: [table('parent', {}, byId)],
				outcome: { outcome: 'completed' },
				read: 'SELECT * FROM $S.leaf',
				left: [{ id: 1 }],
			},
			...(
				[
					[
						'a CHECK constraint',
						'ALTER TABLE $S.leaf ADD CONSTRAINT own CHECK (gone < 9)',
						/ from "[^"]+"\."leaf", where .*: constraint own on table .*leaf; remove that object first/,
					],
					[
						'an index',
						'CREATE INDEX own ON $S.leaf (gone)',
						/ from "[^"]+"\."leaf", where .*: index .*own; remove that object first/,
					],
				] as const
			).map(([object, statement, dependent]) => ({
				name: `a column stays when a partition of a partition has ${object} of its own on it`,
				ddl: [
					'CREATE TABLE $S.parent (id integer NOT NULL, gone integer NOT NULL) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.middle PARTITION OF $S.parent FOR VALUES FROM (0) TO (5) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf (gone integer NOT NULL, id integer NOT NULL)',
					'ALTER TABLE $S.middle ATTACH PARTITION $S.leaf FOR VALUES FROM (0) TO (5)',
					statement,
					'INSERT INTO $S.parent VALUES (1, 3)',
				],
				managed: [
					['table', 'parent'],
					['column', 'gone', 'parent'],
				] as const,
				tables: [table('parent', {}, byId)],
				outcome: {
					...undecidable(),
					detail: expect.stringMatching(dependent),
				},
				read: 'SELECT id, gone FROM $S.leaf',
				left: [{ id: 1, gone: 3 }],
			})),
			{
				name: 'a column stays when a generated column of its table reads it',
				ddl: [
					'CREATE TABLE $S.kept (id integer NOT NULL, gone integer, derived integer GENERATED ALWAYS AS (gone + 1) STORED)',
					'INSERT INTO $S.kept VALUES (1, 2)',
				],
				managed: [
					['table', 'kept'],
					['column', 'gone', 'kept'],
				] as const,
				tables: [table('kept', { derived: { type: 'integer' } })],
				outcome: {
					...undecidable(),
					detail: expect.stringMatching(
						/the generated column "derived" of "[^"]+"\."kept" reads the column; change or remove that generated column first/,
					),
				},
				read: 'SELECT * FROM $S.kept',
				left: [{ id: 1, gone: 2, derived: 3 }],
			},
			{
				name: 'a column stays when it is the partition key of a partition',
				ddl: [
					'CREATE TABLE $S.parent (id integer NOT NULL, gone integer NOT NULL) PARTITION BY RANGE (id)',
					'CREATE TABLE $S.leaf PARTITION OF $S.parent FOR VALUES FROM (0) TO (5) PARTITION BY RANGE (gone)',
				],
				managed: [
					['table', 'parent'],
					['column', 'gone', 'parent'],
				] as const,
				tables: [table('parent', {}, byId)],
				outcome: {
					...undecidable(),
					detail: expect.stringMatching(
						/the column is in the partition key of "[^"]+"\."leaf", so PostgreSQL cannot remove it/,
					),
				},
				read: 'SELECT count(gone)::int AS gone FROM $S.leaf',
				left: [{ gone: 0 }],
			},
			{
				name: 'a column a view reads stays, and the refusal names the view (#1722)',
				ddl: [
					'CREATE TABLE $S.kept (id integer NOT NULL, gone integer)',
					'CREATE VIEW $S.reader AS SELECT gone FROM $S.kept',
					'INSERT INTO $S.kept VALUES (1, 2)',
				],
				managed: [
					['table', 'kept'],
					['column', 'gone', 'kept'],
				] as const,
				tables: [table('kept')],
				outcome: {
					...undecidable(),
					detail: expect.stringMatching(
						/^containment closure is undecidable: undecidable: unhandled catalogue class pg_rewrite for [^;]*\b_RETURN\b[^;]*\bdestructive_generator_[0-9a-f]+\.reader$/,
					),
				},
				read: "SELECT (SELECT array_agg(gone) FROM $S.kept) AS gone, to_regclass('$S.reader') IS NOT NULL AS reader",
				left: [{ gone: [2], reader: true }],
			},
			{
				name: 'a table a view reads stays, and the refusal names the view (#1722)',
				ddl: [
					'CREATE TABLE $S.gone (id integer NOT NULL)',
					'CREATE VIEW $S.reader AS SELECT id FROM $S.gone',
					'INSERT INTO $S.gone VALUES (1)',
				],
				managed: [['table', 'gone']] as const,
				tables: [],
				outcome: {
					...undecidable(),
					detail: expect.stringMatching(
						/^containment closure is undecidable: undecidable: unhandled catalogue class pg_rewrite for [^;]*\b_RETURN\b[^;]*\bdestructive_generator_[0-9a-f]+\.reader$/,
					),
				},
				read: "SELECT (SELECT array_agg(id) FROM $S.gone) AS ids, to_regclass('$S.reader') IS NOT NULL AS reader",
				left: [{ ids: [1], reader: true }],
			},
		])('$name', async ({ ddl, managed, tables, outcome, read, left }) => {
			const { result, rows } = await run({
				ddl,
				managed,
				source: source(tables),
			});
			expect(await rows(read)).toEqual(left);
			expect(result).toEqual(outcome);
		});

		it.each([
			{
				name: 'a removed parent keeps its declared partition',
				ddl: nullable,
				managed: [
					['table', 'parent'],
					['table', 'leaf'],
				] as const,
				tables: [table('leaf')],
				outcome: keepsPartition(
					'parent',
					'leaf',
					notRemoved,
					'parent',
					removeToo,
				),
				read: 'SELECT id FROM $S.leaf',
				left: [{ id: 1 }],
			},
			{
				name: 'a removed parent keeps a declared partition that is not managed',
				ddl: nullable,
				managed: [['table', 'parent']] as const,
				tables: [table('leaf')],
				outcome: keepsPartition(
					'parent',
					'leaf',
					notRemoved,
					'parent',
					removeToo,
				),
				read: 'SELECT id FROM $S.leaf',
				left: [{ id: 1 }],
			},
			{
				name: 'nothing goes when one partition of the plan is not managed',
				ddl: [
					'CREATE TABLE $S.kept (id integer NOT NULL)',
					'CREATE INDEX kept_idx ON $S.kept (id)',
					...nullable,
				],
				managed: [
					['table', 'kept'],
					['index', 'kept_idx', 'kept'],
					['table', 'parent'],
				] as const,
				tables: [table('kept')],
				outcome: keepsPartition(
					'parent',
					'leaf',
					notManaged,
					'parent',
					dropYourself,
				),
				read: "SELECT id, to_regclass('$S.kept_idx') IS NOT NULL AS index FROM $S.leaf",
				left: [{ id: 1, index: true }],
			},
			{
				name: 'a managed partition of a parent that is not managed stays',
				ddl: nullable,
				managed: [['table', 'leaf']] as const,
				tables: [],
				outcome: {
					outcome: 'destructive-authority-refused',
					detail:
						'table "$S"."parent" cannot be removed: dbsp does not manage it',
					refusal: {
						withheldAuthority: 'destructive ownership authority',
						address: expect.objectContaining({ kind: 'table', name: 'parent' }),
					},
				},
				read: 'SELECT id FROM $S.parent',
				left: [{ id: 1 }],
			},
			{
				name: 'a partition of a partition stays',
				ddl: twoLevels,
				managed: [
					['table', 'parent'],
					['table', 'middle'],
					['table', 'leaf'],
				] as const,
				tables: [table('leaf')],
				outcome: keepsPartition(
					'middle',
					'leaf',
					notRemoved,
					'middle',
					removeToo,
				),
				read: 'SELECT id FROM $S.leaf',
				left: [{ id: 1 }],
			},
		])('$name', async ({ ddl, managed, tables, outcome, read, left }) => {
			const { result, rows, schema } = await run({
				ddl,
				managed,
				source: source(tables),
			});
			expect(await rows(read)).toEqual(left);
			expect(unnamed(result, schema)).toEqual(outcome);
		});

		it('keeps a partition that is in another schema', async () => {
			const pool = await getTestPool();
			const suffix = randomUUID().replaceAll('-', '');
			const archive = `"archive""${suffix}"`;
			try {
				const { result, schema } = await run({
					ddl: [
						...nullable,
						`CREATE SCHEMA ${archive}`,
						`CREATE TABLE ${archive}.leaf PARTITION OF $S.parent FOR VALUES FROM (5) TO (9)`,
						'INSERT INTO $S.parent VALUES (6)',
					],
					managed: [
						['table', 'parent'],
						['table', 'leaf'],
					],
					source: source([]),
				});
				expect(
					(await pool.query(`SELECT id FROM ${archive}.leaf`)).rows,
				).toEqual([{ id: 6 }]);
				expect(unnamed(result, schema)).toEqual(
					keepsPartition(
						'parent',
						'leaf',
						notRemoved,
						'parent',
						'',
						`archive""${suffix}`,
					),
				);
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${archive} CASCADE`);
			}
		});

		it('keeps a column of a partition that a view in another schema reads', async () => {
			const pool = await getTestPool();
			const reports = `reports_${randomUUID().replaceAll('-', '')}`;
			try {
				const { result, rows } = await run({
					ddl: [
						'CREATE TABLE $S.parent (id integer NOT NULL, gone integer NOT NULL) PARTITION BY RANGE (id)',
						'CREATE TABLE $S.leaf PARTITION OF $S.parent FOR VALUES FROM (0) TO (5)',
						'INSERT INTO $S.parent VALUES (1, 3)',
						`CREATE SCHEMA ${reports}`,
						`CREATE VIEW ${reports}.seen AS SELECT gone FROM $S.leaf`,
					],
					managed: [
						['table', 'parent'],
						['column', 'gone', 'parent'],
					],
					source: source([table('parent', {}, byId)]),
				});
				expect(await rows('SELECT id, gone FROM $S.leaf')).toEqual([
					{ id: 1, gone: 3 },
				]);
				// PostgreSQL refuses this removal, which would leave the run to recover.
				expect(result).toEqual({
					...undecidable(),
					detail: expect.stringMatching(
						/ from "[^"]+"\."leaf", where .*: rule .* on view .*seen; remove that object first/,
					),
				});
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${reports} CASCADE`);
			}
		});

		it('keeps a partition that the plan replaces after its parent', async () => {
			const { result, rows, schema } = await run({
				ddl: nullable,
				managed: [
					['table', 'parent'],
					['table', 'leaf'],
				],
				source: source([table('leaf', {}, { replace: true })]),
				replace: ['leaf'],
			});
			expect(await rows('SELECT id FROM $S.parent')).toEqual([{ id: 1 }]);
			expect(unnamed(result, schema)).toEqual(
				keepsPartition('parent', 'leaf', notRemovedFirst, 'parent', ''),
			);
		});

		it('keeps a partition whose concurrent detach did not finish', async () => {
			const pool = await getTestPool();
			const { schema, database } = await fixture();
			const at = (sql: string) => sql.replaceAll('$S', quote(schema));
			for (const sql of nullable) await pool.query(at(sql));
			await adopt(tableAddress(schema, database, 'parent'));
			const reader = await pool.connect();
			const detacher = await pool.connect();
			try {
				await reader.query('BEGIN');
				await reader.query(at('SELECT id FROM $S.parent'));
				await detacher.query("SET lock_timeout = '500ms'");
				await expect(
					detacher.query(
						at('ALTER TABLE $S.parent DETACH PARTITION $S.leaf CONCURRENTLY'),
					),
				).rejects.toThrow('lock timeout');
			} finally {
				await reader.query('ROLLBACK');
				reader.release();
				await detacher.query('RESET lock_timeout');
				detacher.release();
			}
			const result = await executeDrop({
				schema,
				database,
				name: '',
				accepts: ['accept'],
				source: source([]),
			});
			expect((await pool.query(at('SELECT id FROM $S.leaf'))).rows).toEqual([
				{ id: 1 },
			]);
			expect(unnamed(result, schema)).toEqual(
				keepsPartition(
					'parent',
					'leaf',
					notManaged,
					'parent',
					` FINALIZE${dropYourself}`,
				),
			);
		});

		it.each([
			{
				leaf: 'new',
				ddl: [],
				managed: [],
				reason: notRemoved,
				advice: removeToo,
			},
			{
				leaf: 'planned',
				ddl: [
					'CREATE TABLE $S.z_leaf (id integer)',
					'INSERT INTO $S.z_leaf VALUES (1)',
				],
				managed: [['table', 'z_leaf']] as const,
				reason: notRemovedFirst,
				advice: '',
			},
		])(
			'keeps a $leaf partition that is attached while the plan runs',
			async ({ ddl, managed, reason, advice }) => {
				const pool = await getTestPool();
				const trigger = `attach_${randomUUID().replaceAll('-', '')}`;
				try {
					const { result, refusal, rows, schema } = await run({
						ddl: [
							...ddl,
							'CREATE TABLE $S.a_first (id integer)',
							nullable[0]!,
							`CREATE FUNCTION $S.attach() RETURNS event_trigger LANGUAGE plpgsql AS $f$ BEGIN
						  IF EXISTS (SELECT FROM pg_event_trigger_dropped_objects() WHERE object_name = 'a_first' AND format('%I', schema_name) = trim('$S', '"')) THEN
						    ${
									ddl.length === 0
										? 'CREATE TABLE $S.z_leaf PARTITION OF $S.parent FOR VALUES FROM (0) TO (5); INSERT INTO $S.parent VALUES (1);'
										: 'ALTER TABLE $S.parent ATTACH PARTITION $S.z_leaf FOR VALUES FROM (0) TO (5);'
								}
						  END IF; END $f$`,
							`CREATE EVENT TRIGGER ${trigger} ON sql_drop EXECUTE FUNCTION $S.attach()`,
						],
						managed: [['table', 'a_first'], ['table', 'parent'], ...managed],
						source: source([]),
					});
					expect(await rows('SELECT id FROM $S.z_leaf')).toEqual([{ id: 1 }]);
					expect(unnamed(result, schema)).toEqual({
						...keepsPartition('parent', 'z_leaf', reason, 'parent', advice),
						outcome: 'partially-applied',
						completedStepKeys: ['generator:0'],
						notStartedStepKeys: [
							'generator:1',
							...managed.map(() => 'generator:2'),
						],
					});
					expect(refusal).toMatchObject({
						address: { kind: 'table', schema, name: 'parent' },
					});
				} finally {
					await pool.query(`DROP EVENT TRIGGER IF EXISTS ${trigger}`);
				}
			},
		);

		const foreignKeyIndex = [
			'CREATE TABLE $S.parents (id integer CONSTRAINT pk_parents PRIMARY KEY)',
			'CREATE TABLE $S.children (id integer CONSTRAINT pk_children PRIMARY KEY, parent_id integer NOT NULL CONSTRAINT fk_children_parent_id REFERENCES $S.parents (id))',
			'CREATE INDEX idx_children_parent_id ON $S.children (parent_id)',
			'CREATE INDEX aaa_full ON $S.children (parent_id)',
			"COMMENT ON INDEX $S.aaa_full IS 'kept with it'",
		];
		const withForeignKey = `import { ref, schema } from '@dbsp/core';
const id = { type: 'integer', primaryKey: true };
export default schema({ parents: { id }, children: { id, parent_id: ref('parents', { nullable: false }) } });`;
		const keptWith = (column: string) => [
			`CREATE TABLE $S.kept (id integer NOT NULL, ${column})`,
			'INSERT INTO $S.kept VALUES (1, 2)',
		];
		const constrained = (name: string) =>
			`SELECT EXISTS (SELECT FROM pg_constraint WHERE conrelid = '$S.kept'::regclass AND conname = '${name}') AS kept`;
		describe.each([
			{
				object: ['table', 'gone'],
				label: 'table "$S"."gone"',
				ddl: ['CREATE TABLE $S.gone (id integer)'],
				managed: [['table', 'gone']] as const,
				source: source([]),
				read: "SELECT to_regclass('$S.gone') IS NOT NULL AS kept",
			},
			{
				object: ['column', 'gone'],
				label: 'column "gone" of table "$S"."kept"',
				ddl: keptWith('gone integer'),
				managed: [
					['table', 'kept'],
					['column', 'gone', 'kept'],
				] as const,
				source: source([table('kept')]),
				read: "SELECT EXISTS (SELECT FROM pg_attribute WHERE attrelid = '$S.kept'::regclass AND attname = 'gone') AS kept",
			},
			{
				object: ['column', 'code'],
				label: 'column "code" of table "$S"."kept"',
				change: 'the type of ',
				ddl: keptWith('code integer NOT NULL'),
				managed: [
					['table', 'kept'],
					['column', 'code', 'kept'],
				] as const,
				source: source([table('kept', { code: { type: 'text' } })]),
				read: "SELECT atttypid = 'integer'::regtype AS kept FROM pg_attribute WHERE attrelid = '$S.kept'::regclass AND attname = 'code'",
			},
			{
				object: ['index', 'kept_gone'],
				label: 'index "kept_gone" of table "$S"."kept"',
				ddl: [
					...keptWith('code integer NOT NULL'),
					'CREATE INDEX kept_gone ON $S.kept (code)',
				],
				managed: [
					['table', 'kept'],
					['index', 'kept_gone', 'kept'],
				] as const,
				source: source([table('kept', { code: { type: 'integer' } })]),
				read: "SELECT to_regclass('$S.kept_gone') IS NOT NULL AS kept",
			},
			{
				object: ['index', 'aaa_full'],
				label: 'index "aaa_full" of table "$S"."children"',
				outcome: 'execution-failed',
				elsewhere: 'parents',
				change: 'on a foreign key, ',
				ddl: foreignKeyIndex,
				managed: [
					['table', 'children'],
					['index', 'aaa_full', 'children'],
				] as const,
				source: withForeignKey,
				read: "SELECT to_regclass('$S.aaa_full') IS NOT NULL AND obj_description(to_regclass('$S.aaa_full')) = 'kept with it' AS kept",
			},
			{
				object: ['constraint', 'kept_code_check'],
				label: 'constraint "kept_code_check" of table "$S"."kept"',
				ddl: keptWith(
					'code integer NOT NULL CONSTRAINT kept_code_check CHECK (code > 0)',
				),
				managed: [
					['table', 'kept'],
					['constraint', 'kept_code_check', 'kept'],
				] as const,
				source: source([table('kept', { code: { type: 'integer' } })]),
				read: constrained('kept_code_check'),
			},
			{
				object: ['constraint', 'kept_code_key'],
				label: 'constraint "kept_code_key" of table "$S"."kept"',
				ddl: keptWith('code integer NOT NULL CONSTRAINT kept_code_key UNIQUE'),
				managed: [
					['table', 'kept'],
					['constraint', 'kept_code_key', 'kept'],
				] as const,
				source: source([table('kept', { code: { type: 'integer' } })]),
				read: constrained('kept_code_key'),
			},
			{
				object: ['constraint', 'kept_pkey'],
				label: 'constraint "kept_pkey" of table "$S"."kept"',
				ddl: keptWith('code integer NOT NULL, PRIMARY KEY (id)'),
				managed: [
					['table', 'kept'],
					['constraint', 'kept_pkey', 'kept'],
				] as const,
				source: source([table('kept', { code: { type: 'integer' } })]),
				read: constrained('kept_pkey'),
			},
			{
				object: ['enum', 'tone'],
				label: 'enum "$S"."tone"',
				ddl: ["CREATE TYPE $S.tone AS ENUM ('low')"],
				managed: [['enum', 'tone']] as const,
				source: source([]),
				read: "SELECT to_regtype('$S.tone') IS NOT NULL AS kept",
			},
			{
				object: ['sequence', 'numbers'],
				label: 'sequence "$S"."numbers"',
				ddl: ['CREATE SEQUENCE $S.numbers'],
				managed: [['sequence', 'numbers']] as const,
				source: source([], [], []),
				read: "SELECT to_regclass('$S.numbers') IS NOT NULL AS kept",
			},
		])(
			'the acceptance and $change$object (#2163)',
			({
				object,
				label,
				outcome = 'destructive-authority-refused',
				elsewhere = 'another',
				ddl,
				managed,
				source,
				read,
			}) => {
				const [kind, name] = object as [string, string];
				it('keeps it when the scope names another object', async () => {
					const { result, rows, schema } = await run({
						ddl,
						managed,
						source,
						scope: [
							{ kind, name: 'another' },
							{ kind: 'view', name },
						],
					});
					expect(await rows(read)).toEqual([{ kept: true }]);
					expect(unnamed(result, schema)).toMatchObject({
						outcome,
						detail: `operator acceptance does not cover ${label}: its scope is [{"kind":"${kind}","name":"another","schema":"$S"},{"kind":"view","name":"${name}","schema":"$S"}]`,
					});
				});

				it.each([
					{ covered: 'names it', scope: [{ name: 'another' }, { kind, name }] },
					{ covered: 'is empty', scope: [] },
				])('changes it when the scope $covered', async ({ scope }) => {
					const { result, rows } = await run({ ddl, managed, source, scope });
					expect(result).toEqual({ outcome: 'completed' });
					expect(await rows(read)).toEqual([{ kept: false }]);
				});

				const parent = managed.find((entry) => entry[1] === name)?.[2];
				if (parent === undefined) return;
				it('keeps it when the scope is within another table', async () => {
					const { result, rows, schema } = await run({
						ddl,
						managed,
						source,
						scope: [{ kind, within: elsewhere }],
					});
					expect(await rows(read)).toEqual([{ kept: true }]);
					expect(unnamed(result, schema)).toMatchObject({
						outcome,
						detail: `operator acceptance does not cover ${label}: its scope is [{"kind":"${kind}","schema":"$S","within":{"database":${JSON.stringify(await database())},"engine":"postgresql","kind":"table","name":"${elsewhere}","schema":"$S"}}]`,
					});
				});

				it('changes it when the scope is within its table', async () => {
					const { result, rows } = await run({
						ddl,
						managed,
						source,
						scope: [{ within: parent }],
					});
					expect(result).toEqual({ outcome: 'completed' });
					expect(await rows(read)).toEqual([{ kept: false }]);
				});
			},
		);

		it('keeps the second of two indexes when the scope names the first (#2163)', async () => {
			const { result, rows, schema } = await run({
				ddl: [
					...foreignKeyIndex,
					'CREATE INDEX aab_full ON $S.children (parent_id)',
				],
				managed: [
					['table', 'children'],
					['index', 'aaa_full', 'children'],
					['index', 'aab_full', 'children'],
				],
				source: withForeignKey,
				scope: [{ kind: 'index', name: 'aaa_full' }],
			});
			expect(unnamed(result, schema)).toEqual({
				outcome: 'partially-applied',
				detail:
					'operator acceptance does not cover index "aab_full" of table "$S"."children": its scope is [{"kind":"index","name":"aaa_full","schema":"$S"}]',
				completedStepKeys: ['generator:0'],
				notStartedStepKeys: ['generator:1'],
			});
			expect(
				await rows(
					"SELECT to_regclass('$S.aaa_full') IS NOT NULL AS first, to_regclass('$S.aab_full') IS NOT NULL AS second",
				),
			).toEqual([{ first: false, second: true }]);
		});

		it('names the steps done before a removal is refused, and the next plan holds the rest (#2144)', async () => {
			const pool = await getTestPool();
			const reason = expect.stringMatching(
				/^containment closure is undecidable: undecidable: unhandled catalogue class pg_rewrite for [^;]*\b_RETURN\b[^;]*\breports_[0-9a-f]+\.seen$/,
			);
			const reports = `reports_${randomUUID().replaceAll('-', '')}`;
			try {
				const { result, refusal, rows, schema } = await run({
					ddl: [
						'CREATE TABLE $S.items (id integer NOT NULL, gone integer)',
						'CREATE TABLE $S.old_items (id integer)',
						'CREATE TABLE $S.older_items (id integer)',
						`CREATE SCHEMA ${reports}`,
						`CREATE VIEW ${reports}.seen AS SELECT gone FROM $S.items`,
					],
					managed: [
						['table', 'items'],
						['column', 'gone', 'items'],
						['table', 'old_items'],
						['table', 'older_items'],
					],
					source: source([table('items')]),
				});
				expect(unnamed(result, schema)).toEqual({
					outcome: 'partially-applied',
					detail: reason,
					completedStepKeys: ['generator:0', 'generator:1'],
					notStartedStepKeys: ['generator:2'],
					refusal: { withheldAuthority: 'destructive containment authority' },
				});
				expect(
					await rows(
						`SELECT to_regclass('$S.old_items') AS old, to_regclass('$S.older_items') AS older, count(gone)::int AS seen FROM ${reports}.seen`,
					),
				).toEqual([{ old: null, older: null, seen: 0 }]);
				expect(unnamed(refusal, schema)).toMatchObject({
					address: {
						kind: 'column',
						schema: '$S',
						name: 'gone',
						parent: { kind: 'table', schema: '$S', name: 'items' },
					},
					refusal: {
						withheldAuthority: 'destructive containment authority',
					},
				});
				const again = await executeDrop({
					schema,
					database: await database(),
					name: '',
					accepts: ['accept'],
					source: source([table('items')]),
				});
				expect(again).toEqual({
					outcome: 'destructive-authority-refused',
					detail: reason,
					refusal: { withheldAuthority: 'destructive containment authority' },
				});
			} finally {
				await pool.query(`DROP SCHEMA IF EXISTS ${reports} CASCADE`);
			}
		});

		it('names the table outside the acceptance, and starts nothing after it (#2144)', async () => {
			const { result, refusal, rows, schema } = await run({
				ddl: [
					'CREATE TABLE $S.a_first (id integer)',
					'CREATE TABLE $S.b_second (id integer)',
					'CREATE TABLE $S.c_third (id integer)',
				],
				managed: [
					['table', 'a_first'],
					['table', 'b_second'],
					['table', 'c_third'],
				],
				source: source([]),
				scope: [
					{ kind: 'table', name: 'a_first' },
					{ kind: 'table', name: 'c_third' },
				],
			});
			expect(result).toEqual({
				outcome: 'partially-applied',
				detail: `operator acceptance does not cover table "${schema}"."b_second": its scope is [{"kind":"table","name":"a_first","schema":"${schema}"},{"kind":"table","name":"c_third","schema":"${schema}"}]`,
				completedStepKeys: ['generator:0'],
				notStartedStepKeys: ['generator:1', 'generator:2'],
				refusal: {
					withheldAuthority: 'destructive operator acceptance authority',
				},
			});
			expect(refusal).toMatchObject({
				address: { kind: 'table', schema, name: 'b_second' },
				refusal: {
					withheldAuthority: 'destructive operator acceptance authority',
				},
			});
			expect(
				await rows(
					"SELECT to_regclass('$S.a_first') IS NULL AS a, to_regclass('$S.b_second') IS NULL AS b, to_regclass('$S.c_third') IS NULL AS c",
				),
			).toEqual([{ a: true, b: false, c: false }]);
		});

		it('says that nothing was applied when the steps before the refusal had nothing to do (#2144)', async () => {
			const { result, refusal, rows, schema } = await run({
				ddl: [
					'CREATE TABLE $S.items (id integer NOT NULL)',
					'CREATE TABLE $S.old_items (id integer)',
				],
				managed: [
					['table', 'items'],
					['table', 'old_items'],
				],
				source: source([table('items', {}, { adopt: true })]),
				scope: [{ kind: 'table', name: 'another' }],
			});
			expect(result).toEqual({
				outcome: 'destructive-authority-refused',
				detail: `operator acceptance does not cover table "${schema}"."old_items": its scope is [{"kind":"table","name":"another","schema":"${schema}"}]`,
				refusedStepKey: 'generator:0',
				refusal: {
					withheldAuthority: 'destructive operator acceptance authority',
				},
			});
			expect(refusal).toMatchObject({
				address: { kind: 'table', schema, name: 'old_items' },
			});
			expect(
				await rows("SELECT to_regclass('$S.old_items') IS NOT NULL AS kept"),
			).toEqual([{ kept: true }]);
		});

		it.each([
			{ format: 'text', first: 'removed', exitCode: 11 },
			{ format: 'json', first: 'removed', exitCode: 11 },
			{ format: 'text', first: 'already adopted', exitCode: 59 },
			{ format: 'json', first: 'already adopted', exitCode: 59 },
		])(
			'prints a removal refused after a table $first and exits with $exitCode, as $format (#2144)',
			async ({ format, first, exitCode }) => {
				const partial = first === 'removed';
				const outcome = partial
					? 'partially-applied'
					: 'destructive-authority-refused';
				const { schema, database: databaseId } = await fixture();
				const pool = await getTestPool();
				for (const name of ['a_first', 'b_second']) {
					await pool.query(
						`CREATE TABLE ${quote(schema)}.${name} (id integer NOT NULL)`,
					);
					await adopt(tableAddress(schema, databaseId, name));
				}
				const file = `${process.cwd()}/.unit11-${randomUUID()}.mjs`;
				const policy = `${file}.json`;
				schemaFiles.push(file, policy);
				await writeFile(
					file,
					source(partial ? [] : [table('a_first', {}, { adopt: true })]),
				);
				const apply = (...args: string[]) =>
					executeCli(process.cwd(), [
						'apply',
						'--db',
						process.env.DATABASE_URL!,
						'--schema-file',
						file,
						'--schema',
						schema,
						'--format',
						format,
						...args,
					]);
				// Without a terminal, the first call shows the plan and applies nothing.
				const planned = apply();
				const planDigest = /[0-9a-f]{64}/.exec(planned.stdout)?.[0];
				await writeFile(
					policy,
					JSON.stringify([
						{
							class: `destructive-plan-accepted:${planDigest}`,
							withinScope: [{ kind: 'table', schema, name: 'a_first' }],
						},
					]),
				);
				const applied = apply('--yes', '--accept-policy', policy);
				expect(applied.stderr).toBe('');
				expect(applied.status).toBe(exitCode);
				const detail = `operator acceptance does not cover table "${schema}"."b_second": its scope is [{"kind":"table","name":"a_first","schema":"${schema}"}]`;
				const refusal = {
					cause: 'removal containment cannot be proven',
					state: 'managed',
					withheldAuthority: 'destructive operator acceptance authority',
					resolvingCommand: 'dbsp apply',
				};
				const address = tableAddress(schema, databaseId, 'b_second');
				if (format === 'json') {
					const document = JSON.parse(applied.stdout);
					expect(document).toMatchObject({
						outcome,
						exitCode,
						apply: {
							outcome,
							result: {
								outcome,
								detail,
								...(partial
									? {
											completedStepKeys: ['generator:0'],
											notStartedStepKeys: ['generator:1'],
										}
									: { refusedStepKey: 'generator:0' }),
								refusal: { withheldAuthority: refusal.withheldAuthority },
							},
							refusal: { address, refusal: { code: 'ERR-04', ...refusal } },
						},
					});
					return;
				}
				const printed = applied.stdout.slice(
					applied.stdout.indexOf(`${outcome}: `),
				);
				const lines = printed.trimEnd().split('\n');
				const printedAddress = lines.find((line) =>
					line.startsWith('address: '),
				);
				expect(JSON.parse(printedAddress!.slice('address: '.length))).toEqual(
					address,
				);
				expect(lines).toEqual([
					expect.stringMatching(new RegExp(`^${outcome}: dbsp-generator-`)),
					...(partial
						? ['completed: generator:0', 'not started: generator:1']
						: []),
					`refusal: ${refusal.cause}`,
					printedAddress,
					`state: ${refusal.state}`,
					`withheld authority: ${refusal.withheldAuthority}`,
					`resolving command: ${refusal.resolvingCommand}`,
					`detail: ${detail}`,
				]);
			},
		);

		const unknown = 'ownership is unknown; catalogue identity is differs';
		const cannot = (object: string, verb: string, reasons = unknown) =>
			`${object} cannot be ${verb}: dbsp cannot show that it manages it (${reasons}). Write and review a migration for it by hand`;
		const employees = 'of table "$S"."employees"';
		const kept = [
			{ attname: 'id', type: 'integer', unique: 'employees_code_key' },
			{ attname: 'code', type: 'integer', unique: 'employees_code_key' },
		];
		it.each([
			{
				change: 'the UNIQUE constraint of a column',
				tables: [
					table('employees', { code: { type: 'integer', nullable: true } }),
				],
				detail: cannot(
					`constraint "employees_code_key" ${employees}`,
					'removed',
				),
				address: {
					kind: 'constraint',
					name: 'employees_code_key',
					parent: expect.objectContaining({
						kind: 'table',
						schema: '$S',
						name: 'employees',
					}),
				},
				left: kept,
				// A managed table the plan removes first: the refusal still names
				// the constraint, not the plan's first address.
				before: 'a_first',
			},
			{
				change: 'the type of a column',
				tables: [
					table('employees', { code: { type: 'bigint', nullable: true } }),
				],
				detail: cannot(`column "code" ${employees}`, 'changed'),
				address: {
					kind: 'column',
					name: 'code',
					parent: expect.objectContaining({
						kind: 'table',
						schema: '$S',
						name: 'employees',
					}),
				},
				left: kept,
			},
			{
				change: 'a column',
				tables: [table('employees')],
				detail: cannot(
					`column "code" ${employees}`,
					'removed',
					`${unknown}; containment closure is undecidable`,
				),
				address: {
					kind: 'column',
					name: 'code',
					parent: expect.objectContaining({
						kind: 'table',
						schema: '$S',
						name: 'employees',
					}),
				},
				left: kept,
			},
			{
				change: 'a table',
				tables: [],
				detail: cannot('table "$S"."employees"', 'removed'),
				address: { kind: 'table', name: 'employees' },
				left: kept,
			},
		])(
			'names $change that has no record of its own, and leaves it (#1919)',
			async ({ tables, detail, address, left, before }) => {
				const { result, refusal, rows, schema } = await run({
					ddl: [
						'CREATE TABLE $S.employees (id integer NOT NULL, code integer UNIQUE)',
						...(before === undefined
							? []
							: [`CREATE TABLE $S.${before} (id integer)`]),
					],
					// Only the table is recorded, as when dbsp's CREATE TABLE wrote it;
					// the last case records nothing.
					managed: [
						...(tables.length === 0 ? [] : [['table', 'employees'] as const]),
						...(before === undefined ? [] : [['table', before] as const]),
					],
					source: source(tables),
				});
				expect(unnamed(result, schema)).toEqual({
					...(before === undefined
						? { outcome: 'destructive-authority-refused' }
						: {
								outcome: 'partially-applied',
								completedStepKeys: ['generator:0'],
								notStartedStepKeys: ['generator:1'],
							}),
					detail,
					refusal: {
						withheldAuthority: 'destructive ownership authority',
						address: expect.objectContaining({ ...address, schema: '$S' }),
					},
				});
				expect(unnamed(refusal, schema)).toMatchObject({
					address: { ...address, schema: '$S' },
				});
				expect(
					await rows(
						"SELECT attname, format_type(atttypid, atttypmod) AS type, (SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = attrelid AND contype = 'u') AS unique FROM pg_catalog.pg_attribute WHERE attrelid = '$S.employees'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
					),
				).toEqual(left);
			},
		);

		it('removes an unused enum before a sequence takes its name', async () => {
			const { result, rows } = await run({
				ddl: ["CREATE TYPE $S.tone AS ENUM ('low')"],
				managed: [['enum', 'tone']],
				source: source([], [], [{ name: 'tone' }]),
			});
			expect(
				await rows(
					"SELECT to_regtype('$S.tone') AS type, to_regclass('$S.tone') IS NOT NULL AS sequence",
				),
			).toEqual([{ type: null, sequence: true }]);
			expect(result).toEqual({ outcome: 'completed' });
		});

		it('leaves an undeclared partition of a declared parent, without a plan (#1800)', async () => {
			const clean = await run({
				ddl: tree.slice(0, 1),
				managed: [['table', 'parent']],
				source: source([table('parent', {}, byId)]),
			});
			const { result, rows, persisted } = await run({
				ddl: tree,
				managed: [
					['table', 'parent'],
					['table', 'leaf'],
				],
				source: source([table('parent', {}, byId)]),
			});
			expect(await rows('SELECT id FROM $S.parent')).toEqual([{ id: 1 }]);
			expect((clean.result as Error).cause).toMatchObject({
				outcome: 'not-executable',
				runId: null,
				planDigest: null,
				plan: {
					compareKind: 'no-drift',
					proveKind: 'no-drift',
					persisted: false,
					assessment: { decision: 'inapplicable', reasons: [] },
				},
			});
			expect((result as Error).cause).toEqual((clean.result as Error).cause);
			expect(persisted).toBe(false);
		});

		it.each([
			{
				name: 'a changed partition configuration (#1653)',
				ddl: tree,
				managed: [['table', 'parent']] as const,
				source: source([table('parent')]),
				read: 'SELECT id FROM $S.parent',
				left: [{ id: 1 }],
				details:
					'generator planning refuses Cannot change the partitioning of "parent" from RANGE (id) to none: PostgreSQL cannot do it in place, and the rows would have to be copied to a new table',
			},
			{
				name: 'removed enum values (#1655)',
				ddl: [
					"CREATE TYPE $S.shade AS ENUM ('red', 'blue')",
					'CREATE TABLE $S.painted (id integer NOT NULL, color $S.shade NOT NULL)',
					"INSERT INTO $S.painted VALUES (1, 'red')",
				],
				managed: [['enum', 'shade']] as const,
				source: source(
					[
						table('painted', {
							color: { type: 'string', originalDbType: 'shade' },
						}),
					],
					[{ name: 'shade', values: ['red'] }],
				),
				read: 'SELECT id, color::text AS color FROM $S.painted',
				left: [{ id: 1, color: 'red' }],
				details: `generator planning refuses Cannot remove 'blue' from enum "shade": PostgreSQL has no statement for it, and the columns that use the type would have to be converted to a new one`,
			},
		])(
			'refuses $name with its reason and persists no plan',
			async ({ ddl, managed, source: module, read, left, details }) => {
				const { result, rows, persisted } = await run({
					ddl,
					managed,
					source: module,
				});
				expect(await rows(read)).toEqual(left);
				expect(result).toBeInstanceOf(Error);
				expect((result as Error).message).toBe(details);
				expect(persisted).toBe(false);
			},
		);

		it.each([
			{
				directive: 'adopt',
				managed: [],
				outcome: {
					outcome: 'adoption-refused',
					detail: 'declared adoption for parent refuses live shape mismatch',
					refusal: {
						address: expect.objectContaining({ kind: 'table', name: 'parent' }),
					},
				},
				steps: [
					{
						step: 'generator:0',
						claim: 'intent',
						lifecycle: 'adoption-refused',
						digest: false,
						attempts: 1,
					},
				],
			},
			{
				directive: 'replace',
				managed: [['table', 'parent']] as const,
				outcome: {
					outcome: 'destructive-authority-refused',
					detail:
						'replacement requires a named --replace selector from the reviewed plan',
					refusal: {
						withheldAuthority: 'destructive declaration authority',
						address: expect.objectContaining({ kind: 'table', name: 'parent' }),
						state: 'managed',
					},
				},
				steps: [
					{
						step: 'generator:0:replacement-retire',
						claim: 'retire-intent',
						lifecycle: null,
						digest: false,
						attempts: 1,
					},
					{
						step: 'generator:0:replacement-create',
						claim: 'intent',
						lifecycle: null,
						digest: true,
						attempts: 1,
					},
				],
			},
		])(
			'lets $directive decide for a table whose partition configuration differs',
			async ({ directive, managed, outcome, steps }) => {
				const { result, rows, persisted, schema } = await run({
					ddl: tree.slice(0, 1),
					managed,
					source: source([table('parent', {}, { [directive]: true })]),
				});
				expect(result).toEqual(outcome);
				expect(persisted).toBe(true);
				// The persisted plan records what the directive decided.
				expect(
					await rows(
						`SELECT step->>'stepKey' AS step, step->>'claimKind' AS claim, step->'lifecycle'->>'kind' AS lifecycle, step ? 'creationDigest' AS digest, (SELECT count(*)::int FROM dbsp_meta.${DBSP_TRANSITION_JOURNAL_TABLE} j WHERE j.run_id = p.run_id) AS attempts FROM dbsp_meta.${DBSP_TRANSITION_RUN_PLAN_TABLE} p, jsonb_array_elements(p.plan->'steps') step WHERE step->'address'->>'schema' = '${schema}' ORDER BY (step->>'order')::int, 1`,
					),
				).toEqual(steps);
				expect(
					await rows(
						"SELECT relkind::text AS kind FROM pg_class WHERE oid = '$S.parent'::regclass",
					),
				).toEqual([{ kind: 'p' }]);
			},
		);
	});

	it('SC-48: an unmanaged escaping dependent refuses the whole removal before its statement', () => {
		const root = tableAddress('public', 'db', 'orders');
		const closure = classifyRemovalEffectsClosure({
			root,
			effects: [{ address: { ...root, name: 'external_events' } }],
			isManaged: () => false,
		});
		expect(closure.kind).toBe('reaches-unmanaged');
	});

	it('SC-49: a lossy generated type mutation has no authority without the digest-bound accept', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await pool.query(`CREATE TABLE ${quote(schema)}.narrow (value integer)`);
		await pool.query(`INSERT INTO ${quote(schema)}.narrow VALUES (99999)`);
		const address = tableAddress(schema, databaseId, 'narrow');
		const column = {
			...address,
			kind: 'column' as const,
			name: 'value',
			parent: address,
		};
		await adopt(column);
		const plan = generatorPlan(
			{
				kind: 'alter_column_type',
				table: 'narrow',
				column: 'value',
				classification: 'data-destructive',
				details: 'integer to smallint',
				statements: [
					`ALTER TABLE ${quote(schema)}.narrow ALTER COLUMN value TYPE smallint`,
				],
			},
			databaseId,
			schema,
		);
		const result = await applyPersistedGenerator({
			plan,
			database: databaseId,
			schema,
		});
		expect(result).toMatchObject({
			outcome: 'destructive-authority-refused',
			detail: 'operator acceptance is absent',
			refusal: {
				withheldAuthority: 'destructive operator acceptance authority',
			},
		});
	});

	it('SC-50: an unrecognised generated mutation is destructive by default', () => {
		expect(classifyGeneratedMutation('future_unclassified_mutation')).toBe(
			'data-destructive',
		);
	});

	it('SC-51: one DROP TABLE claim records root absence after catalogue absence', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${quote(schema)}.managed_parent (id serial PRIMARY KEY, obsolete text, payload text); CREATE INDEX managed_parent_payload_idx ON ${quote(schema)}.managed_parent (payload)`,
		);
		const parent = tableAddress(schema, databaseId, 'managed_parent');
		const child = {
			...parent,
			kind: 'column' as const,
			name: 'obsolete',
			parent,
		};
		const identifier = { ...child, name: 'id' };
		await adopt(parent);
		await adopt(identifier);
		await adopt(child);
		const result = await executeDrop({
			schema,
			database: databaseId,
			name: 'managed_parent',
			accepts: ['accept'],
		});
		expect(result).toEqual({ outcome: 'completed' });
		await expect(
			pool.query(
				`SELECT event_kind FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'managed_parent' ORDER BY recorded_at DESC LIMIT 1`,
			),
		).resolves.toMatchObject({ rows: [{ event_kind: 'absent' }] });
		const rootChain = await pool.query<{
			event_id: string;
			event_kind: string;
			predecessor: string | null;
		}>(
			`SELECT event_id, event_kind, predecessor FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'managed_parent' ORDER BY recorded_at`,
		);
		const lifecycle = rootChain.rows.slice(-3);
		expect(lifecycle.map((event) => event.event_kind)).toEqual([
			'retire-intent',
			'executing',
			'absent',
		]);
		expect(lifecycle[1]?.predecessor).toBe(lifecycle[0]?.event_id);
		expect(lifecycle[2]?.predecessor).toBe(lifecycle[1]?.event_id);
		await expectSingleChildChain(pool, schema, 'managed_parent', [
			'adopt-intent',
			'adopt',
			'retire-intent',
			'executing',
			'absent',
		]);
		await expect(
			pool.query(
				`SELECT count(*)::int AS count FROM ${quote(schema)}.dbsp_ledger_reservation WHERE root_claim_id = $1`,
				[lifecycle[0]?.event_id],
			),
		).resolves.toMatchObject({ rows: [{ count: 0 }] });
		await expect(
			pool.query(
				`SELECT event_kind FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'obsolete' ORDER BY recorded_at DESC LIMIT 1`,
			),
		).resolves.toMatchObject({ rows: [{ event_kind: 'absent' }] });
		await expect(
			pool.query(
				`SELECT event_kind FROM ${quote(schema)}.dbsp_ledger_event WHERE address_name = 'id' ORDER BY recorded_at DESC LIMIT 1`,
			),
		).resolves.toMatchObject({ rows: [{ event_kind: 'absent' }] });
	});

	describe('P01 protected lookup removal', () => {
		it('R3 leaves the approved old lookup intact if the CLI cannot create its replacement', async () => {
			const { schema, database: databaseId } = await fixture();
			const pool = await getTestPool();
			const namespace = quote(schema);
			const lookup = 'idx_children_parent_id';
			const replacement = 'idx_children_parent_id_fk';
			await pool.query(`
				CREATE TABLE ${namespace}.parents (id integer CONSTRAINT pk_parents PRIMARY KEY);
				CREATE TABLE ${namespace}.children (id integer CONSTRAINT pk_children PRIMARY KEY,
					parent_id integer NOT NULL CONSTRAINT fk_children_parent_id REFERENCES ${namespace}.parents(id));
				CREATE INDEX ${lookup} ON ${namespace}.children(parent_id) WHERE parent_id > 0;
			`);
			const parent = tableAddress(schema, databaseId, 'children');
			const address = {
				...parent,
				kind: 'index' as const,
				name: lookup,
				parent,
			};
			await adopt(parent);
			await adopt(address);
			const read = () =>
				pool.query('SELECT to_regclass($1)::oid::text AS oid', [
					`${namespace}.${lookup}`,
				]);
			const oid = (await read()).rows[0]!.oid;
			expect(oid).toEqual(expect.any(String));
			const observation = (
				await pool.query(
					`SELECT i.indexrelid::text AS oid, i.indrelid::text AS "tableOid",
				        pg_get_indexdef(i.indexrelid) AS definition, t.spcname AS tablespace
				 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
				 JOIN pg_database d ON d.datname = current_database()
				 JOIN pg_tablespace t ON t.oid = COALESCE(NULLIF(c.reltablespace, 0), d.dattablespace)
				 WHERE i.indexrelid = $1::regclass`,
					[`${namespace}.${lookup}`],
				)
			).rows[0]!;
			const path = `${process.cwd()}/.unit11-${randomUUID()}.mjs`;
			schemaFiles.push(path);
			await writeFile(
				path,
				`
				import { ref, schema } from '@dbsp/core';
				const id = { type: 'integer', primaryKey: true };
				export default schema({ parents: { id }, children: { id, parent_id: ref('parents', { nullable: false }) } });
			`,
			);
			const applied = await runNoArgumentApply(
				{ db: process.env.DATABASE_URL!, schemaFile: path, schema, yes: true },
				async () => true,
				async (runId, options) => {
					await pool.query(
						`CREATE TABLE ${namespace}.${replacement} (marker integer)`,
					);
					return runApply(
						runId,
						{
							...options,
							accept: [`destructive-plan-accepted:${options.planDigest}`],
						},
						pool,
					);
				},
			);
			const plan = applied.plan.plan as GeneratorDurablePlan;
			expect(plan.generator.changes.map(({ kind }) => kind)).toEqual([
				'create_index',
				'drop_index',
			]);
			expect(applied.plan.sql?.split('\n')).toContain(
				`-- Before dropping ${namespace}.${quote(lookup)}, verify the reviewed index observation ${JSON.stringify(observation)} and that its dependencies still permit removal.`,
			);
			expect(applied.outcome).toBe('execution-failed');
			await expect(read()).resolves.toMatchObject({ rows: [{ oid }] });
			await expect(
				readPgLedgerAddressChain(pool, { scope: 'schema', schema }, address),
			).resolves.toMatchObject({ terminalMember: { eventKind: 'adopt' } });
		});

		it.each([false, true])(
			'A15 verifies same-OID definition under lock (changed: %s)',
			async (changed) => {
				const { schema, database: databaseId } = await fixture();
				const pool = await getTestPool();
				const qualified = (name: string) => `${quote(schema)}.${quote(name)}`;
				await pool.query(`
				CREATE TABLE ${qualified('parents')} (id integer CONSTRAINT pk_parents PRIMARY KEY);
				CREATE TABLE ${qualified('children')} (id integer CONSTRAINT pk_children PRIMARY KEY,
					parent_id integer NOT NULL CONSTRAINT fk_children_parent_id REFERENCES ${qualified('parents')}(id));
				CREATE INDEX idx_children_parent_id ON ${qualified('children')}(parent_id);
				CREATE INDEX aaa_full ON ${qualified('children')}(parent_id);
			`);
				const parent = tableAddress(schema, databaseId, 'children');
				await adopt(parent);
				await adopt({ ...parent, kind: 'index', name: 'aaa_full', parent });
				const read = async () =>
					(
						await pool.query(
							'SELECT to_regclass($1)::oid::text AS surplus, to_regclass($2)::oid::text AS automatic',
							[qualified('aaa_full'), qualified('idx_children_parent_id')],
						)
					).rows[0];
				const before = await read();
				const path = `${process.cwd()}/.unit11-${randomUUID()}.mjs`;
				schemaFiles.push(path);
				await writeFile(
					path,
					`
				import { ref, schema } from '@dbsp/core';
				const id = { type: 'integer', primaryKey: true };
				export default schema({ parents: { id }, children: { id, parent_id: ref('parents', { nullable: false }) } });
			`,
				);
				let contenderBlocked = false;
				if (!changed) {
					afterIndexRemovalRecheck = async () => {
						const contender = await pool.connect();
						try {
							await contender.query("BEGIN; SET LOCAL lock_timeout = '100ms'");
							await expect(
								contender.query(
									`ALTER INDEX ${qualified('aaa_full')} SET (fillfactor = 70)`,
								),
							).rejects.toMatchObject({ code: '55P03' });
							await contender.query(
								"ROLLBACK; BEGIN; SET LOCAL lock_timeout = '100ms'",
							);
							await expect(
								contender.query(
									`ALTER TABLE ${qualified('children')} ADD COLUMN concurrent integer`,
								),
							).rejects.toMatchObject({ code: '55P03' });
							contenderBlocked = true;
						} finally {
							await contender.query('ROLLBACK');
							contender.release();
						}
					};
				}
				let outcome: Awaited<ReturnType<typeof runNoArgumentApply>>;
				let appliedRunId: string | undefined;
				try {
					outcome = await runNoArgumentApply(
						{
							db: process.env.DATABASE_URL!,
							schemaFile: path,
							schema,
							yes: true,
						},
						async () => true,
						async (runId, options) => {
							appliedRunId = runId;
							if (changed) {
								await pool.query(
									`ALTER INDEX ${qualified('aaa_full')} SET (fillfactor = 70)`,
								);
								expect(await read()).toEqual(before);
							}
							return runApply(
								runId,
								{
									...options,
									accept: [`destructive-plan-accepted:${options.planDigest}`],
								},
								pool,
							);
						},
					);
				} finally {
					afterIndexRemovalRecheck = undefined;
				}
				if (changed) {
					expect(outcome).toMatchObject({
						outcome: 'execution-failed',
						result: {
							result: {
								detail: expect.stringContaining('reviewed index definition'),
							},
						},
					});
					expect(await read()).toEqual(before);
				} else {
					expect(outcome.outcome).toBe('completed');
					const attempt = await pool.query<{
						seq: string;
						step_id: string;
						operation_ref: string;
						execution_id: string;
					}>(
						`SELECT seq, step_id, operation_ref, record ->> 'executionId' AS execution_id
						 FROM dbsp_meta.${DBSP_TRANSITION_JOURNAL_TABLE}
						 WHERE run_id = $1 AND event = 'intent'`,
						[appliedRunId],
					);
					expect(attempt.rows).toEqual([
						{
							seq: '1',
							step_id: `dbsp.generator.attempt:${attempt.rows[0]?.execution_id}`,
							operation_ref: 'dbsp.generator.attempt',
							execution_id: expect.stringMatching(
								/^dbsp\.generator\.execution\./,
							),
						},
					]);
					expect(contenderBlocked).toBe(true);
					expect(await read()).toEqual({
						automatic: before.automatic,
						surplus: null,
					});
					await expect(
						readPgLedgerAddressChain(
							pool,
							{ scope: 'schema', schema },
							{ ...parent, kind: 'index', name: 'aaa_full', parent },
						),
					).resolves.toMatchObject({
						terminalMember: {
							eventKind: 'absent',
							executionId: attempt.rows[0]?.execution_id,
						},
					});
				}
			},
		);
	});

	it('OBL-RUN6: a public caller cannot forge the private generator-removal bridge', async () => {
		const pool = await getTestPool();
		const plan = generatorPlan({
			kind: 'drop_table',
			table: 'never_replay',
			classification: 'removal',
			details: 'drop never_replay',
			statements: ['DROP TABLE never_replay'],
		});
		const runId = `dbsp-generator-${randomUUID()}`;
		const digest = transitionPlanDigest(plan);
		await createPgTransitionRunPersister(pool).persist(
			{
				runId,
				planDigest: digest,
				targetContextDigest: 'fixture',
				databaseId: await database(),
				coreVersion: 'fixture',
				startedAt: new Date().toISOString(),
				replayability: 'non-replayable-generator-removal',
			},
			plan,
		);
		const forgedPublicOptions = {
			db: 'postgres://fixture',
			planDigest: digest,
			// Hostile JavaScript can add the historic private field even though
			// ApplyOptions does not expose it. The exported surface must ignore it.
			freshGeneratorRemovalRunId: runId,
		} as unknown as Parameters<typeof runApply>[1];
		await expect(
			runApply(runId, forgedPublicOptions, pool),
		).resolves.toMatchObject({
			outcome: 'non-replayable-generator-run',
			refusal: {
				cause: 'recorded-plan path cannot execute a removal',
				state: 'recorded-plan',
				withheldAuthority: 'recorded-plan removal execution',
				resolvingCommand: 'dbsp apply',
			},
		});
	});

	it('refuses to remove a constraint that a partition of another schema has a copy of', async () => {
		const { schema, database } = await fixture();
		const pool = await getTestPool();
		const archive = `${schema}_archive`;
		const events = `${quote(schema)}.events`;
		try {
			await pool.query(
				`CREATE SCHEMA ${quote(archive)};
				 CREATE TABLE ${events} (tenant integer, kind integer, CONSTRAINT events_pair UNIQUE (tenant, kind)) PARTITION BY LIST (tenant);
				 CREATE TABLE ${events.replace('events', 'alone')} (tenant integer, kind integer, CONSTRAINT alone_pair UNIQUE (tenant, kind));
				 CREATE TABLE ${quote(archive)}.events_1 PARTITION OF ${events} FOR VALUES IN (1)`,
			);
			const closureOf = (table: string) =>
				readPgRemovalEffectsClosure({
					executor: pool,
					root: {
						...tableAddress(schema, database, table),
						kind: 'constraint',
						name: `${table}_pair`,
						parent: tableAddress(schema, database, table),
					} as Parameters<typeof readPgRemovalEffectsClosure>[0]['root'],
					isManaged: async () => true,
				});
			expect(await closureOf('events')).toEqual({
				kind: 'undecidable',
				reason: `the removal also removes the copy of the constraint on partition "${archive}"."events_1"; remove the constraint with the SQL of generateMigrationSQL or by hand`,
			});
			expect((await closureOf('alone')).kind).toBe('all-contained-or-managed');
		} finally {
			await pool.query(`DROP SCHEMA IF EXISTS ${quote(archive)} CASCADE`);
		}
	});

	it('counts the NOT NULL of a removed column as part of it, and nothing else', async () => {
		const { schema, database } = await fixture();
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${quote(schema)}.kept (plain integer NOT NULL, checked integer NOT NULL CONSTRAINT positive CHECK (checked > 0))`,
		);
		const closureOf = (column: string) =>
			readPgRemovalEffectsClosure({
				executor: pool,
				root: {
					...tableAddress(schema, database, 'kept'),
					kind: 'column',
					name: column,
					parent: tableAddress(schema, database, 'kept'),
				} as Parameters<typeof readPgRemovalEffectsClosure>[0]['root'],
				isManaged: async () => false,
			});
		const plain = await closureOf('plain');
		expect(plain.kind).toBe('all-contained-or-managed');
		const { rows } = await pool.query<{ version: number }>(
			"SELECT current_setting('server_version_num')::int AS version",
		);
		// PostgreSQL stores it as a constraint from version 18 on.
		if ((rows[0]?.version ?? 0) >= 180_000)
			expect(plain).toMatchObject({
				effects: [
					{
						address: { kind: 'constraint', name: 'kept_plain_not_null' },
						internalOwned: true,
					},
				],
			});
		expect((await closureOf('checked')).kind).toBe('reaches-unmanaged');
	});

	const partitioned =
		'CREATE TABLE $S.parent (id integer, gone integer) PARTITION BY RANGE (id)';
	const itsObject = (object: string) =>
		`the column is also removed from "$O"."leaf", where it has an object of its own: ${object}; remove that object first`;
	it.each([
		{
			name: 'a copy of an index or of a CHECK of the parent is not an object of the partition',
			ddl: [
				partitioned,
				'CREATE TABLE $O.leaf PARTITION OF $S.parent FOR VALUES FROM (0) TO (5)',
				'CREATE INDEX parent_gone ON $S.parent (gone)',
				'ALTER TABLE $S.parent ADD CONSTRAINT positive CHECK (gone > 0)',
			],
			closure: { kind: 'reaches-unmanaged' },
		},
		{
			name: 'an index of a partition in another schema counts',
			ddl: [
				partitioned,
				'CREATE TABLE $O.leaf PARTITION OF $S.parent FOR VALUES FROM (0) TO (5)',
				'CREATE INDEX own ON $O.leaf (gone)',
			],
			closure: { kind: 'undecidable', reason: itsObject('index $O.own') },
		},
		{
			name: 'a generated column of a partition counts',
			since: 160000, // before, a partition must have the expression of the parent
			ddl: [
				partitioned,
				'ALTER TABLE $S.parent ADD COLUMN derived integer GENERATED ALWAYS AS (id) STORED',
				'CREATE TABLE $O.leaf (id integer, gone integer, derived integer GENERATED ALWAYS AS (gone) STORED)',
				'ALTER TABLE $S.parent ATTACH PARTITION $O.leaf FOR VALUES FROM (0) TO (5)',
			],
			closure: {
				kind: 'undecidable',
				reason:
					'the generated column "derived" of "$O"."leaf" reads the column; change or remove that generated column first',
			},
		},
		{
			name: 'the partition key of the table itself counts',
			ddl: [
				'CREATE TABLE $S.parent (id integer, gone integer) PARTITION BY RANGE (gone)',
			],
			closure: {
				kind: 'undecidable',
				reason:
					'the column is in the partition key of "$S"."parent", so PostgreSQL cannot remove it',
			},
		},
		...['gone', '(gone + 1)'].map((key) => ({
			name: `the partition key ${key} of a partition counts`,
			ddl: [
				partitioned,
				`CREATE TABLE $O.leaf PARTITION OF $S.parent FOR VALUES FROM (0) TO (5) PARTITION BY RANGE (${key})`,
			],
			closure: {
				kind: 'undecidable',
				reason:
					'the column is in the partition key of "$O"."leaf", so PostgreSQL cannot remove it',
			},
		})),
		{
			name: 'an index of a table that inherits the column counts',
			ddl: [
				'CREATE TABLE $S.parent (id integer, gone integer)',
				'CREATE TABLE $O.leaf () INHERITS ($S.parent)',
				'CREATE INDEX own ON $O.leaf (gone)',
			],
			closure: { kind: 'undecidable', reason: itsObject('index $O.own') },
		},
		{
			name: 'an index of a table that declares the column too does not count',
			ddl: [
				'CREATE TABLE $S.parent (id integer, gone integer)',
				'CREATE TABLE $O.leaf (gone integer) INHERITS ($S.parent)',
				'CREATE INDEX own ON $O.leaf (gone)',
			],
			closure: { kind: 'all-contained-or-managed' },
		},
		{
			name: 'an index of a table that keeps the column from another parent does not count',
			ddl: [
				'CREATE TABLE $S.parent (id integer, gone integer)',
				'CREATE TABLE $S.other (gone integer)',
				'CREATE TABLE $O.leaf () INHERITS ($S.parent, $S.other)',
				'CREATE INDEX own ON $O.leaf (gone)',
			],
			closure: { kind: 'all-contained-or-managed' },
		},
	])('for the removal of a column, $name', async (item) => {
		const { ddl, closure } = item;
		const { schema, database } = await fixture();
		const other = `other_${randomUUID().replaceAll('-', '')}`;
		schemas.push(other);
		const pool = await getTestPool();
		const at = (sql: string) =>
			sql.replaceAll('$S', quote(schema)).replaceAll('$O', quote(other));
		const { rows: server } = await pool.query(
			"SELECT current_setting('server_version_num')::int AS version",
		);
		if ('since' in item && server[0].version < item.since) return;
		for (const sql of ['CREATE SCHEMA $O', ...ddl]) await pool.query(at(sql));
		const address = tableAddress(schema, database, 'parent');
		const read = await readPgRemovalEffectsClosure({
			executor: pool,
			root: {
				...address,
				kind: 'column',
				name: 'gone',
				parent: address,
			} as Parameters<typeof readPgRemovalEffectsClosure>[0]['root'],
			isManaged: async () => false,
		});
		expect(
			JSON.parse(
				JSON.stringify(read).replaceAll(other, '$O').replaceAll(schema, '$S'),
			),
		).toMatchObject(closure);
	});

	it('removes a NOT NULL column that an earlier apply added', async () => {
		const { schema, database } = await fixture();
		const pool = await getTestPool();
		const apply = (columns: string) =>
			executeDrop({
				schema,
				database,
				name: 'items',
				accepts: ['yes'],
				source: `import { schema } from '@dbsp/core';\nexport default schema({ items: { id: { type: 'integer', primaryKey: true }${columns} } });\n`,
			});
		const columns = async () =>
			(
				await pool.query(
					'SELECT attname::text AS name FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum',
					[`${quote(schema)}.items`],
				)
			).rows.map(({ name }) => name);
		await apply('');
		await apply(", x: 'integer'");
		expect(await columns()).toEqual(['id', 'x']);
		expect(await apply('')).toMatchObject({ outcome: 'completed' });
		expect(await columns()).toEqual(['id']);
	});

	it('OBL-CTRL4 / OBL-AUTH8 containment: a superuser-planted pg_catalog dependent is positive unmanaged evidence and no removal DDL is issued', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const rootName = `obl_ctrl4_root_${randomUUID().replaceAll('-', '')}`;
		const plantedName = `dbsp_obl_ctrl4_${randomUUID().replaceAll('-', '')}`;
		const root = tableAddress(schema, databaseId, rootName);
		try {
			await pool.query(
				`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY)`,
			);
			await adopt(root);
			// The e2e role is a superuser.  This deliberately proves that a system
			// schema location is not silently promoted to dbsp ownership.
			await pool.query('SET allow_system_table_mods = on');
			await pool.query(
				`CREATE TABLE pg_catalog.${quote(plantedName)} (root_id integer REFERENCES ${quote(schema)}.${quote(rootName)}(id))`,
			);
			const live = await readPgCatalogueIdentity(pool, root);
			if (!live?.catalogueIdentity)
				throw new Error('OBL-CTRL4 fixture root identity is unreadable');
			const closure = await readPgRemovalEffectsClosure({
				executor: pool,
				root: { ...root, catalogueIdentity: live.catalogueIdentity },
				isManaged: async () => false,
			});
			expect(['reaches-unmanaged', 'undecidable']).toContain(closure.kind);
			if (closure.kind === 'reaches-unmanaged')
				expect(closure.unmanaged).toMatchObject({
					schema: 'pg_catalog',
					name: plantedName,
				});
			// Drive the public generator-removal surface all the way to the
			// authority decision.  Reading the closure alone is not sufficient:
			// the command must retain the containment refusal and must not turn the
			// planned DROP into DDL.
			const refused = await executeDrop({
				schema,
				database: databaseId,
				name: rootName,
				accepts: ['accept'],
			});
			expect(refused).toMatchObject({
				outcome: 'destructive-authority-refused',
				detail: expect.stringMatching(/containment|unmanaged|undecidable/i),
				refusal: {
					withheldAuthority: 'destructive containment authority',
				},
			});
			await expect(
				pool.query('SELECT to_regclass($1) AS root', [`${schema}.${rootName}`]),
			).resolves.toMatchObject({ rows: [{ root: `${schema}.${rootName}` }] });
		} finally {
			await pool
				.query('SET allow_system_table_mods = on')
				.catch(() => undefined);
			await pool
				.query(`DROP TABLE IF EXISTS pg_catalog.${quote(plantedName)}`)
				.catch(() => undefined);
		}
	});

	it('OBL-AUTH10: a dependent added at the post-lock admission checkpoint changes the containment closure and refuses before DROP', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const rootName = `obl_auth10_root_${randomUUID().replaceAll('-', '')}`;
		const dependentName = `obl_auth10_dependent_${randomUUID().replaceAll('-', '')}`;
		const root = tableAddress(schema, databaseId, rootName);
		await pool.query(
			`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY)`,
		);
		await adopt(root);
		const db = process.env.DATABASE_URL;
		if (!db) throw new Error('DATABASE_URL is required for OBL-AUTH10');
		const child = spawnCheckpointChild(
			fileURLToPath(
				new URL('./destructive-checkpoint-child.ts', import.meta.url),
			),
			{
				args: ['auth10', schema, rootName],
				env: { ...process.env, DATABASE_URL: db },
			},
		);
		try {
			await child.waitForCheckpoint('post-lock-integrity-before-append');
			await pool.query(
				`CREATE TABLE ${quote(schema)}.${quote(dependentName)} (root_id integer REFERENCES ${quote(schema)}.${quote(rootName)}(id))`,
			);
			await child.acknowledge('post-lock-integrity-before-append');
			expect(await child.exited).toMatchObject({ code: 0 });
			await expect(
				pool.query('SELECT to_regclass($1) AS object', [
					`${schema}.${rootName}`,
				]),
			).resolves.toMatchObject({ rows: [{ object: `${schema}.${rootName}` }] });
		} finally {
			await child.terminate('SIGKILL');
		}
	});

	it('OBL-READ4: a readable survivor recreated after destructive DDL remains indeterminate, never absent or refused', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const rootName = `obl_read4_survivor_${randomUUID().replaceAll('-', '')}`;
		const root = tableAddress(schema, databaseId, rootName);
		await pool.query(
			`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY)`,
		);
		await adopt(root);
		const plan = generatorPlan(
			{
				kind: 'drop_table',
				table: rootName,
				classification: 'removal',
				details: 'read-back survivor probe',
				statements: [`DROP TABLE ${quote(schema)}.${quote(rootName)}`],
			},
			databaseId,
			schema,
		);
		const planDigest = transitionPlanDigest(plan);
		const runId = `obl-read4-survivor:${randomUUID()}`;
		const run = lockPgJournalRun(
			mintDurablyLoadedRun({
				runId,
				planDigest,
				targetContextDigest: `read4:${schema}`,
				databaseId,
				coreVersion: 'checkpoint-e2e',
				startedAt: new Date().toISOString(),
				replayability: 'replayable',
			}),
		);
		let recreated = false;
		const result = await executeGeneratorPlan({
			pool,
			plan,
			planDigest,
			schema,
			run,
			runId,
			recordAttempt: async () => undefined,
			accepts: [`destructive-plan-accepted:${planDigest}`],
			observer: async (point) => {
				if (point !== 'ddl-completed-before-read-back' || recreated) return;
				recreated = true;
				await pool.query(
					`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY)`,
				);
			},
		});
		expect(recreated).toBe(true);
		expect(result).toMatchObject({
			outcome: 'execution-failed',
			detail: expect.stringMatching(/pending|surviv/i),
		});
		const terminals = await pool.query<{ event_kind: string }>(
			`SELECT event_kind FROM ${quote(schema)}.${quote(DBSP_LEDGER_EVENT_TABLE)} WHERE address_name = $1 AND event_kind IN ('absent', 'refused', 'indeterminate') ORDER BY recorded_at`,
			[rootName],
		);
		expect(terminals.rows).toEqual([{ event_kind: 'indeterminate' }]);
	});

	it('OBL-READ4: revoking the catalogue read after destructive DDL keeps the claim open and pending without a terminal', async () => {
		const pool = await getTestPool();
		const databaseId = await database();
		const schema = `destructive_generator_${randomUUID().replaceAll('-', '')}`;
		schemas.push(schema);
		const rootName = `obl_read4_unreadable_${randomUUID().replaceAll('-', '')}`;
		const role = `dbsp_read4_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const catalogueReader = `dbsp_read4_catalogue_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
		const password = randomUUID();
		const root = tableAddress(schema, databaseId, rootName);
		let restricted: pg.Pool | undefined;
		let publicCatalogueRead = false;
		try {
			await pool.query(
				`CREATE ROLE ${quote(role)} LOGIN PASSWORD '${password.replaceAll("'", "''")}'`,
			);
			await pool.query(`CREATE ROLE ${quote(catalogueReader)} NOLOGIN`);
			await pool.query(
				`GRANT CONNECT, CREATE ON DATABASE ${quote(databaseId)} TO ${quote(role)}`,
			);
			const roleDb = new URL(process.env.DATABASE_URL!);
			roleDb.username = role;
			roleDb.password = password;
			restricted = new pg.Pool({ connectionString: roleDb.toString(), max: 1 });
			await restricted.query(`CREATE SCHEMA ${quote(schema)}`);
			const preflight = await runPgReinitializePreflight({
				pool: restricted,
				schemas: [schema],
				declarations: {
					version: 1,
					digest: `destructive-generator-${schema}`,
					declarations: [],
				},
				writeAdoptionFile: async () => {},
			});
			if (
				preflight.scopes.some(
					(scope) =>
						scope.ledger.scope === 'schema' &&
						scope.outcome !== 'current' &&
						scope.outcome !== 'unchanged',
				)
			)
				throw new Error(
					'fixture could not initialize a current ledger lineage',
				);
			await restricted.query(
				`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY)`,
			);
			await adopt(root, restricted);
			const current = await pool.query<{ allowed: boolean }>(
				"SELECT has_table_privilege('public', 'pg_catalog.pg_class', 'SELECT') AS allowed",
			);
			publicCatalogueRead = current.rows[0]?.allowed === true;
			await pool.query(
				'REVOKE SELECT ON TABLE pg_catalog.pg_class FROM PUBLIC',
			);
			await pool.query(
				`GRANT SELECT ON TABLE pg_catalog.pg_class TO ${quote(catalogueReader)}; GRANT ${quote(catalogueReader)} TO ${quote(role)}`,
			);
			const plan = generatorPlan(
				{
					kind: 'drop_table',
					table: rootName,
					classification: 'removal',
					details: 'unreadable destructive read-back probe',
					statements: [`DROP TABLE ${quote(schema)}.${quote(rootName)}`],
				},
				databaseId,
				schema,
			);
			const planDigest = transitionPlanDigest(plan);
			const runId = `obl-read4-unreadable:${randomUUID()}`;
			const run = lockPgJournalRun(
				mintDurablyLoadedRun({
					runId,
					planDigest,
					targetContextDigest: `read4:${schema}`,
					databaseId,
					coreVersion: 'checkpoint-e2e',
					startedAt: new Date().toISOString(),
					replayability: 'replayable',
				}),
			);
			let reached: (() => void) | undefined;
			const atReadBack = new Promise<void>((resolve) => {
				reached = resolve;
			});
			let resume: (() => void) | undefined;
			const continueReadBack = new Promise<void>((resolve) => {
				resume = resolve;
			});
			const running = executeGeneratorPlan({
				pool: restricted,
				plan,
				planDigest,
				schema,
				run,
				runId,
				recordAttempt: async () => undefined,
				accepts: [`destructive-plan-accepted:${planDigest}`],
				observer: async (point) => {
					if (point !== 'ddl-completed-before-read-back') return;
					reached?.();
					await continueReadBack;
				},
			});
			await Promise.race([
				atReadBack,
				running.then((result) => {
					throw new Error(
						`READ4 execution ended before the post-DDL checkpoint: ${result.outcome}${'detail' in result ? ` (${result.detail})` : ''}`,
					);
				}),
			]);
			await pool.query(`REVOKE ${quote(catalogueReader)} FROM ${quote(role)}`);
			resume?.();
			await expect(running).resolves.toMatchObject({
				// The catalogue read is revoked after the executing fact is durable,
				// so the open claim propagates through recovery-required.
				outcome: 'recovery-required',
				detail: expect.stringMatching(
					/claim .* remains open and requires recovery: .*permission denied/i,
				),
			});
			const terminals = await pool.query<{ event_kind: string }>(
				`SELECT event_kind FROM ${quote(schema)}.${quote(DBSP_LEDGER_EVENT_TABLE)} WHERE address_name = $1 AND event_kind IN ('absent', 'refused', 'indeterminate') ORDER BY recorded_at`,
				[rootName],
			);
			expect(terminals.rows).toEqual([]);
			const open = await pool.query<{ event_kind: string }>(
				`SELECT event_kind FROM ${quote(schema)}.${quote(DBSP_LEDGER_EVENT_TABLE)} WHERE address_name = $1 ORDER BY recorded_at DESC LIMIT 1`,
				[rootName],
			);
			expect(open.rows).toEqual([{ event_kind: 'executing' }]);
		} finally {
			if (publicCatalogueRead)
				await pool
					.query('GRANT SELECT ON TABLE pg_catalog.pg_class TO PUBLIC')
					.catch(() => undefined);
			await restricted?.end();
			await pool.query(`DROP OWNED BY ${quote(role)}`).catch(() => undefined);
			await pool
				.query(`DROP ROLE IF EXISTS ${quote(role)}`)
				.catch(() => undefined);
			await pool
				.query(`DROP OWNED BY ${quote(catalogueReader)}`)
				.catch(() => undefined);
			await pool
				.query(`DROP ROLE IF EXISTS ${quote(catalogueReader)}`)
				.catch(() => undefined);
		}
	});

	it('OBL-AUTH5: destructive executing and group-terminal appends each reach the post-lock integrity checkpoint', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const rootName = `obl_auth5_root_${randomUUID().replaceAll('-', '')}`;
		const root = tableAddress(schema, databaseId, rootName);
		await pool.query(
			`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY)`,
		);
		await adopt(root);
		const plan = generatorPlan(
			{
				kind: 'drop_table',
				table: rootName,
				classification: 'removal',
				details: 'checkpointed destructive removal',
				statements: [`DROP TABLE ${quote(schema)}.${quote(rootName)}`],
			},
			databaseId,
			schema,
		);
		const planDigest = transitionPlanDigest(plan);
		const runId = `obl-auth5:${randomUUID()}`;
		const run = lockPgJournalRun(
			mintDurablyLoadedRun({
				runId,
				planDigest,
				targetContextDigest: `checkpoint:${schema}`,
				databaseId,
				coreVersion: 'checkpoint-e2e',
				startedAt: new Date().toISOString(),
				replayability: 'replayable',
			}),
		);
		const checkpoints: string[] = [];
		const result = await executeGeneratorPlan({
			pool,
			plan,
			planDigest,
			schema,
			run,
			runId,
			recordAttempt: async () => undefined,
			accepts: [`destructive-plan-accepted:${planDigest}`],
			observer: async (point) => {
				checkpoints.push(point);
			},
		});
		expect(result).toEqual({ outcome: 'completed' });
		expect(checkpoints).toEqual([
			'post-lock-integrity-before-append',
			'commit-acknowledged',
			'post-lock-integrity-before-append',
			'commit-acknowledged',
			'ddl-completed-before-read-back',
			'post-lock-integrity-before-append',
			'commit-acknowledged',
		]);
	});

	it('OBL-AUTH5: destructive executing append refuses physical-ledger drift before DDL', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const rootName = `obl_auth5_executing_${randomUUID().replaceAll('-', '')}`;
		const root = tableAddress(schema, databaseId, rootName);
		await pool.query(
			`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY)`,
		);
		await adopt(root);
		const plan = generatorPlan(
			{
				kind: 'drop_table',
				table: rootName,
				classification: 'removal',
				details: 'executing runtime-integrity refusal',
				statements: [`DROP TABLE ${quote(schema)}.${quote(rootName)}`],
			},
			databaseId,
			schema,
		);
		const planDigest = transitionPlanDigest(plan);
		const runId = `obl-auth5-executing:${randomUUID()}`;
		const run = lockPgJournalRun(
			mintDurablyLoadedRun({
				runId,
				planDigest,
				targetContextDigest: `runtime-integrity:${schema}`,
				databaseId,
				coreVersion: 'checkpoint-e2e',
				startedAt: new Date().toISOString(),
				replayability: 'replayable',
			}),
		);
		let claimCommitted = false;
		const result = await executeGeneratorPlan({
			pool,
			plan,
			planDigest,
			schema,
			run,
			runId,
			recordAttempt: async () => undefined,
			accepts: [`destructive-plan-accepted:${planDigest}`],
			observer: async (point) => {
				if (point !== 'commit-acknowledged' || claimCommitted) return;
				// The claim's COMMIT releases the shape reader's catalogue locks.  The
				// next append is the destructive executing transaction under test.
				claimCommitted = true;
				await pool.query(
					`ALTER TABLE ${quote(schema)}.${quote(DBSP_LEDGER_MARKER_TABLE)} DROP CONSTRAINT dbsp_ledger_marker_version_check`,
				);
			},
		});
		expect(claimCommitted).toBe(true);
		expect(result).toMatchObject({
			outcome: 'destructive-authority-refused',
			detail: expect.stringMatching(/ledger physical shape/i),
		});
		await expect(
			pool.query('SELECT to_regclass($1) AS object', [`${schema}.${rootName}`]),
		).resolves.toMatchObject({ rows: [{ object: `${schema}.${rootName}` }] });
		const events = await pool.query<{ event_kind: string }>(
			`SELECT event_kind FROM ${quote(schema)}.${quote(DBSP_LEDGER_EVENT_TABLE)} WHERE address_name = $1`,
			[rootName],
		);
		expect(events.rows.map(({ event_kind }) => event_kind)).not.toContain(
			'executing',
		);
	});

	it('OBL-AUTH5: group-terminal append refuses physical-ledger drift without a terminal fact', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		const rootName = `obl_auth5_root_${randomUUID().replaceAll('-', '')}`;
		const childName = `obl_auth5_child_${randomUUID().replaceAll('-', '')}`;
		const root = tableAddress(schema, databaseId, rootName);
		const child = tableAddress(schema, databaseId, childName);
		await pool.query(
			`CREATE TABLE ${quote(schema)}.${quote(rootName)} (id integer PRIMARY KEY); CREATE TABLE ${quote(schema)}.${quote(childName)} (id integer PRIMARY KEY)`,
		);
		await adopt(root);
		await adopt(child);
		const runId = `obl-auth5-group-terminal:${randomUUID()}`;
		const run = lockPgJournalRun(
			mintDurablyLoadedRun({
				runId,
				planDigest: `group-terminal:${rootName}`,
				targetContextDigest: `runtime-integrity:${schema}`,
				databaseId,
				coreVersion: 'checkpoint-e2e',
				startedAt: new Date().toISOString(),
				replayability: 'replayable',
			}),
		);
		const rootClaimId = `obl-auth5-group-root:${randomUUID()}`;
		const rootClaim = fixtureOutcomeClaim({
			claimId: rootClaimId,
			executionId: runId,
			claimGroupId: rootClaimId,
			rootClaimId,
			address: root,
			claimKind: 'retire-intent',
			statements: ['SELECT 1'],
			reservations: [reservation(root, rootClaimId, 'retire-intent')],
		});
		const childClaimId = `obl-auth5-group-child:${randomUUID()}`;
		const childFixture = fixtureOutcomeClaim({
			claimId: childClaimId,
			executionId: runId,
			claimGroupId: rootClaimId,
			rootClaimId,
			address: child,
			claimKind: 'retire-intent',
			statements: [],
			reservations: [reservation(child, childClaimId, 'retire-intent')],
		});
		const childClaim = {
			...childFixture,
			plan: {
				...childFixture.plan,
				claimSpecies: 'cascade-covered' as const,
			} as CascadeCoveredOutcomeClaimPlan,
		};
		const opened = await openPgOutcomeClaimGroup(
			pool,
			{ ...rootClaim, members: [childClaim] },
			run,
		);
		expect(opened, JSON.stringify(opened)).toMatchObject({
			root: { kind: 'admitted-outcome-claim' },
			members: [{ kind: 'admitted-outcome-claim' }],
		});
		await pool.query(
			`ALTER TABLE ${quote(schema)}.${quote(DBSP_LEDGER_MARKER_TABLE)} DROP CONSTRAINT dbsp_ledger_marker_version_check`,
		);
		await expect(
			resolvePgOutcomeClaimGroup(pool, {
				rootClaimId,
				members: [
					{
						target: { scope: 'schema', schema },
						member: {
							eventId: `${rootClaimId}:absent`,
							address: root,
							eventKind: 'absent',
							predecessor: rootClaimId,
						},
					},
					{
						target: { scope: 'schema', schema },
						member: {
							eventId: `${childClaimId}:absent`,
							address: child,
							eventKind: 'absent',
							predecessor: childClaimId,
						},
					},
				],
				reservations: [...rootClaim.reservations, ...childClaim.reservations],
				runtimeIntegrityRun: run,
			}),
		).resolves.toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: expect.stringMatching(/ledger physical shape/i),
		});
		const terminals = await pool.query<{ event_kind: string }>(
			`SELECT event_kind FROM ${quote(schema)}.${quote(DBSP_LEDGER_EVENT_TABLE)} WHERE address_name IN ($1, $2) AND event_kind IN ('absent', 'refused', 'indeterminate')`,
			[rootName, childName],
		);
		expect(terminals.rows).toEqual([]);
	});

	it('writes a checked intent using the existing column grants', async () => {
		const { database: databaseId } = await fixture();
		const pool = await getTestPool();
		const { run, record } = persistedIntentFixture(databaseId);
		const roleName = `dbsp_intent_${randomUUID().replaceAll('-', '')}`;
		const role = quote(roleName);
		await createPgTransitionRunPersister(pool).persist(run, intentPlan);
		const reader = await pool.connect();
		const trace = vi.spyOn(pool, 'query');
		try {
			const handle: PgTransitionJournalRun = await openPgTransitionJournalRun(
				pool,
				run.runId,
			);
			expectTypeOf(() => {
				// @ts-expect-error The public appender requires a handle, including in its overloads.
				void appendIntentJournal(pool, record);
				// @ts-expect-error A spread copy cannot be passed to any append overload.
				void appendIntentJournal({ ...handle }, record);
			}).toBeFunction();
			await appendIntentJournal(handle, record);
			expect(trace.mock.calls.length).toBeLessThanOrEqual(3);
			await expect(
				reader.query(
					`SELECT j.event, j.seq, p.bound_run_id
				 FROM ${intentJournalTable} j
				 JOIN dbsp_meta.dbsp_transition_run_plan p USING (run_id)
				 WHERE run_id = $1`,
					[run.runId],
				),
			).resolves.toMatchObject({
				rows: [{ event: 'intent', seq: '1', bound_run_id: run.runId }],
			});
		} finally {
			trace.mockRestore();
			reader.release();
		}
		const restricted = await pool.connect();
		let createdRole = false;
		try {
			await pool.query(`CREATE ROLE ${role} NOLOGIN`);
			createdRole = true;
			await pool.query(`
				GRANT USAGE ON SCHEMA dbsp_meta TO ${role};
				GRANT SELECT (run_id, plan_digest, target_context_digest, database_id, core_version, replayability, started_at),
					UPDATE (run_id) ON dbsp_meta.dbsp_transition_run TO ${role};
				GRANT SELECT (run_id, bound_run_id) ON dbsp_meta.dbsp_transition_run_plan TO ${role};
				GRANT SELECT (run_id, seq), INSERT ON ${intentJournalTable} TO ${role};
			`);
			await restricted.query(`SET ROLE ${role}`);
			const handle = await openPgTransitionJournalRun(restricted, run.runId);
			await restricted.query('BEGIN');
			try {
				await restricted.query(
					"SET LOCAL DateStyle TO 'SQL, DMY'; SET LOCAL TIME ZONE 'Pacific/Auckland'",
				);
				await appendIntentJournal(handle, record);
				await restricted.query('COMMIT');
			} catch (error) {
				await restricted.query('ROLLBACK');
				throw error;
			}
			await expect(
				pool.query(
					`SELECT j.event, j.seq, p.bound_run_id
				 FROM ${intentJournalTable} j
				 JOIN dbsp_meta.dbsp_transition_run_plan p USING (run_id)
				 WHERE run_id = $1 ORDER BY seq`,
					[run.runId],
				),
			).resolves.toMatchObject({
				rows: [
					{ event: 'intent', seq: '1', bound_run_id: run.runId },
					{ event: 'intent', seq: '2', bound_run_id: run.runId },
				],
			});
			await restricted.query('RESET ROLE');
			await restricted.query('BEGIN');
			try {
				await restricted.query(`
					ALTER TABLE ${intentJournalTable} ENABLE ROW LEVEL SECURITY;
					CREATE POLICY ${quote(`${roleName}_visible`)} ON ${intentJournalTable}
						FOR SELECT TO ${role} USING (seq < 3);
					CREATE POLICY ${quote(`${roleName}_append`)} ON ${intentJournalTable}
						FOR INSERT TO ${role} WITH CHECK (true);
				`);
				await restricted.query(`SET LOCAL ROLE ${role}`);
				await appendIntentJournal(handle, record);
				await expect(
					restricted.query(
						`SELECT seq FROM ${intentJournalTable} WHERE run_id = $1 ORDER BY seq`,
						[run.runId],
					),
				).resolves.toMatchObject({ rows: [{ seq: '1' }, { seq: '2' }] });
				await restricted.query('RESET ROLE');
				await expect(
					restricted.query(
						`SELECT seq FROM ${intentJournalTable} WHERE run_id = $1 ORDER BY seq`,
						[run.runId],
					),
				).resolves.toMatchObject({
					rows: [{ seq: '1' }, { seq: '2' }, { seq: '3' }],
				});
			} finally {
				await restricted.query('ROLLBACK');
			}
		} finally {
			try {
				await restricted.query('RESET ROLE');
				if (createdRole)
					await restricted.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
			} finally {
				restricted.release();
			}
		}
	});

	it('reuses the same checked intent handle after an identical replay', async () => {
		const { database: databaseId } = await fixture();
		const pool = await getTestPool();
		const { run, record } = persistedIntentFixture(databaseId);
		const readEvents = (executor: Pick<typeof pool, 'query'>) =>
			executor.query(
				`SELECT event, seq FROM ${intentJournalTable} WHERE run_id = $1`,
				[run.runId],
			);
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await createPgTransitionRunPersister(client).persist(run, intentPlan);
			const handle = await openPgTransitionJournalRun(client, run.runId);
			await appendIntentJournal(handle, record);
			await expect(readEvents(client)).resolves.toMatchObject({
				rows: [{ event: 'intent', seq: '1' }],
			});
			await client.query('ROLLBACK');
			await expect(readEvents(pool)).resolves.toMatchObject({ rows: [] });
			await expect(appendIntentJournal(handle, record)).rejects.toThrow(
				`dbsp transition run ${run.runId} no longer matches the opened journal run and bound plan`,
			);
			await expect(
				openPgTransitionJournalRun(client, run.runId),
			).rejects.toThrow('dbsp transition run metadata was not persisted');
			await createPgTransitionRunPersister(pool).persist(run, intentPlan);
			await appendIntentJournal(handle, record);
			await expect(readEvents(pool)).resolves.toMatchObject({
				rows: [{ event: 'intent', seq: '1' }],
			});
		} finally {
			await client.query('ROLLBACK').finally(() => client.release());
		}
	});

	it.each(runChanges)(
		'refuses an intent when $name changes before the writing statement',
		async (scenario) => {
			const { database: databaseId } = await fixture();
			const pool = await getTestPool();
			const { run, record } = persistedIntentFixture(databaseId);
			const client = await pool.connect();
			const persister = createPgTransitionRunPersister(pool);
			const queried: string[] = [];
			let interrupted = false;
			try {
				if (scenario.planChange === undefined) {
					await client.query('BEGIN');
					await createPgTransitionRunPersister(client).persist(run, intentPlan);
				} else {
					await persister.persist(run, intentPlan);
				}
				const executor = {
					async query(sql: string, parameters: readonly unknown[] = []) {
						queried.push(sql);
						if (
							sql.includes(
								`INSERT INTO "dbsp_meta"."${DBSP_TRANSITION_JOURNAL_TABLE}"`,
							)
						) {
							interrupted = true;
							if (scenario.planChange !== undefined) {
								const change =
									scenario.planChange === 'delete'
										? 'DELETE FROM dbsp_meta.dbsp_transition_run_plan WHERE run_id = $1'
										: "UPDATE dbsp_meta.dbsp_transition_run_plan SET bound_run_id = 'replacement-binding' WHERE run_id = $1";
								const result = await pool.query(change, [run.runId]);
								expect(result.rowCount).toBe(1);
							} else {
								await client.query('ROLLBACK');
								const plan = scenario.replacementPlan ?? intentPlan;
								await persister.persist(
									{
										...run,
										...scenario.change,
										planDigest: transitionPlanDigest(plan),
									},
									plan,
								);
							}
						}
						return client.query(sql, [...parameters]);
					},
				};
				const handle = await openPgTransitionJournalRun(executor, run.runId);
				const refusal: unknown = await appendIntentJournal(
					handle,
					record,
				).catch((error: unknown) => error);
				expect(refusal).toHaveProperty(
					'message',
					`dbsp transition run ${run.runId} no longer matches the opened journal run and bound plan`,
				);
				expect(Object.getPrototypeOf(refusal)).toBe(Error.prototype);
				expect(interrupted).toBe(true);
				expect(queried.length).toBeLessThanOrEqual(3);
				await expect(
					pool.query(
						`SELECT event FROM ${intentJournalTable} WHERE run_id = $1`,
						[run.runId],
					),
				).resolves.toMatchObject({ rows: [] });
				if (scenario.name === 'context') {
					const current = {
						...run,
						targetContextDigest: 'replacement-context',
					};
					const replacementRecord = { ...record, run: current };
					const countBefore = queried.length;
					await expect(
						appendIntentJournal(handle, replacementRecord),
					).rejects.toThrow('already exists with different metadata');
					expect(queried).toHaveLength(countBefore);
					const fresh = await openPgTransitionJournalRun(pool, run.runId);
					await appendIntentJournal(fresh, replacementRecord);
					await expect(
						pool.query(
							`SELECT event, seq, record -> 'run' ->> 'targetContextDigest' AS context
							 FROM ${intentJournalTable} WHERE run_id = $1`,
							[run.runId],
						),
					).resolves.toMatchObject({
						rows: [
							{ event: 'intent', seq: '1', context: 'replacement-context' },
						],
					});
				}
			} finally {
				await client.query('ROLLBACK').finally(() => client.release());
			}
		},
	);

	describe('a stored plan replayed after another one (#556)', () => {
		async function apply(
			schema: string,
			index: string | readonly (readonly [string, string])[],
			yes: boolean,
		) {
			const indexes =
				typeof index === 'string'
					? index === ''
						? []
						: [['employees_lookup', index] as const]
					: index;
			const path = `${process.cwd()}/.unit11-${randomUUID()}.mjs`;
			schemaFiles.push(path);
			await writeFile(
				path,
				`
				import { schema } from '@dbsp/core';
				export default schema(
					{ employees: { id: { type: 'integer', primaryKey: true }, area: 'text', code: 'text' } },
					${indexes.length === 0 ? '{}' : `{ employees: { indexes: [${indexes.map(([name, column]) => `{ name: '${name}', columns: ['${column}'] }`).join(', ')}] } }`},
				);
			`,
			);
			const pool = await getTestPool();
			return runNoArgumentApply(
				{ db: process.env.DATABASE_URL!, schemaFile: path, schema, yes },
				async () => yes,
				(runId, options) => runApply(runId, options, pool),
			);
		}

		it('completes a stored plan whose creation another plan made the same way', async () => {
			const { schema } = await fixture();
			const pool = await getTestPool();
			expect((await apply(schema, '', true)).outcome).toBe('completed');
			const planA = await apply(schema, 'area', false);
			expect(planA.outcome).toBe('confirmation-required');
			expect((await apply(schema, 'area', true)).outcome).toBe('completed');
			await expect(
				runApply(
					planA.runId!,
					{ db: process.env.DATABASE_URL!, planDigest: planA.planDigest! },
					pool,
				),
			).resolves.toMatchObject({ outcome: 'completed' });
		});

		it('AC1/index: refuses a creation that another declaration made at its address (#556, #1998)', async () => {
			const { schema } = await fixture();
			const pool = await getTestPool();
			expect((await apply(schema, '', true)).outcome).toBe('completed');
			const planA = await apply(schema, 'area', false);
			expect(planA.outcome).toBe('confirmation-required');
			expect((await apply(schema, 'code', true)).outcome).toBe('completed');

			const replayed = await runApply(
				planA.runId!,
				{ db: process.env.DATABASE_URL!, planDigest: planA.planDigest! },
				pool,
			);
			expect(replayed).toMatchObject({
				outcome: 'execution-failed',
				result: {
					outcome: 'execution-failed',
					detail: expect.stringMatching(
						/^creation claim \S+ refuses occupied live address employees_lookup: another declaration created it; this stored plan's declaration differs\. Plan again: a new plan does nothing where the database already matches\.$/,
					),
				},
			});
			expect(
				(
					await pool.query(
						`SELECT pg_get_indexdef(to_regclass($1)) AS definition`,
						[`${quote(schema)}.employees_lookup`],
					)
				).rows,
			).toEqual([
				{
					definition: `CREATE INDEX employees_lookup ON ${schema}.employees USING btree (code)`,
				},
			]);
		});

		/** Applies the stored plan of a run that asked for confirmation. */
		async function replay(planA: {
			readonly runId: string | null;
			readonly planDigest: string | null;
		}) {
			return runApply(
				planA.runId!,
				{ db: process.env.DATABASE_URL!, planDigest: planA.planDigest! },
				await getTestPool(),
			);
		}

		async function definitions(schema: string) {
			return (
				await (
					await getTestPool()
				).query(
					`SELECT indexname, indexdef FROM pg_indexes
					 WHERE schemaname = $1 AND tablename = 'employees' AND indexname <> 'pk_employees'
					 ORDER BY indexname`,
					[schema],
				)
			).rows;
		}

		const occupied = (index: string) => ({
			outcome: 'execution-failed',
			result: {
				outcome: 'execution-failed',
				detail: expect.stringMatching(
					new RegExp(
						`^creation claim \\S+ refuses occupied live address ${index}$`,
					),
				),
			},
		});

		/** The refusal of a creation another declaration made at `address` (#1998). */
		const declaredOtherwise = (address: string) => ({
			outcome: 'execution-failed',
			result: {
				outcome: 'execution-failed',
				detail: expect.stringMatching(
					new RegExp(
						`^creation claim \\S+ refuses occupied live address ${address}: another declaration created it; this stored plan's declaration differs\\. Plan again: a new plan does nothing where the database already matches\\.$`,
					),
				),
			},
		});

		it('still completes a plan that matches after another plan was refused', async () => {
			const { schema } = await fixture();
			expect((await apply(schema, '', true)).outcome).toBe('completed');
			const planA = await apply(schema, 'area', false);
			const planC = await apply(schema, 'code', false);
			expect((await apply(schema, 'code', true)).outcome).toBe('completed');

			expect(await replay(planA)).toMatchObject(
				declaredOtherwise('employees_lookup'),
			);
			expect(await replay(planC)).toEqual({
				outcome: 'completed',
				runId: planC.runId,
				result: { outcome: 'completed' },
			});
			expect(await definitions(schema)).toEqual([
				{
					indexname: 'employees_lookup',
					indexdef: `CREATE INDEX employees_lookup ON ${schema}.employees USING btree (code)`,
				},
			]);
		});

		it('creates the next index of a plan whose first index another plan made', async () => {
			const { schema } = await fixture();
			expect((await apply(schema, '', true)).outcome).toBe('completed');
			const planA = await apply(
				schema,
				[
					['employees_lookup', 'area'],
					['employees_code', 'code'],
				],
				false,
			);
			expect((await apply(schema, 'area', true)).outcome).toBe('completed');

			expect(await replay(planA)).toMatchObject({ outcome: 'completed' });
			expect(await definitions(schema)).toEqual([
				{
					indexname: 'employees_code',
					indexdef: `CREATE INDEX employees_code ON ${schema}.employees USING btree (code)`,
				},
				{
					indexname: 'employees_lookup',
					indexdef: `CREATE INDEX employees_lookup ON ${schema}.employees USING btree (area)`,
				},
			]);
		});

		it('refuses an identical index that no plan created', async () => {
			const { schema } = await fixture();
			expect((await apply(schema, '', true)).outcome).toBe('completed');
			const planA = await apply(schema, 'area', false);
			await (await getTestPool()).query(
				`CREATE INDEX employees_lookup ON ${quote(schema)}.employees (area)`,
			);

			expect(await replay(planA)).toMatchObject(occupied('employees_lookup'));
		});

		it('refuses an identical index that replaced the one a plan created', async () => {
			const { schema } = await fixture();
			expect((await apply(schema, '', true)).outcome).toBe('completed');
			const planA = await apply(schema, 'area', false);
			expect((await apply(schema, 'area', true)).outcome).toBe('completed');
			await (await getTestPool()).query(
				`DROP INDEX ${quote(schema)}.employees_lookup;
				 CREATE INDEX employees_lookup ON ${quote(schema)}.employees (area)`,
			);

			expect(await replay(planA)).toMatchObject(occupied('employees_lookup'));
		});

		it('AC1/column: refuses a column another declaration added before its proof reads the default (#1998)', async () => {
			const { schema } = await fixture();
			const withNote = async (note: string, yes: boolean) => {
				const path = `${process.cwd()}/.unit11-${randomUUID()}.mjs`;
				schemaFiles.push(path);
				await writeFile(
					path,
					`
					import { schema } from '@dbsp/core';
					export default schema({
						employees: { id: { type: 'integer', primaryKey: true }, area: 'text', code: 'text'${note} },
					});
				`,
				);
				const pool = await getTestPool();
				return runNoArgumentApply(
					{ db: process.env.DATABASE_URL!, schemaFile: path, schema, yes },
					async () => yes,
					(runId, options) => runApply(runId, options, pool),
				);
			};
			expect((await withNote('', true)).outcome).toBe('completed');
			const planA = await withNote(
				`, note: { type: 'text', nullable: true, default: 'pending' }`,
				false,
			);
			expect(
				(await withNote(`, note: { type: 'integer', nullable: true }`, true))
					.outcome,
			).toBe('completed');

			expect(await replay(planA)).toMatchObject({
				runId: planA.runId,
				...declaredOtherwise('note'),
			});
			expect(
				(
					await (
						await getTestPool()
					).query(
						`SELECT data_type, column_default FROM information_schema.columns
						 WHERE table_schema = $1 AND table_name = 'employees' AND column_name = 'note'`,
						[schema],
					)
				).rows,
			).toEqual([{ data_type: 'integer', column_default: null }]);
		});
	});

	describe('an identity that the schema file does not declare (#2164)', () => {
		const ID = `id: { type: 'integer', primaryKey: true }`;

		async function apply(
			schema: string,
			tables: string,
			dryRun = false,
			accept: string[] = [],
		) {
			const path = `${process.cwd()}/.unit2164-${randomUUID()}.mjs`;
			schemaFiles.push(path);
			await writeFile(
				path,
				`import { schema } from '@dbsp/core';\nexport default schema(${tables});\n`,
			);
			const pool = await getTestPool();
			return runNoArgumentApply(
				{
					db: process.env.DATABASE_URL!,
					schemaFile: path,
					schema,
					yes: true,
					dryRun,
					accept,
				},
				async () => true,
				(runId, options) => runApply(runId, options, pool),
			);
		}

		/** `employees` and `teams`, created by dbsp, their identity added by hand. */
		async function withIdentities(): Promise<string> {
			const { schema } = await fixture();
			expect(
				(await apply(schema, `{ employees: { ${ID} }, teams: { ${ID} } }`))
					.outcome,
			).toBe('completed');
			await (await getTestPool()).query(
				`ALTER TABLE ${quote(schema)}.employees ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY;
				 ALTER TABLE ${quote(schema)}.teams ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;`,
			);
			return schema;
		}

		async function columns(schema: string) {
			const { rows } = await (await getTestPool()).query(
				`SELECT c.relname || '.' || a.attname || ' ' || a.attidentity::text AS fact
				   FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
				  WHERE c.relnamespace = $1::text::regnamespace
				    AND c.relname IN ('employees', 'teams') AND a.attnum > 0 AND NOT a.attisdropped
				  ORDER BY c.relname, a.attnum`,
				[schema],
			);
			return rows.map(({ fact }) => fact.trim());
		}

		const kept = (...names: readonly string[]) => [
			`The plan leaves alone what a schema file cannot declare: the identity of ${names.join(', ')}`,
		];

		it('keeps it, says so once, and applies the rest of the plan', async () => {
			const schema = await withIdentities();
			const applied = await apply(
				schema,
				`{ employees: { ${ID}, area: { type: 'text', nullable: true } }, teams: { ${ID} } }`,
			);
			expect(applied.outcome).toBe('completed');
			expect(applied.plan.sql).toContain('ADD COLUMN "area" TEXT;');
			expect(applied.plan.sql).not.toContain('IDENTITY');
			expect(applied.plan.warnings).toEqual(
				kept('"employees"."id"', '"teams"."id"'),
			);
			expect(await columns(schema)).toEqual([
				'employees.id d',
				'employees.area',
				'teams.id a',
			]);

			const removal = await apply(
				schema,
				`{ employees: { ${ID} }, teams: { ${ID} } }`,
				true,
			);
			expect(removal.plan.sql).toContain('DROP COLUMN "area";');
			expect(removal.plan.sql).not.toContain('IDENTITY');
		});

		it.each([false, true])(
			'says so when nothing else differs (dry run: %s)',
			async (dryRun) => {
				const schema = await withIdentities();
				const applied = await apply(
					schema,
					`{ employees: { ${ID} }, teams: { ${ID} } }`,
					dryRun,
				);
				expect(applied.plan).toMatchObject({
					proveKind: 'no-drift',
					persisted: false,
					warnings: kept('"employees"."id"', '"teams"."id"'),
				});
				expect(await columns(schema)).toEqual(['employees.id d', 'teams.id a']);
			},
		);

		it('names it in the output of the commands', async () => {
			const schema = await withIdentities();
			const path = `${process.cwd()}/.unit2164-${randomUUID()}.mjs`;
			schemaFiles.push(path);
			await writeFile(
				path,
				`import { schema } from '@dbsp/core';\nexport default schema({ employees: { ${ID}, area: { type: 'text', nullable: true } }, teams: { ${ID} } });\n`,
			);
			const db = process.env.DATABASE_URL!;
			const preview = (...format: string[]) =>
				executeCli(process.cwd(), [
					...['apply', '--db', db, '--schema-file', path],
					...['--schema', schema, '--dry-run', ...format],
				]);
			const [warning] = kept('"employees"."id"', '"teams"."id"');
			const text = preview();
			expect(text.status).toBe(0);
			expect(text.stdout).toContain('ADD COLUMN "area" TEXT;');
			expect(text.stdout).not.toContain('DROP IDENTITY');
			expect(
				text.stdout.split('\n').filter((line) => line.startsWith('Warning:')),
			).toEqual([`Warning: ${warning}`]);
			const { plan } = JSON.parse(preview('--format', 'json').stdout);
			expect(plan.warnings).toEqual([warning]);
			expect(JSON.stringify(plan)).not.toContain('DROP IDENTITY');

			const verified = executeCli(process.cwd(), [
				...['verify', '--db', db, '--schema', path],
				...['--schema-name', schema, '--json'],
			]);
			expect(
				JSON.parse(verified.stdout).issues.filter(
					({ type }: { type: string }) => type === 'identity_mismatch',
				),
			).toMatchObject([
				{
					severity: 'warning',
					message:
						'Column "employees"."id" is an identity column, which a schema file cannot declare',
				},
				{
					severity: 'warning',
					message:
						'Column "teams"."id" is an identity column, which a schema file cannot declare',
				},
			]);
		});

		it('changes the type of its column and keeps it', async () => {
			const { schema } = await fixture();
			const pool = await getTestPool();
			// `teams` has a column of the same name without an identity.
			const badge = (type: string) =>
				`{ employees: { ${ID}, badge: '${type}' }, teams: { ${ID}, badge: '${type}' } }`;
			// A column added after its table: dbsp can change its type.
			for (const source of [
				`{ employees: { ${ID} }, teams: { ${ID} } }`,
				badge('integer'),
			])
				expect((await apply(schema, source)).outcome).toBe('completed');
			await pool.query(
				`ALTER TABLE ${quote(schema)}.employees ALTER COLUMN badge ADD GENERATED ALWAYS AS IDENTITY`,
			);
			const refused = await apply(schema, badge('bigint'));
			expect(refused.outcome).toBe('destructive-authority-refused');
			const applied = await apply(schema, badge('bigint'), false, [
				`destructive-plan-accepted:${refused.planDigest}`,
			]);
			expect(applied).toMatchObject({
				outcome: 'completed',
				plan: { warnings: kept('"employees"."badge"') },
			});
			expect(await columns(schema)).toEqual([
				'employees.id',
				'employees.badge a',
				'teams.id',
				'teams.badge',
			]);
			expect(
				(
					await pool.query(
						`SELECT data_type FROM information_schema.columns
						  WHERE table_schema = $1 AND column_name = 'badge'`,
						[schema],
					)
				).rows,
			).toEqual([{ data_type: 'bigint' }, { data_type: 'bigint' }]);
		});

		it('does not call the identity of a replaced table kept', async () => {
			const schema = await withIdentities();
			const applied = await apply(
				schema,
				`{ employees: { ${ID} }, teams: { ${ID} } }, { employees: { replace: true } }`,
				true,
			);
			expect(applied.plan.proveKind).toBe('proven');
			expect(applied.plan.warnings).toEqual(kept('"teams"."id"'));
		});
	});

	describe('a stored plan whose creation another declaration made (#1998)', () => {
		/** Plans or applies the schema module `body`, where `$S` is the test schema. */
		async function applySource(schema: string, body: string, yes: boolean) {
			const path = `${process.cwd()}/.unit1998-${randomUUID()}.mjs`;
			schemaFiles.push(path);
			await writeFile(
				path,
				`import { schema, ref } from '@dbsp/core';\nexport default ${body.replaceAll('$S', schema)};\n`,
			);
			const pool = await getTestPool();
			return runNoArgumentApply(
				{ db: process.env.DATABASE_URL!, schemaFile: path, schema, yes },
				async () => yes,
				(runId, options) => runApply(runId, options, pool),
			);
		}

		async function replay(planA: {
			readonly runId: string | null;
			readonly planDigest: string | null;
		}) {
			return runApply(
				planA.runId!,
				{ db: process.env.DATABASE_URL!, planDigest: planA.planDigest! },
				await getTestPool(),
			);
		}

		/** The constraints, sequences and their positions, tables, the rows of `t` and hstore of `schema`, its ledger events and the database's extension events. */
		async function state(schema: string) {
			const pool = await getTestPool();
			const live = await pool.query(
				`SELECT 'c ' || conname || ' ' || pg_get_constraintdef(oid) AS fact FROM pg_constraint
				   WHERE connamespace = $1::text::regnamespace AND contype <> 'n'
				 UNION ALL SELECT 's ' || sequencename || ' increment ' || increment_by || ' at ' || coalesce(last_value::text, 'start') FROM pg_sequences WHERE schemaname = $1::text
				 UNION ALL SELECT 't ' || tablename FROM pg_tables WHERE schemaname = $1::text AND tablename NOT LIKE 'dbsp_%'
				 UNION ALL SELECT 'e ' || extname || ' in ' || extnamespace::regnamespace FROM pg_extension WHERE extname = 'hstore'
				 ORDER BY 1`,
				[schema],
			);
			const events = await pool.query(
				`SELECT count(*)::int AS events FROM ${quote(schema)}.dbsp_ledger_event`,
			);
			// An extension's ledger is the database's, not the schema's.
			const ledger = await pool.query(
				`SELECT to_regclass('dbsp_meta.dbsp_ledger_event') IS NOT NULL AS present`,
			);
			const databaseEvents = ledger.rows[0].present
				? await pool.query(
						`SELECT count(*)::int AS events FROM dbsp_meta.dbsp_ledger_event WHERE address_kind = 'extension'`,
					)
				: { rows: [{ events: 0 }] };
			const rows = live.rows.some((row) => row.fact === 't t')
				? (
						await pool.query(
							`SELECT to_jsonb(t)::text AS row FROM ${quote(schema)}.t ORDER BY 1`,
						)
					).rows.map((row) => row.row as string)
				: [];
			return {
				live: live.rows.map((row) => row.fact as string),
				rows,
				events: events.rows[0].events as number,
				databaseEvents: databaseEvents.rows[0].events as number,
			};
		}

		const declaredOtherwise = (address: string) => ({
			outcome: 'execution-failed',
			result: {
				outcome: 'execution-failed',
				detail: expect.stringMatching(
					new RegExp(
						`^creation claim \\S+ refuses occupied live address ${address}: another declaration created it; this stored plan's declaration differs\\. Plan again: a new plan does nothing where the database already matches\\.$`,
					),
				),
			},
		});

		const emp = `employees: { id: { type: 'integer', primaryKey: true }, code: 'text', kind: 'text', area: 'text' }`;
		const dept = `departments: { a: { type: 'integer', primaryKey: true }, b: { type: 'integer', primaryKey: true } }, staff: { id: { type: 'integer', primaryKey: true }, a: { type: 'integer', nullable: true }, b: { type: 'integer', nullable: true } }`;
		const fk = (options: string) =>
			`schema({ ${dept} }, { staff: { foreignKeys: [ref('departments', { columns: ['a', 'b'], references: ['a', 'b'], name: 'staff_dept'${options} })] } })`;
		const uq = (options: string) =>
			`schema({ ${emp} }, { employees: { uniqueConstraints: [{ name: 'employees_code_kind', columns: ['code', 'kind']${options} }] } })`;
		const table = (columns: string) => `schema({ ${emp}, t: { ${columns} } })`;
		const sequence = (options: string) =>
			`schema({ ${emp} }, {}, {}, { sequences: { s: { ${options} } } })`;
		const extension = (schema: string) =>
			`schema({ ${emp} }, {}, {}, { extensions: [{ name: 'hstore', schema: '${schema}' }] })`;

		afterEach(async () => {
			await (await getTestPool()).query(
				'DROP EXTENSION IF EXISTS hstore, citext',
			);
		});

		const ac1Rows = [
			[
				'AC1/unique-include',
				'employees_code_kind',
				`schema({ ${emp} })`,
				uq(`, include: ['area']`),
				uq(''),
			],
			[
				'AC1/unique-nulls-not-distinct',
				'employees_code_kind',
				`schema({ ${emp} })`,
				uq(', nullsNotDistinct: true'),
				uq(''),
			],
			[
				'AC1/unique-deferrable',
				'employees_code_kind',
				`schema({ ${emp} })`,
				uq(', deferrable: true'),
				uq(''),
			],
			[
				'AC1/fk-match-full',
				'staff_dept',
				`schema({ ${dept} })`,
				fk(`, match: 'FULL'`),
				fk(''),
			],
			[
				'AC1/fk-set-null-columns',
				'staff_dept',
				`schema({ ${dept} })`,
				fk(`, onDelete: 'SET NULL', onDeleteColumns: ['b']`),
				fk(`, onDelete: 'SET NULL'`),
			],
			[
				'AC1/fk-cascade',
				'staff_dept',
				`schema({ ${dept} })`,
				fk(`, onDelete: 'CASCADE'`),
				fk(''),
			],
			[
				'AC1/table-primary-key',
				't',
				`schema({ ${emp} })`,
				table(`a: { type: 'integer', primaryKey: true }, b: 'integer'`),
				table(`a: 'integer', b: { type: 'integer', primaryKey: true }`),
			],
			[
				'AC1/table-inline-unique',
				't',
				`schema({ ${emp} })`,
				table(
					`id: { type: 'integer', primaryKey: true }, b: { type: 'text', unique: true }`,
				),
				table(`id: { type: 'integer', primaryKey: true }, b: 'text'`),
			],
			[
				'AC1/column-inline-unique',
				'x',
				`schema({ ${emp} })`,
				`schema({ employees: { id: { type: 'integer', primaryKey: true }, code: 'text', kind: 'text', area: 'text', x: { type: 'text', unique: true } } })`,
				`schema({ employees: { id: { type: 'integer', primaryKey: true }, code: 'text', kind: 'text', area: 'text', x: 'text' } })`,
			],
			[
				'AC1/sequence-increment',
				's',
				`schema({ ${emp} })`,
				sequence('incrementBy: 5'),
				sequence('incrementBy: 1'),
			],
			[
				'AC1/extension-schema',
				'hstore',
				`schema({ ${emp} })`,
				extension('public'),
				extension('$S'),
			],
		] as const;

		it.each(ac1Rows)(
			'%s: refuses the replay and changes nothing',
			async (_name, address, base, declarationA, declarationB) => {
				const { schema } = await fixture();
				expect((await applySource(schema, base, true)).outcome).toBe(
					'completed',
				);
				const planA = await applySource(schema, declarationA, false);
				expect(planA.outcome).toBe('confirmation-required');
				expect((await applySource(schema, declarationB, true)).outcome).toBe(
					'completed',
				);
				// Data the refusal must keep: a row of t, a position of s.
				const pool = await getTestPool();
				if (address === 't')
					await pool.query(
						`INSERT INTO ${quote(schema)}.t SELECT * FROM json_populate_record(NULL::${quote(schema)}.t, '{"id": 1, "a": 1, "b": 1}')`,
					);
				if (address === 's')
					await pool.query(`SELECT nextval($1)`, [`${quote(schema)}.s`]);
				const before = await state(schema);
				if (address === 't') expect(before.rows).toHaveLength(1);

				expect(await replay(planA)).toMatchObject(declaredOtherwise(address));
				expect(await state(schema)).toEqual(before);
			},
		);

		const modelModule = (enums: string) =>
			[
				"import { ModelIRImpl, schema } from '@dbsp/core';",
				'const named = (items) => new Map(items.map((item) => [item.name, item]));',
				`const tags = { name: 'tags', columns: [{ name: 'id', type: 'integer', nullable: false }], foreignKeys: [], indexes: [] };`,
				`const model = new ModelIRImpl(named([tags]), new Map(), named(${enums}), undefined, undefined);`,
				'export default { ...schema({}), model };',
			].join('\n');
		// A table whose partition configuration the second declaration changes.
		const irModule = (fields: string) =>
			[
				"import { ModelIRImpl, schema } from '@dbsp/core';",
				'const named = (items) => new Map(items.map((item) => [item.name, item]));',
				`const parts = { name: 'parts', columns: [{ name: 'id', type: 'integer', nullable: false }], foreignKeys: [], indexes: [], ...${fields} };`,
				'const model = new ModelIRImpl(named([parts]), new Map(), new Map(), undefined, undefined);',
				'export default { ...schema({}), model };',
			].join('\n');
		const parentsAndKids = (kids: string) =>
			`schema({ parents: { id: { type: 'integer', primaryKey: true } }${kids} })`;
		// Each creation kind and conditional rendering of AC6: the declarations A
		// of AC1 and the creations they leave out.
		const sampleRows: readonly (readonly [string, string, string])[] = [
			...ac1Rows.map(
				([name, , base, declarationA]) => [name, base, declarationA] as const,
			),
			[
				'AC6/enum-labels',
				modelModule('[]'),
				modelModule(`[{ name: 'mood', values: ['happy', 'sad'] }]`),
			],
			[
				'AC6/table-with-automatic-index',
				parentsAndKids(''),
				parentsAndKids(
					`, kids: { id: { type: 'integer', primaryKey: true }, parentId: ref('parents', { as: 'parent' }) }`,
				),
			],
			[
				'AC6/authored-index',
				`schema({ ${emp} })`,
				`schema({ ${emp} }, { employees: { indexes: [{ name: 'employees_code', columns: ['code'] }] } })`,
			],
			[
				'AC6/check',
				`schema({ ${emp} })`,
				`schema({ ${emp} }, { employees: { checkConstraints: [{ name: 'employees_id_positive', expression: 'id > 0' }] } })`,
			],
			[
				'AC6/standalone-primary-key',
				table(`a: 'integer', b: 'integer'`),
				table(`a: { type: 'integer', primaryKey: true }, b: 'integer'`),
			],
			[
				'AC6/replacement-create',
				irModule('{}'),
				irModule(
					`{ partition: { strategy: 'RANGE', columns: ['id'] }, replace: true }`,
				),
			],
			[
				'AC6/mixed',
				`schema({ ${dept} })`,
				`schema({ departments: { a: { type: 'integer', primaryKey: true }, b: { type: 'integer', primaryKey: true } }, staff: { id: { type: 'integer', primaryKey: true }, a: { type: 'integer', nullable: true }, b: { type: 'integer', nullable: true }, z: 'text' }, extra: { id: { type: 'integer', primaryKey: true } } }, { staff: { foreignKeys: [ref('departments', { columns: ['a', 'b'], references: ['a', 'b'], name: 'staff_dept' })] } }, {}, { extensions: [{ name: 'hstore', schema: '$S' }] })`,
			],
			[
				'AC6/column-unique-addition',
				table(`id: { type: 'integer', primaryKey: true }, b: 'text'`),
				table(
					`id: { type: 'integer', primaryKey: true }, b: { type: 'text', unique: true }`,
				),
			],
		];

		it('AC6/samples AC6/two-databases: plans each creation sample with the recorded digest, on two databases', async () => {
			const pool = await getTestPool();
			const otherDatabase = `dbsp_1998_${randomUUID().replaceAll('-', '')}`;
			await pool.query(`CREATE DATABASE ${quote(otherDatabase)}`);
			const otherUrl = new URL(process.env.DATABASE_URL!);
			otherUrl.pathname = `/${otherDatabase}`;
			const other = new pg.Pool({ connectionString: otherUrl.href, max: 2 });
			const digests: Record<string, (readonly [string, unknown])[][]> = {};
			try {
				for (const [target, url] of [
					[pool, process.env.DATABASE_URL!],
					[other, otherUrl.href],
				] as const) {
					for (const [
						index,
						[name, base, declarationA],
					] of sampleRows.entries()) {
						// A fixed name, since the digest holds the schema: a schema left
						// by an earlier run makes CREATE SCHEMA fail, rather than being
						// dropped here.
						const schema = `unit1998_sample_${index}`;
						await target.query(`CREATE SCHEMA ${quote(schema)}`);
						if (target === pool) schemas.push(schema);
						await runPgReinitializePreflight({
							pool: target,
							schemas: [schema],
							declarations: {
								version: 1,
								digest: `sample-${schema}`,
								declarations: [],
							},
							writeAdoptionFile: async () => {},
						});
						const plan = async (body: string, yes: boolean) => {
							const path = `${process.cwd()}/.unit1998-${randomUUID()}.mjs`;
							schemaFiles.push(path);
							await writeFile(
								path,
								body.startsWith('import ')
									? body
									: `import { schema, ref } from '@dbsp/core';\nexport default ${body.replaceAll('$S', schema)};\n`,
							);
							return runNoArgumentApply(
								{ db: url, schemaFile: path, schema, yes },
								async () => yes,
								(runId, options) => runApply(runId, options, target),
							);
						};
						expect((await plan(base, true)).outcome).toBe('completed');
						const planA = await plan(declarationA, false);
						const steps = await target.query(
							`SELECT step->'address'->>'name' AS name, step->'creationDigest' AS digest FROM dbsp_meta.${DBSP_TRANSITION_RUN_PLAN_TABLE} p, jsonb_array_elements(p.plan->'steps') step WHERE p.run_id = $1 AND step ? 'creationDigest' ORDER BY (step->>'order')::int`,
							[planA.runId],
						);
						digests[name] = [
							...(digests[name] ?? []),
							steps.rows.map((row) => [row.name, row.digest] as const),
						];
						if (name === 'AC1/extension-schema' || name === 'AC6/mixed')
							await target.query('DROP EXTENSION IF EXISTS hstore');
					}
				}
			} finally {
				await other.end();
				// A closed connection leaves the server a moment later; a forced drop
				// would kill it while its client ends and raise an unhandled error.
				for (let attempt = 0; attempt < 100; attempt += 1) {
					const { rows } = await pool.query(
						'SELECT count(*)::int AS open FROM pg_catalog.pg_stat_activity WHERE datname = $1',
						[otherDatabase],
					);
					if (rows[0].open === 0) break;
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				await pool.query(`DROP DATABASE ${quote(otherDatabase)}`);
			}
			// Recorded with format 1, and 2 for a CHECK: a change to one rendering without a format
			// change fails here. Each row is planned on two databases.
			const RECORDED_DIGESTS = {
				'AC1/unique-include': [
					[
						[
							'employees_code_kind',
							{
								format: 1,
								digest:
									'1c9968ee3a67be56384092b887a6bf002b63951d99d48abe0e974f8ab0de675d',
							},
						],
					],
					[
						[
							'employees_code_kind',
							{
								format: 1,
								digest:
									'1c9968ee3a67be56384092b887a6bf002b63951d99d48abe0e974f8ab0de675d',
							},
						],
					],
				],
				'AC1/unique-nulls-not-distinct': [
					[
						[
							'employees_code_kind',
							{
								format: 1,
								digest:
									'95e562baf0dce267b2000fe86b931de312aeda7700da010f0c38c36e14186e60',
							},
						],
					],
					[
						[
							'employees_code_kind',
							{
								format: 1,
								digest:
									'95e562baf0dce267b2000fe86b931de312aeda7700da010f0c38c36e14186e60',
							},
						],
					],
				],
				'AC1/unique-deferrable': [
					[
						[
							'employees_code_kind',
							{
								format: 1,
								digest:
									'ceaaa30dac29f4a9530e040c69228f50efe51d6a6282969a605748613064c79f',
							},
						],
					],
					[
						[
							'employees_code_kind',
							{
								format: 1,
								digest:
									'ceaaa30dac29f4a9530e040c69228f50efe51d6a6282969a605748613064c79f',
							},
						],
					],
				],
				'AC1/fk-match-full': [
					[
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'66b46b9221d7672b2aaa5cae564ad342e1117876d75e10fc342be24bff2780c0',
							},
						],
					],
					[
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'66b46b9221d7672b2aaa5cae564ad342e1117876d75e10fc342be24bff2780c0',
							},
						],
					],
				],
				'AC1/fk-set-null-columns': [
					[
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'681b767f7f40be2791b077fe9c6030a7248de9fb511a7080bf5af2e7e8db81dc',
							},
						],
					],
					[
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'681b767f7f40be2791b077fe9c6030a7248de9fb511a7080bf5af2e7e8db81dc',
							},
						],
					],
				],
				'AC1/fk-cascade': [
					[
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'8f13641274b75ccde76e0274bd168ec9428b775578f92cafd1702962b5521cab',
							},
						],
					],
					[
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'8f13641274b75ccde76e0274bd168ec9428b775578f92cafd1702962b5521cab',
							},
						],
					],
				],
				'AC1/table-primary-key': [
					[
						[
							't',
							{
								format: 1,
								digest:
									'52a3b4704a285d4b02db324982e1550b16a11747718a8bd89814212e7d78fdeb',
							},
						],
					],
					[
						[
							't',
							{
								format: 1,
								digest:
									'52a3b4704a285d4b02db324982e1550b16a11747718a8bd89814212e7d78fdeb',
							},
						],
					],
				],
				'AC1/table-inline-unique': [
					[
						[
							't',
							{
								format: 1,
								digest:
									'99b02ef1ae786c4f1a2cd4a8bf2b732444f590a81ff38991df6c0073d9b6838a',
							},
						],
					],
					[
						[
							't',
							{
								format: 1,
								digest:
									'99b02ef1ae786c4f1a2cd4a8bf2b732444f590a81ff38991df6c0073d9b6838a',
							},
						],
					],
				],
				'AC1/column-inline-unique': [
					[
						[
							'x',
							{
								format: 1,
								digest:
									'a344fd561b1ffd94033f8b432f2c32d651cd7839c5804f1c7dd869eab9ae33f4',
							},
						],
					],
					[
						[
							'x',
							{
								format: 1,
								digest:
									'a344fd561b1ffd94033f8b432f2c32d651cd7839c5804f1c7dd869eab9ae33f4',
							},
						],
					],
				],
				'AC1/sequence-increment': [
					[
						[
							's',
							{
								format: 1,
								digest:
									'c74012f7288ce4e3e8a89d4ab58ca235e4df0b416d778e881e72515abc67663f',
							},
						],
					],
					[
						[
							's',
							{
								format: 1,
								digest:
									'c74012f7288ce4e3e8a89d4ab58ca235e4df0b416d778e881e72515abc67663f',
							},
						],
					],
				],
				'AC1/extension-schema': [
					[
						[
							'hstore',
							{
								format: 1,
								digest:
									'f7c96e010ce32ed00d40fbd8ec7e868f2440b351134f1bb16b112cb2b374a6ba',
							},
						],
					],
					[
						[
							'hstore',
							{
								format: 1,
								digest:
									'f7c96e010ce32ed00d40fbd8ec7e868f2440b351134f1bb16b112cb2b374a6ba',
							},
						],
					],
				],
				'AC6/enum-labels': [
					[
						[
							'mood',
							{
								format: 1,
								digest:
									'7586383063eeb0f68ec96337dc29416141d7a6369fa5961ab01dfc72ee8cca40',
							},
						],
					],
					[
						[
							'mood',
							{
								format: 1,
								digest:
									'7586383063eeb0f68ec96337dc29416141d7a6369fa5961ab01dfc72ee8cca40',
							},
						],
					],
				],
				'AC6/table-with-automatic-index': [
					[
						[
							'kids',
							{
								format: 1,
								digest:
									'bf6ab261392346a1b73efc00a983f3de9f02d9d6e9428c99e57f4434ea275fef',
							},
						],
						[
							'fk_kids_parentId',
							{
								format: 1,
								digest:
									'd52ea15f1c2ff1e231db57b3f269c025dbb6f89a35482116d5f14b023f5b134d',
							},
						],
					],
					[
						[
							'kids',
							{
								format: 1,
								digest:
									'bf6ab261392346a1b73efc00a983f3de9f02d9d6e9428c99e57f4434ea275fef',
							},
						],
						[
							'fk_kids_parentId',
							{
								format: 1,
								digest:
									'd52ea15f1c2ff1e231db57b3f269c025dbb6f89a35482116d5f14b023f5b134d',
							},
						],
					],
				],
				'AC6/authored-index': [
					[
						[
							'employees_code',
							{
								format: 1,
								digest:
									'8fef6df4aab9be0d13b79bdd0d6459f693203bce9873c02a8807fef85405f0e9',
							},
						],
					],
					[
						[
							'employees_code',
							{
								format: 1,
								digest:
									'8fef6df4aab9be0d13b79bdd0d6459f693203bce9873c02a8807fef85405f0e9',
							},
						],
					],
				],
				'AC6/check': [
					[
						[
							'employees_id_positive',
							{
								format: 2,
								digest:
									'19450a36be115a041f3fd57b81d99ffa74bf76a3b5a0e9838cd2a1105050647b',
							},
						],
					],
					[
						[
							'employees_id_positive',
							{
								format: 2,
								digest:
									'19450a36be115a041f3fd57b81d99ffa74bf76a3b5a0e9838cd2a1105050647b',
							},
						],
					],
				],
				'AC6/standalone-primary-key': [
					[
						[
							'pk_t',
							{
								format: 1,
								digest:
									'52aff34663193aa793bcca78aefe44b8ed5441178f50b4752fc0079c3e6d97bf',
							},
						],
					],
					[
						[
							'pk_t',
							{
								format: 1,
								digest:
									'52aff34663193aa793bcca78aefe44b8ed5441178f50b4752fc0079c3e6d97bf',
							},
						],
					],
				],
				'AC6/replacement-create': [
					[
						[
							'parts',
							{
								format: 1,
								digest:
									'8b139f3c2a3a260b9e1dc713bb5feb331ab034293dc74a39ed8d8a7051622791',
							},
						],
					],
					[
						[
							'parts',
							{
								format: 1,
								digest:
									'8b139f3c2a3a260b9e1dc713bb5feb331ab034293dc74a39ed8d8a7051622791',
							},
						],
					],
				],
				'AC6/mixed': [
					[
						[
							'hstore',
							{
								format: 1,
								digest:
									'729ff5fa48281691b884aa0e774b5e552f929ebe6c5c6c4475f2bcc8359e233e',
							},
						],
						[
							'extra',
							{
								format: 1,
								digest:
									'8b60b1dda9abec48933bc8d376d05b2615f3ddae3a0b6a113d5b575d17e36282',
							},
						],
						[
							'z',
							{
								format: 1,
								digest:
									'81be0efecb26fe3c971099b83cf69134c060716cfe688c4fd2dae7399df3c7a0',
							},
						],
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'1ae01d42a19ee6898384eaecdbf53235d65521465feca1107632419f20c0f262',
							},
						],
					],
					[
						[
							'hstore',
							{
								format: 1,
								digest:
									'729ff5fa48281691b884aa0e774b5e552f929ebe6c5c6c4475f2bcc8359e233e',
							},
						],
						[
							'extra',
							{
								format: 1,
								digest:
									'8b60b1dda9abec48933bc8d376d05b2615f3ddae3a0b6a113d5b575d17e36282',
							},
						],
						[
							'z',
							{
								format: 1,
								digest:
									'81be0efecb26fe3c971099b83cf69134c060716cfe688c4fd2dae7399df3c7a0',
							},
						],
						[
							'staff_dept',
							{
								format: 1,
								digest:
									'1ae01d42a19ee6898384eaecdbf53235d65521465feca1107632419f20c0f262',
							},
						],
					],
				],
				'AC6/column-unique-addition': [
					[
						[
							't_b_key',
							{
								format: 1,
								digest:
									'cef5a7fbc6adbd7af1d93038cd12df4dd30fc2e7f41a253639582b2050c871d6',
							},
						],
					],
					[
						[
							't_b_key',
							{
								format: 1,
								digest:
									'cef5a7fbc6adbd7af1d93038cd12df4dd30fc2e7f41a253639582b2050c871d6',
							},
						],
					],
				],
			};
			expect(digests).toEqual(RECORDED_DIGESTS);
		});

		it.each([
			['AC2/unique', `schema({ ${emp} })`, uq('')],
			['AC2/fk', `schema({ ${dept} })`, fk('')],
			[
				'AC2/table',
				`schema({ ${emp} })`,
				table(`id: { type: 'integer', primaryKey: true }, b: 'text'`),
			],
			['AC2/sequence', `schema({ ${emp} })`, sequence('incrementBy: 5')],
			['AC2/extension', `schema({ ${emp} })`, extension('public')],
		] as const)(
			'%s: completes the replay of the same declaration without an entry',
			async (_name, base, declaration) => {
				// A also creates zz_later (an index, or a CHECK after a foreign key) after
				// the shared creation; B does not, so the replay must go on after its
				// skip to create it.
				const later = `indexes: [{ name: 'zz_later', columns: ['id'] }]`;
				const declarationA = declaration.includes('uniqueConstraints: [')
					? declaration.replace(
							'{ employees: { uniqueConstraints:',
							`{ employees: { ${later}, uniqueConstraints:`,
						)
					: declaration.includes("name: 'staff_dept' })]")
						? declaration.replace(
								"name: 'staff_dept' })]",
								"name: 'staff_dept' })], checkConstraints: [{ name: 'zz_later', expression: 'id > 0' }]",
							)
						: declaration.includes('}, {}, {}, {')
							? declaration.replace(
									'}, {}, {}, {',
									`}, { employees: { ${later} } }, {}, {`,
								)
							: `${declaration.slice(0, -1)}, { employees: { ${later} } })`;
				const { schema } = await fixture();
				expect((await applySource(schema, base, true)).outcome).toBe(
					'completed',
				);
				// B creates other objects first, so the shared creation has another
				// step key in each plan.
				const planA = await applySource(schema, declarationA, false);
				expect(planA.outcome).toBe('confirmation-required');
				const planB = await applySource(
					schema,
					declaration.includes('{ sequences: ') ||
						declaration.includes('{ extensions: ')
						? declaration
								.replace('{ sequences: { ', '{ sequences: { aa: {}, ')
								.replace(
									'{ extensions: [',
									"{ extensions: [{ name: 'citext', schema: 'public' }, ",
								)
						: declaration.replace(
								'schema({ ',
								"schema({ aa: { id: { type: 'integer', primaryKey: true } }, ab: { id: { type: 'integer', primaryKey: true } }, ",
							),
					true,
				);
				expect(planB.outcome).toBe('completed');
				const keys = await (await getTestPool()).query(
					`SELECT p.run_id = $1 AS a, step->>'stepKey' AS key, step->'address'->>'name' AS name
					   FROM dbsp_meta.${DBSP_TRANSITION_RUN_PLAN_TABLE} p, jsonb_array_elements(p.plan->'steps') step
					  WHERE p.run_id IN ($1, $2) AND step ? 'creationDigest' AND step->'address'->>'name' NOT IN ('aa', 'ab', 'citext', 'zz_later')`,
					[planA.runId, planB.runId],
				);
				expect(keys.rows).toHaveLength(2);
				expect(keys.rows[0].name).toBe(keys.rows[1].name);
				expect(keys.rows[0].key).not.toBe(keys.rows[1].key);
				const order = await (await getTestPool()).query(
					`SELECT step->'address'->>'name' AS name, (step->>'order')::int AS position
					   FROM dbsp_meta.${DBSP_TRANSITION_RUN_PLAN_TABLE} p, jsonb_array_elements(p.plan->'steps') step
					  WHERE p.run_id = $1 AND step->'address'->>'name' IN ($2, 'zz_later')`,
					[planA.runId, keys.rows[0].name],
				);
				const position = (name: string) =>
					order.rows.find((row) => row.name === name)?.position;
				expect(position('zz_later')).toBeGreaterThan(
					position(keys.rows[0].name),
				);
				const laterPresent = async () =>
					(
						await (
							await getTestPool()
						).query(
							`SELECT to_regclass($1) IS NOT NULL OR EXISTS (SELECT FROM pg_constraint WHERE conname = 'zz_later' AND connamespace = $2::regnamespace) AS present`,
							[`${quote(schema)}.zz_later`, quote(schema)],
						)
					).rows[0].present;
				expect(await laterPresent()).toBe(false);

				expect(await replay(planA)).toEqual({
					outcome: 'completed',
					runId: planA.runId,
					result: { outcome: 'completed' },
				});
				expect(await laterPresent()).toBe(true);
			},
		);

		it('AC5/automatic-index: keeps an automatic index read automatic and an authored one authored, and replays both without an entry', async () => {
			const { schema } = await fixture();
			const kids = (extra: string) =>
				`kids: { id: { type: 'integer', primaryKey: true }, b: 'text', parent_id: ${extra} }`;
			const parents = `parents: { id: { type: 'integer', primaryKey: true } }`;
			expect(
				(
					await applySource(
						schema,
						`schema({ ${parents}, ${kids(`'integer'`)} })`,
						true,
					)
				).outcome,
			).toBe('completed');
			const declaration = `schema({ ${parents}, ${kids(`ref('parents')`)} }, { kids: { indexes: [{ name: 'kids_b', columns: ['b'] }] } })`;
			const planA = await applySource(schema, declaration, false);
			expect(planA.outcome).toBe('confirmation-required');
			expect((await applySource(schema, declaration, true)).outcome).toBe(
				'completed',
			);
			const intents = await (await getTestPool()).query(
				`SELECT address_name AS name, declared FROM ${quote(schema)}.dbsp_ledger_event
				  WHERE address_kind = 'index' AND event_kind = 'intent' ORDER BY address_name`,
			);
			expect(
				intents.rows.map((row) => [
					row.name,
					row.declared?.declaration?.automaticForeignKeyIndex ?? null,
					Object.keys(row.declared ?? {}).sort(),
				]),
			).toEqual([
				[
					'idx_kids_parent_id',
					true,
					['declaration', 'postconditionVersion', 'targetBinding'],
				],
				['kids_b', null, ['creationDigest', 'creationDigestFormat']],
			]);

			expect(await replay(planA)).toEqual({
				outcome: 'completed',
				runId: planA.runId,
				result: { outcome: 'completed' },
			});
			// The planner's index reader keeps the automatic index automatic and the
			// authored one, whose intent records a creation digest, authored.
			const history = await lookupIndexHistory(
				await getTestPool(),
				schema,
				undefined,
				['kids'],
			);
			expect({
				managed: [...history.managed].sort(),
				authored: [...history.authored].sort(),
			}).toEqual({
				managed: ['["kids","idx_kids_parent_id"]', '["kids","kids_b"]'],
				authored: ['["kids","kids_b"]'],
			});
		});

		it('AC3/recreated-from-managed: compares a replay with the creation that re-created the object', async () => {
			const { schema } = await fixture();
			expect(
				(await applySource(schema, `schema({ ${emp} })`, true)).outcome,
			).toBe('completed');
			const planA = await applySource(
				schema,
				sequence('incrementBy: 5'),
				false,
			);
			// The first creation declares another increment: only the creation
			// that re-created the object counts.
			expect(
				(await applySource(schema, sequence('incrementBy: 1'), true)).outcome,
			).toBe('completed');
			await (await getTestPool()).query(`DROP SEQUENCE ${quote(schema)}.s`);
			expect(
				(await applySource(schema, sequence('incrementBy: 5'), true)).outcome,
			).toBe('completed');

			expect(await replay(planA)).toEqual({
				outcome: 'completed',
				runId: planA.runId,
				result: { outcome: 'completed' },
			});
		});

		it('AC3/altered: keeps the catalogue answer over an altered object and names the skipped creation', async () => {
			const { schema } = await fixture();
			expect(
				(await applySource(schema, `schema({ ${emp} })`, true)).outcome,
			).toBe('completed');
			const planA = await applySource(
				schema,
				sequence('incrementBy: 5'),
				false,
			);
			expect(
				(await applySource(schema, sequence('incrementBy: 5'), true)).outcome,
			).toBe('completed');
			expect(
				(await applySource(schema, sequence('incrementBy: 7'), true)).outcome,
			).toBe('completed');

			expect(await replay(planA)).toEqual({
				outcome: 'completed',
				runId: planA.runId,
				result: {
					outcome: 'completed',
					unverified: [
						{ stepKey: 'generator:0', reason: 'record-without-digest' },
					],
				},
			});
		});

		it('AC6/binding: records the stored step creation digest on its creation claim', async () => {
			const { schema } = await fixture();
			expect(
				(await applySource(schema, `schema({ ${emp} })`, true)).outcome,
			).toBe('completed');
			const applied = await applySource(
				schema,
				sequence('incrementBy: 5'),
				true,
			);
			expect(applied.outcome).toBe('completed');
			const pool = await getTestPool();
			const stored = await pool.query(
				`SELECT plan -> 'steps' -> 0 -> 'creationDigest' AS digest
				   FROM dbsp_meta.dbsp_transition_run_plan WHERE run_id = $1`,
				[applied.runId],
			);
			const recorded = await pool.query(
				`SELECT declared FROM ${quote(schema)}.dbsp_ledger_event
				  WHERE address_kind = 'sequence' AND address_name = 's' AND event_kind = 'intent'`,
			);
			expect(stored.rows).toEqual([
				{
					digest: {
						format: 1,
						digest: expect.stringMatching(/^[0-9a-f]{64}$/),
					},
				},
			]);
			expect(recorded.rows).toEqual([
				{
					declared: {
						creationDigestFormat: stored.rows[0].digest.format,
						creationDigest: stored.rows[0].digest.digest,
					},
				},
			]);
		});

		it('AC8: refuses a sequence declared without a default another declaration set, then plans nothing for it', async () => {
			const { schema } = await fixture();
			expect(
				(await applySource(schema, `schema({ ${emp} })`, true)).outcome,
			).toBe('completed');
			const planA = await applySource(schema, sequence(''), false);
			expect(
				(await applySource(schema, sequence('incrementBy: 1'), true)).outcome,
			).toBe('completed');

			expect(await replay(planA)).toMatchObject(declaredOtherwise('s'));
			const again = await applySource(schema, sequence(''), false);
			expect(again).toMatchObject({
				outcome: 'not-executable',
				runId: null,
				planDigest: null,
				plan: { compareKind: 'no-drift', persisted: false },
			});
			// Nothing to run: no manifest step and no SQL.
			expect(again.plan.plan?.steps ?? []).toEqual([]);
			expect(again.plan.sql ?? '').toBe('');

			// The command says the same: nothing to do, nothing stored, no SQL.
			const path = `${process.cwd()}/.unit1998-${randomUUID()}.mjs`;
			schemaFiles.push(path);
			await writeFile(
				path,
				`import { schema, ref } from '@dbsp/core';\nexport default ${sequence('')};\n`,
			);
			const output = vi
				.spyOn(console, 'log')
				.mockImplementation(() => undefined);
			const previousExitCode = process.exitCode;
			try {
				process.exitCode = undefined;
				await applyCommand.parseAsync(
					[
						'--db',
						process.env.DATABASE_URL!,
						'--schema-file',
						path,
						'--schema',
						schema,
						'--format',
						'json',
					],
					{ from: 'user' },
				);
				expect(output).toHaveBeenCalledTimes(1);
				const document = JSON.parse(String(output.mock.calls[0]?.[0]));
				expect(document).toMatchObject({
					outcome: 'not-executable',
					exitCode: 0,
					plan: {
						compareKind: 'no-drift',
						proveKind: 'no-drift',
						persisted: false,
						runId: null,
						planDigest: null,
					},
				});
				expect(document).not.toHaveProperty('runId');
				expect(document.plan.plan?.steps ?? []).toEqual([]);
				expect(document.plan.sql).toBeUndefined();
				expect(process.exitCode).toBe(0);
			} finally {
				output.mockRestore();
				process.exitCode = previousExitCode;
			}
		});
	});

	describe('ledger writes for a run that is gone', () => {
		const replacement = { targetContextDigest: 'replacement-context' };

		/** An original run holding an intent, in a transaction that `client` can still roll back. */
		async function openOriginal(client: pg.PoolClient): Promise<StoredRun> {
			const { database: databaseId } = await fixture();
			const stored = persistedIntentFixture(databaseId);
			await createPgTransitionRunPersister(await getTestPool()).persist(
				persistedIntentFixture(databaseId).run,
				intentPlan,
			);
			await client.query('BEGIN');
			await createPgTransitionRunPersister(client).persist(
				stored.run,
				intentPlan,
			);
			await appendIntent(client, stored.record);
			return stored;
		}

		async function onClient(
			work: (client: pg.PoolClient, pool: pg.Pool) => Promise<void>,
		): Promise<void> {
			const pool = await getTestPool();
			const client = await pool.connect();
			try {
				await work(client, pool);
			} finally {
				await client.query('ROLLBACK').finally(() => client.release());
			}
		}

		it.each(eventWrites)(
			'refuses a $name when a run without events took its ID',
			async ({ write, changed }) =>
				onClient(async (client, pool) => {
					const stored = await openOriginal(client);
					const { runId } = stored.run;
					const { executor, state } = interruptedExecutor(client, async () => {
						await client.query('ROLLBACK');
						await createPgTransitionRunPersister(pool).persist(
							{ ...stored.run, ...replacement },
							intentPlan,
						);
					});
					await expect(write(executor, stored)).rejects.toThrow(
						new Error(changed(runId)),
					);
					expect(state.interrupted).toBe(true);
					expect(await storedEvents(runId)).toEqual([]);
				}),
		);

		it.each(eventWrites)(
			'keeps the documented bound of a $name when the replacement has its own intent',
			async ({ write, event, byId, changed }) =>
				onClient(async (client, pool) => {
					const stored = await openOriginal(client);
					const { runId } = stored.run;
					const { executor, state } = interruptedExecutor(client, async () => {
						await client.query('ROLLBACK');
						const run = { ...stored.run, ...replacement };
						await createPgTransitionRunPersister(pool).persist(run, intentPlan);
						await appendIntent(pool, { ...stored.record, run });
					});
					const intent = {
						event: 'intent',
						seq: '1',
						context: 'replacement-context',
					};
					if (byId) {
						await write(executor, stored);
						expect(await storedEvents(runId)).toEqual([
							intent,
							{ event, seq: '2', context: 'replacement-context' },
						]);
					} else {
						await expect(write(executor, stored)).rejects.toThrow(
							new Error(changed(runId)),
						);
						expect(await storedEvents(runId)).toEqual([intent]);
					}
					expect(state.interrupted).toBe(true);
				}),
		);

		it.each(eventWrites)(
			'refuses a $name for a removed run without aborting the open transaction',
			async ({ write, changed, missing }) =>
				onClient(async (client) => {
					const stored = await openOriginal(client);
					const { runId } = stored.run;
					const { executor, state } = interruptedExecutor(client, async () => {
						await client.query('ROLLBACK');
						await client.query('BEGIN; SAVEPOINT opened');
					});
					const refusal: unknown = await write(executor, stored).catch(
						(error: unknown) => error,
					);
					expect(refusal).toEqual(new Error(changed(runId)));
					expect(refusal).not.toHaveProperty('code');
					expect(state.interrupted).toBe(true);
					await expect(
						client.query('SELECT 1 AS answer'),
					).resolves.toMatchObject({ rows: [{ answer: 1 }] });
					await expect(write(client, stored)).rejects.toThrow(
						new Error(missing(runId)),
					);
					// Fails if a refusal ended the caller's transaction.
					await client.query('RELEASE SAVEPOINT opened');
					await client.query('COMMIT');
					expect(await storedEvents(runId)).toEqual([]);
				}),
		);

		it.each(eventWrites)(
			'writes a $name after the intent of its run',
			async ({ write, event, byId }) =>
				onClient(async (client, pool) => {
					const stored = await openOriginal(client);
					await client.query('COMMIT');
					await write(client, stored);
					const { runId } = stored.run;
					const rows = await pool.query(
						`SELECT event, seq, step_id, operation_ref, record FROM ${intentJournalTable} WHERE run_id = $1 AND seq > 1`,
						[runId],
					);
					const intent = {
						runId,
						stepId: 'native-intent',
						operation: stored.record.operation,
						recordedAt: '2026-12-19T00:00:00.123456Z',
					};
					expect(rows.rows).toEqual([
						{
							event,
							seq: '2',
							step_id: 'native-intent',
							operation_ref: 'postgresql:native-intent-fixture',
							record:
								event === 'completion'
									? {
											runId,
											stepId: 'native-intent',
											committedWithDdl: true,
											recordedAt: '2026-12-19T00:00:01.000Z',
										}
									: {
											intent: byId ? intent : { ...intent, run: stored.run },
											outcome: 'guard-failed',
											observedOutcome: {
												stepId: 'native-intent',
												observations: [],
												recordedAt: '2026-12-19T00:00:02.000Z',
											},
											recovery: [],
										},
						},
					]);
				}),
		);

		it('accepts a completion after an identical replay of its run', async () =>
			onClient(async (client, pool) => {
				const stored = await openOriginal(client);
				const { executor, state } = interruptedExecutor(client, async () => {
					await client.query('ROLLBACK');
					await createPgTransitionRunPersister(pool).persist(
						stored.run,
						intentPlan,
					);
				});
				await writeCompletion(executor, stored);
				expect(state.interrupted).toBe(true);
				expect(await storedEvents(stored.run.runId)).toEqual([
					{ event: 'completion', seq: '1', context: 'native-intent-fixture' },
				]);
			}));

		it('accepts the metadata read back from a run stored with microseconds', async () =>
			onClient(async (client, pool) => {
				const stored = await openOriginal(client);
				await client.query('COMMIT');
				const { run } = await readTransitionJournal(pool, stored.run.runId, {
					ensure: false,
				});
				expect(run.startedAt).toBe('2026-12-19T00:00:00.123Z');
				const readBack = { run, record: { ...stored.record, run } };
				await writeCompletion(client, readBack);
				await writeObservation(client, readBack);
				expect(
					(await storedEvents(run.runId)).map(({ event }) => event),
				).toEqual(['intent', 'completion', 'observed']);
			}));

		it('removes a completion with the transaction that wrote it', async () =>
			onClient(async (client) => {
				const stored = await openOriginal(client);
				await client.query('COMMIT');
				await client.query('BEGIN');
				await writeCompletion(client, stored);
				await expect(
					client.query(
						`SELECT event FROM ${intentJournalTable} WHERE run_id = $1 ORDER BY seq`,
						[stored.run.runId],
					),
				).resolves.toMatchObject({
					rows: [{ event: 'intent' }, { event: 'completion' }],
				});
				await client.query('ROLLBACK');
				expect(
					(await storedEvents(stored.run.runId)).map(({ event }) => event),
				).toEqual(['intent']);
			}));

		it('writes by ID under column grants that hide every other column', async () =>
			onClient(async (client, pool) => {
				const stored = await openOriginal(client);
				await client.query('COMMIT');
				const roleName = `dbsp_event_${randomUUID().replaceAll('-', '')}`;
				const role = quote(roleName);
				const byId = eventWrites.filter((candidate) => candidate.byId);
				await pool.query(`CREATE ROLE ${role} NOLOGIN`);
				try {
					await pool.query(`
						GRANT USAGE ON SCHEMA dbsp_meta TO ${role};
						GRANT SELECT (run_id), UPDATE (run_id) ON dbsp_meta.dbsp_transition_run TO ${role};
						GRANT SELECT (run_id) ON dbsp_meta.dbsp_transition_run_plan TO ${role};
						GRANT SELECT (run_id, seq), INSERT ON ${intentJournalTable} TO ${role};
					`);
					await client.query(`SET ROLE ${role}`);
					for (const { write } of byId) await write(client, stored);
					await client.query('RESET ROLE');
					expect(
						(await storedEvents(stored.run.runId)).map(({ event }) => event),
					).toEqual(['intent', 'completion', 'observed']);
					// With the run, a role that cannot read its metadata is refused.
					await client.query(`SET ROLE ${role}`);
					for (const write of [writeCompletion, writeObservation])
						await expect(write(client, stored)).rejects.toMatchObject({
							code: '42501',
						});
					await client.query('RESET ROLE');
					expect(await storedEvents(stored.run.runId)).toHaveLength(3);
					for (const { event, write } of byId) {
						await client.query('BEGIN');
						await client.query(`
							ALTER TABLE ${intentJournalTable} ENABLE ROW LEVEL SECURITY;
							CREATE POLICY ${quote(`${roleName}_visible`)} ON ${intentJournalTable}
								FOR SELECT TO ${role} USING (seq < 4);
							CREATE POLICY ${quote(`${roleName}_append`)} ON ${intentJournalTable}
								FOR INSERT TO ${role} WITH CHECK (true);
							SET LOCAL ROLE ${role};
						`);
						await write(client, stored);
						await expect(
							client.query(
								`SELECT max(seq) AS seq FROM ${intentJournalTable} WHERE run_id = $1`,
								[stored.run.runId],
							),
						).resolves.toMatchObject({ rows: [{ seq: '3' }] });
						await client.query('RESET ROLE');
						await expect(
							client.query(
								`SELECT event FROM ${intentJournalTable} WHERE run_id = $1 AND seq = 4`,
								[stored.run.runId],
							),
						).resolves.toMatchObject({ rows: [{ event }] });
						await client.query('ROLLBACK');
					}
				} finally {
					await client.query('ROLLBACK; RESET ROLE');
					await pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
				}
			}));

		it('appends with the privileges the guide lists', async () =>
			onClient(async (client, pool) => {
				const { database: databaseId } = await fixture();
				const stored = persistedIntentFixture(databaseId);
				await createPgTransitionRunPersister(pool).persist(
					stored.run,
					intentPlan,
				);
				const role = quote(`dbsp_append_${randomUUID().replaceAll('-', '')}`);
				await pool.query(`CREATE ROLE ${role} NOLOGIN`);
				try {
					await pool.query(`
						GRANT USAGE ON SCHEMA dbsp_meta TO ${role};
						GRANT UPDATE (run_id), SELECT (run_id, plan_digest, target_context_digest,
							database_id, core_version, replayability, started_at)
							ON dbsp_meta.dbsp_transition_run TO ${role};
						GRANT SELECT (run_id, bound_run_id) ON dbsp_meta.dbsp_transition_run_plan TO ${role};
						GRANT SELECT (run_id) ON ${intentJournalTable} TO ${role};
						GRANT SELECT (run_id, seq), INSERT ON ${authorizationTable} TO ${role};
					`);
					await client.query(`SET ROLE ${role}`);
					await writeAuthorization(client, stored);
					await client.query('RESET ROLE');
					expect(await storedAuthorizations(stored.run.runId)).toHaveLength(1);
					await pool.query(`
						REVOKE ALL ON ${authorizationTable} FROM ${role};
						GRANT SELECT (run_id, seq), INSERT ON ${intentJournalTable} TO ${role};
					`);
					await client.query(`SET ROLE ${role}`);
					await appendIntent(client, stored.record);
					await writeCompletion(client, stored);
					await writeObservation(client, stored);
					await client.query('RESET ROLE');
					expect(
						(await storedEvents(stored.run.runId)).map(({ event }) => event),
					).toEqual(['intent', 'completion', 'observed']);
				} finally {
					await client.query('RESET ROLE');
					await pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
				}
			}));

		it.each(eventWrites)(
			'requires an earlier event of the run from a $name only when the run is not given',
			async ({ write, event, byId, changed }) =>
				onClient(async (client, pool) => {
					const other = await openOriginal(client);
					await client.query('COMMIT');
					const stored = persistedIntentFixture(other.run.databaseId);
					const { runId } = stored.run;
					await createPgTransitionRunPersister(pool).persist(
						stored.run,
						intentPlan,
					);
					expect(await storedEvents(other.run.runId)).toHaveLength(1);
					if (byId) {
						await expect(write(client, stored)).rejects.toThrow(
							new Error(changed(runId)),
						);
						expect(await storedEvents(runId)).toEqual([]);
					} else {
						await write(client, stored);
						expect(await storedEvents(runId)).toEqual([
							{ event, seq: '1', context: 'native-intent-fixture' },
						]);
					}
				}),
		);

		it.each(
			[
				{ kind: 'completion', write: writeCompletion },
				{ kind: 'observation', write: writeObservation },
				{ kind: 'authorization', write: writeAuthorization },
			].flatMap((kind) =>
				runChanges.map((scenario) => ({
					...kind,
					scenario,
					name: scenario.name,
				})),
			),
		)(
			'refuses a $kind when $name changes before the writing statement',
			async ({ write, scenario }) =>
				onClient(async (client, pool) => {
					const { database: databaseId } = await fixture();
					const stored = persistedIntentFixture(databaseId);
					const { run } = stored;
					const persister = createPgTransitionRunPersister(pool);
					const { planChange } = scenario;
					if (planChange === undefined) {
						await client.query('BEGIN');
						await createPgTransitionRunPersister(client).persist(
							run,
							intentPlan,
						);
					} else {
						await persister.persist(run, intentPlan);
					}
					const { executor, state } = interruptedExecutor(client, async () => {
						if (planChange === undefined) {
							await client.query('ROLLBACK');
							const plan = scenario.replacementPlan ?? intentPlan;
							await persister.persist(
								{
									...run,
									...scenario.change,
									planDigest: transitionPlanDigest(plan),
								},
								plan,
							);
							return;
						}
						const changedPlan = await pool.query(
							planChange === 'delete'
								? 'DELETE FROM dbsp_meta.dbsp_transition_run_plan WHERE run_id = $1'
								: "UPDATE dbsp_meta.dbsp_transition_run_plan SET bound_run_id = 'replacement-binding' WHERE run_id = $1",
							[run.runId],
						);
						expect(changedPlan.rowCount).toBe(1);
					});
					await expect(write(executor, stored)).rejects.toThrow(
						new Error(runChanged(run.runId)),
					);
					expect(state.interrupted).toBe(true);
					expect(await storedEvents(run.runId)).toEqual([]);
					expect(await storedAuthorizations(run.runId)).toEqual([]);
				}),
		);

		it.each(eventWrites.filter(({ byId }) => byId))(
			'refuses a $name when the plan is deleted before the writing statement',
			async ({ write, changed }) =>
				onClient(async (client, pool) => {
					const stored = await openOriginal(client);
					const { runId } = stored.run;
					await client.query('COMMIT');
					const { executor, state } = interruptedExecutor(client, async () => {
						await pool.query(
							'DELETE FROM dbsp_meta.dbsp_transition_run_plan WHERE run_id = $1',
							[runId],
						);
					});
					await expect(write(executor, stored)).rejects.toThrow(
						new Error(changed(runId)),
					);
					expect(state.interrupted).toBe(true);
					expect((await storedEvents(runId)).map(({ event }) => event)).toEqual(
						['intent'],
					);
				}),
		);

		it.each(eventWrites.filter(({ byId }) => !byId))(
			'refuses a $name when another run held the ID before the append began',
			async ({ write }) =>
				onClient(async (client, pool) => {
					const { database: databaseId } = await fixture();
					const stored = persistedIntentFixture(databaseId);
					await createPgTransitionRunPersister(pool).persist(
						{ ...stored.run, ...replacement },
						intentPlan,
					);
					await expect(write(client, stored)).rejects.toThrow(
						new Error(
							`dbsp transition run ${stored.run.runId} already exists with different metadata`,
						),
					);
					expect(await storedEvents(stored.run.runId)).toEqual([]);
				}),
		);

		it.each(['removed', 'replaced', 'replaced by a run with an event'])(
			'refuses the authorization of a run that was %s',
			async (change) =>
				onClient(async (client, pool) => {
					const { database: databaseId } = await fixture();
					const stored = persistedIntentFixture(databaseId);
					await client.query('BEGIN');
					await createPgTransitionRunPersister(client).persist(
						stored.run,
						intentPlan,
					);
					const { executor, state } = interruptedExecutor(client, async () => {
						await client.query('ROLLBACK');
						if (change === 'removed') return;
						const run = { ...stored.run, ...replacement };
						await createPgTransitionRunPersister(pool).persist(run, intentPlan);
						if (change !== 'replaced')
							await appendIntent(pool, { ...stored.record, run });
					});
					await expect(writeAuthorization(executor, stored)).rejects.toThrow(
						new Error(runChanged(stored.run.runId)),
					);
					expect(state.interrupted).toBe(true);
					expect(await storedAuthorizations(stored.run.runId)).toEqual([]);
				}),
		);

		it.each([
			{
				name: 'an intent',
				write: (async (executor, { record }) =>
					appendIntent(executor, record)) satisfies LedgerWrite,
			},
			{ name: 'a completion', write: writeCompletion },
			{ name: 'an observation', write: writeObservation },
		])('authorizes a run repeatedly until it has $name', async ({ write }) =>
			onClient(async (client, pool) => {
				const { database: databaseId } = await fixture();
				const stored = persistedIntentFixture(databaseId);
				const { runId } = stored.run;
				await createPgTransitionRunPersister(pool).persist(
					stored.run,
					intentPlan,
				);
				const other = persistedIntentFixture(databaseId);
				await createPgTransitionRunPersister(pool).persist(
					other.run,
					intentPlan,
				);
				await appendIntent(pool, other.record);
				await writeAuthorization(client, stored);
				await writeAuthorization(client, stored);
				const approval = {
					policy: [{ class: 'user-blast-radius' }],
					grants: [{ assumptionId: 'assumption', grant: 0 }],
					digest: 'approval',
				};
				const twice = [
					{ seq: '1', ...approval },
					{ seq: '2', ...approval },
				];
				expect(await storedAuthorizations(runId)).toEqual(twice);
				await write(client, stored);
				await expect(writeAuthorization(client, stored)).rejects.toThrow(
					new Error(
						`dbsp transition run ${runId} already has step-attempt events and cannot be authorized`,
					),
				);
				expect(await storedAuthorizations(runId)).toEqual(twice);
			}),
		);

		it('refuses an authorization when its run gets an event after the opening', async () =>
			onClient(async (client, pool) => {
				const { database: databaseId } = await fixture();
				const stored = persistedIntentFixture(databaseId);
				const { runId } = stored.run;
				await createPgTransitionRunPersister(pool).persist(
					stored.run,
					intentPlan,
				);
				const { executor, state } = interruptedExecutor(client, () =>
					appendIntent(pool, stored.record),
				);
				await expect(writeAuthorization(executor, stored)).rejects.toThrow(
					new Error(
						`dbsp transition run ${runId} already has step-attempt events and cannot be authorized`,
					),
				);
				expect(state.interrupted).toBe(true);
				expect(await storedAuthorizations(runId)).toEqual([]);
			}));

		it('refuses an authorization that does not name the opened run before any statement', async () =>
			onClient(async (client, pool) => {
				const { database: databaseId } = await fixture();
				const opened = persistedIntentFixture(databaseId);
				const named = persistedIntentFixture(databaseId);
				for (const { run } of [opened, named])
					await createPgTransitionRunPersister(pool).persist(run, intentPlan);
				const handle = await openPgTransitionJournalRun(
					client,
					opened.run.runId,
				);
				const sent = vi.spyOn(client, 'query');
				try {
					await expect(
						appendTransitionAuthorization(handle, authorizationOf(named.run)),
					).rejects.toThrow(
						new Error('dbsp transition authorization run id mismatch'),
					);
					await expect(
						appendTransitionAuthorization(
							// @ts-expect-error A copy of the handle is not the opened run.
							{ ...handle },
							authorizationOf(opened.run),
						),
					).rejects.toThrow(
						new Error(
							'dbsp transition journal authorization requires an opened run',
						),
					);
					expect(sent).not.toHaveBeenCalled();
				} finally {
					sent.mockRestore();
				}
				expect(await storedAuthorizations(opened.run.runId)).toEqual([]);
				expect(await storedAuthorizations(named.run.runId)).toEqual([]);
			}));
	});

	it('SC-68 / OBL-GEN-ATTEMPT1 mutation: killing a generator after its durable reservation leaves both recorded retries discoverable by run id', async () => {
		const { schema, database: databaseId } = await fixture();
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${quote(schema)}.interrupted_generator (id integer)`,
		);
		const address = tableAddress(schema, databaseId, 'interrupted_generator');
		await adopt(address);
		const plan = generatorPlan(
			{
				kind: 'drop_table',
				table: address.name,
				classification: 'removal',
				details: 'drop interrupted_generator',
				statements: [`DROP TABLE ${quote(schema)}.${quote(address.name)}`],
			},
			databaseId,
			schema,
		);
		const runId = `dbsp-generator-${randomUUID()}`;
		const planDigest = transitionPlanDigest(plan);
		const run = {
			runId,
			planDigest,
			targetContextDigest: 'fixture',
			databaseId,
			coreVersion: 'fixture',
			startedAt: new Date().toISOString(),
			replayability: 'non-replayable-generator-removal' as const,
		};
		await createPgTransitionRunPersister(pool).persist(run, plan);
		const step = plan.steps[0]!;
		if (!isNormalizedManagedStep(step))
			throw new Error('generator plan step is not normalized');
		const plannedClaimKey = step.plannedClaimKeys[0]!;
		const executionId = `dbsp.generator.execution.${randomUUID()}`;
		const retryExecutionId = `dbsp.generator.execution.${randomUUID()}`;
		const journalRun = await openPgTransitionJournalRun(pool, runId);
		for (const recordedExecutionId of [executionId, retryExecutionId])
			await appendIntentJournal(journalRun, {
				run,
				runId,
				executionId: recordedExecutionId,
				stepId: `dbsp.generator.attempt:${recordedExecutionId}`,
				operation: {
					ref: 'dbsp.generator.attempt',
					operationKind: {
						artifact: {
							id: semanticArtifactId('dbsp.postgresql.generator'),
							version: '1',
						},
						name: 'GeneratorAttempt',
					},
					payload: { executionId: recordedExecutionId },
				},
				recordedAt: new Date().toISOString(),
			});
		const claimId = outcomeClaimId(executionId, plannedClaimKey, address);
		const opened = await openFixtureOutcomeClaim(pool, {
			claimId,
			executionId,
			plannedClaimKey,
			address,
			claimKind: 'retire-intent',
			statements: step.statementBundle.statements.map(
				(statement) => statement.sql,
			),
			reservations: [
				{
					address,
					claimKind: 'retire-intent',
					executionId,
					rootClaimId: claimId,
					homeLedger: { scope: 'schema', schema },
				},
			],
		});
		expect(opened.kind).toBe('admitted-outcome-claim');
		await expect(
			runReconcile(runId, { db: 'postgres://fixture' }, pool),
		).resolves.toMatchObject({
			outcome: 'reconcile-completed',
			runId,
			addresses: [expect.objectContaining({ name: address.name })],
		});
		await expect(
			pool.query(
				`SELECT event_kind FROM ${quote(schema)}.dbsp_ledger_event WHERE event_id = $1`,
				[`${claimId}:reconcile:${runId}`],
			),
		).resolves.toMatchObject({ rows: [{ event_kind: 'refused' }] });
		await expect(
			pool.query<{ execution_id: string }>(
				`SELECT record ->> 'executionId' AS execution_id FROM dbsp_meta.${DBSP_TRANSITION_JOURNAL_TABLE} WHERE run_id = $1 AND event = 'intent' ORDER BY seq`,
				[runId],
			),
		).resolves.toMatchObject({
			rows: [{ execution_id: executionId }, { execution_id: retryExecutionId }],
		});
	});
});
