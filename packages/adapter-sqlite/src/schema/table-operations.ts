import type { DatabaseSync } from 'node:sqlite';
import type { IndexInfo } from '@dbsp/types';
import { sqliteLikePattern } from '../dialect.js';
import { prepareSqliteMetadata } from '../metadata-statement.js';
import {
	type ColumnRow,
	type ForeignKeyRow,
	type IndexRow,
	pragma,
	type TableRow,
} from './introspect.js';
import {
	isUniqueIndex,
	quoteIdentifier,
	readTriggerEvent,
	sqliteName,
} from './sql.js';

export type SqliteTableWrite =
	| { kind: 'truncate'; table: string; restartIdentity: boolean }
	| { kind: 'nullability'; table: string; column: string; notNull: boolean }
	| {
			kind: 'drop-index';
			index: string | IndexInfo;
			table?: string;
			ifExists: boolean;
	  };

type IndexDefinition = { name: string; tbl_name: string; sql: string | null };
type IndexMetadata = {
	type: string | null;
	name: string | null;
	tbl_name: string | null;
	sql: string | null;
};

// An SQLite authorizer may substitute NULL for catalogue fields.
const unreadIndex =
	"type IS NULL OR (type = 'index' AND (name IS NULL OR tbl_name IS NULL))";

function requireReadableIndexes<Row extends IndexMetadata>(
	rows: readonly Row[],
	context: string,
): asserts rows is readonly (Row & IndexDefinition & { type: string })[] {
	if (
		rows.some(
			({ type, name, tbl_name, sql }) =>
				type === null ||
				name === null ||
				tbl_name === null ||
				(type === 'index' &&
					sql === null &&
					!name.startsWith('sqlite_autoindex_')),
		)
	)
		throw new Error(`SQLite could not read the index catalogue ${context}.`);
}

function mainAddress(name: string): string {
	return `"main".${quoteIdentifier(name)}`;
}

function ordinaryTable(database: DatabaseSync, name: string): string {
	const normalized = sqliteName(name);
	const tables = pragma<TableRow>(database, 'table_list');
	if (!tables) throw new Error('SQLite did not expose the live table list.');
	const table = tables.find(
		(entry) => entry.type === 'table' && sqliteName(entry.name) === normalized,
	);
	if (!table || normalized.startsWith('sqlite_'))
		throw new Error(
			`Use an ordinary SQLite main table. No such table: ${quoteIdentifier(name)}.`,
		);
	return table.name;
}

function indexId({ name, tbl_name, sql }: IndexDefinition): string {
	return JSON.stringify([tbl_name, name, sql]);
}

export function listTableIndexes(
	database: DatabaseSync,
	table: string,
	pattern?: string,
): IndexInfo[] {
	const glob = pattern ? sqliteLikePattern(pattern, '\\', false) : null;
	const rows = prepareSqliteMetadata(
		database,
		`
		SELECT type, name, tbl_name, sql, rootpage FROM main.sqlite_schema
		WHERE ${unreadIndex} OR name IS NULL
			OR (type = 'table' AND name = ? COLLATE NOCASE)
			OR (type = 'index' AND tbl_name = ? COLLATE NOCASE AND (? IS NULL OR glob(?, name)))
		ORDER BY name
	`,
	).all(table, table, glob, glob) as unknown as readonly (IndexMetadata & {
		rootpage: number | null;
	})[];
	const context = `on ${quoteIdentifier(table)}`;
	requireReadableIndexes(rows, context);
	const owner = rows.find(({ type }) => type === 'table');
	if (owner?.rootpage === null)
		throw new Error(`SQLite could not read the table catalogue ${context}.`);
	if (!owner?.rootpage || sqliteName(table).startsWith('sqlite_'))
		throw new Error(
			`SQLite could not identify an ordinary main table named ${quoteIdentifier(table)}.`,
		);
	return rows.flatMap((row) => {
		if (row.type !== 'index') return [];
		const { name, sql } = row;
		return [
			{
				id: indexId(row),
				name,
				definition: sql ?? '',
				unique: sql === null || isUniqueIndex(sql),
				method: 'btree',
			},
		];
	});
}

function findIndex(
	database: DatabaseSync,
	name: string,
): IndexDefinition | undefined {
	const rows = prepareSqliteMetadata(
		database,
		`
		SELECT type, name, tbl_name, sql FROM main.sqlite_schema
		WHERE (${unreadIndex}) OR (type = 'index' AND name = ? COLLATE NOCASE)
	`,
	).all(name) as unknown as readonly IndexMetadata[];
	const context = `for ${quoteIdentifier(name)}`;
	requireReadableIndexes(rows, context);
	return rows[0];
}

export function tableIndexExists(
	database: DatabaseSync,
	table: string,
	name: string,
): boolean {
	const index = findIndex(database, name);
	return (
		index !== undefined && sqliteName(index.tbl_name) === sqliteName(table)
	);
}

function dropIndex(
	database: DatabaseSync,
	target: string | IndexInfo,
	table: string | undefined,
	ifExists: boolean,
): void {
	const name = typeof target === 'string' ? target : target.name;
	const index = findIndex(database, name);
	if (
		typeof target !== 'string' &&
		(!index ||
			target.id !== indexId(index) ||
			target.definition !== (index.sql ?? ''))
	)
		throw new Error(
			`SQLite index ${quoteIdentifier(name)} changed or disappeared. Call indexes.list() again.`,
		);
	if (!index) {
		if (ifExists) return;
		throw new Error(`No such SQLite index: ${quoteIdentifier(name)}.`);
	}
	if (table !== undefined && sqliteName(index.tbl_name) !== sqliteName(table))
		throw new Error(
			`SQLite index ${quoteIdentifier(name)} belongs to table ${quoteIdentifier(index.tbl_name)}.`,
		);
	if (index.sql === null)
		throw new Error(
			`SQLite index ${quoteIdentifier(name)} belongs to a constraint. Change the constraint with migrateSqlite().`,
		);
	database.exec(`DROP INDEX ${mainAddress(index.name)}`);
}

export function tableStorageBytes(
	database: DatabaseSync,
	table: string,
): number {
	const physical = ordinaryTable(database, table);
	const occupied = prepareSqliteMetadata(
		database,
		`
		SELECT 'main' AS database, name, type FROM main.sqlite_schema
		WHERE name IS NULL OR type IS NULL OR (name = 'dbstat' COLLATE NOCASE AND type IN ('table', 'view'))
		UNION ALL SELECT 'temp', name, type FROM temp.sqlite_schema
		WHERE name IS NULL OR type IS NULL OR (name = 'dbstat' COLLATE NOCASE AND type IN ('table', 'view'))
	`,
	).all();
	if (occupied.some(({ name, type }) => name === null || type === null))
		throw new Error('SQLite could not read the DBSTAT catalogue address.');
	if (occupied.length === 2)
		throw new Error(
			'SQLite storageSize() requires DBSTAT. Rename the dbstat table or view in main or temp.',
		);
	const address =
		occupied[0]?.database === 'temp' ? 'main.dbstat' : 'temp.dbstat';
	let bytes: unknown;
	try {
		bytes = prepareSqliteMetadata(
			database,
			`
			WITH names(name) AS (
				SELECT ?
				UNION ALL SELECT name FROM main.sqlite_schema WHERE type = 'index' AND tbl_name = ?
			)
			SELECT CASE WHEN EXISTS (SELECT 1 FROM main.sqlite_schema WHERE ${unreadIndex})
				THEN NULL ELSE sum(stat.pgsize) END AS bytes
			FROM names CROSS JOIN ${address}('main', 1) AS stat
			WHERE stat.name = names.name
		`,
		).get(physical, physical)?.bytes;
	} catch (error) {
		if (error instanceof Error && error.message === `no such table: ${address}`)
			throw new Error('SQLite storageSize() requires a build with DBSTAT.', {
				cause: error,
			});
		throw error;
	}
	if (typeof bytes !== 'number')
		throw new Error(
			`SQLite could not read storage for ${quoteIdentifier(physical)}.`,
		);
	return bytes;
}

function deleteDependencies(database: DatabaseSync, table: string): void {
	const normalized = sqliteName(table);
	const triggers = prepareSqliteMetadata(
		database,
		`
		SELECT 'main' AS scope, type, name, tbl_name, sql FROM main.sqlite_schema WHERE type = 'trigger' OR type IS NULL
		UNION ALL SELECT 'temp', type, name, tbl_name, sql FROM temp.sqlite_schema WHERE type = 'trigger' OR type IS NULL
	`,
	).all() as {
		scope: string;
		type: string | null;
		name: string | null;
		tbl_name: string | null;
		sql: string | null;
	}[];
	let updateTrigger: string | undefined;
	for (const trigger of triggers) {
		if (
			trigger.type !== 'trigger' ||
			trigger.name === null ||
			trigger.tbl_name === null
		)
			throw new Error(
				`SQLite could not verify the live trigger inventory before truncating ${quoteIdentifier(table)}.`,
			);
		if (sqliteName(trigger.tbl_name) !== normalized) continue;
		const event = trigger.sql ? readTriggerEvent(trigger.sql) : undefined;
		if (
			trigger.scope === 'temp' &&
			event?.ownerSchema !== undefined &&
			event.ownerSchema !== 'main'
		)
			continue;
		if (!event)
			throw new Error(
				`SQLite could not verify trigger ${quoteIdentifier(trigger.name)} before truncating ${quoteIdentifier(table)}.`,
			);
		if (event.type === 'delete')
			throw new Error(
				`SQLite cannot truncate ${quoteIdentifier(table)} with DELETE trigger ${quoteIdentifier(trigger.name)}. Use an explicit DELETE.`,
			);
		if (event.type === 'update') updateTrigger ??= trigger.name;
	}
	const tables = pragma<TableRow>(database, 'table_list');
	if (!tables)
		throw new Error('SQLite did not expose tables for the truncate check.');
	for (const { name, type } of tables) {
		if (type !== 'table' || sqliteName(name).startsWith('sqlite_')) continue;
		const keys = pragma<ForeignKeyRow>(database, 'foreign_key_list', name);
		if (!keys)
			throw new Error(
				`SQLite did not expose foreign keys of ${quoteIdentifier(name)}.`,
			);
		const incoming = keys.filter((key) => sqliteName(key.table) === normalized);
		if (incoming.length && sqliteName(name) !== normalized)
			throw new Error(
				`SQLite cannot truncate ${quoteIdentifier(table)} with a foreign key from ${quoteIdentifier(name)}. Use an explicit DELETE.`,
			);
		if (updateTrigger === undefined) continue;
		const updateAction = incoming.find(
			(key) => key.on_delete === 'SET NULL' || key.on_delete === 'SET DEFAULT',
		);
		if (updateAction)
			throw new Error(
				`SQLite cannot truncate ${quoteIdentifier(table)} because ON DELETE ${updateAction.on_delete} can fire UPDATE trigger ${quoteIdentifier(updateTrigger)}. Use an explicit DELETE.`,
			);
	}
}

function truncate(
	database: DatabaseSync,
	table: string,
	restartIdentity: boolean,
): void {
	deleteDependencies(database, table);
	database.exec(`DELETE FROM ${mainAddress(table)}`);
	if (!restartIdentity) return;
	const tables = prepareSqliteMetadata(
		database,
		`SELECT name, type FROM main.sqlite_schema
		WHERE name IS NULL OR type IS NULL OR (name = 'sqlite_sequence' AND type = 'table')`,
	).all();
	if (tables.some(({ name, type }) => name === null || type === null))
		throw new Error('SQLite could not read the sequence catalogue.');
	if (tables.length === 0) return;
	const rows = prepareSqliteMetadata(
		database,
		'SELECT name FROM main.sqlite_sequence WHERE name = ? OR name IS NULL',
	).all(table);
	if (rows.some(({ name }) => name === null))
		throw new Error('SQLite could not read the sequence names.');
	const reset = database.prepare(
		'DELETE FROM main.sqlite_sequence WHERE name = ?',
	);
	reset.setReadBigInts(true);
	if (BigInt(reset.run(table).changes) !== BigInt(rows.length))
		throw new Error(
			`SQLite could not reset the sequence for ${quoteIdentifier(table)}.`,
		);
}

function readNullability(
	database: DatabaseSync,
	table: string,
	column: string,
): ColumnRow & { notNull: boolean } {
	const columns = pragma<ColumnRow>(database, 'table_xinfo', table);
	if (!columns)
		throw new Error(
			`SQLite did not expose columns of ${quoteIdentifier(table)}.`,
		);
	const field = columns.find(
		({ name }) => sqliteName(name) === sqliteName(column),
	);
	if (!field)
		throw new Error(
			`No such SQLite column: ${quoteIdentifier(table)}.${quoteIdentifier(column)}.`,
		);
	const primary = columns.filter(({ pk }) => pk > 0);
	const rowid =
		field.pk > 0 &&
		primary.length === 1 &&
		sqliteName(field.type) === 'integer';
	const indexes = rowid
		? pragma<IndexRow>(database, 'index_list', table)
		: undefined;
	if (rowid && !indexes)
		throw new Error('SQLite did not expose the primary-key index.');
	return {
		...field,
		notNull:
			field.notnull === 1 ||
			(rowid && indexes?.every(({ origin }) => origin !== 'pk') === true),
	};
}

export function executeTableWrite(
	database: DatabaseSync,
	action: SqliteTableWrite,
): void {
	if (!database.isTransaction)
		throw new Error(
			'SQLite table helpers require an active write transaction.',
		);
	if (action.kind === 'drop-index') {
		dropIndex(database, action.index, action.table, action.ifExists);
		return;
	}
	const table = ordinaryTable(database, action.table);
	if (action.kind === 'truncate') {
		truncate(database, table, action.restartIdentity);
		return;
	}
	const column = readNullability(database, table, action.column);
	if (column.notNull === action.notNull) return;
	database.exec(
		`ALTER TABLE ${mainAddress(table)} ALTER COLUMN ${quoteIdentifier(column.name)} ${action.notNull ? 'SET' : 'DROP'} NOT NULL`,
	);
	if (readNullability(database, table, column.name).notNull !== action.notNull)
		throw new Error(
			`SQLite could not change the nullability of ${quoteIdentifier(table)}.${quoteIdentifier(column.name)}. Use migrateSqlite().`,
		);
}
