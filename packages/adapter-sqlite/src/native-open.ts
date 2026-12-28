import { DatabaseSync } from 'node:sqlite';

export function openNativeDatabase(path: string, timeout = 0): DatabaseSync {
	return new DatabaseSync(path, {
		enableForeignKeyConstraints: true,
		enableDoubleQuotedStringLiterals: false,
		timeout,
	});
}
