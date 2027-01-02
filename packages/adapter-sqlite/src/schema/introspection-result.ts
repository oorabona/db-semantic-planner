import { ModelIRImpl } from '@dbsp/core';
import type { IntrospectionResult, TableIR } from '@dbsp/types';
import type {
	IntrospectedCheckConstraint,
	IntrospectionOptions,
	SchemaTranslationAnswers,
} from '@dbsp/types/internal';
import { classifySqliteColumn } from '../values/column-type.js';
import { enumDeclaration } from '../values/enum.js';
import type {
	SqliteIntrospectedModel,
	SqliteSchemaWarning,
} from './introspect.js';
import { sqliteName } from './sql.js';
import { columnStorage, guardName } from './storage.js';

/** How a schema declares what the catalogue reader gives. */
export const sqliteSchemaTranslation: SchemaTranslationAnswers = {
	checkRefusal: () => undefined,
	// SQLite does not keep the names of foreign keys.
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

/** The PostgreSQL adapter reads these patterns in the same way. */
function matches(pattern: string, name: string): boolean {
	if (!pattern.includes('*')) return pattern === name;
	const source = pattern
		.replace(/[\\^$.+()[\]{}|]/g, '\\$&')
		.replace(/\*/g, '.*')
		.replace(/\?/g, '.');
	return new RegExp(`^${source}$`).test(name);
}

function tableFilter({ include, exclude }: IntrospectionOptions) {
	return (name: string) =>
		(!include?.length || include.some((pattern) => matches(pattern, name))) &&
		!exclude?.some((pattern) => matches(pattern, name));
}

/** The CHECK constraints with a name, as a schema declares them. */
function declaredChecks(
	{ name: table, checkConstraints = [] }: TableIR,
	source: SqliteIntrospectedModel,
	warn: (text: string) => void,
): IntrospectedCheckConstraint[] {
	return checkConstraints.flatMap(({ name, expression }) => {
		if (source.sqlite.get(table)?.anonymousChecks.has(name)) {
			warn(
				`${quoted(table)}: ${expression} has no name, so the schema does not declare it.`,
			);
			return [];
		}
		// The reader gives CHECK (...), and a schema declares the condition.
		return [
			{
				name,
				expression: expression.slice('CHECK ('.length, -1),
				columns: [],
			},
		];
	});
}

/** The columns whose declared type SQLite does not enforce on the stored values. */
function uncheckedColumns(
	{ name: table, columns }: TableIR,
	source: SqliteIntrospectedModel,
): string[] {
	const checks = new Set(
		[...(source.sqlite.get(table)?.storageChecks.keys() ?? [])].map(sqliteName),
	);
	return columns.flatMap((column) => {
		// An enum is read from its CHECK.
		if (column.originalDbTypeSchemaScope === 'target') return [];
		const type = classifySqliteColumn(column);
		return columnStorage(type, column.name).guard !== undefined &&
			!checks.has(sqliteName(guardName(column.name, type)))
			? [column.name]
			: [];
	});
}

/** What the generic introspection of an adapter gives, from the SQLite catalogue. */
export function sqliteIntrospectionResult(
	source: SqliteIntrospectedModel,
	options: IntrospectionOptions = {},
): IntrospectionResult {
	const kept = tableFilter(options);
	// A table whose enum has no single list of labels has no type for that column.
	const readable = (table: TableIR | undefined) =>
		table?.columns.every(
			({ originalDbType, originalDbTypeSchemaScope }) =>
				originalDbTypeSchemaScope !== 'target' ||
				[...(source.enums?.keys() ?? [])].some(
					(name) => enumDeclaration(name) === originalDbType,
				),
		) === true;
	const read = (name: string) =>
		kept(name) && readable(source.tables.get(name));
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
		if (!kept(table)) continue;
		if (tables.has(table))
			warn(
				`${quoted(table)}${object === undefined ? '' : `.${quoted(object)}`}: ${reason}`,
			);
		else if (!warning.advisory)
			leftOut.set(table, [...(leftOut.get(table) ?? []), warning]);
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
		checkConstraints.set(table.name, declaredChecks(table, source, warn));
		const unchecked = uncheckedColumns(table, source);
		if (unchecked.length)
			warn(
				`${quoted(table.name)}: SQLite does not check the values of ${unchecked.map(quoted).join(', ')}. A read stops on a value that is not of the declared type.`,
			);
	}
	return Object.assign(
		new ModelIRImpl(tables, new Map(), source.enums && new Map(source.enums)),
		{
			introspectedAt: new Date(),
			checkConstraints,
			...(warnings.length > 0 && { warnings }),
		},
	);
}
