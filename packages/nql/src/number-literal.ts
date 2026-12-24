/**
 * @module number-literal
 * What a number written in NQL becomes: a JavaScript number, or its own digits
 * when a JavaScript number could round it.
 */

import type { ExactNumber } from '@dbsp/types';

/** The value a number literal is lowered to. */
export type LoweredNumber = number | ExactNumber;

/** Index of the first character that is not a zero, or the text's length. */
function skipLeadingZeros(text: string): number {
	let index = 0;
	while (index < text.length && text[index] === '0') index++;
	return index;
}

/** The text without its trailing zeros. */
function withoutTrailingZeros(text: string): string {
	let end = text.length;
	while (end > 0 && text[end - 1] === '0') end--;
	return text.slice(0, end);
}

/**
 * The value a decimal text denotes, whatever its notation: `1.50`, `1.5` and
 * `15e-1` have one denotation.
 */
function denotation(text: string): string {
	const [mantissa = '', exponent = '0'] = text.split('e');
	const [whole = '', fraction = ''] = mantissa.split('.');
	const digits = whole + fraction;
	const significant = withoutTrailingZeros(
		digits.slice(skipLeadingZeros(digits)),
	);
	if (significant === '') return '0';
	const scale = Number(exponent) + whole.length - skipLeadingZeros(digits);
	return `${significant}e${scale}`;
}

/** The written digits split into a whole part and a fraction that is not zero. */
function splitWritten(written: string): { whole: string; fraction: string } {
	const [rawWhole = '', rawFraction = ''] = written.split('.');
	return {
		whole: rawWhole.slice(skipLeadingZeros(rawWhole)) || '0',
		fraction:
			skipLeadingZeros(rawFraction) === rawFraction.length ? '' : rawFraction,
	};
}

/**
 * The number a count (a row limit, an offset, a depth) stands for, or
 * undefined when it is not whole or not in JavaScript's safe range. The
 * written digits decide: `1.00000000000000001` is not whole, though its
 * JavaScript number is 1.
 */
export function wholeCount(written: string): number | undefined {
	const { whole, fraction } = splitWritten(written);
	const value = Number(whole);
	return fraction === '' && Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Lower the digits of a number literal, negated or not. A whole number in the
 * safe range, and a decimal whose JavaScript number prints the same value, are
 * JavaScript numbers; any other number keeps its digits.
 */
export function lowerNumber(written: string, negative = false): LoweredNumber {
	const count = wholeCount(written);
	if (count !== undefined) return negative ? -count : count;
	const { whole, fraction } = splitWritten(written);
	if (fraction !== '') {
		const value = Number(written);
		if (denotation(String(value)) === denotation(written)) {
			return negative ? -value : value;
		}
	}
	const digits = fraction === '' ? whole : `${whole}.${fraction}`;
	return { exactNumber: negative ? `-${digits}` : digits };
}

/**
 * Lower a number literal written where an expression goes, which becomes a
 * constant. PostgreSQL reads its type and its scale from the digits: `7.0` is
 * numeric, `7` is integer, and `100 * 1.50` is `150.00`. So a number written
 * with a point keeps its digits.
 */
export function constantNumber(
	written: string,
	negative = false,
): LoweredNumber {
	const [whole = '', fraction] = written.split('.');
	if (fraction === undefined) return lowerNumber(written, negative);
	const digits = `${whole.slice(skipLeadingZeros(whole)) || '0'}.${fraction}`;
	return { exactNumber: negative ? `-${digits}` : digits };
}

/** The value to bind for a lowered number: an exact number is bound as text. */
export function boundNumber(value: LoweredNumber): number | string {
	return typeof value === 'number' ? value : value.exactNumber;
}

/** The text of a number literal, where NQL needs a name or a fragment. */
export function numberText(written: string): string {
	return String(boundNumber(lowerNumber(written)));
}
