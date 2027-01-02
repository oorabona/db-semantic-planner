import { types } from 'node:util';
import type { ColumnIR } from '@dbsp/types';
import { classifySqliteColumn, type SqliteColumnType } from './column-type.js';
import { encodeDecimal } from './decimal.js';
import { encodeJson, isWellFormedText } from './json.js';
import { encodeTemporal } from './temporal.js';
import { encodeSqliteVector } from './vector.js';

export type SqliteValue = null | bigint | number | string | Uint8Array;

export function encodeInteger(
	value: unknown,
	bits: 16 | 32 | 64,
): bigint | undefined {
	let integer: bigint;
	if (typeof value === 'bigint') {
		integer = value;
	} else if (typeof value === 'number' && Number.isSafeInteger(value)) {
		integer = BigInt(value);
	} else if (typeof value === 'string') {
		const match = /^[\t-\r ]*([+-]?)0*(\d{1,19})[\t-\r ]*$/.exec(value);
		if (!match) return;
		const [, sign = '', digits = ''] = match;
		integer = BigInt(sign + digits);
	} else {
		return;
	}
	const limit = 1n << BigInt(bits - 1);
	if (integer >= -limit && integer < limit) return integer;
}

function encodeText(
	value: unknown,
	maxLength: number | undefined,
): string | undefined {
	if (typeof value !== 'string' || !isWellFormedText(value)) return;
	if (maxLength === undefined || value.length <= maxLength) return value;
	let end = 0;
	let length = 0;
	for (const character of value) {
		if (length === maxLength) {
			if (/^ *$/.test(value.slice(end))) return value.slice(0, end);
			return;
		}
		length += 1;
		end += character.length;
	}
	return value;
}

function encodeUuid(value: unknown): string | undefined {
	if (
		typeof value === 'string' &&
		/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value)
	) {
		return value.toLowerCase();
	}
}

const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);

function snapshotBytes(value: unknown): Uint8Array | undefined {
	if (!ArrayBuffer.isView(value)) return;
	try {
		const isDataView = types.isDataView(value);
		// Native accessors report zero for an out-of-bounds typed array. The
		// iterator validates its bounds without reading or copying elements.
		if (!isDataView) Uint8Array.prototype.values.call(value);
		const prototype = isDataView ? DataView.prototype : typedArrayPrototype;
		const buffer: ArrayBufferLike = Reflect.get(prototype, 'buffer', value);
		const offset: number = Reflect.get(prototype, 'byteOffset', value);
		const length: number = Reflect.get(prototype, 'byteLength', value);
		return Uint8Array.from(new Uint8Array(buffer, offset, length));
	} catch {
		return;
	}
}

function encodeList(
	element: Extract<SqliteColumnType, { kind: 'list' }>['element'],
	value: unknown,
): string | undefined {
	if (!Array.isArray(value)) return;
	const items: (string | number | null)[] = [];
	for (let index = 0; index < value.length; index += 1) {
		const property = Object.getOwnPropertyDescriptor(value, index);
		if (!property || !('value' in property)) return;
		const item: unknown = property.value;
		if (item === null) {
			items.push(null);
		} else if (element.kind === 'integer') {
			const encoded = encodeInteger(item, element.bits);
			if (encoded === undefined) return;
			items.push(element.bits === 64 ? String(encoded) : Number(encoded));
		} else {
			const encoded =
				element.kind === 'text'
					? encodeText(item, undefined)
					: encodeUuid(item);
			if (encoded === undefined) return;
			items.push(encoded);
		}
	}
	return JSON.stringify(items);
}

function encodeNonNull(
	type: SqliteColumnType,
	value: unknown,
): Exclude<SqliteValue, null> | undefined {
	switch (type.kind) {
		case 'integer':
			return encodeInteger(value, type.bits);
		case 'text':
			return encodeText(value, type.maxLength);
		case 'enum':
			return typeof value === 'string' && type.definition.values.includes(value)
				? value
				: undefined;
		case 'uuid':
			return encodeUuid(value);
		case 'boolean':
			if (typeof value === 'boolean') return value ? 1n : 0n;
			return;
		case 'float':
			if (typeof value === 'number' && Number.isFinite(value))
				return value === 0 ? 0 : value;
			return;
		case 'bytes':
			return snapshotBytes(value);
		case 'json':
		case 'jsonb':
			return encodeJson(value, type.kind === 'jsonb');
		case 'list':
			return encodeList(type.element, value);
		case 'vector':
			return encodeSqliteVector(value, type.dimensions);
		case 'decimal':
			return encodeDecimal(value, type.precision, type.scale);
		case 'date':
		case 'time':
		case 'timestamp':
		case 'timestamptz':
			return encodeTemporal(type.kind, value);
	}
}

const assignmentShapes = {
	integer: 'a safe integer, bigint or decimal integer text within range',
	text: 'well-formed text without NUL and within the declared length',
	enum: 'a label declared by the enum',
	uuid: 'canonical hyphenated UUID text',
	boolean: 'a JavaScript boolean',
	float: 'a finite JavaScript number',
	bytes: 'a valid ArrayBuffer view',
	json: 'valid JSON document text or plain JSON data',
	jsonb: 'valid JSONB document text or plain JSON data',
	list: 'a dense array of declared elements or null elements',
	vector:
		'a dense numeric array of the declared dimension with finite float32 values',
	decimal: 'finite decimal text, bigint or a finite number within range',
	date: 'a valid Date or YYYY-MM-DD text',
	time: 'valid ISO clock text with up to six fractional digits',
	timestamp:
		'a valid Date, YYYY-MM-DD or ISO timestamp text with up to six fractional digits',
	timestamptz:
		'a valid Date or a full ISO timestamp with time and up to six fractional digits',
} satisfies Record<SqliteColumnType['kind'], string>;

/** Encode a bound assignment or a literal default from its logical column. */
export function encodeSqliteValue(
	column: ColumnIR,
	value: unknown,
	type = classifySqliteColumn(column),
): SqliteValue {
	if (value === null) {
		if (column.autoIncrement || column.identity) {
			throw new TypeError(
				`${column.name}: omit the generated column to allocate a key`,
			);
		}
		return null;
	}
	const result = encodeNonNull(type, value);
	if (result !== undefined) return result;
	const declaration =
		type.kind === 'enum'
			? type.definition.name
			: (column.originalDbType ?? column.type);
	throw new TypeError(
		`${column.name}: expected a valid ${declaration} assignment using ${assignmentShapes[type.kind]}`,
	);
}

/** A comparison preserves its operand even when assignment would truncate it. */
export function encodeSqliteOperand(
	column: ColumnIR,
	value: unknown,
): SqliteValue {
	if (value === null) return null;
	const type = classifySqliteColumn(column);
	if (type.kind !== 'text') return encodeSqliteValue(column, value);
	const text = encodeText(value, undefined);
	if (text !== undefined) return text;
	throw new TypeError(
		`${column.name}: expected well-formed SQLite comparison text without NUL`,
	);
}

const castIntegerBits = { smallint: 16, integer: 32, bigint: 64 } as const;
export type SqliteTextCast =
	| keyof typeof castIntegerBits
	| 'numeric'
	| 'boolean';

/** PostgreSQL accepts 1, 0 and any unambiguous start of these words. */
function readBooleanText(value: string): bigint | undefined {
	const text = value.replace(/^[\t-\r ]+|[\t-\r ]+$/g, '').toLowerCase();
	if (/^(?:1|t|tr|tru|true|y|ye|yes|on)$/.test(text)) return 1n;
	if (/^(?:0|f|fa|fal|fals|false|n|no|of|off)$/.test(text)) return 0n;
}

/** Read a stored text as a cast does, and stop on a text that is no value of the type. */
export function castSqliteText(value: unknown, type: unknown): SqliteValue {
	if (value === null) return null;
	const cast = type as SqliteTextCast;
	let result: SqliteValue | undefined;
	if (typeof value === 'string')
		result =
			cast === 'boolean'
				? readBooleanText(value)
				: cast === 'numeric'
					? encodeDecimal(value, undefined, undefined)
					: encodeInteger(value, castIntegerBits[cast]);
	if (result !== undefined) return result;
	throw new TypeError(
		`Cannot cast ${JSON.stringify(value)} to ${cast}: it is not a valid value of this type.`,
	);
}
