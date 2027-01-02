import { isDeepStrictEqual } from 'node:util';
import { ModelIRImpl } from '@dbsp/core';
import type {
	ColumnIR,
	EnumIR,
	IntrospectionResult,
	TableIR,
} from '@dbsp/types';
import type {
	IntrospectedCheckConstraint,
	IntrospectionOptions,
	SchemaTranslationAnswers,
} from '@dbsp/types/internal';
import { classifySqliteColumn } from '../values/column-type.js';
import { enumDeclaration } from '../values/enum.js';
import { generateDDL } from './ddl.js';
import {
	ENUM_DISAGREEMENT,
	primaryColumns,
	type SqliteIntrospectedModel,
	type SqliteSchemaWarning,
} from './introspect.js';
import { defaultExpression, portableDefault, sqliteName } from './sql.js';
import { columnStorage, guardName } from './storage.js';

/** How a schema declares what the catalogue reader gives. */
export const sqliteSchemaTranslation: SchemaTranslationAnswers = {
	checkRefusal: () => undefined,
	// PRAGMA foreign_key_list does not give the names of foreign keys.
	unnamedForeignKeyIdentity: ({ columns }) => JSON.stringify(columns),
	columnType({ originalDbType, originalDbTypeSchemaScope }, enums) {
		if (originalDbType === undefined) return {};
		const declared =
			originalDbTypeSchemaScope === 'target' &&
			enums.find(({ name }) => enumDeclaration(name) === originalDbType);
		return { dbType: declared ? { enum: declared.name } : originalDbType };
	},
};

const quoted = (name: string) => JSON.stringify(name);

/** The patterns of the PostgreSQL adapter. A name can also hold a line end. */
function matches(pattern: string, name: string): boolean {
	if (!pattern.includes('*')) return pattern === name;
	const source = pattern
		.replace(/[\\^$.+()[\]{}|]/g, '\\$&')
		.replace(/\*/g, '.*')
		.replace(/\?/g, '.');
	return new RegExp(`^${source}$`, 's').test(name);
}

function tableFilter({ include, exclude }: IntrospectionOptions) {
	return (name: string) =>
		(!include?.length || include.some((pattern) => matches(pattern, name))) &&
		!exclude?.some((pattern) => matches(pattern, name));
}

/** The name of the CHECK that the DDL of this adapter writes for a column. */
function storageCheck(column: ColumnIR): string | undefined {
	// An enum is read from its own CHECK.
	if (column.originalDbTypeSchemaScope === 'target') return;
	const type = classifySqliteColumn(column);
	return columnStorage(type, column.name).guard === undefined
		? undefined
		: sqliteName(guardName(column.name, type));
}

/** The CHECK constraints that a schema can declare with their name. */
function declaredChecks(
	{ name: table, columns, checkConstraints = [] }: TableIR,
	source: SqliteIntrospectedModel,
	warn: (text: string) => void,
) {
	const taken = new Set(columns.map(storageCheck));
	return checkConstraints.filter(({ name, expression }) => {
		const reason = source.sqlite.get(table)?.anonymousChecks.has(name)
			? 'has no name'
			: taken.has(sqliteName(name))
				? `has the name ${quoted(name)}, which the DDL gives to its own CHECK`
				: undefined;
		if (reason)
			warn(
				`${quoted(table)}: ${expression} ${reason}, so the schema does not declare it.`,
			);
		return reason === undefined;
	});
}

/** Whether the DDL writes another SQL text for this default: the clock in the stored form. */
function isClockDefault(column: ColumnIR): boolean {
	const value = column.default;
	if (
		column.originalDbTypeSchemaScope === 'target' ||
		typeof value !== 'object' ||
		value === null ||
		!('sql' in value)
	)
		return false;
	const { kind } = classifySqliteColumn(column);
	return (
		(kind === 'timestamp' || kind === 'timestamptz') &&
		portableDefault(defaultExpression(String(value.sql))) ===
			'current_timestamp'
	);
}

/** The columns that should have a storage CHECK and have none in the file. */
function uncheckedColumns(
	{ name: table, columns }: TableIR,
	source: SqliteIntrospectedModel,
): string[] {
	const facts = source.sqlite.get(table);
	const checks = new Set(
		[...(facts?.storageChecks.keys() ?? [])].map(sqliteName),
	);
	return columns.flatMap((column) => {
		if (column.originalDbTypeSchemaScope === 'target') return [];
		// A STRICT table checks the type, and not the range of a number.
		if (facts?.strict && classifySqliteColumn(column).kind === 'bytes')
			return [];
		const check = storageCheck(column);
		return check === undefined || checks.has(check) ? [] : [column.name];
	});
}

/** The enums of these tables, and the names that have more than one list of labels. */
function tableEnums(names: Iterable<string>, source: SqliteIntrospectedModel) {
	const enums = new Map<string, EnumIR>();
	const conflicts = new Set<string>();
	for (const name of names)
		for (const definition of source.sqlite.get(name)?.enumColumns?.values() ??
			[]) {
			const first = enums.get(definition.name);
			if (!first) enums.set(definition.name, definition);
			else if (!isDeepStrictEqual(first.values, definition.values))
				conflicts.add(definition.name);
		}
	for (const name of conflicts) enums.delete(name);
	return { enums, conflicts };
}

function ddlRefusal(
	tables: Map<string, TableIR>,
	source: SqliteIntrospectedModel,
): string | undefined {
	const { enums } = tableEnums(tables.keys(), source);
	try {
		generateDDL(new ModelIRImpl(tables, new Map(), enums));
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Why the DDL of this adapter cannot create a table that was read. */
function creationRefusal(
	table: TableIR,
	tables: ReadonlyMap<string, TableIR>,
	source: SqliteIntrospectedModel,
): string | undefined {
	// The tables that it refers to, with their keys only.
	const parents = new Map<string, TableIR>();
	for (const { references } of table.foreignKeys) {
		const parent = tables.get(references.table);
		if (parent && parent !== table)
			parents.set(parent.name, {
				...parent,
				columns: parent.columns.map(({ default: _, ...column }) => column),
				foreignKeys: [],
				checkConstraints: [],
			});
	}
	// The table comes first, so its own refusal does too. A refusal of a parent has its own line.
	const refusal = ddlRefusal(
		new Map([[table.name, table], ...parents]),
		source,
	);
	return refusal !== undefined && refusal !== ddlRefusal(parents, source)
		? refusal
		: undefined;
}

/** What the generic introspection of an adapter gives, from the SQLite catalogue. */
export function sqliteIntrospectionResult(
	source: SqliteIntrospectedModel,
	options: IntrospectionOptions = {},
): IntrospectionResult {
	const kept = tableFilter(options);
	const asked = [...source.tables.keys()].filter(kept);
	const { conflicts } = tableEnums(asked, source);
	// A table whose enum has no single list of labels has no type for that column.
	const conflictOf = (name: string) =>
		[...(source.sqlite.get(name)?.enumColumns?.values() ?? [])].find(
			(definition) => conflicts.has(definition.name),
		);
	const readNames = new Set(asked.filter((name) => !conflictOf(name)));
	const read = (name: string) => readNames.has(name);
	// A relation needs both of its tables.
	const tables = new Map(
		[...source.tables]
			.filter(([name]) => read(name))
			.map(([name, table]): [string, TableIR] => [
				name,
				{
					...table,
					foreignKeys: table.foreignKeys.filter(({ references }) =>
						read(references.table),
					),
				},
			]),
	);
	const warnings: string[] = [];
	const warn = (text: string) => warnings.push(text);
	const leftOut = new Map<string, SqliteSchemaWarning[]>();
	for (const warning of source.warnings) {
		const { table, object, reason } = warning;
		// The reader compares the enums of all tables, also of those not asked for.
		if (!kept(table) || reason === ENUM_DISAGREEMENT) continue;
		if (tables.has(table))
			warn(
				`${quoted(table)}${object === undefined ? '' : `.${quoted(object)}`}: ${reason}`,
			);
		else if (!warning.advisory)
			leftOut.set(table, [...(leftOut.get(table) ?? []), warning]);
	}
	for (const table of asked) {
		const conflict = conflictOf(table);
		if (conflict)
			leftOut.set(table, [
				...(leftOut.get(table) ?? []),
				{ table, object: conflict.name, reason: ENUM_DISAGREEMENT },
			]);
	}
	for (const [table, reasons] of leftOut)
		warn(
			`Table ${quoted(table)} is left out of the schema, with the foreign keys that refer to it: ${reasons
				.map(({ object, reason }) =>
					object === undefined ? reason : `${quoted(object)}: ${reason}`,
				)
				.join('; ')}`,
		);
	for (const { type, name } of source.objects)
		if (type === 'view' && kept(name))
			warn(`View ${quoted(name)} is left out of the schema.`);
	const checkConstraints = new Map<string, IntrospectedCheckConstraint[]>();
	for (const table of tables.values()) {
		const checks = declaredChecks(table, source, warn);
		tables.set(table.name, { ...table, checkConstraints: checks });
		checkConstraints.set(
			table.name,
			checks.map(({ name, expression }) => ({
				name,
				// The reader gives CHECK (...), and a schema declares the condition.
				expression: expression.slice('CHECK ('.length, -1),
				columns: [],
			})),
		);
		const nullable = primaryColumns(table).filter((key) =>
			table.columns.some((column) => column.name === key && column.nullable),
		);
		if (nullable.length)
			warn(
				`${quoted(table.name)}: the primary key accepts NULL in ${nullable.map(quoted).join(', ')}. The table that this schema creates declares NOT NULL.`,
			);
		for (const column of table.columns)
			if (isClockDefault(column))
				warn(
					`${quoted(table.name)}.${quoted(column.name)}: the file fills this column with CURRENT_TIMESTAMP, which is not the stored form of this adapter. The table that this schema creates writes the time in that form.`,
				);
		const unchecked = uncheckedColumns(table, source);
		if (unchecked.length)
			warn(
				`${quoted(table.name)}: the file has no storage CHECK of this adapter for ${unchecked.map(quoted).join(', ')}. A read stops on a value that is not of the declared type.`,
			);
	}
	for (const table of tables.values()) {
		const refusal = creationRefusal(table, tables, source);
		if (refusal !== undefined)
			warn(
				`${quoted(table.name)}: this schema cannot create the table. ${refusal}`,
			);
	}
	const { enums } = tableEnums(tables.keys(), source);
	return Object.assign(
		new ModelIRImpl(tables, new Map(), enums.size ? enums : undefined),
		{
			introspectedAt: new Date(),
			checkConstraints,
			...(warnings.length > 0 && { warnings }),
		},
	);
}
