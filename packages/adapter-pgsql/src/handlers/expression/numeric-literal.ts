import type { ExactNumber } from '@dbsp/types';
import type { Node } from '@pgsql/types';
import { floatNode, integerNode } from '../../ast-helpers.js';

/** Shared validation and rendering for numeric SQL literals. */
export function numericLiteralNode(value: number): Node {
	if (!Number.isFinite(value)) {
		throw new Error(
			`literal(): numeric value must be finite; got ${value}. Use param() for computed values.`,
		);
	}
	return Number.isInteger(value)
		? integerNode(value)
		: floatNode(String(value));
}

/** Whether a literal's value carries a number by its digits. */
export function isExactNumber(value: unknown): value is ExactNumber {
	return typeof value === 'object' && value !== null && 'exactNumber' in value;
}

/**
 * Write an exact number as a constant made of its digits. A caller can build
 * the value by hand, so the text is read once and that same text is checked
 * whole before it is written.
 */
export function exactNumberNode(value: ExactNumber): Node {
	const text: unknown = value.exactNumber;
	if (typeof text !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(text)) {
		throw new Error(
			'literal(): an exact number must be written as digits, with an optional leading minus and decimal part (such as -12.50). Use param() for any other value.',
		);
	}
	return floatNode(text);
}
