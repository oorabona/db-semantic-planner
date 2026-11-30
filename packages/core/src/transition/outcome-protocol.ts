import { createHash } from 'node:crypto';
import type {
	ClaimBundleStatement,
	ClaimStatementBundle,
	ClaimToken,
	LedgerAddress,
	LedgerChainMember,
	OutcomeClaimAdmission,
	OutcomeClaimAdmissionInput,
	OutcomeClaimPlan,
	OutcomeProtocolRefusal,
	OutcomeRecoveryClassification,
	OutcomeRecoveryInput,
	OutcomeRecoveryReadBack,
} from '@dbsp/types';
import * as transitionTypes from '@dbsp/types';
import { refusalFor, sameLedgerAddress } from '@dbsp/types';
import { admitRecordedIdentity } from './declaration.js';
import { claimOpensFrom } from './lifecycle-interpreter.js';
import { stableJson } from './stable-json.js';

interface ClaimTokenRecord {
	readonly claimId: string;
	readonly bundle: ClaimStatementBundle;
	consumed: boolean;
}

const tokenRecords = new WeakMap<object, ClaimTokenRecord>();

type ControllerIdentity = { readonly name: string; readonly oid: string };
type ControllerIdentityHelper = (
	recorded: ControllerIdentity,
	current: ControllerIdentity,
) => boolean;

const sameControllerIdentity =
	(
		transitionTypes as typeof transitionTypes & {
			readonly sameControllerIdentity?: ControllerIdentityHelper;
		}
	).sameControllerIdentity ??
	((recorded, current) =>
		recorded.name === current.name && recorded.oid === current.oid);

/**
 * Return the sole terminal member by predecessor topology, or undefined when
 * the chain has zero or multiple terminals. This remains linear for large
 * durable chains and centralizes the protocol's exactly-one-terminal rule.
 */
export function findUniqueLedgerTerminal<
	T extends {
		readonly eventId: string;
		readonly predecessor?: string;
	},
>(events: readonly T[]): T | undefined {
	const predecessors = new Set<string>();
	for (const event of events) {
		if (event.predecessor !== undefined) predecessors.add(event.predecessor);
	}
	let terminal: T | undefined;
	for (const event of events) {
		if (predecessors.has(event.eventId)) continue;
		if (terminal !== undefined) return undefined;
		terminal = event;
	}
	return terminal;
}

/**
 * The sole durable identity builder for a managed outcome claim. An address
 * is the stable chain key, while the claim id is execution-scoped:
 * hash(executionId, plannedClaimKey, address[, closureMemberKey]). Hashing the
 * canonical representation keeps the persisted identifier opaque, compact,
 * and free of serializer type tags.
 */
export function outcomeClaimId(
	executionId: string,
	plannedClaimKey: string,
	address: LedgerAddress,
	closureMemberKey?: string,
): string {
	return `dbsp.transition.outcome.${createHash('sha256')
		.update(
			stableJson({ executionId, plannedClaimKey, address, closureMemberKey }),
		)
		.digest('hex')}`;
}

/** Resolution and progress ids cannot collide across execution attempts either. */
export function outcomeClaimEventId(claimId: string, role: string): string {
	return `dbsp.transition.outcome.${createHash('sha256')
		.update(stableJson({ claimId, role }))
		.digest('hex')}`;
}

function refusal(reason: string): OutcomeProtocolRefusal {
	return { kind: 'outcome-protocol-refused', reason };
}

function bundleRefusal(
	plan: OutcomeClaimPlan,
): OutcomeProtocolRefusal | undefined {
	const statements = plan.statementBundle.statements;
	if (plan.claimSpecies === 'cascade-covered') {
		if (statements.length !== 0)
			return refusal(
				`cascade-covered claim ${plan.claimId} has a non-empty statement bundle`,
			);
		return undefined;
	}
	if (plan.claimSpecies === 'adoption') {
		if (plan.claimKind !== 'adopt-intent' || statements.length !== 0)
			return refusal(
				`adoption claim ${plan.claimId} has an invalid statement bundle`,
			);
		return undefined;
	}
	if (plan.claimSpecies === 'application-step') {
		if (plan.claimKind !== 'intent' || statements.length !== 0)
			return refusal(
				`application-step claim ${plan.claimId} has an invalid statement bundle`,
			);
		return undefined;
	}
	if (statements.length === 0)
		return refusal(`claim ${plan.claimId} has an empty statement bundle`);
	for (let index = 0; index < statements.length; index += 1) {
		const statement = statements[index];
		if (!statement || statement.ordinal !== index || statement.sql.length === 0)
			return refusal(
				`claim ${plan.claimId} has an invalid statement bundle at ordinal ${index}`,
			);
	}
	return undefined;
}

function fixedBundle(bundle: ClaimStatementBundle): ClaimStatementBundle {
	return Object.freeze({
		statements: Object.freeze(
			bundle.statements.map((statement) =>
				Object.freeze({ ordinal: statement.ordinal, sql: statement.sql }),
			),
		),
	});
}

/**
 * The sole token producer. The documented package API does not expose managed
 * DDL or ledger-append primitives; capability checks prevent accidental
 * bypass within supported integrations. This is not a security boundary
 * against code already running in this Node process or a database role
 * authorized to issue DDL or write ledger tables.
 */
export function mintClaimToken(plan: OutcomeClaimPlan): ClaimToken {
	const token = Object.freeze({}) as ClaimToken;
	tokenRecords.set(token, {
		claimId: plan.claimId,
		bundle: fixedBundle(plan.statementBundle),
		consumed: false,
	});
	return token;
}

/**
 * Reads the claim identity of a core-minted capability without exposing its
 * bundle or giving callers a way to mint one.
 */
export function claimIdForToken(token: ClaimToken): string | undefined {
	return tokenRecords.get(token)?.claimId;
}

/**
 * Consumes exactly one planned statement. The PostgreSQL execution sink calls
 * this immediately before it sends SQL, after it has verified the claim is
 * still open in the ledger.
 */
export function consumeClaimToken(
	token: ClaimToken,
	claimId: string,
	statements: readonly ClaimBundleStatement[],
): ClaimStatementBundle | OutcomeProtocolRefusal {
	const record = tokenRecords.get(token);
	if (!record) return refusal('claim token was not minted by claim admission');
	if (record.claimId !== claimId)
		return refusal(
			`claim token belongs to claim ${record.claimId}, not ${claimId}`,
		);
	if (record.consumed)
		return refusal(
			`claim token for claim ${claimId} has already been consumed`,
		);
	if (
		statements.length !== record.bundle.statements.length ||
		statements.some((statement, index) => {
			const expected = record.bundle.statements[index];
			return (
				expected === undefined ||
				expected.ordinal !== statement.ordinal ||
				expected.sql !== statement.sql
			);
		})
	)
		return refusal(`statements are outside claim ${claimId}'s recorded bundle`);
	record.consumed = true;
	return record.bundle;
}

/**
 * Admits an open claim from the one lifecycle grammar, and mints the execution
 * token only after the chain and plan-time bundle have both passed.
 */
export function admitOutcomeClaim(
	input: OutcomeClaimAdmissionInput,
): OutcomeClaimAdmission {
	const { plan, projection } = input;
	const bundleError = bundleRefusal(plan);
	if (bundleError) return bundleError;
	if (projection.kind !== 'projected-ledger-chain')
		return refusal(
			`claim ${plan.claimId} refuses malformed ledger chain: ${projection.reason.code}`,
		);
	if (!sameLedgerAddress(plan.address, projection.address))
		return refusal(
			`claim ${plan.claimId} address does not match its ledger chain`,
		);
	if (projection.openClaim !== undefined)
		return refusal(
			`claim ${plan.claimId} refuses open claim ${projection.openClaim.event.eventId}`,
		);
	if (plan.claimSpecies === 'application-step') {
		if (plan.applicationStep === 'once' && projection.stableState !== 'unknown')
			return refusal(
				`application-step once ${plan.claimId} cannot open from stable state ${projection.stableState}`,
			);
		if (
			plan.applicationStep === 'assert' &&
			projection.stableState !== 'unknown' &&
			projection.stableState !== 'managed'
		)
			return refusal(
				`application-step assert ${plan.claimId} cannot open from stable state ${projection.stableState}`,
			);
		if (projection.stableState === 'managed') {
			const terminal = findUniqueLedgerTerminal(projection.events);
			if (!terminal)
				return refusal(
					`claim ${plan.claimId} refuses managed chain without terminal`,
				);
			const currentController = input.currentController;
			const controllerOid = (
				terminal as LedgerChainMember & {
					readonly controllerOid?: string;
				}
			).controllerOid;
			if (!currentController)
				return refusal(
					`claim ${plan.claimId} refuses unreadable current controller identity`,
				);
			if (!controllerOid)
				return refusal(
					`claim ${plan.claimId} refuses managed controller without recorded OID`,
				);
			if (
				!sameControllerIdentity(
					{ name: terminal.controller, oid: controllerOid },
					currentController,
				)
			)
				return refusal(
					`claim ${plan.claimId} refuses managed-by-other controller ${terminal.controller}`,
				);
		}
		return {
			kind: 'admitted-outcome-claim',
			plan,
			stableStateBeforeClaim: projection.stableState,
			token: mintClaimToken(plan),
		};
	}
	// A take-over from `managed` (an index whose recorded identity went stale)
	// never claims a vacancy; one that does gets the opening-state refusal.
	const takeOver =
		plan.claimKind === 'adopt-intent' && projection.stableState === 'managed';
	if (
		!claimOpensFrom(
			plan.claimKind,
			projection.stableState,
			plan.address.kind,
		) ||
		(takeOver &&
			(plan.requiresVacancy === true || plan.claimSpecies !== 'adoption'))
	)
		return refusal(
			`${plan.claimKind} cannot open from stable state ${projection.stableState}`,
		);
	if (projection.stableState === 'managed' && plan.requiresVacancy !== true) {
		const terminal = findUniqueLedgerTerminal(projection.events);
		if (!terminal)
			return refusal(
				`claim ${plan.claimId} refuses managed chain without terminal`,
			);
		const currentController = (
			input as OutcomeClaimAdmissionInput & {
				readonly currentController?: ControllerIdentity;
			}
		).currentController;
		const controllerOid = (
			terminal as LedgerChainMember & {
				readonly controllerOid?: string;
			}
		).controllerOid;
		if (currentController) {
			if (!controllerOid)
				return refusal(
					`claim ${plan.claimId} refuses managed controller without recorded OID`,
				);
			if (
				!sameControllerIdentity(
					{ name: terminal.controller, oid: controllerOid },
					currentController,
				)
			)
				return refusal(
					`claim ${plan.claimId} refuses managed-by-other controller ${terminal.controller}`,
				);
		} else
			return refusal(
				`claim ${plan.claimId} refuses unreadable current controller identity`,
			);
		if (!input.liveAddress)
			return refusal(
				`claim ${plan.claimId} refuses missing live identity admission`,
			);
		const recorded = terminal.catalogueIdentity
			? { ...plan.address, catalogueIdentity: terminal.catalogueIdentity }
			: plan.address;
		if (takeOver) {
			// The take-over replaces a record whose identity is no longer live:
			// both identities must be present and differ.
			if (terminal.catalogueIdentity === undefined)
				return refusal(
					`recorded address ${recorded.kind} ${recorded.name} has no catalogue identity`,
				);
			if (!sameLedgerAddress(plan.address, input.liveAddress))
				return refusal(
					`claim ${plan.claimId} live identity was read for another address`,
				);
			if (input.liveAddress.catalogueIdentity === undefined)
				return refusal(
					`live address ${input.liveAddress.kind} ${input.liveAddress.name} has no catalogue identity`,
				);
			if (admitRecordedIdentity(recorded, input.liveAddress).ok)
				return refusal(
					`adopt-intent for ${recorded.kind} ${recorded.name} refuses: its record is current`,
				);
		} else {
			const identity = admitRecordedIdentity(recorded, input.liveAddress);
			if (!identity.ok) return refusal(identity.detail);
		}
	}
	return {
		kind: 'admitted-outcome-claim',
		plan,
		stableStateBeforeClaim: projection.stableState,
		token: mintClaimToken(plan),
	};
}

function recoveryPending(
	input: OutcomeRecoveryInput,
	reason: string,
	reasonCode?: 'catalogue-unavailable',
): OutcomeRecoveryClassification {
	return {
		kind: 'outcome-recovery-pending',
		address: input.projection.address,
		reason,
		...(reasonCode === undefined ? {} : { reasonCode }),
	};
}

function appendRecovery(
	input: OutcomeRecoveryInput,
	readBack: OutcomeRecoveryReadBack,
	eventKind: 'refused' | 'observed' | 'absent' | 'indeterminate' | 'resolved',
	reason: string,
): OutcomeRecoveryClassification {
	const projection = input.projection;
	if (projection.kind !== 'projected-ledger-chain')
		return {
			kind: 'outcome-recovery-malformed-chain',
			address: projection.address,
			reason: projection.reason.code,
		};
	const claim = projection.openClaim;
	const predecessor = findUniqueLedgerTerminal(projection.events);
	if (!claim || !predecessor)
		return recoveryPending(
			input,
			'recovery could not identify the open claim terminal',
		);
	return {
		kind: 'outcome-recovery-append',
		address: projection.address,
		resolution: {
			eventKind,
			predecessor: predecessor.eventId,
			rootClaimId: claim.event.eventId,
			reason,
			readBack,
			...(eventKind === 'refused'
				? {
						refusal: refusalFor('ERR-11', {
							address: projection.address,
							state: projection.stableState,
						}),
					}
				: {}),
		},
	};
}

/**
 * Classifies one open outcome-protocol claim from a fresh catalogue read.
 * It never issues DDL; its only mutation instruction is an append for the
 * adapter to perform after the read has completed.  Calling this once per
 * address deliberately keeps interrupted closures independently recoverable.
 */
export async function classifyOutcomeRecovery(
	input: OutcomeRecoveryInput,
): Promise<OutcomeRecoveryClassification> {
	const projection = input.projection;
	if (projection.kind !== 'projected-ledger-chain')
		return {
			kind: 'outcome-recovery-malformed-chain',
			address: projection.address,
			reason: projection.reason.code,
		};
	if (projection.openClaim === undefined)
		return {
			kind: 'outcome-recovery-no-open-claim',
			address: projection.address,
		};

	const claim = projection.openClaim;
	if (claim.phase === 'indeterminate') {
		if (!input.resolveIndeterminate)
			return {
				kind: 'outcome-recovery-blocked',
				address: projection.address,
				reason:
					'indeterminate claim remains blocked until resolved with a read-back',
			};
		const evidence = input.indeterminateEvidence;
		if (
			evidence === undefined ||
			evidence.claimId !== claim.event.eventId ||
			evidence.executionId !== claim.event.executionId ||
			evidence.plannedClaimKey !== claim.event.plannedClaimKey ||
			evidence.persistedBundleDigest !== evidence.admittedBundleDigest ||
			evidence.planDigest !== evidence.externalDdlExclusion.planDigest ||
			!sameLedgerAddress(
				evidence.externalDdlExclusion.address,
				projection.address,
			)
		)
			return {
				kind: 'outcome-recovery-blocked',
				address: projection.address,
				reason:
					'indeterminate claim refuses a missing or mismatched admission envelope',
			};
	}

	// The envelope gates indeterminate reconciliation before it is allowed to
	// consult an operation-specific read-back. A failed read remains pending,
	// including a claim that has not reached DDL.
	const readBack = await input.catalogue(projection.address);
	if (readBack.kind === 'catalogue-unavailable')
		return recoveryPending(input, readBack.reason, 'catalogue-unavailable');

	if (claim.phase === 'indeterminate') {
		// `applied` means the operation compared this claim's recorded expected
		// declaration/identity to its own address's live shape field-by-field;
		// generic same-name presence proves only that a name exists.
		if (readBack.effect !== 'applied')
			return {
				kind: 'outcome-recovery-blocked',
				address: projection.address,
				reason:
					'indeterminate claim requires an operation-specific applied read-back',
			};
		if (claim.kind === 'intent') {
			if (readBack.kind === 'present')
				return appendRecovery(
					input,
					readBack,
					'resolved',
					'resolved intent is supported by the catalogue read-back',
				);
			if (claim.stableStateBeforeClaim !== 'managed')
				return appendRecovery(
					input,
					readBack,
					'resolved',
					'resolved intent absence is supported by the catalogue read-back',
				);
			return {
				kind: 'outcome-recovery-blocked',
				address: projection.address,
				reason:
					'catalogue absence cannot resolve an indeterminate modify intent to managed',
			};
		}
		if (claim.kind === 'retire-intent')
			return appendRecovery(
				input,
				readBack,
				'resolved',
				readBack.kind === 'absent'
					? 'resolved retirement absence is supported by the catalogue read-back'
					: 'resolved retirement is supported by the catalogue read-back',
			);
		return {
			kind: 'outcome-recovery-blocked',
			address: projection.address,
			reason: `indeterminate ${claim.kind} has no resolved grammar column`,
		};
	}

	if (claim.phase === 'claimed')
		return appendRecovery(
			input,
			readBack,
			'refused',
			'recovery read live state before refusing a claim that never reached executing',
		);

	if (claim.kind === 'intent') {
		// A committed executing marker records only that the sender was allowed to
		// proceed; it does not prove that SQL left the process.  Catalogue absence
		// is therefore decisive evidence that this creation was not issued.  Test
		// this before an operation-specific verifier: a verifier can only call the
		// present-object case unverifiable (for example an invalid concurrent index).
		if (readBack.kind === 'absent')
			return appendRecovery(
				input,
				readBack,
				'refused',
				'recovery read-back proves no effect after executing',
			);
		// A managed alteration can keep its catalogue object while doing nothing.
		// When the operation's own postcondition observation proves its expected
		// before-state, that is stronger than generic catalogue presence.
		if (readBack.effect === 'no-effect')
			return appendRecovery(
				input,
				readBack,
				'refused',
				'recovery operation read-back proves no effect after executing',
			);
		if (readBack.effect === 'unverifiable')
			return recoveryPending(
				input,
				'recovery operation read-back cannot verify effect after executing',
			);
		if (
			claim.stableStateBeforeClaim === 'managed' &&
			readBack.effect !== 'applied'
		)
			return recoveryPending(
				input,
				'recovery executing managed modification requires an operation-specific applied read-back',
			);
		if (
			claim.stableStateBeforeClaim !== 'managed' &&
			!input.acceptedExternalDdlExclusion
		)
			return appendRecovery(
				input,
				readBack,
				'indeterminate',
				'create read-back requires claim-bound external-ddl-exclusion and operation postcondition evidence',
			);
		return appendRecovery(
			input,
			readBack,
			'observed',
			'recovery observed the live catalogue read-back after executing',
		);
	}
	if (claim.kind === 'retire-intent') {
		if (readBack.kind === 'absent')
			return appendRecovery(
				input,
				readBack,
				'absent',
				'recovery observed retirement absence after executing',
			);
		return recoveryPending(
			input,
			'retirement remains unverifiable because the catalogue object is present',
		);
	}

	// Readdress and adopt never have an executing edge in their own grammar.
	return recoveryPending(
		input,
		`executing ${claim.kind} is not a recoverable lifecycle edge`,
	);
}
