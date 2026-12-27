import type { ColumnIR } from '@dbsp/types';
import { classifySqliteColumn, type SqliteColumnType } from './column-type.js';
import { encodeDecimal } from './decimal.js';
import { encodeJson, isWellFormedText } from './json.js';
import { encodeTemporal } from './temporal.js';

export type SqliteValue = null | bigint | number | string | Uint8Array;

function encodeInteger(value: unknown, bits: 16 | 32 | 64): bigint | undefined {
	let integer: bigint;
	if (typeof value === 'bigint') {
		integer = value;
	} else if (typeof value === 'number' && Number.isSafeInteger(value)) {
		integer = BigInt(value);
	} else if (typeof value === 'string') {
		const match = /^([+-]?)0*(\d{1,19})$/.exec(value);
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
		case 'uuid':
			return encodeUuid(value);
		case 'boolean':
			if (typeof value === 'boolean') return value ? 1n : 0n;
			return;
		case 'float':
			if (typeof value === 'number' && Number.isFinite(value)) return value;
			return;
		case 'bytes':
			if (ArrayBuffer.isView(value)) {
				return Uint8Array.from(
					new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
				);
			}
			return;
		case 'json':
		case 'jsonb':
			return encodeJson(value, type.kind === 'jsonb');
		case 'list':
			return encodeList(type.element, value);
		case 'decimal':
			return encodeDecimal(value, type.precision, type.scale);
		case 'date':
		case 'time':
		case 'timestamp':
		case 'timestamptz':
			return encodeTemporal(type.kind, value);
	}
}

/** Encode a bound assignment or a literal default from its logical column. */
export function encodeSqliteValue(
	column: ColumnIR,
	value: unknown,
): SqliteValue {
	const type = classifySqliteColumn(column);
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
	const declaration = column.originalDbType ?? column.type;
	throw new TypeError(
		`${column.name}: expected a valid ${declaration} assignment`,
	);
}
