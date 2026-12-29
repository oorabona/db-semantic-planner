import type {
	DatabaseSync,
	StatementColumnMetadata,
	StatementSync,
} from 'node:sqlite';
import { SqliteConnectionCleanupError } from './driver-errors.js';
import { prepareSqliteStatement } from './metadata-statement.js';
import { checkSqliteWildcard, type SqliteWildcardGuard } from './read.js';
import type { SqliteValue } from './values/encode.js';

export const sqliteStreamBlockSize = 512;

export interface SqliteStreamRequest {
	readonly sql: string;
	readonly parameters: Record<string, SqliteValue>;
	readonly wildcardGuard?: SqliteWildcardGuard;
	readonly usesVectorDistances?: true;
	readonly cancellation: Int32Array;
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

export function prepareNativeStream(
	database: DatabaseSync,
	request: SqliteStreamRequest,
) {
	const statement = prepareSqliteStatement(
		database,
		request.sql,
		request.usesVectorDistances,
	);
	assertNativeStreamClose(statement);
	try {
		statement.setReadBigInts(true);
		statement.setReturnArrays(true);
		checkSqliteWildcard(statement, request.wildcardGuard);
		const iterator = statement.iterate(request.parameters);
		let first = true;
		return {
			pull(size: number): SqliteStreamBlock {
				const rows: unknown[] = [];
				let done = false;
				while (
					rows.length < size &&
					Atomics.load(request.cancellation, 0) === 0
				) {
					const item = iterator.next();
					if (item.done) {
						done = true;
						break;
					}
					rows.push(item.value);
				}
				// The first native step may have reprepared the statement after DDL.
				const columns = first ? statement.columns() : undefined;
				first = false;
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
