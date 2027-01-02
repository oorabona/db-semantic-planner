import type {
	DbCasing,
	ModelIR,
	PlanOptions,
	PlanReport,
	QueryIntent,
	ResolvedColumnOperand,
	ResolvedRange,
	ResolvedRelationPredicate,
} from '@dbsp/types';
import { issuedValueMark, issueValue } from '@dbsp/types/internal';
import type { Adapter } from './adapter.js';

/** Classify the name a FROM writes in the scope a query is compiled in. */
export type SourceClassifier = (name: string) => ResolvedRange['source'];

/** A compiler that may choose how to read an include. */
export type IncludeCompiler = {
	readonly resolveIncludeStrategy?:
		| Adapter['resolveIncludeStrategy']
		| undefined;
};

interface IssuingReadContext {
	readonly model: ModelIR;
	readonly adapter: Adapter | undefined;
	readonly schemaName: string | undefined;
	readonly dbCasing: DbCasing | undefined;
}

type AdapterReadContext = Adapter & {
	getSchemaName?(): string | undefined;
	readonly dbCasing?: DbCasing;
};

/** Capture the physical configuration that the issuer uses at its root. */
export function issuingReadContext(
	model: ModelIR,
	schemaName: string | undefined,
	adapter: Adapter | undefined,
): IssuingReadContext {
	const readAdapter = adapter as AdapterReadContext | undefined;
	return {
		model,
		adapter,
		schemaName: schemaName ?? readAdapter?.getSchemaName?.(),
		dbCasing: readAdapter?.dbCasing,
	};
}

/**
 * What a builder registers on an intent it issues: its read policy, and how
 * to plan that intent in the scope it is finally compiled in.
 */
export interface RelationalReadEntry extends IssuingReadContext {
	/** The plan made when the intent was issued. */
	readonly report?: PlanReport;
	/** The query-local names `report` was planned with. */
	readonly localNames?: readonly string[];
	/** The issuer's complete default filters; `undefined` after an opt-out. */
	readonly filters: PlanOptions['defaultFilters'];
	/**
	 * Plan the issuer's query in a compile scope, with the issuer's own plan
	 * options, relation hints and filters, and the receiving compiler's strategies.
	 */
	readonly planIn?: (
		classifySource: SourceClassifier,
		compiler?: IncludeCompiler,
	) => PlanReport;
}

// Retain the plan issued with each builder's policy, including opted-out leaves.
// These bodies are in-process intents; policy is not public intent syntax.
const READ_POLICY = Symbol.for('dbsp:brand:relational-read-policy:v1');
const DECLARING_MODEL = Symbol.for('dbsp:brand:outer-operand-model:v1');

export function registerRelationalReadPlan(
	report: PlanReport,
	context: IssuingReadContext,
	filters: PlanOptions['defaultFilters'],
	localNames: readonly string[] = [],
	planIn?: RelationalReadEntry['planIn'],
): QueryIntent {
	issueValue(report.intent, READ_POLICY, {
		report,
		localNames,
		...context,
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
	context: IssuingReadContext,
	filters: PlanOptions['defaultFilters'],
	planIn?: RelationalReadEntry['planIn'],
): QueryIntent {
	issueValue(intent, READ_POLICY, {
		...context,
		filters,
		...(planIn && { planIn }),
	} satisfies RelationalReadEntry);
	return intent;
}
export function getRelationalReadPolicy(
	value: object,
): RelationalReadEntry | undefined {
	return issuedValueMark(value, READ_POLICY) as RelationalReadEntry | undefined;
}

/** Resolved bodies carry the issuing context when their intent has been lowered. */
export function retainRelationalReadPolicy<T extends object>(
	value: T,
	policy: RelationalReadEntry | undefined,
): T {
	return policy === undefined ? value : issueValue(value, READ_POLICY, policy);
}

/**
 * Keep the model that declares a column or a range of an enclosing query, or a
 * relation from it, when the nested query is compiled with another model.
 */
export function registerDeclaringModel(
	read: ResolvedColumnOperand | ResolvedRange | ResolvedRelationPredicate,
	model: ModelIR,
): void {
	issueValue(read, DECLARING_MODEL, model);
}

export function getDeclaringModel(
	read: ResolvedColumnOperand | ResolvedRange | ResolvedRelationPredicate,
): ModelIR | undefined {
	return issuedValueMark(read, DECLARING_MODEL) as ModelIR | undefined;
}
