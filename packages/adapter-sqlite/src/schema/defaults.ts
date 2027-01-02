import type { ColumnIR } from '@dbsp/types';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from '../values/column-type.js';
import { encodeInteger, encodeSqliteValue } from '../values/encode.js';
import { decodeSqliteVector } from '../values/vector.js';
import {
	exactRealDefault,
	readExactRealDefault,
	shortExactRealLiteral,
} from './real-default.js';
import {
	defaultExpression,
	expressionSql,
	keyDefaultLiteral,
	portableDefault,
	quoteText,
	signedDefaultExpression,
} from './sql.js';

const UTC_NOW = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
const LOCAL_NOW = "strftime('%Y-%m-%dT%H:%M:%f000','now','localtime')";
const UUID_V4 =
	"lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) || '-' || substr('89ab', 1+(random()&3), 1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6)))";

function vectorBlobDefault(literal: unknown, dimensions: number) {
	if (
		literal instanceof Uint8Array &&
		decodeSqliteVector(literal, dimensions) !== undefined
	)
		return `X'${Buffer.from(literal).toString('hex')}'`;
}

export function readDefault(
	sql: string,
	type: SqliteColumnType,
): string | number | { sql: string } {
	if (
		(sql === UTC_NOW && type.kind === 'timestamptz') ||
		(sql === LOCAL_NOW && type.kind === 'timestamp')
	)
		return 'now()';
	if (sql === UUID_V4 && type.kind === 'uuid') return 'gen_random_uuid()';
	if (type.kind === 'float') {
		const value = readExactRealDefault(sql);
		if (value !== undefined) return value;
	}
	if (type.kind === 'vector') {
		const literal = keyDefaultLiteral(sql);
		if (literal === null) return { sql: 'NULL' };
		return { sql: vectorBlobDefault(literal, type.dimensions) ?? sql };
	}
	return { sql };
}

export function renderDefault(
	column: ColumnIR,
	nullable = column.nullable,
): string {
	const value = column.default;
	const explicitSql =
		typeof value === 'object' && value !== null && 'sql' in value;
	const type = classifySqliteColumn(column);
	if (type.kind === 'vector') {
		const literal =
			explicitSql && typeof value.sql === 'string'
				? keyDefaultLiteral(value.sql)
				: value;
		if (literal === null && nullable) return 'NULL';
		const blob = explicitSql
			? vectorBlobDefault(literal, type.dimensions)
			: undefined;
		if (blob !== undefined) return blob;
		if (literal === null || explicitSql)
			throw new TypeError(
				'Use a fixed vector default, or NULL for a nullable vector column.',
			);
	}
	if (type.kind === 'enum') {
		const label =
			explicitSql && typeof value.sql === 'string'
				? keyDefaultLiteral(value.sql)
				: value;
		if (label === undefined)
			throw new TypeError('Use a label of the enum as its default');
		const encoded = encodeSqliteValue(column, label);
		if (encoded === null && nullable) return 'NULL';
		if (encoded === null)
			throw new TypeError(
				'NULL default requires a nullable SQLite enum column',
			);
		if (typeof encoded !== 'string')
			throw new TypeError('Expected a SQLite enum label as default');
		return quoteText(encoded);
	}
	if (explicitSql && typeof value.sql === 'string' && hasTextValue(type)) {
		const literal = keyDefaultLiteral(value.sql);
		if (literal !== undefined && literal !== null) {
			const encoded = encodeSqliteValue(column, literal);
			if (typeof encoded === 'string' && encoded !== literal)
				return quoteText(encoded);
		}
	}
	if (explicitSql || (typeof value === 'string' && value.endsWith('()'))) {
		const sql = explicitSql ? value.sql : value;
		if (typeof sql !== 'string')
			throw new Error('Expected a SQL expression for the default');
		const normalized = portableDefault(defaultExpression(sql));
		if (normalized === 'now()' || normalized === 'current_timestamp') {
			const { kind } = classifySqliteColumn(column);
			if (kind === 'timestamptz') return `(${UTC_NOW})`;
			if (kind === 'timestamp') return `(${LOCAL_NOW})`;
			if (normalized === 'current_timestamp' && explicitSql)
				return `(${expressionSql(sql)})`;
			throw new Error(
				'Clock default requires timestamp or timestamptz. Supply the value from the application or write a SQLite expression',
			);
		}
		if (normalized === 'gen_random_uuid()') {
			if (classifySqliteColumn(column).kind === 'uuid') return `(${UUID_V4})`;
			throw new Error(
				'UUID default requires a UUID column. Supply the value from the application or write a SQLite expression',
			);
		}
		if (explicitSql) return `(${expressionSql(sql)})`;
		throw new Error(
			'Unsupported default function. Supply the value from the application or write a SQLite expression',
		);
	}
	if (typeof value === 'object' && value !== null && 'sequence' in value) {
		throw new Error('SQLite does not support sequence defaults');
	}
	const encoded = encodeSqliteValue(column, value);
	if (encoded === null) return 'NULL';
	if (typeof encoded === 'string') return quoteText(encoded);
	if (encoded instanceof Uint8Array)
		return `X'${Buffer.from(encoded).toString('hex')}'`;
	if (typeof encoded === 'number' && !Number.isSafeInteger(encoded))
		return (
			shortExactRealLiteral(String(encoded)) ?? `(${exactRealDefault(encoded)})`
		);
	return String(encoded);
}

/** Dates, times, timestamps and UUIDs: one value has several spellings in text. */
function hasTextValue({ kind }: SqliteColumnType): boolean {
	return (
		kind === 'date' ||
		kind === 'time' ||
		kind === 'timestamp' ||
		kind === 'timestamptz' ||
		kind === 'uuid'
	);
}

/** The default that a table can hold: a literal as it was written, or what the DDL writes. */
export function storedDefault(column: ColumnIR): string {
	const value = column.default;
	return typeof value === 'object' &&
		value !== null &&
		'sql' in value &&
		typeof value.sql === 'string' &&
		hasTextValue(classifySqliteColumn(column)) &&
		keyDefaultLiteral(value.sql) !== undefined
		? value.sql
		: renderDefault(column);
}

/** Whether the SQL default of the column can store a text that a typed write does not. */
export function hasUnprovenDefault(column: ColumnIR): boolean {
	const value = column.default;
	if (typeof value !== 'object' || value === null || !('sql' in value))
		return false;
	if (!hasTextValue(classifySqliteColumn(column))) return false;
	try {
		return canonicalKeyDefault(column, storedDefault(column)) === undefined;
	} catch {
		return true;
	}
}

/** Prove the stored default without running the authored SQL. */
export function canonicalKeyDefault(
	column: ColumnIR,
	sql: string,
): string | undefined {
	const type = classifySqliteColumn(column);
	const expression = defaultExpression(sql);
	const known = readDefault(expression, type);
	if (typeof known === 'string') return expression;
	if (typeof known === 'number')
		return shortExactRealLiteral(String(known)) ?? exactRealDefault(known);
	const literal = keyDefaultLiteral(sql);
	if (literal === null) return 'NULL';
	switch (type.kind) {
		case 'integer': {
			const encoded =
				typeof literal === 'bigint'
					? encodeInteger(literal, type.bits)
					: undefined;
			return encoded === undefined ? undefined : String(encoded);
		}
		case 'boolean':
			if (literal === false || literal === 0n || literal === '0') return '0';
			if (literal === true || literal === 1n || literal === '1') return '1';
			return;
		case 'float':
			if (typeof literal === 'bigint' && Number.isSafeInteger(Number(literal)))
				return String(literal);
			return shortExactRealLiteral(signedDefaultExpression(sql));
		case 'bytes':
			if (literal instanceof Uint8Array)
				return `X'${Buffer.from(literal).toString('hex')}'`;
			return;
		case 'json':
		case 'jsonb':
			return;
		default:
			if (typeof literal !== 'string') return;
			try {
				const value: unknown =
					type.kind === 'list' ? JSON.parse(literal) : literal;
				if (encodeSqliteValue(column, value) === literal)
					return quoteText(literal);
			} catch {
				return;
			}
	}
}
