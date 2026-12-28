import { DatabaseSync } from 'node:sqlite';
import { type OwnedSqliteAdapter, ownedSqliteConnection } from '../adapter.js';
import {
	introspect as introspectNative,
	type SqliteIntrospectedModel,
} from './introspect.js';
import { restoreCatalogueData } from './model-transfer.js';
import type { SqliteSchemaOptions } from './sql.js';

export function introspect(
	database: DatabaseSync,
	options?: SqliteSchemaOptions,
): SqliteIntrospectedModel;
export function introspect<DB>(
	adapter: OwnedSqliteAdapter<DB>,
	options?: SqliteSchemaOptions,
): Promise<SqliteIntrospectedModel>;
export function introspect<DB>(
	database: DatabaseSync | OwnedSqliteAdapter<DB>,
	options?: SqliteSchemaOptions,
): SqliteIntrospectedModel | Promise<SqliteIntrospectedModel> {
	if (database instanceof DatabaseSync)
		return introspectNative(database, options);
	const connection = ownedSqliteConnection(database);
	const schema = options?.schema;
	const captured = schema === undefined ? {} : { schema };
	return connection.execute(undefined, async () =>
		restoreCatalogueData(await connection.port.call('catalogue', captured)),
	);
}
