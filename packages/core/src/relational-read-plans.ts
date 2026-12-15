import type {
	ModelIR,
	PlanOptions,
	PlanReport,
	QueryIntent,
	ResolvedRange,
} from '@dbsp/types';
import { issuedValueMark, issueValue } from '@dbsp/types/internal';

/** Classify the name a FROM writes in the scope a query is compiled in. */
export type SourceClassifier = (name: string) => ResolvedRange['source'];

/**
 * What a builder registers on an intent it issues: its read policy, and how
 * to plan that intent in the scope it is finally compiled in.
 */
export interface RelationalReadEntry {
	/** The plan made when the intent was issued. */
	readonly report?: PlanReport;
	/** The query-local names `report` was planned with. */
	readonly localNames?: readonly string[];
	readonly model: ModelIR;
	/** The issuer's complete default filters; `undefined` after an opt-out. */
	readonly filters: PlanOptions['defaultFilters'];
	/**
	 * Plan the issuer's query in a compile scope, with the issuer's own plan
	 * options, relation hints and filters.
	 */
	readonly planIn?: (classifySource: SourceClassifier) => PlanReport;
}

// Retain the plan issued with each builder's policy, including opted-out leaves.
// These bodies are in-process intents; policy is not public intent syntax.
const READ_POLICY = Symbol.for('dbsp:brand:relational-read-policy:v1');

export function registerRelationalReadPlan(
	report: PlanReport,
	model: ModelIR,
	filters: PlanOptions['defaultFilters'],
	localNames: readonly string[] = [],
	planIn?: RelationalReadEntry['planIn'],
): QueryIntent {
	issueValue(report.intent, READ_POLICY, {
		report,
		localNames,
		model,
		filters,
		...(planIn && { planIn }),
	} satisfies RelationalReadEntry);
	return report.intent;
}

/** The plan issued for an intent, when it was planned with no query-local name. */
export function getRelationalReadPlan(
	intent: QueryIntent,
): PlanReport | undefined {
	const issued = getRelationalReadPolicy(intent);
	return issued?.localNames?.length ? undefined : issued?.report;
}

/** Associate a raw nested body with its issuer, including an explicit opt-out. */
export function registerRelationalReadPolicy(
	intent: QueryIntent,
	model: ModelIR,
	filters: PlanOptions['defaultFilters'],
	planIn?: RelationalReadEntry['planIn'],
): QueryIntent {
	issueValue(intent, READ_POLICY, {
		model,
		filters,
		...(planIn && { planIn }),
	} satisfies RelationalReadEntry);
	return intent;
}
export function getRelationalReadPolicy(
	intent: QueryIntent,
): RelationalReadEntry | undefined {
	return issuedValueMark(intent, READ_POLICY) as
		| RelationalReadEntry
		| undefined;
}
