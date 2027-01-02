import { isDeepStrictEqual } from 'node:util';
import {
	compareSchemata as compareStructure,
	shouldEmitAutoFkIndex,
} from '@dbsp/adapter-pgsql/internal';
import { ModelIRImpl } from '@dbsp/core';
import { enumAddDelta, escapeDiagnosticText } from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	ColumnIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	TableIR,
	UniqueConstraintIR,
} from '@dbsp/types';
import { classifySqliteColumn } from '../values/column-type.js';
import {
	bindSqliteEnumColumns,
	sqliteEnumType,
	withSqliteEnum,
} from '../values/enum.js';
import {
	generateDDL,
	isFullIndex,
	lookupIndexBase,
	schemaIndexes,
} from './ddl.js';
import { canonicalKeyDefault, readDefault, renderDefault } from './defaults.js';
import {
	ENUM_DISAGREEMENT,
	primaryColumns,
	type SqliteIntrospectedModel,
	type SqliteSchemaWarning,
	type SqliteTableFacts,
} from './introspect.js';
import {
	changesDecimalDeclaration,
	keyColumnProblem,
	keyColumns,
	sameKeyEncoding,
	withoutImpliedColumnUnique,
} from './keys.js';
import {
	expressionSql,
	keySignature,
	quoteIdentifier,
	quoteText,
	renderCheck,
	sqliteName,
	textOrNullDefault,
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

// SQLite addresses cannot contain NUL. The comparison uses this prefix for
// observations whose physical and PostgreSQL-derived identities must differ.
const INTERNAL_NAME = '\0';

const STRUCTURE_OPTIONS = {
	schema: 'main',
	// SQLite supplies its own lookup indexes. No snapshot index is a PostgreSQL
	// automatic lookup, even when its spelling happens to match.
	observedIndexInventory: {
		schema: 'main',
		names: new Set<string>(),
		indexes: new Map<never, never>(),
		partitionLookupKeys: new Set<string>(),
	},
	skipExistingFkIndexCreates: true,
};

/** Compare an authored model with the main catalogue captured by introspect(). */
export function compareSchemata(
	desired: ModelIR,
	observed: SqliteIntrospectedModel,
): SqliteSchemaDiff {
	generateDDL(desired);
	return compareSqliteCatalogue(desired, observed);
}

/** Use the former ref declaration when its storage is what the catalogue has. */
export function retainingFormerRefTypes(
	table: TableIR,
	live: TableIR | undefined,
): TableIR {
	if (!live || !table.columns.some(({ dbTypeInherited }) => dbTypeInherited))
		return table;
	const observed = new Map(
		live.columns.map((column) => [sqliteName(column.name), column]),
	);
	const columns = table.columns.map((column) => {
		const actual = observed.get(sqliteName(column.name));
		// A logical-only ref could not have declared a named SQLite enum.
		if (
			!column.dbTypeInherited ||
			!actual ||
			actual.originalDbTypeSchemaScope === 'target'
		)
			return column;
		const {
			originalDbType: _dbType,
			originalDbTypeSchema: _schema,
			originalDbTypeSchemaScope: _scope,
			dbTypeInherited: _inherited,
			...former
		} = column;
		let formerType: ReturnType<typeof classifySqliteColumn>;
		try {
			formerType = classifySqliteColumn(former);
		} catch (error) {
			if (!(error instanceof TypeError)) throw error;
			return column;
		}
		return isDeepStrictEqual(formerType, classifySqliteColumn(actual))
			? former
			: column;
	});
	return columns.some((column, i) => column !== table.columns[i])
		? { ...table, columns }
		: table;
}

/** Compare a validated authored model with migration-specific retained addresses. */
export function compareSqliteCatalogue(
	desired: ModelIR,
	observed: SqliteIntrospectedModel,
	retain: readonly string[] = [],
): SqliteSchemaDiff {
	const objects = new Map(
		observed.objects.map((object) => [sqliteName(object.name), object]),
	);
	const live = new Map(
		[...observed.tables.values()].map((table) => [
			sqliteName(table.name),
			observedEnumColumns(table, observed.sqlite.get(table.name)),
		]),
	);
	const authored = new Map(
		[...desired.tables.values()].map((table) => [
			sqliteName(table.name),
			bindSqliteEnumColumns(
				retainingFormerRefTypes(table, live.get(sqliteName(table.name))),
				desired.enums,
			),
		]),
	);
	const addresses = new Map(
		[...observed.sqlite].map(([name, facts]) => [
			sqliteName(name),
			{ name, columns: namesOf(facts.columns.keys()) },
		]),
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
	refuseEnumChanges(desired, observed, authored, objects, blocked, refuse);

	const indexes = schemaIndexes(desired);
	const wanted = new Map<string, TableIR>();
	const current = new Map<string, TableIR>();
	for (const table of live.values()) {
		const facts = observed.sqlite.get(table.name);
		const declaration = authored.get(sqliteName(table.name));
		current.set(
			table.name,
			projectObserved(
				table,
				facts,
				declaration,
				declaration ? (indexes.get(declaration.name) ?? []) : [],
			),
		);
	}
	for (const [key, table] of authored) {
		if (blocked.has(key)) continue;
		const found = live.get(key);
		const facts = found && observed.sqlite.get(found.name);
		const changedEnum = found && changedEnumIdentity(found, table);
		if (found && changedEnum !== undefined) {
			refuse(
				found.name,
				'SQLite cannot change the declared enum identity of an existing column',
				changedEnum,
			);
			continue;
		}
		const keyProblem = found && retainedKeyProblem(found, table, facts);
		if (keyProblem) {
			refuse(found.name, keyProblem.reason, keyProblem.column);
			continue;
		}
		const address = addressOf(addresses, table.name);
		const checks = storageChecks(table, address);
		const liveGuards = namesOf(facts?.storageChecks.keys() ?? []);
		const guardNames = namesOf(
			[...checks, ...(found ? storageChecks(found, address) : [])].map(
				({ name }) => name,
			),
		);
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
		const liveChecks = new Map(
			found?.checkConstraints
				?.filter(({ name }) => !facts?.anonymousChecks.has(name))
				.map((check) => [sqliteName(check.name), check]),
		);
		wanted.set(
			address.name,
			projectDesired(
				table,
				addresses,
				indexes.get(table.name) ?? [],
				current.get(address.name),
				[
					...(table.checkConstraints ?? []).map((check) => {
						const key = sqliteName(check.name);
						const liveCheck = liveChecks.get(key);
						const expression = renderCheck(check.expression);
						return {
							...check,
							name: liveCheck?.name ?? liveGuards.get(key) ?? check.name,
							expression:
								liveCheck &&
								checkBody(liveCheck.expression) === checkBody(expression)
									? liveCheck.expression
									: expression,
						};
					}),
					...checks.map((check) => ({
						...check,
						name: liveGuards.get(sqliteName(check.name)) ?? check.name,
					})),
				],
			),
		);
	}
	const external = [...(desired.externalTables ?? []), ...retain].map(
		(name) => addressOf(addresses, name).name,
	);
	const compare = () => {
		const active = new Map(
			[...wanted].filter(([name]) => !blocked.has(sqliteName(name))),
		);
		const retained = [...current.keys()].filter((name) =>
			blocked.has(sqliteName(name)),
		);
		// The common comparison needs the observed FKs of refused tables to
		// annotate key removals elsewhere. External addresses keep them out of scope.
		return compareStructure(
			comparableModel(active, [...external, ...retained]),
			comparableModel(current),
			STRUCTURE_OPTIONS,
		);
	};
	const initial = compare();
	const before = blocked.size;
	refuseDependentChanges(
		initial.changes.map(describeChange),
		observed,
		objects,
		external.filter((name) => !authored.has(sqliteName(name))),
		blocked,
		refuse,
	);
	const diff = blocked.size === before ? initial : compare();
	return {
		changes: diff.changes.map(describeChange),
		summary: diff.summary,
		hasDestructive: diff.hasDestructive,
		warnings: observed.warnings,
		refusals,
	};
}

function comparableModel(
	tables: ReadonlyMap<string, TableIR>,
	external: readonly string[] = [],
): ModelIR {
	// A refused target can still be the target of an observed FK. Keep the
	// reference structurally comparable without asking the IR to validate its key.
	const targets = new Set(external);
	for (const { foreignKeys } of tables.values())
		for (const { references } of foreignKeys)
			if (!tables.has(references.table)) targets.add(references.table);
	return new ModelIRImpl(
		new Map(tables),
		new Map(),
		undefined,
		undefined,
		undefined,
		targets,
	);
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

function retainedKeyProblem(
	live: TableIR,
	desired: TableIR,
	facts: SqliteTableFacts | undefined,
): { column: string; reason: string } | undefined {
	const keys = keyColumns(desired);
	const observed = new Map(
		live.columns.map((column) => [sqliteName(column.name), column]),
	);
	for (const column of desired.columns) {
		const name = sqliteName(column.name);
		const previous = observed.get(name);
		if (!previous || !keys.has(name)) continue;
		const source = classifySqliteColumn(previous);
		const target = classifySqliteColumn(column);
		if (changesDecimalDeclaration(source, target)) continue;
		if (!sameKeyEncoding(source, target)) {
			return {
				column: previous.name,
				reason:
					'The existing values may use a different key representation. Normalize the values and change the type without the key, then install the key.',
			};
		}
		const reason = keyColumnProblem(
			previous,
			facts?.columns.get(previous.name)?.defaultSql ?? null,
		);
		if (reason) return { column: previous.name, reason };
	}
}

function defaultSql(
	sql: string | null | undefined,
	column: ColumnIR,
	keyed: boolean,
): ColumnIR['default'] {
	if (sql === undefined || sql === null) return undefined;
	if (keyed) {
		const canonical = canonicalKeyDefault(column, sql);
		if (canonical !== undefined) return { sql: canonical };
	}
	const text = trimSqliteWhitespace(sql);
	if (sqliteName(text) === 'null') return { sql: 'NULL' };
	const type = classifySqliteColumn(column);
	if (type.kind === 'vector') return readDefault(text, type);
	if (type.kind === 'enum') {
		const literal = textOrNullDefault(text);
		if (typeof literal === 'string') return { sql: quoteText(literal) };
	}
	if (type.kind === 'decimal' && type.scale !== undefined) {
		const literal = textOrNullDefault(text);
		if (literal !== undefined)
			return { sql: literal === null ? 'NULL' : quoteText(literal) };
	}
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
	keyed: boolean,
): ColumnIR {
	const declaration = columnStorage(
		classifySqliteColumn(column),
		name,
	).declaration;
	const defaultValue = defaultSql(sql, column, keyed);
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
		const type = classifySqliteColumn(column);
		const guard = columnStorage(type, name).guard;
		return guard === undefined
			? []
			: [{ name: guardName(name, type), expression: `CHECK (${guard})` }];
	});
}

function observedEnumColumns(
	table: TableIR,
	facts: SqliteTableFacts | undefined,
): TableIR {
	if (!facts?.enumColumns?.size) return table;
	return {
		...table,
		columns: table.columns.map((column) => {
			const definition = facts.enumColumns?.get(column.name);
			return definition ? withSqliteEnum(column, definition) : column;
		}),
	};
}

function changedEnumIdentity(
	live: TableIR,
	desired: TableIR,
): string | undefined {
	const wanted = new Map(
		desired.columns.map((column) => [sqliteName(column.name), column]),
	);
	for (const column of live.columns) {
		const next = wanted.get(sqliteName(column.name));
		if (next && sqliteEnumType(column)?.name !== sqliteEnumType(next)?.name)
			return column.name;
	}
}

function removesOneLabel(
	previous: readonly string[],
	next: readonly string[],
): boolean {
	const removed = previous.findIndex((label, index) => label !== next[index]);
	return (
		previous.length === next.length + 1 &&
		previous
			.filter((_, index) => index !== removed)
			.every((label, index) => label === next[index])
	);
}

function refuseEnumChanges(
	desired: ModelIR,
	observed: SqliteIntrospectedModel,
	authored: ReadonlyMap<string, TableIR>,
	objects: ReadonlyMap<string, SqliteIntrospectedModel['objects'][number]>,
	blocked: ReadonlySet<string>,
	refuse: Refuse,
): void {
	if (!desired.enums?.size) return;
	const unread = [...objects].find(
		([key, object]) =>
			object.type === 'table' &&
			object.nativeTableKind === undefined &&
			!key.startsWith('sqlite_') &&
			!observed.sqlite.get(object.name)?.enumColumns,
	);
	for (const [name, next] of desired.enums) {
		const previous = observed.enums?.get(name);
		const delta = previous ? enumAddDelta(next, previous) : undefined;
		if (delta?.kind === 'none') continue;
		const copies = [...observed.sqlite].filter(([, facts]) =>
			[...(facts.enumColumns?.values() ?? [])].some(
				(type) => type.name === name,
			),
		);
		let reason: string | undefined;
		if (previous === undefined && copies.length > 0) {
			reason = ENUM_DISAGREEMENT;
		} else if (
			previous &&
			delta?.kind === 'unsupported' &&
			!removesOneLabel(previous.values, next.values)
		) {
			reason =
				'SQLite can only add one enum label after an existing label, or remove one label';
		} else {
			const inaccessible = copies.find(([table, facts]) => {
				const key = sqliteName(table);
				const columns = authored.get(key)?.columns;
				return (
					blocked.has(key) ||
					!columns ||
					[...(facts.enumColumns ?? [])].some(
						([column, type]) =>
							type.name === name &&
							!columns.some(
								(wanted) =>
									sqliteName(wanted.name) === sqliteName(column) &&
									sqliteEnumType(wanted)?.name === name,
							),
					)
				);
			});
			const table = inaccessible?.[0] ?? unread?.[1].name;
			if (table !== undefined)
				reason = `The SQLite enum transition needs a readable managed declaration for "${table}"`;
		}
		if (reason !== undefined)
			for (const user of authored.values()) {
				if (
					!blocked.has(sqliteName(user.name)) &&
					user.columns.some((column) => sqliteEnumType(column)?.name === name)
				)
					refuse(user.name, reason, name);
			}
	}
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
	const declaredPrimary = primaryColumns(table);
	const primary = columns(declaredPrimary);
	const keyed = keyColumns(table);
	const liveIndexes = new Map(
		live?.indexes.flatMap(({ name }) =>
			name === undefined
				? []
				: [[sqliteName(physicalName(name)), name] as const],
		),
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
				withoutImpliedColumnUnique(column, declaredPrimary),
				name,
				authoredDefault(column),
				column.nullable && !primary.includes(name),
				keyed.has(sqliteName(column.name)),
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
	const sameDefinition = new Set(
		desired.indexes.flatMap((index) =>
			index.columns.length === 1 && !index.unique && index.where === undefined
				? index.columns
				: [],
		),
	);
	const full = { ...desired, indexes: desired.indexes.filter(isFullIndex) };
	const lookups = new Set(
		desired.foreignKeys.flatMap(({ columns: [column, ...rest] }) =>
			column !== undefined &&
			rest.length === 0 &&
			!shouldEmitAutoFkIndex(full, column) &&
			live.foreignKeys.some(
				({ columns }) => columns.length === 1 && columns[0] === column,
			)
				? [column]
				: [],
		),
	);
	const selected = new Map<string, { index: IndexIR; ordinal: string }>();
	for (const index of live.indexes) {
		const [column] = index.columns;
		if (
			!index.name ||
			column === undefined ||
			index.columns.length !== 1 ||
			index.unique ||
			index.where !== undefined ||
			!lookups.has(column) ||
			names.has(sqliteName(index.name)) ||
			sameDefinition.has(column)
		)
			continue;
		const base = sqliteName(lookupIndexBase(live.name, column));
		const name = sqliteName(index.name);
		const suffix = name.slice(base.length + 1);
		const ordinal =
			name === base
				? ''
				: name.startsWith(`${base}_`) && /^[1-9]\d*$/.test(suffix)
					? suffix
					: undefined;
		if (ordinal === undefined) continue;
		const incumbent = selected.get(column)?.ordinal;
		if (
			incumbent === undefined ||
			ordinal.length < incumbent.length ||
			(ordinal.length === incumbent.length && ordinal < incumbent)
		)
			selected.set(column, { index, ordinal });
	}
	return [...selected.values()].map(({ index }) => index);
}

function checkBody(expression: string): string {
	// The catalogue reader and renderCheck both produce CHECK (...).
	return trimSqliteWhitespace(expression.slice('CHECK ('.length, -1));
}

function projectObserved(
	table: TableIR,
	facts: SqliteTableFacts | undefined,
	desired: TableIR | undefined,
	requestedIndexes: readonly (IndexIR & { name: string })[],
): TableIR {
	const primary = desired === undefined ? [] : primaryColumns(desired);
	const desiredColumns = new Map(
		desired?.columns.map((column) => [
			sqliteName(column.name),
			withoutImpliedColumnUnique(column, primary),
		]),
	);
	const keyed = desired && keyColumns(desired);
	const requestedNames = new Set(
		requestedIndexes.map(({ name }) => sqliteName(name)),
	);
	const enumChecks = new Map(
		[...(facts?.enumColumns ?? [])].map(([name, definition]) => {
			const type = { kind: 'enum', definition } as const;
			return [
				sqliteName(guardName(name, type)),
				`CHECK (${columnStorage(type, name).guard})`,
			];
		}),
	);
	return {
		...table,
		...(table.uniqueConstraints && {
			uniqueConstraints: table.uniqueConstraints.map((key) => ({
				...key,
				name: INTERNAL_NAME + key.name,
			})),
		}),
		indexes: table.indexes.map((index) => {
			const [column] = index.columns;
			if (
				column === undefined ||
				index.columns.length !== 1 ||
				index.unique !== true ||
				index.name !== `${table.name}_${column}_key`
			)
				return index;
			const next = desiredColumns.get(sqliteName(column));
			const removesColumnUnique =
				next?.unique !== true &&
				next !== undefined &&
				table.columns.some(({ name, unique }) => name === column && unique);
			if (!removesColumnUnique && !requestedNames.has(sqliteName(index.name)))
				return index;
			// A SQLite explicit index occupies its own address and still
			// enforces uniqueness if the column constraint is removed.
			return { ...index, name: INTERNAL_NAME + index.name };
		}),
		columns: table.columns.map((column) => {
			// SQLite fills this key without AUTOINCREMENT, and then ignores its default.
			const native = column.autoIncrement && facts?.rowidGeneration === 'rowid';
			const declared = desiredColumns.get(sqliteName(column.name));
			const autoIncrement = native
				? declared?.autoIncrement === true
				: column.autoIncrement === true;
			return projectColumn(
				{ ...column, autoIncrement },
				column.name,
				native && autoIncrement
					? null
					: facts?.columns.get(column.name)?.defaultSql,
				column.nullable,
				keyed?.has(sqliteName(column.name)) ?? false,
			);
		}),
		checkConstraints: [
			...(table.checkConstraints ?? []).map((check) =>
				facts?.anonymousChecks.has(check.name)
					? { ...check, name: INTERNAL_NAME + check.name }
					: check,
			),
			...[...(facts?.storageChecks ?? [])].map(([name, expression]) => ({
				name,
				expression: enumChecks.get(sqliteName(name)) ?? expression,
			})),
		],
	};
}

function physicalName(name: string): string {
	return name.startsWith(INTERNAL_NAME)
		? name.slice(INTERNAL_NAME.length)
		: name;
}

function describeChange(change: SchemaChange): SchemaChange {
	const referencedBy = change.meta?.referencedBy as
		| readonly { keyName?: string }[]
		| undefined;
	const references = referencedBy?.map((key) =>
		key.keyName?.startsWith(INTERNAL_NAME)
			? { ...key, keyName: physicalName(key.keyName) }
			: key,
	);
	const meta =
		references === undefined
			? change.meta
			: { ...change.meta, referencedBy: references };
	const unique = change.meta?.uniqueConstraint as
		| UniqueConstraintIR
		| undefined;
	if (unique?.name.startsWith(INTERNAL_NAME)) {
		const name = physicalName(unique.name);
		return {
			...change,
			details: change.details.replace(
				`"${unique.name.replaceAll('"', '""')}"`,
				() => quoteIdentifier(name),
			),
			meta: { ...meta, uniqueConstraint: { ...unique, name } },
		};
	}
	const index = change.meta?.index as IndexIR | undefined;
	if (index?.name?.startsWith(INTERNAL_NAME)) {
		const name = physicalName(index.name);
		return {
			...change,
			details: change.details.replace(escapeDiagnosticText(index.name), () =>
				escapeDiagnosticText(name),
			),
			meta: { ...meta, index: { ...index, name } },
		};
	}
	if (change.kind !== 'drop_check_constraint') return change;
	const check = change.meta?.check as CheckConstraintIR | undefined;
	if (!check?.name.startsWith(INTERNAL_NAME)) return change;
	const name = physicalName(check.name);
	return {
		...change,
		details: `Drop anonymous ${check.expression} (catalogue observation ${name})`,
		meta: { ...change.meta, check: { ...check, name }, anonymous: true },
	};
}

type Refuse = (table: string, reason: string, object?: string) => void;

function refuseDependentChanges(
	changes: readonly SchemaChange[],
	observed: SqliteIntrospectedModel,
	objects: ReadonlyMap<string, SqliteIntrospectedModel['objects'][number]>,
	external: readonly string[],
	blocked: ReadonlySet<string>,
	refuse: Refuse,
): void {
	const queue = [...blocked, ...external.map(sqliteName)];
	const reasons = new Set<string>();
	const reject = ({ table, object, reason }: SqliteSchemaRefusal) => {
		const key = sqliteName(table);
		const alreadyBlocked = blocked.has(key);
		const identity = JSON.stringify([key, object, reason]);
		if (reasons.has(identity)) return;
		reasons.add(identity);
		refuse(table, reason, object);
		if (!alreadyBlocked) queue.push(key);
	};
	const dependents = new Map<string, SqliteSchemaRefusal[]>();
	const depend = (table: string, refusal: SqliteSchemaRefusal) => {
		const key = sqliteName(table);
		const assigned = dependents.get(key);
		if (assigned) assigned.push(refusal);
		else dependents.set(key, [refusal]);
	};
	const drops = new Map<string, string>();
	const removedOwners = new Map<string, string>();
	for (const change of changes) {
		if (change.kind === 'drop_table')
			removedOwners.set(sqliteName(change.table), change.table);
		if (change.kind === 'drop_index') {
			const index = change.meta?.index as IndexIR | undefined;
			if (index?.name !== undefined)
				drops.set(sqliteName(index.name), change.table);
		}
	}
	for (const change of changes) {
		if (
			change.kind === 'add_foreign_key' ||
			change.kind === 'alter_foreign_key'
		) {
			const fk = change.meta?.fk as ForeignKeyIR | undefined;
			if (fk)
				depend(fk.references.table, {
					table: change.table,
					object: `foreign key (${fk.columns.join(', ')})`,
					reason: `The referenced SQLite table "${fk.references.table}" is refused`,
				});
		}
		const name =
			change.kind === 'create_table'
				? change.table
				: change.kind === 'create_index'
					? (change.meta?.index as IndexIR | undefined)?.name
					: undefined;
		if (name === undefined) continue;
		const key = sqliteName(name);
		const occupant = objects.get(key);
		if (!occupant) continue;
		const refusal = {
			table: change.table,
			object: name,
			reason: `SQLite name "${name}" is occupied by ${occupant.type} "${occupant.name}" on "${occupant.table}"`,
		};
		const release =
			drops.get(key) ?? removedOwners.get(sqliteName(occupant.table));
		if (release === undefined) reject(refusal);
		else depend(release, refusal);
	}
	const references = new Map(
		[...observed.foreignKeyReferences].map(([name, parents]) => [
			sqliteName(name),
			{ name, parents },
		]),
	);
	let unknownInventory = false;
	for (const key of queue) {
		for (const refusal of dependents.get(key) ?? []) reject(refusal);
		const source = references.get(key);
		if (!source) continue;
		if (source.parents === null) {
			if (unknownInventory) continue;
			unknownInventory = true;
		}
		for (const parent of source.parents ?? removedOwners.keys()) {
			const table = removedOwners.get(sqliteName(parent));
			if (table === undefined) continue;
			reject({
				table,
				object: source.name,
				reason:
					source.parents === null
						? `Cannot drop this table while the foreign-key inventory of retained table "${source.name}" is unread`
						: `Cannot drop this table while retained table "${source.name}" references it`,
			});
		}
	}
}
