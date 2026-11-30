import type { planInScope } from '@dbsp/core/internal';
import type { ResolvedRange } from '@dbsp/types';

type PlanScope = Parameters<typeof planInScope>[3];
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;

// Every resolved range records what it reads.
const source: Equal<ResolvedRange['source'], 'local' | 'declared'> = true;
// A plan scope classifies names; the boolean predicate is gone.
const classifier: Equal<
	NonNullable<PlanScope['classifySource']>,
	(name: string) => 'local' | 'declared'
> = true;
// @ts-expect-error the scope no longer carries `isLocalSource`.
const predicate: PlanScope['isLocalSource'] = undefined;
void source;
void classifier;
void predicate;
