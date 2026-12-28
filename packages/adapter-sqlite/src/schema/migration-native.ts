import type { DatabaseSync } from 'node:sqlite';
import { SqliteMigrateRefusalError } from './migration-types.js';
import { quoteIdentifier } from './sql.js';

export function assertSafeMigrationWrite(
	database: DatabaseSync,
	rebuilding: boolean,
): void {
	const foreignKeys = database
		.prepare('PRAGMA foreign_keys')
		.get()?.foreign_keys;
	const ignoreChecks = database
		.prepare('PRAGMA ignore_check_constraints')
		.get()?.ignore_check_constraints;
	const journal = database
		.prepare('PRAGMA main.journal_mode')
		.get()?.journal_mode;
	if (
		(foreignKeys !== (rebuilding ? 0 : 1) &&
			foreignKeys !== (rebuilding ? 0n : 1n)) ||
		(ignoreChecks !== 0 && ignoreChecks !== 0n) ||
		typeof journal !== 'string' ||
		journal.toLowerCase() === 'off'
	)
		throw new SqliteMigrateRefusalError(
			'unsafe-connection',
			'Run SQLite migrations with foreign keys, CHECK constraints and journaling enabled.',
		);
}

export function verifyMigrationForeignKeys(
	database: DatabaseSync,
	rebuilding: boolean,
): void {
	const statement = database.prepare('PRAGMA main.foreign_key_check');
	const names = statement
		.columns()
		.map(({ name }) => name)
		.join(',');
	if (names !== 'table,rowid,parent,fkid')
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			'Could not verify SQLite foreign keys before commit.',
		);
	statement.setReadBigInts(true);
	const violation = statement.get();
	if (typeof violation?.table === 'string') {
		const key =
			rebuilding &&
			typeof violation.parent === 'string' &&
			typeof violation.fkid === 'bigint'
				? `foreign key ${violation.fkid} referencing ${quoteIdentifier(violation.parent)}`
				: undefined;
		const remedy = rebuilding
			? ' Write the child effects explicitly before commit.'
			: ' Correct the referenced rows and retry.';
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			`Foreign-key check failed on SQLite table ${quoteIdentifier(violation.table)}${key ? ` (${key})` : ''}.${remedy}`,
			{ table: violation.table, ...(key && { object: key }) },
		);
	}
}
