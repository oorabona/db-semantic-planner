/**
 * The values of an `exportCsv()` and an `importCsv()`, beside SQLite. The records
 * of the file are written and read by core.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { InvalidOperationError } from '@dbsp/core';
import {
	csvField,
	csvHeaderRecord,
	csvRecordReader,
	MAX_CSV_CELL_BYTES,
} from '@dbsp/core/internal';
import type { ColumnIR, CsvFormat } from '@dbsp/types';
import { withPlace } from './driver-errors.js';
import { openNativeDatabase } from './native-open.js';
import { verifySqliteStorage } from './read.js';
import { type ColumnRow, pragma, type TableRow } from './schema/introspect.js';
import { quoteIdentifier, sqliteName } from './schema/sql.js';
import type { SqliteColumnType } from './values/column-type.js';
import { encodeSqliteValue, type SqliteValue } from './values/encode.js';
import { decodeSqliteVector } from './values/vector.js';

const SQLITE_CONSTRAINT_DATATYPE = 3091;

/** Bytes after which a block of rows ends, at the end of a row. */
export const sqliteBlockBytes = 65_536;

export interface SqliteCsvColumn {
	readonly column: ColumnIR;
	readonly type: SqliteColumnType;
}

/** A declared column, and what the real table says of it. */
interface SqliteCsvPhysicalColumn extends SqliteCsvColumn {
	readonly row: ColumnRow;
}

/** What a transfer needs of the model and of the options. Plain data, for the worker. */
export interface SqliteCsvTarget {
	readonly table: string;
	/** The declared columns, in the order of the schema. */
	readonly columns: readonly SqliteCsvColumn[];
	readonly format: CsvFormat;
}

/** Bytes of an export, and the number of rows that end in its block. */
export interface SqliteCsvChunk {
	readonly bytes: Uint8Array;
	readonly rows: number;
}

/**
 * Look at the real table, in the transaction of the rows. SQLite can take a
 * name that the table lacks for a text or for its hidden key.
 */
export function checkSqliteCsvTable(
	database: DatabaseSync,
	operation: 'exportCsv' | 'importCsv',
	{ table, columns }: SqliteCsvTarget,
): {
	readonly strict: boolean;
	/** By declared name. */
	readonly columns: ReadonlyMap<string, SqliteCsvPhysicalColumn>;
} {
	const refuse = (reason: string): never => {
		throw new InvalidOperationError(
			operation,
			`the table "${table}" ${reason}`,
		);
	};
	const key = sqliteName(table);
	const tables = pragma<TableRow>(database, 'table_list', table);
	if (!tables) throw new Error('SQLite did not expose the live table list.');
	const live = tables.find(({ name }) => sqliteName(name) === key);
	if (!live) return refuse('is not in the database.');
	if (live.type === 'view') return refuse('is a view.');
	if (live.type !== 'table')
		return refuse(
			live.type === 'shadow'
				? 'belongs to a virtual table.'
				: 'is a virtual table.',
		);
	if (key.startsWith('sqlite_')) return refuse('is a table of SQLite itself.');
	const rows = pragma<ColumnRow>(database, 'table_xinfo', live.name);
	if (!rows)
		throw new Error(
			`SQLite did not expose columns of ${quoteIdentifier(table)}.`,
		);
	const physical = new Map(rows.map((row) => [sqliteName(row.name), row]));
	/** The declared name that took each column. */
	const taken = new Map<ColumnRow, string>();
	const found = new Map<string, SqliteCsvPhysicalColumn>();
	for (const { column, type } of columns) {
		const { name } = column;
		const row = physical.get(sqliteName(name));
		if (!row) return refuse(`has no column "${name}".`);
		if (row.hidden !== 0) return refuse(`generates its column "${name}".`);
		const other = taken.get(row);
		if (other !== undefined)
			return refuse(`has one column for "${other}" and "${name}".`);
		taken.set(row, name);
		found.set(name, { column, type, row });
	}
	return { strict: live.strict === 1, columns: found };
}

export function sqliteCsvSelect({ table, columns }: SqliteCsvTarget): string {
	const owner = `"main".${quoteIdentifier(table)}`;
	const names = columns.map(
		({ column }) => `${owner}.${quoteIdentifier(column.name)}`,
	);
	return `SELECT ${names.join(', ')} FROM ${owner}`;
}

/** The text of a clock without the decimals that say nothing. */
function shortClock(text: string): string {
	return text.replace(/\.?0+$/, '');
}

/** The text of a stored value that a typed read accepts. */
function cellText(type: SqliteColumnType, value: unknown): string {
	if (value instanceof Uint8Array) {
		if (type.kind === 'vector')
			return `[${decodeSqliteVector(value, type.dimensions)
				?.map((item) => (Object.is(item, -0) ? '-0' : String(item)))
				.join(',')}]`;
		// Before the text is built: it has two characters for each byte.
		if (value.byteLength * 2 + 2 > MAX_CSV_CELL_BYTES)
			throw new RangeError(
				`A value of ${value.byteLength} bytes is too long for a cell.`,
			);
		return `\\x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}`;
	}
	const text = String(value);
	switch (type.kind) {
		case 'boolean':
			return value === 1n ? 't' : 'f';
		case 'time':
			return shortClock(text);
		case 'timestamp':
			return shortClock(text.replace('T', ' '));
		case 'timestamptz':
			return `${shortClock(text.slice(0, -1).replace('T', ' '))}+00`;
		default:
			return text;
	}
}

/** Writes the rows of an export, and its header before them. */
export function sqliteCsvWriter({ table, columns, format }: SqliteCsvTarget) {
	const encoder = new TextEncoder();
	let parts: Uint8Array[] = [];
	if (format.header)
		parts.push(
			csvHeaderRecord(
				columns.map(({ column }) => column.name),
				format,
			),
		);
	let text = '';
	let size = 0;

	function flush(): void {
		if (size === 0) return;
		parts.push(encoder.encode(text));
		text = '';
		size = 0;
	}
	function append(piece: string): number {
		const bytes = Buffer.byteLength(piece);
		// Two long cells can be too long for one text.
		if (size + bytes > sqliteBlockBytes) flush();
		text += piece;
		size += bytes;
		return bytes;
	}
	return {
		/** Write a row. Returns its number of bytes. */
		write(row: readonly unknown[]): number {
			let bytes = 0;
			for (const [index, { column, type }] of columns.entries()) {
				const value = row[index];
				verifySqliteStorage(table, column, type, value);
				if (value === null && (column.autoIncrement || column.identity))
					throw new TypeError(
						`"${table}.${column.name}" holds a NULL, which an import refuses in a generated column.`,
					);
				let field: string;
				try {
					field = csvField(
						value === null ? null : cellText(type, value),
						format,
						columns.length === 1,
					);
				} catch (cause) {
					throw new RangeError(
						`A value of "${table}.${column.name}" is too long for a file.`,
						{ cause },
					);
				}
				bytes += append(field);
				bytes += append(index === columns.length - 1 ? '\n' : format.delimiter);
			}
			return bytes;
		},
		/** The bytes written since the last call, which has `rows` rows. */
		take(rows: number): SqliteCsvChunk[] {
			flush();
			const taken = parts;
			parts = [];
			return taken.map((bytes, index) => ({
				bytes,
				rows: index === 0 ? rows : 0,
			}));
		},
	};
}

const floatText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const bytesText = /^\\x(?:[\da-fA-F]{2})*$/;

/** The value that the codec of an assignment takes for the text of a cell. */
function cellValue({ column, type }: SqliteCsvColumn, text: string): unknown {
	const refuse = (expected: string): never => {
		throw new TypeError(`${column.name}: expected ${expected} in the file`);
	};
	switch (type.kind) {
		case 'boolean':
			if (text !== 't' && text !== 'f') return refuse('t or f');
			return text === 't';
		case 'float': {
			if (!floatText.test(text)) return refuse('a decimal number');
			const value = Number(text);
			if (!Number.isFinite(value))
				return refuse('a number that is not too large for a float');
			if (value === 0 && /^[^e]*[1-9]/i.test(text))
				return refuse('a number that is not too small for a float');
			return value;
		}
		case 'bytes':
			if (!bytesText.test(text))
				return refuse('\\x and pairs of hexadecimal digits');
			return Buffer.from(text.slice(2), 'hex');
		case 'list':
		case 'vector':
			try {
				return JSON.parse(text);
			} catch {
				return refuse('a JSON list');
			}
		default:
			return text;
	}
}

/** The storage class that the codec binds for a type, and a value of it that a column can convert. */
function boundStorage({
	type,
}: SqliteCsvColumn): readonly [string, SqliteValue] {
	switch (type.kind) {
		case 'integer':
		case 'boolean':
			return ['integer', 1n];
		case 'float':
			return ['real', 1];
		case 'bytes':
		case 'vector':
			return ['blob', Buffer.from('1')];
		default:
			return ['text', '1'];
	}
}

/**
 * Whether each column can store a bound value in another storage class. SQLite
 * answers, in a database of its own: on the connection of the import, the
 * question would change what its triggers and defaults see.
 */
function convertingColumns(
	columns: readonly SqliteCsvPhysicalColumn[],
	strict: boolean,
): boolean[] {
	const database = openNativeDatabase(':memory:');
	try {
		// Between quotes, a type can hold any character and keeps its affinity.
		const declarations = columns.map(
			({ row }, index) =>
				`c${index}${row.type === '' ? '' : ` ${quoteIdentifier(row.type)}`}`,
		);
		database.exec(
			`CREATE TABLE t (${declarations.join(', ')})${strict ? ' STRICT' : ''}`,
		);
		return columns.map((column, index) => {
			const [given, value] = boundStorage(column);
			try {
				const stored = database
					.prepare(
						`INSERT INTO t (c${index}) VALUES (?) RETURNING typeof(c${index}) AS class`,
					)
					.get(value);
				return stored?.class !== given;
			} catch (error) {
				// A STRICT column refuses this class, and will refuse it in the table.
				if (strict && hasDatatypeCode(error)) return false;
				throw error;
			}
		});
	} finally {
		database.close();
	}
}

function hasDatatypeCode(error: unknown): boolean {
	return (
		error instanceof Error &&
		'errcode' in error &&
		error.errcode === SQLITE_CONSTRAINT_DATATYPE
	);
}

function closeStatement(statement: StatementSync): void {
	if ('close' in statement && typeof statement.close === 'function')
		statement.close();
}

function storageClasses(names: readonly string[]): string {
	return names.map((name) => `typeof(${name})`).join(', ');
}

/**
 * Inserts the records of a file. `names` are the columns of the file, in the
 * order of its cells, when it has a header. `cancellation` is read before each
 * record: once it is not 0, no other record is started, and the caller that set it
 * undoes the rows that are in.
 */
export function sqliteCsvImport(
	database: DatabaseSync,
	target: SqliteCsvTarget,
	names: readonly string[] | undefined,
	cancellation: Int32Array,
) {
	const { table, format } = target;
	const real = checkSqliteCsvTable(database, 'importCsv', target);
	const columns = names?.flatMap((name) => real.columns.get(name) ?? []) ?? [
		...real.columns.values(),
	];
	const converts = convertingColumns(columns, real.strict);
	// There, SQLite can store a new key or a default in place of a NULL.
	const replacesNull = columns.map(
		({ row }) => row.notnull !== 0 || row.pk !== 0,
	);
	const quoted = columns.map(({ column }) => quoteIdentifier(column.name));
	const sql = `INSERT INTO "main".${quoteIdentifier(table)} (${quoted.join(', ')}) VALUES (${quoted.map(() => '?').join(', ')})`;
	const insert = database.prepare(sql);
	/** Needs to read the table, which the other rows do without. */
	let checkedInsert: StatementSync | undefined;
	let inserted = 0;
	const stopped = new Error('The import was stopped.');
	/** The column that a refusal is about, when it is known. */
	let place: string | undefined;

	function insertRecord(cells: readonly (string | null)[]): void {
		if (Atomics.load(cancellation, 0) !== 0) throw stopped;
		const values = columns.map((column, index) => {
			place = column.column.name;
			const cell = cells[index] ?? null;
			return encodeSqliteValue(
				column.column,
				cell === null ? null : cellValue(column, cell),
				column.type,
			);
		});
		place = undefined;
		if (
			!values.some((value, index) =>
				value === null ? replacesNull[index] : converts[index],
			)
		) {
			inserted += Number(insert.run(...values).changes);
			return;
		}
		if (!checkedInsert) {
			checkedInsert = database.prepare(
				`${sql} RETURNING ${storageClasses(quoted)}`,
			);
			checkedInsert.setReturnArrays(true);
		}
		const stored: unknown = checkedInsert.get(...values);
		// A trigger has skipped the row.
		if (!Array.isArray(stored)) return;
		for (const [index, column] of columns.entries()) {
			const isNull = values[index] === null;
			const [given] = isNull ? ['null'] : boundStorage(column);
			if (stored[index] === given) continue;
			const { name } = column.column;
			place = name;
			throw new TypeError(
				isNull
					? `${name}: the table replaces this NULL. Leave the column out of the file to get a new key or the default.`
					: `${name}: the column would store this ${given} value as ${stored[index]}. Give the column the type that generateDDL() writes.`,
			);
		}
		inserted += 1;
	}
	const reader = csvRecordReader(format, columns.length, insertRecord);
	function atRecord(step: () => void): void {
		try {
			step();
		} catch (error) {
			if (error === stopped) return;
			const column = place === undefined ? '' : `, column ${place}`;
			throw withPlace(
				error,
				`importCsv ${table}, record ${reader.record}${column}`,
			);
		}
	}
	return {
		write(bytes: Uint8Array): void {
			atRecord(() => reader.write(bytes));
		},
		/** Returns the number of rows that SQLite inserted. */
		finish(): number {
			atRecord(() => reader.end());
			return inserted;
		},
		close(): void {
			closeStatement(insert);
			if (checkedInsert) closeStatement(checkedInsert);
		},
	};
}
