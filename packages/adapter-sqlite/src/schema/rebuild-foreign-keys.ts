import type { DatabaseSync } from 'node:sqlite';
import { prepareSqliteMetadata } from '../metadata-statement.js';
import {
	type ForeignKeyRow,
	type IndexTerm,
	pragma,
	type TableRow,
} from './introspect.js';
import { SqliteMigrateRefusalError } from './migration-types.js';
import { mainAddress, tableShape } from './rebuild.js';
import {
	columnCollation,
	qualifiedTriggerOwner,
	quoteIdentifier,
	quoteText,
	sqliteAffinity,
	sqliteName,
	tableColumnDefinitions,
} from './sql.js';

const ACTIONS = new Set(['CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT']);

function cannotGuard(table: string, object: string, cause: string): never {
	throw new SqliteMigrateRefusalError(
		'unsupported-dependency',
		`SQLite cannot guard ${object} on ${quoteIdentifier(table)}: ${cause}. Make the related changes in a preceding migration.`,
		{ table, object },
	);
}

function parentCollations(
	database: DatabaseSync,
	parent: string,
	fields: readonly string[],
	shape: ReturnType<typeof tableShape>,
	child: string,
	key: string,
) {
	if (fields.length === 1 && fields[0] === shape.alias) return ['BINARY'];
	const sql = database
		.prepare('SELECT sql FROM main.sqlite_schema WHERE type = ? AND name = ?')
		.get('table', parent)?.sql;
	if (typeof sql !== 'string')
		cannotGuard(child, key, 'the referenced definition is unread');
	const definitions = tableColumnDefinitions(sql);
	const collations = fields.map((name) => {
		const definition = definitions.get(sqliteName(name));
		if (!definition)
			cannotGuard(
				child,
				key,
				`the parent field ${quoteIdentifier(name)} is unread`,
			);
		return columnCollation(definition, name);
	});
	const matches = shape.indexes.some((index) => {
		if (index.unique !== 1 || index.partial !== 0) return false;
		const terms = pragma<IndexTerm>(
			database,
			'index_xinfo',
			index.name,
		)?.filter(({ key }) => key === 1);
		return (
			terms?.length === fields.length &&
			fields.every((name, offset) =>
				terms.some(
					(term) =>
						term.name !== null &&
						sqliteName(term.name) === sqliteName(name) &&
						sqliteName(term.coll) === sqliteName(collations[offset] ?? ''),
				),
			)
		);
	});
	if (!matches)
		cannotGuard(
			child,
			key,
			'the referenced key or its collation is unresolved',
		);
	return collations;
}

function guardStatements(database: DatabaseSync) {
	const tables = pragma<TableRow>(database, 'table_list');
	if (!tables)
		cannotGuard('main', 'foreign keys', 'the table inventory is unread');
	const addresses = new Map(
		tables
			.filter(({ type }) => type !== 'view')
			.map(({ name }) => [sqliteName(name), name]),
	);
	const result: string[] = [];
	for (const source of addresses.values()) {
		if (sqliteName(source).startsWith('sqlite_')) continue;
		const rows = pragma<ForeignKeyRow>(database, 'foreign_key_list', source);
		if (!rows)
			cannotGuard(
				source,
				'foreign keys',
				'the foreign-key inventory is unread',
			);
		const groups = new Map<number, ForeignKeyRow[]>();
		for (const row of rows) {
			const group = groups.get(row.id);
			if (group) group.push(row);
			else groups.set(row.id, [row]);
		}
		for (const [id, group] of groups) {
			group.sort((a, b) => a.seq - b.seq);
			const first = group[0];
			if (
				!first ||
				(!ACTIONS.has(first.on_delete) && !ACTIONS.has(first.on_update))
			)
				continue;
			const label = `foreign key ${id} (${group.map((row) => quoteIdentifier(row.from)).join(', ')})`;
			const parent = addresses.get(sqliteName(first.table));
			if (!parent)
				cannotGuard(
					source,
					label,
					`the parent table ${quoteIdentifier(first.table)} is absent`,
				);
			const parentShape = tableShape(database, parent);
			const childShape =
				source === parent ? parentShape : tableShape(database, source);
			const target = group.every(({ to }) => to === null)
				? parentShape.primary
				: group.map(({ to }) => to ?? '');
			if (target.length !== group.length)
				cannotGuard(source, label, 'the parent key has a different width');
			const parentFields = target.map((name) => {
				const column = parentShape.fields.find(
					(field) => sqliteName(field.name) === sqliteName(name),
				);
				if (!column)
					cannotGuard(
						source,
						label,
						`the parent field ${quoteIdentifier(name)} is absent`,
					);
				return column;
			});
			const collations = parentCollations(
				database,
				parent,
				parentFields.map(({ name }) => name),
				parentShape,
				source,
				label,
			);
			const equality = group.map((row, offset) => {
				const child = childShape.fields.find(
					(field) => sqliteName(field.name) === sqliteName(row.from),
				);
				const parentColumn = parentFields[offset];
				const collation = collations[offset];
				if (!child || !parentColumn || !collation)
					cannotGuard(source, label, 'a key column or collation is unread');
				if (
					sqliteAffinity(child.type, childShape.strict) !==
					sqliteAffinity(parentColumn.type, parentShape.strict)
				)
					cannotGuard(
						source,
						label,
						'the child and parent key use different SQLite affinities',
					);
				return {
					child: `child.${quoteIdentifier(child.name)}`,
					parent: quoteIdentifier(parentColumn.name),
					collation: quoteIdentifier(collation),
				};
			});
			const advice = quoteText(
				`SQLite rebuild blocked ${label} on ${quoteIdentifier(source)} referencing ${quoteIdentifier(parent)}. Write the child effects first.`,
			);
			const where = equality.map(
				({ child, parent, collation }) =>
					`${child} COLLATE ${collation} = OLD.${parent}`,
			);
			if (ACTIONS.has(first.on_delete)) {
				const identity = parentShape.withoutRowid
					? parentShape.primary
					: parentShape.rowid
						? [parentShape.rowid]
						: [];
				if (source === parent && identity.length === 0)
					cannotGuard(
						source,
						label,
						'the self-reference has no accessible row address',
					);
				const sameRow =
					source === parent
						? ` AND NOT (${identity
								.map((key) => {
									const name = quoteIdentifier(key);
									return `child.${name} IS OLD.${name}`;
								})
								.join(' AND ')})`
						: '';
				result.push(
					`BEFORE DELETE ON ${mainAddress(parent)} WHEN EXISTS (SELECT 1 FROM ${mainAddress(source)} AS child WHERE ${where.join(' AND ')}${sameRow}) BEGIN SELECT RAISE(ABORT, ${advice}); END`,
				);
			}
			if (ACTIONS.has(first.on_update)) {
				const changed = equality.map(
					({ parent, collation }) =>
						`OLD.${parent} COLLATE ${collation} IS NOT NEW.${parent} COLLATE ${collation}`,
				);
				result.push(
					`BEFORE UPDATE ON ${mainAddress(parent)} WHEN (${changed.join(' OR ')}) AND EXISTS (SELECT 1 FROM ${mainAddress(source)} AS child WHERE ${where.join(' AND ')}) BEGIN SELECT RAISE(ABORT, ${advice}); END`,
				);
			}
		}
	}
	return result;
}

function requireCompatibleTriggers(
	database: DatabaseSync,
	writable: ReadonlySet<string>,
	recursive: boolean,
) {
	const main = database
		.prepare(
			"SELECT name, tbl_name FROM main.sqlite_schema WHERE type = 'trigger' ORDER BY name",
		)
		.all()
		.filter(
			({ tbl_name }) =>
				typeof tbl_name === 'string' && writable.has(sqliteName(tbl_name)),
		);
	if (!recursive && main[0])
		cannotGuard(
			String(main[0].tbl_name),
			String(main[0].name),
			'enabling recursion could change this application trigger',
		);
	const temp = database
		.prepare(
			"SELECT name, tbl_name, sql FROM temp.sqlite_schema WHERE type = 'trigger' ORDER BY name",
		)
		.all()
		.find(({ tbl_name, sql }) => {
			const owner =
				typeof sql === 'string' && typeof tbl_name === 'string'
					? qualifiedTriggerOwner(sql, tbl_name)
					: undefined;
			if (owner?.schema === 'temp') return false;
			if (main.length > 0) return true;
			if (typeof tbl_name !== 'string' || !writable.has(sqliteName(tbl_name)))
				return false;
			return owner === undefined || owner.schema === 'main';
		});
	if (temp)
		cannotGuard(
			String(temp.tbl_name),
			String(temp.name),
			'a temporary trigger may write outside the checked schema',
		);
}

export interface ApplicationWriteGuard {
	readonly recursion: 0 | 1;
	readonly installed: readonly string[];
}

function readRecursion(database: DatabaseSync) {
	return prepareSqliteMetadata(database, 'PRAGMA recursive_triggers').get()
		?.recursive_triggers;
}

export function installApplicationWriteGuard(
	database: DatabaseSync,
	writable: ReadonlySet<string>,
): ApplicationWriteGuard | undefined {
	const statements = guardStatements(database);
	if (statements.length === 0) return;
	const recursion = readRecursion(database);
	if (recursion !== 0 && recursion !== 1)
		cannotGuard(
			'main',
			'recursive_triggers',
			'the effective setting is unread',
		);
	requireCompatibleTriggers(database, writable, recursion === 1);
	const occupied = new Set(
		database
			.prepare('SELECT name FROM temp.sqlite_schema')
			.all()
			.map(({ name }) => sqliteName(String(name))),
	);
	const installed: string[] = [];
	let ordinal = 1;
	try {
		if (recursion === 0) database.exec('PRAGMA recursive_triggers = ON');
		if (readRecursion(database) !== 1)
			cannotGuard(
				'main',
				'recursive_triggers',
				'SQLite did not enable recursive triggers',
			);
		for (const sql of statements) {
			while (occupied.has(`__dbsp_fk_guard_${ordinal}`)) ordinal++;
			const name = `__dbsp_fk_guard_${ordinal++}`;
			database.exec(`CREATE TEMP TRIGGER ${quoteIdentifier(name)} ${sql}`);
			installed.push(name);
			if (
				!database
					.prepare(
						'SELECT 1 FROM temp.sqlite_schema WHERE type = ? AND name = ?',
					)
					.get('trigger', name)
			)
				cannotGuard('main', name, 'the temporary guard was not created');
		}
	} catch (error) {
		try {
			removeApplicationWriteGuard(database, { recursion, installed });
		} catch (cleanup) {
			throw new AggregateError(
				[error, cleanup],
				'SQLite foreign-key guard cleanup failed.',
			);
		}
		throw error;
	}
	return { recursion, installed };
}

export function removeApplicationWriteGuard(
	database: DatabaseSync,
	{ recursion, installed }: ApplicationWriteGuard,
): void {
	const cleanup: unknown[] = [];
	try {
		if (database.isTransaction) {
			for (const name of installed) {
				database.exec(`DROP TRIGGER "temp".${quoteIdentifier(name)}`);
				if (
					database
						.prepare(
							'SELECT 1 FROM temp.sqlite_schema WHERE type = ? AND name = ?',
						)
						.get('trigger', name)
				)
					throw new Error(
						`SQLite did not drop temporary guard ${quoteIdentifier(name)}.`,
					);
			}
		}
	} catch (error) {
		cleanup.push(error);
	}
	try {
		if (recursion === 0) database.exec('PRAGMA recursive_triggers = OFF');
		if (readRecursion(database) !== recursion)
			throw new Error('SQLite did not restore recursive_triggers.');
	} catch (error) {
		cleanup.push(error);
	}
	if (cleanup.length > 0)
		throw new AggregateError(
			cleanup,
			'SQLite foreign-key guard cleanup failed.',
		);
}
