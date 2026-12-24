import { transitionPlanDigest } from '@dbsp/core/internal';
import type {
	DurableIntentRecord,
	NormalizedManagedStep,
	PhysicalOperation,
	ProvenPlanShape,
	StepJournal,
	TransactionalCompletionRecord,
	TransitionRunMetadata,
} from '@dbsp/types';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createTestTransitionSession } from './__fixtures__/transition-session.js';
import { semanticArtifactId } from './ids.js';
import {
	appendCompletionJournal,
	appendIntentJournal,
	appendObservedJournal,
	appendTransitionAuthorization,
	createPgTransitionRunPersister,
	openPgTransitionJournalRun,
	readTransitionJournal,
	readTransitionRunIdsForExecutionIds,
	reserveTransitionJournalRun,
	type TransitionJournalQueryable,
	TransitionRunIdentityMismatchError,
} from './journal.js';
import { createAlterColumnSetNotNullOperationRuntime } from './operations/alter-column-set-not-null.js';
import { createAlterTableAddCheckOperationRuntime } from './operations/alter-table-add-check.js';
import { createAlterTypeAddValueOperationRuntime } from './operations/alter-type-add-value.js';
import { createAttachLogicalIdentityOperationRuntime } from './operations/attach-logical-identity.js';
import { createCreateUniqueIndexConcurrentlyOperationRuntime } from './operations/create-unique-index-concurrently.js';
import { createManualSqlOperationRuntime } from './operations/manual-sql.js';

const operation: PhysicalOperation = {
	ref: 'postgresql:mock',
	operationKind: {
		artifact: {
			id: semanticArtifactId('dbsp.postgresql.operations.pg18'),
			version: '0.1.0',
		},
		name: 'Mock',
	},
	payload: {},
};

const plan = {
	observations: [],
	claims: [],
	assumptions: [],
	preconditions: [],
	segments: [],
	steps: [],
	postconditions: [],
	persisted: true,
} as unknown as ProvenPlanShape;

const managedAddress = {
	scope: 'schema' as const,
	engine: 'postgresql' as const,
	database: 'db',
	schema: 'public',
	kind: 'table' as const,
	name: 'orders',
};

function managedPlan(step: NormalizedManagedStep): ProvenPlanShape {
	return {
		observations: [],
		claims: [],
		assumptions: [],
		preconditions: [],
		segments: [],
		steps: [step],
		postconditions: [],
		generator: { kind: 'schema-differ-generator', changes: [] },
	} as unknown as ProvenPlanShape;
}

function managedStep(
	overrides: Partial<NormalizedManagedStep>,
): NormalizedManagedStep {
	return {
		stepKey: 'generator:0',
		order: 0,
		segmentId: 'generator:0',
		dependencyOrder: [],
		address: managedAddress,
		claimKind: 'intent',
		plannedClaimKeys: ['generator:0:root'],
		statementBundle: { statements: [{ ordinal: 0, sql: 'SELECT 1' }] },
		classification: 'non-destructive',
		requiresVacancy: false,
		replayPolicy: 'recorded',
		...overrides,
	};
}

function run(): TransitionRunMetadata {
	return {
		runId: 'run:journal',
		planDigest: transitionPlanDigest(plan),
		targetContextDigest: 'context-digest',
		databaseId: 'database-id',
		coreVersion: '0.1.0',
		replayability: 'replayable',
		startedAt: '2026-07-17T00:00:00.000Z',
	};
}

class FakeJournalExecutor implements TransitionJournalQueryable {
	readonly runs = new Map<string, Record<string, unknown>>();
	readonly plans = new Map<string, Record<string, unknown>>();
	readonly events: Record<string, unknown>[] = [];
	readonly authorizations: Record<string, unknown>[] = [];
	readonly sql: string[] = [];
	readonly queryLog: {
		readonly sql: string;
		readonly params: readonly unknown[];
	}[] = [];
	readonly shapeOverrides = new Map<string, Record<string, unknown>>();
	runUpsertAttempts = 0;
	refuseIntentWrite = false;

	tableShape(table: string): Record<string, unknown> {
		const override = this.shapeOverrides.get(table);
		if (override) {
			return override;
		}
		if (table === 'dbsp_transition_run') {
			return {
				relkind: 'r',
				columns: {
					run_id: { type: 'text', notNull: true },
					plan_digest: { type: 'text', notNull: true },
					target_context_digest: { type: 'text', notNull: true },
					database_id: { type: 'text', notNull: true },
					core_version: { type: 'text', notNull: true },
					replayability: { type: 'text', notNull: true },
					started_at: {
						type: 'timestamp with time zone',
						notNull: true,
					},
				},
				primary_key: ['run_id'],
				foreign_keys: [],
				checks: [],
			};
		}
		if (table === 'dbsp_transition_run_plan') {
			return {
				relkind: 'r',
				columns: {
					run_id: { type: 'text', notNull: true },
					bound_run_id: { type: 'text', notNull: true },
					plan: { type: 'jsonb', notNull: true },
				},
				primary_key: ['run_id'],
				foreign_keys: [
					{
						columns: ['run_id'],
						foreignSchema: 'dbsp_meta',
						foreignTable: 'dbsp_transition_run',
						foreignColumns: ['run_id'],
					},
				],
				checks: [],
			};
		}
		if (table === 'dbsp_transition_authorization') {
			return {
				relkind: 'r',
				columns: {
					run_id: { type: 'text', notNull: true },
					seq: { type: 'bigint', notNull: true },
					policy: { type: 'jsonb', notNull: true },
					grants: { type: 'jsonb', notNull: true },
					digest: { type: 'text', notNull: true },
					actor: { type: 'text', notNull: true },
					authorized_at: {
						type: 'timestamp with time zone',
						notNull: true,
					},
				},
				primary_key: ['run_id', 'seq'],
				foreign_keys: [
					{
						columns: ['run_id'],
						foreignSchema: 'dbsp_meta',
						foreignTable: 'dbsp_transition_run',
						foreignColumns: ['run_id'],
					},
				],
				checks: [],
			};
		}
		return {
			relkind: 'r',
			columns: {
				run_id: { type: 'text', notNull: true },
				seq: { type: 'bigint', notNull: true },
				event: { type: 'text', notNull: true },
				step_id: { type: 'text', notNull: true },
				operation_ref: { type: 'text', notNull: true },
				operation_kind: { type: 'jsonb', notNull: true },
				recorded_at: {
					type: 'timestamp with time zone',
					notNull: true,
				},
				record: { type: 'jsonb', notNull: true },
			},
			primary_key: ['run_id', 'seq'],
			foreign_keys: [
				{
					columns: ['run_id'],
					foreignSchema: 'dbsp_meta',
					foreignTable: 'dbsp_transition_run',
					foreignColumns: ['run_id'],
				},
			],
			checks: [
				"CHECK ((event = ANY (ARRAY['intent'::text, 'completion'::text, 'observed'::text])))",
			],
		};
	}

	async query(sql: string, params: readonly unknown[] = []) {
		this.sql.push(sql);
		this.queryLog.push({ sql, params });
		if (sql.startsWith('CREATE ')) {
			return { rows: [] };
		}
		if (sql.includes('dbsp_transition_journal_shape')) {
			return { rows: [this.tableShape(String(params[1]))] };
		}
		if (sql.includes('WITH ins_run AS')) {
			this.runUpsertAttempts += 1;
			const [
				run_id,
				plan_digest,
				target_context_digest,
				database_id,
				core_version,
				started_at,
			] = params;
			if (!this.runs.has(String(run_id))) {
				this.runs.set(String(run_id), {
					run_id,
					plan_digest,
					target_context_digest,
					database_id,
					core_version,
					replayability: 'replayable',
					started_at,
				});
				this.plans.set(String(run_id), {
					run_id,
					bound_run_id: params[6],
					plan: JSON.parse(String(params[7])) as unknown,
				});
			}
			return { rows: [] };
		}
		if (sql.includes('INSERT INTO "dbsp_meta"."dbsp_transition_run_plan"')) {
			const [runId, boundRunId, plan] = params;
			if (!this.plans.has(String(runId))) {
				this.plans.set(String(runId), {
					run_id: runId,
					bound_run_id: boundRunId,
					plan: JSON.parse(String(plan)) as unknown,
				});
			}
			return { rows: [] };
		}
		if (sql.includes(' AS plan_run_id,')) {
			const run = this.runs.get(String(params[0]));
			const plan = this.plans.get(String(params[0]));
			return {
				rows: run
					? [
							{
								...run,
								started_at_epoch: '1784246400.000000',
								plan_run_id: plan?.run_id ?? null,
								bound_run_id: plan?.bound_run_id ?? null,
							},
						]
					: [],
			};
		}
		if (
			sql.startsWith('SELECT ') &&
			sql.includes('FROM "dbsp_meta"."dbsp_transition_run_plan"')
		) {
			return {
				rows: [this.plans.get(String(params[0]))].filter(
					(row): row is Record<string, unknown> => row !== undefined,
				),
			};
		}
		if (sql.includes('INSERT INTO "dbsp_meta"."dbsp_transition_journal"')) {
			const [runId, event, stepId, operationRef, operationKind, record] =
				params;
			if (this.refuseIntentWrite && sql.endsWith('RETURNING 1 AS inserted'))
				return { rows: [] };
			if (!this.runs.has(String(runId))) return { rows: [] };
			const seq =
				this.events.filter((entry) => entry.run_id === runId).length + 1;
			this.events.push({
				run_id: runId,
				seq,
				event,
				step_id: stepId,
				operation_ref: operationRef,
				operation_kind: JSON.parse(String(operationKind)) as unknown,
				recorded_at: '2026-07-17T00:00:01.000Z',
				record: JSON.parse(String(record)) as unknown,
			});
			return { rows: [{ inserted: 1 }] };
		}
		if (sql.includes('INSERT INTO "dbsp_meta"."dbsp_transition_authorization"'))
			return {
				rows: [
					{
						outcome: this.events.some((event) => event.run_id === params[0])
							? 'attempted'
							: 'stored',
					},
				],
			};
		if (sql.includes('FROM "dbsp_meta"."dbsp_transition_authorization"')) {
			return {
				rows: this.authorizations.filter(
					(authorization) => authorization.run_id === params[0],
				),
			};
		}
		if (sql.includes('FROM "dbsp_meta"."dbsp_transition_run"')) {
			return {
				rows: [this.runs.get(String(params[0]))].filter(
					(row): row is Record<string, unknown> => row !== undefined,
				),
			};
		}
		if (sql.includes('FROM "dbsp_meta"."dbsp_transition_journal"')) {
			return {
				rows: this.events
					.filter((entry) => entry.run_id === params[0])
					.sort((left, right) => Number(left.seq) - Number(right.seq)),
			};
		}
		throw new Error(`unexpected SQL: ${sql}`);
	}
}

function asPool(executor: FakeJournalExecutor): Pool {
	return executor as unknown as Pool;
}

async function persistRun(
	executor: FakeJournalExecutor,
	metadata: TransitionRunMetadata,
): Promise<void> {
	await createPgTransitionRunPersister(asPool(executor)).persist(
		metadata,
		plan,
	);
}

describe('transition journal primitive', () => {
	it('maps intent and observed execution ids without creating the journal', async () => {
		const query = vi.fn(async (sql: string) => {
			if (sql.startsWith('SELECT to_regclass'))
				return {
					rows: [
						{
							journal: 'dbsp_transition_journal',
							plan: 'dbsp_transition_run_plan',
						},
					],
				};
			return {
				rows: [
					{ execution_id: 'execution:intent', run_id: 'run:intent' },
					{ execution_id: 'execution:observed', run_id: 'run:observed' },
				],
			};
		});

		await expect(
			readTransitionRunIdsForExecutionIds({ query }, [
				'execution:intent',
				'execution:observed',
			]),
		).resolves.toEqual(
			new Map([
				['execution:intent', ['run:intent']],
				['execution:observed', ['run:observed']],
			]),
		);
		expect(
			query.mock.calls.some(([sql]) => String(sql).startsWith('CREATE')),
		).toBe(false);
	});

	it('leaves every execution id unmapped when the journal table is absent', async () => {
		const query = vi.fn(async () => ({
			rows: [{ journal: null, plan: null }],
		}));

		await expect(
			readTransitionRunIdsForExecutionIds({ query }, ['execution:unknown']),
		).resolves.toEqual(new Map());
		expect(query).toHaveBeenCalledOnce();
	});
	it.each([
		[
			'adoption',
			managedPlan(
				managedStep({
					claimKind: 'adopt-intent',
					statementBundle: { statements: [] },
					lifecycle: { kind: 'adoption', shape: {} as never },
					selection: { kind: 'adoption', selector: 'table:orders' },
					expectedDeclaration: {
						value: { table: 'orders' },
						digest: 'declared',
					},
					expectedCatalogueIdentity: {
						engine: 'postgresql',
						format: 1,
						value: { oid: '42' },
					},
				}),
			),
		],
		['generator', managedPlan(managedStep({ requiresVacancy: true }))],
		[
			'removal',
			managedPlan(
				(() => {
					const { address: _address, ...step } = managedStep({
						closure: { root: managedAddress, members: [] },
						claimKind: 'retire-intent',
						classification: 'removal',
						replayPolicy: 'fresh-live-only',
					});
					return step as NormalizedManagedStep;
				})(),
			),
		],
		[
			'readdress',
			managedPlan(
				managedStep({
					claimKind: 'readdress-intent',
					classification: 'paired-readdress',
					selection: { kind: 'readdress', selector: 'table:orders' },
					lifecycle: {
						kind: 'readdress',
						declaration: {
							from: { database: 'db', name: 'orders' },
							to: { database: 'db', name: 'orders_archive' },
						},
					},
				}),
			),
		],
	] as const)(
		'is reflexive for a persisted %s managed plan',
		async (kind, value) => {
			const executor = new FakeJournalExecutor();
			const metadata = {
				...run(),
				runId: `run:reflexive:${kind}`,
				planDigest: transitionPlanDigest(value),
			};
			await createPgTransitionRunPersister(asPool(executor)).persist(
				metadata,
				value,
			);
			const loaded = await readTransitionJournal(executor, metadata.runId);
			expect(transitionPlanDigest(loaded.plan)).toBe(metadata.planDigest);
		},
	);

	it('SC-22: keeps the declaration digest stable across the jsonb plan round trip', async () => {
		const executor = new FakeJournalExecutor();
		const declarationPlan = {
			...plan,
			declarations: {
				version: 1 as const,
				declarations: [
					{
						address: {
							engine: 'postgresql',
							database: 'db',
							schema: 'public',
							kind: 'table',
							name: 'users',
						},
						fragment: { z: 1, a: { second: true, first: false } },
						digest: 'fragment-digest',
					},
				],
				digest: 'set-digest',
			},
		} as unknown as ProvenPlanShape;
		const metadata: TransitionRunMetadata = {
			...run(),
			runId: 'run:jsonb-declarations',
			planDigest: transitionPlanDigest(declarationPlan),
		};
		await createPgTransitionRunPersister(asPool(executor)).persist(
			metadata,
			declarationPlan,
		);
		const loaded = await readTransitionJournal(executor, metadata.runId);
		expect(transitionPlanDigest(loaded.plan)).toBe(metadata.planDigest);
		expect(loaded.plan.declarations).toEqual(declarationPlan.declarations);
	});

	it('reserves the persisted run row with a transaction-scoped lock for later append reuse', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(executor, metadata);
		const writesAfterPersist = executor.sql.length;

		await reserveTransitionJournalRun(executor, metadata.runId);

		expect(executor.sql.slice(writesAfterPersist)).toEqual([
			expect.stringContaining(
				'SELECT run_id FROM "dbsp_meta"."dbsp_transition_run" WHERE run_id = $1 FOR UPDATE',
			),
		]);
	});

	it('mutation: bypassing shape verification on an apply or recovery load reads a damaged journal', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(executor, metadata);
		executor.shapeOverrides.set('dbsp_transition_authorization', {
			...executor.tableShape('dbsp_transition_authorization'),
			foreign_keys: [],
		});

		await expect(
			readTransitionJournal(executor, metadata.runId, { ensure: false }),
		).rejects.toThrow(/authorization table foreign key drifted/);
	});

	it('OBL-RUN2 refuses authorization after a durable step event makes the run recover-only', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(executor, metadata);
		const journalRun = await openPgTransitionJournalRun(
			executor,
			metadata.runId,
		);
		await appendIntentJournal(journalRun, {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		});

		await expect(
			appendTransitionAuthorization(journalRun, {
				runId: metadata.runId,
				policy: [],
				grants: [],
				digest: 'digest',
				actor: 'operator',
				authorizedAt: '2026-07-17T00:00:00.000Z',
			}),
		).rejects.toThrow(/already has step-attempt events/);
	});

	it.each([
		['policy object', 'policy', {}],
		['policy scalar', 'policy', 'approval'],
		['grants object', 'grants', {}],
		['grants malformed parser text', 'grants', '{not-json'],
	] as const)(
		'mutation: coercing a %s authorization value to an empty list accepts a damaged approval row',
		async (_name, field, malformedValue) => {
			const executor = new FakeJournalExecutor();
			const metadata = run();
			await persistRun(executor, metadata);
			executor.authorizations.push({
				run_id: metadata.runId,
				policy: field === 'policy' ? malformedValue : [],
				grants: field === 'grants' ? malformedValue : [],
				digest: 'approval-digest',
				actor: 'operator',
				authorized_at: '2026-07-17 00:00:00+00',
			});

			await expect(
				readTransitionJournal(executor, metadata.runId),
			).rejects.toThrow(
				new RegExp(`authorization row has an invalid ${field}`),
			);
		},
	);

	it('appends and reads intent, completion, and observed rows with run metadata', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		const completion: TransactionalCompletionRecord = {
			runId: metadata.runId,
			stepId: 'step:mock',
			committedWithDdl: true,
			recordedAt: '2026-07-17T00:00:00.200Z',
		};
		const journal: StepJournal = {
			intent,
			outcome: 'completed',
			transactionalCompletion: completion,
			observedOutcome: {
				stepId: 'step:mock',
				observations: [],
				recordedAt: '2026-07-17T00:00:00.300Z',
			},
		};

		await persistRun(executor, metadata);
		const writesAfterPlanning = executor.sql.length;
		await appendIntentJournal(
			await openPgTransitionJournalRun(executor, metadata.runId),
			intent,
		);
		await appendCompletionJournal(executor, operation, completion);
		await appendObservedJournal(executor, journal);
		expect(
			executor.sql
				.slice(writesAfterPlanning)
				.some((sql) => sql.includes('CREATE SCHEMA IF NOT EXISTS "dbsp_meta"')),
		).toBe(false);

		const loaded = await readTransitionJournal(executor, metadata.runId);

		expect(loaded.run).toEqual(metadata);
		expect(loaded.plan).toEqual(plan);
		expect(loaded.events.map((event) => event.event)).toEqual([
			'intent',
			'completion',
			'observed',
		]);
		expect(loaded.events.map((event) => event.seq)).toEqual([1, 2, 3]);
		expect(loaded.events[0]?.record).toMatchObject({
			stepId: 'step:mock',
			operation,
		});
		expect(loaded.events.slice(1).map((event) => event.record)).toEqual([
			{
				runId: 'run:journal',
				stepId: 'step:mock',
				committedWithDdl: true,
				recordedAt: '2026-07-17T00:00:00.200Z',
			},
			{
				intent,
				outcome: 'completed',
				transactionalCompletion: {
					runId: 'run:journal',
					stepId: 'step:mock',
					committedWithDdl: true,
					recordedAt: '2026-07-17T00:00:00.200Z',
				},
				observedOutcome: {
					stepId: 'step:mock',
					observations: [],
					recordedAt: '2026-07-17T00:00:00.300Z',
				},
			},
		]);
		expect(
			executor.sql.some((sql) =>
				sql.includes('CREATE SCHEMA IF NOT EXISTS "dbsp_meta"'),
			),
		).toBe(true);
	});

	it('OBL-RUN7 refuses a stored-plan mutation between idempotent persists', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const persister = createPgTransitionRunPersister(asPool(executor));

		await persister.persist(metadata, plan);
		executor.plans.set(metadata.runId, {
			run_id: metadata.runId,
			bound_run_id: metadata.runId,
			plan: { ...plan, persisted: false },
		});
		await expect(persister.persist(metadata, plan)).rejects.toThrow(
			/different proven plan/,
		);
		expect(executor.runs.get(metadata.runId)).toBeDefined();
	});

	it('OBL-RUN7 refuses journal-column type drift before it persists a run', async () => {
		const executor = new FakeJournalExecutor();
		executor.shapeOverrides.set('dbsp_transition_journal', {
			...executor.tableShape('dbsp_transition_journal'),
			columns: {
				...(executor.tableShape('dbsp_transition_journal').columns as Record<
					string,
					Record<string, unknown>
				>),
				recorded_at: { type: 'text', notNull: true },
			},
		});
		await expect(persistRun(executor, run())).rejects.toThrow(
			/event journal table columns drifted/,
		);
		expect(executor.runs.size).toBe(0);
	});

	it('writes the run and plan with one autocommit statement, never a transaction', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();

		await createPgTransitionRunPersister(asPool(executor)).persist(
			metadata,
			plan,
		);

		expect(executor.runs.get(metadata.runId)).toBeDefined();
		expect(executor.plans.get(metadata.runId)?.plan).toEqual(plan);
		expect(executor.sql.some((sql) => sql.includes('WITH ins_run AS'))).toBe(
			true,
		);
		// `executor.sql` holds whole statements, so an equality-based
		// `not.toContain('BEGIN')` would only reject a statement that IS the word
		// and would pass `BEGIN TRANSACTION`, a leading comment, or a combined
		// statement — a test that reads as proof while proving nothing.
		expect(
			executor.sql.filter((sql) =>
				/\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i.test(sql),
			),
		).toEqual([]);
	});

	it('does not attach a plan to a legacy run and refuses to persist it', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		executor.runs.set(metadata.runId, {
			run_id: metadata.runId,
			plan_digest: metadata.planDigest,
			target_context_digest: metadata.targetContextDigest,
			database_id: metadata.databaseId,
			core_version: metadata.coreVersion,
			replayability: 'replayable',
			started_at: metadata.startedAt,
		});

		await expect(
			createPgTransitionRunPersister(asPool(executor)).persist(metadata, plan),
		).rejects.toThrow(/no persisted proven plan/);
		expect(executor.plans.get(metadata.runId)).toBeUndefined();
	});

	it('refuses retries with different metadata or plan', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const persister = createPgTransitionRunPersister(asPool(executor));
		await persister.persist(metadata, plan);

		const changedPlan = { ...plan, persisted: false } as ProvenPlanShape;
		await expect(
			persister.persist(
				{ ...metadata, planDigest: transitionPlanDigest(changedPlan) },
				changedPlan,
			),
		).rejects.toThrow(/different metadata/);
		await expect(
			persister.persist(
				{ ...metadata, startedAt: '2026-07-17T00:00:01.000Z' },
				plan,
			),
		).rejects.toThrow(/different metadata/);
	});

	it('refuses a mismatched plan digest before writing either row', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = { ...run(), planDigest: 'not-the-plan-digest' };

		await expect(
			createPgTransitionRunPersister(asPool(executor)).persist(metadata, plan),
		).rejects.toThrow(/digest does not match/);
		expect(executor.runUpsertAttempts).toBe(0);
		expect(executor.runs.size).toBe(0);
		expect(executor.plans.size).toBe(0);
	});

	it('fails closed when a run has no persisted plan row', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		executor.runs.set(metadata.runId, {
			run_id: metadata.runId,
			plan_digest: metadata.planDigest,
			target_context_digest: metadata.targetContextDigest,
			database_id: metadata.databaseId,
			core_version: metadata.coreVersion,
			replayability: 'replayable',
			started_at: metadata.startedAt,
		});

		await expect(
			readTransitionJournal(executor, metadata.runId),
		).rejects.toThrow(/no persisted proven plan and is non-resumable/);
	});

	it('OBL-RUN3 refuses a plan row whose durable bound run id differs from its key', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(executor, metadata);
		const stored = executor.plans.get(metadata.runId);
		if (!stored) throw new Error('expected persisted plan');
		executor.plans.set(metadata.runId, {
			...stored,
			bound_run_id: 'run:copied-from',
		});

		await expect(
			readTransitionJournal(executor, metadata.runId),
		).rejects.toThrow('bound id does not match');
	});

	it('fails closed on a corrupt replayability value instead of defaulting it to replayable', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(executor, metadata);
		const stored = executor.runs.get(metadata.runId);
		if (!stored) throw new Error('expected persisted run');
		executor.runs.set(metadata.runId, {
			...stored,
			replayability: 'tampered-non-replayable',
		});
		await expect(
			readTransitionJournal(executor, metadata.runId),
		).rejects.toThrow('invalid replayability');
	});

	it.each([{}, { observations: [] }])(
		'refuses a corrupt plan row before it can be resumed',
		async (corruptPlan) => {
			const executor = new FakeJournalExecutor();
			const metadata = run();
			executor.runs.set(metadata.runId, {
				run_id: metadata.runId,
				plan_digest: metadata.planDigest,
				target_context_digest: metadata.targetContextDigest,
				database_id: metadata.databaseId,
				core_version: metadata.coreVersion,
				replayability: 'replayable',
				started_at: metadata.startedAt,
			});
			executor.plans.set(metadata.runId, {
				run_id: metadata.runId,
				bound_run_id: metadata.runId,
				plan: corruptPlan,
			});

			await expect(
				readTransitionJournal(executor, metadata.runId),
			).rejects.toThrow(/invalid and non-resumable/);
		},
	);

	it('allocates the intent sequence from the guarded run row lock', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};

		await persistRun(executor, metadata);
		const start = executor.queryLog.length;
		await appendIntentJournal(
			await openPgTransitionJournalRun(executor, metadata.runId),
			intent,
		);

		expect(executor.queryLog.slice(start)).toEqual([
			{
				sql:
					'SELECT r.run_id, r.plan_digest, r.target_context_digest, r.database_id, ' +
					'r.core_version, r.replayability, r.started_at, ' +
					'EXTRACT(EPOCH FROM r.started_at)::text AS started_at_epoch, ' +
					'p.run_id AS plan_run_id, p.bound_run_id ' +
					'FROM "dbsp_meta"."dbsp_transition_run" r LEFT JOIN "dbsp_meta"."dbsp_transition_run_plan" p ' +
					'ON p.run_id = r.run_id WHERE r.run_id = $1',
				params: ['run:journal'],
			},
			{
				sql:
					'WITH run_lock AS MATERIALIZED (' +
					'SELECT r.run_id FROM "dbsp_meta"."dbsp_transition_run" r WHERE r.run_id = $1' +
					' AND r.plan_digest = $7 AND r.target_context_digest = $8' +
					' AND r.database_id = $9 AND r.core_version = $10' +
					' AND r.replayability = $11 AND EXTRACT(EPOCH FROM r.started_at) = $12::numeric' +
					' AND EXISTS (SELECT 1 FROM "dbsp_meta"."dbsp_transition_run_plan" p' +
					' WHERE p.run_id = r.run_id AND p.bound_run_id = r.run_id) FOR UPDATE' +
					'), next_seq AS (SELECT COALESCE(max(j.seq), 0) + 1 AS seq ' +
					'FROM run_lock LEFT JOIN "dbsp_meta"."dbsp_transition_journal" j ON j.run_id = $1' +
					') INSERT INTO "dbsp_meta"."dbsp_transition_journal" ' +
					'(run_id, seq, event, step_id, operation_ref, operation_kind, record) ' +
					'SELECT $1, next_seq.seq, $2, $3, $4, $5::jsonb, $6::jsonb ' +
					'FROM next_seq WHERE EXISTS (SELECT 1 FROM run_lock) RETURNING 1 AS inserted',
				params: [
					'run:journal',
					'intent',
					'step:mock',
					'postgresql:mock',
					JSON.stringify(operation.operationKind),
					JSON.stringify(intent),
					metadata.planDigest,
					'context-digest',
					'database-id',
					'0.1.0',
					'replayable',
					'1784246400.000000',
				],
			},
		]);
	});

	it('refuses missing and misbound plans at open', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await expect(
			openPgTransitionJournalRun(executor, metadata.runId),
		).rejects.toThrow('dbsp transition run metadata was not persisted');
		await persistRun(executor, metadata);
		executor.plans.delete(metadata.runId);
		await expect(
			openPgTransitionJournalRun(executor, metadata.runId),
		).rejects.toThrow(
			'dbsp transition run run:journal has no persisted proven plan',
		);
		executor.plans.set(metadata.runId, {
			run_id: metadata.runId,
			bound_run_id: 'run:other',
			plan,
		});
		await expect(
			openPgTransitionJournalRun(executor, metadata.runId),
		).rejects.toBeInstanceOf(TransitionRunIdentityMismatchError);
		expect(executor.events).toEqual([]);
	});

	it('rejects copied handles and conflicting or missing record metadata before SQL', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const other = { ...metadata, runId: 'run:other' };
		const empty = { ...metadata, runId: '' };
		await persistRun(executor, metadata);
		await persistRun(executor, other);
		await persistRun(executor, empty);
		const handle = await openPgTransitionJournalRun(executor, metadata.runId);
		const emptyHandle = await openPgTransitionJournalRun(executor, empty.runId);
		const fields = {
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		const record = { ...fields, runId: metadata.runId, run: metadata };
		const queryCount = executor.sql.length;
		await expect(
			// @ts-expect-error An object spread does not preserve the opaque handle.
			appendIntentJournal({ ...handle }, record),
		).rejects.toThrow('dbsp transition journal intent requires an opened run');
		const clone = Object.create(
			Object.getPrototypeOf(handle),
			Object.getOwnPropertyDescriptors(handle),
		);
		await expect(appendIntentJournal(clone, record)).rejects.toThrow(
			'dbsp transition journal intent requires an opened run',
		);
		for (const [invalid, message] of [
			[{ ...record, runId: other.runId, run: other }, 'intent run id mismatch'],
			[{ ...record, runId: other.runId }, 'intent run id mismatch'],
			[{ ...record, run: other }, 'intent run id mismatch'],
			[{ ...fields, run: metadata }, 'intent run id mismatch'],
			[{ ...fields, runId: metadata.runId }, 'missing run metadata'],
			[
				{ ...record, run: { ...metadata, planDigest: 'another-plan' } },
				'already exists with different metadata',
			],
			[
				{
					...record,
					run: { ...metadata, targetContextDigest: 'another-context' },
				},
				'already exists with different metadata',
			],
			[
				{ ...record, run: { ...metadata, databaseId: 'another-database' } },
				'already exists with different metadata',
			],
			[
				{ ...record, run: { ...metadata, coreVersion: 'another-version' } },
				'already exists with different metadata',
			],
			[
				{
					...record,
					run: {
						...metadata,
						replayability: 'non-replayable-generator-removal',
					},
				},
				'already exists with different metadata',
			],
			[
				{
					...record,
					run: { ...metadata, startedAt: '2026-07-17T00:00:00.001Z' },
				},
				'already exists with different metadata',
			],
		] as const) {
			await expect(appendIntentJournal(handle, invalid)).rejects.toThrow(
				message,
			);
		}
		await expect(
			appendIntentJournal(emptyHandle, { ...record, runId: '', run: empty }),
		).rejects.toThrow('missing run id');
		expect(executor.sql).toHaveLength(queryCount);
		expect(executor.events).toEqual([]);
	});

	it('sends an intent to the executor that opened its handle', async () => {
		const first = new FakeJournalExecutor();
		const second = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(first, metadata);
		await persistRun(second, metadata);
		const firstHandle = await openPgTransitionJournalRun(first, metadata.runId);
		await openPgTransitionJournalRun(second, metadata.runId);
		await appendIntentJournal(firstHandle, {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		});
		expect(first.events).toMatchObject([
			{ run_id: 'run:journal', seq: 1, event: 'intent', step_id: 'step:mock' },
		]);
		expect(second.events).toEqual([]);
	});

	it('propagates executor errors when opening and writing an intent', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(executor, metadata);
		const query = vi.spyOn(executor, 'query');
		const openError = new Error('open query failed');
		query.mockRejectedValueOnce(openError);
		await expect(
			openPgTransitionJournalRun(executor, metadata.runId),
		).rejects.toBe(openError);
		expect(query).toHaveBeenCalledTimes(1);
		const handle = await openPgTransitionJournalRun(executor, metadata.runId);
		query.mockClear();
		const writeError = new Error('write query failed');
		query.mockRejectedValueOnce(writeError);
		await expect(
			appendIntentJournal(handle, {
				runId: metadata.runId,
				run: metadata,
				stepId: 'step:mock',
				operation,
				recordedAt: '2026-07-17T00:00:00.100Z',
			}),
		).rejects.toBe(writeError);
		expect(query).toHaveBeenCalledTimes(1);
		expect(executor.events).toEqual([]);
	});

	it.each([
		['AlterColumnSetNotNull', createAlterColumnSetNotNullOperationRuntime],
		['AlterTableAddCheck', createAlterTableAddCheckOperationRuntime],
		['AlterTypeAddValue', createAlterTypeAddValueOperationRuntime],
		['AttachLogicalIdentity', createAttachLogicalIdentityOperationRuntime],
		[
			'CreateUniqueIndexConcurrently',
			createCreateUniqueIndexConcurrentlyOperationRuntime,
		],
		['ManualSql', createManualSqlOperationRuntime],
	] as const)(
		'rejects a stale intent in the %s runtime',
		async (kind, create) => {
			const executor = new FakeJournalExecutor();
			const metadata = run();
			await persistRun(executor, metadata);
			executor.refuseIntentWrite = true;
			const client = createTestTransitionSession({
				query: (sql, params) =>
					executor.query(sql, params as readonly unknown[]),
			});
			await expect(
				create().writeIntentJournal(
					{ opaqueClient: client },
					{
						runId: metadata.runId,
						run: metadata,
						stepId: 'step:mock',
						operation: {
							...operation,
							operationKind: { ...operation.operationKind, name: kind },
						},
						recordedAt: '2026-07-17T00:00:00.100Z',
					},
				),
			).rejects.toThrow(
				'dbsp transition run run:journal no longer matches the opened journal run and bound plan',
			);
			expect(executor.events).toEqual([]);
		},
	);

	it.each([
		['AlterColumnSetNotNull', createAlterColumnSetNotNullOperationRuntime],
		['AlterTableAddCheck', createAlterTableAddCheckOperationRuntime],
		['AlterTypeAddValue', createAlterTypeAddValueOperationRuntime],
		['AttachLogicalIdentity', createAttachLogicalIdentityOperationRuntime],
		[
			'CreateUniqueIndexConcurrently',
			createCreateUniqueIndexConcurrentlyOperationRuntime,
		],
		['ManualSql', createManualSqlOperationRuntime],
	] as const)(
		'refuses a completion of another run in the %s runtime',
		async (_kind, create) => {
			const executor = new FakeJournalExecutor();
			const metadata = run();
			await persistRun(executor, metadata);
			const client = createTestTransitionSession({
				query: (sql, params) =>
					executor.query(sql, params as readonly unknown[]),
			});
			const complete = (runGiven: TransitionRunMetadata) =>
				create().writeCompletionJournal(
					{ opaqueClient: client },
					operation,
					{
						runId: metadata.runId,
						stepId: 'step:mock',
						committedWithDdl: true,
						recordedAt: '2026-07-17T00:00:00.200Z',
					},
					runGiven,
				);
			await expect(
				complete({ ...metadata, targetContextDigest: 'another-context' }),
			).rejects.toThrow(
				'dbsp transition run run:journal already exists with different metadata',
			);
			expect(executor.events).toEqual([]);
			await complete(metadata);
			expect(executor.events).toMatchObject([{ event: 'completion', seq: 1 }]);
		},
	);

	it('refuses a completion given the metadata of another run before any statement', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		await persistRun(executor, metadata);
		const sent = executor.sql.length;
		await expect(
			appendCompletionJournal(
				executor,
				operation,
				{
					runId: metadata.runId,
					stepId: 'step:mock',
					committedWithDdl: true,
					recordedAt: '2026-07-17T00:00:00.200Z',
				},
				{ ...metadata, runId: 'run:other' },
			),
		).rejects.toThrow('durable transition journal completion run id mismatch');
		expect(executor.sql).toHaveLength(sent);
	});

	it('reports a zero-row intent write as stale when record metadata is equivalent', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const { replayability: _replayability, ...recordRun } = metadata;
		await persistRun(executor, metadata);
		const handle = await openPgTransitionJournalRun(executor, metadata.runId);
		const fields = {
			runId: metadata.runId,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		const equivalentRuns = [
			{ ...metadata, startedAt: '2026-07-17T09:00:00.000+09:00' },
			recordRun,
		];
		executor.refuseIntentWrite = true;
		for (const equivalentRun of equivalentRuns) {
			await expect(
				appendIntentJournal(handle, { ...fields, run: equivalentRun }),
			).rejects.toThrow(
				'dbsp transition run run:journal no longer matches the opened journal run and bound plan',
			);
		}
		expect(executor.events).toEqual([]);
		executor.refuseIntentWrite = false;
		for (const equivalentRun of equivalentRuns) {
			await appendIntentJournal(handle, { ...fields, run: equivalentRun });
		}
		expect(executor.events).toMatchObject([
			{ run_id: 'run:journal', seq: 1 },
			{ run_id: 'run:journal', seq: 2 },
		]);
	});

	it('records distinct sequence receipts from the journal test executor', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		const firstCompletion: TransactionalCompletionRecord = {
			runId: metadata.runId,
			stepId: 'step:mock:a',
			committedWithDdl: true,
			recordedAt: '2026-07-17T00:00:00.200Z',
		};
		const secondCompletion: TransactionalCompletionRecord = {
			runId: metadata.runId,
			stepId: 'step:mock:b',
			committedWithDdl: true,
			recordedAt: '2026-07-17T00:00:00.300Z',
		};

		await persistRun(executor, metadata);
		await appendIntentJournal(
			await openPgTransitionJournalRun(executor, metadata.runId),
			intent,
		);
		await Promise.all([
			appendCompletionJournal(executor, operation, firstCompletion),
			appendCompletionJournal(executor, operation, secondCompletion),
		]);

		expect(executor.events).toHaveLength(3);
		expect(executor.events.map((entry) => entry.seq)).toEqual([1, 2, 3]);
		expect(new Set(executor.events.map((entry) => entry.seq)).size).toBe(3);
	});

	it('rejects observed output when the persisted run row was rolled back', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		const journal: StepJournal = {
			intent,
			outcome: 'guard-failed',
			observedOutcome: {
				stepId: 'step:mock',
				observations: [],
				recordedAt: '2026-07-17T00:00:00.300Z',
			},
			recovery: [],
		};

		await persistRun(executor, metadata);
		await appendIntentJournal(
			await openPgTransitionJournalRun(executor, metadata.runId),
			intent,
		);
		executor.runs.delete(metadata.runId);
		executor.events.splice(0);

		await expect(appendObservedJournal(executor, journal)).rejects.toThrow(
			/dbsp transition run metadata was not persisted/,
		);
	});

	it('keeps run-less observed journals working when the run row already exists', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		const runlessIntent: DurableIntentRecord = {
			...(intent.runId === undefined ? {} : { runId: intent.runId }),
			stepId: intent.stepId,
			operation: intent.operation,
			recordedAt: intent.recordedAt,
		};
		const journal: StepJournal = {
			intent: runlessIntent,
			outcome: 'completed',
			observedOutcome: {
				stepId: 'step:mock',
				observations: [],
				recordedAt: '2026-07-17T00:00:00.300Z',
			},
		};

		await persistRun(executor, metadata);
		await appendIntentJournal(
			await openPgTransitionJournalRun(executor, metadata.runId),
			intent,
		);
		await appendObservedJournal(executor, journal);

		expect(executor.runUpsertAttempts).toBe(1);
		expect(executor.events.map((entry) => entry.event)).toEqual([
			'intent',
			'observed',
		]);
	});

	it('rejects observed journals with mismatched embedded run metadata', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: { ...metadata, runId: 'run:other' },
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		const journal: StepJournal = {
			intent,
			outcome: 'completed',
			observedOutcome: {
				stepId: 'step:mock',
				observations: [],
				recordedAt: '2026-07-17T00:00:00.300Z',
			},
		};

		await expect(appendObservedJournal(executor, journal)).rejects.toThrow(
			/durable transition observed journal intent run id mismatch/,
		);
		expect(executor.sql).toEqual([]);
	});

	it('fails closed when a preexisting journal table is missing constraints', async () => {
		const executor = new FakeJournalExecutor();
		executor.shapeOverrides.set('dbsp_transition_journal', {
			...executor.tableShape('dbsp_transition_journal'),
			foreign_keys: [],
		});
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};

		await expect(persistRun(executor, metadata)).rejects.toThrow(
			/foreign key drifted/,
		);
		expect(executor.events).toHaveLength(0);
	});

	it('blocks when an existing run id has different metadata', async () => {
		const executor = new FakeJournalExecutor();
		const metadata = run();
		const intent: DurableIntentRecord = {
			runId: metadata.runId,
			run: metadata,
			stepId: 'step:mock',
			operation,
			recordedAt: '2026-07-17T00:00:00.100Z',
		};
		executor.runs.set(metadata.runId, {
			run_id: metadata.runId,
			plan_digest: 'different-plan',
			target_context_digest: metadata.targetContextDigest,
			database_id: metadata.databaseId,
			core_version: metadata.coreVersion,
			replayability: 'replayable',
			started_at: metadata.startedAt,
		});

		executor.plans.set(metadata.runId, {
			run_id: metadata.runId,
			bound_run_id: metadata.runId,
			plan,
		});
		const journalRun = await openPgTransitionJournalRun(
			executor,
			metadata.runId,
		);
		await expect(appendIntentJournal(journalRun, intent)).rejects.toThrow(
			/different metadata/,
		);
		expect(executor.events).toHaveLength(0);
	});
});
