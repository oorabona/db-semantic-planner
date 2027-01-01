import { describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
	const appendIntent = vi.fn(
		async (_handle: unknown, _record: unknown) => undefined,
	);
	const journalRun = {};
	const openJournalRun = vi.fn(
		async (_executor: unknown, _runId: string) => journalRun,
	);
	const readLease = { session: {}, release: vi.fn(async () => undefined) };
	const acquireExclusiveLease = vi.fn(async () => readLease);
	const reservations = vi.fn(async () => []);
	const chain = vi.fn(async () => ({ events: [] }));
	const journal = {
		run: {
			runId: 'run:substituted',
			planDigest: 'reviewed-digest',
			targetContextDigest: 'context:substituted',
			databaseId: 'database:substituted',
			coreVersion: '3.0.0',
			startedAt: '2026-08-21T00:00:00.000Z',
		},
		plan: {
			generator: {
				kind: 'schema-differ-generator',
				planningSchema: 'tenant',
			},
			steps: [
				{
					stepKey: 'generator:0:adoption',
					order: 0,
					statementBundle: { statements: [] },
					expectedDeclaration: null,
				},
			],
		},
		events: [],
	};
	return {
		acquireExclusiveLease,
		appendIntent,
		chain,
		journal,
		journalReadError: undefined as Error | undefined,
		journalLease: { session: {}, release: vi.fn(async () => undefined) },
		journalRun,
		openJournalRun,
		initialLease: { session: {}, release: vi.fn(async () => undefined) },
		readLease,
		reservations,
		recoveryLease: { session: {}, release: vi.fn(async () => undefined) },
	};
});

const executeGeneratorPlan = vi.hoisted(() => vi.fn());
const comparePgDeclaredAdoptionSchema = vi.hoisted(() => vi.fn());

vi.mock('@dbsp/adapter-pgsql', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@dbsp/adapter-pgsql')>();
	return {
		...actual,
		appendIntentJournal: fixture.appendIntent,
		createPgTransitionLessor: vi.fn(() => ({})),
		openPgTransitionJournalRun: fixture.openJournalRun,
		readPgLedgerAddressChain: fixture.chain,
		readPgLedgerReservationsForExecution: fixture.reservations,
		readTransitionJournal: vi.fn(async () => {
			if (fixture.journalReadError !== undefined)
				throw fixture.journalReadError;
			return fixture.journal;
		}),
		withPgTransitionRunLock: vi.fn(async (_pool, _runId, callback) => ({
			kind: 'acquired' as const,
			value: await callback({}),
		})),
	};
});

vi.mock('@dbsp/adapter-pgsql/internal', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@dbsp/adapter-pgsql/internal')>();
	return {
		...actual,
		comparePgDeclaredAdoptionSchema,
		executeGeneratorPlan,
	};
});

vi.mock('@dbsp/core/internal', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@dbsp/core/internal')>();
	return {
		...actual,
		acquireTransitionLease: vi.fn(async () => fixture.initialLease),
		acquireExclusiveTransitionLease: fixture.acquireExclusiveLease,
	};
});

vi.mock('../utils/db-utils.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../utils/db-utils.js')>();
	return {
		...actual,
		createDbConnection: vi.fn(async () => ({
			pool: { end: vi.fn(async () => undefined) },
		})),
	};
});

import { transitionPlanDigest } from '@dbsp/core/internal';
import { applyCommand, formatApplyHuman, runApply } from './apply.js';

const recordedAttemptExecutionId = 'dbsp.generator.execution.recorded-attempt';

function prepareReplayableGeneratorJournal(): void {
	const address = {
		scope: 'schema' as const,
		engine: 'postgresql',
		database: 'app',
		schema: 'tenant',
		kind: 'table',
		name: 'accounts',
	};
	fixture.journal.plan = {
		generator: {
			kind: 'schema-differ-generator',
			planningSchema: 'tenant',
		},
		steps: [
			{
				stepKey: 'generator:0:accounts',
				order: 0,
				segmentId: 'generator:0',
				dependencyOrder: [],
				address,
				claimKind: 'intent',
				plannedClaimKeys: ['generator:0:accounts'],
				statementBundle: {
					statements: [{ ordinal: 0, sql: 'ALTER TABLE tenant.accounts' }],
				},
				classification: 'non-destructive',
				requiresVacancy: false,
				replayPolicy: 'recorded',
			},
		],
	} as never;
	fixture.journal.run.planDigest = transitionPlanDigest(
		fixture.journal.plan as never,
	);
	fixture.journal.events = [
		{
			event: 'intent',
			stepId: `dbsp.generator.attempt:${recordedAttemptExecutionId}`,
			operationRef: 'dbsp.generator.attempt',
			record: { executionId: recordedAttemptExecutionId },
		} as never,
	];
}

describe('apply persisted generator material', () => {
	it('uses the claimed executor for its persisted adoption verifier', async () => {
		const previous = {
			events: fixture.journal.events,
			plan: fixture.journal.plan,
			planDigest: fixture.journal.run.planDigest,
		};
		prepareReplayableGeneratorJournal();
		const claimedExecutor = { query: vi.fn() };
		comparePgDeclaredAdoptionSchema.mockResolvedValueOnce({ changes: [] });
		executeGeneratorPlan.mockImplementationOnce(async (input) => {
			if (!input.verifyDeclaredAdoptionShape)
				throw new Error('expected persisted adoption verifier');
			await input.verifyDeclaredAdoptionShape(
				claimedExecutor as never,
				{
					lifecycle: {
						kind: 'adoption',
						shape: {
							name: 'accounts',
							columns: [],
							foreignKeys: [],
							indexes: [],
						},
					},
				} as never,
			);
			return { outcome: 'completed' };
		});
		try {
			await expect(
				runApply(
					fixture.journal.run.runId,
					{
						db: 'postgres://must-not-connect',
						planDigest: fixture.journal.run.planDigest,
					},
					{} as never,
				),
			).resolves.toMatchObject({ outcome: 'completed' });
			expect(comparePgDeclaredAdoptionSchema).toHaveBeenCalledWith(
				expect.objectContaining({
					executor: claimedExecutor,
					dbCasing: 'preserve',
				}),
			);
		} finally {
			executeGeneratorPlan.mockReset();
			comparePgDeclaredAdoptionSchema.mockReset();
			fixture.journal.events = previous.events;
			fixture.journal.plan = previous.plan;
			fixture.journal.run.planDigest = previous.planDigest;
		}
	});

	it('refuses a recorded generator attempt with a ledger reservation and directs recovery', async () => {
		const previous = {
			events: fixture.journal.events,
			plan: fixture.journal.plan,
			planDigest: fixture.journal.run.planDigest,
		};
		prepareReplayableGeneratorJournal();
		executeGeneratorPlan.mockImplementationOnce(async (input) => {
			await input.recordAttempt('dbsp.generator.execution.minted-attempt');
			return { outcome: 'completed' };
		});
		fixture.reservations.mockResolvedValueOnce([
			{
				address: (fixture.journal.plan as any).steps[0]?.address,
				executionId: recordedAttemptExecutionId,
			},
		] as never);
		try {
			const result = await runApply(
				fixture.journal.run.runId,
				{
					db: 'postgres://must-not-connect',
					planDigest: fixture.journal.run.planDigest,
				},
				{} as never,
			);
			expect(result).toMatchObject({
				outcome: 'prior-step-events-refusal',
				result: {
					outcome: 'prior-step-events-refusal',
					detail:
						'run has prior generator step-attempt events; run dbsp reconcile --db <database> <run-id>',
				},
			});
			expect(formatApplyHuman(result)).toContain(
				`resolving command: dbsp reconcile --db <database> ${fixture.journal.run.runId}`,
			);
			expect(executeGeneratorPlan).not.toHaveBeenCalled();
			expect(fixture.appendIntent).not.toHaveBeenCalled();
		} finally {
			executeGeneratorPlan.mockReset();
			fixture.reservations.mockReset();
			fixture.journal.events = previous.events;
			fixture.journal.plan = previous.plan;
			fixture.journal.run.planDigest = previous.planDigest;
		}
	});

	it.each([undefined, 'open', 'append'] as const)(
		'uses the intent lease when retrying a recorded generator attempt (failure: %s)',
		async (failurePhase) => {
			const previous = {
				events: fixture.journal.events,
				plan: fixture.journal.plan,
				planDigest: fixture.journal.run.planDigest,
			};
			prepareReplayableGeneratorJournal();
			fixture.acquireExclusiveLease
				.mockResolvedValueOnce(fixture.readLease)
				.mockResolvedValueOnce(fixture.recoveryLease)
				.mockResolvedValueOnce(fixture.journalLease);
			fixture.openJournalRun.mockClear();
			fixture.appendIntent.mockClear();
			fixture.readLease.release.mockClear();
			fixture.journalLease.release.mockClear();
			const failure = new Error(`journal ${failurePhase} failed`);
			let signalWriting!: () => void;
			const writing = new Promise<void>((resolve) => {
				signalWriting = resolve;
			});
			let finishWriting!: () => void;
			const written = new Promise<undefined>((resolve) => {
				finishWriting = () => resolve(undefined);
			});
			if (failurePhase === 'open')
				fixture.openJournalRun.mockRejectedValueOnce(failure);
			if (failurePhase === 'append')
				fixture.appendIntent.mockRejectedValueOnce(failure);
			if (failurePhase === undefined)
				fixture.appendIntent.mockImplementationOnce(() => {
					signalWriting();
					return written;
				});
			executeGeneratorPlan.mockImplementationOnce(async (input) => {
				await input.recordAttempt('dbsp.generator.execution.minted-attempt');
				return { outcome: 'completed' };
			});
			try {
				const result = runApply(
					fixture.journal.run.runId,
					{
						db: 'postgres://must-not-connect',
						planDigest: fixture.journal.run.planDigest,
					},
					{} as never,
				);
				if (failurePhase === undefined) {
					await Promise.race([writing, result]);
					expect(fixture.journalLease.release).not.toHaveBeenCalled();
					finishWriting();
					await expect(result).resolves.toMatchObject({ outcome: 'completed' });
				} else await expect(result).rejects.toBe(failure);
				expect(fixture.openJournalRun).toHaveBeenCalledExactlyOnceWith(
					fixture.journalLease.session,
					fixture.journal.run.runId,
				);
				expect(fixture.openJournalRun.mock.calls[0]?.[0]).toBe(
					fixture.journalLease.session,
				);
				if (failurePhase === 'open')
					expect(fixture.appendIntent).not.toHaveBeenCalled();
				else {
					expect(fixture.appendIntent).toHaveBeenCalledExactlyOnceWith(
						fixture.journalRun,
						expect.objectContaining({
							executionId: 'dbsp.generator.execution.minted-attempt',
						}),
					);
					expect(fixture.appendIntent.mock.calls[0]?.[0]).toBe(
						fixture.journalRun,
					);
				}
				expect(fixture.journalLease.release).toHaveBeenCalledExactlyOnceWith();
				expect(
					fixture.readLease.release.mock.invocationCallOrder[0],
				).toBeLessThan(fixture.openJournalRun.mock.invocationCallOrder[0]!);
				const lastJournalCall =
					fixture.appendIntent.mock.invocationCallOrder[0] ??
					fixture.openJournalRun.mock.invocationCallOrder[0];
				expect(lastJournalCall).toBeLessThan(
					fixture.journalLease.release.mock.invocationCallOrder[0]!,
				);
			} finally {
				finishWriting();
				executeGeneratorPlan.mockReset();
				fixture.reservations.mockReset();
				fixture.journal.events = previous.events;
				fixture.journal.plan = previous.plan;
				fixture.journal.run.planDigest = previous.planDigest;
			}
		},
	);

	it('OBL-LIFE2: substituted declaration resolves to a digest refusal, never a throw', async () => {
		await expect(
			runApply(
				fixture.journal.run.runId,
				{
					db: 'postgres://must-not-connect',
					planDigest: fixture.journal.run.planDigest,
				},
				{} as never,
			),
		).resolves.toMatchObject({
			outcome: 'plan-digest-mismatch',
			result: {
				assessment: {
					reasons: [
						{
							detail: expect.stringContaining(
								'persisted generator manifest is invalid',
							),
						},
					],
				},
			},
		});
	});

	it('OBL-LIFE1: absent persisted material resolves to a digest refusal, never a rejected promise', async () => {
		fixture.journalReadError = new Error(
			'dbsp transition run plan row is invalid and non-resumable',
		);
		try {
			await expect(
				runApply(
					fixture.journal.run.runId,
					{
						db: 'postgres://must-not-connect',
						planDigest: fixture.journal.run.planDigest,
					},
					{} as never,
				),
			).resolves.toMatchObject({
				outcome: 'plan-digest-mismatch',
				result: {
					assessment: {
						reasons: [
							{
								detail:
									'dbsp transition run plan row is invalid and non-resumable',
							},
						],
					},
				},
			});
		} finally {
			fixture.journalReadError = undefined;
		}
	});

	it('propagates journal read errors outside the invalid/non-resumable contract', async () => {
		fixture.journalReadError = new Error('database transport failed');
		try {
			await expect(
				runApply(
					fixture.journal.run.runId,
					{
						db: 'postgres://must-not-connect',
						planDigest: fixture.journal.run.planDigest,
					},
					{} as never,
				),
			).rejects.toThrow('database transport failed');
		} finally {
			fixture.journalReadError = undefined;
		}
	});
});

describe('creations a replay skipped without comparing them (#1998)', () => {
	it('AC7/lines: dbsp apply prints the lines, and lists the entries in result.unverified with --format json', async () => {
		const previous = {
			events: fixture.journal.events,
			plan: fixture.journal.plan,
			planDigest: fixture.journal.run.planDigest,
		};
		prepareReplayableGeneratorJournal();
		const unverified = [
			{ stepKey: 'generator:0', reason: 'record-without-digest' },
			{ stepKey: 'generator:1', reason: 'plan-without-digest' },
			{ stepKey: 'generator:2', reason: 'format-differs' },
		];
		executeGeneratorPlan.mockResolvedValue({
			outcome: 'completed',
			unverified,
		});
		const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
		const previousExitCode = process.exitCode;
		const run = async (...format: string[]) => {
			output.mockClear();
			await applyCommand.parseAsync(
				[
					fixture.journal.run.runId,
					'--db',
					'postgres://must-not-connect',
					'--plan-digest',
					fixture.journal.run.planDigest,
					...format,
				],
				{ from: 'user' },
			);
			return output.mock.calls.map((call) => String(call[0])).join('\n');
		};
		try {
			expect(await run()).toBe(
				[
					`completed: ${fixture.journal.run.runId}`,
					'step generator:0: not compared with the creation recorded at its address (no comparable creation record); its identity and catalogue checks passed',
					'step generator:1: not compared with the creation recorded at its address (stored before creation records); its identity and catalogue checks passed',
					'step generator:2: not compared with the creation recorded at its address (recorded by another dbsp release); its identity and catalogue checks passed',
				].join('\n'),
			);
			expect(JSON.parse(await run('--format', 'json'))).toMatchObject({
				outcome: 'completed',
				result: {
					outcome: 'completed',
					unverified: [
						{ stepKey: 'generator:0', reason: 'record-without-digest' },
						{ stepKey: 'generator:1', reason: 'plan-without-digest' },
						{ stepKey: 'generator:2', reason: 'format-differs' },
					],
				},
			});

			// A run that stops after the skip keeps its entries.
			executeGeneratorPlan.mockResolvedValue({
				outcome: 'partially-applied',
				detail: 'step generator:1 failed',
				completedStepKeys: ['generator:0'],
				notStartedStepKeys: ['generator:1'],
				unverified: [
					{ stepKey: 'generator:0', reason: 'record-without-digest' },
				],
			});
			expect(await run()).toBe(
				[
					`partially-applied: ${fixture.journal.run.runId}`,
					'completed: generator:0',
					'not started: generator:1',
					'detail: step generator:1 failed',
					'step generator:0: not compared with the creation recorded at its address (no comparable creation record); its identity and catalogue checks passed',
				].join('\n'),
			);
			expect(JSON.parse(await run('--format', 'json'))).toMatchObject({
				outcome: 'partially-applied',
				result: {
					outcome: 'partially-applied',
					unverified: [
						{ stepKey: 'generator:0', reason: 'record-without-digest' },
					],
				},
			});
		} finally {
			process.exitCode = previousExitCode;
			output.mockRestore();
			executeGeneratorPlan.mockReset();
			fixture.journal.events = previous.events;
			fixture.journal.plan = previous.plan;
			fixture.journal.run.planDigest = previous.planDigest;
		}
	});

	it('AC7/lines: names each skipped creation with its reason, after the outcome line', () => {
		expect(
			formatApplyHuman({
				outcome: 'completed',
				runId: 'run-1',
				result: {
					outcome: 'completed',
					unverified: [
						{ stepKey: 'generator:0', reason: 'record-without-digest' },
						{ stepKey: 'generator:1\nforged', reason: 'plan-without-digest' },
						{ stepKey: 'generator:2', reason: 'format-differs' },
					],
				},
			}),
		).toBe(
			[
				'completed: run-1',
				'step generator:0: not compared with the creation recorded at its address (no comparable creation record); its identity and catalogue checks passed',
				'step generator:1\\nforged: not compared with the creation recorded at its address (stored before creation records); its identity and catalogue checks passed',
				'step generator:2: not compared with the creation recorded at its address (recorded by another dbsp release); its identity and catalogue checks passed',
			].join('\n'),
		);
	});

	it('AC7/lines: prints them after the detail of a refusal that followed the skip', () => {
		expect(
			formatApplyHuman({
				outcome: 'execution-failed',
				runId: 'run-2',
				result: {
					outcome: 'execution-failed',
					detail: 'refused',
					unverified: [
						{ stepKey: 'generator:0', reason: 'record-without-digest' },
					],
				},
			}),
		).toBe(
			[
				'execution-failed: run-2',
				'detail: refused',
				'step generator:0: not compared with the creation recorded at its address (no comparable creation record); its identity and catalogue checks passed',
			].join('\n'),
		);
	});

	it('AC7/lines: prints them after the refusal document of a withheld authority that followed the skip', () => {
		expect(
			formatApplyHuman({
				outcome: 'destructive-authority-refused',
				runId: 'run-3',
				result: {
					outcome: 'destructive-authority-refused',
					detail: 'refused',
					unverified: [{ stepKey: 'generator:0', reason: 'format-differs' }],
				},
				refusal: {
					address: {
						engine: 'postgresql',
						database: 'app',
						schema: 'public',
						kind: 'column',
						name: 'b',
						scope: 'schema',
					},
					refusal: {
						code: 'ERR-01',
						cause: 'a destructive step needs authority',
						state: 'recorded-plan',
						withheldAuthority: 'destructive declaration authority',
						resolvingCommand: 'dbsp apply --accept <id>',
					},
				},
			}),
		).toBe(
			[
				'destructive-authority-refused: run-3',
				'refusal: a destructive step needs authority',
				'address: {"engine":"postgresql","database":"app","schema":"public","kind":"column","name":"b","scope":"schema"}',
				'state: recorded-plan',
				'withheld authority: destructive declaration authority',
				'resolving command: dbsp apply --accept <id>',
				'detail: refused',
				'step generator:0: not compared with the creation recorded at its address (recorded by another dbsp release); its identity and catalogue checks passed',
			].join('\n'),
		);
	});
});
