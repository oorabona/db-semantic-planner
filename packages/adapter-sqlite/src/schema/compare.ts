import {
	compareSchemata as compareStructure,
	shouldEmitAutoFkIndex,
} from '@dbsp/adapter-pgsql/internal';
import { ModelIRImpl } from '@dbsp/core';
import { SQLITE_CAPABILITIES } from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	ColumnIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	TableIR,
} from '@dbsp/types';
import { classifySqliteColumn } from '../values/column-type.js';
import { generateDDL, lookupIndexBase, schemaIndexes } from './ddl.js';
import { renderDefault } from './defaults.js';
import {
	primaryColumns,
	type SqliteIntrospectedModel,
	type SqliteSchemaWarning,
	type SqliteTableFacts,
} from './introspect.js';
import {
	expressionSql,
	keySignature,
	renderCheck,
	sqliteName,
	trimSqliteWhitespace,
} from './sql.js';
import { columnStorage, guardName, readColumnType } from './storage.js';

type SchemaDiff = ReturnType<typeof compareStructure>;
type SchemaChange = SchemaDiff['changes'][number];

export type SqliteSchemaRefusal = Omit<SqliteSchemaWarning, 'advisory'>;

export interface SqliteSchemaDiff
	extends Pick<SchemaDiff, 'changes' | 'summary' | 'hasDestructive'> {
	readonly warnings: readonly SqliteSchemaWarning[];
	readonly refusals: readonly SqliteSchemaRefusal[];
}

interface TableAddress {
	readonly name: string;
	readonly columns: ReadonlyMap<string, string>;
}

const ANONYMOUS = '\0';

/** Compare an authored model with the main catalogue captured by introspect(). */
export function compareSchemata(
	desired: ModelIR,
	observed: SqliteIntrospectedModel,
): SqliteSchemaDiff {
	generateDDL(desired);
	const objects = new Map(
		observed.objects.map((object) => [sqliteName(object.name), object]),
	);
	const live = new Map(
		[...observed.tables.values()].map((table) => [
			sqliteName(table.name),
			table,
		]),
	);
	const authored = new Map(
		[...desired.tables.values()].map((table) => [
			sqliteName(table.name),
			table,
		]),
	);
	const addresses = new Map(
		[...live].map(([key, table]) => [key, tableAddress(table)]),
	);
	for (const [key, table] of authored) {
		const previous = addresses.get(key);
		addresses.set(key, tableAddress(table, previous));
	}

	const refusals: SqliteSchemaRefusal[] = [];
	const blocked = new Set<string>();
	const refuse = (table: string, reason: string, object?: string) => {
		blocked.add(sqliteName(table));
		refusals.push({
			table,
			reason,
			...(object === undefined ? {} : { object }),
		});
	};
	for (const warning of observed.warnings) {
		if (warning.advisory) continue;
		const key = sqliteName(warning.table);
		if (authored.has(key))
			refuse(warning.table, warning.reason, warning.object);
		else blocked.add(key);
	}
	for (const [key, object] of objects) {
		if (object.type !== 'table' || live.has(key) || key.startsWith('sqlite_'))
			continue;
		if (authored.has(key) && !blocked.has(key))
			refuse(object.name, 'SQLite table facts are unread');
		else blocked.add(key);
	}

	const indexes = schemaIndexes(desired);
	const wanted = new Map<string, TableIR>();
	const current = new Map<string, TableIR>();
	for (const table of live.values()) {
		const facts = observed.sqlite.get(table.name);
		current.set(table.name, projectObserved(table, facts));
	}
	for (const [key, table] of authored) {
		if (blocked.has(key)) continue;
		const found = live.get(key);
		const facts = found && observed.sqlite.get(found.name);
		const address = addressOf(addresses, table.name);
		const checks = storageChecks(table, address);
		const liveGuards = namesOf(facts?.storageChecks.keys() ?? []);
		const guardNames = namesOf(checks.map(({ name }) => name));
		const collision = found?.checkConstraints?.find(
			({ name }) =>
				!facts?.anonymousChecks.has(name) && guardNames.has(sqliteName(name)),
		);
		if (collision) {
			refuse(
				address.name,
				'A native CHECK occupies the generated storage CHECK name',
				collision.name,
			);
			continue;
		}
		const regularNames = namesOf(
			found?.checkConstraints
				?.filter(({ name }) => !facts?.anonymousChecks.has(name))
				.map(({ name }) => name) ?? [],
		);
		wanted.set(
			address.name,
			projectDesired(table, addresses, indexes.get(table.name) ?? [], found, [
				...(table.checkConstraints ?? []).map((check) => ({
					...check,
					name: regularNames.get(sqliteName(check.name)) ?? check.name,
					expression: renderCheck(check.expression),
				})),
				...checks.map((check) => ({
					...check,
					name: liveGuards.get(sqliteName(check.name)) ?? check.name,
				})),
			]),
		);
	}
	const external = new Set([...(desired.externalTables ?? [])].map(sqliteName));

	for (;;) {
		protectRetainedDependencies(
			observed,
			authored,
			live,
			external,
			blocked,
			refuse,
		);
		const active = (tables: ReadonlyMap<string, TableIR>) =>
			new Map([...tables].filter(([name]) => !blocked.has(sqliteName(name))));
		const left = new ModelIRImpl(
			active(wanted),
			new Map(),
			undefined,
			undefined,
			undefined,
			[...external].map((name) => addresses.get(name)?.name ?? name),
		);
		const right = new ModelIRImpl(active(current), new Map());
		const diff = compareStructure(left, right, {
			schema: 'main',
			dialectCapabilities: {
				...SQLITE_CAPABILITIES,
				supportsDDLCheckConstraints: true,
			},
		});
		const occupied = occupiedCreations(diff.changes, objects);
		if (occupied.length === 0) {
			return {
				changes: diff.changes.map(describeAnonymousCheck),
				summary: diff.summary,
				hasDestructive: diff.hasDestructive,
				warnings: observed.warnings,
				refusals,
			};
		}
		for (const { table, object, reason } of occupied)
			refuse(table, reason, object);
	}
}

function namesOf(names: Iterable<string>): ReadonlyMap<string, string> {
	return new Map([...names].map((name) => [sqliteName(name), name]));
}

function tableAddress(table: TableIR, previous?: TableAddress): TableAddress {
	return {
		name: previous?.name ?? table.name,
		columns: new Map([
			...(previous?.columns ?? []),
			...table.columns.map(({ name }) => {
				const key = sqliteName(name);
				return [key, previous?.columns.get(key) ?? name] as const;
			}),
		]),
	};
}

function addressOf(
	addresses: ReadonlyMap<string, TableAddress>,
	table: string,
): TableAddress {
	return (
		addresses.get(sqliteName(table)) ?? { name: table, columns: new Map() }
	);
}

function columnName(address: TableAddress, column: string): string {
	return address.columns.get(sqliteName(column)) ?? column;
}

function defaultSql(
	sql: string | null | undefined,
	column: ColumnIR,
): ColumnIR['default'] {
	if (sql === undefined || sql === null) return undefined;
	const text = trimSqliteWhitespace(sql);
	if (sqliteName(text) === 'null') return { sql: 'NULL' };
	const type = classifySqliteColumn(column);
	if (type.kind === 'integer' || type.kind === 'boolean') {
		const integer =
			/^([+-]?)[\t\n\f\r ]*(\d+)$/.exec(text) ??
			/^'[\t\n\v\f\r ]*([+-]?)(\d+)[\t\n\v\f\r ]*'$/.exec(text);
		if (integer) {
			const value = BigInt(`${integer[1]}${integer[2]}`);
			if (value >= -(2n ** 63n) && value < 2n ** 63n)
				return { sql: String(value) };
		}
	}
	return { sql: text };
}

function projectColumn(
	column: ColumnIR,
	name: string,
	sql: string | null | undefined,
	nullable: boolean,
): ColumnIR {
	const declaration = columnStorage(
		classifySqliteColumn(column),
		name,
	).declaration;
	const defaultValue = defaultSql(sql, column);
	return {
		type: column.type,
		...readColumnType(declaration),
		name,
		nullable,
		...(defaultValue === undefined ? {} : { default: defaultValue }),
		...(column.unique === true && { unique: true }),
		...(column.autoIncrement === true && { autoIncrement: true }),
	};
}

function authoredDefault(column: ColumnIR): string | undefined {
	if (column.default === undefined) return undefined;
	const rendered = renderDefault(column);
	return rendered.startsWith('(') ? rendered.slice(1, -1) : rendered;
}

function storageChecks(
	table: TableIR,
	address: TableAddress,
): CheckConstraintIR[] {
	return table.columns.flatMap((column) => {
		const name = columnName(address, column.name);
		const guard = columnStorage(classifySqliteColumn(column), name).guard;
		return guard === undefined
			? []
			: [{ name: guardName(name), expression: `CHECK (${guard})` }];
	});
}

function projectDesired(
	table: TableIR,
	addresses: ReadonlyMap<string, TableAddress>,
	indexes: readonly (IndexIR & { name: string })[],
	live: TableIR | undefined,
	checks: readonly CheckConstraintIR[],
): TableIR {
	const address = addressOf(addresses, table.name);
	const columns = (names: readonly string[]) =>
		names.map((name) => columnName(address, name));
	const primary = columns(primaryColumns(table));
	const liveIndexes = namesOf(
		live?.indexes.flatMap(({ name }) => (name === undefined ? [] : [name])) ??
			[],
	);
	const liveUniques = new Map(
		live?.uniqueConstraints?.map((key) => [
			keySignature(key.columns),
			key.name,
		]),
	);
	const desiredIndexes = indexes.map(
		({ name, columns: keys, unique, where }) => ({
			name: liveIndexes.get(sqliteName(name)) ?? name,
			columns: columns(keys),
			...(unique === undefined ? {} : { unique }),
			...(where === undefined
				? {}
				: { where: trimSqliteWhitespace(expressionSql(where)) }),
		}),
	);
	const { primaryKey: _key, primaryKeyName: _keyName, ...fields } = table;
	const result: TableIR = {
		...fields,
		name: address.name,
		columns: table.columns.map((column) => {
			const name = columnName(address, column.name);
			return projectColumn(
				column,
				name,
				authoredDefault(column),
				column.nullable && !primary.includes(name),
			);
		}),
		...(primary.length === 0 ? {} : { primaryKey: primary }),
		...(table.uniqueConstraints && {
			uniqueConstraints: table.uniqueConstraints.map((key) => ({
				...key,
				name: liveUniques.get(keySignature(key.columns)) ?? key.name,
				columns: columns(key.columns),
			})),
		}),
		foreignKeys: table.foreignKeys.map((fk): ForeignKeyIR => {
			const parent = addressOf(addresses, fk.references.table);
			return {
				columns: columns(fk.columns),
				references: {
					table: parent.name,
					columns: fk.references.columns.map((name) =>
						columnName(parent, name),
					),
				},
				...(fk.onDelete === undefined ? {} : { onDelete: fk.onDelete }),
				...(fk.onUpdate === undefined ? {} : { onUpdate: fk.onUpdate }),
			};
		}),
		indexes: desiredIndexes,
		checkConstraints: checks,
	};
	const coverage = {
		...result,
		indexes: desiredIndexes.slice(0, table.indexes.length),
	};
	return {
		...result,
		indexes: [...desiredIndexes, ...retainedLookups(coverage, live)],
	};
}

function retainedLookups(
	desired: TableIR,
	live: TableIR | undefined,
): readonly IndexIR[] {
	if (!live) return [];
	const names = namesOf(
		desired.indexes.flatMap(({ name }) => (name === undefined ? [] : [name])),
	);
	const lookups = new Set(
		desired.foreignKeys.flatMap(({ columns: [column, ...rest] }) =>
			column !== undefined &&
			rest.length === 0 &&
			!shouldEmitAutoFkIndex(desired, column) &&
			live.foreignKeys.some(
				({ columns }) => columns.length === 1 && columns[0] === column,
			)
				? [column]
				: [],
		),
	);
	return live.indexes.filter((index) => {
		const [column] = index.columns;
		if (
			!index.name ||
			column === undefined ||
			index.columns.length !== 1 ||
			index.unique ||
			index.where !== undefined ||
			!lookups.has(column) ||
			names.has(sqliteName(index.name))
		)
			return false;
		const base = sqliteName(lookupIndexBase(live.name, column));
		const name = sqliteName(index.name);
		return (
			name === base ||
			(name.startsWith(`${base}_`) &&
				/^[1-9]\d*$/.test(name.slice(base.length + 1)))
		);
	});
}

function projectObserved(
	table: TableIR,
	facts: SqliteTableFacts | undefined,
): TableIR {
	return {
		...table,
		columns: table.columns.map((column) =>
			projectColumn(
				column,
				column.name,
				facts?.columns.get(column.name)?.defaultSql,
				column.nullable,
			),
		),
		checkConstraints: [
			...(table.checkConstraints ?? []).map((check) =>
				facts?.anonymousChecks.has(check.name)
					? { ...check, name: ANONYMOUS + check.name }
					: check,
			),
			...[...(facts?.storageChecks ?? [])].map(([name, expression]) => ({
				name,
				expression,
			})),
		],
	};
}

function describeAnonymousCheck(change: SchemaChange): SchemaChange {
	if (change.kind !== 'drop_check_constraint') return change;
	const check = change.meta?.check as CheckConstraintIR | undefined;
	if (!check?.name.startsWith(ANONYMOUS)) return change;
	const name = check.name.slice(ANONYMOUS.length);
	return {
		...change,
		details: `Drop anonymous ${check.expression} (catalogue observation ${name})`,
		meta: { ...change.meta, check: { ...check, name }, anonymous: true },
	};
}

type Refuse = (table: string, reason: string, object?: string) => void;

function protectRetainedDependencies(
	observed: SqliteIntrospectedModel,
	authored: ReadonlyMap<string, TableIR>,
	live: ReadonlyMap<string, TableIR>,
	external: ReadonlySet<string>,
	blocked: Set<string>,
	refuse: Refuse,
): void {
	const references = new Map(
		[...observed.foreignKeyReferences].map(([name, parents]) => [
			sqliteName(name),
			{ name, parents },
		]),
	);
	const queue = [...blocked];
	for (const key of queue) {
		const source = references.get(key);
		if (source === undefined) continue;
		for (const parent of source.parents ?? live.keys()) {
			const address = sqliteName(parent);
			const table = live.get(address);
			if (
				!table ||
				authored.has(address) ||
				external.has(address) ||
				blocked.has(address)
			)
				continue;
			refuse(
				table.name,
				source.parents === null
					? `Cannot drop this table while the foreign-key inventory of retained table "${source.name}" is unread`
					: `Cannot drop this table while retained table "${source.name}" references it`,
				source.name,
			);
			queue.push(address);
		}
	}
}

function occupiedCreations(
	changes: readonly SchemaChange[],
	objects: ReadonlyMap<string, SqliteIntrospectedModel['objects'][number]>,
): SqliteSchemaRefusal[] {
	const drops = new Set<string>();
	const removedOwners = new Set<string>();
	for (const change of changes) {
		if (change.kind === 'drop_table')
			removedOwners.add(sqliteName(change.table));
		if (change.kind === 'drop_index') {
			const index = change.meta?.index as IndexIR | undefined;
			if (index?.name !== undefined) drops.add(sqliteName(index.name));
		}
	}
	return changes.flatMap((change) => {
		const name =
			change.kind === 'create_table'
				? change.table
				: change.kind === 'create_index'
					? (change.meta?.index as IndexIR | undefined)?.name
					: undefined;
		if (name === undefined) return [];
		const key = sqliteName(name);
		const occupant = objects.get(key);
		if (
			!occupant ||
			drops.has(key) ||
			removedOwners.has(sqliteName(occupant.table))
		)
			return [];
		return [
			{
				table: change.table,
				object: name,
				reason: `SQLite name "${name}" is occupied by ${occupant.type} "${occupant.name}" on "${occupant.table}"`,
			},
		];
	});
}
