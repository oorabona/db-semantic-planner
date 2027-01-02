import {
	batchValuesElementType,
	binaryExpr,
	type CompilerDialect,
	funcCall,
	integerNode,
	queryLocal,
	selectStmt,
	sqlColumnRef,
	sqlResTarget,
	typeCast,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError, isSqlRaw } from '@dbsp/core';
import type { BatchValuesJoinPayload, ColumnIR } from '@dbsp/types';
import { isIssuedValue } from '@dbsp/types/internal';
import {
	exactDecimalOperand,
	fixedDecimalEqualityOperand,
} from './decimal-read.js';
import {
	foldSqliteIdentifier,
	requireSqliteNestedOutputName,
} from './names.js';
import { unsupportedCollation } from './schema/feature-admission.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';
import {
	encodeSqliteOperand,
	encodeSqliteValue,
	type SqliteValue,
} from './values/encode.js';

type SqlNode = Parameters<CompilerDialect['render']>[0];
type BatchField = {
	readonly column: ColumnIR;
	readonly type: SqliteColumnType;
};

function batchField(
	name: string,
	dbType: string,
	nullable: boolean,
): BatchField {
	const column: ColumnIR = {
		name,
		type: 'string',
		originalDbType: dbType,
		nullable,
	};
	const type = classifySqliteColumn(column);
	if (type.kind === 'list') {
		throw new InvalidOperationError(
			'batchValues',
			`Column "${name}" needs a scalar source type. Use jsonb for a document containing an array.`,
		);
	}
	return { column, type };
}

const ordinal = batchField('ord', 'bigint', false);

function batchRowCount(batch: BatchValuesJoinPayload): number {
	return batch.data.reduce((max, column) => Math.max(max, column.length), 0);
}

export function sqliteBatchFields(
	batch: BatchValuesJoinPayload,
): readonly BatchField[] {
	const names = new Set<string>();
	const rows = batchRowCount(batch);
	const fields = batch.columns.map((name, index) => {
		const declaration = batch.types[index];
		if (!declaration)
			throw new InvalidOperationError(
				'batchValues',
				`Column "${name}" needs a declared source type.`,
			);
		const values = batch.data[index];
		const nullable =
			values?.length !== rows ||
			values.some((value) => value === undefined || value === null);
		const field = batchField(
			name,
			batchValuesElementType(declaration),
			nullable,
		);
		const folded = foldSqliteIdentifier(name);
		if (names.has(folded) || (batch.ordinality && folded === 'ord')) {
			throw new InvalidOperationError(
				'batchValues',
				`Column "${name}" collides with another output of "${batch.alias}". Use distinct column names.`,
			);
		}
		names.add(folded);
		return field;
	});
	return batch.ordinality ? [...fields, ordinal] : fields;
}

function encodeRangeCell(
	{ column, type }: BatchField,
	input: unknown,
): SqliteValue {
	if (isIssuedValue(input) || isSqlRaw(input)) {
		throw new InvalidOperationError(
			'batchValues',
			`Column "${column.name}" needs plain values. Evaluate expressions before building the batch.`,
		);
	}
	const value = input ?? null;
	if (
		type.kind === 'text' &&
		type.maxLength !== undefined &&
		typeof value === 'string'
	) {
		// A cast to varchar(n) truncates characters. An assignment can only drop excess spaces.
		const text = encodeSqliteOperand(column, value) as string;
		let end = 0;
		let length = 0;
		for (const character of text) {
			if (length === type.maxLength) return text.slice(0, end);
			length += 1;
			end += character.length;
		}
		return text;
	}
	return encodeSqliteValue(column, value, type);
}

function transportCell(value: SqliteValue): string | number | null {
	if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
	return typeof value === 'bigint' ? String(value) : value;
}

export function sqliteJsonBatchSelect(
	fields: readonly BatchField[],
	rows: readonly (readonly SqliteValue[])[],
	parameter: number,
	ordinalColumn?: string,
	firstOrdinal: 0 | 1 = 1,
): { statement: SqlNode; params: readonly unknown[] } {
	const input = queryLocal('__dbsp_batch_rows');
	const row = sqlColumnRef(queryLocal('value'), input);
	const targets = fields.map(({ column, type }, index) => {
		requireSqliteNestedOutputName(column.name);
		const cell = binaryExpr('->>', row, integerNode(index));
		const value =
			type.kind === 'integer' || type.kind === 'boolean'
				? typeCast(cell, 'INTEGER')
				: type.kind === 'float'
					? typeCast(cell, 'REAL')
					: type.kind === 'bytes' || type.kind === 'vector'
						? funcCall('unhex', [cell])
						: cell;
		return sqlResTarget(value, queryLocal(column.name));
	});
	if (ordinalColumn !== undefined) {
		const key = sqlColumnRef(queryLocal('key'), input);
		targets.push(
			sqlResTarget(
				firstOrdinal === 0 ? key : binaryExpr('+', key, integerNode(1)),
				queryLocal(ordinalColumn),
			),
		);
	}
	const subquery = selectStmt({
		targetList: targets,
		from: [
			{
				RangeFunction: {
					functions: [
						funcCall(
							['temp', 'json_each'],
							[{ ParamRef: { number: parameter } }],
						),
					],
					alias: { aliasname: input },
				},
			},
		],
	});
	return {
		statement: subquery,
		params: [JSON.stringify(rows.map((cells) => cells.map(transportCell)))],
	};
}

/** `indexColumn` numbers the rows from zero, after the columns of the batch. */
export function compileSqliteBatchSelect(
	batch: BatchValuesJoinPayload,
	parameter: number,
	indexColumn?: string,
) {
	const fields = sqliteBatchFields(batch);
	const valueFields = fields.slice(0, batch.columns.length);
	if (indexColumn !== undefined) {
		requireSqliteNestedOutputName(indexColumn);
		const folded = foldSqliteIdentifier(indexColumn);
		if (
			fields.some(({ column }) => foldSqliteIdentifier(column.name) === folded)
		)
			throw new InvalidOperationError(
				'batchValues',
				`Index column "${indexColumn}" collides with another output of "${batch.alias}". Use distinct column names.`,
			);
	}
	const length = batchRowCount(batch);
	const rows = Array.from({ length }, (_, row) =>
		valueFields.map((field, column) =>
			encodeRangeCell(field, batch.data[column]?.[row]),
		),
	);
	return {
		...sqliteJsonBatchSelect(
			valueFields,
			rows,
			parameter,
			indexColumn ?? (batch.ordinality ? 'ord' : undefined),
			indexColumn === undefined ? 1 : 0,
		),
		fields:
			indexColumn === undefined
				? fields
				: [...fields, batchField(indexColumn, 'bigint', false)],
	};
}

function asBatchRange(
	selection: ReturnType<typeof sqliteJsonBatchSelect>,
	alias: string,
): { rangeFunction: SqlNode; params: readonly unknown[] } {
	return {
		rangeFunction: {
			RangeSubselect: {
				subquery: selection.statement,
				alias: { aliasname: queryLocal(alias) },
			},
		},
		params: selection.params,
	};
}

export const compileSqliteBatchRange: NonNullable<
	CompilerDialect['compileBatchRange']
> = (batch, alias, parameter) =>
	asBatchRange(compileSqliteBatchSelect(batch, parameter), alias);

export function compileSqliteUpdateRange(
	columns: readonly ColumnIR[],
	matches: readonly string[],
	values: readonly (readonly unknown[])[],
	alias: string,
	parameter: number,
) {
	const matchNames = new Set(matches);
	const fields = columns.map((column) => ({
		column,
		type: classifySqliteColumn(column),
	}));
	const matchPositions = new Set(
		fields.flatMap(({ column, type }, index) => {
			if (!matchNames.has(column.name)) return [];
			if (
				unsupportedCollation(column.collation) ||
				(type.kind === 'decimal' && type.scale === undefined) ||
				type.kind === 'json' ||
				type.kind === 'jsonb' ||
				type.kind === 'list' ||
				type.kind === 'vector'
			) {
				throw new InvalidOperationError(
					'batchSet',
					`Column "${column.name}" needs portable match equality. Match on a different scalar column.`,
				);
			}
			return [index];
		}),
	);
	const seen = new Map<string, number>();
	const rows = values.map((value, row) => {
		const cells = fields.map(({ column, type }, index) => {
			const input = value[index];
			if (!matchPositions.has(index))
				return encodeSqliteValue(column, input, type);
			if (type.kind === 'decimal' && type.scale !== undefined) {
				const decimal = exactDecimalOperand(input ?? null);
				return decimal === null
					? null
					: fixedDecimalEqualityOperand(decimal, type.scale);
			}
			return encodeSqliteOperand(column, input);
		});
		const key = JSON.stringify(
			cells.filter((_, index) => matchPositions.has(index)).map(transportCell),
		);
		const previous = seen.get(key);
		if (previous !== undefined) {
			throw new InvalidOperationError(
				'batchSet',
				`Rows ${previous} and ${row} have the same match key (${matches.join(', ')}). Supply one row per key.`,
			);
		}
		seen.set(key, row);
		return cells;
	});
	return asBatchRange(sqliteJsonBatchSelect(fields, rows, parameter), alias);
}
