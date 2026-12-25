import type { PlanReport } from '@dbsp/types';

/** Nested payloads belong only to the terminal read. */
export function assertRelationalOutput(
	plan: PlanReport | undefined,
	context: 'Set operations' | 'Relational bodies',
): void {
	const nested = plan?.includePayloads?.find(
		(payload) => payload.outputMode !== 'flat',
	);
	// NQL refuses | flat on a binding, the one local source with relations.
	if (nested && plan?.execution?.rootRange.source === 'local') {
		throw new Error(
			`${context} with nested relation output are not supported; read the columns of '${nested.path}' from the binding '${plan.rootTable}' one by one.`,
		);
	}
	if (nested) {
		throw new Error(
			`${context} with nested relation output are not supported; use | flat in every branch. A relation with includeStrategy hint 'json_agg' or 'cte' cannot be flattened; change that hint or select from the joined table.`,
		);
	}
}
