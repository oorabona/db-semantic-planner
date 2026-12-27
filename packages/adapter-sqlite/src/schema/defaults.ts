import type { ColumnIR } from '@dbsp/types';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from '../values/column-type.js';
import { encodeSqliteValue } from '../values/encode.js';
import { expressionSql, portableDefault, quoteText } from './sql.js';

const UTC_NOW = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";
const LOCAL_NOW = "strftime('%Y-%m-%dT%H:%M:%f000','now','localtime')";
const UUID_V4 =
	"lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) || '-' || substr('89ab', 1+(random()&3), 1) || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6)))";

export function readDefault(
	sql: string,
	type: SqliteColumnType,
): string | { sql: string } {
	if (
		(sql === UTC_NOW && type.kind === 'timestamptz') ||
		(sql === LOCAL_NOW && type.kind === 'timestamp')
	)
		return 'now()';
	if (sql === UUID_V4 && type.kind === 'uuid') return 'gen_random_uuid()';
	return { sql };
}

export function renderDefault(column: ColumnIR): string {
	const value = column.default;
	const explicitSql =
		typeof value === 'object' && value !== null && 'sql' in value;
	if (explicitSql || (typeof value === 'string' && value.endsWith('()'))) {
		const sql = explicitSql ? value.sql : value;
		if (typeof sql !== 'string')
			throw new Error('Expected a SQL expression for the default');
		const normalized = portableDefault(sql);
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
	return String(encoded);
}
