import type {
	DatabaseSync,
	StatementColumnMetadata,
	StatementSync,
} from 'node:sqlite';
import {
	checkSqliteCsvTable,
	type SqliteCsvTarget,
	sqliteBlockBytes,
	sqliteCsvWriter,
} from './csv-native.js';
import { SqliteConnectionCleanupError } from './driver-errors.js';
import { prepareSqliteStatement } from './metadata-statement.js';
import { checkSqliteWildcard, type SqliteWildcardGuard } from './read.js';
import { afterStatementTrivia } from './schema/sql.js';
import { prepareRawStatement } from './statement.js';
import type { SqliteValue } from './values/encode.js';

export const sqliteStreamBlockSize = 512;

export interface SqliteStreamRequest {
	readonly sql: string;
	readonly parameters: Record<string, SqliteValue>;
	readonly wildcardGuard?: SqliteWildcardGuard;
	readonly usesVectorDistances?: true;
	readonly cancellation: Int32Array;
	/** Write the rows as the chunks of this export. */
	readonly csv?: SqliteCsvTarget;
	/** The values of the caller's own SQL, whose rows are objects. */
	readonly raw?: readonly SqliteValue[];
}

export interface SqliteStreamBlock {
	readonly columns?: readonly StatementColumnMetadata[];
	readonly rows: readonly unknown[];
	readonly done: boolean;
}

export function assertNativeStreamClose(
	statement: StatementSync,
): asserts statement is StatementSync & { close(): void } {
	if (!('close' in statement) || typeof statement.close !== 'function')
		throw new Error(
			'SQLite stream() requires a Node.js release with StatementSync.close().',
		);
}

/** The bytes of a value of a row, as it leaves SQLite. */
function valueBytes(value: unknown): number {
	if (typeof value === 'string') return Buffer.byteLength(value);
	return value instanceof Uint8Array ? value.byteLength : 8;
}

export function prepareNativeStream(
	database: DatabaseSync,
	request: SqliteStreamRequest,
) {
	if (request.csv) checkSqliteCsvTable(database, 'exportCsv', request.csv);
	const { raw } = request;
	if (
		raw &&
		!/^(?:SELECT|VALUES|WITH)(?![\w$\u0080-\uFFFF])/i.test(
			request.sql.slice(afterStatementTrivia(request.sql)),
		)
	)
		throw new Error('SQLite streamRaw() reads one SELECT, VALUES or WITH.');
	const statement = raw
		? prepareRawStatement(database, request.sql)
		: prepareSqliteStatement(
				database,
				request.sql,
				request.usesVectorDistances,
			);
	assertNativeStreamClose(statement);
	try {
		if (!raw) statement.setReadBigInts(true);
		statement.setReturnArrays(raw === undefined);
		checkSqliteWildcard(statement, request.wildcardGuard);
		const iterator = raw
			? statement.iterate(...raw)
			: statement.iterate(request.parameters);
		const csv = request.csv && sqliteCsvWriter(request.csv);
		let first = true;
		return {
			pull(size: number): SqliteStreamBlock {
				const rows: unknown[] = [];
				let done = false;
				let count = 0;
				let bytes = 0;
				while (
					count < size &&
					bytes < sqliteBlockBytes &&
					Atomics.load(request.cancellation, 0) === 0
				) {
					const item = iterator.next();
					if (item.done) {
						done = true;
						break;
					}
					count += 1;
					const row: unknown = item.value;
					if (raw) {
						rows.push(row);
						for (const value of Object.values(item.value))
							bytes += valueBytes(value);
						continue;
					}
					if (!Array.isArray(row))
						throw new Error('SQLite returned an unexpected positional row.');
					if (csv) {
						bytes += csv.write(row);
						continue;
					}
					rows.push(row);
					for (const value of row) bytes += valueBytes(value);
				}
				// The first native step may have reprepared the statement after DDL.
				const columns = first ? statement.columns() : undefined;
				first = false;
				if (csv) rows.push(...csv.take(count));
				return { rows, done, ...(columns !== undefined && { columns }) };
			},
			close() {
				statement.close();
			},
		};
	} catch (error) {
		try {
			statement.close();
		} catch (cleanup) {
			throw new SqliteConnectionCleanupError([error, cleanup]);
		}
		throw error;
	}
}
