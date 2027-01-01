import type { ColumnIR, TableIR } from '@dbsp/types';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from '../values/column-type.js';
import { encodeDecimal, sameDecimalValue } from '../values/decimal.js';
import { canonicalKeyDefault, renderDefault } from './defaults.js';
import { primaryColumns } from './introspect.js';
import {
	keyDefaultLiteral,
	quoteText,
	signedDefaultExpression,
	sqliteName,
} from './sql.js';

export function withoutImpliedColumnUnique(
	column: ColumnIR,
	primary: readonly string[],
): ColumnIR {
	const [key] = primary;
	if (
		!column.unique ||
		primary.length !== 1 ||
		key === undefined ||
		sqliteName(key) !== sqliteName(column.name)
	)
		return column;
	const { unique: _unique, uniqueConstraintName: _name, ...rest } = column;
	return rest;
}

export function keyColumns(table: TableIR): ReadonlySet<string> {
	return new Set(
		[
			...primaryColumns(table),
			...table.columns.filter(({ unique }) => unique).map(({ name }) => name),
			...(table.uniqueConstraints ?? []).flatMap(({ columns }) => columns),
			...table.indexes
				.filter(({ unique }) => unique)
				.flatMap(({ columns }) => columns),
			...table.foreignKeys.flatMap(({ columns }) => columns),
		].map(sqliteName),
	);
}

export function keyColumnProblem(
	column: ColumnIR,
	observedSql?: string | null,
): string | undefined {
	const type = classifySqliteColumn(column);
	if (type.kind === 'json' || type.kind === 'jsonb')
		return 'A JSON or JSONB column does not have portable key equality. Use a scalar column as the key.';
	if (type.kind === 'vector')
		return 'A vector column does not have typed key equality. Use a scalar column as the key.';
	if (type.kind === 'decimal' && type.scale === undefined)
		return 'A decimal key needs a declared scale. Declare a scale such as numeric(12,2).';
	const reason =
		type.kind === 'decimal'
			? 'A decimal key SQL default must be canonical fixed-scale text. Use a decimal value as the default.'
			: 'A key SQL default must use the same storage representation as a bound value. Use a typed default or a canonical literal.';
	return defaultEncodingProblem(column, type, reason, observedSql);
}

export function decimalDefaultProblem(
	column: ColumnIR,
	type: Extract<SqliteColumnType, { kind: 'decimal' }>,
): string | undefined {
	return defaultEncodingProblem(
		column,
		type,
		'A decimal SQL default must use canonical decimal text. Use a decimal value as the default.',
	);
}

function defaultEncodingProblem(
	column: ColumnIR,
	type: SqliteColumnType,
	reason: string,
	observedSql?: string | null,
): string | undefined {
	try {
		const sql =
			observedSql === undefined && column.default !== undefined
				? renderDefault(column)
				: observedSql;
		if (
			sql === undefined ||
			sql === null ||
			canonicalKeyDefault(column, sql) !== undefined
		)
			return;
		if (type.kind === 'decimal' && observedSql === undefined) {
			const literal = keyDefaultLiteral(sql) ?? signedDefaultExpression(sql);
			const exact = encodeDecimal(literal, undefined, undefined);
			const scaled = encodeDecimal(literal, undefined, type.scale);
			if (
				exact !== undefined &&
				scaled !== undefined &&
				!sameDecimalValue(exact, scaled)
			)
				return `${reason} Applying the declared scale would round the value.`;
			const canonical = encodeDecimal(literal, type.precision, type.scale);
			if (canonical !== undefined)
				return `${reason} Write ${quoteText(canonical)} to keep the value.`;
		}
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return reason;
}

export function changesDecimalDeclaration(
	source: SqliteColumnType,
	target: SqliteColumnType,
): boolean {
	return (
		source.kind === 'decimal' &&
		target.kind === 'decimal' &&
		(source.scale !== target.scale || source.precision !== target.precision)
	);
}

export function sameKeyEncoding(
	source: SqliteColumnType,
	target: SqliteColumnType,
): boolean {
	if (source.kind === 'enum' && target.kind === 'enum')
		return source.definition.name === target.definition.name;
	if (source.kind === 'decimal' && target.kind === 'decimal')
		return source.scale === target.scale;
	if (source.kind === 'list' && target.kind === 'list') {
		const left = source.element;
		const right = target.element;
		if (left.kind === 'integer' && right.kind === 'integer')
			return (left.bits === 64) === (right.bits === 64);
		return left.kind === right.kind;
	}
	return source.kind === target.kind;
}
