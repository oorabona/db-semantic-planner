/**
 * The driver turns the text of some PostgreSQL values into JavaScript objects.
 * These are right for JSON and for assertions, but not always for printing: a
 * `Date` holds an instant and not a day, and has no infinite value.
 */

import type { ExecutionResult } from './db-connection.js';

/** Whether JavaScript cannot print the value as PostgreSQL holds it. */
function isUnprintable(value: unknown): boolean {
	if (typeof value === 'number') return !Number.isFinite(value);
	if (typeof value !== 'object' || value === null) return false;
	if (Array.isArray(value)) return value.some(isUnprintable);
	if (value instanceof Date || Buffer.isBuffer(value)) return true;
	// An interval of zero has no parts. An empty JSON object is a plain object.
	return (
		Object.getPrototypeOf(value) !== Object.prototype &&
		Object.keys(value).length === 0
	);
}

/** The rows to print, with the text of PostgreSQL where it is needed. */
export function printedRows({
	rows,
	texts,
}: Pick<ExecutionResult, 'rows' | 'texts'>): Record<string, unknown>[] {
	if (!texts) return rows;
	return rows.map((row, i) =>
		Object.fromEntries(
			Object.entries(row).map(([column, value]) => {
				const text = texts[i]?.[column] ?? null;
				// The driver reads as null a date in a style that it does not know.
				const unread = value === null && text !== null && text !== 'null';
				return [column, unread || isUnprintable(value) ? text : value];
			}),
		),
	);
}

/** The rows to export, in a form that a session with the same settings reads. */
export function exportedRows({
	rows,
	texts,
}: Pick<ExecutionResult, 'rows' | 'texts'>): Record<string, unknown>[] {
	if (!texts) return rows;
	return texts.map((row, i) =>
		Object.fromEntries(
			Object.entries(row).map(([column, text]) => {
				const value = rows[i]?.[column];
				return [column, typeof value === 'boolean' ? value : text];
			}),
		),
	);
}
