import { isProxy } from 'node:util/types';
import { EXPRESSION_BRAND, REF_BRAND } from '@dbsp/types';
import { issuedValueMark, OUTER_REF_BRAND } from '@dbsp/types/internal';

/**
 * Whether a `RangeValue` side (`lower` / `upper`) is query structure: an
 * expression, a schema `ref()` or an `outerRef()`. Any other side is data,
 * whatever its keys.
 */
export function isRangeSideExpression(child: unknown): boolean {
	return (
		issuedValueMark(child, EXPRESSION_BRAND) === true ||
		issuedValueMark(child, REF_BRAND) === 'ref' ||
		issuedValueMark(child, OUTER_REF_BRAND) === true
	);
}

/** Whether a range condition's `value` is a `RangeValue` (`{ lower, upper }`). */
export function isRangeValueShape(child: unknown): boolean {
	return (
		!!child &&
		typeof child === 'object' &&
		!Array.isArray(child) &&
		!isProxy(child) &&
		issuedValueMark(child, EXPRESSION_BRAND) !== true &&
		(Object.hasOwn(child, 'lower') || Object.hasOwn(child, 'upper'))
	);
}

/**
 * Whether `node[key]` is a bound or literal payload, data rather than query
 * structure. `value` / `values` hold data unless they carry an expression; a
 * named argument's `value` is always an expression (`name => expr`). A range
 * condition's `RangeValue` is walked, and each of its sides is data unless it
 * is an expression, a schema `ref()` or an `outerRef()`.
 */
export function isBoundPayload(
	node: Readonly<Record<string, unknown>>,
	key: string,
	child: unknown,
): boolean {
	if (key === 'lower' || key === 'upper')
		return node.kind === undefined && !isRangeSideExpression(child);
	if (key !== 'value' && key !== 'values') return false;
	if (node.kind === 'namedArg') return false;
	if (!child || typeof child !== 'object') return true;
	if (isRangeSideExpression(child)) return false;
	return !(
		node.kind === 'range' &&
		key === 'value' &&
		isRangeValueShape(child)
	);
}
