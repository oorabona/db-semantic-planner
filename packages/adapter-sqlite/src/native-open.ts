import { DatabaseSync } from 'node:sqlite';

export function openNativeDatabase(
	path: string,
	timeout = 0,
	libraries: readonly string[] = [],
): DatabaseSync {
	const loadExtensions = libraries.length > 0;
	const database = new DatabaseSync(path, {
		allowExtension: loadExtensions,
		enableForeignKeyConstraints: true,
		enableDoubleQuotedStringLiterals: false,
		timeout,
	});
	if (!loadExtensions) return database;
	try {
		for (const library of libraries) database.loadExtension(library);
		database.enableLoadExtension(false);
		return database;
	} catch (error) {
		try {
			database.close();
		} catch (cleanup) {
			throw new AggregateError(
				[error, cleanup],
				'SQLite opening and cleanup failed.',
			);
		}
		throw error;
	}
}
