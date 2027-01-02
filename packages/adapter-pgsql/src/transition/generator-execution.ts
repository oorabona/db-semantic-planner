/** Live-only executor for the no-argument schema-differ plan. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
	canonicalJsonDigest,
	decideDestructiveDecision,
	escapeDiagnosticText,
	outcomeClaimEventId,
	outcomeClaimId,
	projectLedgerChain,
	type ValidatedManagedStepManifest,
	validateNormalizedManagedStepManifest,
} from '@dbsp/core/internal';
import type {
	DbCasing,
	DestructiveAuthorityEvidence,
	LedgerAddress,
	LedgerChainMember,
	LedgerClaimKind,
	LedgerHome,
	LedgerPayload,
	ManagedStepCreationDigest,
	NormalizedManagedStep,
	TableIR,
} from '@dbsp/types';
import type {
	CascadeCoveredOutcomeClaimPlan,
	ContainmentClosureDestructiveOutcome,
	ScopedApprovalSet,
} from '@dbsp/types/internal';
import { ledgerAddressKey } from '@dbsp/types/internal';
import type { Pool, PoolClient } from 'pg';
import {
	isStandaloneAutomaticForeignKeyIndex,
	pgCreationRecord,
	recordedPgCreationDigest,
} from '../ddl/creation-digest.js';
import {
	readGeneratedPostcondition,
	readGeneratedPostconditionReadBack,
} from '../ddl/generated-postcondition-reader.js';
import {
	type GeneratedPostconditionSession,
	isStructuralMismatchFailure,
	withGeneratedPostconditionSession,
	withPinnedGeneratedPostconditionSession,
} from '../ddl/generated-postcondition-verifier.js';
import {
	comparePgDeclaredAdoptionSchema,
	modelForRecordedAdoption,
	type PgAdoptionCatalogRead,
} from '../ddl/live-diff.js';
import { pgDeclaredSequenceAdoptionDeclaration } from '../ddl/managed-step-manifest.js';
import { readPgIndexInventory } from '../introspection.js';
import {
	executePgDeclaredAdoption,
	preflightPgDeclaredAdoption,
} from './adoption.js';
import { readPgCatalogueIdentity } from './catalogue-identity.js';
import { readPgLedgerAddressChain } from './chain-reader.js';
import type { PgGeneratedDdlSettings } from './generated-ddl-settings.js';
import type { TransitionJournalQueryable } from './journal.js';
import { acquirePgLedgerLocks, pgLedgerLockFailureDetail } from './ledger.js';
import {
	beginPgOutcome,
	commitPgOutcome,
	executePgAdmittedOperation,
	objectLabel,
	PgCommitAcknowledgementAmbiguousError,
	type PgLockedRun,
	type PgOutcomeCheckpointObserver,
	rollbackPgOutcomeGroup,
	withPgOutcomeSession,
} from './outcome-protocol.js';
import { executePgPersistedTableReaddress } from './readdress.js';
import { readPgLedgerScopeCurrency } from './reinitialize-preflight.js';
import {
	pgReplacedTablesToCheck,
	readPgPartitionRemovalRefusal,
	readPgRemovalEffectsClosure,
	readPgReplacementRowSecurityRefusal,
} from './removal-containment.js';

type GeneratorExecutionExecutor = Pool | Pick<PoolClient, 'query' | 'release'>;

/** Converge-owned checks the transactional index operations run under their locks. */
export interface PgGeneratorIndexOperations {
	/**
	 * Prove an index adoption on the transaction session, after the ledger and
	 * parent table locks. `oid` and `observed` come from one catalogue read.
	 */
	readonly proveAdoption: (
		executor: TransitionJournalQueryable,
		step: NormalizedManagedStep,
		parentRelationOid: string,
	) => Promise<
		| {
				readonly kind: 'match';
				readonly oid: string;
				readonly observed: LedgerPayload;
		  }
		| { readonly kind: 'refused'; readonly reason: string }
	>;
	/**
	 * Re-records of an index whose managed record names a stale OID, by step
	 * key: the chain must still record that OID under the locks.
	 */
	readonly reRecords?: ReadonlyMap<string, { readonly recordedOid: string }>;
	/**
	 * The rich read-back an index creation records: the whole definition
	 * projection, read on the transaction session.
	 */
	readonly observeIndex?: (
		executor: TransitionJournalQueryable,
		address: LedgerAddress,
	) => Promise<
		{ readonly oid: string; readonly observed: LedgerPayload } | undefined
	>;
	/**
	 * A re-record's read-back: re-read the index on the transaction session and
	 * refuse unless its OID and whole projection equal the proof's.
	 */
	readonly confirmReRecord?: (
		executor: TransitionJournalQueryable,
		step: NormalizedManagedStep,
		proof: { readonly oid: string; readonly observed: LedgerPayload },
	) => Promise<string | undefined>;
	/** Re-check converge's removal rules under the locks; a reason refuses. */
	readonly recheckRemoval: (
		executor: TransitionJournalQueryable,
		step: NormalizedManagedStep,
	) => Promise<string | undefined>;
}

type IndexOperationOutcome =
	| { readonly kind: 'completed' }
	| { readonly kind: 'refused'; readonly detail: string }
	| { readonly kind: 'failed'; readonly detail: string }
	| { readonly kind: 'ambiguous'; readonly detail: string };

function managedSteps(manifest: ValidatedManagedStepManifest) {
	return manifest.steps;
}

/**
 * A reviewed replacement selector is canonicalized as `table:<name>`, while
 * the CLI has always accepted the unqualified table name as a shorthand. Keep
 * the comparison at the reviewed manifest boundary so every subsequent
 * authority decision sees the same selected set.
 */
function matchesReviewedReplacementSelector(
	reviewed: string,
	provided: string,
): boolean {
	return (
		provided === reviewed ||
		(reviewed.startsWith('table:') &&
			provided === reviewed.slice('table:'.length))
	);
}

type DestructiveRefusal = {
	/** The exact live authority that remained withheld at admission. */
	readonly withheldAuthority: string;
	/** The object that the refusal names, when it names one. */
	readonly address?: LedgerAddress;
	/** `managed` when the ledger records that dbsp manages the object, else `unknown`. */
	readonly state?: 'managed' | 'unknown';
};

export type GeneratorExecutionResult = (
	| { readonly outcome: 'completed' }
	| {
			readonly outcome: 'partially-applied';
			readonly detail: string;
			readonly completedStepKeys: readonly string[];
			readonly notStartedStepKeys: readonly string[];
			/**
			 * The authority that refused the destructive step that stopped the run. The
			 * removal of an index in a transaction gives its reason in `detail` only.
			 */
			readonly refusal?: DestructiveRefusal;
	  }
	| { readonly outcome: 'selection-incomplete'; readonly detail: string }
	| {
			readonly outcome: 'adoption-refused';
			readonly detail: string;
			/** The object whose adoption was refused. */
			readonly refusal?: { readonly address: LedgerAddress };
	  }
	| { readonly outcome: 'readdress-unsupported'; readonly detail: string }
	| { readonly outcome: 'readdress-refused'; readonly detail: string }
	| {
			readonly outcome: 'destructive-authority-refused';
			readonly detail: string;
			/** The step that was refused, when the steps before it had nothing to do. */
			readonly refusedStepKey?: string | undefined;
			readonly refusal?: DestructiveRefusal;
	  }
	| { readonly outcome: 'prior-step-events-refusal'; readonly detail: string }
	| {
			readonly outcome: 'recovery-required';
			readonly claimId: string;
			readonly detail: string;
	  }
	| { readonly outcome: 'transport-ambiguous'; readonly detail: string }
	| { readonly outcome: 'execution-failed'; readonly detail: string }
) & {
	/** The replayed creations skipped without comparing their intent, when there are any. */
	readonly unverified?: readonly CreationUnverifiedEntry[];
};

function validateAtomicCreationGroup(
	manifest: ValidatedManagedStepManifest,
	keys: readonly string[] | undefined,
): string | undefined {
	if (!keys || keys.length === 0) return undefined;
	const steps = managedSteps(manifest);
	const stepByKey = new Map(
		steps.map((step, manifestIndex) => [step.stepKey, { step, manifestIndex }]),
	);
	const seen = new Set<string>();
	const positions: number[] = [];
	for (const key of keys) {
		if (seen.has(key)) return `atomic creation group repeats step ${key}`;
		seen.add(key);
		const entry = stepByKey.get(key);
		if (!entry) return `atomic creation group names unknown step ${key}`;
		const { step, manifestIndex } = entry;
		if (step.classification !== 'non-destructive')
			return `atomic creation group step ${key} is not non-destructive`;
		if (step.lifecycle)
			return `atomic creation group step ${key} has unsupported lifecycle ${step.lifecycle.kind}`;
		positions.push(manifestIndex);
	}
	const first = positions[0];
	if (
		first === undefined ||
		positions.some((position, index) => position !== first + index)
	)
		return 'atomic creation group must be contiguous in manifest order';
	return undefined;
}

/**
 * Adoption uses the declared-adoption comparison of the other adoption paths, on
 * the executor the admission hands over, so it reads the live foreign-key facts.
 */
async function adoptionShapeMatches(
	executor: TransitionJournalQueryable,
	schema: string,
	shape: TableIR,
	dbCasing: DbCasing,
	catalogRead?: PgAdoptionCatalogRead,
): Promise<boolean> {
	const diff = await comparePgDeclaredAdoptionSchema({
		executor: executor as Pool | PoolClient,
		model: modelForRecordedAdoption(shape),
		schema,
		// The recorded shape is the declared (logical) table: the plan's casing names it physically.
		dbCasing,
		...(catalogRead === undefined ? {} : { catalogRead }),
	});
	// The comparison is scoped to this one declared table: any change is a mismatch, whatever its physical name.
	return diff.changes.length === 0;
}

const SYSTEM_LEDGER_SCHEMAS = new Set([
	'pg_toast',
	'pg_catalog',
	'information_schema',
]);

/** Preserves the candidate that made ledger-home evidence impossible. */
class SystemSchemaLedgerHomeError extends Error {
	readonly address: LedgerAddress;

	constructor(address: LedgerAddress) {
		super(
			`SystemSchemaLedgerHomeError: ledger home is unavailable for system schema ${address.schema}: ${ledgerAddressKey(address)}`,
		);
		this.name = 'SystemSchemaLedgerHomeError';
		this.address = address;
	}
}

function home(address: LedgerAddress): LedgerHome {
	if (
		address.scope !== 'database' &&
		address.schema &&
		SYSTEM_LEDGER_SCHEMAS.has(address.schema)
	)
		throw new SystemSchemaLedgerHomeError(address);
	return address.scope === 'database'
		? ({ scope: 'database' } as const)
		: address.schema
			? ({ scope: 'schema', schema: address.schema } as const)
			: (() => {
					throw new Error(
						`schema-scoped generated address ${address.name} has no schema ledger`,
					);
				})();
}

function acceptance(planDigest: string, approval: ScopedApprovalSet) {
	return approval.approvals.some(
		(grant) => grant.class === `destructive-plan-accepted:${planDigest}`,
	) === true
		? 'destructive-plan-accepted'
		: 'absent';
}

/**
 * Preserve the authority axis in the public generated-removal result.  The
 * interpreter still makes the decision; this is presentation metadata for a
 * refusal that has already been reached under the admission lock.
 */
function withheldDestructiveAuthority(
	evidence: DestructiveAuthorityEvidence,
): string | undefined {
	if (
		evidence.declaration !== 'requires-removal' &&
		evidence.declaration !== 'requires-lossy-change' &&
		evidence.declaration !== 'replacement-requested-by-plan'
	)
		return 'destructive declaration authority';
	if (evidence.ownership !== 'managed-by-me')
		return 'destructive ownership authority';
	if (evidence.catalogueIdentity !== 'matches-recorded')
		return 'destructive catalogue identity authority';
	if (evidence.operatorAcceptance !== 'destructive-plan-accepted')
		return 'destructive operator acceptance authority';
	if (
		evidence.containment !== undefined &&
		evidence.containment !== 'all-contained-or-managed'
	)
		return 'destructive containment authority';
	if (evidence.ledgerLineage !== 'matches-database')
		return 'destructive ledger lineage authority';
	return undefined;
}

/** Admission can reject policy/currency before invoking the live callback. */
function withheldDestructiveAuthorityFromReason(
	reason: string,
): string | undefined {
	if (
		reason.includes('operator acceptance') ||
		reason.includes('destructive approval outside its trust root')
	)
		return 'destructive operator acceptance authority';
	if (reason.includes('ledger lineage'))
		return 'destructive ledger lineage authority';
	return undefined;
}

async function databaseId(
	executor: TransitionJournalQueryable,
): Promise<string> {
	const result = await executor.query(
		'SELECT current_database() AS database_id',
	);
	const database = result.rows[0]?.database_id;
	if (typeof database !== 'string' || database.length === 0)
		throw new Error(
			'schema-differ generator could not read current database identity',
		);
	return database;
}

type LedgerQueryable = Parameters<typeof readPgLedgerAddressChain>[0];

/** A checked-out client owns its session and must never be checked out again. */
function isPoolQueryable(
	executor: GeneratorExecutionExecutor,
): executor is Pool {
	return (
		'connect' in executor &&
		typeof executor.connect === 'function' &&
		!('release' in executor && typeof executor.release === 'function')
	);
}

async function managed(
	executor: LedgerQueryable,
	address: LedgerAddress,
): Promise<boolean> {
	// Let a ledger read failure reach readPgRemovalEffectsClosure's catch so it
	// remains an undecidable closure with its PostgreSQL reason, rather than
	// misclassifying unreadable ownership as an unmanaged dependent.
	const chain = await readPgLedgerAddressChain(
		executor,
		home(address),
		address,
	);
	const projection = projectLedgerChain(chain);
	return (
		projection.kind === 'projected-ledger-chain' &&
		projection.stableState === 'managed'
	);
}

/** Why a skipped replayed creation was not compared with the creation recorded at its address. */
export type CreationUnverifiedReason =
	| 'record-without-digest'
	| 'plan-without-digest'
	| 'format-differs';

/** A replayed creation step that was skipped without comparing its intent. */
export interface CreationUnverifiedEntry {
	readonly stepKey: string;
	readonly reason: CreationUnverifiedReason;
}

type CreationReplay =
	| {
			readonly kind: 'applied';
			readonly unverified?: CreationUnverifiedReason;
	  }
	| { readonly kind: 'divergent'; readonly declarationDiffers?: true }
	| { readonly kind: 'unproven' };

/**
 * The creation digest recorded by the claim the address's terminal event
 * closes. Only an `observed` or `resolved` closure of an `intent` whose
 * payload is exactly `{ creationDigestFormat, creationDigest }` gives one;
 * anything after the creation (an alteration, an adoption, a re-addressing)
 * is the terminal and gives none.
 */
function recordedCreationDigest(
	events: readonly LedgerChainMember[],
	terminal: LedgerChainMember,
): ManagedStepCreationDigest | undefined {
	if (
		(terminal.eventKind !== 'observed' && terminal.eventKind !== 'resolved') ||
		terminal.rootClaimId === undefined
	)
		return undefined;
	const intents = events.filter(
		(event) =>
			event.eventKind === 'intent' &&
			event.rootClaimId === terminal.rootClaimId,
	);
	if (intents.length !== 1) return undefined;
	return recordedPgCreationDigest(intents[0]?.declared);
}

/**
 * A generator document is re-evaluated against live state on every delivery.
 * Once a creation claim has already reached its managed terminal state, its
 * address being present is evidence of that earlier delivery, not permission to
 * send its fixed bundle again. The replay first requires the identity the
 * ledger recorded at its terminal event. It then compares the step's creation
 * digest with the one recorded by the claim that terminal event closes: a
 * different digest in the same format is `divergent` (another declaration
 * created the object); an equal one goes on. When the two cannot be compared
 * (either side has none, or their formats differ), the step goes on and, if it
 * is skipped, says why. Last, the facts this step's postcondition reads are
 * checked; a kind whose postcondition reads only its identity is accepted on
 * that identity. A structural mismatch is `divergent`. A `divergent` step
 * refuses the address before opening a claim, so the ledger keeps the identity
 * of the object in place. A proof that fails for another reason, such as a
 * default its scratch copy cannot take, reports that error. Any other occupant
 * is `unproven` and follows the vacancy refusal.
 */
async function alreadyAppliedCreation(
	executor: LedgerQueryable,
	address: LedgerAddress,
	step: NormalizedManagedStep,
	prove: <T>(
		work: (session: GeneratedPostconditionSession) => Promise<T>,
	) => Promise<T>,
): Promise<CreationReplay> {
	const live = await readPgCatalogueIdentity(executor, address);
	if (!live?.catalogueIdentity) return { kind: 'unproven' };
	const chain = await readPgLedgerAddressChain(
		executor,
		home(address),
		address,
	);
	const projection = projectLedgerChain(chain);
	const terminal = chain.terminalMember;
	if (
		projection.kind !== 'projected-ledger-chain' ||
		projection.stableState !== 'managed' ||
		terminal?.catalogueIdentity === undefined ||
		!isDeepStrictEqual(terminal.catalogueIdentity, live.catalogueIdentity)
	)
		return { kind: 'unproven' };
	// A standalone automatic foreign key index records no digest: its
	// catalogue check alone decides, without an entry.
	const automatic = isStandaloneAutomaticForeignKeyIndex(step);
	const recorded = automatic
		? undefined
		: recordedCreationDigest(chain.events, terminal);
	const planned = step.creationDigest;
	const unverified: CreationUnverifiedReason | undefined = automatic
		? undefined
		: recorded === undefined
			? 'record-without-digest'
			: planned === undefined
				? 'plan-without-digest'
				: recorded.format !== planned.format
					? 'format-differs'
					: undefined;
	if (
		!automatic &&
		unverified === undefined &&
		recorded?.digest !== planned?.digest
	)
		return { kind: 'divergent', declarationDiffers: true };
	try {
		await prove((session) =>
			readGeneratedPostcondition(session, step, address),
		);
		return unverified === undefined
			? { kind: 'applied' }
			: { kind: 'applied', unverified };
	} catch (error) {
		if (isStructuralMismatchFailure(error)) return { kind: 'divergent' };
		throw error;
	}
}

function occupiedRefusal(claimId: string, address: LedgerAddress): string {
	return `creation claim ${claimId} refuses occupied live address ${address.name}`;
}

function replayRefusal(
	claimId: string,
	address: LedgerAddress,
	replay: { readonly declarationDiffers?: true },
): string {
	return replay.declarationDiffers
		? `${occupiedRefusal(claimId, address)}: another declaration created it; this stored plan's declaration differs. Plan again: a new plan does nothing where the database already matches.`
		: occupiedRefusal(claimId, address);
}

function observed(address: LedgerAddress): LedgerPayload {
	return {
		value: { kind: address.kind, name: address.name },
		digest: `generator:${address.kind}:${address.name}`,
	};
}

function containedBy(root: LedgerAddress, candidate: LedgerAddress): boolean {
	for (let parent = candidate.parent; parent; parent = parent.parent) {
		if (
			parent.engine === root.engine &&
			parent.database === root.database &&
			parent.schema === root.schema &&
			parent.kind === root.kind &&
			parent.name === root.name
		)
			return true;
	}
	return false;
}

async function destructiveEvidence(input: {
	readonly executor: LedgerQueryable;
	readonly address: LedgerAddress;
	readonly classification: import('@dbsp/types/internal').ManagedStepClassification;
	readonly selection?: NormalizedManagedStep['selection'];
	readonly planDigest: string;
	readonly approval: ScopedApprovalSet;
}): Promise<{
	readonly evidence: DestructiveAuthorityEvidence;
	readonly containment?: Awaited<
		ReturnType<typeof readPgRemovalEffectsClosure>
	>;
}> {
	const { executor, address } = input;
	let ownership: DestructiveAuthorityEvidence['ownership'] = 'uncomputable';
	let catalogueIdentity: DestructiveAuthorityEvidence['catalogueIdentity'] =
		'catalogue-unavailable';
	let ledgerLineage: DestructiveAuthorityEvidence['ledgerLineage'] =
		'unreadable';
	try {
		const chain = await readPgLedgerAddressChain(
			executor,
			home(address),
			address,
		);
		const projection = projectLedgerChain(chain);
		ownership =
			projection.kind === 'projected-ledger-chain'
				? projection.stableState === 'managed'
					? 'managed-by-me'
					: projection.stableState === 'unknown'
						? 'unknown'
						: 'blocked'
				: 'uncomputable';
		const live = await readPgCatalogueIdentity(executor, address);
		const recorded = chain.terminalMember?.catalogueIdentity;
		catalogueIdentity = !live
			? 'object-absent'
			: recorded === undefined
				? 'differs'
				: isDeepStrictEqual(live.catalogueIdentity, recorded)
					? 'matches-recorded'
					: 'differs';
		const currency = await readPgLedgerScopeCurrency(executor, home(address));
		ledgerLineage =
			currency.kind === 'current' ? 'matches-database' : 'differs';
	} catch {
		// The authority table intentionally turns every unreadable live fact into a refusal.
	}
	let containment:
		| Awaited<ReturnType<typeof readPgRemovalEffectsClosure>>
		| undefined;
	let containmentOutcome: ContainmentClosureDestructiveOutcome | undefined;
	if (input.classification === 'removal') {
		containment = await readPgRemovalEffectsClosure({
			executor,
			root: address,
			isManaged: (candidate) => managed(executor, candidate),
		});
		containmentOutcome = containment.kind;
	}
	return {
		evidence: {
			declaration:
				input.classification === 'removal'
					? input.selection?.kind === 'replacement'
						? 'replacement-requested-by-plan'
						: 'requires-removal'
					: 'requires-lossy-change',
			...(input.selection?.kind === 'replacement'
				? { replacementAddress: address }
				: {}),
			ownership,
			catalogueIdentity,
			operatorAcceptance: acceptance(input.planDigest, input.approval),
			...(containmentOutcome === undefined
				? {}
				: { containment: containmentOutcome }),
			...(containment?.kind === 'reaches-unmanaged'
				? { containmentUnmanaged: containment.unmanaged }
				: {}),
			...(containment?.kind === 'undecidable'
				? { containmentReason: containment.reason }
				: {}),
			ledgerLineage,
		},
		...(containment === undefined ? {} : { containment }),
	};
}

/**
 * Closure discovery is needed before the group can be reserved. It deliberately
 * does not decide destructive authority; the locked admission callback does.
 */
async function removalContainment(
	executor: LedgerQueryable,
	address: LedgerAddress,
): Promise<Awaited<ReturnType<typeof readPgRemovalEffectsClosure>>> {
	return readPgRemovalEffectsClosure({
		executor,
		root: address,
		isManaged: (candidate) => managed(executor, candidate),
	});
}

/**
 * A refusal of an object dbsp cannot show it manages: name it and say why. The
 * change is left to a migration written and reviewed by hand, since a bare
 * statement would skip the checks the plan makes.
 */
function unownedObjectDetail(
	address: LedgerAddress,
	removal: boolean,
	reasons: readonly string[],
): string {
	return `${objectLabel(address)} cannot be ${removal ? 'removed' : 'changed'}: dbsp cannot show that it manages it (${reasons.join('; ')}). Write and review a migration for it by hand`;
}

/**
 * Whether the closure reading under the lock differs from the one before it.
 * An undecidable reading keeps only its first cause, so a change behind that
 * cause is not seen.
 */
function closureMoved(
	before: Awaited<ReturnType<typeof readPgRemovalEffectsClosure>> | undefined,
	locked: Awaited<ReturnType<typeof readPgRemovalEffectsClosure>> | undefined,
): boolean {
	if (
		before?.kind === 'all-contained-or-managed' &&
		locked?.kind === 'all-contained-or-managed'
	)
		return before.closureDigest !== locked.closureDigest;
	return !isDeepStrictEqual(unordered(before), unordered(locked));
}

/** A reading whose effects are compared as a set, not in row order. */
function unordered(
	closure: Awaited<ReturnType<typeof readPgRemovalEffectsClosure>> | undefined,
): unknown {
	return closure?.kind === 'reaches-unmanaged'
		? {
				...closure,
				effects: closure.effects.map((effect) => JSON.stringify(effect)).sort(),
			}
		: closure;
}

/**
 * Executes the in-memory, just-presented generator material.  It never reads
 * a generator run back by id: that persisted row remains review-only.
 */
export async function executeGeneratorPlan(
	input: Parameters<typeof executeGeneratorPlanSteps>[0],
): Promise<GeneratorExecutionResult> {
	const unverified: CreationUnverifiedEntry[] = [];
	const result = await executeGeneratorPlanSteps(input, unverified);
	return unverified.length === 0 ? result : { ...result, unverified };
}

/**
 * The steps of {@link executeGeneratorPlan}. A replayed creation it skips
 * without comparing its intent is added to `unverified`; an atomic creation
 * group adds its entries only once it commits.
 */
async function executeGeneratorPlanSteps(
	input: {
		/**
		 * A pg pool or checked-out PoolClient. A connected standalone pg.Client is
		 * deliberately unsupported: although session-pinned, it has no release(),
		 * and the pool/client distinction must not try to connect it again.
		 */
		readonly pool: GeneratorExecutionExecutor;
		/** Bound by apply after validating the persisted durable manifest. */
		readonly manifest?: ValidatedManagedStepManifest;
		/** @deprecated Compatibility shim for direct fixtures; it is validated before use. */
		readonly plan?: { readonly steps: readonly unknown[] };
		readonly planDigest: string;
		readonly schema: string;
		/** The plan's casing; the fallback adoption check names the recorded (logical) shape with it. */
		readonly dbCasing?: DbCasing;
		/** Preserve scopes and trust roots until admission; never reduce to classes. */
		readonly approval?: ScopedApprovalSet;
		/** Durable witness minted while apply holds this run's journal lock. */
		readonly run: PgLockedRun;
		/** Appends the run-to-attempt mapping before any ledger claim may be opened. */
		readonly recordAttempt: (executionId: string) => Promise<void>;
		/** Test-only admitted-path observation; absent from every CLI invocation. */
		readonly observer?: PgOutcomeCheckpointObserver;
		/** Contiguous fresh-object steps that must commit as one PostgreSQL transaction. */
		readonly atomicCreationGroup?: readonly string[];
		/**
		 * Converge supplies its lock-holding canonical comparison here.  The
		 * callback receives both the preflight executor and the executor inside the
		 * admitted outcome transaction, so adoption never escapes that session.
		 * `catalogRead` is given only while the steps are checked together, before
		 * any claim opens. Without it a table comparison must read the catalogue
		 * again.
		 */
		readonly verifyDeclaredAdoptionShape?: (
			executor: TransitionJournalQueryable,
			step: NormalizedManagedStep,
			catalogRead?: PgAdoptionCatalogRead,
		) => Promise<boolean>;
		/**
		 * Converge's transactional index operations. When present, an index
		 * adoption step and an index removal step each run as one transaction:
		 * claim, checks, DDL, read-back and terminal commit or roll back together.
		 */
		readonly indexOperations?: PgGeneratorIndexOperations;
		/** The configured settings each generated creation is interpreted under. */
		readonly generatedDdlSettings?: PgGeneratedDdlSettings;
		/** Include unexecuted late work after an earlier adoption committed. */
		readonly reportAdoptionPartial?: true;
		readonly adoptionPositionProof?: 'if-complete' | 'required';
		readonly verifyAdoptionController?: (
			executor: TransitionJournalQueryable,
		) => Promise<boolean>;
		/** @deprecated Compatibility shim for old direct fixtures. */
		readonly accepts?: readonly string[];
		readonly replaces?: readonly string[];
		readonly runId: string;
	},
	unverified: CreationUnverifiedEntry[],
): Promise<GeneratorExecutionResult> {
	const validation = input.manifest
		? { ok: true as const, manifest: input.manifest }
		: validateNormalizedManagedStepManifest(
				(input.plan?.steps as readonly NormalizedManagedStep[]) ?? [],
			);
	if (!validation.ok)
		return { outcome: 'execution-failed', detail: validation.detail };
	const manifest = validation.manifest;
	const atomicCreationGroupError = validateAtomicCreationGroup(
		manifest,
		input.atomicCreationGroup,
	);
	if (atomicCreationGroupError)
		return { outcome: 'execution-failed', detail: atomicCreationGroupError };
	const atomicCreationGroup = input.atomicCreationGroup ?? [];
	const atomicCreationKeys = new Set(atomicCreationGroup);
	const approval: ScopedApprovalSet = input.approval ?? {
		approvals: (input.accepts ?? []).map((value) => ({ class: value })),
	};
	const completedStepKeys: string[] = [];
	/** Completed steps that had nothing to do in this run. */
	let unchangedSteps = 0;
	let destructiveRefusal: DestructiveRefusal | undefined;
	let destructiveClosureReplanRequired = false;
	let unownedRefusal: string | undefined;
	const partiallyApplied = (detail: string) => ({
		outcome: 'partially-applied' as const,
		detail,
		completedStepKeys,
		notStartedStepKeys: managedSteps(manifest)
			.filter((step) => !completedStepKeys.includes(step.stepKey))
			.map((step) => step.stepKey),
	});
	const partial = (detail: string): GeneratorExecutionResult =>
		completedStepKeys.length === 0
			? { outcome: 'execution-failed', detail }
			: partiallyApplied(detail);
	// What this run did before a refusal stays done, so the result names it.
	const refusedStep = (
		detail: string,
		refusal: DestructiveRefusal | undefined,
	): GeneratorExecutionResult => {
		const stopped = partiallyApplied(detail);
		return {
			...(completedStepKeys.length === unchangedSteps
				? {
						outcome: 'destructive-authority-refused',
						detail,
						...(unchangedSteps === 0
							? {}
							: { refusedStepKey: stopped.notStartedStepKeys[0] }),
					}
				: stopped),
			...(refusal === undefined ? {} : { refusal }),
		};
	};
	const buildCreationOutcome = (
		step: NormalizedManagedStep,
		address: LedgerAddress,
		plannedClaimKey: string,
		executionId: string,
		transactionOpen = false,
	) => {
		const rootClaimId = outcomeClaimId(executionId, plannedClaimKey, address);
		const declared = step.expectedDeclaration;
		const automatic =
			address.kind === 'index' &&
			(
				declared?.value as
					| { declaration?: { automaticForeignKeyIndex?: unknown } }
					| undefined
			)?.declaration?.automaticForeignKeyIndex === true;
		const claim = {
			claimId: rootClaimId,
			claimSpecies: 'sql-bearing' as const,
			executionId,
			plannedClaimKey,
			claimGroupId: rootClaimId,
			rootClaimId,
			address,
			claimKind: step.claimKind,
			statementBundle: step.statementBundle,
			requiresVacancy: step.requiresVacancy,
			...(automatic
				? { declared }
				: step.creationDigest === undefined
					? {}
					: { declared: pgCreationRecord(step.creationDigest) }),
		};
		return {
			request: {
				plan: claim,
				reservations: [
					{
						address,
						claimKind: step.claimKind,
						executionId,
						rootClaimId: claim.claimId,
						homeLedger: home(address),
					},
				],
				resolution: {
					eventId: outcomeClaimEventId(claim.claimId, 'observed'),
					eventKind: 'observed' as const,
				},
				readBack: async (executor: GeneratedPostconditionSession) => {
					const observeIndex = input.indexOperations?.observeIndex;
					if (observeIndex === undefined || address.kind !== 'index')
						return readGeneratedPostcondition(executor, step, address);
					// The generated read-back still proves the declaration; the record
					// keeps the whole projection of the same index.
					const generated = await readGeneratedPostconditionReadBack(
						executor,
						step,
						address,
					);
					const rich = await observeIndex(executor, address);
					const oid = (
						generated.catalogueIdentity?.value as
							| { readonly oid?: unknown }
							| undefined
					)?.oid;
					if (rich === undefined || rich.oid !== oid)
						throw new Error(
							`index creation for ${escapeDiagnosticText(address.name)} refuses: its identity changed during its read-back`,
						);
					return rich.observed;
				},
				recordCatalogueIdentity: true,
				...(transactionOpen ? { transactionOpen: true } : {}),
				...(input.generatedDdlSettings === undefined
					? {}
					: { generatedDdlSettings: input.generatedDdlSettings }),
				...(input.observer === undefined ? {} : { observer: input.observer }),
				vacancy: async (executor: LedgerQueryable) =>
					(await readPgCatalogueIdentity(executor, address))
						? {
								kind: 'occupied' as const,
								reason: occupiedRefusal(claim.claimId, address),
							}
						: { kind: 'vacant' as const },
			},
		};
	};
	const executeAtomicCreationGroup = async (
		steps: readonly NormalizedManagedStep[],
		executionId: string,
	): Promise<
		| {
				readonly kind: 'committed';
				readonly unverified: readonly CreationUnverifiedEntry[];
		  }
		| { readonly kind: 'failed'; readonly detail: string }
		| { readonly kind: 'ambiguous'; readonly detail: string }
	> =>
		withPgOutcomeSession(input.pool, async (session) => {
			let transactionOpen = false;
			const groupUnverified: CreationUnverifiedEntry[] = [];
			const fail = async (detail: string) => {
				if (transactionOpen) await rollbackPgOutcomeGroup(session);
				return { kind: 'failed' as const, detail };
			};
			try {
				await beginPgOutcome(session, undefined);
				transactionOpen = true;
				for (const step of steps) {
					if (step.statementBundle.statements.length === 0) continue;
					const address = step.address ?? step.closure?.root;
					if (!address)
						return fail(`managed step ${step.stepKey} has no address`);
					const plannedClaimKey = step.plannedClaimKeys[0];
					if (!plannedClaimKey)
						return fail(
							`managed step ${step.stepKey} has no planned claim key`,
						);
					if (step.requiresVacancy) {
						const replay = await alreadyAppliedCreation(
							session,
							address,
							step,
							(work) => withPinnedGeneratedPostconditionSession(session, work),
						);
						if (replay.kind === 'applied') {
							if (replay.unverified !== undefined)
								groupUnverified.push({
									stepKey: step.stepKey,
									reason: replay.unverified,
								});
							continue;
						}
						if (replay.kind === 'divergent')
							return fail(
								replayRefusal(
									outcomeClaimId(executionId, plannedClaimKey, address),
									address,
									replay,
								),
							);
					}
					const { request } = buildCreationOutcome(
						step,
						address,
						plannedClaimKey,
						executionId,
						true,
					);
					const result = await executePgAdmittedOperation(session, {
						run: input.run,
						approval,
						manifest,
						recomputedPlanDigest: input.planDigest,
						operation: {
							kind: 'single-outcome',
							request,
						},
					});
					if (result.kind !== 'executed-outcome-claim')
						return fail(
							'reason' in result
								? result.reason
								: `atomic creation group step ${step.stepKey} did not execute`,
						);
				}
				try {
					await commitPgOutcome(session, input.observer);
					transactionOpen = false;
					return { kind: 'committed' as const, unverified: groupUnverified };
				} catch (error) {
					transactionOpen = false;
					if (error instanceof PgCommitAcknowledgementAmbiguousError)
						return { kind: 'ambiguous' as const, detail: error.message };
					return {
						kind: 'failed' as const,
						detail:
							error instanceof Error
								? error.message
								: 'atomic creation group commit failed',
					};
				}
			} catch (error) {
				return fail(
					error instanceof Error
						? error.message
						: 'atomic creation group execution failed',
				);
			}
		});
	const parentTableAddress = (address: LedgerAddress): LedgerAddress => {
		const parent = address.parent;
		if (parent?.kind !== 'table')
			throw new Error(
				`index address ${escapeDiagnosticText(address.name)} has no parent table`,
			);
		return {
			scope: address.scope,
			engine: parent.engine,
			database: parent.database,
			...(parent.schema === undefined ? {} : { schema: parent.schema }),
			kind: 'table',
			name: parent.name,
		};
	};
	/** The parent table's recorded identity, when its chain is managed under the live one. */
	const managedParentOid = async (
		executor: TransitionJournalQueryable,
		table: LedgerAddress,
	): Promise<string | undefined> => {
		const live = await readPgCatalogueIdentity(executor, table);
		if (!live?.catalogueIdentity) return undefined;
		const chain = await readPgLedgerAddressChain(executor, home(table), table);
		const projection = projectLedgerChain(chain);
		const recorded = chain.terminalMember?.catalogueIdentity;
		if (
			projection.kind !== 'projected-ledger-chain' ||
			projection.stableState !== 'managed' ||
			recorded === undefined ||
			!isDeepStrictEqual(recorded, live.catalogueIdentity)
		)
			return undefined;
		const oid = (recorded.value as { readonly oid?: unknown }).oid;
		return typeof oid === 'string' ? oid : undefined;
	};
	const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
	/**
	 * Begin a READ COMMITTED transaction with the transition lock bound, then
	 * take the ledger home's advisory lock and the parent table lock, in that
	 * order. Every deciding read of the operation follows these locks.
	 */
	const beginIndexOperation = async (
		session: TransitionJournalQueryable,
		address: LedgerAddress,
		mode: 'ACCESS SHARE' | 'ACCESS EXCLUSIVE',
	): Promise<{ readonly parentOid: string } | { readonly refused: string }> => {
		await beginPgOutcome(
			session,
			undefined,
			'BEGIN ISOLATION LEVEL READ COMMITTED',
		);
		const lock = await acquirePgLedgerLocks(session, [home(address)]);
		// A lock query that threw is an execution failure, not a busy ledger.
		if (lock.kind === 'refused')
			throw new Error(pgLedgerLockFailureDetail(lock), { cause: lock.error });
		if (lock.kind !== 'acquired')
			return { refused: pgLedgerLockFailureDetail(lock) };
		const table = parentTableAddress(address);
		const recordedOid = await (async () => {
			const chain = await readPgLedgerAddressChain(session, home(table), table);
			const oid = (
				chain.terminalMember?.catalogueIdentity?.value as
					| { readonly oid?: unknown }
					| undefined
			)?.oid;
			return typeof oid === 'string' ? oid : undefined;
		})();
		if (recordedOid === undefined)
			return {
				refused: `dbsp does not manage table ${escapeDiagnosticText(table.name)}`,
			};
		// Locate the table by its recorded OID, lock it, then confirm the name
		// still resolves to that OID under the lock.
		const located = (
			await session.query(
				'SELECT namespace.nspname AS schema_name, relation.relname AS table_name FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE relation.oid = $1::oid',
				[recordedOid],
			)
		).rows[0];
		if (
			!located ||
			located.schema_name !== table.schema ||
			located.table_name !== table.name
		)
			return {
				refused: `managed table ${escapeDiagnosticText(table.name)} is not at its recorded identity`,
			};
		await session.query(
			`LOCK TABLE ONLY ${quote(String(located.schema_name))}.${quote(String(located.table_name))} IN ${mode} MODE`,
		);
		const parentOid = await managedParentOid(session, table);
		if (parentOid !== recordedOid)
			return {
				refused: `dbsp does not manage table ${escapeDiagnosticText(table.name)} under its live identity`,
			};
		return { parentOid };
	};
	const executeIndexAdoption = async (
		step: NormalizedManagedStep,
		executionId: string,
	): Promise<IndexOperationOutcome> =>
		withPgOutcomeSession(input.pool, async (session) => {
			const address = step.address;
			const plannedClaimKey = step.plannedClaimKeys[0];
			const declared = step.expectedDeclaration;
			if (!address || !plannedClaimKey || !declared || !input.indexOperations)
				return {
					kind: 'failed' as const,
					detail: `index adoption step ${step.stepKey} has incomplete material`,
				};
			let open = false;
			const refuse = async (detail: string) => {
				if (open) await rollbackPgOutcomeGroup(session);
				return { kind: 'refused' as const, detail };
			};
			try {
				// Set before BEGIN: every exit after it must roll back.
				open = true;
				const begun = await beginIndexOperation(
					session,
					address,
					'ACCESS SHARE',
				);
				if ('refused' in begun)
					return refuse(
						`index adoption for ${escapeDiagnosticText(address.name)} refuses: ${begun.refused}`,
					);
				const chain = await readPgLedgerAddressChain(
					session,
					home(address),
					address,
				);
				const reRecord = input.indexOperations.reRecords?.get(step.stepKey);
				if (reRecord === undefined) {
					if (chain.terminalMember !== undefined)
						return refuse(
							`index adoption for ${escapeDiagnosticText(address.name)} refuses: its address already has a ledger record`,
						);
				} else {
					if (input.indexOperations.confirmReRecord === undefined)
						return refuse(
							`index adoption for ${escapeDiagnosticText(address.name)} refuses: its re-record has no read-back`,
						);
					const projected = projectLedgerChain(chain);
					const recordedOid = (
						chain.terminalMember?.catalogueIdentity?.value as
							| { readonly oid?: unknown }
							| undefined
					)?.oid;
					if (
						projected.kind !== 'projected-ledger-chain' ||
						projected.stableState !== 'managed' ||
						recordedOid !== reRecord.recordedOid
					)
						return refuse(
							`index adoption for ${escapeDiagnosticText(address.name)} refuses: its record changed since planning`,
						);
				}
				const proof = await input.indexOperations.proveAdoption(
					session,
					step,
					begun.parentOid,
				);
				if (proof.kind !== 'match')
					return refuse(
						`index adoption for ${escapeDiagnosticText(address.name)} refuses: ${proof.reason}`,
					);
				const claimId = outcomeClaimId(executionId, plannedClaimKey, address);
				const result = await executePgAdmittedOperation(session, {
					run: input.run,
					approval,
					manifest,
					recomputedPlanDigest: input.planDigest,
					operation: {
						kind: 'single-outcome',
						request: {
							plan: {
								claimId,
								claimSpecies: 'adoption',
								executionId,
								plannedClaimKey,
								claimGroupId: claimId,
								rootClaimId: claimId,
								address: address as never,
								claimKind: 'adopt-intent',
								statementBundle: { statements: [] },
								requiresVacancy: false,
								declared,
							},
							reservations: [
								{
									address,
									claimKind: 'adopt-intent',
									executionId,
									rootClaimId: claimId,
									homeLedger: home(address),
								},
							],
							resolution: {
								eventId: outcomeClaimEventId(claimId, 'adopt'),
								eventKind: 'adopt',
							},
							transactionOpen: true,
							// The terminal records the identity read again here; it must
							// be the OID the proof observed, or the transaction rolls back.
							readBack: async (executor) => {
								const live = await readPgCatalogueIdentity(executor, address);
								const oid = (
									live?.catalogueIdentity?.value as
										| { readonly oid?: unknown }
										| undefined
								)?.oid;
								const changed =
									oid !== proof.oid ||
									(reRecord !== undefined &&
										(await input.indexOperations?.confirmReRecord?.(
											executor,
											step,
											proof,
										)) !== undefined);
								if (changed)
									throw new Error(
										`index adoption for ${escapeDiagnosticText(address.name)} refuses: its identity changed after its proof`,
									);
								return proof.observed;
							},
							recordCatalogueIdentity: true,
							...(input.observer === undefined
								? {}
								: { observer: input.observer }),
						},
					},
				});
				if (result.kind === 'outcome-transport-ambiguous')
					return { kind: 'ambiguous' as const, detail: result.reason };
				if (result.kind !== 'executed-outcome-claim') {
					if (open) await rollbackPgOutcomeGroup(session);
					open = false;
					const reason = 'reason' in result ? result.reason : result.kind;
					return reason.includes('index adoption for ')
						? { kind: 'refused' as const, detail: reason }
						: { kind: 'failed' as const, detail: reason };
				}
				try {
					await commitPgOutcome(session, input.observer);
					open = false;
					return { kind: 'completed' as const };
				} catch (error) {
					open = false;
					if (error instanceof PgCommitAcknowledgementAmbiguousError)
						return { kind: 'ambiguous' as const, detail: error.message };
					throw error;
				}
			} catch (error) {
				if (open) await rollbackPgOutcomeGroup(session);
				return {
					kind: 'failed' as const,
					detail: error instanceof Error ? error.message : String(error),
				};
			}
		});
	const executeTransactionalIndexRemoval = async (
		step: NormalizedManagedStep,
		address: LedgerAddress,
		plannedClaimKey: string,
		executionId: string,
	): Promise<IndexOperationOutcome> =>
		withPgOutcomeSession(input.pool, async (session) => {
			let open = false;
			const refuse = async (detail: string) => {
				if (open) await rollbackPgOutcomeGroup(session);
				open = false;
				return { kind: 'refused' as const, detail };
			};
			try {
				// Set before BEGIN: every exit after it must roll back.
				open = true;
				const begun = await beginIndexOperation(
					session,
					address,
					'ACCESS EXCLUSIVE',
				);
				if ('refused' in begun)
					return refuse(
						`index removal for ${escapeDiagnosticText(address.name)} refuses: ${begun.refused}`,
					);
				const live = await readPgCatalogueIdentity(session, address);
				const admittedOid = (
					live?.catalogueIdentity?.value as
						| { readonly oid?: unknown }
						| undefined
				)?.oid;
				if (typeof admittedOid !== 'string')
					return refuse(
						`index removal for ${escapeDiagnosticText(address.name)} refuses: the index is absent`,
					);
				const reviewed = step.expectedCatalogueIdentity;
				if (reviewed?.format === 2) {
					const schema = address.schema;
					if (
						schema === undefined ||
						reviewed.engine !== 'postgresql' ||
						reviewed.value.oid !== admittedOid ||
						reviewed.value.tableOid !== begun.parentOid
					)
						return refuse(
							`index removal for ${escapeDiagnosticText(address.name)} refuses: reviewed catalogue identity changed`,
						);
					// PostgreSQL cannot LOCK TABLE an index. COMMENT takes a
					// ShareUpdateExclusiveLock on the index until this transaction
					// drops it or rolls back all effects, including the comment.
					await session.query(
						`COMMENT ON INDEX ${quote(schema)}.${quote(address.name)} IS NULL`,
					);
					const held = await session.query(
						"SELECT EXISTS (SELECT FROM pg_catalog.pg_locks WHERE locktype = 'relation' AND relation = $1::pg_catalog.oid AND pid = pg_catalog.pg_backend_pid() AND mode = 'ShareUpdateExclusiveLock' AND granted) AS locked",
						[admittedOid],
					);
					const current = (
						await readPgIndexInventory(session, schema, admittedOid)
					).indexes.get(address.name);
					if (
						held.rows[0]?.locked !== true ||
						!current?.restorable ||
						current.oid !== admittedOid ||
						current.tableOid !== begun.parentOid ||
						current.definition !== reviewed.value.definition ||
						current.tablespace !== reviewed.value.tablespace
					)
						return refuse(
							`index removal for ${escapeDiagnosticText(address.name)} refuses: reviewed index definition or dependencies changed`,
						);
				}
				const recheck = await input.indexOperations?.recheckRemoval(
					session,
					step,
				);
				if (recheck !== undefined)
					return refuse(
						`index removal for ${escapeDiagnosticText(address.name)} refuses: ${recheck}`,
					);
				const claimId = outcomeClaimId(executionId, plannedClaimKey, address);
				const result = await executePgAdmittedOperation(session, {
					run: input.run,
					approval,
					manifest,
					recomputedPlanDigest: input.planDigest,
					operation: {
						kind: 'single-outcome',
						requireDestructiveApproval: true,
						request: {
							plan: {
								claimId,
								claimSpecies: 'sql-bearing',
								executionId,
								plannedClaimKey,
								claimGroupId: claimId,
								rootClaimId: claimId,
								address: address as never,
								claimKind: 'retire-intent',
								statementBundle: step.statementBundle,
								requiresVacancy: false,
							},
							reservations: [
								{
									address,
									claimKind: 'retire-intent',
									executionId,
									rootClaimId: claimId,
									homeLedger: home(address),
								},
							],
							destructiveDecision: async (executor) => {
								const authority = await destructiveEvidence({
									executor,
									address,
									classification: 'removal',
									selection: step.selection,
									planDigest: input.planDigest,
									approval,
								});
								const containment = authority.containment;
								// An index removal carries no closure members: a contained
								// managed effect that is not internal refuses.
								const members =
									containment?.kind === 'all-contained-or-managed'
										? containment.effects.filter(
												(effect) =>
													!effect.internalOwned &&
													containedBy(address, effect.address),
											)
										: [];
								return decideDestructiveDecision(
									{
										kind: 'removal',
										address,
										...(containment?.kind === 'all-contained-or-managed'
											? { closureDigest: containment.closureDigest }
											: {}),
									},
									members.length === 0
										? authority.evidence
										: { ...authority.evidence, containment: 'undecidable' },
								);
							},
							resolution: {
								eventId: outcomeClaimEventId(claimId, 'absent'),
								eventKind: 'absent',
							},
							transactionOpen: true,
							verifyAfterStatements: async (executor) => {
								const surviving = (
									await executor.query(
										'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = $1::oid) AS oid_present, EXISTS (SELECT 1 FROM pg_catalog.pg_class relation JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace WHERE namespace.nspname = $2 AND relation.relname = $3) AS name_present',
										[admittedOid, address.schema, address.name],
									)
								).rows[0];
								if (surviving?.oid_present === true)
									return {
										kind: 'outcome-protocol-refused',
										reason: `index removal for ${escapeDiagnosticText(address.name)} refuses: the admitted index survived its DROP`,
									};
								if (surviving?.name_present === true)
									return {
										kind: 'outcome-protocol-refused',
										reason: `index removal for ${escapeDiagnosticText(address.name)} refuses: another relation holds its name after the DROP`,
									};
								return undefined;
							},
							...(input.observer === undefined
								? {}
								: { observer: input.observer }),
						},
					},
				});
				if (result.kind === 'outcome-transport-ambiguous')
					return { kind: 'ambiguous' as const, detail: result.reason };
				if (result.kind !== 'executed-outcome-claim')
					return refuse('reason' in result ? result.reason : result.kind);
				try {
					await commitPgOutcome(session, input.observer);
					open = false;
					return { kind: 'completed' as const };
				} catch (error) {
					open = false;
					if (error instanceof PgCommitAcknowledgementAmbiguousError)
						return { kind: 'ambiguous' as const, detail: error.message };
					throw error;
				}
			} catch (error) {
				if (open) await rollbackPgOutcomeGroup(session);
				return {
					kind: 'failed' as const,
					detail: error instanceof Error ? error.message : String(error),
				};
			}
		});
	try {
		const database = await databaseId(input.pool);
		// The attempt id is random, journaled before any step, and is the namespace
		// claims bind to. Reconciliation discovers it from the journal.
		const executionId = `dbsp.generator.execution.${randomUUID()}`;
		await input.recordAttempt(executionId);
		const steps = managedSteps(manifest);
		const adoptionPool = isPoolQueryable(input.pool) ? input.pool : undefined;
		// One catalogue read serves every table compared in this pass; a sequence
		// keeps its own query. Each table step that is reached reads the catalogue
		// again before opening a claim, and an opened claim compares the shape once
		// more before it adopts. A change made after the shared read can therefore
		// be refused at that step, when earlier steps may already have committed.
		const preflightCatalogRead: PgAdoptionCatalogRead = {};
		for (const step of steps) {
			if (step.lifecycle?.kind === 'adoption-refused')
				return {
					outcome: 'adoption-refused',
					detail: `declared adoption for ${step.address?.name ?? step.stepKey} refuses live shape mismatch`,
					...(step.address === undefined
						? {}
						: { refusal: { address: step.address } }),
				};
			const lifecycle = step.lifecycle;
			if (
				lifecycle?.kind !== 'adoption' &&
				lifecycle?.kind !== 'sequence-adoption'
			)
				continue;
			if (
				lifecycle.kind === 'sequence-adoption' &&
				!input.verifyDeclaredAdoptionShape
			)
				return {
					outcome: 'execution-failed',
					detail: `sequence adoption step ${step.stepKey} requires a declared shape verifier`,
				};
			if (!input.verifyDeclaredAdoptionShape && !adoptionPool)
				return {
					outcome: 'execution-failed',
					detail: `adoption step ${step.stepKey} requires a pool executor for live shape introspection`,
				};
			const address = step.address;
			if (
				!address ||
				!step.expectedDeclaration ||
				!step.expectedCatalogueIdentity
			)
				return {
					outcome: 'execution-failed',
					detail: `adoption step ${step.stepKey} has incomplete normalized material`,
				};
			if (
				lifecycle.kind === 'sequence-adoption' &&
				!isDeepStrictEqual(
					step.expectedDeclaration,
					pgDeclaredSequenceAdoptionDeclaration(lifecycle.shape),
				)
			)
				return {
					outcome: 'adoption-refused',
					detail: `sequence adoption step ${step.stepKey} has a non-canonical declared sequence`,
					refusal: { address },
				};
			const preflight = await preflightPgDeclaredAdoption({
				executor: input.pool,
				home: home(address),
				address,
				declaration: step.expectedDeclaration,
				expectedCatalogueIdentity: step.expectedCatalogueIdentity,
				shapeMatches: (executor) =>
					input.verifyDeclaredAdoptionShape
						? input.verifyDeclaredAdoptionShape(
								executor,
								step,
								preflightCatalogRead,
							)
						: lifecycle.kind === 'adoption'
							? adoptionShapeMatches(
									executor,
									input.schema,
									lifecycle.shape,
									input.dbCasing ?? 'preserve',
									preflightCatalogRead,
								)
							: Promise.resolve(false),
			});
			if (preflight.outcome !== 'ready' && preflight.outcome !== 'no-op')
				return preflight.outcome === 'adoption-refused'
					? {
							outcome: 'adoption-refused',
							detail: preflight.detail,
							refusal: { address },
						}
					: { outcome: 'execution-failed', detail: preflight.detail };
		}
		const replacementSteps = steps.filter(
			(step) => step.selection?.kind === 'replacement',
		);
		const replacementSelectors = replacementSteps
			.map((step) => step.selection?.selector)
			.filter((selector): selector is string => selector !== undefined);
		if (replacementSelectors.length > 0 && !input.replaces?.length) {
			const address = replacementSteps[0]?.address;
			// The refusal stands whether or not the ledger can be read.
			const isManaged =
				address !== undefined &&
				(await managed(input.pool, address).catch(() => false));
			return {
				outcome: 'destructive-authority-refused',
				detail:
					'replacement requires a named --replace selector from the reviewed plan',
				refusal: {
					withheldAuthority: 'destructive declaration authority',
					...(address === undefined
						? {}
						: { address, state: isManaged ? 'managed' : 'unknown' }),
				},
			};
		}
		for (const selector of input.replaces ?? [])
			if (
				!replacementSelectors.some((reviewed) =>
					matchesReviewedReplacementSelector(reviewed, selector),
				)
			)
				return {
					outcome: 'destructive-authority-refused',
					detail: `replacement ${selector} was not requested by the reviewed plan`,
					refusal: { withheldAuthority: 'destructive declaration authority' },
				};
		if (
			replacementSelectors.some(
				(reviewed) =>
					!input.replaces?.some((provided) =>
						matchesReviewedReplacementSelector(reviewed, provided),
					),
			)
		)
			return {
				outcome: 'selection-incomplete',
				detail:
					'replacement selection does not cover every reviewed replacement',
			};
		const removedTables = (from: number) =>
			steps.slice(from).flatMap((step) => {
				const address = step.address ?? step.closure?.root;
				return step.classification === 'removal' && address?.kind === 'table'
					? [address]
					: [];
			});
		const partitionRefusal = (
			executor: LedgerQueryable,
			tables: readonly LedgerAddress[],
			removals: readonly LedgerAddress[],
		) =>
			readPgPartitionRemovalRefusal({
				executor,
				tables,
				removals,
				isManaged: (candidate) => managed(executor, candidate),
			});
		const refusedTable =
			(await partitionRefusal(
				input.pool,
				removedTables(0),
				removedTables(0),
			)) ??
			(await readPgReplacementRowSecurityRefusal({
				executor: input.pool,
				tables: pgReplacedTablesToCheck(replacementSteps),
			}));
		if (refusedTable !== undefined)
			return {
				outcome: 'destructive-authority-refused',
				detail: refusedTable.detail,
				refusal: {
					withheldAuthority: refusedTable.withheldAuthority,
					address: refusedTable.address,
				},
			};
		for (let stepIndex = 0; stepIndex < steps.length; stepIndex += 1) {
			const step = steps[stepIndex]!;
			if (
				atomicCreationKeys.has(step.stepKey) &&
				step.stepKey === atomicCreationGroup[0]
			) {
				const groupSteps = steps.slice(
					stepIndex,
					stepIndex + atomicCreationGroup.length,
				);
				const group = await executeAtomicCreationGroup(groupSteps, executionId);
				if (group.kind === 'ambiguous')
					return { outcome: 'transport-ambiguous', detail: group.detail };
				if (group.kind === 'failed') return partial(group.detail);
				unverified.push(...group.unverified);
				completedStepKeys.push(...atomicCreationGroup);
				stepIndex += atomicCreationGroup.length - 1;
				continue;
			}
			if (atomicCreationKeys.has(step.stepKey))
				throw new Error(
					`atomic creation group ${step.stepKey} was not reached at its first member`,
				);
			if (step.lifecycle?.kind === 'adoption-refused') continue;
			if (
				step.lifecycle?.kind === 'adoption' ||
				step.lifecycle?.kind === 'sequence-adoption'
			) {
				const lifecycle = step.lifecycle;
				if (
					lifecycle.kind === 'sequence-adoption' &&
					!input.verifyDeclaredAdoptionShape
				)
					return {
						outcome: 'execution-failed',
						detail: `sequence adoption step ${step.stepKey} requires a declared shape verifier`,
					};
				if (!input.verifyDeclaredAdoptionShape && !adoptionPool)
					return {
						outcome: 'execution-failed',
						detail: `adoption step ${step.stepKey} requires a pool executor for live shape introspection`,
					};
				const address = step.address;
				if (
					!address ||
					!step.expectedDeclaration ||
					!step.expectedCatalogueIdentity
				)
					return {
						outcome: 'execution-failed',
						detail: `adoption step ${step.stepKey} has incomplete normalized material`,
					};
				const adopted = await executePgDeclaredAdoption({
					executor: input.pool,
					run: input.run,
					manifest,
					recomputedPlanDigest: input.planDigest,
					approval,
					executionId,
					step,
					...(input.adoptionPositionProof === undefined
						? {}
						: { positionProof: input.adoptionPositionProof }),
					...(lifecycle.kind === 'adoption' && input.verifyAdoptionController
						? { controllerMatches: input.verifyAdoptionController }
						: {}),
					home: home(address),
					address,
					declaration: step.expectedDeclaration,
					expectedCatalogueIdentity: step.expectedCatalogueIdentity,
					shapeMatches: (executor) =>
						input.verifyDeclaredAdoptionShape
							? input.verifyDeclaredAdoptionShape(executor, step)
							: lifecycle.kind === 'adoption'
								? adoptionShapeMatches(
										executor,
										input.schema,
										lifecycle.shape,
										input.dbCasing ?? 'preserve',
									)
								: Promise.resolve(false),
					...(input.observer === undefined ? {} : { observer: input.observer }),
				});
				if (adopted.outcome === 'completed' || adopted.outcome === 'no-op') {
					if (adopted.outcome === 'no-op') unchangedSteps += 1;
					completedStepKeys.push(step.stepKey);
					continue;
				}
				if (adopted.outcome === 'recovery-required') return adopted;
				if (adopted.outcome === 'transport-ambiguous') return adopted;
				if (input.reportAdoptionPartial && completedStepKeys.length > 0)
					return partial(adopted.detail);
				if (adopted.outcome === 'adoption-refused')
					return {
						outcome: 'adoption-refused',
						detail: adopted.detail,
						refusal: { address },
					};
				return { outcome: 'execution-failed', detail: adopted.detail };
			}
			if (step.lifecycle?.kind === 'index-adoption') {
				if (!input.indexOperations)
					return {
						outcome: 'execution-failed',
						detail: `index adoption step ${step.stepKey} requires converge's index operations`,
					};
				const adopted = await executeIndexAdoption(step, executionId);
				if (adopted.kind === 'completed') {
					completedStepKeys.push(step.stepKey);
					continue;
				}
				if (adopted.kind === 'ambiguous')
					return { outcome: 'transport-ambiguous', detail: adopted.detail };
				if (adopted.kind === 'refused' && completedStepKeys.length === 0)
					return {
						outcome: 'adoption-refused',
						detail: adopted.detail,
						...(step.address === undefined
							? {}
							: { refusal: { address: step.address } }),
					};
				return partial(adopted.detail);
			}
			if (step.lifecycle?.kind === 'readdress') {
				const result = await executePgPersistedTableReaddress({
					executor: input.pool,
					run: input.run,
					manifest,
					recomputedPlanDigest: input.planDigest,
					approval,
					executionId,
					step,
					database,
					targetSchema: input.schema,
					...(input.observer === undefined ? {} : { observer: input.observer }),
				});
				if (result.outcome === 'completed' || result.outcome === 'no-op') {
					if (result.outcome === 'no-op') unchangedSteps += 1;
					completedStepKeys.push(step.stepKey);
					continue;
				}
				return result;
			}
			if (step.claimKind === 'adopt-intent')
				return {
					outcome: 'execution-failed',
					detail: `adoption step ${step.stepKey} was not dispatched as an adoption`,
				};
			if (step.statementBundle.statements.length === 0) {
				unchangedSteps += 1;
				completedStepKeys.push(step.stepKey);
				continue;
			}
			const address = step.address ?? step.closure?.root;
			if (!address)
				return {
					outcome: 'execution-failed',
					detail: `managed step ${step.stepKey} has no address`,
				};
			const plannedClaimKey = step.plannedClaimKeys[0];
			if (!plannedClaimKey)
				return {
					outcome: 'execution-failed',
					detail: `managed step ${step.stepKey} has no planned claim key`,
				};
			if (step.classification === 'non-destructive' && step.requiresVacancy) {
				const replay = await alreadyAppliedCreation(
					input.pool,
					address,
					step,
					(work) =>
						withPgOutcomeSession(input.pool, (session) =>
							withPinnedGeneratedPostconditionSession(session, work),
						),
				);
				if (replay.kind === 'applied') {
					if (replay.unverified !== undefined)
						unverified.push({
							stepKey: step.stepKey,
							reason: replay.unverified,
						});
					unchangedSteps += 1;
					completedStepKeys.push(step.stepKey);
					continue;
				}
				if (replay.kind === 'divergent')
					return partial(
						replayRefusal(
							outcomeClaimId(executionId, plannedClaimKey, address),
							address,
							replay,
						),
					);
			}
			if (step.classification === 'non-destructive') {
				const { request } = buildCreationOutcome(
					step,
					address,
					plannedClaimKey,
					executionId,
				);
				const result = await executePgAdmittedOperation(input.pool, {
					run: input.run,
					approval,
					manifest,
					recomputedPlanDigest: input.planDigest,
					operation: {
						kind: 'single-outcome',
						request,
					},
				});
				if (result.kind === 'outcome-recovery-required')
					return {
						outcome: 'recovery-required',
						claimId: result.claimId,
						detail: `claim ${result.claimId} remains open and requires recovery: ${result.reason}`,
					};
				if (result.kind === 'outcome-transport-ambiguous')
					return { outcome: 'transport-ambiguous', detail: result.reason };
				if ('reason' in result) return partial(result.reason);
				completedStepKeys.push(step.stepKey);
				continue;
			}
			if (
				step.classification === 'removal' &&
				(input.indexOperations ||
					step.expectedCatalogueIdentity?.format === 2) &&
				address.kind === 'index'
			) {
				const removed = await executeTransactionalIndexRemoval(
					step,
					address,
					plannedClaimKey,
					executionId,
				);
				if (removed.kind === 'completed') {
					completedStepKeys.push(step.stepKey);
					continue;
				}
				if (removed.kind === 'ambiguous')
					return { outcome: 'transport-ambiguous', detail: removed.detail };
				return partial(removed.detail);
			}
			const claimKind: LedgerClaimKind = step.claimKind;
			const rootClaimId = outcomeClaimId(executionId, plannedClaimKey, address);
			const claim = {
				claimId: rootClaimId,
				claimSpecies: 'sql-bearing' as const,
				executionId,
				plannedClaimKey,
				claimGroupId: rootClaimId,
				rootClaimId,
				address,
				claimKind,
				statementBundle: step.statementBundle,
				requiresVacancy: step.requiresVacancy,
			};
			const baseReservation = {
				address,
				claimKind,
				executionId,
				rootClaimId: claim.claimId,
				homeLedger: home(address),
			};
			const containment =
				step.classification === 'removal'
					? await removalContainment(input.pool, address)
					: undefined;
			const closureMembers = new Map<
				string,
				{
					readonly address: LedgerAddress;
					readonly plannedClaimKey: string;
				}
			>();
			// A normalized closure is digest-covered execution material.  Its
			// members must receive their own claims and terminal `absent` facts;
			// PostgreSQL's single DROP statement does not make those ledger facts
			// optional.  The live closure remains the authority-time cascade guard
			// and supplements legacy root-only manifests.
			for (const member of step.closure?.members ?? []) {
				closureMembers.set(ledgerAddressKey(member.address), {
					address: member.address,
					plannedClaimKey: member.plannedClaimKey,
				});
			}
			if (containment?.kind === 'all-contained-or-managed') {
				for (const effect of containment.effects) {
					if (effect.internalOwned) continue;
					if (!containedBy(address, effect.address)) continue;
					if (!(await managed(input.pool, effect.address))) continue;
					const key = ledgerAddressKey(effect.address);
					if (closureMembers.has(key)) continue;
					closureMembers.set(key, {
						address: effect.address,
						plannedClaimKey: `closure:${effect.address.kind}:${effect.address.name}`,
					});
				}
			}
			const containedClaims: Array<{
				readonly plan: CascadeCoveredOutcomeClaimPlan & {
					readonly plannedClaimKey: string;
				};
				readonly reservation: typeof baseReservation;
			}> = [];
			for (const member of closureMembers.values()) {
				const effect = member.address;
				const childClaimId = outcomeClaimId(
					executionId,
					plannedClaimKey,
					effect,
					member.plannedClaimKey,
				);
				const childReservation = {
					...baseReservation,
					address: effect as typeof address,
					rootClaimId: claim.claimId,
				};
				containedClaims.push({
					plan: {
						...claim,
						claimId: childClaimId,
						claimSpecies: 'cascade-covered',
						address: effect as typeof address,
						plannedClaimKey: member.plannedClaimKey,
						// Each member contributes only its terminal absence fact; SQL is
						// exclusively carried by the destructive root manifest claim.
						statementBundle: { statements: [] },
					},
					reservation: childReservation,
				});
			}
			let lockedRefusal: Awaited<ReturnType<typeof partitionRefusal>>;
			const admitRequest = {
				plan: claim,
				reservations: [baseReservation],
				members: containedClaims.map(({ plan, reservation }) => ({
					plan,
					reservations: [reservation],
				})),
				destructiveDecision: async (executor: LedgerQueryable) => {
					const lockedAuthority = await destructiveEvidence({
						executor,
						address,
						classification: step.classification,
						selection: step.selection,
						planDigest: input.planDigest,
						approval,
					});
					if (step.classification === 'removal' && address.kind === 'table')
						lockedRefusal =
							(await partitionRefusal(
								executor,
								[address],
								// Its partitions are gone by now: only a later step can name one.
								removedTables(stepIndex),
							)) ??
							(await readPgReplacementRowSecurityRefusal({
								executor,
								tables: pgReplacedTablesToCheck([step]),
							}));
					if (
						step.classification === 'removal' &&
						(containment?.kind !== 'all-contained-or-managed' ||
							lockedAuthority.containment?.kind !==
								'all-contained-or-managed' ||
							containment.closureDigest !==
								lockedAuthority.containment.closureDigest ||
							lockedRefusal !== undefined)
					) {
						// The advice says the two closure readings of this step differ.
						destructiveClosureReplanRequired = closureMoved(
							containment,
							lockedAuthority.containment,
						);
						const decision = decideDestructiveDecision(
							{ kind: 'removal', address },
							{ ...lockedAuthority.evidence, containment: 'undecidable' },
						);
						if (decision.kind === 'destructive-decision-refused') {
							destructiveRefusal = {
								withheldAuthority:
									withheldDestructiveAuthority({
										...lockedAuthority.evidence,
										containment: 'undecidable',
									}) ?? 'destructive containment authority',
							};
							if (
								lockedRefusal === undefined &&
								lockedAuthority.evidence.ownership !== 'managed-by-me' &&
								lockedAuthority.evidence.operatorAcceptance ===
									'destructive-plan-accepted'
							) {
								unownedRefusal = unownedObjectDetail(
									address,
									true,
									decision.reasons,
								);
								destructiveRefusal = { ...destructiveRefusal, address };
							}
						}
						return decision;
					}
					const decision = decideDestructiveDecision(
						{
							kind:
								step.classification === 'removal'
									? 'removal'
									: 'data-destructive',
							address,
							...(step.classification === 'removal' &&
							lockedAuthority.containment?.kind === 'all-contained-or-managed'
								? { closureDigest: lockedAuthority.containment.closureDigest }
								: {}),
						},
						lockedAuthority.evidence,
					);
					if (decision.kind === 'destructive-decision-refused') {
						destructiveRefusal = {
							withheldAuthority:
								withheldDestructiveAuthority(lockedAuthority.evidence) ??
								'destructive authority',
						};
						if (
							lockedAuthority.evidence.ownership !== 'managed-by-me' &&
							lockedAuthority.evidence.operatorAcceptance ===
								'destructive-plan-accepted'
						) {
							unownedRefusal = unownedObjectDetail(
								address,
								step.classification === 'removal',
								decision.reasons,
							);
							destructiveRefusal = { ...destructiveRefusal, address };
						}
					}
					return decision;
				},
				...(input.observer === undefined ? {} : { observer: input.observer }),
			};
			const executed = (await executePgAdmittedOperation(input.pool, {
				run: input.run,
				approval,
				manifest,
				recomputedPlanDigest: input.planDigest,
				operation: {
					kind: 'destructive-outcome',
					request: admitRequest,
					readBackAndResolve: async (session) => {
						const declarationReadBack =
							step.classification === 'data-destructive' &&
							step.expectedDeclaration !== undefined
								? await withGeneratedPostconditionSession(
										{
											connect: async () => ({
												query: session.query.bind(session),
												release: () => undefined,
											}),
										},
										(proof) =>
											readGeneratedPostconditionReadBack(proof, step, address),
									)
								: undefined;
						const live =
							step.classification === 'removal'
								? await readPgCatalogueIdentity(session, address)
								: undefined;
						const terminalCatalogueIdentity =
							step.classification === 'removal'
								? live?.catalogueIdentity
								: declarationReadBack?.catalogueIdentity;
						const survivors: LedgerAddress[] =
							step.classification === 'removal' && live ? [address] : [];
						const childLives = await Promise.all(
							containedClaims.map(async (child) => ({
								child,
								live: await readPgCatalogueIdentity(
									session,
									child.plan.address,
								),
							})),
						);
						for (const { child, live: childLive } of childLives)
							if (childLive) survivors.push(child.plan.address);
						if (survivors.length > 0) {
							const survivorNames = survivors.map(
								(survivor) =>
									`${survivor.kind} ${survivor.schema ?? '<database>'}.${survivor.name}`,
							);
							const survivorValue = { survivors: survivorNames };
							const survivorObservation = {
								value: survivorValue,
								digest: canonicalJsonDigest(survivorValue),
							};
							return {
								rootClaimId: claim.claimId,
								members: [
									{
										target: home(address),
										member: {
											eventId: outcomeClaimEventId(
												claim.claimId,
												'indeterminate',
											),
											executionId,
											plannedClaimKey: claim.plannedClaimKey,
											claimGroupId: claim.claimGroupId,
											rootClaimId: claim.rootClaimId,
											address,
											eventKind: 'indeterminate' as const,
											observed: survivorObservation,
										},
									},
									...containedClaims.map((child) => ({
										target: home(child.plan.address),
										member: {
											eventId: outcomeClaimEventId(
												child.plan.claimId,
												'indeterminate',
											),
											executionId,
											plannedClaimKey: child.plan.plannedClaimKey,
											claimGroupId: claim.claimId,
											rootClaimId: claim.claimId,
											address: child.plan.address,
											eventKind: 'indeterminate' as const,
											observed: survivorObservation,
										},
									})),
								],
								reservations: [
									baseReservation,
									...containedClaims.map(({ reservation }) => reservation),
								],
							};
						}
						const terminals: Array<{
							readonly target: LedgerHome;
							readonly member: Omit<
								LedgerChainMember,
								'controller' | 'recordedAt'
							>;
						}> = [
							{
								target: home(address),
								member: {
									eventId: outcomeClaimEventId(
										claim.claimId,
										step.classification === 'removal' ? 'absent' : 'observed',
									),
									executionId,
									plannedClaimKey: claim.plannedClaimKey,
									claimGroupId: claim.claimGroupId,
									rootClaimId: claim.rootClaimId,
									address,
									eventKind:
										step.classification === 'removal' ? 'absent' : 'observed',
									// The append protocol reads this address's terminal on its
									// pinned transaction session after the post-DDL read-back.
									...(terminalCatalogueIdentity === undefined
										? {}
										: { catalogueIdentity: terminalCatalogueIdentity }),
									...(step.classification === 'removal'
										? {}
										: {
												observed:
													declarationReadBack?.observed ?? observed(address),
											}),
								},
							},
						];
						for (const child of containedClaims) {
							terminals.push({
								target: home(child.plan.address),
								member: {
									eventId: outcomeClaimEventId(child.plan.claimId, 'absent'),
									executionId,
									plannedClaimKey: child.plan.plannedClaimKey,
									claimGroupId: claim.claimId,
									rootClaimId: claim.claimId,
									address: child.plan.address,
									eventKind: 'absent' as const,
									predecessor: child.plan.claimId,
								},
							});
						}
						return {
							rootClaimId: claim.claimId,
							members: terminals,
							reservations: [
								baseReservation,
								...containedClaims.map(({ reservation }) => reservation),
							],
						};
					},
				},
			})) as
				| { readonly kind: 'executed-destructive-outcome' }
				| { readonly kind: 'outcome-protocol-refused'; readonly reason: string }
				| { readonly kind: 'outcome-protocol-pending'; readonly reason: string }
				| {
						readonly kind: 'outcome-transport-ambiguous';
						readonly reason: string;
				  }
				| {
						readonly kind: 'outcome-recovery-required';
						readonly claimId: string;
						readonly reason: string;
				  };
			if (executed.kind === 'outcome-recovery-required')
				return {
					outcome: 'recovery-required',
					claimId: executed.claimId,
					detail: `claim ${executed.claimId} remains open and requires recovery: ${executed.reason}`,
				};
			if (executed.kind === 'outcome-transport-ambiguous')
				return { outcome: 'transport-ambiguous', detail: executed.reason };
			if (executed.kind === 'outcome-protocol-pending')
				return partial(
					`destructive claim ${claim.claimId} remains pending after executing: ${executed.reason}`,
				);
			if (lockedRefusal !== undefined)
				return refusedStep(lockedRefusal.detail, {
					withheldAuthority: lockedRefusal.withheldAuthority,
					address: lockedRefusal.address,
				});
			if (executed.kind !== 'executed-destructive-outcome') {
				const withheldAuthority = withheldDestructiveAuthorityFromReason(
					executed.reason,
				);
				return refusedStep(
					unownedRefusal ??
						(destructiveClosureReplanRequired
							? `${executed.reason}; destructive closure changed under lock; replan required`
							: executed.reason),
					destructiveRefusal ??
						(withheldAuthority === undefined
							? undefined
							: { withheldAuthority }),
				);
			}
			completedStepKeys.push(step.stepKey);
		}
		return { outcome: 'completed' };
	} catch (error) {
		return partial(error instanceof Error ? error.message : String(error));
	}
}
