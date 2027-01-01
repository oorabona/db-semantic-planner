import { encodeDecimal } from './decimal.js';
import { isValidJsonb } from './json.js';

const numeric = Symbol('JSONB numeric value');
type JsonbNumber = { readonly [numeric]: string };
type JsonbObject = {
	readonly [numeric]?: never;
	readonly [key: string]: JsonbValue;
};
type JsonbScalar = null | boolean | string | JsonbNumber;
type JsonbValue = JsonbScalar | JsonbObject | JsonbValue[];
const sqliteJsonDepthLimit = 1000;

function assertSqliteJsonDepth(text: string): void {
	if (text.length <= sqliteJsonDepthLimit * 2) return;
	let depth = 0;
	for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{}]/gs)) {
		if (token === '[' || token === '{') depth++;
		else if (token === ']' || token === '}') depth--;
		if (depth > sqliteJsonDepthLimit) {
			throw new RangeError(
				`SQLite JSON supports up to ${sqliteJsonDepthLimit} nested containers. Use a shallower JSONB document.`,
			);
		}
	}
}

function document(value: unknown): JsonbValue {
	if (typeof value !== 'string')
		throw new TypeError('Expected SQLite JSONB document text.');
	assertSqliteJsonDepth(value);
	const parsed = JSON.parse(
		value,
		(_key, item: unknown, context?: { source: string }) => {
			if (typeof item !== 'number') return item;
			const formatted = encodeDecimal(context?.source, undefined, undefined);
			if (formatted === undefined)
				throw new TypeError('Expected a PostgreSQL JSONB number.');
			return { [numeric]: formatted };
		},
	) as JsonbValue;
	if (!isValidJsonb(value))
		throw new TypeError('Expected SQLite JSONB document text.');
	return parsed;
}

function isNumeric(value: JsonbValue): value is JsonbNumber {
	return value !== null && typeof value === 'object' && numeric in value;
}

function isObject(value: JsonbValue): value is JsonbObject {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		!isNumeric(value)
	);
}

function exactNumber(value: string): string {
	const point = value.indexOf('.');
	if (point === -1) return value;
	let end = value.length;
	while (value[end - 1] === '0') end--;
	return value.slice(0, end === point + 1 ? point : end);
}

function equalsScalar(value: JsonbValue, wanted: JsonbScalar): boolean {
	return isNumeric(wanted)
		? isNumeric(value) &&
				exactNumber(value[numeric]) === exactNumber(wanted[numeric])
		: value === wanted;
}

function contains(
	value: JsonbValue,
	wanted: JsonbValue,
	root: boolean,
): boolean {
	if (Array.isArray(wanted)) {
		return (
			Array.isArray(value) &&
			wanted.every((item) =>
				value.some((candidate) => contains(candidate, item, false)),
			)
		);
	}
	if (isObject(wanted)) {
		return (
			isObject(value) &&
			Object.entries(wanted).every(([key, member]) => {
				const candidate = value[key];
				return (
					Object.hasOwn(value, key) &&
					candidate !== undefined &&
					contains(candidate, member, false)
				);
			})
		);
	}
	return root && Array.isArray(value)
		? value.some((item) => equalsScalar(item, wanted))
		: equalsScalar(value, wanted);
}

function equal(value: JsonbValue, wanted: JsonbValue): boolean {
	if (Array.isArray(wanted)) {
		return (
			Array.isArray(value) &&
			value.length === wanted.length &&
			wanted.every((member, index) => {
				const candidate = value[index];
				return candidate !== undefined && equal(candidate, member);
			})
		);
	}
	if (isObject(wanted)) {
		const members = Object.entries(wanted);
		return (
			isObject(value) &&
			Object.keys(value).length === members.length &&
			members.every(([key, member]) => {
				const candidate = value[key];
				return (
					Object.hasOwn(value, key) &&
					candidate !== undefined &&
					equal(candidate, member)
				);
			})
		);
	}
	return equalsScalar(value, wanted);
}

function format(value: JsonbValue): string {
	if (isNumeric(value)) return value[numeric];
	if (Array.isArray(value)) return `[${value.map(format).join(', ')}]`;
	if (isObject(value)) {
		const keys = Object.entries(value).map(([key, member]) => ({
			key,
			member,
			bytes: Buffer.from(key),
		}));
		keys.sort(
			(left, right) =>
				left.bytes.length - right.bytes.length ||
				Buffer.compare(left.bytes, right.bytes),
		);
		return `{${keys.map(({ key, member }) => `${JSON.stringify(key)}: ${format(member)}`).join(', ')}}`;
	}
	return JSON.stringify(value);
}

function field(value: JsonbValue, key: unknown): JsonbValue | undefined {
	if (typeof key === 'string') {
		return isObject(value) && Object.hasOwn(value, key)
			? value[key]
			: undefined;
	}
	if (typeof key !== 'number' || !Number.isInteger(key))
		throw new TypeError('Expected a text key or an integer JSONB index.');
	if (Array.isArray(value)) return value.at(key);
	if (!isObject(value) && (key === 0 || key === -1)) return value;
}

export function extractSqliteJsonb(
	source: unknown,
	selector: unknown,
	text: boolean,
): string | null {
	if (source === null || selector === null) return null;
	const value = field(document(source), selector);
	if (value === undefined || (text && value === null)) return null;
	return text && typeof value === 'string' ? value : format(value);
}

interface ParsedOperand {
	readonly text: string;
	readonly decoded: JsonbValue;
}

let lastOperand: ParsedOperand | undefined;
let previousOperand: ParsedOperand | undefined;

function comparisonOperand(operand: unknown): JsonbValue {
	if (typeof operand !== 'string')
		throw new TypeError('Expected SQLite JSONB document text.');
	if (lastOperand?.text === operand) return lastOperand.decoded;
	// Two predicates over the same row can alternate their bound documents.
	const parsed =
		previousOperand?.text === operand
			? previousOperand
			: { text: operand, decoded: document(operand) };
	previousOperand = lastOperand;
	lastOperand = parsed;
	return lastOperand.decoded;
}

export function containsSqliteJsonb(
	source: unknown,
	operand: unknown,
): 0n | 1n | null {
	if (source === null || operand === null) return null;
	const wanted = comparisonOperand(operand);
	return contains(document(source), wanted, true) ? 1n : 0n;
}

export function equalSqliteJsonb(
	source: unknown,
	operand: unknown,
): 0n | 1n | null {
	if (source === null || operand === null) return null;
	const wanted = comparisonOperand(operand);
	return equal(document(source), wanted) ? 1n : 0n;
}

export function normalizeSqliteJsonb(value: unknown): string | null {
	return value === null ? null : format(document(value));
}
