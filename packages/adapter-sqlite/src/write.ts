import {
	compileDelete,
	compileInsert,
	compileUpdate,
	compileUpsert,
	unwrapIssuedParamIntent,
	validateMutationRowCount,
} from '@dbsp/adapter-pgsql/internal';
import { InvalidOperationError, isSqlRaw, sql } from '@dbsp/core';
import { inspectMutationRows, readMutationCell } from '@dbsp/core/internal';
import {
	type ColumnIR,
	type CompiledQuery,
	type CompileOptions,
	type DeleteIntent,
	EXPRESSION_BRAND,
	type ExpressionIntent,
	type InsertIntent,
	type ModelIR,
	type TableIR,
	type UpdateIntent,
	type UpsertIntent,
} from '@dbsp/types';
import { isIssuedValue, issuedValueMark } from '@dbsp/types/internal';
import { foldSqliteIdentifier } from './names.js';
import { deferredWrite, sqliteMutationCompiler } from './query.js';
import type { SqliteReadProjection } from './read.js';
import { checkSqliteAssignment, checkSqliteExpressions } from './refusals.js';
import { renderDefault } from './schema/defaults.js';
import { decimalKeyWarning, hasUniqueKey } from './schema/introspect.js';
import { classifySqliteColumn } from './values/column-type.js';
import { encodeSqliteValue } from './values/encode.js';

type WriteIntent = InsertIntent | UpdateIntent | DeleteIntent | UpsertIntent;
type WriteOperation = WriteIntent['type'];
type WriteRow = Readonly<Record<string, unknown>>;

function writeColumn(
	table: TableIR,
	name: string,
	operation: WriteOperation,
): ColumnIR {
	const column = table.columns.find((entry) => entry.name === name);
	if (!column)
		throw new InvalidOperationError(
			operation,
			`Column ${JSON.stringify(name)} is not declared on ${JSON.stringify(table.name)}.`,
		);
	return column;
}

function encodeAssignment(column: ColumnIR, value: unknown): unknown {
	const input = unwrapIssuedParamIntent(value);
	if (input !== value || (!isIssuedValue(value) && !isSqlRaw(value)))
		return encodeSqliteValue(column, input ?? null);
	checkSqliteAssignment(value);
	if (issuedValueMark(value, EXPRESSION_BRAND) === true) {
		const { intent } = value as { readonly intent: ExpressionIntent };
		if (
			intent.kind === 'customFn' &&
			intent.name.toLowerCase() === 'now' &&
			intent.args.length === 0 &&
			!intent.distinct &&
			!intent.aggOrderBy?.length
		) {
			return sql(renderDefault({ ...column, default: 'now()' }));
		}
	}
	throw new InvalidOperationError(
		'SQLite assignment',
		"Supply a value or use fn('now') for a timestamp column.",
	);
}

function encodeRow(
	operation: Exclude<WriteOperation, 'delete'>,
	table: TableIR,
	row: WriteRow,
	columns: readonly string[],
): WriteRow {
	return Object.fromEntries(
		columns.map((name) => [
			name,
			encodeAssignment(
				writeColumn(table, name, operation),
				readMutationCell(row, name, operation),
			),
		]),
	);
}

function encodeRows(
	intent: InsertIntent | UpsertIntent,
	table: TableIR,
	options: CompileOptions | undefined,
) {
	if (intent.matchInput)
		return deferredWrite('Matching returned rows to input');
	const { columns, heterogeneous } = inspectMutationRows(intent.values, {
		operation: intent.type,
	});
	if (heterogeneous)
		throw new InvalidOperationError(
			intent.type,
			'Use the same fields in each row, or write each group of fields separately inside one transaction.',
		);
	validateMutationRowCount(intent.type, intent.values, options);
	if (!columns.length)
		return deferredWrite('An insert with no explicit assignments');
	return {
		columns,
		values: intent.values.map((row) =>
			encodeRow(intent.type, table, row, columns),
		),
	};
}

function validateConflictTarget(
	table: TableIR,
	target: UpsertIntent['onConflict'],
): readonly ColumnIR[] {
	if (!('columns' in target) || !hasUniqueKey(table, target.columns))
		throw new InvalidOperationError(
			'upsert',
			'Use onConflict() with the columns of one declared primary key or complete unique key.',
		);
	const columns = target.columns.map((name) =>
		writeColumn(table, name, 'upsert'),
	);
	const decimalWarning = decimalKeyWarning({ ...table, columns });
	if (decimalWarning)
		throw new InvalidOperationError('upsert', decimalWarning.reason);
	for (const column of columns) {
		const { kind } = classifySqliteColumn(column);
		if (
			(column.collation !== undefined &&
				foldSqliteIdentifier(column.collation) !== 'binary') ||
			kind === 'json' ||
			kind === 'jsonb' ||
			kind === 'list'
		)
			throw new InvalidOperationError(
				'upsert',
				'Use a conflict key whose columns have the same equality rules on SQLite and PostgreSQL.',
			);
	}
	return columns;
}

function validateMultipleConflictUpdates(
	model: ModelIR,
	table: TableIR,
	key: readonly ColumnIR[],
	values: readonly WriteRow[],
	assigned: readonly string[],
): void {
	const refuse = (problem: string): never => {
		throw new InvalidOperationError(
			'upsert',
			`${problem} Upsert one row at a time.`,
		);
	};
	if (key.some(({ name }) => assigned.includes(name)))
		refuse('Multiple DO UPDATE rows cannot assign a conflict key column.');
	const assignedNames = new Set(assigned.map(foldSqliteIdentifier));
	for (const { foreignKeys } of model.tables.values()) {
		for (const { onUpdate, references } of foreignKeys) {
			if (
				foldSqliteIdentifier(references.table) ===
					foldSqliteIdentifier(table.name) &&
				(onUpdate === 'CASCADE' ||
					onUpdate === 'SET NULL' ||
					onUpdate === 'SET DEFAULT') &&
				references.columns.some((column) =>
					assignedNames.has(foldSqliteIdentifier(column)),
				)
			)
				refuse(
					'Multiple DO UPDATE rows cannot assign a key referenced by a value-changing ON UPDATE action.',
				);
		}
	}
	for (const column of key) {
		const { kind } = classifySqliteColumn(column);
		if (kind !== 'integer' && kind !== 'text' && kind !== 'uuid')
			refuse(
				'Multiple DO UPDATE rows require integer, text or UUID conflict keys.',
			);
	}
	const seen = new Set<string>();
	for (const row of values) {
		const components = key.map(({ name }) => {
			const value = Object.getOwnPropertyDescriptor(row, name)?.value;
			if (typeof value !== 'string' && typeof value !== 'bigint')
				return refuse(
					'Every conflict key column must have an explicit non-null value.',
				);
			return String(value);
		});
		const tuple = JSON.stringify(components);
		if (seen.has(tuple))
			refuse('Multiple DO UPDATE rows repeat a conflict key.');
		seen.add(tuple);
	}
}

function returningProjection(
	intent: WriteIntent,
	table: TableIR,
): SqliteReadProjection | undefined {
	if (!intent.returning?.length) return;
	return {
		table,
		outputs: intent.returning.map((output, index) => {
			if (output === '*') return { kind: 'star' };
			const name = intent.returningItems?.[index]?.source ?? output;
			return {
				kind: 'value',
				column: writeColumn(table, name, intent.type),
				output,
			};
		}),
	};
}

export function compileSqliteWrite(
	intent: WriteIntent,
	options?: CompileOptions,
): { query: CompiledQuery; projection: SqliteReadProjection | undefined } {
	const upsertTarget =
		intent.type === 'upsert' && intent.values.length > 1
			? intent.table
			: undefined;
	const deps = sqliteMutationCompiler(options, upsertTarget);
	const table = deps.model.getTable(intent.table);
	if (!table)
		throw new InvalidOperationError(
			intent.type,
			'Declare the written table in the ORM schema.',
		);
	const projection = returningProjection(intent, table);
	// Keep ordinary inserts and upserts on the shared compiler's VALUES path.
	const valuesOptions = {
		...options,
		batchThreshold: Number.POSITIVE_INFINITY,
	};
	let query: CompiledQuery;
	switch (intent.type) {
		case 'insert': {
			const { values } = encodeRows(intent, table, options);
			query = compileInsert({ ...intent, values }, valuesOptions, deps);
			break;
		}
		case 'update':
			checkSqliteExpressions(intent.where);
			query = compileUpdate(
				{
					...intent,
					set: encodeRow('update', table, intent.set, Object.keys(intent.set)),
				},
				options,
				deps,
			);
			break;
		case 'delete':
			checkSqliteExpressions(intent.where);
			query = compileDelete(intent, options, deps);
			break;
		case 'upsert': {
			if (foldSqliteIdentifier(table.name) === 'excluded')
				throw new InvalidOperationError(
					'upsert',
					'Use a different table name. In an upsert, excluded also names the proposed row.',
				);
			const key = validateConflictTarget(table, intent.onConflict);
			const { columns, values } = encodeRows(intent, table, options);
			let action = intent.action;
			if (action.type === 'doUpdate') {
				checkSqliteExpressions(action.where);
				const { set } = action;
				const assigned = set
					? Object.keys(set)
					: columns.filter(
							(name) => !key.some((column) => column.name === name),
						);
				if (values.length > 1)
					validateMultipleConflictUpdates(
						deps.model,
						table,
						key,
						values,
						assigned,
					);
				if (set)
					action = {
						...action,
						set: encodeRow('upsert', table, set, assigned),
					};
			}
			query = compileUpsert({ ...intent, values, action }, valuesOptions, deps);
			break;
		}
	}
	return { query, projection };
}
