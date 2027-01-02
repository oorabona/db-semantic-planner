import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { quoteIdentifier } from './schema/sql.js';

export function prepareSqliteStatement(
	database: DatabaseSync,
	sql: string,
	usesVectorDistances = false,
): StatementSync {
	try {
		return database.prepare(sql);
	} catch (error) {
		if (
			usesVectorDistances &&
			error instanceof Error &&
			'code' in error &&
			error.code === 'ERR_SQLITE_ERROR' &&
			/^no such function: vec_distance_(?:l2|cosine)$/.test(error.message)
		)
			throw new Error(
				'Load sqlite-vec on the SQLite connection before running typed vector distances.',
				{ cause: error },
			);
		throw error;
	}
}

/** Read SQLite metadata whose integers fit in a JavaScript number. */
export function prepareSqliteMetadata(
	database: DatabaseSync,
	sql: string,
	usesVectorDistances = false,
): StatementSync {
	const statement = prepareSqliteStatement(database, sql, usesVectorDistances);
	statement.setReturnArrays(false);
	statement.setReadBigInts(false);
	return statement;
}

/** Whether SQLite keeps nothing to undo the writes of a statement or a savepoint. */
export function lacksSqliteJournal(database: DatabaseSync): boolean {
	// A trigger can write in an attached database too.
	return prepareSqliteMetadata(database, 'PRAGMA database_list')
		.all()
		.some(({ name }) => {
			const pragma = `PRAGMA ${quoteIdentifier(String(name))}.journal_mode`;
			return (
				prepareSqliteMetadata(database, pragma).get()?.journal_mode === 'off'
			);
		});
}
