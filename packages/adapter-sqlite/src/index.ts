import { DatabaseSync } from 'node:sqlite';

/** Open a database that the caller owns and closes. */
export function openSqliteDatabase(path = ':memory:'): DatabaseSync {
	return new DatabaseSync(path, {
		enableForeignKeyConstraints: true,
		enableDoubleQuotedStringLiterals: false,
	});
}

export { createSqliteAdapter } from './adapter.js';
