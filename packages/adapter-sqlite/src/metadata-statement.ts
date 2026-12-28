import type { DatabaseSync, StatementSync } from 'node:sqlite';

/** Read SQLite metadata whose integers fit in a JavaScript number. */
export function prepareSqliteMetadata(
	database: DatabaseSync,
	sql: string,
): StatementSync {
	const statement = database.prepare(sql);
	statement.setReturnArrays(false);
	statement.setReadBigInts(false);
	return statement;
}
