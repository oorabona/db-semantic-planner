/**
 * Lower predicate references at builder entry points. Read filters also convert
 * object-filter fields and operators at the call site while retaining bound
 * values by reference.
 */

import type { WhereIntent } from '../intent-ast.js';
import { InvalidOperationError } from './errors.js';
import {
	ExpressionRef,
	hasPredicateRefDiscriminator,
	isPredicateRef,
	type PredicateRef,
	predicateWhereIntent,
} from './expressions.js';
import {
	isWhereIntent,
	objectToWhereIntent,
	type WhereFilter,
} from './object-filter.js';
import { type ColumnSpec, isExpressionSpec } from './types.js';

/** Lower a predicate wrapper before it enters the WHERE intent tree. */
function resolvePredicateRef(
	condition: unknown,
	operation: string,
): WhereIntent | undefined {
	if (isPredicateRef(condition)) return predicateWhereIntent(condition);
	if (hasPredicateRefDiscriminator(condition)) {
		throw new InvalidOperationError(
			operation,
			"predicate belongs to another @dbsp/core copy; reconstruct it with this copy's predicate factories",
		);
	}
	if (
		condition instanceof ExpressionRef ||
		isExpressionSpec(condition as ColumnSpec)
	) {
		throw new InvalidOperationError(
			operation,
			'expected a PredicateRef; use unsafeAsPredicate() to assert a deliberate boolean expression',
		);
	}
	return undefined;
}

export function explicitWhereCondition(
	condition: WhereIntent | PredicateRef,
	operation: string,
): WhereIntent {
	return (
		resolvePredicateRef(condition, operation) ?? (condition as WhereIntent)
	);
}

export function readCondition<TResult>(
	condition: WhereIntent | PredicateRef | WhereFilter<TResult>,
): WhereIntent {
	const predicate = resolvePredicateRef(condition, 'where');
	if (predicate !== undefined) return predicate;
	return isWhereIntent(condition)
		? condition
		: objectToWhereIntent(condition as WhereFilter<Record<string, unknown>>);
}
