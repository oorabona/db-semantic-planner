import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import { SqliteConnectionCleanupError } from './driver-errors.js';
import { prepareSqliteMetadata } from './metadata-statement.js';
import {
	readSqliteRows,
	type SqlitePositionalRows,
	type SqliteWildcardGuard,
} from './read.js';
import type { SqliteValue } from './values/encode.js';

export type SqliteStatement = { readonly sql: string } & (
	| { readonly kind: 'raw'; readonly parameters: readonly SqliteValue[] }
	| { readonly kind: 'plan'; readonly parameters: Record<string, SqliteValue> }
	| {
			readonly kind: 'compiled';
			readonly parameters: Record<string, SqliteValue>;
			readonly rows: boolean;
			readonly savepoint?: true;
			readonly wildcardGuard?: SqliteWildcardGuard;
	  }
);

export type SqliteStatementResult<T> = { rows: T[]; rowCount: number };

type NativeResult =
	| { readonly kind: 'rows'; readonly rows: Record<string, SQLOutputValue>[] }
	| { readonly kind: 'positional'; readonly data: SqlitePositionalRows }
	| { readonly kind: 'count'; readonly count: number };

type StatementOutcome = { readonly inTransaction: boolean } & (
	| { readonly result: NativeResult }
	| { readonly error: unknown }
);

function stepStatement(
	database: DatabaseSync,
	request: SqliteStatement,
): NativeResult {
	if (request.kind === 'plan') {
		const statement = prepareSqliteMetadata(database, request.sql);
		return { kind: 'rows', rows: statement.all(request.parameters) };
	}
	const statement = database.prepare(request.sql);
	if (request.kind === 'raw') {
		statement.setReadBigInts(true);
		statement.setReturnArrays(false);
		return { kind: 'rows', rows: statement.all(...request.parameters) };
	}
	if (!request.rows) {
		const { changes } = statement.run(request.parameters);
		return { kind: 'count', count: Number(changes) };
	}
	statement.setReadBigInts(true);
	statement.setReturnArrays(true);
	const data = readSqliteRows(
		database,
		statement,
		request.wildcardGuard,
		request.parameters,
	);
	return { kind: 'positional', data };
}

const writeSavepoints = new WeakMap<
	DatabaseSync,
	{
		readonly begin: StatementSync;
		readonly release: StatementSync;
		readonly rollback: StatementSync;
	}
>();

export function forgetSqliteWriteSavepoints(database: DatabaseSync): void {
	writeSavepoints.delete(database);
}

function stepProtectedWrite(
	database: DatabaseSync,
	request: SqliteStatement,
): NativeResult {
	let savepoint = writeSavepoints.get(database);
	if (!savepoint) {
		savepoint = {
			begin: database.prepare('SAVEPOINT __dbsp_statement'),
			release: database.prepare('RELEASE __dbsp_statement'),
			rollback: database.prepare('ROLLBACK TO __dbsp_statement'),
		};
		writeSavepoints.set(database, savepoint);
	}
	savepoint.begin.run();
	try {
		const result = stepStatement(database, request);
		savepoint.release.run();
		return result;
	} catch (error) {
		if (database.isTransaction) {
			try {
				savepoint.rollback.run();
				savepoint.release.run();
			} catch (cleanup) {
				throw new SqliteConnectionCleanupError([error, cleanup]);
			}
		}
		throw error;
	}
}

/** Step the native statement and record the same handle's transaction state. */
export function executeSqliteStatement(
	database: DatabaseSync,
	request: SqliteStatement,
): StatementOutcome {
	let outcome: { result: NativeResult } | { error: unknown };
	try {
		const result =
			request.kind === 'compiled' && request.savepoint
				? stepProtectedWrite(database, request)
				: stepStatement(database, request);
		outcome = { result };
	} catch (error) {
		outcome = { error };
	}
	return { ...outcome, inTransaction: database.isTransaction };
}
