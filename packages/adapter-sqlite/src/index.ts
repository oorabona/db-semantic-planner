import type { DatabaseSync } from 'node:sqlite';
import { openNativeDatabase } from './native-open.js';

export { type Fts5SearchOptions, fts5Match, fts5Score } from './fts5.js';
export {
	compareSchemata,
	type SqliteSchemaDiff,
	type SqliteSchemaRefusal,
} from './schema/compare.js';
export { generateDDL } from './schema/ddl.js';
export type {
	SqliteIntrospectedModel,
	SqliteIntrospectionOptions,
	SqliteSchemaWarning,
	SqliteTableFacts,
} from './schema/introspect.js';
export { introspect } from './schema/introspect-adapter.js';
export { migrateSqlite } from './schema/migration.js';
export {
	type SqliteMigrateApplicationStep,
	type SqliteMigrateCheckResult,
	type SqliteMigrateDdlStep,
	type SqliteMigrateOptions,
	type SqliteMigratePlannedStep,
	type SqliteMigrateProgram,
	SqliteMigrateRefusalError,
	type SqliteMigrateResult,
	type SqliteMigrationLoss,
} from './schema/migration-types.js';
export type { SqliteSchemaOptions } from './schema/sql.js';
export { cosineDistance, l2Distance, rawDistance } from './vector-distance.js';

/** Open a database that the caller owns and closes. */
export function openSqliteDatabase(path = ':memory:'): DatabaseSync {
	return openNativeDatabase(path);
}

export {
	createSqliteAdapter,
	createSqliteCompileOnlyAdapter,
	type OwnedSqliteAdapter,
	type OwnedSqliteAdapterOptions,
} from './adapter.js';
