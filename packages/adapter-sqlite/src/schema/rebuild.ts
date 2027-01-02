import type { DatabaseSync } from 'node:sqlite';
import type {
	CheckConstraintIR,
	ColumnIR,
	ForeignKeyIR,
	TableIR,
} from '@dbsp/types';
import { sqliteDecimalAtScale } from '../dialect.js';
import { prepareSqliteMetadata } from '../metadata-statement.js';
import { verifySqliteStorage } from '../read.js';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from '../values/column-type.js';
import type { SqliteSchemaDiff } from './compare.js';
import {
	type ColumnRow,
	type ForeignKeyRow,
	type IndexRow,
	pragma,
	type SqliteTableFacts,
	type TableRow,
} from './introspect.js';
import { changesDecimalDeclaration } from './keys.js';
import type { CatalogObject } from './migration-plan.js';
import { SqliteMigrateRefusalError } from './migration-types.js';
import {
	proveTableDependencies,
	verifyTableProofs,
} from './rebuild-dependencies.js';
import {
	columnClauses,
	expressionSql,
	keySignature,
	qualifySchemaDefinition,
	quoteIdentifier,
	quoteText,
	readTableSql,
	sqliteAffinity,
	sqliteName,
	type TableClause,
	tableClause,
	tableDefinitions,
} from './sql.js';
import { readColumnType } from './storage.js';

type Change = SqliteSchemaDiff['changes'][number];

export interface TableRebuild {
	readonly table: string;
	readonly source: string;
	readonly definition: string;
	readonly retained: readonly string[];
	readonly indexes: readonly CatalogObject[];
	readonly triggers: readonly CatalogObject[];
	readonly proofs: ReturnType<typeof proveTableDependencies>;
	readonly retainedForeignKeys: ReadonlySet<string>;
	readonly strict: boolean;
	readonly withoutRowid: boolean;
	readonly autoincrement: boolean;
}

export function mainAddress(name: string): string {
	return `"main".${quoteIdentifier(name)}`;
}

function refuse(table: string, object: string, reason: string): never {
	throw new SqliteMigrateRefusalError(
		'unsupported-change',
		`SQLite cannot rebuild ${quoteIdentifier(table)}: ${reason}.`,
		{ table, object },
	);
}

function constraintKey(clause: TableClause): string | undefined {
	if (clause.kind === 'check')
		return clause.name && `check:${sqliteName(clause.name)}`;
	if (
		clause.kind === 'primary' ||
		clause.kind === 'unique' ||
		clause.kind === 'foreign'
	)
		return `${clause.kind}:${keySignature(clause.columns)}`;
}

function fkTarget(key: ForeignKeyIR) {
	return JSON.stringify([
		sqliteName(key.references.table),
		keySignature(key.references.columns),
		key.onDelete ?? 'NO ACTION',
		key.onUpdate ?? 'NO ACTION',
	]);
}

function columnDefinitions(sql: string) {
	return tableDefinitions(sql).flatMap(({ column, definition }) =>
		column === undefined
			? []
			: [{ name: column, definition, ...columnClauses(definition, column) }],
	);
}

function tableConstraints(sql: string) {
	return tableDefinitions(sql).flatMap(({ column, definition }) =>
		column === undefined ? [tableClause(definition)] : [],
	);
}

function renderTableParts(
	current: TableIR,
	wanted: TableIR,
	facts: SqliteTableFacts & { sql: string },
	targetSql: string,
	changes: readonly Change[],
	delayedColumns: ReadonlySet<string>,
) {
	const oldColumns = columnDefinitions(facts.sql);
	const targetColumns = columnDefinitions(targetSql);
	const oldConstraints = tableConstraints(facts.sql);
	const targetConstraints = tableConstraints(targetSql);
	const targets = new Set(
		[...targetColumns.flatMap(({ clauses }) => clauses), ...targetConstraints]
			.map(constraintKey)
			.filter((key) => key !== undefined),
	);
	const discardedChecks = new Set(
		changes.flatMap(({ kind, meta }) => {
			const check = meta?.check as CheckConstraintIR | undefined;
			return kind === 'drop_check_constraint' && check
				? [sqliteName(check.name)]
				: [];
		}),
	);
	const oldFk = new Map(
		current.foreignKeys.map((fk) => [keySignature(fk.columns), fkTarget(fk)]),
	);
	const newFk = new Map(
		wanted.foreignKeys.map((fk) => [keySignature(fk.columns), fkTarget(fk)]),
	);
	const changed = (column: string, kind: Change['kind']) =>
		changes.some(
			(change) =>
				change.kind === kind &&
				change.column !== undefined &&
				sqliteName(change.column) === sqliteName(column),
		);
	const oldByName = new Map(
		oldColumns.map((column) => [sqliteName(column.name), column]),
	);
	const desired = new Map(
		targetColumns.map((column) => [sqliteName(column.name), column]),
	);
	const kept = new Set<string>();
	const keepConstraint = (clause: TableClause) => {
		const key = constraintKey(clause);
		const fk = keySignature(clause.columns);
		const keep =
			key !== undefined &&
			targets.has(key) &&
			(clause.kind !== 'check' ||
				!discardedChecks.has(sqliteName(clause.name ?? ''))) &&
			(clause.kind !== 'foreign' ||
				(oldFk.has(fk) && oldFk.get(fk) === newFk.get(fk)));
		if (keep) kept.add(key);
		return keep;
	};
	const keepClause = (clause: TableClause, name: string) => {
		if (clause.kind === 'not') return !changed(name, 'alter_column_nullable');
		if (clause.kind === 'default')
			return !changed(name, 'alter_column_default');
		if (clause.kind === 'collate') return true;
		return keepConstraint(clause);
	};
	const keptByColumn = new Map<string, TableClause[]>();
	for (const { name, clauses } of oldColumns) {
		if (!desired.has(sqliteName(name))) continue;
		const keptClauses = clauses.filter((clause) => keepClause(clause, name));
		keptByColumn.set(sqliteName(name), keptClauses);
	}
	const constraints = oldConstraints.filter(keepConstraint);
	const effectivePolicy = (clause: TableClause) =>
		(clause.kind === 'primary' ||
			clause.kind === 'unique' ||
			clause.kind === 'not') &&
		clause.hasConflictPolicy;
	for (const clause of oldConstraints) {
		if (effectivePolicy(clause) && !constraints.includes(clause))
			refuse(
				current.name,
				clause.name ?? clause.kind,
				`cannot preserve the conflict policy in ${clause.sql}`,
			);
	}
	for (const { name, clauses } of oldColumns) {
		if (delayedColumns.has(sqliteName(name))) continue;
		for (const clause of clauses) {
			if (
				effectivePolicy(clause) &&
				!keptByColumn.get(sqliteName(name))?.includes(clause)
			)
				refuse(
					current.name,
					clause.name ?? name,
					`cannot preserve the conflict policy in ${clause.sql}`,
				);
		}
	}
	const fields = [
		...oldColumns.filter(
			({ name }) =>
				desired.has(sqliteName(name)) || delayedColumns.has(sqliteName(name)),
		),
		...targetColumns.filter(({ name }) => !oldByName.has(sqliteName(name))),
	];
	const isNew = (clause: TableClause) => !kept.has(constraintKey(clause) ?? '');
	const columns = fields.map(({ name }) => {
		const key = sqliteName(name);
		const source = oldByName.get(key);
		const target = desired.get(key);
		if (!target && source)
			return { name, type: source.type, definition: source.definition };
		if (!target) refuse(current.name, name, 'column definition is unread');
		if (!source) return target;
		const type = changed(name, 'alter_column_type') ? target.type : source.type;
		const original = keptByColumn.get(key) ?? [];
		const extra = target.clauses.filter(
			(clause) =>
				isNew(clause) &&
				!original.some(
					(previous) =>
						previous.kind === clause.kind &&
						(clause.kind === 'not' ||
							clause.kind === 'default' ||
							clause.kind === 'collate'),
				),
		);
		return {
			name,
			type,
			definition: [
				quoteIdentifier(name),
				type && expressionSql(type),
				...[...original, ...extra].map(({ sql }) => expressionSql(sql)),
			]
				.filter(Boolean)
				.join(' '),
		};
	});
	const modes = [
		...(facts.strict ? ['STRICT'] : []),
		...(facts.withoutRowid ? ['WITHOUT ROWID'] : []),
	];
	for (const column of columns) {
		const source = oldByName.get(sqliteName(column.name));
		const legalStrict = [
			'INT',
			'INTEGER',
			'REAL',
			'TEXT',
			'BLOB',
			'ANY',
		].includes(column.type.toUpperCase());
		if (facts.strict && !legalStrict)
			refuse(
				current.name,
				column.name,
				`STRICT cannot represent type ${column.type}`,
			);
		if (
			source &&
			sqliteAffinity(source.type, facts.strict) !==
				sqliteAffinity(column.type, facts.strict) &&
			[
				...(keptByColumn.get(sqliteName(column.name)) ?? []),
				...constraints,
			].some(
				(clause) =>
					effectivePolicy(clause) &&
					clause.columns.some(
						(field) => sqliteName(field) === sqliteName(column.name),
					),
			)
		)
			refuse(
				current.name,
				column.name,
				'a retained conflict policy uses the changed affinity',
			);
	}
	const parts = [
		...columns.map(({ definition }) => definition),
		...constraints.map(({ sql }) => sql),
		...targetConstraints.filter(isNew).map(({ sql }) => sql),
	].map(expressionSql);
	return {
		definition: `(\n  ${parts.join(',\n  ')}\n)${modes.length ? ` ${modes.join(', ')}` : ''};`,
		columns,
		changesColumns:
			JSON.stringify(oldColumns.map(({ name }) => name)) !==
			JSON.stringify(columns.map(({ name }) => name)),
		changesAffinity: columns.some(({ name, type }) => {
			const source = oldByName.get(sqliteName(name));
			return (
				source !== undefined &&
				sqliteAffinity(source.type, facts.strict) !==
					sqliteAffinity(type, facts.strict)
			);
		}),
		retained: columns
			.filter(({ name }) => oldByName.has(sqliteName(name)))
			.map(({ name }) => name),
	};
}

export function prepareTableRebuild(
	database: DatabaseSync,
	facts: SqliteTableFacts,
	current: TableIR,
	wanted: TableIR,
	targetSql: string,
	changes: readonly Change[],
	delayedColumns: ReadonlySet<string>,
	objects: readonly CatalogObject[],
	droppedIndexes: ReadonlySet<string>,
): TableRebuild {
	const table = current.name;
	const source = facts.sql;
	if (!source) refuse(table, table, 'the current table definition is unread');
	const autoincrement = facts.rowidGeneration === 'autoincrement';
	// The rebuilt table keeps the definition of a key that SQLite fills by itself.
	if (
		readTableSql(targetSql).autoincrement !== autoincrement &&
		facts.rowidGeneration !== 'rowid'
	)
		refuse(table, table, 'the AUTOINCREMENT mode would change');
	const { definition, changesColumns, changesAffinity, retained } =
		renderTableParts(
			current,
			wanted,
			{ ...facts, sql: source },
			targetSql,
			changes,
			delayedColumns,
		);
	const indexes = objects.filter(
		(object) =>
			object.type === 'index' &&
			object.scope === 'main' &&
			object.sql !== null &&
			sqliteName(object.tbl_name) === sqliteName(table) &&
			!droppedIndexes.has(sqliteName(object.name)),
	);
	const triggers = database
		.prepare(
			'SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE type = ? AND tbl_name = ? COLLATE NOCASE ORDER BY rowid',
		)
		.all('trigger', table)
		.map((row) => ({
			...row,
			scope: 'main' as const,
		})) as unknown as CatalogObject[];
	const proofs = proveTableDependencies(
		database,
		objects,
		table,
		changesColumns,
		changesAffinity,
	);
	const desiredKeys = new Map(
		wanted.foreignKeys.map((fk) => [keySignature(fk.columns), fkTarget(fk)]),
	);
	const retainedForeignKeys = new Set(
		current.foreignKeys.flatMap((fk) => {
			const key = keySignature(fk.columns);
			return desiredKeys.get(key) === fkTarget(fk) ? [key] : [];
		}),
	);
	return {
		table,
		source,
		definition,
		retained,
		indexes,
		triggers,
		proofs,
		retainedForeignKeys,
		strict: facts.strict,
		withoutRowid: facts.withoutRowid,
		autoincrement,
	};
}

function replacementIndexes(
	database: DatabaseSync,
	plan: TableRebuild,
): readonly CatalogObject[] {
	const current = database
		.prepare(
			`SELECT name, tbl_name, sql FROM main.sqlite_schema
		 WHERE type = 'index' AND tbl_name = ? COLLATE NOCASE AND sql IS NOT NULL ORDER BY rowid`,
		)
		.all(plan.table);
	const byName = new Map(current.map((index) => [index.name, index]));
	for (const expected of plan.indexes) {
		const found = byName.get(expected.name);
		if (found?.sql !== expected.sql || found?.tbl_name !== expected.tbl_name)
			refuse(
				plan.table,
				expected.name,
				'the retained index changed after planning',
			);
	}
	return current.map(({ name, tbl_name, sql }) => {
		if (
			typeof name !== 'string' ||
			typeof tbl_name !== 'string' ||
			typeof sql !== 'string'
		)
			refuse(plan.table, plan.table, 'an index ready for replay is unread');
		return { type: 'index', scope: 'main', name, tbl_name, sql };
	});
}

function relatedForeignKeys(database: DatabaseSync, plan: TableRebuild) {
	const catalog = pragma<TableRow>(database, 'table_list');
	if (!catalog)
		refuse(plan.table, 'foreign keys', 'the table inventory is unread');
	const tables = catalog
		.filter(
			({ name, type }) =>
				type !== 'view' && !sqliteName(name).startsWith('sqlite_'),
		)
		.map(({ name }) => name)
		.sort();
	const primary = tableShape(database, plan.table).primary;
	const relationships = new Map<string, string>();
	for (const source of tables) {
		const keys = pragma<ForeignKeyRow>(database, 'foreign_key_list', source);
		if (!keys)
			refuse(plan.table, source, 'the foreign-key inventory is unread');
		const byId = new Map<number, ForeignKeyRow[]>();
		for (const key of keys) {
			const rows = byId.get(key.id);
			if (rows) rows.push(key);
			else byId.set(key.id, [key]);
		}
		const included = [];
		for (const rows of byId.values()) {
			rows.sort((left, right) => left.seq - right.seq);
			const first = rows[0];
			if (!first) continue;
			const fields = rows.map(({ from }) => from);
			const atSource = sqliteName(source) === sqliteName(plan.table);
			const atTarget = sqliteName(first.table) === sqliteName(plan.table);
			if (
				atSource
					? !plan.retainedForeignKeys.has(keySignature(fields))
					: !atTarget
			)
				continue;
			const target =
				atTarget && rows.every(({ to }) => to === null)
					? primary
					: rows.map(({ to }) => to);
			included.push([
				first.table,
				fields,
				target,
				first.on_update,
				first.on_delete,
			]);
		}
		if (included.length > 0)
			relationships.set(source, JSON.stringify(included));
	}
	return relationships;
}

export function tableShape(database: DatabaseSync, name: string) {
	const fields = pragma<ColumnRow>(database, 'table_xinfo', name);
	const indexes = pragma<IndexRow>(database, 'index_list', name);
	const table = pragma<TableRow>(database, 'table_list', name)?.find(
		(candidate) =>
			sqliteName(candidate.name) === sqliteName(name) &&
			candidate.type === 'table',
	);
	if (!fields?.length || !indexes || !table)
		refuse(name, name, 'the live table, column or index inventory is unread');
	const primary = fields.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk);
	const alias =
		table.wr === 0 &&
		primary.length === 1 &&
		sqliteName(primary[0]?.type ?? '') === 'integer' &&
		!indexes.some(({ origin }) => origin === 'pk')
			? primary[0]?.name
			: undefined;
	const rowid =
		table.wr === 0
			? (alias ??
				['rowid', '_rowid_', 'oid'].find((name) =>
					fields.every((field) => sqliteName(field.name) !== name),
				))
			: undefined;
	return {
		fields,
		indexes,
		primary: primary.map(({ name }) => name),
		rowid,
		alias,
		strict: table.strict === 1,
		withoutRowid: table.wr === 1,
	};
}

function valueMatch(column: string) {
	const field = quoteIdentifier(column);
	const left = `source.${field}`;
	const right = `copy.${field}`;
	return `typeof(${left}) = typeof(${right}) AND ${left} COLLATE BINARY IS ${right} COLLATE BINARY`;
}

function multiset(table: string, columns: readonly string[]) {
	const terms = columns.flatMap((column) => {
		const name = quoteIdentifier(column);
		return [`typeof(${name})`, `${name} COLLATE BINARY`];
	});
	return `SELECT ${terms.join(', ')}, count(*) FROM ${table} GROUP BY ${terms.join(', ')}`;
}

type RetainedStorage = { column: ColumnIR; type: SqliteColumnType };

function changedColumnCopies(
	table: string,
	source: readonly ColumnRow[],
	target: readonly ColumnRow[],
) {
	const originals = new Map(
		source.map(({ name, type }) => [sqliteName(name), type]),
	);
	const converted = new Map<string, string>();
	const verified: RetainedStorage[] = [];
	for (const { name, type, notnull } of target) {
		const original = originals.get(sqliteName(name));
		if (original === undefined || sqliteName(original) === sqliteName(type))
			continue;
		const before = readColumnType(original);
		const after = readColumnType(type);
		if (!after)
			refuse(table, name, 'the new SQLite column type cannot be verified');
		if (
			before?.type === after.type &&
			before.originalDbType === after.originalDbType
		)
			continue;
		const column = { ...after, name, nullable: notnull === 0 };
		const targetType = classifySqliteColumn(column);
		if (
			before?.type === 'decimal' &&
			after.originalDbType &&
			changesDecimalDeclaration(
				classifySqliteColumn({ ...column, ...before }),
				targetType,
			)
		) {
			const field = quoteIdentifier(name);
			converted.set(
				field,
				`${sqliteDecimalAtScale}(${field}, ${quoteText(after.originalDbType)}) AS ${field}`,
			);
		} else {
			verified.push({ column, type: targetType });
		}
	}
	return { converted, verified };
}

function verifyChangedStorage(
	database: DatabaseSync,
	table: string,
	scratch: string,
	columns: readonly RetainedStorage[],
) {
	if (columns.length === 0) return;
	const outputs = columns
		.map(({ column }) => quoteIdentifier(column.name))
		.join(', ');
	const statement = database.prepare(
		`SELECT ${outputs} FROM ${mainAddress(scratch)}`,
	);
	statement.setReadBigInts(true);
	statement.setReturnArrays(false);
	for (const row of statement.iterate()) {
		for (const { column, type } of columns) {
			const value = row[column.name];
			if (value === undefined)
				refuse(table, column.name, 'the copied SQLite value is unreadable');
			verifySqliteStorage(table, column, type, value);
		}
	}
}

function copyAndVerify(
	database: DatabaseSync,
	plan: TableRebuild,
	scratch: string,
) {
	const source = tableShape(database, plan.table);
	const copy = tableShape(database, scratch);
	if (
		source.alias !== copy.alias ||
		source.withoutRowid !== copy.withoutRowid ||
		copy.withoutRowid !== plan.withoutRowid ||
		copy.strict !== plan.strict
	)
		refuse(
			plan.table,
			source.alias ?? copy.alias ?? plan.table,
			'the physical row address or table mode would change',
		);
	const names = plan.retained.map(quoteIdentifier);
	const output = [...names];
	const input = [...names];
	const key: string[] = [];
	if (!source.withoutRowid) {
		if (!source.rowid || !copy.rowid)
			refuse(plan.table, 'rowid', 'no rowid spelling is accessible');
		if (!source.alias) {
			input.unshift(quoteIdentifier(source.rowid));
			output.unshift(quoteIdentifier(copy.rowid));
		}
		key.push(
			`source.${quoteIdentifier(source.rowid)} IS copy.${quoteIdentifier(copy.rowid)}`,
		);
	} else if (keySignature(source.primary) === keySignature(copy.primary)) {
		key.push(...source.primary.map(valueMatch));
	}
	if (!input.length)
		refuse(
			plan.table,
			plan.table,
			'there is no retained row address or value to copy',
		);
	const { converted, verified } = changedColumnCopies(
		plan.table,
		source.fields,
		copy.fields,
	);
	const original = mainAddress(plan.table);
	const sourceRows = converted.size
		? `(SELECT ${input.map((field) => converted.get(field) ?? `${field} AS ${field}`).join(', ')} FROM ${original})`
		: original;
	database.exec(
		`INSERT OR ABORT INTO ${mainAddress(scratch)} (${output.join(', ')}) SELECT ${input.join(', ')} FROM ${sourceRows}`,
	);
	verifyChangedStorage(database, plan.table, scratch, verified);
	let mismatch: string;
	if (key.length) {
		const match = [...key, ...plan.retained.map(valueMatch)].join(' AND ');
		mismatch = `SELECT 1 FROM ${sourceRows} AS source WHERE NOT EXISTS (SELECT 1 FROM ${mainAddress(scratch)} AS copy WHERE ${match})`;
	} else {
		const before = multiset(sourceRows, plan.retained);
		const after = multiset(mainAddress(scratch), plan.retained);
		mismatch = `SELECT 1 WHERE EXISTS (${before} EXCEPT ${after}) OR EXISTS (${after} EXCEPT ${before})`;
	}
	const proof = prepareSqliteMetadata(
		database,
		`
		SELECT (SELECT count(*) FROM ${mainAddress(plan.table)}) =
			(SELECT count(*) FROM ${mainAddress(scratch)}) AND NOT EXISTS (${mismatch}) AS identical
	`,
	).get();
	if (proof?.identical !== 1)
		refuse(
			plan.table,
			plan.table,
			'copying would change a retained SQLite value or row address',
		);
}

function readSequence(database: DatabaseSync, table: string) {
	const statement = database.prepare(
		'SELECT seq FROM main.sqlite_sequence WHERE name = ?',
	);
	statement.setReadBigInts(true);
	const rows = statement.all(table);
	if (
		rows.length > 1 ||
		(rows.length === 1 && typeof rows[0]?.seq !== 'bigint')
	)
		refuse(table, 'sqlite_sequence', 'the AUTOINCREMENT high water is unread');
	return rows[0]?.seq as bigint | undefined;
}

export function executeTableRebuild(
	database: DatabaseSync,
	plan: TableRebuild,
	plannedNames: ReadonlySet<string>,
) {
	const current = database
		.prepare('SELECT sql FROM main.sqlite_schema WHERE type = ? AND name = ?')
		.get('table', plan.table);
	if (current?.sql !== plan.source)
		refuse(
			plan.table,
			plan.table,
			'the original definition changed after planning',
		);
	const occupied = database
		.prepare('SELECT name FROM main.sqlite_schema')
		.all();
	const names = new Set([
		...plannedNames,
		...occupied.map(({ name }) => sqliteName(String(name))),
	]);
	let ordinal = 1;
	while (names.has(`__dbsp_rebuild_${ordinal}`)) ordinal++;
	const scratch = `__dbsp_rebuild_${ordinal}`;
	let operation = 'read sequence';
	try {
		const sequence = plan.autoincrement
			? readSequence(database, plan.table)
			: undefined;
		operation = 'read retained foreign keys';
		const previousKeys = relatedForeignKeys(database, plan);
		operation = 'read retained indexes';
		const indexes = replacementIndexes(database, plan);
		operation = 'create replacement';
		database.exec(`CREATE TABLE ${mainAddress(scratch)} ${plan.definition}`);
		operation = 'copy and verify rows';
		copyAndVerify(database, plan, scratch);
		operation = 'drop original';
		database.exec(`DROP TABLE ${mainAddress(plan.table)}`);
		operation = 'rename replacement';
		database.exec(
			`ALTER TABLE ${mainAddress(scratch)} RENAME TO ${quoteIdentifier(plan.table)}`,
		);
		for (const object of [...indexes, ...plan.triggers]) {
			const { type, name, sql } = object;
			operation = `restore ${type} ${quoteIdentifier(name)}`;
			if (!sql || (type !== 'index' && type !== 'trigger'))
				refuse(plan.table, name, 'the dependent definition is unread');
			database.exec(qualifySchemaDefinition(sql, type));
			const restored = database
				.prepare(
					'SELECT sql, tbl_name FROM main.sqlite_schema WHERE type = ? AND name = ?',
				)
				.get(type, name);
			if (restored?.sql !== sql || restored.tbl_name !== object.tbl_name)
				refuse(plan.table, name, 'its SQL or owner changed during replay');
		}
		if (plan.autoincrement) {
			operation = 'restore sequence';
			database
				.prepare('DELETE FROM main.sqlite_sequence WHERE name = ?')
				.run(plan.table);
			if (sequence !== undefined)
				database
					.prepare('INSERT INTO main.sqlite_sequence (name, seq) VALUES (?, ?)')
					.run(plan.table, sequence);
			if (
				readSequence(database, plan.table) !== sequence ||
				readSequence(database, scratch) !== undefined
			)
				refuse(
					plan.table,
					'sqlite_sequence',
					'the sequence was not restored at the final address',
				);
		}
		operation = 'verify retained foreign keys';
		const related = relatedForeignKeys(database, plan);
		for (const source of new Set([...previousKeys.keys(), ...related.keys()])) {
			if (previousKeys.get(source) !== related.get(source))
				refuse(
					plan.table,
					source,
					'a retained foreign key changed its binding or action order',
				);
		}
		verifyTableProofs(database, plan.table, plan.proofs);
	} catch (cause) {
		if (cause instanceof SqliteMigrateRefusalError) throw cause;
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			`SQLite rebuild of ${quoteIdentifier(plan.table)} failed during ${operation}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ table: plan.table, object: operation },
			{ cause },
		);
	}
}
