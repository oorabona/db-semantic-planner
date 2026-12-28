import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import type { ColumnIR, CompiledQuery, TableIR } from '@dbsp/types';
import { convertDeclaredNumericReadValue } from '@dbsp/types/internal';
import { foldSqliteIdentifier } from './names.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';
import { encodeSqliteValue } from './values/encode.js';
import { decodeSqliteJson, isWellFormedText } from './values/json.js';

function readValue(
	table: string,
	column: ColumnIR,
	type: SqliteColumnType,
	outputKey: string,
	js: ColumnIR['js'],
	value: SQLOutputValue,
): unknown {
	if (value === null) return null;
	const context = { table, column: column.name, outputKey };
	const fail = (cause?: unknown): never => {
		throw new TypeError(
			`Invalid SQLite ${type.kind} storage for "${table}.${column.name}".`,
			{ cause },
		);
	};
	switch (type.kind) {
		case 'integer':
			if (typeof value !== 'bigint') return fail();
			if (type.bits === 64) {
				return convertDeclaredNumericReadValue(
					String(value),
					{ js: js ?? 'bigint' },
					context,
				);
			}
			if (
				value < (type.bits === 16 ? -32768n : -2147483648n) ||
				value > (type.bits === 16 ? 32767n : 2147483647n)
			)
				return fail();
			return Number(value);
		case 'boolean':
			if (value !== 0n && value !== 1n) return fail();
			return value === 1n;
		case 'float':
			if (typeof value !== 'number' || !Number.isFinite(value)) return fail();
			return value;
		case 'bytes':
			if (!(value instanceof Uint8Array)) return fail();
			return Buffer.from(value);
	}
	if (typeof value !== 'string' || !isWellFormedText(value)) return fail();
	try {
		switch (type.kind) {
			case 'json':
			case 'jsonb':
				return decodeSqliteJson(value, type.kind === 'jsonb');
			case 'list': {
				const data: unknown = JSON.parse(value);
				if (!Array.isArray(data) || encodeSqliteValue(column, data) !== value)
					return fail();
				if (type.element.kind === 'integer' && type.element.bits === 64) {
					return data.map((item) => (item === null ? null : BigInt(item)));
				}
				return data;
			}
			default:
				if (encodeSqliteValue(column, value) !== value) return fail();
		}
	} catch (error) {
		return fail(error);
	}
	switch (type.kind) {
		case 'decimal':
			return convertDeclaredNumericReadValue(
				value,
				{ js: js ?? 'string', readFamily: 'decimal' },
				context,
			);
		case 'date':
			return new Date(`${value}T00:00:00`);
		case 'timestamp':
		case 'timestamptz':
			return new Date(value);
		case 'time':
			return value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
		default:
			return value;
	}
}

export function readSqliteRows<T>(
	statement: StatementSync,
	query: CompiledQuery<T>,
	table: TableIR,
	rows: readonly unknown[],
): T[] {
	const tableIdentity = foldSqliteIdentifier(table.name);
	const columns = new Map(
		table.columns.map((column) => [foldSqliteIdentifier(column.name), column]),
	);
	const outputs = statement.columns().map((origin) => {
		const column =
			origin.database === 'main' &&
			origin.table !== null &&
			foldSqliteIdentifier(origin.table) === tableIdentity &&
			origin.column !== null
				? columns.get(foldSqliteIdentifier(origin.column))
				: undefined;
		if (!column)
			throw new Error(
				`SQLite did not identify a declared origin for "${origin.name}".`,
			);
		const outputKey =
			query.outputKeyMap?.get(origin.name) ??
			(origin.name === origin.column ? column.name : origin.name);
		return {
			column,
			type: classifySqliteColumn(column),
			outputKey,
			js: column.js,
		};
	});
	return rows.map((row) => {
		if (!Array.isArray(row) || row.length !== outputs.length)
			throw new Error('SQLite returned an unexpected positional row.');
		return Object.fromEntries(
			outputs.map(({ column, type, outputKey, js }, index) => [
				outputKey,
				readValue(table.name, column, type, outputKey, js, row[index]),
			]),
		) as T;
	});
}
