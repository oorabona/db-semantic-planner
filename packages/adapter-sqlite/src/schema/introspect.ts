import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { ModelIRImpl } from '@dbsp/core';
import type {
	ColumnIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	OnDeleteAction,
	TableIR,
} from '@dbsp/types';
import { classifySqliteColumn } from '../values/column-type.js';
import { readDefault } from './defaults.js';
import {
	quoteText,
	readPartialIndex,
	readTableSql,
	requireMain,
	type SqliteSchemaOptions,
	sqliteName,
} from './sql.js';
import { columnStorage, guardName, readColumnType } from './storage.js';

interface TableRow {
	readonly name: string;
	readonly type: string;
	readonly wr: number;
	readonly strict: number;
}

interface ColumnRow {
	readonly name: string;
	readonly type: string;
	readonly notnull: number;
	readonly dflt_value: string | null;
	readonly pk: number;
	readonly hidden: number;
}

interface IndexRow {
	readonly name: string;
	readonly origin: 'c' | 'pk' | 'u';
	readonly unique: number;
	readonly partial: number;
}

interface IndexTerm {
	readonly name: string | null;
	readonly cid: number;
	readonly seqno: number;
	readonly coll: string;
	readonly desc: number;
	readonly key: number;
}

interface ForeignKeyRow {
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
	readonly rowidGeneration?: 'rowid' | 'autoincrement';
}

export interface SqliteIntrospectedModel extends ModelIR {
	readonly sqlite: ReadonlyMap<string, SqliteTableFacts>;
	readonly warnings: readonly SqliteSchemaWarning[];
}

const SAVEPOINT = 'dbsp_introspect_schema';

/** Read the main catalogue in one snapshot on the supplied connection. */
export function introspect(
	database: DatabaseSync,
	options: SqliteSchemaOptions = {},
): SqliteIntrospectedModel {
	requireMain(options);
	const restoreDeferred =
		!database.isTransaction &&
		catalogueStatement(database, 'PRAGMA defer_foreign_keys').get()
			?.defer_foreign_keys === 1;
	database.exec(`SAVEPOINT ${SAVEPOINT}`);
	try {
		const result = readCatalogue(database);
		database.exec(`RELEASE ${SAVEPOINT}`);
		return result;
	} catch (error) {
		try {
			database.exec(`ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT}`);
		} catch (cleanup) {
			throw new AggregateError(
				[error, cleanup],
				'SQLite catalogue savepoint cleanup failed',
			);
		}
		throw error;
	} finally {
		if (restoreDeferred) database.exec('PRAGMA defer_foreign_keys = ON');
	}
}

type CataloguePragma =
	| 'table_xinfo'
	| 'index_list'
	| 'index_xinfo'
	| 'foreign_key_list';

function catalogueStatement(
	database: DatabaseSync,
	sql: string,
): StatementSync {
	const statement = database.prepare(sql);
	statement.setReturnArrays(false);
	statement.setReadBigInts(false);
	return statement;
}

function pragma<Row>(
	database: DatabaseSync,
	name: CataloguePragma,
	object: string,
): Row[] {
	// SQLite PRAGMA syntax takes a literal rather than a parameter. A table
	// named pragma_table_xinfo can shadow the table-valued alternative.
	return catalogueStatement(
		database,
		`PRAGMA main.${name}(${quoteText(object)})`,
	).all() as unknown as Row[];
}

function readCatalogue(database: DatabaseSync): SqliteIntrospectedModel {
	const sql = new Map(
		catalogueStatement(
			database,
			"SELECT name, sql FROM main.sqlite_schema WHERE sql IS NOT NULL AND type IN ('table', 'index')",
		)
			.all()
			.map((row) => [String(row.name), String(row.sql)]),
	);
	const nativeTables = catalogueStatement(
		database,
		'PRAGMA main.table_list',
	).all() as unknown as TableRow[];
	const tables = new Map<string, TableIR>();
	const sqlite = new Map<string, SqliteTableFacts>();
	const warnings: SqliteSchemaWarning[] = [];
	const deferredTables = new Set<string>();
	for (const table of nativeTables.sort((left, right) =>
		left.name < right.name ? -1 : Number(left.name > right.name),
	)) {
		if (
			table.type === 'view' ||
			table.type === 'shadow' ||
			sqliteName(table.name).startsWith('sqlite_')
		) {
			continue;
		}
		const warn = (reason: string, object?: string) =>
			warnings.push({
				table: table.name,
				...(object === undefined ? {} : { object }),
				reason,
			});
		const text = sql.get(table.name);
		const storageChecks = new Map<string, string>();
		const nativeColumns = pragma<ColumnRow>(
			database,
			'table_xinfo',
			table.name,
		);
		const facts: SqliteTableFacts = {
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
		};
		sqlite.set(table.name, facts);
		if (table.type !== 'table' || table.wr === 1 || text === undefined) {
			warn(
				`Unsupported SQLite table form: ${table.wr === 1 ? 'WITHOUT ROWID' : table.type}`,
			);
			continue;
		}
		let clauses: ReturnType<typeof readTableSql>;
		try {
			clauses = readTableSql(text);
		} catch (error) {
			warn(error instanceof Error ? error.message : String(error));
			continue;
		}
		for (const reason of clauses.unsupported) warn(reason);
		if (clauses.unsupported.size > 0) deferredTables.add(table.name);
		const allIndexes = pragma<IndexRow>(database, 'index_list', table.name);
		const primaryKey = nativeColumns
			.filter((column) => column.pk > 0)
			.sort((left, right) => left.pk - right.pk)
			.map((column) => column.name);
		const rowid =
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
		} else if (clauses.autoincrement) {
			warn('AUTOINCREMENT does not match an observed INTEGER rowid key');
		}
		const result = readIndexes(database, allIndexes, sql, warn);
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
			const generated = rowid && column.pk === 1 && clauses.autoincrement;
			const definition: ColumnIR = {
				name: column.name,
				...read,
				nullable: column.notnull === 0 && !(rowid && column.pk === 1),
				...(generated && { autoIncrement: true }),
				...(result.uniqueColumns.has(column.name) && { unique: true }),
				...(column.dflt_value === null
					? {}
					: { default: readDefault(column.dflt_value) }),
			};
			try {
				const guard = columnStorage(
					classifySqliteColumn(definition),
					column.name,
				).guard;
				if (guard !== undefined)
					expectedGuards.set(guardName(column.name), `CHECK (${guard})`);
			} catch (error) {
				warn(
					error instanceof Error ? error.message : String(error),
					column.name,
				);
				complete = false;
				continue;
			}
			columns.push(definition);
		}
		if (!complete) continue;
		const checkConstraints = readChecks(
			clauses.checks,
			expectedGuards,
			storageChecks,
			warn,
		);
		tables.set(table.name, {
			name: table.name,
			columns,
			...(primaryKey.length !== 0 && {
				primaryKey: primaryKey.length === 1 ? primaryKey[0] : primaryKey,
			}),
			foreignKeys: [],
			indexes: result.indexes,
			...(result.uniqueConstraints.length !== 0 && {
				uniqueConstraints: result.uniqueConstraints,
			}),
			...(checkConstraints.length !== 0 && { checkConstraints }),
		});
	}
	const names = new Map(
		[...tables.keys()].map((name) => [sqliteName(name), name]),
	);
	for (const [name, table] of tables) {
		const foreignKeys = readForeignKeys(
			database,
			table,
			tables,
			names,
			deferredTables,
			warnings,
		);
		tables.set(name, { ...table, foreignKeys });
	}
	return Object.assign(new ModelIRImpl(tables, new Map()), {
		sqlite,
		warnings,
	});
}

type Warn = (reason: string, object?: string) => void;

function readIndexes(
	database: DatabaseSync,
	nativeIndexes: readonly IndexRow[],
	sql: ReadonlyMap<string, string>,
	warn: Warn,
) {
	const indexes: IndexIR[] = [];
	const uniqueColumns = new Set<string>();
	const uniqueConstraints: { name: string; columns: string[] }[] = [];
	for (const index of nativeIndexes) {
		const terms = pragma<IndexTerm>(database, 'index_xinfo', index.name)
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
	return { indexes, uniqueColumns, uniqueConstraints };
}

function readChecks(
	checks: ReturnType<typeof readTableSql>['checks'],
	generated: ReadonlyMap<string, string>,
	storageChecks: Map<string, string>,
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
			generated.get(check.name) === check.expression
		) {
			storageChecks.set(check.name, check.expression);
			continue;
		}
		let name = check.name;
		if (name === undefined) {
			do name = `sqlite_check_${++unnamed}`;
			while (names.has(name));
			names.add(name);
		}
		result.push({ name, expression: check.expression });
	}
	return result;
}

function readForeignKeys(
	database: DatabaseSync,
	table: TableIR,
	tables: ReadonlyMap<string, TableIR>,
	names: ReadonlyMap<string, string>,
	deferredTables: ReadonlySet<string>,
	warnings: SqliteSchemaWarning[],
): ForeignKeyIR[] {
	const grouped = new Map<number, [ForeignKeyRow, ...ForeignKeyRow[]]>();
	for (const row of pragma<ForeignKeyRow>(
		database,
		'foreign_key_list',
		table.name,
	)) {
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
		const columns = canonicalColumns(
			table,
			rows.map((row) => row.from),
		);
		const target =
			parent !== undefined &&
			(rows.every((row) => row.to === null)
				? typeof parent.primaryKey === 'string'
					? [parent.primaryKey]
					: parent.primaryKey
				: canonicalColumns(
						parent,
						rows.map((row) => row.to ?? ''),
					));
		const warn = (reason: string) =>
			warnings.push({
				table: table.name,
				object: `foreign key ${id} (${rows.map((row) => row.from).join(', ')})`,
				reason,
			});
		if (
			deferredTables.has(table.name) ||
			rows.some((row) => (occurrences.get(sqliteName(row.from)) ?? 0) > 1)
		) {
			warn('Unsupported or ambiguous native foreign-key clauses');
			continue;
		}
		if (
			parent === undefined ||
			deferredTables.has(parent.name) ||
			!target ||
			columns === undefined ||
			target.length !== columns.length ||
			!hasUniqueKey(parent, target)
		) {
			warn(
				`Cannot resolve the referenced key on SQLite table ${JSON.stringify(first.table)}`,
			);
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
	table: TableIR,
	columns: readonly string[],
): string[] | undefined {
	const names = new Map(
		table.columns.map((column) => [sqliteName(column.name), column.name]),
	);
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
