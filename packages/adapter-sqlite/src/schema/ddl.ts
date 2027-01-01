import { shouldEmitAutoFkIndex } from '@dbsp/adapter-pgsql/internal';
import { readForeignKeyName } from '@dbsp/core/internal';
import type {
	ColumnIR,
	CreateIndexOptions,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	TableIR,
} from '@dbsp/types';
import {
	classifySqliteColumn,
	type SqliteColumnType,
} from '../values/column-type.js';
import { bindSqliteEnumColumns } from '../values/enum.js';
import { renderDefault } from './defaults.js';
import {
	foreignKeyOptionProblem,
	hasIndexStorageOptions,
	unsupportedCheckOptions,
	unsupportedCollation,
	unsupportedForeignKeyAction,
	unsupportedIndexMethod,
} from './feature-admission.js';
import { hasUniqueKey, primaryColumns } from './introspect.js';
import {
	decimalDefaultProblem,
	keyColumnProblem,
	keyColumns,
	withoutImpliedColumnUnique,
} from './keys.js';
import {
	expressionSql,
	keySignature,
	quoteIdentifier,
	quoteIndexColumn,
	renderCheck,
	requireMain,
	type SqliteSchemaOptions,
	sqliteName,
} from './sql.js';
import { columnStorage, guardName, readEnumCheck } from './storage.js';

type TableTypes = ReadonlyMap<string, SqliteColumnType>;

interface TypedTable {
	readonly definition: TableIR;
	readonly types: TableTypes;
}

/** Render SQLite schema creation statements from an authored model. */
export function generateDDL(
	model: ModelIR,
	options: SqliteSchemaOptions = {},
): string[] {
	requireMain(options);
	const { tables, indexes } = schemaStatements(model);
	return [...tables.values(), ...indexes.values()];
}

export function schemaStatements(model: ModelIR) {
	if ('sqlite' in model) {
		throw new Error(
			'Use an authored model to generate SQLite DDL. The snapshot can contain unread catalogue facts',
		);
	}
	if (model.sequences?.size || model.extensions?.length) {
		throw new Error(
			'SQLite schema DDL does not support sequences or extensions',
		);
	}

	const external = new Map(
		[...(model.externalTables ?? [])].map((name) => [sqliteName(name), name]),
	);
	for (const { name } of model.tables.values()) {
		const alias = external.get(sqliteName(name));
		if (alias !== undefined)
			fail(
				name,
				undefined,
				`conflicts with external SQLite table ${JSON.stringify(alias)}`,
			);
	}
	const indexes = schemaIndexes(model);
	const tables = new Map<string, TypedTable>();
	const usedEnums = new Set<string>();
	for (const table of model.tables.values()) {
		const definition = bindSqliteEnumColumns(table, model.enums);
		const types = readTypes(definition);
		for (const type of types.values()) {
			if (type.kind === 'enum') usedEnums.add(type.definition.name);
		}
		tables.set(sqliteName(table.name), {
			definition,
			types,
		});
	}
	for (const name of model.enums?.keys() ?? []) {
		if (!usedEnums.has(name))
			throw new Error(`SQLite enum "${name}" needs a declared column.`);
	}

	const createTables = new Map<string, string>();
	const createIndexes = new Map<string, string>();
	for (const { definition: table, types } of tables.values()) {
		const name = quoteIdentifier(table.name);
		checkTableFeatures(table);
		const keyed = keyColumns(table);
		for (const column of table.columns) {
			const name = sqliteName(column.name);
			const type = types.get(name);
			const reason = keyed.has(name)
				? keyColumnProblem(column)
				: type?.kind === 'decimal'
					? decimalDefaultProblem(column, type)
					: undefined;
			if (reason) fail(table.name, column.name, reason);
		}
		const primary = primaryColumns(table);
		const emitted = {
			...table,
			columns: table.columns.map((column) =>
				withoutImpliedColumnUnique(column, primary),
			),
		};
		const parts = renderColumns(emitted, types, primary);
		const constraints = constraintNames(emitted);
		if (
			primary.length !== 0 &&
			!table.columns.some((column) => column.autoIncrement === true)
		) {
			parts.push(
				`${named(table.primaryKeyName)}PRIMARY KEY (${keys(primary)})`,
			);
		}
		for (const unique of table.uniqueConstraints ?? []) {
			parts.push(`${named(unique.name)}UNIQUE (${keys(unique.columns)})`);
		}
		const participating = new Set<string>();
		for (const foreignKey of table.foreignKeys) {
			parts.push(
				renderForeignKey(table, foreignKey, tables, types, participating),
			);
		}
		for (const check of table.checkConstraints ?? []) {
			try {
				if (unsupportedCheckOptions(check)) {
					throw new Error('SQLite does not support this CHECK option');
				}
				const expression = renderCheck(check.expression);
				if (readEnumCheck({ name: check.name, expression }))
					throw new Error(
						'The CHECK matches a generated SQLite enum constraint',
					);
				parts.push(`${named(check.name)}${expression}`);
			} catch (error) {
				throw new Error(
					`SQLite table ${name}, CHECK ${JSON.stringify(check.name)}: ${errorText(error)}`,
					{ cause: error },
				);
			}
		}
		for (const column of table.columns) {
			const type = columnType(table, types, column.name);
			const guard = columnStorage(type, column.name).guard;
			if (guard !== undefined) {
				const constraint = guardName(column.name, type);
				if (constraints.has(sqliteName(constraint))) {
					fail(
						table.name,
						column.name,
						`generated CHECK ${JSON.stringify(constraint)} conflicts with a declared constraint`,
					);
				}
				parts.push(`${named(constraint)}CHECK (${guard})`);
			}
		}
		createTables.set(
			sqliteName(table.name),
			`CREATE TABLE "main".${name} (\n  ${parts.join(',\n  ')}\n);`,
		);
		for (const index of indexes.get(table.name) ?? []) {
			createIndexes.set(
				sqliteName(index.name),
				renderIndex(table, types, index),
			);
		}
	}
	return { tables: createTables, indexes: createIndexes };
}

function readTypes(table: TableIR): TableTypes {
	const types = new Map<string, SqliteColumnType>();
	for (const column of table.columns) {
		const key = sqliteName(column.name);
		if (types.has(key)) fail(table.name, column.name, 'duplicate column name');
		try {
			quoteIdentifier(column.name);
			types.set(key, classifySqliteColumn(column));
		} catch (error) {
			const declaration = column.originalDbType?.trim() ?? '';
			const precision =
				/^(?:(?:pg_catalog|"pg_catalog")\s*\.\s*)?(?:timestamptz|timestamp|time|"timestamptz"|"timestamp"|"time")\s*\(\s*(\d+)\s*\)/i.exec(
					declaration,
				);
			const hint =
				precision && Number(precision[1]) !== 6
					? '. Use the default precision'
					: /^(?:(?:pg_catalog|"pg_catalog")\s*\.\s*)?(?:real|float4|"float4")$/i.test(
								declaration,
							)
						? '. Use double precision'
						: '';
			fail(table.name, column.name, `${errorText(error)}${hint}`);
		}
	}
	if (types.size === 0) fail(table.name, undefined, 'a table needs a column');
	return types;
}

function columnType(
	table: TableIR,
	types: TableTypes,
	name: string,
): SqliteColumnType {
	const type = types.get(sqliteName(name));
	if (type === undefined) fail(table.name, name, 'missing column');
	return type;
}

function checkTableFeatures(table: TableIR): void {
	const reject = (field: string, guidance: string) =>
		fail(table.name, undefined, `unsupported "${field}" field. ${guidance}`);
	if (table.partition)
		reject('partition', 'Declare an ordinary table in the SQLite model.');
	if (table.catalog)
		reject('catalog', 'Generate DDL from the authored SQLite model.');
	if (table.comment !== undefined)
		reject(
			'comment',
			'Keep table comments in the application schema documentation.',
		);
	const rlsField =
		table.rlsEnabled === true
			? 'rlsEnabled'
			: table.policies?.length
				? 'policies'
				: undefined;
	if (rlsField)
		reject(
			rlsField,
			'Row-level security is a PostgreSQL feature. Remove the field from the SQLite model. Use a default filter for query selection or one database file per tenant for isolation.',
		);
	if (table.adopt)
		reject(
			'adopt',
			'Check the existing SQLite catalogue against the authored model.',
		);
	if (table.replace)
		reject(
			'replace',
			'Describe the desired table and the data changes in an explicit SQLite migration.',
		);
	if (table.readdress)
		reject(
			'readdress',
			'Declare the destination table and plan an explicit SQLite migration that preserves its rows.',
		);
}

function renderColumns(
	table: TableIR,
	types: TableTypes,
	primary: readonly string[],
): string[] {
	const shapes = new Set<string>();
	if (primary.length !== 0) {
		validateKeys(table, types, primary, 'primary key');
		shapes.add(keySignature(primary));
	}
	const addUnique = (name: string, columns: readonly string[]) => {
		validateKeys(table, types, columns, name);
		const shape = keySignature(columns);
		if (shapes.has(shape))
			fail(table.name, name, 'UNIQUE duplicates another UNIQUE or primary key');
		shapes.add(shape);
	};
	for (const unique of table.uniqueConstraints ?? []) {
		if (
			unique.nullsNotDistinct ||
			unique.include?.length ||
			unique.deferrable ||
			unique.initiallyDeferred
		) {
			fail(
				table.name,
				unique.name,
				'SQLite UNIQUE does not support NULLS NOT DISTINCT, INCLUDE or deferrability',
			);
		}
		addUnique(unique.name, unique.columns);
	}
	return table.columns.map((column) => {
		const type = columnType(table, types, column.name);
		const primaryColumn = primary.some(
			(item) => sqliteName(item) === sqliteName(column.name),
		);
		const name = quoteIdentifier(column.name);
		if (
			column.comment !== undefined ||
			column.identity !== undefined ||
			unsupportedCollation(column.collation)
		) {
			fail(
				table.name,
				column.name,
				'unsupported column comment, identity or collation. Use BINARY collation',
			);
		}
		if (column.unique) addUnique(column.name, [column.name]);
		if (
			column.autoIncrement &&
			(primary.length !== 1 ||
				!primaryColumn ||
				column.nullable ||
				type.kind !== 'integer' ||
				type.bits !== 32 ||
				column.default !== undefined)
		) {
			fail(
				table.name,
				column.name,
				'AUTOINCREMENT requires one non-null int4 primary-key column without a default',
			);
		}
		if (column.autoIncrement) {
			return `${name} INTEGER NOT NULL ${named(table.primaryKeyName)}PRIMARY KEY AUTOINCREMENT`;
		}
		return renderColumn(table.name, column, type, primaryColumn);
	});
}

function renderColumn(
	table: string,
	column: ColumnIR,
	type: SqliteColumnType,
	primary: boolean,
	defaultSql?: string,
): string {
	const storage = columnStorage(type, column.name);
	const nullable = column.nullable && !primary;
	let result = `${quoteIdentifier(column.name)} ${storage.declaration}`;
	if (!nullable) result += ' NOT NULL';
	if (column.unique) result += ` ${named(column.uniqueConstraintName)}UNIQUE`;
	if (column.default !== undefined) {
		try {
			result += ` DEFAULT ${defaultSql ?? renderDefault(column, nullable)}`;
		} catch (error) {
			throw new Error(
				`SQLite table ${JSON.stringify(table)}, column ${JSON.stringify(column.name)}: ${errorText(error)}`,
				{ cause: error },
			);
		}
	}
	return result;
}

/** Use the same column spelling as CREATE TABLE, with the type guard inline. */
export function addColumnDefinition(table: string, column: ColumnIR) {
	const type = classifySqliteColumn(column);
	const { declaration, guard } = columnStorage(type, column.name);
	const defaultSql =
		column.default === undefined ? undefined : renderDefault(column);
	const ownGuard =
		guard === undefined ? undefined : guardName(column.name, type);
	const inline =
		ownGuard === undefined ? '' : ` ${named(ownGuard)}CHECK (${guard})`;
	return {
		sql: renderColumn(table, column, type, false, defaultSql) + inline,
		declaration,
		guard: ownGuard,
		needsEmptyTable:
			(!column.nullable &&
				(defaultSql === undefined || defaultSql === 'NULL')) ||
			defaultSql?.startsWith('(') === true,
	};
}

function constraintNames(table: TableIR): Set<string> {
	const names = new Set<string>();
	const all = [
		table.primaryKeyName,
		...table.columns.map((column) => column.uniqueConstraintName),
		...(table.uniqueConstraints ?? []).map((unique) => unique.name),
		...(table.checkConstraints ?? []).map((check) => check.name),
		...table.foreignKeys.map(foreignKeyName),
	];
	for (const name of all) {
		if (name === undefined) continue;
		const key = sqliteName(name);
		if (names.has(key)) {
			fail(table.name, name, 'duplicate constraint name');
		}
		quoteIdentifier(name);
		names.add(key);
	}
	return names;
}

function foreignKeyName(foreignKey: ForeignKeyIR): string | undefined {
	return readForeignKeyName(foreignKey)?.name ?? foreignKey.name;
}

function renderForeignKey(
	table: TableIR,
	fk: ForeignKeyIR,
	tables: ReadonlyMap<string, TypedTable>,
	types: TableTypes,
	participating: Set<string>,
): string {
	const label = foreignKeyName(fk) ?? fk.columns.join(', ');
	const target = tables.get(sqliteName(fk.references.table));
	const optionProblem = foreignKeyOptionProblem(fk);
	if (optionProblem) fail(table.name, label, optionProblem);
	if (
		target === undefined ||
		!hasUniqueKey(target.definition, fk.references.columns) ||
		fk.columns.length !== fk.references.columns.length
	) {
		fail(
			table.name,
			label,
			`referenced SQLite table ${JSON.stringify(fk.references.table)} needs a complete declared unique key`,
		);
	}
	validateKeys(table, types, fk.columns, label);
	validateKeys(target.definition, target.types, fk.references.columns, label);
	for (const [index, referenced] of fk.references.columns.entries()) {
		const column = fk.columns[index];
		if (column === undefined)
			fail(table.name, label, 'missing foreign-key column');
		const source = sqliteName(column);
		if (participating.has(source))
			fail(table.name, label, 'overlapping foreign keys are unsupported');
		participating.add(source);
		const left = columnType(table, types, column);
		const right = columnType(target.definition, target.types, referenced);
		if (!equivalentKeys(left, right))
			fail(
				table.name,
				label,
				'foreign-key columns need compatible SQLite storage encodings',
			);
	}
	const onDelete = foreignKeyAction(fk.onDelete, table.name, label);
	const onUpdate = foreignKeyAction(fk.onUpdate, table.name, label);
	return `${named(foreignKeyName(fk))}FOREIGN KEY (${keys(fk.columns)}) REFERENCES ${quoteIdentifier(target.definition.name)} (${keys(fk.references.columns)})${onDelete === undefined ? '' : ` ON DELETE ${onDelete}`}${onUpdate === undefined ? '' : ` ON UPDATE ${onUpdate}`}`;
}

function equivalentKeys(
	source: SqliteColumnType,
	target: SqliteColumnType,
): boolean {
	return (
		(source.kind === 'integer' && target.kind === 'integer') ||
		(source.kind === 'text' && target.kind === 'text') ||
		(source.kind === 'enum' &&
			target.kind === 'enum' &&
			source.definition.name === target.definition.name) ||
		(source.kind === 'uuid' && target.kind === 'uuid') ||
		(source.kind === 'decimal' &&
			target.kind === 'decimal' &&
			source.scale !== undefined &&
			source.scale === target.scale)
	);
}

function foreignKeyAction(
	action: string | undefined,
	table: string,
	name: string,
) {
	if (unsupportedForeignKeyAction(action)) {
		fail(
			table,
			name,
			`unsupported SQLite foreign-key action ${JSON.stringify(action)}`,
		);
	}
	return action;
}

export function lookupIndexBase(table: string, column: string): string {
	return `idx_${table}_${column}`;
}

/** Whether a foreign-key column has no declared lookup, by SQLite's case-insensitive names. */
export function missingLookup(table: TableIR): (column: string) => boolean {
	const coverage = {
		...table,
		primaryKey: primaryColumns(table).map(sqliteName),
		columns: table.columns.map((column) => ({
			...column,
			name: sqliteName(column.name),
		})),
		indexes: table.indexes.map((index) => ({
			...index,
			columns: index.columns.map(sqliteName),
			...(index.method === undefined
				? {}
				: { method: sqliteName(index.method) }),
			...(index.where === undefined ? {} : { where: sqliteName(index.where) }),
		})),
	};
	return (column) => shouldEmitAutoFkIndex(coverage, sqliteName(column));
}

export function schemaIndexes(
	model: ModelIR,
): ReadonlyMap<string, readonly (IndexIR & { name: string })[]> {
	const names = new Map<string, string>();
	const indexes = new Map<string, (IndexIR & { name: string })[]>();
	for (const table of model.tables.values()) {
		registerObject(names, table.name, `table ${JSON.stringify(table.name)}`);
	}
	for (const table of model.tables.values()) {
		indexes.set(
			table.name,
			table.indexes.map((index) => {
				const name =
					index.name ?? lookupIndexBase(table.name, index.columns.join('_'));
				registerObject(
					names,
					name,
					`index ${JSON.stringify(name)} on ${JSON.stringify(table.name)}`,
				);
				return { ...index, name };
			}),
		);
	}
	for (const table of model.tables.values()) {
		const lacksLookup = missingLookup(table);
		const allocated = indexes.get(table.name);
		for (const foreignKey of table.foreignKeys) {
			const [column] = foreignKey.columns;
			if (
				foreignKey.columns.length !== 1 ||
				column === undefined ||
				!lacksLookup(column)
			)
				continue;
			const physical = table.columns.find(
				({ name }) => sqliteName(name) === sqliteName(column),
			);
			const base = lookupIndexBase(table.name, physical?.name ?? column);
			let name = base;
			for (let suffix = 1; names.has(sqliteName(name)); suffix++)
				name = `${base}_${suffix}`;
			registerObject(
				names,
				name,
				`automatic index ${JSON.stringify(name)} on ${JSON.stringify(table.name)}`,
			);
			allocated?.push({ name, columns: [column] });
		}
	}
	return indexes;
}

function renderIndex(
	table: TableIR,
	types: TableTypes,
	index: IndexIR & { name: string },
): string {
	const { name } = index;
	if (
		index.expressions?.length ||
		index.nullsNotDistinct ||
		index.include?.length ||
		Object.keys(index.opclass ?? {}).length ||
		hasIndexStorageOptions(index) ||
		unsupportedIndexMethod(index.method)
	) {
		fail(
			table.name,
			name,
			'SQLite supports ordinary column indexes without NULLS NOT DISTINCT, INCLUDE, operator classes or storage options',
		);
	}
	validateKeys(table, types, index.columns, name);
	try {
		return renderIndexSql(table.name, name, keys(index.columns), index);
	} catch (error) {
		throw new Error(
			`SQLite table ${JSON.stringify(table.name)}, index ${JSON.stringify(name)}: ${errorText(error)}`,
			{ cause: error },
		);
	}
}

function renderIndexSql(
	table: string,
	name: string,
	terms: string,
	options: { unique?: boolean; ifNotExists?: boolean; where?: string },
): string {
	const unique = options.unique ? 'UNIQUE ' : '';
	const ifNotExists = options.ifNotExists ? 'IF NOT EXISTS ' : '';
	const where =
		options.where === undefined ? '' : ` WHERE ${expressionSql(options.where)}`;
	return `CREATE ${unique}INDEX ${ifNotExists}"main".${quoteIdentifier(name)} ON ${quoteIdentifier(table)} (${terms})${where};`;
}

export function generateTableIndex(
	table: string,
	schema: string,
	options: CreateIndexOptions,
): string {
	requireMain({ schema });
	const { name, columns, dialectOptions, unique, ifNotExists } = options;
	if (columns.length === 0)
		throw new Error(
			'Declare at least one column or expression for the SQLite index.',
		);
	if (
		dialectOptions !== undefined ||
		'where' in options ||
		Object.keys(options).some(
			(key) =>
				![
					'name',
					'columns',
					'unique',
					'ifNotExists',
					'dialectOptions',
				].includes(key),
		)
	)
		throw new Error(
			'SQLite indexes.create() does not support dialect options.',
		);
	const terms = columns.map((term) => {
		if (typeof term === 'string') return quoteIndexColumn(term);
		if (
			term.dialectOptions !== undefined ||
			Object.keys(term).some(
				(key) => key !== 'expression' && key !== 'dialectOptions',
			)
		)
			throw new Error(
				'SQLite index expressions do not support dialect options.',
			);
		return `(${expressionSql(term.expression)})`;
	});
	return renderIndexSql(table, name, terms.join(', '), {
		unique: unique === true,
		ifNotExists: ifNotExists === true,
	});
}

function registerObject(
	names: Map<string, string>,
	name: string,
	object: string,
): void {
	quoteIdentifier(name);
	const key = sqliteName(name);
	if (key.startsWith('sqlite_'))
		throw new Error(`SQLite ${object} uses a reserved name`);
	const existing = names.get(key);
	if (existing !== undefined)
		throw new Error(`SQLite ${object} conflicts with ${existing}`);
	names.set(key, object);
}

function validateKeys(
	table: TableIR,
	types: TableTypes,
	columns: readonly string[],
	label: string,
): void {
	const wanted = columns.map(sqliteName);
	if (
		wanted.length === 0 ||
		wanted.length !== new Set(wanted).size ||
		wanted.some((column) => !types.has(column))
	) {
		fail(table.name, label, 'key needs distinct existing columns');
	}
}

function keys(columns: readonly string[]): string {
	return columns.map(quoteIdentifier).join(', ');
}

function named(name: string | undefined): string {
	return name === undefined ? '' : `CONSTRAINT ${quoteIdentifier(name)} `;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function fail(
	table: string,
	object: string | undefined,
	reason: string,
): never {
	throw new Error(
		`SQLite table ${JSON.stringify(table)}${object === undefined ? '' : `, ${JSON.stringify(object)}`}: ${reason}`,
	);
}
