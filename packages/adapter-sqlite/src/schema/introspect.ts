import type { DatabaseSync } from 'node:sqlite';
import { ModelIRImpl } from '@dbsp/core';
import type {
	ColumnIR,
	EnumIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	OnDeleteAction,
	TableIR,
} from '@dbsp/types';
import { prepareSqliteMetadata } from '../metadata-statement.js';
import { classifySqliteColumn } from '../values/column-type.js';
import { enumDeclaration } from '../values/enum.js';
import { readDefault } from './defaults.js';
import {
	keySignature,
	quoteText,
	readPartialIndex,
	readTableSql,
	requireMain,
	type SqliteSchemaOptions,
	sqliteName,
} from './sql.js';
import {
	columnStorage,
	guardName,
	readColumnType,
	readEnumCheck,
} from './storage.js';

export interface TableRow {
	readonly name: string;
	readonly type: string;
	readonly wr: number;
	readonly strict: number;
}

export interface ColumnRow {
	readonly name: string;
	readonly type: string;
	readonly notnull: number;
	readonly dflt_value: string | null;
	readonly pk: number;
	readonly hidden: number;
}

export interface IndexRow {
	readonly name: string;
	readonly origin: 'c' | 'pk' | 'u';
	readonly unique: number;
	readonly partial: number;
}

export interface IndexTerm {
	readonly name: string | null;
	readonly cid: number;
	readonly seqno: number;
	readonly coll: string;
	readonly desc: number;
	readonly key: number;
}

export interface ForeignKeyRow {
	readonly id: number;
	readonly seq: number;
	readonly table: string;
	readonly from: string;
	readonly to: string | null;
	readonly on_delete: OnDeleteAction;
	readonly on_update: OnDeleteAction;
}

export interface SqliteSchemaWarning {
	readonly table: string;
	readonly object?: string;
	readonly reason: string;
	readonly advisory?: true;
}

export interface SqliteIntrospectionOptions extends SqliteSchemaOptions {
	/** Omit the adapter's recognized migration receipt inventory. */
	readonly omitMigrationReceipts?: true;
}

export interface SqliteTableFacts {
	readonly strict: boolean;
	readonly withoutRowid: boolean;
	readonly sql: string | undefined;
	readonly columns: ReadonlyMap<
		string,
		{ readonly declaredType: string; readonly defaultSql: string | null }
	>;
	readonly storageChecks: ReadonlyMap<string, string>;
	readonly anonymousChecks: ReadonlySet<string>;
	/** Absent when the table's enum declarations could not be inspected. */
	readonly enumColumns?: ReadonlyMap<string, EnumIR>;
	readonly rowidGeneration?: 'rowid' | 'autoincrement';
}

export interface SqliteIntrospectedModel extends ModelIR {
	readonly sqlite: ReadonlyMap<string, SqliteTableFacts>;
	readonly warnings: readonly SqliteSchemaWarning[];
	readonly objects: readonly SqliteCatalogueObject[];
	/** A null entry means the connection did not expose a foreign-key inventory. */
	readonly foreignKeyReferences: ReadonlyMap<string, readonly string[] | null>;
}

export interface SqliteCatalogueObject {
	readonly type: 'table' | 'view' | 'index';
	readonly name: string;
	readonly table: string;
	readonly nativeTableKind?: 'virtual' | 'shadow';
}

export const ENUM_DISAGREEMENT =
	'SQLite enum CHECKs disagree on the ordered label list';

const SAVEPOINT = 'dbsp_introspect_schema';

/** Read the main catalogue in one snapshot on the supplied connection. */
export function introspect(
	database: DatabaseSync,
	options: SqliteSchemaOptions = {},
	excludedTable?: () => string | undefined,
): SqliteIntrospectedModel {
	requireMain(options);
	const restoreDeferred =
		!database.isTransaction &&
		prepareSqliteMetadata(database, 'PRAGMA defer_foreign_keys').get()
			?.defer_foreign_keys === 1;
	// Refuse before entering a transaction if the caller's authorizer would
	// prevent re-enabling a setting that the outermost RELEASE resets.
	if (restoreDeferred) database.exec('PRAGMA defer_foreign_keys = ON');
	database.exec(`SAVEPOINT ${SAVEPOINT}`);
	let result: SqliteIntrospectedModel;
	try {
		result = readCatalogue(database, excludedTable?.());
		database.exec(`RELEASE ${SAVEPOINT}`);
	} catch (error) {
		const errors = [error];
		try {
			database.exec(`ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT}`);
		} catch (cleanup) {
			errors.push(cleanup);
		}
		if (restoreDeferred) {
			try {
				database.exec('PRAGMA defer_foreign_keys = ON');
			} catch (restoration) {
				errors.push(restoration);
			}
		}
		if (errors.length > 1)
			throw new AggregateError(
				errors,
				'SQLite catalogue read and cleanup failed',
			);
		throw error;
	}
	if (restoreDeferred) database.exec('PRAGMA defer_foreign_keys = ON');
	return result;
}

const SQLITE_AUTH = 23;

export function pragma<Row>(
	database: DatabaseSync,
	name:
		| 'table_list'
		| 'table_xinfo'
		| 'index_list'
		| 'index_xinfo'
		| 'foreign_key_list',
	object?: string,
): Row[] | undefined {
	// SQLite PRAGMA syntax takes a literal rather than a parameter. A table
	// named pragma_table_xinfo can shadow the table-valued alternative.
	const argument = object === undefined ? '' : `(${quoteText(object)})`;
	try {
		const statement = prepareSqliteMetadata(
			database,
			`PRAGMA main.${name}${argument}`,
		);
		if (statement.columns().length !== 0)
			return statement.all() as unknown as Row[];
	} catch (error) {
		if (
			!(
				error instanceof Error &&
				'errcode' in error &&
				error.errcode === SQLITE_AUTH
			)
		)
			throw error;
	}
	return undefined;
}

function readCatalogue(
	database: DatabaseSync,
	excludedTable?: string,
): SqliteIntrospectedModel {
	const excluded = (name: string) =>
		excludedTable !== undefined && sqliteName(name) === excludedTable;
	const objects: SqliteCatalogueObject[] = [];
	const sql = new Map<string, string>();
	for (const { type, name, tbl_name, sql: definition } of prepareSqliteMetadata(
		database,
		"SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE type IN ('table', 'view', 'index') ORDER BY name",
	).all()) {
		if (
			(type !== 'table' && type !== 'view' && type !== 'index') ||
			typeof name !== 'string' ||
			typeof tbl_name !== 'string'
		) {
			throw new Error(
				'SQLite catalogue did not expose object names and owners',
			);
		}
		if (excluded(tbl_name)) continue;
		objects.push({ type, name, table: tbl_name });
		if (typeof definition === 'string') sql.set(name, definition);
	}
	const foreignKeyReferences = new Map<string, readonly string[] | null>();
	const foreignKeyRows = new Map<string, ForeignKeyRow[]>();
	const warnings: SqliteSchemaWarning[] = [];
	for (const object of objects) {
		if (
			object.type !== 'table' ||
			sqliteName(object.name).startsWith('sqlite_')
		)
			continue;
		const rows = pragma<ForeignKeyRow>(
			database,
			'foreign_key_list',
			object.name,
		);
		if (rows === undefined) {
			foreignKeyReferences.set(object.name, null);
			warnings.push({
				table: object.name,
				reason: 'SQLite did not expose the foreign-key inventory',
			});
			continue;
		}
		foreignKeyRows.set(object.name, rows);
		foreignKeyReferences.set(object.name, [
			...new Set(rows.map((row) => row.table)),
		]);
	}
	const nativeTables = pragma<TableRow>(database, 'table_list');
	const nativeKinds = new Map(
		nativeTables?.map(({ name, type }) => [name, type]),
	);
	const tables = new Map<string, TableIR>();
	const keyTables = new Map<string, TableIR>();
	const sqlite = new Map<string, SqliteTableFacts>();
	const enums = new Map<string, EnumIR>();
	const enumTables = new Map<string, Set<string>>();
	const inconsistentEnums = new Set<string>();
	if (nativeTables === undefined) {
		for (const { name, type } of objects) {
			if (type === 'table' && !sqliteName(name).startsWith('sqlite_'))
				warnings.push({
					table: name,
					reason: 'SQLite did not expose the table inventory',
				});
		}
	}
	const keyFacts = new Map<string, TableKeyFacts>();
	for (const table of (nativeTables ?? []).sort((left, right) =>
		left.name < right.name ? -1 : Number(left.name > right.name),
	)) {
		if (
			table.type === 'view' ||
			table.type === 'shadow' ||
			excluded(table.name) ||
			sqliteName(table.name).startsWith('sqlite_')
		) {
			continue;
		}
		const warn = (reason: string, object?: string, advisory?: true) =>
			warnings.push({
				table: table.name,
				...(object === undefined ? {} : { object }),
				reason,
				...(advisory && { advisory }),
			});
		const text = sql.get(table.name);
		const storageChecks = new Map<string, string>();
		const anonymousChecks = new Set<string>();
		const nativeColumns = pragma<ColumnRow>(
			database,
			'table_xinfo',
			table.name,
		);
		if (nativeColumns === undefined) {
			warn('SQLite did not expose the column inventory');
			continue;
		}
		let facts: SqliteTableFacts = {
			strict: table.strict === 1,
			withoutRowid: table.wr === 1,
			sql: text,
			columns: new Map(
				nativeColumns.map((column) => [
					column.name,
					{ declaredType: column.type, defaultSql: column.dflt_value },
				]),
			),
			storageChecks,
			anonymousChecks,
		};
		sqlite.set(table.name, facts);
		if (
			table.type !== 'table' ||
			text === undefined ||
			nativeColumns.length === 0
		) {
			warn(`Unsupported or unread SQLite table form: ${table.type}`);
			continue;
		}
		if (facts.strict) warn('This table is STRICT.', undefined, true);
		if (facts.withoutRowid)
			warn('This table is WITHOUT ROWID.', undefined, true);
		let clauses: ReturnType<typeof readTableSql>;
		try {
			clauses = readTableSql(text);
		} catch (error) {
			warn(error instanceof Error ? error.message : String(error));
			continue;
		}
		for (const { reason, object } of clauses.unread) warn(reason, object);
		const enumColumns = readEnumColumns(nativeColumns, clauses, warn);
		facts = {
			...facts,
			...(enumColumns && {
				enumColumns: new Map(
					[...enumColumns].map(([column, { definition }]) => [
						column,
						definition,
					]),
				),
			}),
		};
		sqlite.set(table.name, facts);
		for (const { definition } of enumColumns?.values() ?? []) {
			const seen = enumTables.get(definition.name) ?? new Set<string>();
			seen.add(table.name);
			enumTables.set(definition.name, seen);
			const previous = enums.get(definition.name);
			if (previous === undefined) enums.set(definition.name, definition);
			else if (
				previous.values.length !== definition.values.length ||
				previous.values.some(
					(label, index) => label !== definition.values[index],
				)
			)
				inconsistentEnums.add(definition.name);
		}
		for (const { object, policy, ignored } of clauses.conflictPolicies)
			warn(
				ignored === 'CHECK'
					? `This CHECK declares ON CONFLICT ${policy}. SQLite ignores it on CHECK constraints.`
					: ignored === 'NULL'
						? `This NULL clause declares ON CONFLICT ${policy}. SQLite ignores it on NULL clauses.`
						: `This constraint uses ON CONFLICT ${policy}.`,
				object,
				true,
			);
		const indexList = pragma<IndexRow>(database, 'index_list', table.name);
		if (indexList === undefined)
			warn('SQLite did not expose the index inventory');
		const allIndexes = indexList ?? [];
		const primaryKey = nativeColumns
			.filter((column) => column.pk > 0)
			.sort((left, right) => left.pk - right.pk)
			.map((column) => column.name);
		const rowid =
			indexList !== undefined &&
			!facts.withoutRowid &&
			primaryKey.length === 1 &&
			nativeColumns.some(
				(column) => column.pk === 1 && sqliteName(column.type) === 'integer',
			) &&
			!allIndexes.some((index) => index.origin === 'pk');
		if (rowid) {
			sqlite.set(table.name, {
				...facts,
				rowidGeneration: clauses.autoincrement ? 'autoincrement' : 'rowid',
			});
			if (!clauses.autoincrement)
				warn(
					'This INTEGER PRIMARY KEY uses native rowid generation.',
					primaryKey[0],
					true,
				);
		} else if (indexList !== undefined && clauses.autoincrement) {
			warn('AUTOINCREMENT does not match an observed INTEGER rowid key');
		}
		const result = readIndexes(database, allIndexes, sql, warn);
		const comparablePrimaryKey =
			indexList === undefined || result.unreadPrimaryKey ? [] : primaryKey;
		if (
			clauses.uniqueClauses >
			allIndexes.filter((index) => index.origin === 'u').length
		) {
			warn(
				'Some UNIQUE constraints share an index and could not be represented',
			);
		}
		const columns: ColumnIR[] = [];
		const expectedGuards = new Map<string, string>();
		let complete = true;
		for (const column of nativeColumns) {
			const read = readColumnType(column.type);
			if (read === undefined || column.hidden !== 0) {
				warn(
					column.hidden !== 0
						? 'Generated or hidden column is unsupported'
						: `Unsupported declared SQLite type ${JSON.stringify(column.type)}`,
					column.name,
				);
				complete = false;
				continue;
			}
			// SQLite fills this key by itself, with or without AUTOINCREMENT.
			const generated =
				comparablePrimaryKey.length > 0 && rowid && column.pk === 1;
			const observedEnum = enumColumns?.get(column.name);
			const enumType = observedEnum?.definition;
			const definition: ColumnIR = {
				name: column.name,
				...read,
				...(enumType && {
					originalDbType: enumDeclaration(enumType.name),
					originalDbTypeSchemaScope: 'target',
				}),
				nullable: column.notnull === 0 && !(rowid && column.pk === 1),
				...(generated && { autoIncrement: true }),
				...(result.uniqueColumns.has(column.name) && { unique: true }),
			};
			try {
				const storageType = enumType
					? { kind: 'enum' as const, definition: enumType }
					: classifySqliteColumn(definition);
				const guard = columnStorage(storageType, column.name).guard;
				if (observedEnum)
					expectedGuards.set(
						sqliteName(observedEnum.name),
						observedEnum.expression,
					);
				else if (guard !== undefined)
					expectedGuards.set(
						sqliteName(guardName(column.name, storageType)),
						`CHECK (${guard})`,
					);
				columns.push(
					// SQLite never uses a default on a key that it fills.
					column.dflt_value === null || generated
						? definition
						: {
								...definition,
								default: readDefault(column.dflt_value, storageType),
							},
				);
			} catch (error) {
				warn(
					error instanceof Error ? error.message : String(error),
					column.name,
				);
				complete = false;
			}
		}
		const checkConstraints = readChecks(
			clauses.checks,
			expectedGuards,
			storageChecks,
			anonymousChecks,
			warn,
		);
		keyFacts.set(table.name, {
			columns: new Map(columns.map(({ name }) => [sqliteName(name), name])),
			collatedColumns: clauses.collatedColumns,
			unreadForeignKeys: clauses.unreadForeignKeys,
		});
		const definition: TableIR = {
			name: table.name,
			columns,
			...(comparablePrimaryKey.length !== 0 && {
				primaryKey:
					comparablePrimaryKey.length === 1
						? comparablePrimaryKey[0]
						: comparablePrimaryKey,
			}),
			foreignKeys: [],
			indexes: result.indexes,
			...(result.uniqueConstraints.length !== 0 && {
				uniqueConstraints: result.uniqueConstraints,
			}),
			...(checkConstraints.length !== 0 && { checkConstraints }),
		};
		keyTables.set(table.name, definition);
		if (complete) tables.set(table.name, definition);
	}
	const names = new Map(
		[...keyTables.keys()].map((name) => [sqliteName(name), name]),
	);
	const external = new Set<string>();
	for (const [name, table] of tables) {
		const foreignKeys = readForeignKeys(
			foreignKeyRows.get(name) ?? [],
			table,
			keyTables,
			names,
			keyFacts,
			warnings,
		);
		for (const { references } of foreignKeys)
			if (!tables.has(references.table)) external.add(references.table);
		tables.set(name, { ...table, foreignKeys });
	}
	for (const name of inconsistentEnums) {
		enums.delete(name);
		for (const table of enumTables.get(name) ?? []) {
			warnings.push({
				table,
				object: name,
				reason: ENUM_DISAGREEMENT,
			});
		}
	}
	return Object.assign(
		new ModelIRImpl(
			tables,
			new Map(),
			enums.size === 0 ? undefined : enums,
			undefined,
			undefined,
			external,
		),
		{
			sqlite,
			warnings,
			objects: objects.map((object): SqliteCatalogueObject => {
				const nativeTableKind = nativeKinds.get(object.name);
				return object.type === 'table' &&
					(nativeTableKind === 'virtual' || nativeTableKind === 'shadow')
					? { ...object, nativeTableKind }
					: object;
			}),
			foreignKeyReferences,
		},
	);
}

type Warn = (reason: string, object?: string) => void;

type ObservedEnumColumn = {
	readonly name: string;
	readonly expression: string;
	readonly definition: EnumIR;
};

function readEnumColumns(
	columns: readonly ColumnRow[],
	{ checks, collatedColumns }: ReturnType<typeof readTableSql>,
	warn: Warn,
): Map<string, ObservedEnumColumn> | undefined {
	const byName = new Map<string, number>();
	for (const { name } of checks) {
		if (name === undefined) continue;
		const key = sqliteName(name);
		byName.set(key, (byName.get(key) ?? 0) + 1);
	}
	const text = new Map(
		columns
			.filter(
				({ name, type }) =>
					sqliteName(type) === 'text' && !collatedColumns.has(sqliteName(name)),
			)
			.map(({ name }) => [sqliteName(name), name]),
	);
	const enums = new Map<string, ObservedEnumColumn>();
	for (const check of checks) {
		const match = readEnumCheck(check);
		if (!check.name || !match) continue;
		const column = text.get(sqliteName(match.column));
		if (column === undefined) continue;
		if (byName.get(sqliteName(check.name)) !== 1) return;
		if (enums.has(column)) {
			warn('SQLite column has more than one declared enum CHECK', column);
			return;
		}
		enums.set(column, {
			name: check.name,
			expression: check.expression,
			definition: match.definition,
		});
	}
	return enums;
}

interface TableKeyFacts {
	readonly columns: ReadonlyMap<string, string>;
	readonly collatedColumns: ReadonlySet<string>;
	readonly unreadForeignKeys: ReadonlyMap<string, string>;
}

function readIndexes(
	database: DatabaseSync,
	nativeIndexes: readonly IndexRow[],
	sql: ReadonlyMap<string, string>,
	warn: Warn,
) {
	const indexes: IndexIR[] = [];
	const uniqueColumns = new Set<string>();
	const uniqueConstraints: { name: string; columns: string[] }[] = [];
	let unreadPrimaryKey = false;
	for (const index of nativeIndexes) {
		const read = pragma<IndexTerm>(database, 'index_xinfo', index.name);
		if (read === undefined) {
			warn('SQLite did not expose the index terms', index.name);
			if (index.origin === 'pk') unreadPrimaryKey = true;
			continue;
		}
		const terms = read
			.filter((term) => term.key === 1)
			.sort((left, right) => left.seqno - right.seqno);
		if (
			terms.length === 0 ||
			!terms.every(
				(term): term is IndexTerm & { name: string } =>
					term.name !== null &&
					term.cid >= 0 &&
					term.desc === 0 &&
					sqliteName(term.coll) === 'binary',
			)
		) {
			warn('Only ascending BINARY column index keys are supported', index.name);
			if (index.origin === 'pk') unreadPrimaryKey = true;
			continue;
		}
		if (index.origin === 'pk') continue;
		const columns = terms.map((term) => term.name);
		if (index.origin === 'u') {
			const [first] = columns;
			if (columns.length === 1 && first !== undefined) uniqueColumns.add(first);
			else uniqueConstraints.push({ name: index.name, columns });
			continue;
		}
		let where: string | undefined;
		if (index.partial === 1) {
			try {
				where = readPartialIndex(sql.get(index.name) ?? '');
			} catch (error) {
				warn(
					error instanceof Error ? error.message : String(error),
					index.name,
				);
				continue;
			}
		}
		indexes.push({
			name: index.name,
			columns,
			unique: index.unique === 1,
			...(where === undefined ? {} : { where }),
		});
	}
	return { indexes, uniqueColumns, uniqueConstraints, unreadPrimaryKey };
}

function readChecks(
	checks: ReturnType<typeof readTableSql>['checks'],
	generated: ReadonlyMap<string, string>,
	storageChecks: Map<string, string>,
	anonymousChecks: Set<string>,
	warn: Warn,
) {
	const names = new Set<string>();
	const duplicates = new Set<string>();
	for (const check of checks) {
		if (check.name === undefined) continue;
		const key = sqliteName(check.name);
		if (names.has(key)) duplicates.add(key);
		names.add(key);
	}
	const result: { name: string; expression: string }[] = [];
	let unnamed = 0;
	for (const check of checks) {
		if (check.name !== undefined && duplicates.has(sqliteName(check.name))) {
			warn(`Ambiguous CHECK constraint: ${check.expression}`, check.name);
			continue;
		}
		if (
			check.name !== undefined &&
			generated.get(sqliteName(check.name)) === check.expression
		) {
			storageChecks.set(check.name, check.expression);
			continue;
		}
		let name = check.name;
		if (name === undefined) {
			do name = `sqlite_check_${++unnamed}`;
			while (names.has(name));
			names.add(name);
			anonymousChecks.add(name);
		}
		result.push({ name, expression: check.expression });
	}
	return result;
}

function readForeignKeys(
	nativeKeys: readonly ForeignKeyRow[],
	table: TableIR,
	tables: ReadonlyMap<string, TableIR>,
	names: ReadonlyMap<string, string>,
	keyFacts: ReadonlyMap<string, TableKeyFacts>,
	warnings: SqliteSchemaWarning[],
): ForeignKeyIR[] {
	const childFacts = keyFacts.get(table.name);
	if (childFacts === undefined) return [];
	const grouped = new Map<number, [ForeignKeyRow, ...ForeignKeyRow[]]>();
	for (const row of nativeKeys) {
		const group = grouped.get(row.id);
		if (group === undefined) grouped.set(row.id, [row]);
		else group.push(row);
	}
	const occurrences = new Map<string, number>();
	for (const group of grouped.values()) {
		for (const row of group) {
			const key = sqliteName(row.from);
			occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
		}
	}
	const result: ForeignKeyIR[] = [];
	for (const [id, rows] of grouped) {
		rows.sort((left, right) => left.seq - right.seq);
		const [first] = rows;
		const parent = tables.get(names.get(sqliteName(first.table)) ?? '');
		const parentFacts =
			parent === undefined ? undefined : keyFacts.get(parent.name);
		const source = rows.map((row) => row.from);
		const warn = (reason: string) =>
			warnings.push({
				table: table.name,
				object: `foreign key ${id} (${source.join(', ')})`,
				reason,
			});
		const unread =
			childFacts.unreadForeignKeys.get(keySignature(source)) ??
			childFacts.unreadForeignKeys.get(keySignature([]));
		if (unread !== undefined) {
			warn(unread);
			continue;
		}
		if (
			source.some((column) => (occurrences.get(sqliteName(column)) ?? 0) > 1)
		) {
			warn('Unsupported or ambiguous native foreign-key clauses');
			continue;
		}
		const columns = canonicalColumns(childFacts.columns, source);
		const target =
			parent !== undefined &&
			parentFacts !== undefined &&
			(rows.every((row) => row.to === null)
				? primaryColumns(parent)
				: canonicalColumns(
						parentFacts.columns,
						rows.map((row) => row.to ?? ''),
					));
		if (
			parent === undefined ||
			parentFacts === undefined ||
			!target ||
			columns === undefined ||
			target.length !== columns.length ||
			target.some((name) => !parentFacts.columns.has(sqliteName(name))) ||
			!hasUniqueKey(parent, target)
		) {
			warn(
				`Cannot resolve the referenced key on SQLite table ${JSON.stringify(first.table)}`,
			);
			continue;
		}
		if (
			columns.some((name) =>
				childFacts.collatedColumns.has(sqliteName(name)),
			) ||
			target.some((name) => parentFacts.collatedColumns.has(sqliteName(name)))
		) {
			warn('SQLite foreign-key columns need an observed BINARY collation');
			continue;
		}
		result.push({
			columns,
			references: { table: parent.name, columns: target },
			onDelete: first.on_delete,
			onUpdate: first.on_update,
		});
	}
	return result;
}

function canonicalColumns(
	names: ReadonlyMap<string, string>,
	columns: readonly string[],
): string[] | undefined {
	const result: string[] = [];
	for (const name of columns) {
		const actual = names.get(sqliteName(name));
		if (actual === undefined) return undefined;
		result.push(actual);
	}
	return result;
}

export function primaryColumns(table: TableIR): readonly string[] {
	return typeof table.primaryKey === 'string'
		? [table.primaryKey]
		: (table.primaryKey ?? []);
}

export function hasUniqueKey(
	table: TableIR,
	columns: readonly string[],
): boolean {
	const wanted = new Set(columns.map(sqliteName));
	if (wanted.size !== columns.length || wanted.size === 0) return false;
	const covers = (key: readonly string[]) =>
		key.length === wanted.size &&
		new Set(key.map(sqliteName)).size === wanted.size &&
		key.every((column) => wanted.has(sqliteName(column)));
	return (
		covers(primaryColumns(table)) ||
		table.columns.some(
			(column) => column.unique === true && covers([column.name]),
		) ||
		(table.uniqueConstraints ?? []).some((constraint) =>
			covers(constraint.columns),
		) ||
		table.indexes.some(
			(index) =>
				index.unique === true &&
				index.where === undefined &&
				!index.expressions?.length &&
				covers(index.columns),
		)
	);
}
