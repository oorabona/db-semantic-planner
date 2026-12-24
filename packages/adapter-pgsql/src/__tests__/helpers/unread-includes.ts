import type { IncludePayloadShape, PlanReport } from '@dbsp/types';

/** Mark the payloads as not read, for rows that hold the text of the driver. */
export function unreadIncludes<
	T extends { readonly hydrationPlan?: PlanReport | undefined },
>(query: T): T {
	const unread = (shape: IncludePayloadShape): IncludePayloadShape => {
		const { valuesRead: _read, ...rest } = shape;
		return { ...rest, children: shape.children.map(unread) };
	};
	const plan = query.hydrationPlan;
	return plan?.includePayloads === undefined
		? query
		: {
				...query,
				hydrationPlan: {
					...plan,
					includePayloads: plan.includePayloads.map(unread),
					...(plan.includePayloadsByNodeId && {
						includePayloadsByNodeId: Object.fromEntries(
							Object.entries(plan.includePayloadsByNodeId).map(
								([nodeId, shape]) => [nodeId, unread(shape)],
							),
						),
					}),
				},
			};
}
