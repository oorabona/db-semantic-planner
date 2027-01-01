import {
	includedValueShapes,
	showIncludedValues,
} from '@dbsp/adapter-pgsql/internal';
import pg from 'pg';
import type { ExecutionResult } from './db-connection.js';

/** The types (OID) of PostgreSQL. */
const TEXT_ARRAY: number = 1009;
const NUMERIC_ARRAY = 1231;
const JSON_TYPES = new Set([114, 3802]);
const JSON_ARRAYS = new Set([199, 3807]);
const DATE_ARRAYS = new Set([1115, 1182, 1185]);

/** `JSON.rawJSON` of Node.js, which the TypeScript library does not declare. */
const { rawJSON, isRawJSON } = JSON as unknown as {
	/** An object that `JSON.stringify` writes as the given text. */
	rawJSON(text: string): object;
	isRawJSON(value: unknown): boolean;
};

export { isRawJSON };

/** Whether the type is an array of dates. */
export function isDateArray(type: number | undefined): boolean {
	return type !== undefined && DATE_ARRAYS.has(type);
}

/** Whether the driver rounds the numbers inside a value of the type. */
export function holdsNumbers(type: number | undefined): boolean {
	return (
		type !== undefined &&
		(type === NUMERIC_ARRAY || JSON_TYPES.has(type) || JSON_ARRAYS.has(type))
	);
}

/**
 * The value that the driver reads from the text, with each number inside a JSON
 * value or a `numeric[]` as PostgreSQL wrote it.
 */
export function exactValue(
	type: number | undefined,
	text: string | null,
	value: unknown,
): unknown {
	if (type === undefined || text === null || !holdsNumbers(type)) return value;
	if (JSON_TYPES.has(type)) return exactJson(text);
	const item = type === NUMERIC_ARRAY ? exactNumber : exactJson;
	const exactItems = (items: unknown): unknown =>
		Array.isArray(items)
			? items.map(exactItems)
			: items === null
				? null
				: item(items as string);
	return exactItems(pg.types.getTypeParser(TEXT_ARRAY)(text));
}

function exactNumber(text: string): unknown {
	// `NaN` and the infinite numbers have no digit, and JSON cannot write them.
	return /\d/.test(text) ? rawJSON(text) : Number(text);
}

function exactJson(text: string): unknown {
	const exact = (
		_key: string,
		value: unknown,
		context?: { source?: string },
	) =>
		typeof value === 'number' && context?.source !== undefined
			? rawJSON(context.source)
			: value;
	try {
		return JSON.parse(text, exact);
	} catch (error) {
		// The exact reading of a deeply nested value can overflow the stack.
		// The driver still reads the value then.
		if (error instanceof RangeError) return JSON.parse(text);
		throw error;
	}
}

/** Show the values of the included rows, in the rows and in their texts. */
export function showIncluded(
	{ rows, columns, types, texts, repeated }: ExecutionResult,
	includes: Parameters<typeof showIncludedValues>[1],
): void {
	showIncludedValues(rows, includes);
	for (const include of includedValueShapes(includes) ?? []) {
		const name = include.outputLabel;
		const column = columns.lastIndexOf(name);
		for (const [i, row] of (texts ?? []).entries()) {
			const text = row[name] ?? null;
			if (text === null) continue;
			const shown = { [name]: exactValue(types?.[column], text, text) };
			showIncludedValues([shown], [include]);
			row[name] = JSON.stringify(shown[name]);
			const values = repeated?.rows[i];
			const cells = repeated?.texts[i];
			if (values) values[column] = rows[i]?.[name];
			if (cells) cells[column] = row[name];
		}
	}
}
