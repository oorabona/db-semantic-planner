import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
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
		statement,
		request.wildcardGuard,
		request.parameters,
	);
	return { kind: 'positional', data };
}

/** Step the native statement and record the same handle's transaction state. */
export function executeSqliteStatement(
	database: DatabaseSync,
	request: SqliteStatement,
): StatementOutcome {
	let outcome: { result: NativeResult } | { error: unknown };
	try {
		outcome = { result: stepStatement(database, request) };
	} catch (error) {
		outcome = { error };
	}
	return { ...outcome, inTransaction: database.isTransaction };
}
