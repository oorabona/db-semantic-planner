/**
 * The condition a read's `.where()` records: a `PredicateRef` becomes its
 * WHERE intent and an object filter is converted when the call is made, so a
 * later change to the object does not reach the query. Shared by the read
 * builder and by the batch-sourced insert and upsert builders (#1189).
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

export function readCondition<TResult>(
	condition: WhereIntent | PredicateRef | WhereFilter<TResult>,
): WhereIntent {
	if (isPredicateRef(condition)) return predicateWhereIntent(condition);
	if (hasPredicateRefDiscriminator(condition)) {
		throw new InvalidOperationError(
			'where',
			"predicate belongs to another @dbsp/core copy; reconstruct it with this copy's predicate factories",
		);
	}
	if (
		condition instanceof ExpressionRef ||
		isExpressionSpec(condition as ColumnSpec)
	) {
		throw new InvalidOperationError(
			'where',
			'expected a PredicateRef; use unsafeAsPredicate() to assert a deliberate boolean expression',
		);
	}
	return isWhereIntent(condition)
		? condition
		: objectToWhereIntent(condition as WhereFilter<Record<string, unknown>>);
}
