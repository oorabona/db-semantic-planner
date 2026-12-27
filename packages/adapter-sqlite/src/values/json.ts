import { isPostgresDecimal } from './decimal.js';

const unpairedSurrogate = /[\uD800-\uDFFF]/u;

export function isWellFormedText(value: string): boolean {
	return !value.includes('\0') && !unpairedSurrogate.test(value);
}

function isValidJsonb(input: string): boolean {
	// Syntax has already been checked. Match strings as complete tokens so a
	// number inside a key or string value is never treated as a numeric token.
	const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi;
	for (const [token] of input.matchAll(tokens)) {
		if (!token) continue;
		if (token.startsWith('"')) {
			if (!isWellFormedText(JSON.parse(token))) return false;
		} else if (!isPostgresDecimal(token)) {
			return false;
		}
	}
	return true;
}

type JsonData =
	| null
	| boolean
	| number
	| string
	| JsonData[]
	| { [key: string]: JsonData };

function snapshotJson(value: unknown, ancestors: Set<object>): JsonData {
	if (value === null || typeof value === 'boolean' || typeof value === 'string')
		return value;
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value !== 'object' || value === null || ancestors.has(value)) {
		throw new TypeError('Expected JSON data');
	}
	const serializer = Object.getOwnPropertyDescriptor(value, 'toJSON');
	if (
		serializer &&
		(!('value' in serializer) || typeof serializer.value === 'function')
	) {
		throw new TypeError('Expected JSON data without a custom serializer');
	}
	ancestors.add(value);
	let result: JsonData;
	const prototype: unknown = Object.getPrototypeOf(value);
	if (Array.isArray(value)) {
		if (prototype !== Array.prototype)
			throw new TypeError('Expected a plain JSON array');
		const items: JsonData[] = [];
		for (let index = 0; index < value.length; index += 1) {
			const item = Object.getOwnPropertyDescriptor(value, index);
			if (!item || !('value' in item))
				throw new TypeError('Expected a dense JSON array');
			items.push(snapshotJson(item.value, ancestors));
		}
		result = items;
	} else {
		if (prototype !== Object.prototype && prototype !== null)
			throw new TypeError('Expected a plain JSON object');
		const fields: Record<string, JsonData> = Object.create(null);
		for (const key of Object.keys(value)) {
			const property = Object.getOwnPropertyDescriptor(value, key);
			if (!property || !('value' in property))
				throw new TypeError('Expected a JSON data property');
			fields[key] = snapshotJson(property.value, ancestors);
		}
		result = fields;
	}
	ancestors.delete(value);
	return result;
}

export function encodeJson(
	value: unknown,
	binary: boolean,
): string | undefined {
	try {
		if (typeof value !== 'string') {
			const text = JSON.stringify(snapshotJson(value, new Set()));
			return !binary || isValidJsonb(text) ? text : undefined;
		}
		if (!isWellFormedText(value)) return;
		JSON.parse(value);
		return !binary || isValidJsonb(value) ? value : undefined;
	} catch {
		return;
	}
}
