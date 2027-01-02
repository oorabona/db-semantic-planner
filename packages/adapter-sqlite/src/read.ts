import type {
	DatabaseSync,
	SQLOutputValue,
	StatementColumnMetadata,
	StatementSync,
} from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type {
	CursorOrder,
	resultProjectionFor,
} from '@dbsp/adapter-pgsql/internal';
import type {
	ColumnIR,
	IncludePayloadShape,
	ModelIR,
	TableIR,
} from '@dbsp/types';
import {
	convertDeclaredNumericReadValue,
	issuedValueMark,
	issueValue,
	NQL_BINDING_SQLITE_CELLS,
	recordCursorCells,
} from '@dbsp/types/internal';
import { foldSqliteIdentifier } from './names.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from './values/column-type.js';
import { encodeSqliteValue, type SqliteValue } from './values/encode.js';
import { sqliteEnumType, withSqliteEnum } from './values/enum.js';
import { decodeSqliteJson, isWellFormedText } from './values/json.js';
import { decodeSqliteVector } from './values/vector.js';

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
			readonly included?: SqliteIncludedRows;
			readonly inlineJsonb?: true;
			readonly aggregateScalar?: true;
			readonly computed?:
				| 'json'
				| 'aggregate'
				| 'scalar'
				| 'expression'
				| 'fts5'
				| 'vectorDistance'
				| 'window';
	  });

export interface SqliteIncludedRows {
	readonly publicKey: string;
	readonly table: string;
	readonly fields: ReadonlyMap<
		string,
		{ column: ColumnIR; type: SqliteColumnType }
	>;
	readonly children: ReadonlyMap<string, SqliteIncludedRows>;
	readonly privateFields?: readonly string[];
}

export function sqliteIncludedRows(
	shape: IncludePayloadShape,
	model: ModelIR,
): SqliteIncludedRows {
	const table = model.getTable(shape.table);
	if (!table) throw new Error(`Missing SQLite include table "${shape.table}".`);
	return {
		publicKey: shape.publicKey,
		table: table.name,
		fields: new Map(
			shape.columns.map(({ publicKey, logicalName }) => {
				const column = table.columns.find(({ name }) => name === logicalName);
				if (!column)
					throw new Error(
						`Missing SQLite include column "${table.name}.${logicalName}".`,
					);
				return [publicKey, { column, type: classifySqliteColumn(column) }];
			}),
		),
		children: new Map(
			shape.children.map((child) => [
				child.publicKey,
				sqliteIncludedRows(child, model),
			]),
		),
		...(shape.privateFields && {
			privateFields: shape.privateFields.map(({ jsonKey }) => jsonKey),
		}),
	};
}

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
	readonly wildcardPrivatePrefix?: number;
	readonly originalWildcardNames?: true;
	readonly publicProjectionSql?: string;
	readonly scoreAliases?: readonly {
		name: string;
		label: 'FTS5 score' | 'vector distance';
	}[];
}

export type SqliteReadProjection = SqliteOutputLayout<
	ColumnIR,
	Extract<SqliteReadOutput, NamedOutput>
> & {
	readonly usesVectorDistances?: true;
	/** Keep the stored text of dates and timestamps. */
	readonly storedDates?: boolean;
	readonly cursor?: {
		readonly keys: readonly Pick<CursorOrder, 'slot' | 'declaration'>[];
		readonly lookahead: number;
	};
};
export type SqliteWildcardGuard = SqliteOutputLayout<
	Pick<ColumnIR, 'name'>,
	NamedOutput
>;

/** A mutation projection carries storage declarations but no schema defaults. */
export function captureSqliteMutationProjection(
	projection: SqliteReadProjection,
): SqliteReadProjection {
	const captureColumn = (column: ColumnIR): ColumnIR => {
		const writable: ColumnIR = {
			name: column.name,
			type: column.type,
			nullable: column.nullable,
			...(column.js !== undefined && { js: column.js }),
			...(column.originalDbType !== undefined && {
				originalDbType: column.originalDbType,
			}),
			...(column.originalDbTypeSchema !== undefined && {
				originalDbTypeSchema: column.originalDbTypeSchema,
			}),
			...(column.originalDbTypeSchemaScope !== undefined && {
				originalDbTypeSchemaScope: column.originalDbTypeSchemaScope,
			}),
			...(column.originalDbTypeKind !== undefined && {
				originalDbTypeKind: column.originalDbTypeKind,
			}),
		};
		const definition = sqliteEnumType(column);
		return definition ? withSqliteEnum(writable, definition) : writable;
	};
	return {
		table: {
			name: projection.table.name,
			columns: projection.table.columns.map(captureColumn),
		},
		outputs: projection.outputs.map((output) =>
			output.kind === 'star'
				? output
				: { ...output, column: captureColumn(output.column) },
		),
	};
}

export function sqliteWildcardGuard(
	projection: SqliteReadProjection,
): SqliteWildcardGuard | undefined {
	if (
		!projection.outputs.some(({ kind }) => kind === 'star') ||
		(projection.outputs.length === 1 && !projection.privatePrefix)
	)
		return;
	const {
		table,
		outputs,
		privatePrefix,
		wildcardPrivatePrefix,
		originalWildcardNames,
		publicProjectionSql,
		scoreAliases,
	} = projection;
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
		...(wildcardPrivatePrefix === undefined ? {} : { wildcardPrivatePrefix }),
		...(originalWildcardNames && { originalWildcardNames }),
		...(publicProjectionSql === undefined ? {} : { publicProjectionSql }),
		...(scoreAliases && { scoreAliases }),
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
			if (
				!target.requestedRead ||
				(output.computed === 'scalar' &&
					output.js &&
					target.requestedRead.option !== 'written')
			)
				return output;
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
						`Invalid numeric read option for SQLite ${output.aggregateScalar ? 'aggregate' : output.computed} output "${output.output}".`,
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
	value: unknown,
	windowOutput = false,
	storedDates = false,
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
		case 'vector':
			return decodeSqliteVector(value, type.dimensions) ?? fail();
	}
	if (typeof value !== 'string' || !isWellFormedText(value)) return fail();
	try {
		switch (type.kind) {
			case 'json':
			case 'jsonb':
				return decodeSqliteJson(value, type.kind === 'jsonb');
			case 'list': {
				const data: unknown = JSON.parse(value);
				if (
					!Array.isArray(data) ||
					encodeSqliteValue(column, data, type) !== value
				)
					return fail();
				if (type.element.kind === 'integer' && type.element.bits === 64) {
					return data.map((item) => (item === null ? null : BigInt(item)));
				}
				return data;
			}
			default:
				if (encodeSqliteValue(column, value, type) !== value) return fail();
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
			return storedDates ? value : new Date(`${value}T00:00:00`);
		case 'timestamp':
		case 'timestamptz':
			return storedDates ? value : new Date(value);
		case 'time':
			return value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
		default:
			return value;
	}
}

function includeStorageValue(value: unknown, type: SqliteColumnType): unknown {
	if (type.kind === 'integer' && type.bits === 64 && typeof value === 'string')
		return BigInt(value);
	if (
		(type.kind === 'integer' || type.kind === 'boolean') &&
		typeof value === 'number' &&
		Number.isSafeInteger(value)
	)
		return BigInt(value);
	if (
		(type.kind === 'bytes' || type.kind === 'vector') &&
		typeof value === 'string'
	)
		return Buffer.from(value, 'hex');
	return value;
}

function decodeIncludedRows(
	rows: unknown,
	include: SqliteIncludedRows,
	storedDates?: boolean,
): unknown[] {
	if (!Array.isArray(rows))
		throw new TypeError(`Invalid SQLite include rows for "${include.table}".`);
	return rows.map((row: unknown) => {
		if (!row || typeof row !== 'object' || Array.isArray(row))
			throw new TypeError(
				`Invalid SQLite include record for "${include.table}".`,
			);
		const record = row as Record<string, unknown>;
		const decoded = Object.fromEntries([
			...Array.from(include.fields, ([key, { column, type }]) => [
				key,
				readValue(
					include.table,
					column,
					type,
					key,
					column.js,
					includeStorageValue(record[key], type),
					false,
					storedDates,
				),
			]),
			...Array.from(include.children, ([key, child]) => [
				key,
				decodeIncludedRows(record[key], child, storedDates),
			]),
		]);
		if (include.privateFields) {
			for (const key of include.privateFields) decoded[key] = record[key];
		}
		return decoded;
	});
}

export function verifySqliteStorage(
	table: string,
	column: ColumnIR,
	type: SqliteColumnType,
	value: unknown,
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
		wildcardPrivatePrefix = 0,
		originalWildcardNames,
		scoreAliases,
	}: SqliteOutputLayout<Column, Named>,
) {
	const origins = physical.slice(privatePrefix);
	if (wildcardPrivatePrefix)
		origins.splice(
			projection.findIndex(({ kind }) => kind === 'star'),
			wildcardPrivatePrefix,
		);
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
		const preceding =
			privatePrefix && !originalWildcardNames
				? new Set(
						physical
							.slice(0, privatePrefix + from + wildcardPrivatePrefix)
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
	for (const { name, label } of scoreAliases ?? []) {
		if (
			resolved.filter(({ output }) => foldSqliteIdentifier(output) === name)
				.length > 1
		)
			throw new Error(
				`Duplicate SQLite ${label} output "${name}". Use a distinct output alias for the ${label}.`,
			);
	}
	return resolved;
}

export function readSqliteRows(
	database: DatabaseSync,
	statement: StatementSync,
	wildcardGuard: SqliteWildcardGuard | undefined,
	parameters: Record<string, SqliteValue>,
): SqlitePositionalRows {
	if (wildcardGuard?.publicProjectionSql !== undefined) {
		// A subquery can rename a wildcard field with no usable origin, such as a view expression.
		const wrappedColumns = statement.columns();
		const originalColumns = database
			.prepare(wildcardGuard.publicProjectionSql)
			.columns();
		const prefix = wildcardGuard.privatePrefix ?? 0;
		if (wrappedColumns.length !== prefix + originalColumns.length)
			throw new Error(
				'The SQLite table changed while the read was starting. Run the read again.',
			);
		const columns = [...wrappedColumns.slice(0, prefix), ...originalColumns];
		sqliteOutputs(columns, wildcardGuard);
		const rows = statement.all(parameters);
		if (!isDeepStrictEqual(statement.columns(), wrappedColumns))
			throw new Error(
				'The SQLite table changed while the read was starting. Run the read again.',
			);
		return { rows, columns };
	}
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

export function sqliteResultColumnNames(
	columns: readonly StatementColumnMetadata[],
	projection: SqliteReadProjection,
): readonly string[] {
	return sqliteOutputs(columns, projection).map(({ output }) => output);
}

export function sqliteBindingCells(
	row: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, SQLOutputValue> | undefined {
	return issuedValueMark(row, NQL_BINDING_SQLITE_CELLS) as
		| ReadonlyMap<string, SQLOutputValue>
		| undefined;
}

export function decodeSqliteRows<T>(
	{ rows, columns }: SqlitePositionalRows,
	projection: SqliteReadProjection,
	bindingColumns?: readonly string[],
): T[] {
	const decode = sqliteRowDecoder<T>(columns, projection, bindingColumns);
	if (rows.length > 0 && rows.length === projection.cursor?.lookahead) {
		// Core uses this extra position to set the navigation flag, then discards it.
		return [...rows.slice(0, -1).map(decode), {} as T];
	}
	return rows.map(decode);
}

export function sqliteRowDecoder<T>(
	columns: readonly StatementColumnMetadata[],
	projection: SqliteReadProjection,
	bindingColumns?: readonly string[],
): (row: unknown) => T {
	const wildcard = projection.outputs.findIndex(({ kind }) => kind === 'star');
	const { storedDates } = projection;
	const prefix = projection.privatePrefix ?? 0;
	const wildcardPrivatePrefix = projection.wildcardPrivatePrefix ?? 0;
	const cursor = projection.cursor?.keys.map(({ slot, declaration }) => ({
		slot,
		declaration,
		type: classifySqliteColumn(declaration),
	}));
	const decoders = sqliteOutputs(columns, projection).map((item) => ({
		output: item.output,
		column: item.column,
		js: ('js' in item ? item.js : undefined) ?? item.column?.js,
		sourceTable: 'sourceTable' in item ? item.sourceTable : undefined,
		included: 'included' in item ? item.included : undefined,
		type: item.column && classifySqliteColumn(item.column),
		windowOutput: 'computed' in item && item.computed === 'window',
		vectorDistance: 'computed' in item && item.computed === 'vectorDistance',
	}));
	const slot = (index: number) =>
		index + prefix + (index >= wildcard ? wildcardPrivatePrefix : 0);
	const bindingSlots = bindingColumns?.map((name) => {
		const index = decoders.findIndex(({ output }) => output === name);
		if (index === -1)
			throw new Error(`SQLite binding did not return the column "${name}".`);
		return [name, slot(index)] as const;
	});
	return (row: unknown) => {
		if (!Array.isArray(row))
			throw new Error('SQLite returned an unexpected positional row.');
		if (row.length !== decoders.length + prefix + wildcardPrivatePrefix) {
			throw new Error(
				wildcard >= 0
					? 'The SQLite table changed while the read was starting. Run the read again.'
					: 'SQLite returned an unexpected positional row.',
			);
		}
		const result = Object.fromEntries(
			decoders.map(
				(
					{
						column,
						js,
						type,
						output,
						sourceTable,
						included,
						windowOutput,
						vectorDistance,
					},
					index,
				) => {
					const value: unknown = row[slot(index)];
					if (vectorDistance) {
						if (value !== null && typeof value !== 'number')
							throw new TypeError(
								`Invalid SQLite vector distance output "${output}".`,
							);
						return [output, value];
					}
					if (included) {
						if (typeof value !== 'string')
							throw new TypeError(`Invalid SQLite include output "${output}".`);
						return [
							output,
							decodeIncludedRows(JSON.parse(value), included, storedDates),
						];
					}
					return [
						output,
						column && type
							? readValue(
									sourceTable ?? projection.table.name,
									column,
									type,
									output,
									js,
									value,
									windowOutput,
									storedDates,
								)
							: value,
					];
				},
			),
		);
		if (bindingSlots)
			issueValue(
				result,
				NQL_BINDING_SQLITE_CELLS,
				new Map(
					bindingSlots.map(([name, index]) => {
						const value = row[index] as SQLOutputValue;
						return [
							name,
							value instanceof Uint8Array ? new Uint8Array(value) : value,
						];
					}),
				),
			);
		if (cursor) {
			recordCursorCells(
				result,
				cursor.map(({ slot, declaration, type }, index) => {
					const value: unknown = row[index];
					const decoded = readValue(
						projection.table.name,
						declaration,
						type,
						slot.key,
						undefined,
						value,
					);
					switch (type.kind) {
						case 'date':
						case 'time':
						case 'timestamp':
						case 'timestamptz':
							return value;
						default:
							return decoded;
					}
				}),
			);
		}
		return result as T;
	};
}
