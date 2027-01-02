import type {
	PlanDecision,
	RangeId,
	ResolvedCondition,
	ResolvedExpression,
	ResolvedLeftOperand,
	ResolvedRelationPredicate,
	ResolvedRhs,
	WhereIntent,
} from '@dbsp/types';

/** What the row a hop reaches is tested on. */
export interface ReachedRowCondition {
	/** The hops of the path after this one, in path order. */
	readonly later: ResolvedRelationPredicate['hops'];
	readonly joins: ResolvedRelationPredicate['joins'];
	readonly predicate?: ResolvedCondition | undefined;
}

type Hop = ResolvedRelationPredicate['hops'][number];
type ResolvedRecursion = NonNullable<Hop['recursion']>;

const READS_OUTSIDE = 'the condition reads a column of a row outside it';

/** An empty `and()`, alone or nested in others, tests nothing. */
export function testsNothing(
	condition: ResolvedCondition | WhereIntent | undefined,
): boolean {
	return (
		condition === undefined ||
		(condition.kind === 'and' &&
			!(condition as { readonly oneRow?: true }).oneRow &&
			condition.conditions.every(testsNothing))
	);
}

/**
 * Why a condition cannot be evaluated once for all starting rows, or
 * `undefined` when it can. The list names what is safe: every other kind of
 * condition or expression is evaluated per starting row.
 */
function perRowReason(
	condition: ResolvedCondition,
	opened: ReadonlySet<RangeId>,
): string | undefined {
	const first = <T>(
		items: readonly T[],
		check: (item: T) => string | undefined,
	): string | undefined => {
		for (const item of items) {
			const reason = check(item);
			if (reason) return reason;
		}
		return undefined;
	};
	const left = (operand: ResolvedLeftOperand): string | undefined => {
		if (operand.kind === 'aggregate') return 'the condition holds an aggregate';
		return opened.has(operand.range.id) ? undefined : READS_OUTSIDE;
	};
	const expression = (node: ResolvedExpression): string | undefined => {
		switch (node.kind) {
			case 'ref':
				return left(node.operand);
			case 'literal':
			case 'parameter':
				return undefined;
			case 'operator':
				return node.syntax === 'comparison'
					? first(node.operands, expression)
					: 'the condition computes a value with an operator';
			case 'call':
			case 'operation':
				return 'the condition holds a function call';
			case 'subquery':
				return 'the condition holds a subquery';
			default:
				return `the condition holds an expression (${node.kind})`;
		}
	};
	const right = (operand: ResolvedRhs): string | undefined =>
		operand.kind === 'column' || operand.kind === 'outerRef'
			? left(operand)
			: operand.kind === 'parameter'
				? undefined
				: expression(operand as ResolvedExpression);
	switch (condition.kind) {
		case 'and':
		case 'or':
			return first(condition.conditions, (c) => perRowReason(c, opened));
		case 'not':
			return perRowReason(condition.condition, opened);
		case 'comparison':
			return condition.jsonPath?.length
				? 'the condition reads inside a JSON value'
				: (left(condition.left) ?? right(condition.right));
		case 'like':
			return condition.jsonPath?.length
				? 'the condition reads inside a JSON value'
				: left(condition.left);
		case 'any':
		case 'null':
			return left(condition.left);
		case 'in':
			return condition.operand.kind === 'values'
				? left(condition.left)
				: 'the condition holds a subquery';
		case 'range':
			return condition.value.kind === 'parameter'
				? left(condition.left)
				: 'the condition builds a range';
		case 'expression':
			return (
				expression(condition.expression) ??
				(condition.comparison && right(condition.comparison.right))
			);
		case 'relation':
			return opened.has(condition.source.id)
				? condition.vacuous
					? undefined
					: reachedRowReason(
							{
								later: condition.hops,
								joins: condition.joins,
								predicate: condition.predicate,
							},
							opened,
						)
				: READS_OUTSIDE;
		case 'subquery':
			return 'the condition holds a subquery';
		default:
			return `the condition holds a ${condition.kind} test`;
	}
}

function filterReason(
	filter: ResolvedCondition | undefined,
	opened: ReadonlySet<RangeId>,
): string | undefined {
	const reason = filter && perRowReason(filter, opened);
	return reason?.replace('the condition', 'a default filter');
}

function reachedRowReason(
	{ later, joins, predicate }: ReachedRowCondition,
	outer: ReadonlySet<RangeId>,
): string | undefined {
	if (joins.length > 0) return 'the condition joins a relation';
	const opened = new Set(outer);
	for (const hop of later) {
		opened.add(hop.to.id);
		const reason = filterReason(hop.defaultFilter, opened);
		if (reason) return reason;
	}
	return predicate && perRowReason(predicate, opened);
}

/** Choose how a recursive hop is read, from what its reached row is tested on. */
export function recursionForm(
	hop: Pick<Hop, 'to' | 'defaultFilter'>,
	tested: ReachedRowCondition,
): Pick<ResolvedRecursion, 'form' | 'reason'> {
	if (
		tested.later.length === 0 &&
		tested.joins.length === 0 &&
		testsNothing(tested.predicate)
	)
		return {
			form: 'one-level',
			reason:
				'nothing is tested on the reached row, so its first level answers without a recursive query',
		};
	const opened = new Set([hop.to.id]);
	const reason =
		filterReason(hop.defaultFilter, opened) ?? reachedRowReason(tested, opened);
	return reason === undefined
		? {
				form: 'recursive-set',
				reason:
					'the condition reads the reached row alone, so one recursive query from the rows that meet it serves every starting row',
			}
		: {
				form: 'recursive-per-row',
				reason: `${reason}, so a recursive query runs from each starting row`,
			};
}

/** One `filter-strategy` decision per recursive role the predicates read. */
export function recursivePredicateDecisions(
	predicates: readonly ResolvedRelationPredicate[],
	nextId: () => string,
): PlanDecision[] {
	const decisions: PlanDecision[] = [];
	for (const predicate of predicates) {
		const add = (
			table: string,
			relation: string,
			path: readonly string[],
			recursion: Pick<ResolvedRecursion, 'form' | 'reason'>,
		): void => {
			decisions.push({
				id: nextId(),
				type: 'filter-strategy',
				context: {
					sourceTable: table,
					target: table,
					relation,
					...(path.length > 1 && { relationPath: path.join('.') }),
					isSelfRef: true,
				},
				choice: recursion.form,
				reasoning: `Relation '${relation}' is recursive: ${recursion.reason}`,
				alternatives: [],
			});
		};
		const { path } = predicate;
		for (const [index, hop] of predicate.hops.entries())
			if (hop.recursion)
				add(
					hop.to.table,
					path.logicalSegments[path.hops[index]!.segmentIndex]!,
					path.logicalSegments,
					hop.recursion,
				);
		for (const join of predicate.joins)
			if (join.recursion)
				add(
					join.range.table,
					join.path.logicalSegments[0]!,
					join.path.logicalSegments,
					join.recursion,
				);
	}
	return decisions;
}
