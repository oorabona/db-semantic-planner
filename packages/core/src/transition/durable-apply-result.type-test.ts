import type { ApplyResult } from '@dbsp/types';
import type { DurableApplyResult } from './index.js';

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? (<T>() => T extends B ? 1 : 2) extends <T>() => T extends A ? 1 : 2
			? true
			: false
		: false;
type Expect<T extends true> = T;
type BranchKeys<T> = T extends unknown ? keyof T : never;

type _DirectApplyCanReportInvalidTarget = Expect<
	Equal<ApplyResult['kind'], 'invalid-target' | undefined>
>;

type _DurableBranchesExcludeDirectTargetRejection = Expect<
	Equal<'kind' extends BranchKeys<DurableApplyResult> ? true : false, false>
>;

type MismatchedRecoveryRequiredResult = Omit<
	ApplyResult,
	'unresolvedOutcome' | 'durableOutcome'
> & {
	readonly unresolvedOutcome: {
		readonly kind: 'recovery-required';
		readonly claimId: 'claim-1';
		readonly detail: 'claim remains open';
	};
	readonly durableOutcome: 'completed';
};

type _RecoveryRequiredCannotPairWithCompleted = Expect<
	Equal<
		MismatchedRecoveryRequiredResult extends DurableApplyResult ? true : false,
		false
	>
>;
