import type {
	ApplicationStepOutcomeClaimPlan,
	ClaimToken,
	LedgerAddress,
	LedgerChainMember,
	OutcomeClaimPlan,
	SqlBearingOutcomeClaimPlan,
} from '@dbsp/types';
import { describe, expect, it } from 'vitest';
import { projectLedgerChain } from './lifecycle-interpreter.js';
import {
	admitOutcomeClaim,
	consumeClaimToken,
	findUniqueLedgerTerminal,
	outcomeClaimId,
} from './outcome-protocol.js';

type AdoptionOutcomeClaimPlan = Extract<
	OutcomeClaimPlan,
	{ readonly claimSpecies: 'adoption' }
>;

const address: LedgerAddress = {
	scope: 'schema',
	engine: 'postgresql',
	database: 'app',
	schema: 'tenant',
	kind: 'table',
	name: 'accounts',
};

const ledger = { scope: 'schema', schema: 'tenant' } as const;

function event(
	eventId: string,
	eventKind: LedgerChainMember['eventKind'],
	predecessor?: string,
): LedgerChainMember {
	return {
		eventId,
		address,
		eventKind,
		...(predecessor === undefined ? {} : { predecessor }),
		controller: 'deployment',
		controllerOid: '10',
	};
}

function plan(
	claimId = 'claim-1',
	claimKind: OutcomeClaimPlan['claimKind'] = 'intent',
): SqlBearingOutcomeClaimPlan {
	return {
		claimId,
		claimSpecies: 'sql-bearing',
		address,
		claimKind,
		statementBundle: {
			statements: [{ ordinal: 0, sql: 'CREATE TABLE accounts (id integer)' }],
		},
	};
}

function applicationPlan(
	step: 'once' | 'assert',
): ApplicationStepOutcomeClaimPlan {
	return {
		claimId: `application-${step}`,
		claimSpecies: 'application-step',
		address: { ...address, kind: 'application-step', name: 'items-backfill' },
		claimKind: 'intent',
		statementBundle: { statements: [] },
		applicationStep: step,
		declared: {
			value: { id: 'items-backfill', digest: 'v1', step },
			digest: 'v1',
		},
	};
}

function admit(
	value: OutcomeClaimPlan = plan(),
	events: readonly LedgerChainMember[] = [],
) {
	return admitOutcomeClaim({
		plan: value,
		projection: projectLedgerChain({ ledger, address, events }),
		...(events.length > 0
			? {
					currentController: { name: 'deployment', oid: '10' },
					liveAddress: {
						...address,
						catalogueIdentity: {
							engine: 'postgresql',
							format: 1,
							value: { oid: '42' },
						},
					},
				}
			: {}),
	});
}

describe('outcome claim admission (SC-30, SC-42)', () => {
	it('admits application once only from unknown and assert from unknown or managed without catalogue identity', () => {
		const applicationAddress = applicationPlan('assert').address;
		const managed = [
			{
				...event('application-intent', 'intent'),
				address: applicationAddress,
			},
			{
				...event('application-observed', 'observed', 'application-intent'),
				address: applicationAddress,
				observed: { value: { id: 'items-backfill' }, digest: 'v1' },
			},
		];
		expect(
			admitOutcomeClaim({
				plan: applicationPlan('once'),
				projection: projectLedgerChain({
					ledger,
					address: applicationAddress,
					events: managed,
				}),
				currentController: { name: 'deployment', oid: '10' },
			}),
		).toMatchObject({ kind: 'outcome-protocol-refused' });
		expect(
			admitOutcomeClaim({
				plan: applicationPlan('assert'),
				projection: projectLedgerChain({
					ledger,
					address: applicationAddress,
					events: managed,
				}),
				currentController: { name: 'deployment', oid: '10' },
			}),
		).toMatchObject({ kind: 'admitted-outcome-claim' });
		expect(
			admitOutcomeClaim({
				plan: applicationPlan('assert'),
				projection: projectLedgerChain({
					ledger,
					address: applicationAddress,
					events: managed,
				}),
				currentController: { name: 'other', oid: '11' },
			}),
		).toMatchObject({ kind: 'outcome-protocol-refused' });
	});
	it('selects exactly one terminal with one predecessor-set pass', () => {
		expect(
			findUniqueLedgerTerminal([
				event('root', 'intent'),
				event('terminal', 'observed', 'root'),
			]),
		).toMatchObject({ eventId: 'terminal' });
		expect(
			findUniqueLedgerTerminal([
				event('left', 'intent'),
				event('right', 'intent'),
			]),
		).toBeUndefined();
	});

	it('uses the lifecycle grammar rather than re-spelling its legal opening states', () => {
		const managed = [
			event('adopt-intent', 'adopt-intent'),
			{
				...event('adopt', 'adopt', 'adopt-intent'),
				catalogueIdentity: {
					engine: 'postgresql',
					format: 1,
					value: { oid: '42' },
				},
				observed: { value: { table: 'accounts' }, digest: 'observed' },
			},
		];
		expect(admit(plan('create'), []).kind).toBe('admitted-outcome-claim');
		expect(admit(plan('modify'), managed).kind).toBe('admitted-outcome-claim');
		expect(admit(plan('retire', 'retire-intent'), [])).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'retire-intent cannot open from stable state unknown',
		});
		expect(admit(plan('adopt', 'adopt-intent'), managed)).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'adopt-intent cannot open from stable state managed',
		});
	});

	it('admits a take-over adopt-intent from managed only for an index whose recorded identity is not live', () => {
		const identity = (oid: string) => ({
			engine: 'postgresql',
			format: 1,
			value: { oid },
		});
		const chainAt = (target: LedgerAddress, oid: string | undefined) => [
			{ ...event('adopt-intent', 'adopt-intent'), address: target },
			{
				...event('adopt', 'adopt', 'adopt-intent'),
				address: target,
				...(oid === undefined ? {} : { catalogueIdentity: identity(oid) }),
				observed: { value: { name: target.name }, digest: 'observed' },
			},
		];
		const takeOver = (
			target: LedgerAddress,
			extra: Partial<AdoptionOutcomeClaimPlan> = {},
		): AdoptionOutcomeClaimPlan => ({
			claimId: 'take-over',
			claimSpecies: 'adoption',
			address: target,
			claimKind: 'adopt-intent',
			statementBundle: { statements: [] },
			requiresVacancy: false,
			...extra,
		});
		const admitAt = (
			value: OutcomeClaimPlan,
			target: LedgerAddress,
			recordedOid: string | undefined,
			liveOid: string | undefined,
			controller = { name: 'deployment', oid: '10' },
		) =>
			admitOutcomeClaim({
				plan: value,
				projection: projectLedgerChain({
					ledger,
					address: target,
					events: chainAt(target, recordedOid),
				}),
				currentController: controller,
				liveAddress: {
					...target,
					...(liveOid === undefined
						? {}
						: { catalogueIdentity: identity(liveOid) }),
				},
			});
		const index: LedgerAddress = { ...address, kind: 'index', name: 'ix' };
		expect(admitAt(takeOver(index), index, '41', '42').kind).toBe(
			'admitted-outcome-claim',
		);
		expect(admitAt(takeOver(index), index, '42', '42')).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'adopt-intent for index ix refuses: its record is current',
		});
		expect(
			admitAt(takeOver(index), index, '41', '42', {
				name: 'other',
				oid: '11',
			}),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim take-over refuses managed-by-other controller deployment',
		});
		expect(
			admitAt(takeOver(index, { requiresVacancy: true }), index, '41', '42'),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'adopt-intent cannot open from stable state managed',
		});
		expect(admitAt(takeOver(address), address, '41', '42')).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'adopt-intent cannot open from stable state managed',
		});
		expect(
			admitAt(
				{ ...plan('take-over', 'adopt-intent'), address: index },
				index,
				'41',
				'42',
			),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'adopt-intent cannot open from stable state managed',
		});
		const identified = {
			...index,
			catalogueIdentity: identity('40'),
		} as LedgerAddress;
		expect(admitAt(takeOver(identified), index, undefined, '42')).toMatchObject(
			{
				kind: 'outcome-protocol-refused',
				reason: 'recorded address index ix has no catalogue identity',
			},
		);
		expect(
			admitOutcomeClaim({
				plan: takeOver(index),
				projection: projectLedgerChain({
					ledger,
					address: index,
					events: chainAt(index, '41'),
				}),
				currentController: { name: 'deployment', oid: '10' },
				liveAddress: {
					...index,
					name: 'other',
					catalogueIdentity: identity('42'),
				},
			}),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim take-over live identity was read for another address',
		});
		expect(admitAt(takeOver(index), index, undefined, '42')).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'recorded address index ix has no catalogue identity',
		});
		expect(admitAt(takeOver(index), index, '41', undefined)).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'live address index ix has no catalogue identity',
		});
	});

	it('scopes repeated lifecycles to execution and extends the address chain', () => {
		const first = outcomeClaimId('execution-1', 'step:0/root', address);
		const second = outcomeClaimId('execution-2', 'step:0/root', address);
		expect(second).not.toBe(first);
		const managed = [
			event(first, 'intent'),
			{
				...event('first-observed', 'observed', first),
				catalogueIdentity: {
					engine: 'postgresql',
					format: 1,
					value: { oid: '42' },
				},
				observed: { value: { table: 'accounts' }, digest: 'first' },
			},
		];
		const admitted = admit(plan(second), managed);
		if (admitted.kind === 'outcome-protocol-refused')
			throw new Error(admitted.reason);
		expect(admitted).toMatchObject({
			kind: 'admitted-outcome-claim',
			plan: { claimId: second },
		});
	});

	it('refuses a malformed or already-open chain before minting a token', () => {
		expect(admit(plan(), [event('one', 'intent', 'missing')])).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason:
				'claim claim-1 refuses malformed ledger chain: missing-predecessor',
		});
		expect(admit(plan(), [event('other', 'intent')])).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim claim-1 refuses open claim other',
		});
	});

	it('binds the fixed bundle to one claim token and consumes it exactly once', () => {
		const first = admit(plan('first'));
		const second = admit(plan('second'));
		expect(first.kind).toBe('admitted-outcome-claim');
		expect(second.kind).toBe('admitted-outcome-claim');
		if (
			first.kind !== 'admitted-outcome-claim' ||
			second.kind !== 'admitted-outcome-claim'
		)
			return;
		expect(
			consumeClaimToken(
				first.token,
				second.plan.claimId,
				second.plan.statementBundle.statements,
			),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim token belongs to claim first, not second',
		});
		expect(
			consumeClaimToken(first.token, first.plan.claimId, [
				{ ordinal: 0, sql: 'DROP TABLE accounts' },
			]),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: "statements are outside claim first's recorded bundle",
		});
		expect(
			consumeClaimToken(
				first.token,
				first.plan.claimId,
				first.plan.statementBundle.statements,
			),
		).toMatchObject({ statements: first.plan.statementBundle.statements });
		expect(
			consumeClaimToken(
				first.token,
				first.plan.claimId,
				first.plan.statementBundle.statements,
			),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim token for claim first has already been consumed',
		});
	});

	it('OBL-AUTH2 refuses a JavaScript-forged token at the public consumption facade', () => {
		const admitted = admit(plan('forged-token'));
		if (admitted.kind !== 'admitted-outcome-claim')
			throw new Error(admitted.reason);
		expect(
			consumeClaimToken(
				{} as unknown as ClaimToken,
				admitted.plan.claimId,
				admitted.plan.statementBundle.statements,
			),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim token was not minted by claim admission',
		});
	});

	it('OBL-AUTH2 refuses a reordered admitted statement bundle', () => {
		const admitted = admit({
			...plan('reordered-bundle'),
			statementBundle: {
				statements: [
					{ ordinal: 0, sql: 'CREATE TABLE accounts (id integer)' },
					{ ordinal: 1, sql: "COMMENT ON TABLE accounts IS 'managed'" },
				],
			},
		});
		if (admitted.kind !== 'admitted-outcome-claim')
			throw new Error(admitted.reason);
		expect(
			consumeClaimToken(admitted.token, admitted.plan.claimId, [
				admitted.plan.statementBundle.statements[1]!,
				admitted.plan.statementBundle.statements[0]!,
			]),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: "statements are outside claim reordered-bundle's recorded bundle",
		});
	});

	it('OBL-AUTH2 refuses an appended statement after admission', () => {
		const admitted = admit(plan('appended-bundle'));
		if (admitted.kind !== 'admitted-outcome-claim')
			throw new Error(admitted.reason);
		expect(
			consumeClaimToken(admitted.token, admitted.plan.claimId, [
				...admitted.plan.statementBundle.statements,
				{ ordinal: 1, sql: "COMMENT ON TABLE accounts IS 'attacker'" },
			]),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: "statements are outside claim appended-bundle's recorded bundle",
		});
	});

	it('refuses a hollow sql-bearing claim and malformed SQL bundle', () => {
		expect(
			admit({ ...plan(), statementBundle: { statements: [] } }),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim claim-1 has an empty statement bundle',
		});
		expect(
			admit({
				...plan(),
				statementBundle: {
					statements: [{ ordinal: 2, sql: 'CREATE TABLE x ()' }],
				},
			}),
		).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason: 'claim claim-1 has an invalid statement bundle at ordinal 0',
		});
	});

	it('refuses SQL carried by a cascade-covered claim by name', () => {
		const cascadeWithSql = {
			...plan('covered-member'),
			claimSpecies: 'cascade-covered',
			rootClaimId: 'destructive-root',
			statementBundle: {
				statements: [{ ordinal: 0, sql: 'DROP TABLE accounts' }],
			},
		} as unknown as OutcomeClaimPlan;
		expect(admit(cascadeWithSql)).toMatchObject({
			kind: 'outcome-protocol-refused',
			reason:
				'cascade-covered claim covered-member has a non-empty statement bundle',
		});
	});
});
