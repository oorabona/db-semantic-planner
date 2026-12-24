import type { createApplier } from '@dbsp/core/internal';
import type {
	ApplyPolicy,
	PlanAssessment,
	ProvenPlanShape,
	TransitionRunJournal,
	TransitionRunMetadata,
} from '@dbsp/types';
import type { TransitionRunAuthorization } from '@dbsp/types/internal';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	appendAuthorization: vi.fn(),
	applyDurable: vi.fn(),
	execution: vi.fn(),
	leaseRelease: vi.fn(),
	readJournal: vi.fn(),
	runLock: vi.fn(),
	session: { query: vi.fn() },
	transaction: vi.fn(),
}));

vi.mock('@dbsp/core/internal', async (importOriginal) => ({
	...(await importOriginal<typeof import('@dbsp/core/internal')>()),
	acquireExclusiveTransitionLease: vi.fn(async () => ({
		session: mocks.session,
		release: mocks.leaseRelease,
	})),
	createApplier: vi.fn(() => ({ applyDurable: mocks.applyDurable })),
	createPackRegistry: vi.fn(() => ({})),
}));
vi.mock('./journal.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./journal.js')>()),
	appendTransitionAuthorization: mocks.appendAuthorization,
	readTransitionJournal: mocks.readJournal,
}));
vi.mock('./lessor.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./lessor.js')>()),
	withPgTransitionRunLock: mocks.runLock,
}));
vi.mock('./outcome-protocol.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('./outcome-protocol.js')>()),
	withPgTransitionTransaction: mocks.transaction,
}));

import { applyPgTransitionRun } from './lifecycle.js';

const { appendTransitionAuthorization } =
	await vi.importActual<typeof import('./journal.js')>('./journal.js');

type DurableApplyInput = Parameters<
	ReturnType<typeof createApplier>['applyDurable']
>[0];
type DurableApplyResult = Awaited<
	ReturnType<ReturnType<typeof createApplier>['applyDurable']>
>;

const plan = {} as ProvenPlanShape;
const policy = [] as unknown as ApplyPolicy;

function run(runId = 'run:lifecycle'): TransitionRunMetadata {
	return {
		runId,
		planDigest: 'plan-digest',
		targetContextDigest: 'target-context-digest',
		databaseId: 'database-id',
		coreVersion: '0.3.0',
		replayability: 'replayable',
		startedAt: '2026-09-18T00:00:00.000Z',
	};
}

const storedRun = {
	run_id: 'run:lifecycle',
	plan_digest: 'plan-digest',
	target_context_digest: 'target-context-digest',
	database_id: 'database-id',
	core_version: '0.3.0',
	replayability: 'replayable',
	started_at: '2026-09-18T00:00:00.000Z',
	started_at_epoch: '1789689600.000000',
	plan_run_id: 'run:lifecycle',
	bound_run_id: 'run:lifecycle',
};

/** What an authorization does, in order. */
const steps: string[] = [];
const written: unknown[][] = [];
/** The session inside the transaction; no statement may use the outer one. */
const transactionSession = {
	query: async (sql: string, params: unknown[]) => {
		if (sql.includes('INSERT INTO')) {
			steps.push('append');
			written.push(params);
			return { rows: [{ outcome: 'stored' }] };
		}
		const opening = sql.includes('plan_run_id');
		steps.push(opening ? 'open' : 'lock');
		return { rows: [opening ? storedRun : {}] };
	},
};

function journal(
	metadata: TransitionRunMetadata,
	authorizations: readonly TransitionRunAuthorization[] = [],
): TransitionRunJournal & { readonly plan: ProvenPlanShape } {
	return { run: metadata, plan, events: [], authorizations };
}

function authorization(
	runId: string,
	digest: string,
): TransitionRunAuthorization {
	return {
		runId,
		policy: [],
		grants: [],
		digest,
		actor: 'operator',
		authorizedAt: '2026-09-18T00:00:01.000Z',
	};
}

function durableResult(
	outcome: Exclude<
		DurableApplyResult['durableOutcome'],
		'recovery-required' | 'transport-ambiguous'
	>,
): DurableApplyResult {
	return {
		durableOutcome: outcome,
		assessment: {} as PlanAssessment,
		journals: [],
		observations: [],
	};
}

async function driveMockedCoreApplier(
	input: DurableApplyInput,
): Promise<DurableApplyResult> {
	const loaded = await input.loadCurrent(input.runId);
	try {
		await input.authorize(loaded.run, loaded.plan, mocks.session as never);
	} catch {
		return durableResult('authorization-write-failed');
	}
	mocks.execution();
	return durableResult('completed');
}

describe('applyPgTransitionRun authorization lifecycle', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.applyDurable.mockImplementation(driveMockedCoreApplier);
		mocks.runLock.mockImplementation(async (_pool, _runId, work) => ({
			kind: 'acquired' as const,
			value: await work({} as never),
		}));
		mocks.appendAuthorization.mockImplementation(appendTransitionAuthorization);
		steps.length = 0;
		mocks.transaction.mockImplementation(async (_session, work) => {
			steps.push('begin');
			await work(transactionSession);
			steps.push('commit');
		});
	});

	it('refuses a record for a different run before core execution', async () => {
		const metadata = run();
		mocks.readJournal.mockResolvedValue(journal(metadata));

		const result = await applyPgTransitionRun(
			{} as never,
			metadata.runId,
			policy,
			metadata.planDigest,
			{
				authorize: async () => authorization('run:other', 'other-digest'),
			},
		);

		expect(result).toMatchObject({
			kind: 'settled',
			result: { durableOutcome: 'authorization-write-failed' },
		});
		expect(mocks.execution).not.toHaveBeenCalled();
		expect(mocks.appendAuthorization).not.toHaveBeenCalled();
	});

	it('passes authorize the journal freshly read in its authorization transaction', async () => {
		const metadata = run();
		const appendedBetweenReads = authorization(metadata.runId, 'between-reads');
		const selected = authorization(metadata.runId, 'selected');
		mocks.readJournal
			.mockResolvedValueOnce(journal(metadata))
			.mockImplementationOnce(async (session) => {
				expect(session).toBe(transactionSession);
				steps.push('read');
				return journal(metadata, [appendedBetweenReads]);
			});
		written.length = 0;
		const authorize = vi.fn(async ({ current }) => {
			steps.push('authorize');
			expect(current.authorizations).toEqual([appendedBetweenReads]);
			return selected;
		});

		const result = await applyPgTransitionRun(
			{} as never,
			metadata.runId,
			policy,
			metadata.planDigest,
			{ authorize },
		);

		expect(result).toMatchObject({
			kind: 'settled',
			result: { durableOutcome: 'completed' },
		});
		expect(authorize).toHaveBeenCalledWith({
			run: metadata,
			plan,
			current: journal(metadata, [appendedBetweenReads]),
		});
		expect(mocks.appendAuthorization).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			selected,
		);
		expect(steps).toEqual([
			'begin',
			'lock',
			'open',
			'read',
			'authorize',
			'append',
			'commit',
		]);
		expect(mocks.session.query).not.toHaveBeenCalled();
		expect(written).toEqual([
			[
				'run:lifecycle',
				'[]',
				'[]',
				'selected',
				'operator',
				'2026-09-18T00:00:01.000Z',
				'plan-digest',
				'target-context-digest',
				'database-id',
				'0.3.0',
				'replayable',
				'1789689600.000000',
			],
		]);
	});

	it('stores nothing when the approval is already recorded', async () => {
		const metadata = run();
		const recorded = authorization(metadata.runId, 'recorded');
		mocks.readJournal.mockResolvedValue(journal(metadata, [recorded]));

		const result = await applyPgTransitionRun(
			{} as never,
			metadata.runId,
			policy,
			metadata.planDigest,
			{ authorize: async () => authorization(metadata.runId, 'recorded') },
		);

		expect(result).toMatchObject({
			kind: 'settled',
			result: { durableOutcome: 'completed' },
		});
		expect(steps).toEqual(['begin', 'lock', 'open', 'commit']);
	});
});
