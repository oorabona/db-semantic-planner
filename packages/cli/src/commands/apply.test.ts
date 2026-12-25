import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { semanticArtifactId } from '@dbsp/core/internal';
import type { ApplyResult, TransitionRunJournal } from '@dbsp/types';
import { describe, expect, it, vi } from 'vitest';

const lifecycleFixture = vi.hoisted(() => ({
	applyPgTransitionRun: vi.fn(),
	createDbConnection: vi.fn(),
	createPgTransitionLessor: vi.fn(),
	lease: { release: vi.fn(async () => undefined), session: {} },
	readTransitionJournal: vi.fn(),
}));

vi.mock('@dbsp/adapter-pgsql', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@dbsp/adapter-pgsql')>();
	return {
		...actual,
		createPgTransitionLessor: (...args: unknown[]) =>
			lifecycleFixture.createPgTransitionLessor(...args),
		readTransitionJournal: (...args: unknown[]) =>
			lifecycleFixture.readTransitionJournal(...args),
	};
});

vi.mock('@dbsp/adapter-pgsql/internal', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@dbsp/adapter-pgsql/internal')>();
	return {
		...actual,
		applyPgTransitionRun: (...args: unknown[]) =>
			lifecycleFixture.applyPgTransitionRun(...args),
	};
});

vi.mock('@dbsp/core/internal', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@dbsp/core/internal')>();
	return {
		...actual,
		acquireTransitionLease: vi.fn(async () => lifecycleFixture.lease),
	};
});

vi.mock('../utils/db-utils.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../utils/db-utils.js')>();
	return {
		...actual,
		createDbConnection: (...args: unknown[]) =>
			lifecycleFixture.createDbConnection(...args),
	};
});

import { serializeCliJson } from '../utils/output.js';
import {
	APPLY_OUTCOME_CONTRACT,
	applyCommand,
	authorizationDigest,
	canonicalApplyPolicy,
	effectiveApplyPolicy,
	exitCodeForApplyOutcome,
	formatApplyHuman,
	generatorRunHasPriorStepEvents,
	hasReusableAuthorization,
	outcomeForApplyResult,
	policyDigest,
	runApply,
	validateAssumptionAcceptance,
	withPoolCleanupReported,
} from './apply.js';

type TestOutcomeReasonCode =
	| 'operation-failed-not-applied'
	| 'partially-applied'
	| 'unknown-step-result'
	| 'guard-failed'
	| 'guard-timeout'
	| 'context-mismatch';

function result(
	lifecycle: ApplyResult['assessment']['lifecycle'],
	code: TestOutcomeReasonCode,
): ApplyResult {
	const operationKind = {
		artifact: { id: semanticArtifactId('dbsp.test.apply'), version: '0.1.0' },
		name: 'TestOperation',
	};
	const step = {
		stepId: 'step:test',
		operationKind,
		operationRef: 'test-operation',
		scope: [],
	};
	const reason =
		code === 'context-mismatch'
			? {
					code,
					artifact: operationKind.artifact,
					fact: { key: 'test-context', value: 'mismatch' },
					scope: [],
				}
			: code === 'guard-timeout'
				? { code, ...step, maxWaitMs: 1 }
				: code === 'guard-failed'
					? { code, ...step, recovery: [] }
					: { code, ...step };
	return {
		assessment: {
			decision: 'blocked',
			assurance: 'unproven',
			lifecycle,
			continuation: 'none',
			reasons: [reason],
		},
		journals: [],
		observations: [],
	};
}

describe('dbsp apply contract and policy', () => {
	it('reports a settled refused lifecycle result as a non-success command exit', async () => {
		const refused = result('planned', 'guard-failed');
		const pool = { end: vi.fn(async () => undefined) };
		lifecycleFixture.createDbConnection.mockResolvedValue({ pool });
		lifecycleFixture.createPgTransitionLessor.mockReturnValue({});
		lifecycleFixture.readTransitionJournal.mockResolvedValue({
			events: [],
			plan: { steps: [] },
			run: {
				planDigest: 'reviewed-digest',
				replayability: 'replayable',
				runId: 'run-refused',
			},
		});
		lifecycleFixture.applyPgTransitionRun.mockResolvedValue({
			kind: 'settled',
			result: refused,
		});
		const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
		const previousExitCode = process.exitCode;
		process.exitCode = undefined;
		try {
			await applyCommand.parseAsync(
				[
					'run-refused',
					'--db',
					'postgres://must-not-connect',
					'--plan-digest',
					'reviewed-digest',
				],
				{ from: 'user' },
			);
			expect(output).toHaveBeenCalledWith(
				expect.stringContaining('guard-failed: run-refused'),
			);
			expect(process.exitCode).toBe(exitCodeForApplyOutcome('guard-failed'));
			expect(process.exitCode).not.toBe(0);
		} finally {
			process.exitCode = previousExitCode;
			output.mockRestore();
		}
	});

	it('mutation: collapsing outcome exit codes is caught by the public contract table', () => {
		const codes = APPLY_OUTCOME_CONTRACT.map(([, code]) => code);
		expect(new Set(codes).size).toBe(codes.length);
		for (const [outcome, code] of APPLY_OUTCOME_CONTRACT)
			expect(exitCodeForApplyOutcome(outcome)).toBe(code);
	});

	it('mutation: describing transactional refusal as an enum visibility limitation misstates the durable boundary', () => {
		expect(APPLY_OUTCOME_CONTRACT).toContainEqual([
			'transactional-only-refusal',
			17,
			"durable apply executes segments that forbid a transaction block only when the plan's non-transactional-segment assumption is accepted",
		]);
	});

	it('publishes a distinct outcome when PostgreSQL cannot accept writes', () => {
		expect(APPLY_OUTCOME_CONTRACT).toContainEqual([
			'database-read-only',
			34,
			'target cannot accept managed writes',
		]);
	});

	it('names reconcile consistently for recovery-required and prior-step events', () => {
		expect(APPLY_OUTCOME_CONTRACT).toContainEqual([
			'recovery-required',
			64,
			'an admitted claim remains open; run dbsp reconcile --db <database> <run-id>',
		]);
		expect(APPLY_OUTCOME_CONTRACT).toContainEqual([
			'prior-step-events-refusal',
			19,
			'attempted runs with prior generator step-attempt events must be classified by dbsp reconcile --db <database> <run-id>',
		]);
	});

	it.each([
		['operation-failed-not-applied', 'planned', 'operation-failed-not-applied'],
		['partially-applied', 'partially-applied', 'partially-applied'],
		['unknown-step-result', 'outcome-unknown', 'unknown-step-result'],
		['guard-failed', 'planned', 'guard-failed'],
		['guard-timeout', 'planned', 'guard-timeout'],
		['context-mismatch', 'planned', 'context-mismatch'],
	] as const)(
		'mutation: remapping core %s loses its stable CLI outcome',
		(_name, lifecycle, code) => {
			expect(outcomeForApplyResult(result(lifecycle, code))).toBe(code);
		},
	);

	it.each([
		[
			{
				kind: 'recovery-required',
				claimId: 'open-claim',
				detail: 'sender disconnected',
			},
			'recovery-required',
			'claim: open-claim',
		],
		[
			{ kind: 'transport-ambiguous', detail: 'commit acknowledgement lost' },
			'transport-ambiguous',
			'detail: commit acknowledgement lost',
		],
	] as const)(
		'preserves core unresolved managed outcome %s',
		(unresolvedOutcome, outcome, text) => {
			const applyResult = {
				...result('outcome-unknown', 'unknown-step-result'),
				durableOutcome: outcome,
				unresolvedOutcome,
			} as ApplyResult;
			expect(outcomeForApplyResult(applyResult)).toBe(outcome);
			expect(
				formatApplyHuman({ outcome, runId: 'run-1', result: applyResult }),
			).toContain(text);
			expect(
				formatApplyHuman({ outcome, runId: 'run-1', result: applyResult }),
			).toContain('resolving command: dbsp reconcile --db <database> run-1');
		},
	);

	it.each([
		[
			{
				outcome: 'recovery-required',
				claimId: 'generator-open-claim',
				detail: 'generator sender disconnected',
			},
			'recovery-required',
			['claim: generator-open-claim', 'detail: generator sender disconnected'],
		],
		[
			{
				outcome: 'transport-ambiguous',
				detail: 'generator commit acknowledgement lost',
			},
			'transport-ambiguous',
			['detail: generator commit acknowledgement lost'],
		],
	] as const)(
		'renders generator-shaped unresolved %s for human apply output',
		(execution, outcome, lines) => {
			const text = formatApplyHuman({
				outcome,
				runId: 'generator-run-1',
				result: execution,
			});
			for (const line of lines) expect(text).toContain(line);
			expect(text).toContain(
				'resolving command: dbsp reconcile --db <database> generator-run-1',
			);
		},
	);

	it('prints the refusal with the steps that are done when a removal is refused later', () => {
		const text = formatApplyHuman({
			outcome: 'partially-applied',
			runId: 'run-1',
			result: {
				outcome: 'partially-applied',
				detail: 'operator acceptance is absent',
				completedStepKeys: ['generator:0'],
				notStartedStepKeys: ['generator:1'],
				refusal: { withheldAuthority: 'operator acceptance' },
			},
			refusal: {
				code: 'ERR-04',
				address: {
					databaseId: 'db',
					schema: 'app',
					kind: 'table',
					name: 'old_items',
				},
				refusal: {
					cause: 'the cause',
					state: 'managed',
					withheldAuthority: 'operator acceptance',
					resolvingCommand: 'dbsp apply',
				},
			} as never,
		});
		expect(text.split('\n')).toEqual([
			'partially-applied: run-1',
			'completed: generator:0',
			'not started: generator:1',
			'refusal: the cause',
			'address: {"databaseId":"db","schema":"app","kind":"table","name":"old_items"}',
			'state: managed',
			'withheld authority: operator acceptance',
			'resolving command: dbsp apply',
			'detail: operator acceptance is absent',
		]);
	});

	it('names the steps that are done and those that are not when an apply stops', () => {
		expect(
			formatApplyHuman({
				outcome: 'partially-applied',
				runId: 'run-1',
				result: {
					outcome: 'partially-applied',
					detail: 'containment closure is undecidable',
					completedStepKeys: ['drop:a\nb', 'drop:c'],
					notStartedStepKeys: ['drop:d'],
				},
			}).split('\n'),
		).toEqual([
			'partially-applied: run-1',
			'completed: drop:a\\nb, drop:c',
			'not started: drop:d',
			'detail: containment closure is undecidable',
		]);
	});

	it('escapes the human heading and plan-digest detail without adding diagnostic lines', () => {
		const runId = 'run-1\n\u001b[31m';
		const recoveryText = formatApplyHuman({
			outcome: 'recovery-required',
			runId,
			result: {
				outcome: 'recovery-required',
				claimId: 'open-claim',
				detail: 'sender disconnected',
			},
		});
		expect(recoveryText.split('\n')[0]).toBe(
			'recovery-required: run-1\\n\\u001b[31m',
		);

		const baseResult = result('planned', 'unknown-step-result');
		const digestResult: ApplyResult = {
			...baseResult,
			assessment: {
				...baseResult.assessment,
				reasons: [
					{
						...baseResult.assessment.reasons[0]!,
						detail: 'digest\n\u001b[31m',
					},
				],
			},
		};
		expect(
			formatApplyHuman({
				outcome: 'plan-digest-mismatch',
				runId,
				result: digestResult,
			}).split('\n'),
		).toEqual([
			'plan-digest-mismatch: run-1\\n\\u001b[31m',
			'digest\\n\\u001b[31m',
		]);
	});

	it.each([
		{
			outcome: 'recovery-required' as const,
			claimId: 'generator-open-claim',
			detail: 'generator sender disconnected',
		},
		{
			outcome: 'transport-ambiguous' as const,
			detail: 'generator commit acknowledgement lost',
		},
	] as const)(
		'serializes generator unresolved output without core assessment fields',
		(execution) => {
			const document = JSON.parse(
				serializeCliJson({
					outcome: execution.outcome,
					runId: 'generator-run-1',
					result: execution,
				}),
			) as { readonly result: Record<string, unknown> };
			expect(document).toMatchObject({
				outcome: execution.outcome,
				runId: 'generator-run-1',
				result: execution,
			});
			expect(document.result).not.toHaveProperty('assessment');
			expect(document.result).not.toHaveProperty('unresolvedOutcome');
		},
	);

	it('gives unresolvedOutcome precedence over an otherwise completed durable outcome', () => {
		const applyResult = {
			...result('completed', 'context-mismatch'),
			durableOutcome: 'completed',
			unresolvedOutcome: {
				kind: 'recovery-required',
				claimId: 'still-open',
				detail: 'claim remains unresolved',
			},
		} as ApplyResult;
		expect(outcomeForApplyResult(applyResult)).toBe('recovery-required');
	});

	it.each([
		'guard-failed',
		'guard-timeout',
		'context-mismatch',
		'operation-failed-not-applied',
	] as const)(
		'mutation: reporting a later %s hides an earlier committed segment',
		(code) => {
			expect(outcomeForApplyResult(result('partially-applied', code))).toBe(
				'partially-applied',
			);
		},
	);

	it('mutation: accepting a misspelled trust-root field is rejected with its entry path', () => {
		expect(() =>
			validateAssumptionAcceptance(
				{
					class: 'manual-proof',
					fromTrustRoot: { kind: 'human', identitty: 'operator' },
				},
				'acceptance[3]',
			),
		).toThrow('acceptance[3].fromTrustRoot.identitty');
	});

	it('mutation: accepting malformed nested scope is rejected with its entry path', () => {
		expect(() =>
			validateAssumptionAcceptance(
				{
					class: 'manual-proof',
					withinScope: [{ within: { engine: 'postgresql', database: 'db' } }],
				},
				'acceptance[1]',
			),
		).toThrow('acceptance[1].withinScope[0].within.kind');
	});

	it.each([
		[
			'an unknown trust-root union member',
			{
				class: 'manual-proof',
				fromTrustRoot: { kind: 'machine', identity: 'operator' },
			},
		],
		['an empty acceptance class', { class: '' }],
		[
			'an extra top-level acceptance key',
			{ class: 'manual-proof', attacker: true },
		],
	] as const)(
		'OBL-CLI4 rejects %s in --accept and --accept-policy input',
		(_attack, value) => {
			expect(() => validateAssumptionAcceptance(value)).toThrow();
		},
	);

	it('accepts an opaque versioned catalogue identity envelope without interpreting its payload', () => {
		expect(() =>
			validateAssumptionAcceptance({
				class: 'manual-proof',
				withinScope: [
					{
						within: {
							engine: 'other-engine',
							database: 'db',
							kind: 'table',
							name: 'users',
							catalogueIdentity: {
								engine: 'other-engine',
								format: 2,
								value: { opaque: ['payload'] },
							},
						},
					},
				],
			}),
		).not.toThrow();
	});

	it('rejects a malformed catalogue identity envelope with its address path', () => {
		expect(() =>
			validateAssumptionAcceptance({
				class: 'manual-proof',
				withinScope: [
					{
						within: {
							engine: 'postgresql',
							database: 'db',
							kind: 'table',
							name: 'users',
							catalogueIdentity: {
								engine: 'postgresql',
								format: 0,
								value: {},
							},
						},
					},
				],
			}),
		).toThrow('acceptance.withinScope[0].within.catalogueIdentity.format');
	});

	it('rejects an extraneous catalogue identity field as catalogue identity input', () => {
		expect(() =>
			validateAssumptionAcceptance({
				class: 'manual-proof',
				withinScope: [
					{
						within: {
							engine: 'postgresql',
							database: 'db',
							kind: 'table',
							name: 'users',
							catalogueIdentity: {
								engine: 'postgresql',
								format: 1,
								value: {},
								oid: '100',
							},
						},
					},
				],
			}),
		).toThrow(
			'acceptance.withinScope[0].within.catalogueIdentity.oid is not a valid catalogue identity field',
		);
	});

	it('mutation: policy digest changes with object spelling or duplicate selector order', () => {
		const first = canonicalApplyPolicy([
			{
				class: 'manual-proof',
				withinScope: [
					{ schema: 'public', kind: 'table' },
					{ schema: 'audit', kind: 'table' },
					{ schema: 'public', kind: 'table' },
				],
			},
		]);
		const second = canonicalApplyPolicy([
			{
				withinScope: [
					{ kind: 'table', schema: 'audit' },
					{ kind: 'table', schema: 'public' },
				],
				class: 'manual-proof',
			},
		]);
		expect(first).toEqual(second);
		expect(policyDigest(first)).toBe(policyDigest(second));
	});

	it('mutation: treating file and repeated --accept as overwrite instead of set union loses a grant', () => {
		const merged = canonicalApplyPolicy([
			{ class: 'file-grant' },
			{ class: 'command-grant' },
			{ class: 'file-grant' },
		]);
		expect(merged).toEqual([
			{ class: 'command-grant' },
			{ class: 'file-grant' },
		]);
	});

	it('mutation: allowing apply without the review anchor can reach authorization or DDL', async () => {
		await expect(
			runApply('run-reviewed', { db: 'postgres://must-not-connect' }),
		).resolves.toEqual({
			outcome: 'plan-digest-required',
			runId: 'run-reviewed',
		});
	});

	it('keys the generator replay gate to the loaded run, not a shared plan or address', () => {
		const sharedPlanDigest = 'same-reviewed-plan';
		const sharedAddress = {
			engine: 'postgresql',
			database: 'app',
			schema: 'tenant',
			kind: 'table',
			name: 'accounts',
		};
		const attempted = {
			run: { runId: 'run-attempted', planDigest: sharedPlanDigest },
			events: [
				{
					runId: 'run-attempted',
					address: sharedAddress,
				} as unknown as TransitionRunJournal['events'][number],
			],
		};
		const fresh = {
			run: { runId: 'run-fresh', planDigest: sharedPlanDigest },
			events: [],
		};

		expect(generatorRunHasPriorStepEvents(attempted)).toBe(true);
		expect(generatorRunHasPriorStepEvents(fresh)).toBe(false);
	});

	it('does not treat durable generator attempt mappings as a step-scoped fact', () => {
		const executionId = 'dbsp.generator.execution.attempt-1';
		expect(
			generatorRunHasPriorStepEvents({
				events: [
					{
						event: 'intent',
						stepId: `dbsp.generator.attempt:${executionId}`,
						operationRef: 'dbsp.generator.attempt',
						record: { executionId },
					} as never,
				],
			}),
		).toBe(false);
	});

	it('reports a rejecting pool cleanup beside a successful apply outcome', async () => {
		const close = vi.fn(async () => {
			throw new Error('pool shutdown failed');
		});
		await expect(
			withPoolCleanupReported(
				{ outcome: 'completed' as const, runId: 'run-1' },
				close,
			),
		).resolves.toEqual({
			outcome: 'completed',
			runId: 'run-1',
			cleanupError: 'database pool cleanup failed: pool shutdown failed',
		});
		expect(close).toHaveBeenCalledOnce();
	});

	it('mutation: reusing an authorization from another run replays approval across run ids', () => {
		const policy = [{ class: 'manual-proof' }] as const;
		const grants = [{ assumptionId: 'assumption:1', grant: 0 }] as const;
		const record = {
			policy,
			grants,
			actor: 'operator',
			authorizedAt: '2026-07-29T00:00:00.000Z',
			digest: authorizationDigest(
				'run-reviewed',
				'plan-digest',
				policy,
				grants,
				'operator',
				'2026-07-29T00:00:00.000Z',
			),
		};
		expect(
			hasReusableAuthorization(
				[record],
				'another-run',
				'plan-digest',
				policy,
				grants,
			),
		).toBe(false);
	});

	it.each([
		['plan digest', { runId: 'run-reviewed', planDigest: 'other-plan' }],
		['policy', { runId: 'run-reviewed', policy: [{ class: 'other-proof' }] }],
		[
			'grants',
			{
				runId: 'run-reviewed',
				grants: [{ assumptionId: 'assumption:2', grant: 0 }],
			},
		],
		['actor', { runId: 'run-reviewed', actor: 'other-operator' }],
		[
			'authorization time',
			{ runId: 'run-reviewed', authorizedAt: '2026-07-30T00:00:00.000Z' },
		],
	] as const)(
		'OBL-CLI4 refuses a reused durable authorization with one changed %s binding',
		(_field, changed) => {
			const policy = [{ class: 'manual-proof' }] as const;
			const grants = [{ assumptionId: 'assumption:1', grant: 0 }] as const;
			const variant = changed as Partial<{
				runId: string;
				planDigest: string;
				policy: typeof policy;
				grants: typeof grants;
				actor: string;
				authorizedAt: string;
			}>;
			const record = {
				policy,
				grants,
				actor: 'operator',
				authorizedAt: '2026-07-29T00:00:00.000Z',
				digest: authorizationDigest(
					'run-reviewed',
					'plan-digest',
					policy,
					grants,
					'operator',
					'2026-07-29T00:00:00.000Z',
				),
			};
			const candidate = { ...record, ...variant };
			expect(
				hasReusableAuthorization(
					[candidate],
					variant.runId ?? 'run-reviewed',
					variant.planDigest ?? 'plan-digest',
					variant.policy ?? policy,
					variant.grants ?? grants,
				),
			).toBe(false);
		},
	);

	it('mutation: rejecting a matching authorization breaks a retry before any step intent', () => {
		const policy = [{ class: 'manual-proof' }] as const;
		const grants = [{ assumptionId: 'assumption:1', grant: 0 }] as const;
		const record = {
			policy,
			grants,
			actor: 'operator',
			authorizedAt: '2026-07-29T00:00:00.000Z',
			digest: authorizationDigest(
				'run-reviewed',
				'plan-digest',
				policy,
				grants,
				'operator',
				'2026-07-29T00:00:00.000Z',
			),
		};
		expect(
			hasReusableAuthorization(
				[record],
				'run-reviewed',
				'plan-digest',
				policy,
				grants,
			),
		).toBe(true);
	});

	it('refuses reuse when the stored policy is corrupted despite an intact digest', () => {
		const policy = [{ class: 'manual-proof' }] as const;
		const grants = [{ assumptionId: 'assumption:1', grant: 0 }] as const;
		const record = {
			policy: [{ class: 'corrupted-policy' }] as const,
			grants,
			actor: 'operator',
			authorizedAt: '2026-07-29T00:00:00.000Z',
			digest: authorizationDigest(
				'run-reviewed',
				'plan-digest',
				policy,
				grants,
				'operator',
				'2026-07-29T00:00:00.000Z',
			),
		};
		expect(
			hasReusableAuthorization(
				[record],
				'run-reviewed',
				'plan-digest',
				policy,
				grants,
			),
		).toBe(false);
	});

	it('mutation: ignoring a valid policy file or replacing it with --accept loses one source', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'dbsp-apply-policy-'));
		const file = join(directory, 'policy.json');
		try {
			await writeFile(file, JSON.stringify([{ class: 'file-grant' }]));
			await expect(
				effectiveApplyPolicy({
					db: 'postgres://unused',
					acceptPolicy: file,
					accept: ['command-grant', 'file-grant'],
				}),
			).resolves.toEqual({
				accepts: [{ class: 'command-grant' }, { class: 'file-grant' }],
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
