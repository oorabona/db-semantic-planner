import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { SqliteConnectionCleanupError } from './driver-errors.js';
import {
	lacksSqliteJournal,
	prepareSqliteMetadata,
	prepareSqliteStatement,
} from './metadata-statement.js';
import {
	readSqliteRows,
	type SqlitePositionalRows,
	type SqliteReadProjection,
	type SqliteWildcardGuard,
	sqliteRowDecoder,
	sqliteWildcardGuard,
} from './read.js';
import {
	afterStatementTrivia,
	configurationHasStatementTail,
} from './schema/sql.js';
import type { SqliteValue } from './values/encode.js';
import { isWellFormedText } from './values/json.js';

type SqliteSingleStatement = { readonly sql: string } & (
	| {
			readonly kind: 'raw';
			readonly parameters: readonly SqliteValue[];
			readonly describe?: true;
	  }
	| { readonly kind: 'ddl' }
	| {
			readonly kind: 'plan';
			readonly parameters: Record<string, SqliteValue>;
			readonly usesVectorDistances?: true;
	  }
	| {
			readonly kind: 'compiled';
			readonly parameters: Record<string, SqliteValue>;
			readonly rows: boolean;
			readonly savepoint?: true;
			readonly wildcardGuard?: SqliteWildcardGuard;
			readonly usesVectorDistances?: true;
	  }
);

export interface SqliteMixedInsert {
	readonly kind: 'mixed-insert';
	readonly sql: string;
	readonly steps: readonly {
		readonly sql: string;
		readonly parameters: Record<string, SqliteValue>;
	}[];
	readonly projection?: SqliteReadProjection;
	/** Give one row for each step: null for a step that wrote none, where it can. */
	readonly matchInput?: 'inserted' | 'maybe skipped' | undefined;
}

export type SqliteStatement = SqliteSingleStatement | SqliteMixedInsert;

export type SqliteStatementResult<T> = {
	rows: T[];
	rowCount: number;
	columns?: readonly string[];
	columnValues?: SQLOutputValue[][];
};

type NativeResult =
	| { readonly kind: 'rows'; readonly rows: Record<string, SQLOutputValue>[] }
	| {
			readonly kind: 'described-raw';
			readonly columns: readonly string[];
			readonly rows: SQLOutputValue[][];
	  }
	| { readonly kind: 'positional'; readonly data: SqlitePositionalRows }
	| { readonly kind: 'count'; readonly count: number };

type StatementOutcome = { readonly inTransaction: boolean } & (
	| { readonly result: NativeResult }
	| { readonly error: unknown }
);

function executeDdl(database: DatabaseSync, sql: string): void {
	const command = sql.slice(afterStatementTrivia(sql));
	if (
		!isWellFormedText(sql) ||
		!/^(?:CREATE|ALTER|DROP)(?![\w$\u0080-\uFFFF])/i.test(command)
	)
		throw new Error('Use CREATE, ALTER or DROP for SQLite executeDDL().');
	// Some SQLite commands change connection state during prepare. Only prepare
	// the admitted statement and inspect its remaining text without preparing it.
	const statement = database.prepare(sql);
	const source = statement.sourceSQL;
	if (
		!sql.startsWith(source) ||
		afterStatementTrivia(sql, source.length) !== sql.length
	)
		throw new Error('SQLite executeDDL() accepts one schema statement.');
	statement.setReadBigInts(true);
	statement.run();
}

/** Prepare one statement of the caller, whose integers are read as bigints. */
export function prepareRawStatement(
	database: DatabaseSync,
	sql: string,
): StatementSync {
	const tailError = 'SQLite raw SQL accepts one statement at a time.';
	if (configurationHasStatementTail(sql)) throw new Error(tailError);
	const statement = prepareSqliteStatement(database, sql);
	const source = statement.sourceSQL;
	if (
		!sql.startsWith(source) ||
		afterStatementTrivia(sql, source.length) !== sql.length
	) {
		(statement as { close?(): void }).close?.();
		throw new Error(tailError);
	}
	statement.setReadBigInts(true);
	return statement;
}

function stepStatement(
	database: DatabaseSync,
	request: SqliteSingleStatement,
): NativeResult {
	if (request.kind === 'ddl') {
		executeDdl(database, request.sql);
		return { kind: 'count', count: 0 };
	}
	if (request.kind === 'plan') {
		const statement = prepareSqliteMetadata(
			database,
			request.sql,
			request.usesVectorDistances,
		);
		return { kind: 'rows', rows: statement.all(request.parameters) };
	}
	if (request.kind === 'raw') {
		const statement = prepareRawStatement(database, request.sql);
		if (request.describe) {
			statement.setReturnArrays(true);
			const rows = statement.all(
				...request.parameters,
			) as unknown as SQLOutputValue[][];
			return {
				kind: 'described-raw',
				columns: statement.columns().map(({ name }) => name),
				rows,
			};
		}
		statement.setReturnArrays(false);
		return { kind: 'rows', rows: statement.all(...request.parameters) };
	}
	const statement = prepareSqliteStatement(
		database,
		request.sql,
		request.usesVectorDistances,
	);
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

function stepMixedInsert(
	database: DatabaseSync,
	request: SqliteMixedInsert,
): NativeResult {
	const { projection, matchInput } = request;
	if (!projection) {
		let count = 0;
		for (const { sql, parameters } of request.steps)
			count += Number(database.prepare(sql).run(parameters).changes);
		return { kind: 'count', count };
	}
	if (matchInput && lacksSqliteJournal(database))
		throw new Error(
			'returning({ matchInput }): SQLite cannot undo a refused write under journal_mode = off. Use another journal mode.',
		);
	const wildcard = sqliteWildcardGuard(projection);
	const rows: unknown[] = [];
	let columns: SqlitePositionalRows['columns'] | undefined;
	let decode: ReturnType<typeof sqliteRowDecoder> | undefined;
	for (const { sql, parameters } of request.steps) {
		const statement = database.prepare(sql);
		statement.setReadBigInts(true);
		statement.setReturnArrays(true);
		const data = readSqliteRows(database, statement, wildcard, parameters);
		if (columns && !isDeepStrictEqual(columns, data.columns))
			throw new Error(
				'The SQLite RETURNING columns changed during the insert.',
			);
		columns ??= data.columns;
		decode ??= sqliteRowDecoder(columns, projection);
		for (const row of data.rows) {
			decode(row);
			rows.push(row);
		}
		if (!matchInput || data.rows.length) continue;
		if (matchInput === 'inserted')
			throw new Error(
				`returning({ matchInput }): input row ${rows.length + 1} has no inserted row. A trigger or a conflict rule of the table ignored it.`,
			);
		rows.push(null);
	}
	if (!columns)
		throw new Error('A mixed SQLite insert requires at least one statement.');
	// The caller decodes the positional cells again to produce its local value types.
	return { kind: 'positional', data: { columns, rows } };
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
	step: () => NativeResult,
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
		const result = step();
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
			request.kind === 'mixed-insert'
				? stepProtectedWrite(database, () => stepMixedInsert(database, request))
				: request.kind === 'compiled' && request.savepoint
					? stepProtectedWrite(database, () => stepStatement(database, request))
					: stepStatement(database, request);
		outcome = { result };
	} catch (error) {
		outcome = { error };
	}
	return { ...outcome, inTransaction: database.isTransaction };
}
