import { DatabaseSync } from 'node:sqlite';

export {
	compareSchemata,
	type SqliteSchemaDiff,
	type SqliteSchemaRefusal,
} from './schema/compare.js';
export { generateDDL } from './schema/ddl.js';
export {
	introspect,
	type SqliteIntrospectedModel,
	type SqliteSchemaWarning,
	type SqliteTableFacts,
} from './schema/introspect.js';
export type { SqliteSchemaOptions } from './schema/sql.js';

/** Open a database that the caller owns and closes. */
export function openSqliteDatabase(path = ':memory:'): DatabaseSync {
	return new DatabaseSync(path, {
		enableForeignKeyConstraints: true,
		enableDoubleQuotedStringLiterals: false,
	});
}

export { createSqliteAdapter } from './adapter.js';
