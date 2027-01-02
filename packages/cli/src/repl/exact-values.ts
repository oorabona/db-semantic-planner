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
const FLOATS = new Set([700, 701]);
const FLOAT_ARRAYS = new Set([1021, 1022]);
/** The types that the driver reads as an object: dates, interval, bytea, point, circle. */
const OBJECT_TYPES = new Set([17, 600, 718, 1082, 1114, 1184, 1186]);
/** The arrays of these types. The driver has no parser for `circle[]`. */
const OBJECT_ARRAYS = new Set([1001, 1017, 1115, 1182, 1185, 1187]);

/** `JSON.rawJSON` of Node.js, which the TypeScript library does not declare. */
const { rawJSON, isRawJSON } = JSON as unknown as {
	/** An object that `JSON.stringify` writes as the given text. */
	rawJSON(text: string): object;
	isRawJSON(value: unknown): boolean;
};

export { isRawJSON };

/**
 * The value of a report: the one that the driver reads, or the text of PostgreSQL
 * where the driver makes an object or the number is not a finite one of JavaScript.
 */
export function reportedValue(type: number, text: string): unknown {
	if (OBJECT_TYPES.has(type)) return text;
	if (FLOATS.has(type)) return finiteNumber(text);
	if (OBJECT_ARRAYS.has(type)) return pg.types.getTypeParser(TEXT_ARRAY)(text);
	if (FLOAT_ARRAYS.has(type)) return arrayItems(text, finiteNumber);
	return holdsNumbers(type)
		? withNumbers(type, text, finiteNumber)
		: pg.types.getTypeParser(type)(text);
}

function finiteNumber(text: string): unknown {
	const number = Number(text);
	return Number.isFinite(number) ? number : text;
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
	return withNumbers(type, text, exactNumber);
}

function exactNumber(text: string): unknown {
	// `NaN` and the infinite numbers have no digit, and JSON cannot write them.
	return /\d/.test(text) ? rawJSON(text) : text;
}

/** Read the text of a type that holds numbers, each one with `number`. */
function withNumbers(
	type: number,
	text: string,
	number: (text: string) => unknown,
): unknown {
	if (JSON_TYPES.has(type)) return readJson(text, number);
	return arrayItems(
		text,
		type === NUMERIC_ARRAY ? number : (item) => readJson(item, number),
	);
}

function arrayItems(text: string, item: (text: string) => unknown): unknown {
	const read = (items: unknown): unknown =>
		Array.isArray(items)
			? items.map(read)
			: items === null
				? null
				: item(items as string);
	return read(pg.types.getTypeParser(TEXT_ARRAY)(text));
}

function readJson(text: string, number: (text: string) => unknown): unknown {
	const exact = (
		_key: string,
		value: unknown,
		context?: { source?: string },
	) =>
		typeof value === 'number' && context?.source !== undefined
			? number(context.source)
			: value;
	try {
		return JSON.parse(text, exact);
	} catch (error) {
		// The exact reading of a deeply nested value can overflow the stack.
		// JavaScript then reads its numbers.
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
