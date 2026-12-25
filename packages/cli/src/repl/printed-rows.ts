/**
 * The driver turns the text of some PostgreSQL values into JavaScript objects.
 * These are right for JSON and for assertions, but not always for printing: a
 * `Date` holds an instant and not a day, and has no infinite value. A number of
 * JavaScript cannot hold every number of a JSON value or of a `numeric[]`.
 */

import type { ExecutionResult } from './db-connection.js';
import { exactValue, holdsNumbers, isDateArray } from './exact-values.js';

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

/** A result by position. A row can have no value (`undefined`) in a column. */
export interface PrintedTable {
	columns: string[];
	rows: unknown[][];
	texts?: (string | null)[][];
	/** Whether columns have the same name. */
	repeated: boolean;
}

/** The values to print, with the text of PostgreSQL where it is needed. */
export function printedTable({
	rows,
	columns: names,
	texts,
	repeated,
	types = [],
}: Pick<
	ExecutionResult,
	'rows' | 'columns' | 'texts' | 'repeated' | 'types'
>): PrintedTable {
	if (repeated)
		return {
			columns: names,
			rows: printedRows(repeated.rows, repeated.texts, types),
			texts: repeated.texts,
			repeated: true,
		};
	const all = new Set(names);
	for (const row of rows) for (const name of Object.keys(row)) all.add(name);
	const columns = [...all];
	const values = rows.map((row) =>
		columns.map((name) => (Object.hasOwn(row, name) ? row[name] : undefined)),
	);
	if (!texts) return { columns, rows: values, repeated: false };
	const cells = texts.map((row) => columns.map((name) => row[name] ?? null));
	return {
		columns,
		rows: printedRows(values, cells, types),
		texts: cells,
		repeated: false,
	};
}

function printedRows(
	driverRows: unknown[][],
	texts: (string | null)[][],
	types: readonly number[],
): unknown[][] {
	const rows = types.some(holdsNumbers)
		? driverRows.map((row, i) =>
				row.map((value, column) =>
					exactValue(types[column], texts[i]?.[column] ?? null, value),
				),
			)
		: driverRows;
	// The arrays of a column all have the same form, the empty ones too.
	// The driver reads as null a date in a style that it does not know.
	const textArrays = new Set(
		[...types.keys()].filter((column) => isDateArray(types[column])),
	);
	for (const row of rows) {
		for (const [column, value] of row.entries()) {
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
		row.map((value, column) => {
			const text = texts[i]?.[column] ?? null;
			const unread = value === null && text !== null && text !== 'null';
			const usesText = Array.isArray(value)
				? textArrays.has(column)
				: unread || isUnprintable(value);
			return usesText ? text : value;
		}),
	);
}
