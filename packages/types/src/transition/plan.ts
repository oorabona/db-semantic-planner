/**
 * ProvenPlanShape is the serializable audit/dump shape of a plan the prover can
 * derive. It is not an apply credential: runtime safety comes from @dbsp/core
 * apply() accepting only an InProcessProvenPlan minted by this module instance's
 * prove() through a module-private WeakSet identity capability plus deep-freeze.
 *
 * A serialized, cloned, or hand-forged shape is not authorized for apply(). A
 * separate future adoptSerializedPlan(serialized, observationContext) API
 * (stage: identity & adoption) will re-derive an in-process plan from fresh
 * observations; apply() must not be overloaded to accept serialized data.
 *
 * The derived plan shape is expected to satisfy these relational invariants,
 * which are beyond structural typing:
 * - Every ApplyGuard.appliesTo and ProofObligation.appliesTo matches exactly one PhysicalOperation.ref in the same step/fragment (no dangling or duplicate ref).
 * - Every external-ddl-exclusion binding's AssumptionId is present in the step's restsOnAssumptions closure and in GuardedPlan.assumptions.
 * - Journal record stepIds are consistent with intent.stepId; ApplyResult.observations is a superset of every ObservedOutcomeRecord.observations.
 */

import type {
	IndexIR,
	SequenceIR,
	TableIR,
	TableReaddressDeclaration,
} from '../model-ir.js';
import type { DeclarationSet } from './declaration.js';
import type { ExecutionContract } from './execution-contract.js';
import type { FingerprintManifest } from './fingerprint.js';
import type { RuleSelectionRationale } from './fragment.js';
import type { ApplyGuard, GuardProtocol, RecoveryArtefact } from './guard.js';
import type { LedgerClaimKind, LedgerPayload } from './ledger.js';
import type { EvidenceId, IssuedObservation } from './observation.js';
import type {
	ClaimSelector,
	OperationExecutionSemantics,
	PhysicalOperation,
} from './operation.js';
import type { ClaimStatementBundle } from './outcome-protocol.js';
import type {
	Assumption,
	AssumptionId,
	ClaimId,
	ProofClaim,
	Proposition,
} from './proof.js';
import type { DeclarableResourceAddress, ResourceAddress } from './resource.js';

/**
 * The generator and recorded transition planner share this immutable execution
 * vocabulary.  It intentionally does not reuse GuardedPlanStep: generated DDL
 * has no transition-operation graph or fingerprint protocol, but it must carry
 * the complete claim, SQL, selection, and replay contract before it is shown.
 */
export type ManagedStepClassification =
	| 'non-destructive'
	| 'removal'
	| 'data-destructive'
	| 'paired-readdress';

export type ManagedStepReplayPolicy = 'recorded' | 'fresh-live-only';

export interface ManagedStepClosureMember {
	readonly plannedClaimKey: string;
	readonly address: DeclarableResourceAddress & {
		readonly scope: 'schema' | 'database';
	};
}

export interface ManagedStepSelectionRequirement {
	readonly kind: 'replacement' | 'adoption' | 'readdress' | 'optional-action';
	readonly selector: string;
}

/**
 * Reviewed lifecycle material.  It lives beside the claim and SQL in the
 * normalized manifest; generator provenance is never an execution source.
 */
export type ManagedStepLifecycle =
	| {
			readonly kind: 'adoption';
			readonly shape: TableIR;
	  }
	| {
			readonly kind: 'sequence-adoption';
			readonly shape: SequenceIR;
	  }
	| {
			/**
			 * Converge records an already-live index at its own ledger address.
			 * The shape is the index entry whose definition the adoption proved.
			 */
			readonly kind: 'index-adoption';
			readonly shape: IndexIR;
	  }
	| {
			readonly kind: 'adoption-refused';
	  }
	| {
			readonly kind: 'readdress';
			readonly declaration: TableReaddressDeclaration;
	  };

/**
 * The digest of a creation step's intent and the format it was computed in.
 * Two digests are compared only when their formats are equal.
 */
export interface ManagedStepCreationDigest {
	/** A positive integer. */
	readonly format: number;
	/** 64 lowercase hexadecimal characters. */
	readonly digest: string;
}

/** A digest-covered, ordered unit of managed DDL. */
export interface NormalizedManagedStep {
	readonly stepKey: string;
	readonly order: number;
	readonly segmentId: string;
	readonly dependencyOrder: readonly string[];
	/** Root address, unless the operation declares a destructive closure root. */
	readonly address?: DeclarableResourceAddress & {
		readonly scope: 'schema' | 'database';
	};
	readonly closure?: {
		readonly root: DeclarableResourceAddress & {
			readonly scope: 'schema' | 'database';
		};
		readonly members: readonly ManagedStepClosureMember[];
	};
	readonly claimKind: LedgerClaimKind;
	readonly plannedClaimKeys: readonly string[];
	readonly statementBundle: ClaimStatementBundle;
	readonly classification: ManagedStepClassification;
	readonly requiresVacancy: boolean;
	readonly expectedDeclaration?: LedgerPayload;
	/** The digest of this creation's intent, compared when a stored plan is replayed. */
	readonly creationDigest?: ManagedStepCreationDigest;
	readonly expectedCatalogueIdentity?: import('./resource.js').CatalogueIdentity;
	readonly selection?: ManagedStepSelectionRequirement;
	readonly lifecycle?: ManagedStepLifecycle;
	readonly replayPolicy: ManagedStepReplayPolicy;
}

/**
 * Immutable managed-outcome material carried by a plan step.  It is produced
 * while proving, covered by the plan digest, and is the only source an
 * executor may use for the address or statement bundle of a managed claim.
 */
export interface ManagedStepClaimMaterial {
	/** Legacy plan-local label retained for serialized-plan compatibility; never a ledger event id. */
	readonly claimId: string;
	/** Stable only inside this persisted plan; execution mints the claim id. */
	readonly plannedClaimKey: string;
	readonly address: DeclarableResourceAddress & {
		readonly scope: 'schema' | 'database';
	};
	readonly claimKind: LedgerClaimKind;
	readonly statementBundle: ClaimStatementBundle;
	/** True only when the plan writes an address it did not read. */
	readonly requiresVacancy: boolean;
}

export interface ExecutableAssertion {
	readonly proposition: Proposition;
	readonly scope: readonly ResourceAddress[];
}

export interface DurableIntentRecord {
	readonly runId?: string;
	readonly run?: TransitionRunMetadata;
	/** One apply attempt, deliberately distinct from the durable reviewed run. */
	readonly executionId?: string;
	readonly stepId: string;
	readonly operation: PhysicalOperation;
	readonly recordedAt: string;
}

export interface TransactionalCompletionRecord {
	readonly runId?: string;
	readonly stepId: string;
	readonly committedWithDdl: boolean;
	readonly recordedAt: string;
}

export interface ObservedOutcomeRecord {
	readonly stepId: string;
	readonly observations: readonly EvidenceId[];
	readonly recordedAt: string;
}

export interface TransitionRunMetadata {
	readonly runId: string;
	readonly planDigest: string;
	readonly targetContextDigest: string;
	readonly databaseId: string;
	readonly coreVersion: string;
	readonly startedAt: string;
	/** Generator removal runs are inspectable but must be freshly re-planned. */
	readonly replayability?: 'replayable' | 'non-replayable-generator-removal';
}

export type TransitionJournalEventName = 'intent' | 'completion' | 'observed';

export type TransitionJournalEventRecord =
	| DurableIntentRecord
	| TransactionalCompletionRecord
	| StepJournal;

export interface TransitionJournalEvent {
	readonly runId: string;
	readonly seq: number;
	readonly event: TransitionJournalEventName;
	readonly stepId: string;
	readonly operationRef: string;
	readonly operationKind: PhysicalOperation['operationKind'];
	readonly recordedAt: string;
	readonly record: TransitionJournalEventRecord;
}

export interface TransitionRunJournal {
	readonly run: TransitionRunMetadata;
	readonly events: readonly TransitionJournalEvent[];
	/** Run-level approval records are deliberately not step attempts. */
	readonly authorizations?: readonly TransitionRunAuthorization[];
}

/**
 * The audit record made before a durable plan may begin execution.  Keeping it
 * outside the step event stream means a crash after authorization is retryable:
 * pristine means no intent, completion, or observed step event.
 */
export interface TransitionRunAuthorization {
	readonly runId: string;
	readonly policy: readonly import('./policy.js').AssumptionAcceptance[];
	readonly grants: readonly {
		readonly assumptionId: string;
		readonly grant: number;
	}[];
	readonly digest: string;
	readonly actor: string;
	readonly authorizedAt: string;
}

export type StepOutcome =
	| 'completed'
	| 'guard-failed'
	| 'guard-timeout'
	| 'context-mismatch'
	| 'operation-failed-not-applied'
	| 'partially-applied'
	| 'unknown-step-result';

interface StepJournalBase {
	readonly intent: DurableIntentRecord;
}

type CompletedStepJournal = StepJournalBase &
	(
		| {
				readonly outcome: 'completed';
				readonly transactionalCompletion: TransactionalCompletionRecord;
				readonly observedOutcome?: ObservedOutcomeRecord;
		  }
		| {
				readonly outcome: 'completed';
				readonly transactionalCompletion?: TransactionalCompletionRecord;
				readonly observedOutcome: ObservedOutcomeRecord;
		  }
	);

type ObservedNonCompletionStepJournal = StepJournalBase & {
	readonly outcome:
		| 'guard-failed'
		| 'guard-timeout'
		| 'context-mismatch'
		| 'operation-failed-not-applied'
		| 'partially-applied';
	readonly observedOutcome: ObservedOutcomeRecord;
	readonly transactionalCompletion?: never;
	readonly recovery?: readonly RecoveryArtefact[];
};

type UnknownStepResultJournal = StepJournalBase & {
	readonly outcome: 'unknown-step-result';
	readonly transactionalCompletion?: never;
	readonly observedOutcome?: never;
	readonly recovery?: never;
};

export type StepJournal =
	| CompletedStepJournal
	| ObservedNonCompletionStepJournal
	| UnknownStepResultJournal;

export interface GuardedPlanStep {
	readonly stepId: string;
	readonly segmentId: string;
	readonly operation: PhysicalOperation;
	readonly expectedBefore: FingerprintManifest;
	readonly expectedAfter: FingerprintManifest;
	readonly requiredClaims: readonly ClaimId[];
	readonly establishesClaims: readonly ClaimId[];
	readonly invalidatesClaims: readonly ClaimSelector[];
	readonly guards: readonly ApplyGuard[];
	readonly restsOnAssumptions: readonly AssumptionId[];
	readonly selectionRationale: RuleSelectionRationale;
	/** Present exactly for a managed DDL operation with a fixed plan-time sink. */
	readonly managedClaim?: ManagedStepClaimMaterial;
}

export interface GuardedPlanSegment {
	readonly segmentId: string;
	readonly stepIds: readonly string[];
	readonly transaction: OperationExecutionSemantics['transaction'];
	readonly commitBoundaryBefore: boolean;
	readonly commitBoundaryAfter: boolean;
}

export interface GuardedPlan {
	readonly observations: readonly IssuedObservation[];
	readonly claims: readonly ProofClaim[];
	readonly assumptions: readonly Assumption[];
	readonly preconditions: readonly ExecutableAssertion[];
	readonly segments: readonly GuardedPlanSegment[];
	readonly steps: readonly GuardedPlanStep[];
	readonly postconditions: readonly ExecutableAssertion[];
	/**
	 * Present on plans emitted by current `dbsp plan`.  It remains optional in
	 * the TypeScript shape solely so recovery can read historic documents; new
	 * execution rejects an absent contract before taking intent.
	 */
	readonly executionContract?: ExecutionContract;
}

export type ProvenGuardProtocol = Exclude<
	GuardProtocol,
	{ readonly kind: 'impossible' }
>;

export interface ProvenApplyGuard extends Omit<ApplyGuard, 'protocol'> {
	readonly protocol: ProvenGuardProtocol;
}

export interface ProvenPlanStep extends Omit<GuardedPlanStep, 'guards'> {
	readonly guards: readonly ProvenApplyGuard[];
}

/** Serializable plan data used for audit and persistence. */
export interface ProvenPlanShape extends Omit<GuardedPlan, 'steps'> {
	readonly steps: readonly ProvenPlanStep[];
	/**
	 * Present on newly persisted declarative runs. It is inside the plan document
	 * deliberately: the plan digest therefore covers the declaration set.
	 */
	readonly declarations?: DeclarationSet;
}
