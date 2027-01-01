import { DatabaseSync } from 'node:sqlite';
import { type OwnedSqliteAdapter, ownedSqliteConnection } from '../adapter.js';
import type {
	SqliteIntrospectedModel,
	SqliteIntrospectionOptions,
} from './introspect.js';
import { introspectWithReceiptOption } from './migration-steps.js';
import { restoreCatalogueData } from './model-transfer.js';

export function introspect(
	database: DatabaseSync,
	options?: SqliteIntrospectionOptions,
): SqliteIntrospectedModel;
export function introspect<DB>(
	adapter: OwnedSqliteAdapter<DB>,
	options?: SqliteIntrospectionOptions,
): Promise<SqliteIntrospectedModel>;
export function introspect<DB>(
	database: DatabaseSync | OwnedSqliteAdapter<DB>,
	options?: SqliteIntrospectionOptions,
): SqliteIntrospectedModel | Promise<SqliteIntrospectedModel> {
	if (database instanceof DatabaseSync)
		return introspectWithReceiptOption(database, options);
	const connection = ownedSqliteConnection(database);
	const schema = options?.schema;
	const captured: SqliteIntrospectionOptions = {
		...(schema !== undefined && { schema }),
		...(options?.omitMigrationReceipts && { omitMigrationReceipts: true }),
	};
	return connection.execute(undefined, async () =>
		restoreCatalogueData(await connection.port.call('catalogue', captured)),
	);
}
