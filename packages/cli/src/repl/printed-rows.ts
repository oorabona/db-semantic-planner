/**
 * The driver turns the text of some PostgreSQL values into JavaScript objects.
 * These are right for JSON and for assertions, but not always for printing: a
 * `Date` holds an instant and not a day, and has no infinite value.
 */

import type { ExecutionResult } from './db-connection.js';

/** A name of PostgreSQL cannot hold this character. */
const MARK = '\0';

/** The key of a column whose name comes again later in the result. */
export function repeatedColumnKey(name: string, index: number): string {
	return `${name}${MARK}${index}${MARK}`;
}

/** The name to print for a column key, or for a name made from it. */
export function columnLabel(key: string): string {
	return key
		.split(MARK)
		.filter((_, i) => i !== 1)
		.join('');
}

/** The result with one key for each column, the repeated names included. */
export function withRepeatedColumns<
	T extends Pick<ExecutionResult, 'rows' | 'texts' | 'columns' | 'repeated'>,
>(result: T): T {
	const { rows, texts, repeated } = result;
	if (!repeated) return result;
	const merge = <V>(
		named: Record<string, V>[],
		others: Record<string, V>[],
	): Record<string, V>[] =>
		named.map((row, i) => {
			const all = { ...others[i], ...row };
			return Object.fromEntries(
				repeated.keys.map((key) => [key, all[key] as V]),
			);
		});
	return {
		...result,
		columns: repeated.keys,
		rows: merge(rows, repeated.rows),
		...(texts && { texts: merge(texts, repeated.texts) }),
	};
}

/** Whether JavaScript cannot print the value as PostgreSQL holds it. */
function isUnprintable(value: unknown): boolean {
	if (typeof value === 'number') return !Number.isFinite(value);
	if (typeof value !== 'object' || value === null) return false;
	if (value instanceof Date || Buffer.isBuffer(value)) return true;
	// An interval of zero has no parts. An empty JSON object is a plain object.
	return (
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) !== Object.prototype &&
		Object.keys(value).length === 0
	);
}

/** Whether an array holds, at any depth, an item that JavaScript cannot print. */
function hasUnprintableItem(array: readonly unknown[]): boolean {
	// A loop, because a JSON array can be nested deeper than the call stack.
	const items = [...array];
	for (const item of items) {
		if (isUnprintable(item)) return true;
		if (Array.isArray(item)) for (const nested of item) items.push(nested);
	}
	return false;
}

/** The rows to print, with the text of PostgreSQL where it is needed. */
export function printedRows({
	rows,
	texts,
}: {
	rows: ExecutionResult['rows'];
	texts?: ExecutionResult['texts'] | undefined;
}): Record<string, unknown>[] {
	if (!texts) return rows;
	// The arrays of a column all have the same form, the empty ones too.
	const textArrays = new Set<string>();
	for (const row of rows) {
		for (const [column, value] of Object.entries(row)) {
			if (
				Array.isArray(value) &&
				!textArrays.has(column) &&
				hasUnprintableItem(value)
			) {
				textArrays.add(column);
			}
		}
	}
	return rows.map((row, i) =>
		Object.fromEntries(
			Object.entries(row).map(([column, value]) => {
				const text = texts[i]?.[column] ?? null;
				// The driver reads as null a date in a style that it does not know.
				const unread = value === null && text !== null && text !== 'null';
				const usesText = Array.isArray(value)
					? textArrays.has(column)
					: unread || isUnprintable(value);
				return [column, usesText ? text : value];
			}),
		),
	);
}
