/**
 * CLI-DDL: Schema Codegen Module
 *
 * Generates TypeScript schema files from IntrospectedModelIR.
 * Used by `dbsp introspect` to create dbsp.schema.ts from a database.
 */

import { getNamingPluginForDbCasing } from '@dbsp/adapter-pgsql';
import {
	assertPgExportedForeignKeyNames,
	pgSchemaTranslationAnswers,
	truncatePgIdentifier,
} from '@dbsp/adapter-pgsql/internal';
import { isRef, type ModelIR, type TableIR } from '@dbsp/core';
import {
	notExpressedMessage,
	type RefDefinition,
	schemaName,
	type TranslatedSchema,
	translatedPrimaryKey,
	translateIntrospectedModel,
} from '@dbsp/core/internal';
import type { DbCasing } from '@dbsp/types';
import { redactDbUrl } from '../utils/db-utils.js';

/**
 * Options for schema code generation.
 */
export interface SchemaCodegenOptions {
	/** Source database URL (for comment header) */
	readonly sourceUrl?: string;
	/** Include original DB types as comments */
	readonly includeDbTypeComments?: boolean;
	/** Receive diagnostics as they are collected, including model warnings. */
	readonly onWarning?: (message: string) => void;
	/** Timestamp of introspection */
	readonly introspectedAt?: Date;
	/** Schema used in diagnostics for the export's physical names. */
	readonly schemaName?: string;
	/**
	 * Database column casing convention.
	 * When set to 'snake_case', column names are converted to camelCase
	 * and a `dbCasing: 'snake_case'` comment is added to the generated code.
	 * @default 'preserve'
	 */
	readonly dbCasing?: 'snake_case' | 'camelCase' | 'preserve';
	/** The columns of each relation of the database schema, exported or not. */
	readonly catalogColumns?: ReadonlyMap<string, readonly string[]>;
}

export type SchemaCodegenDiagnosticsOptions = SchemaCodegenOptions;

export interface SchemaCodegenResult {
	readonly code: string;
	readonly warnings: readonly string[];
}

/**
 * Serialize a column default value to valid TypeScript source code.
 *
 * CODEX-11/CODEX-14: String(value) produced "[object Object]" for SQL-expression
 * defaults like { sql: 'now()' }, and single-quote wrapping without escape broke
 * strings containing quotes, backslashes, or newlines.
 *
 * Rules:
 * - null/undefined → 'null'
 * - number | boolean → unquoted literal (String(value))
 * - string → singleQuoteEscape (escapes \, ', \n, \r, \t — produces single-quoted TS literal)
 * - { sql: '...' } shape → `{ sql: ${JSON.stringify(sqlExpr)} }`
 * - anything else → throws (unrecognized shape; prevents silent [object Object])
 */

/**
 * Wrap a string value in single quotes for TypeScript source output,
 * escaping any single quotes and backslashes contained in the value.
 *
 * Examples:
 *   'hello'       → "'hello'"
 *   "O'Brien"     → "'O\\'Brien'"
 *   'C:\\Users'   → "'C:\\\\Users'"
 */
function singleQuoteEscape(s: string): string {
	return `'${s
		.replace(/\\/g, '\\\\')
		.replace(/'/g, "\\'")
		.replace(/\n/g, '\\n')
		.replace(/\r/g, '\\r')
		.replace(/\t/g, '\\t')}'`;
}

/**
 * Neutralize text that must remain inside generated block comments.
 *
 * Catalog-derived values are otherwise capable of closing `/* ... *\/` comments
 * and turning the rest of the generated file into executable TypeScript.
 */
function blockCommentText(s: string): string {
	return s
		.replace(/\*\//g, '* /')
		.replace(/\n/g, '\\n')
		.replace(/\r/g, '\\r')
		.replace(/\t/g, '\\t');
}

/**
 * Return the key suitable for use as a TypeScript object key.
 * Valid JS identifiers can be used bare; anything else is single-quote-wrapped.
 * A valid JS identifier starts with a letter, underscore, or $, followed by
 * letters, digits, underscores, or $.
 */
function quoteKey(name: string): string {
	if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name)) {
		return name;
	}
	// F3: Delegate to singleQuoteEscape() which also handles \n, \r, \t.
	// The previous inline chain only escaped \\ and ' — identifiers containing
	// newlines, CR, or tabs would have produced invalid TypeScript output.
	return singleQuoteEscape(name);
}

function emitDefault(d: unknown): string {
	if (d === null || d === undefined) return 'null';
	if (typeof d === 'number' || typeof d === 'boolean') return String(d);
	if (typeof d === 'string') return singleQuoteEscape(d);
	if (
		typeof d === 'object' &&
		'sql' in d &&
		typeof (d as { sql: unknown }).sql === 'string'
	) {
		return `{ sql: ${singleQuoteEscape((d as { sql: string }).sql)} }`;
	}
	throw new Error(
		`[schema-codegen] Unrecognized default shape: ${JSON.stringify(d)}`,
	);
}

function stringRecord(value: object): string {
	const entries = Object.entries(value).map(([key, item]) => {
		if (typeof item !== 'string')
			throw new Error(
				`[schema-codegen] Unrecognized value of ${key}: ${String(item)}`,
			);
		return `[${singleQuoteEscape(key)}]: ${singleQuoteEscape(item)}`;
	});
	return `{ ${entries.join(', ')} }`;
}

/** Print a value of the definition. Another kind of value has no known text. */
function emitValue(key: string, value: unknown): string {
	if (key === 'default') return emitDefault(value);
	if (typeof value === 'string') return singleQuoteEscape(value);
	if (typeof value === 'boolean') return String(value);
	if (Array.isArray(value))
		return `[${value.map((item) => emitValue('', item)).join(', ')}]`;
	if (typeof value === 'object' && value !== null)
		// The keys of these two are names of the database.
		return key === 'opclass' || key === 'with'
			? stringRecord(value)
			: emitObject(value);
	throw new Error(
		`[schema-codegen] Unrecognized value of ${key}: ${String(value)}`,
	);
}

function emitObject(value: object): string {
	const entries = Object.entries(value).map(
		([key, item]) => `${key}: ${emitValue(key, item)}`,
	);
	return `{ ${entries.join(', ')} }`;
}

function emitRef({ target, options }: RefDefinition): string {
	return Object.keys(options).length === 0
		? `ref(${singleQuoteEscape(target)})`
		: `ref(${singleQuoteEscape(target)}, ${emitObject(options)})`;
}

function emitTable(
	table: TableIR,
	{ definition }: TranslatedSchema,
	casing: DbCasing,
	dbTypeComments: boolean,
): string {
	const tableName = schemaName(table.name, casing);
	const columns = definition[tableName] ?? {};
	const lines = table.columns.map(({ name, originalDbType }) => {
		const columnName = schemaName(name, casing);
		const column = columns[columnName];
		if (column === undefined)
			throw new Error(`[schema-codegen] No column ${tableName}.${columnName}`);
		const code =
			typeof column === 'string'
				? singleQuoteEscape(column)
				: isRef(column)
					? emitRef(column)
					: emitObject(column);
		const comment =
			dbTypeComments && originalDbType
				? ` /* from: ${blockCommentText(originalDbType)} */`
				: '';
		return `\t\t${quoteKey(columnName)}: ${code}${comment}`;
	});
	return lines.length === 0
		? `\t${quoteKey(tableName)}: {}`
		: `\t${quoteKey(tableName)}: {\n${lines.join(',\n')},\n\t}`;
}

function emitTableConstraints(
	table: TableIR,
	{ constraints }: TranslatedSchema,
	casing: DbCasing,
): string[] {
	const tableName = schemaName(table.name, casing);
	const options = Object.hasOwn(constraints, tableName)
		? constraints[tableName]
		: undefined;
	if (options === undefined) return [];
	const lists = [
		['indexes', options.indexes?.map(emitObject)],
		['uniqueConstraints', options.uniqueConstraints?.map(emitObject)],
		['foreignKeys', options.foreignKeys?.map(emitRef)],
	] as const;
	const blocks = lists.flatMap(([key, items]) =>
		items === undefined
			? []
			: [
					`\t\t${key}: [\n${items.map((item) => `\t\t\t${item}`).join(',\n')}\n\t\t]`,
				],
	);
	return [`\t${quoteKey(tableName)}: {\n${blocks.join(',\n')}\n\t}`];
}

function modelWarnings(model: ModelIR): readonly string[] {
	const warnings = (model as ModelIR & { readonly warnings?: unknown })
		.warnings;
	return Array.isArray(warnings) && warnings.every((w) => typeof w === 'string')
		? warnings
		: [];
}

/**
 * Refuse a name that dbCasing turns into the name of something else, and return
 * a warning for the names that it turns into a name the database does not have.
 */
function dbCasingWarnings(
	model: ModelIR,
	options: SchemaCodegenOptions,
	databaseName: (name: string) => string,
): string[] {
	const refused: string[] = [];
	const lost: string[] = [];
	const check = (
		names: readonly string[],
		describe: (name: string) => string,
		kind: string,
		taken: ReadonlySet<string>,
		owner: string,
	) => {
		const claims = new Map<string, string>();
		for (const name of names) {
			const becomes = databaseName(name);
			if (becomes === name) continue;
			const change = `${describe(name)} becomes ${JSON.stringify(becomes)}`;
			const other = claims.get(becomes);
			if (taken.has(becomes)) refused.push(`${change}, the name of ${owner}`);
			else if (other !== undefined)
				refused.push(`${change}, like ${kind} ${JSON.stringify(other)}`);
			else {
				claims.set(becomes, name);
				lost.push(change);
			}
		}
	};
	const tables = [...model.tables.values()];
	const tableNames = tables.map(({ name }) => name);
	check(
		tableNames,
		(name) => `table ${JSON.stringify(name)}`,
		'table',
		new Set([...tableNames, ...(options.catalogColumns?.keys() ?? [])]),
		'another relation of the schema',
	);
	for (const table of tables) {
		const columns = table.columns.map(({ name }) => name);
		check(
			columns,
			(name) =>
				`column ${JSON.stringify(name)} of table ${JSON.stringify(table.name)}`,
			'column',
			new Set([...columns, ...(options.catalogColumns?.get(table.name) ?? [])]),
			'another column',
		);
	}
	const casing = `dbCasing ${JSON.stringify(options.dbCasing)}`;
	if (refused.length > 0)
		throw new Error(
			`${casing} gives two names of the database one name: ${refused.join('; ')}. Export with --db-casing preserve, or rename one of them in the database.`,
		);
	return lost.length === 0
		? []
		: [
				`${casing} does not give back these names, so a query cannot read them: ${lost.join('; ')}. Export with --db-casing preserve to use them, or leave a table out with --exclude.`,
			];
}

/** A schema cannot declare a temporal key; introspection warns about each one. */
function withoutTemporalForeignKeys(model: ModelIR): ModelIR {
	const tables = new Map(
		[...model.tables].map(([name, table]) => [
			name,
			{
				...table,
				foreignKeys: table.foreignKeys.filter((fk) => fk.period !== true),
			},
		]),
	);
	return { ...model, tables, getTable: (name) => tables.get(name) };
}

/**
 * Generate a TypeScript schema file from ModelIR and return diagnostics.
 *
 * @param source - The ModelIR (or IntrospectedModelIR) to generate from
 * @param options - Code generation options
 * @returns Generated source code and warnings
 */
export function generateSchemaFileWithDiagnostics(
	source: ModelIR,
	options: SchemaCodegenDiagnosticsOptions = {},
): SchemaCodegenResult {
	const model = withoutTemporalForeignKeys(source);
	const casing = options.dbCasing ?? 'preserve';
	const naming = getNamingPluginForDbCasing(casing);
	const databaseName = (name: string) =>
		truncatePgIdentifier(naming.toDatabase(schemaName(name, casing)));
	const tables = [...model.tables.values()];
	const casingWarnings = dbCasingWarnings(model, options, databaseName);
	assertPgExportedForeignKeyNames(
		tables.map((table) => {
			const primaryKey = translatedPrimaryKey(table, casing);
			return primaryKey === undefined ? table : { ...table, primaryKey };
		}),
		options.schemaName ?? 'public',
		databaseName,
	);
	const translated = translateIntrospectedModel(
		model,
		casing,
		pgSchemaTranslationAnswers,
	);
	const warnings = [
		...modelWarnings(model),
		...translated.notExpressed.map(notExpressedMessage),
		...casingWarnings,
	];
	for (const warning of warnings) {
		options.onWarning?.(warning);
	}

	const lines: string[] = [];

	// Header comment
	lines.push('/**');
	lines.push(' * Auto-generated by: dbsp introspect');
	if (options.sourceUrl) {
		const redactedUrl = redactDbUrl(options.sourceUrl);
		lines.push(` * Source: ${blockCommentText(redactedUrl)}`);
	}
	if (options.introspectedAt) {
		lines.push(` * Generated: ${options.introspectedAt.toISOString()}`);
	}
	lines.push(' *');
	lines.push(' * Review before using in production.');
	lines.push(' */');
	lines.push('');

	// ARCH-005: Check if any table has FKs to determine imports
	const hasForeignKeys = tables.some((table) => table.foreignKeys.length > 0);

	// Imports for the live schema() + ref() authoring API.
	const coreImports = ['schema'];
	if (hasForeignKeys) {
		coreImports.push('ref');
	}
	lines.push(`import { ${coreImports.join(', ')} } from '@dbsp/core';`);
	if (options.dbCasing && options.dbCasing !== 'preserve') {
		lines.push("import { createPgAdapter } from '@dbsp/adapter-pgsql';");
	}
	lines.push('');

	// Schema definition.
	lines.push('export const dbSchema = schema({');

	// Generate each table
	lines.push(
		tables
			.map((table) =>
				emitTable(
					table,
					translated,
					casing,
					options.includeDbTypeComments === true,
				),
			)
			.join(',\n\n'),
	);

	const constraintBlocks = tables.flatMap((table) =>
		emitTableConstraints(table, translated, casing),
	);
	lines.push(
		constraintBlocks.length > 0
			? `}, {\n${constraintBlocks.join(',\n\n')}\n});`
			: '});',
	);
	lines.push('');

	// Add a default export so schema-loader can load generated files directly.
	// schema-loader accepts module.schema || module.default; the named dbSchema
	// export is the canonical API, but the default export allows `loadSchema()`
	// to round-trip without the caller knowing the internal export name.
	lines.push('export default dbSchema;');
	lines.push('');

	// Usage hint with dbCasing
	if (options.dbCasing && options.dbCasing !== 'preserve') {
		lines.push('/**');
		lines.push(
			` * Usage: columns above are camelCase; the database uses ${options.dbCasing}.`,
		);
		lines.push(
			' * Pass dbCasing to the adapter so it maps camelCase ↔ snake_case automatically.',
		);
		lines.push(' *');
		lines.push(' * @example');
		lines.push(' * ```typescript');
		lines.push(' * const orm = createOrm({');
		lines.push(' *   model: dbSchema.model,');
		lines.push(
			` *   adapter: createPgAdapter(pool, { dbCasing: '${options.dbCasing}' }),`,
		);
		lines.push(' * });');
		lines.push(' * ```');
		lines.push(' */');
		lines.push(`export const dbCasing = '${options.dbCasing}' as const;`);
		lines.push('');
	}

	return {
		code: lines.join('\n'),
		warnings,
	};
}
