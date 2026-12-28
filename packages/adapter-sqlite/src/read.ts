import type {
	SQLOutputValue,
	StatementColumnMetadata,
	StatementSync,
} from 'node:sqlite';
import type { resultProjectionFor } from '@dbsp/adapter-pgsql/internal';
import type { ColumnIR, TableIR } from '@dbsp/types';
import { convertDeclaredNumericReadValue } from '@dbsp/types/internal';
import { foldSqliteIdentifier } from './names.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';
import { encodeSqliteValue, type SqliteValue } from './values/encode.js';
import { decodeSqliteJson, isWellFormedText } from './values/json.js';

type NamedOutput = {
	readonly kind: 'value';
	readonly output: string;
	readonly fallbackOutput?: '?column?';
};

export type SqliteReadOutput =
	| { readonly kind: 'star' }
	| (NamedOutput & {
			readonly column: ColumnIR;
			readonly js?: ColumnIR['js'];
			readonly sourceTable?: string;
			readonly inlineJsonb?: true;
			readonly computed?:
				| 'json'
				| 'aggregate'
				| 'scalar'
				| 'expression'
				| 'window';
	  });

interface SqliteOutputLayout<
	Column extends Pick<ColumnIR, 'name'>,
	Named extends NamedOutput,
> {
	readonly table: {
		readonly name: TableIR['name'];
		readonly columns: readonly Column[];
	};
	readonly outputs: readonly ({ readonly kind: 'star' } | Named)[];
	readonly privatePrefix?: number;
}

export type SqliteReadProjection = SqliteOutputLayout<
	ColumnIR,
	Extract<SqliteReadOutput, NamedOutput>
>;
export type SqliteWildcardGuard = SqliteOutputLayout<
	Pick<ColumnIR, 'name'>,
	NamedOutput
>;

export function sqliteWildcardGuard(
	projection: SqliteReadProjection,
): SqliteWildcardGuard | undefined {
	if (
		!projection.outputs.some(({ kind }) => kind === 'star') ||
		(projection.outputs.length === 1 && !projection.privatePrefix)
	)
		return;
	const { table, outputs, privatePrefix } = projection;
	return {
		table: {
			name: table.name,
			columns: table.columns.map(({ name }) => ({ name })),
		},
		outputs: outputs.map((item) =>
			item.kind === 'star'
				? { kind: 'star' }
				: {
						kind: 'value',
						output: item.output,
						...(item.fallbackOutput && { fallbackOutput: item.fallbackOutput }),
					},
		),
		...(privatePrefix === undefined ? {} : { privatePrefix }),
	};
}

export function withSqliteReadOptions(
	result: ReturnType<typeof resultProjectionFor>,
	projection: SqliteReadProjection,
): SqliteReadProjection {
	if (
		!result ||
		!('targets' in result) ||
		result.targets.length !== projection.outputs.length
	) {
		throw new Error('Missing positional SQLite read options.');
	}
	return {
		...projection,
		outputs: projection.outputs.map((output, index) => {
			if (output.kind === 'star') return output;
			const target = result.targets[index];
			if (!target || 'range' in target)
				throw new Error('Missing SQLite column read options.');
			if (!target.requestedRead) return output;
			const type = classifySqliteColumn(output.column);
			if (
				(output.computed === 'aggregate' ||
					output.computed === 'scalar' ||
					output.computed === 'window') &&
				target.requestedRead.option === 'written'
			) {
				if (
					(type.kind !== 'decimal' &&
						(type.kind !== 'integer' || type.bits !== 64)) ||
					(type.kind === 'decimal' && target.requestedRead.decimal === 'bigint')
				)
					throw new TypeError(
						`Invalid numeric read option for SQLite ${output.computed === 'window' ? 'window' : 'aggregate'} output "${output.output}".`,
					);
			}
			const js =
				type.kind === 'decimal'
					? (target.requestedRead.decimal ?? 'string')
					: type.kind === 'integer' && type.bits === 64
						? (target.requestedRead.bigint ?? 'bigint')
						: undefined;
			return js === undefined ? output : { ...output, js };
		}),
	};
}

function readValue(
	table: string,
	column: ColumnIR,
	type: SqliteColumnType,
	outputKey: string,
	js: ColumnIR['js'],
	value: SQLOutputValue,
	windowOutput = false,
): unknown {
	if (value === null) return null;
	const context = windowOutput
		? { outputKey }
		: { table, column: column.name, outputKey };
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
				const target = js ?? 'bigint';
				try {
					return convertDeclaredNumericReadValue(
						String(value),
						{ js: target },
						context,
					);
				} catch (cause) {
					if (!windowOutput) throw cause;
					throw new RangeError(
						`Cannot convert SQLite bigint output "${outputKey}" to ${target}.`,
						{ cause },
					);
				}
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

export function verifySqliteStorage(
	table: string,
	column: ColumnIR,
	type: SqliteColumnType,
	value: SQLOutputValue,
): void {
	readValue(table, column, type, column.name, undefined, value);
}

function disambiguatedBase(name: string): string | undefined {
	return name.match(/^(.*):\d+$/s)?.[1];
}

export function resolveSqliteImplicitOutputs<
	Output extends Omit<NamedOutput, 'kind'> | { readonly kind: 'star' },
>(outputs: readonly Output[]): readonly Output[] {
	if (!outputs.some((item) => 'output' in item && item.fallbackOutput))
		return outputs;
	const reserved = new Set(
		outputs.flatMap((item) =>
			'output' in item && !item.fallbackOutput ? [item.output] : [],
		),
	);
	return outputs.map((item) =>
		'output' in item && item.fallbackOutput && reserved.has(item.output)
			? { ...item, output: item.fallbackOutput }
			: item,
	);
}

function sqliteOutputs<
	Column extends Pick<ColumnIR, 'name'>,
	Named extends NamedOutput,
>(
	physical: readonly StatementColumnMetadata[],
	{
		table,
		outputs: projection,
		privatePrefix = 0,
	}: SqliteOutputLayout<Column, Named>,
) {
	const origins = physical.slice(privatePrefix);
	// Each named output occupies one position. The normalized root has at most one star.
	const starWidth = origins.length - projection.length + 1;
	const tableIdentity = foldSqliteIdentifier(table.name);
	const columns = new Map(
		table.columns.map((column) => [foldSqliteIdentifier(column.name), column]),
	);
	let offset = 0;
	const outputs = projection.flatMap<
		Named | { readonly column?: Column; readonly output: string }
	>((item) => {
		if (item.kind === 'value') {
			offset++;
			return [item];
		}
		const from = offset;
		offset += starWidth;
		const preceding = privatePrefix
			? new Set(
					physical
						.slice(0, privatePrefix + from)
						.map(({ name }) =>
							foldSqliteIdentifier(disambiguatedBase(name) ?? name),
						),
				)
			: undefined;
		return origins.slice(from, offset).map((origin) => {
			const rootColumn =
				origin.database === 'main' &&
				origin.table !== null &&
				foldSqliteIdentifier(origin.table) === tableIdentity
					? origin.column
					: null;
			const base = preceding && disambiguatedBase(origin.name);
			if (
				rootColumn === null &&
				base !== undefined &&
				preceding?.has(foldSqliteIdentifier(base))
			) {
				throw new Error(
					'SQLite DISTINCT ON could not identify a wildcard output. Select named columns with .columns(...).',
				);
			}
			const name = rootColumn ?? origin.name;
			const column = columns.get(foldSqliteIdentifier(name));
			return { output: column?.name ?? name, ...(column && { column }) };
		});
	});
	if (starWidth < 1 || offset !== origins.length)
		throw new Error('SQLite returned an unexpected positional row.');
	const resolved = resolveSqliteImplicitOutputs(outputs);
	const names = new Set<string>();
	for (const { output } of resolved) {
		if (names.has(output))
			throw new Error(
				`Duplicate SQLite output "${output}". Use a different column alias.`,
			);
		names.add(output);
	}
	return resolved;
}

export function readSqliteRows(
	statement: StatementSync,
	wildcardGuard: SqliteWildcardGuard | undefined,
	parameters: Record<string, SqliteValue>,
): SqlitePositionalRows {
	checkSqliteWildcard(statement, wildcardGuard);
	const rows = statement.all(parameters);
	// SQLite can reprepare at the first step if another connection changed the schema.
	return { rows, columns: statement.columns() };
}

export function checkSqliteWildcard(
	statement: StatementSync,
	wildcardGuard: SqliteWildcardGuard | undefined,
): void {
	// A wildcard beside named outputs may already have conflicting public keys.
	if (wildcardGuard) sqliteOutputs(statement.columns(), wildcardGuard);
}

export interface SqlitePositionalRows {
	readonly columns: readonly StatementColumnMetadata[];
	readonly rows: readonly unknown[];
}

export function decodeSqliteRows<T>(
	{ rows, columns }: SqlitePositionalRows,
	projection: SqliteReadProjection,
): T[] {
	return rows.map(sqliteRowDecoder<T>(columns, projection));
}

export function sqliteRowDecoder<T>(
	columns: readonly StatementColumnMetadata[],
	projection: SqliteReadProjection,
): (row: unknown) => T {
	const hasWildcard = projection.outputs.some(({ kind }) => kind === 'star');
	const prefix = projection.privatePrefix ?? 0;
	const decoders = sqliteOutputs(columns, projection).map((item) => ({
		output: item.output,
		column: item.column,
		js: ('js' in item ? item.js : undefined) ?? item.column?.js,
		sourceTable: 'sourceTable' in item ? item.sourceTable : undefined,
		type: item.column && classifySqliteColumn(item.column),
		windowOutput: 'computed' in item && item.computed === 'window',
	}));
	return (row: unknown) => {
		if (!Array.isArray(row))
			throw new Error('SQLite returned an unexpected positional row.');
		if (row.length !== decoders.length + prefix) {
			throw new Error(
				hasWildcard
					? 'The SQLite table changed while the read was starting. Run the read again.'
					: 'SQLite returned an unexpected positional row.',
			);
		}
		return Object.fromEntries(
			decoders.map(
				({ column, js, type, output, sourceTable, windowOutput }, index) => [
					output,
					column && type
						? readValue(
								sourceTable ?? projection.table.name,
								column,
								type,
								output,
								js,
								row[index + prefix],
								windowOutput,
							)
						: row[index + prefix],
				],
			),
		) as T;
	};
}
