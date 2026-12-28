import type { DatabaseSync } from 'node:sqlite';
import { prepareSqliteMetadata } from './metadata-statement.js';
import { readSqliteRows, type SqliteReadProjection } from './read.js';
import type { SqliteValue } from './values/encode.js';

export type SqliteStatement = { readonly sql: string } & (
	| { readonly kind: 'raw'; readonly parameters: readonly SqliteValue[] }
	| { readonly kind: 'plan'; readonly parameters: Record<string, SqliteValue> }
	| {
			readonly kind: 'compiled';
			readonly parameters: Record<string, SqliteValue>;
			readonly projection: SqliteReadProjection | undefined;
	  }
);

export type SqliteStatementResult<T> = { rows: T[]; rowCount: number };

type StatementOutcome<T> = { readonly inTransaction: boolean } & (
	| { readonly result: SqliteStatementResult<T> }
	| { readonly error: unknown }
);

function stepStatement<T>(
	database: DatabaseSync,
	request: SqliteStatement,
): SqliteStatementResult<T> {
	if (request.kind === 'plan') {
		const statement = prepareSqliteMetadata(database, request.sql);
		const rows = statement.all(request.parameters) as T[];
		return { rows, rowCount: rows.length };
	}
	const statement = database.prepare(request.sql);
	if (request.kind === 'raw') {
		statement.setReadBigInts(true);
		statement.setReturnArrays(false);
		const rows = statement.all(...request.parameters) as T[];
		return { rows, rowCount: rows.length };
	}
	if (!request.projection) {
		const { changes } = statement.run(request.parameters);
		return { rows: [], rowCount: Number(changes) };
	}
	statement.setReadBigInts(true);
	statement.setReturnArrays(true);
	const rows = readSqliteRows<T>(
		statement,
		request.projection,
		request.parameters,
	);
	return { rows, rowCount: rows.length };
}

/** Step the native statement and record the same handle's transaction state. */
export function executeSqliteStatement<T>(
	database: DatabaseSync,
	request: SqliteStatement,
): StatementOutcome<T> {
	let outcome: { result: SqliteStatementResult<T> } | { error: unknown };
	try {
		outcome = { result: stepStatement<T>(database, request) };
	} catch (error) {
		outcome = { error };
	}
	return { ...outcome, inTransaction: database.isTransaction };
}
