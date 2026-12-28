import { isPostgresDecimal } from './decimal.js';

const unpairedSurrogate = /[\uD800-\uDFFF]/u;

export function isWellFormedText(value: string): boolean {
	return !value.includes('\0') && !unpairedSurrogate.test(value);
}

export function isValidJsonb(input: string): boolean {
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

const objectConstructorSource = Function.prototype.toString.call(Object);

function isPlainObjectPrototype(prototype: object | null): boolean {
	if (prototype === null || prototype === Object.prototype) return true;
	if (Object.getPrototypeOf(prototype) !== null) return false;
	const prototypeConstructor: unknown = Object.getOwnPropertyDescriptor(
		prototype,
		'constructor',
	)?.value;
	return (
		typeof prototypeConstructor === 'function' &&
		Function.prototype.toString.call(prototypeConstructor) ===
			objectConstructorSource
	);
}

function hasCustomSerializer(value: object): boolean {
	for (
		let source: object | null = value;
		source !== null;
		source = Object.getPrototypeOf(source)
	) {
		const property = Object.getOwnPropertyDescriptor(source, 'toJSON');
		if (property)
			return !('value' in property) || typeof property.value === 'function';
	}
	return false;
}

function snapshotJson(
	value: unknown,
	binary: boolean,
	ancestors: Set<object>,
): JsonData {
	if (value === null || typeof value === 'boolean') return value;
	if (typeof value === 'string') {
		if (binary && !isWellFormedText(value))
			throw new TypeError('Expected JSONB text');
		return value;
	}
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value !== 'object' || value === null || ancestors.has(value)) {
		throw new TypeError('Expected JSON data');
	}
	if (hasCustomSerializer(value)) {
		throw new TypeError('Expected JSON data without a custom serializer');
	}
	ancestors.add(value);
	let result: JsonData;
	if (Array.isArray(value)) {
		const items: JsonData[] = [];
		for (let index = 0; index < value.length; index += 1) {
			const item = Object.getOwnPropertyDescriptor(value, index);
			if (!item || !('value' in item))
				throw new TypeError('Expected a dense JSON array');
			items.push(snapshotJson(item.value, binary, ancestors));
		}
		result = items;
	} else {
		if (!isPlainObjectPrototype(Object.getPrototypeOf(value)))
			throw new TypeError('Expected a plain JSON object');
		const fields: Record<string, JsonData> = Object.create(null);
		for (const key of Object.keys(value)) {
			const property = Object.getOwnPropertyDescriptor(value, key);
			if (!property || !('value' in property))
				throw new TypeError('Expected a JSON data property');
			if (binary && !isWellFormedText(key))
				throw new TypeError('Expected a valid JSONB key');
			fields[key] = snapshotJson(property.value, binary, ancestors);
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
			return JSON.stringify(snapshotJson(value, binary, new Set()));
		}
		if (!isWellFormedText(value)) return;
		JSON.parse(value);
		return !binary || isValidJsonb(value) ? value : undefined;
	} catch {
		return;
	}
}

export function decodeSqliteJson(text: string, binary: boolean): unknown {
	if (!binary) return JSON.parse(text);
	const value: unknown = JSON.parse(
		text,
		(_key, parsed: unknown, context?: { source: string }) =>
			Object.is(parsed, -0) &&
			context &&
			/^-0(?:\.0+)?(?:e[+-]?\d+)?$/i.test(context.source)
				? 0
				: parsed,
	);
	if (!isValidJsonb(text)) throw new TypeError('Expected JSONB document text');
	return value;
}
