/** `exportCsv()` and `importCsv()` on a connection of this adapter. */

import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { InvalidOperationError } from '@dbsp/core';
import {
	CsvSourceFailure,
	CsvSourceReader,
	Interruption,
	readCsvHeader,
} from '@dbsp/core/internal';
import type {
	ColumnIR,
	CsvExport,
	CsvFormat,
	CsvSource,
	ModelIR,
} from '@dbsp/types';
import type { SqliteConnection, SqliteScope } from './connection.js';
import {
	type SqliteCsvChunk,
	type SqliteCsvTarget,
	sqliteBlockBytes,
	sqliteCsvSelect,
} from './csv-native.js';
import { sourceReason } from './driver-errors.js';
import { streamSqliteRows } from './stream.js';
import { classifySqliteColumn } from './values/column-type.js';
import { sqliteEnumModel } from './values/enum.js';

/** The declarations as plain data: a column of the model can hold functions. */
export function sqliteCsvTarget(
	table: string,
	model: ModelIR,
	format: CsvFormat,
): SqliteCsvTarget {
	const declared = sqliteEnumModel(model).getTable(table)?.columns ?? [];
	return {
		table,
		columns: declared.map((source) => {
			const column: ColumnIR = {
				name: source.name,
				type: source.type,
				nullable: source.nullable,
				...(source.originalDbType !== undefined && {
					originalDbType: source.originalDbType,
				}),
				...(source.autoIncrement !== undefined && {
					autoIncrement: source.autoIncrement,
				}),
				...(source.identity !== undefined && { identity: source.identity }),
			};
			return { column, type: classifySqliteColumn(source) };
		}),
		format,
	};
}

/** `open` gives what the first read needs, and can refuse it. */
export function exportSqliteCsv(
	scope: SqliteScope | undefined,
	open: () => {
		readonly connection: SqliteConnection;
		readonly target: SqliteCsvTarget;
	},
): CsvExport {
	let begun = false;
	let rowCount: number | undefined;
	async function* read(): AsyncGenerator<Uint8Array, void, undefined> {
		const { connection, target } = open();
		const chunks = streamSqliteRows<SqliteCsvChunk>(
			connection,
			scope,
			{ sql: sqliteCsvSelect(target), parameters: {}, csv: target },
			undefined,
			undefined,
			// The look at the table and the rows need one transaction.
			scope ? undefined : { readOnly: true },
		);
		let count = 0;
		for await (const { bytes, rows } of chunks) {
			count += rows;
			yield bytes;
		}
		rowCount = count;
	}
	return {
		get rowCount() {
			return rowCount;
		},
		[Symbol.asyncIterator]() {
			if (begun)
				throw new InvalidOperationError(
					'exportCsv',
					'An export can be read once. Call exportCsv() again for another one.',
				);
			begun = true;
			return read();
		},
	};
}

/** Its failures say nothing of the connection, which must not look at them. */
async function fromSource<T>(ask: () => T | Promise<T>): Promise<T> {
	try {
		return await ask();
	} catch (error) {
		throw new CsvSourceFailure(error);
	}
}

/** `onStop` is called when what the import runs in ends before it. */
export async function importSqliteCsv(
	connection: SqliteConnection,
	scope: SqliteScope | undefined,
	target: SqliteCsvTarget,
	source: CsvSource,
	onStop: () => void,
): Promise<number> {
	const { port } = connection;
	const { format } = target;
	const interruption = new Interruption();
	/** The same stop, for the worker to read between two rows of a block. */
	const cancellation = new Int32Array(
		new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
	);
	// The source is code of the caller, not of the transaction of the import.
	const inCallerContext = AsyncLocalStorage.snapshot();
	let closeSource: (() => void) | undefined;
	try {
		return await connection.runImport(scope, {
			table: target.table,
			check: () => interruption.check(),
			stop(reason) {
				onStop();
				Atomics.store(cancellation, 0, 1);
				interruption.fail(reason);
			},
			async prepare() {
				const reader = await fromSource(() =>
					inCallerContext(() => new CsvSourceReader(source)),
				);
				closeSource = () => inCallerContext(() => reader.close());
				const next = async () => {
					interruption.check();
					return interruption.until(
						fromSource(() => inCallerContext(() => reader.next())),
					);
				};
				const header = format.header
					? await readCsvHeader(
							next,
							format,
							target.columns.map(({ column }) => column.name),
						)
					: undefined;
				return { next, header };
			},
			async insert({ next, header }) {
				try {
					await port.call(
						'openCsvImport',
						target,
						header?.columns,
						cancellation,
					);
					let bytes: Uint8Array | undefined = header?.rest ?? (await next());
					while (bytes !== undefined) {
						for (
							let start = 0;
							start < bytes.length;
							start += sqliteBlockBytes
						) {
							interruption.check();
							// A copy: a message to the worker takes the whole buffer of a view.
							await port.call(
								'writeCsvImport',
								new Uint8Array(bytes.subarray(start, start + sqliteBlockBytes)),
							);
							// On a borrowed connection, the insert itself lets nothing else run.
							await setImmediate();
						}
						bytes = await next();
					}
					interruption.check();
					return await port.call('finishCsvImport');
				} finally {
					if (!port.failure) await port.call('closeCsvImport');
				}
			},
		});
	} catch (error) {
		// A lost worker rejects the import while its source is still asked.
		interruption.fail(error);
		// The transaction rejects with this loss too, and can be the only one awaited.
		if (scope && port.failure) onStop();
		throw sourceReason(error);
	} finally {
		closeSource?.();
	}
}
