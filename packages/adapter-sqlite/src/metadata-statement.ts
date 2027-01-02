import type { DatabaseSync, StatementSync } from 'node:sqlite';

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
	return (
		prepareSqliteMetadata(database, 'PRAGMA main.journal_mode').get()
			?.journal_mode === 'off'
	);
}
