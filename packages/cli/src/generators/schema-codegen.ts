/**
 * CLI-DDL: Schema Codegen Module
 *
 * Generates TypeScript schema files from IntrospectedModelIR.
 * Used by `dbsp introspect` to create dbsp.schema.ts from a database.
 */

import {
	escapeDiagnosticText,
	getNamingPluginForDbCasing,
} from '@dbsp/adapter-pgsql';
import {
	assertPgExportedForeignKeyNames,
	generateCreatePolicy,
	pgSchemaTranslationAnswers,
	rowSecurityOf,
	truncatePgIdentifier,
} from '@dbsp/adapter-pgsql/internal';
import { isRef, type ModelIR, schema, type TableIR } from '@dbsp/core';
import {
	casingChanges,
	introspectionWarnings,
	notExpressedMessage,
	type RefDefinition,
	schemaName,
	type TranslatedSchema,
	translateIntrospectedModel,
	withoutTemporalForeignKeys,
} from '@dbsp/core/internal';
import type { DbCasing } from '@dbsp/types';
import type { SchemaTranslationAnswers } from '@dbsp/types/internal';
import { redactDbUrl } from '../utils/db-utils.js';

/**
 * Options for schema code generation.
 */
export interface SchemaCodegenOptions {
	/** Use the SQLite catalogue's names and declared storage types for this export. */
	readonly sqlite?: {
		readonly tables: ReadonlyMap<
			string,
			{
				readonly columns: ReadonlyMap<
					string,
					{ readonly declaredType: string }
				>;
			}
		>;
		validateModel(model: ModelIR): void;
	};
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
	 * When set to 'snake_case', column names are converted to camelCase.
	 * The generated code exports it as `dbCasing`, for the commands that load the file.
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
	/** Whether the file declares row-level security, with a function of the adapter. */
	readonly rowSecurity: boolean;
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
	// A plain __proto__ key would set the prototype.
	if (name === '__proto__') return "['__proto__']";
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
	if (
		typeof d === 'object' &&
		'sequence' in d &&
		typeof d.sequence === 'string'
	)
		return `{ sequence: ${singleQuoteEscape(d.sequence)} }`;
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

/** One warning on one printable line, for the terminal and for a comment. */
export function warningLine(warning: string): string {
	return escapeDiagnosticText(warning);
}

const RELATION_COMMENTS = {
	view: 'This is a view in the database.',
	foreignTable: 'This is a foreign table in the database.',
} as const;

function relationComment(table: TableIR, { unsaid }: TranslatedSchema): string {
	const fact = unsaid.find(
		({ kind, relation }) =>
			relation === table.name && (kind === 'view' || kind === 'foreignTable'),
	);
	return fact === undefined
		? ''
		: `\t// ${RELATION_COMMENTS[fact.kind as keyof typeof RELATION_COMMENTS]} \`dbsp generate ddl\` creates an ordinary table.\n`;
}

function emitTable(
	table: TableIR,
	translated: TranslatedSchema,
	casing: DbCasing,
	options: SchemaCodegenOptions,
): string {
	const tableName = schemaName(table.name, casing);
	const columns = translated.definition[tableName] ?? {};
	const comment = relationComment(table, translated);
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
		const declaredType =
			options.sqlite === undefined
				? originalDbType
				: options.sqlite.tables.get(table.name)?.columns.get(name)
						?.declaredType;
		const typeComment =
			options.includeDbTypeComments === true && declaredType
				? ` /* from: ${blockCommentText(declaredType)} */`
				: '';
		return `\t\t${quoteKey(columnName)}: ${code}${typeComment}`;
	});
	return lines.length === 0
		? `${comment}\t${quoteKey(tableName)}: {}`
		: `${comment}\t${quoteKey(tableName)}: {\n${lines.join(',\n')},\n\t}`;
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
		['checkConstraints', options.checkConstraints?.map(emitObject)],
	] as const;
	const blocks = lists.flatMap(([key, items]) =>
		items === undefined
			? []
			: [
					`\t\t${key}: [\n${items.map((item) => `\t\t\t${item}`).join(',\n')}\n\t\t]`,
				],
	);
	if (options.primaryKey !== undefined)
		blocks.unshift(
			`\t\tprimaryKey: ${options.primaryKey === false ? 'false' : emitObject(options.primaryKey)}`,
		);
	return [`\t${quoteKey(tableName)}: {\n${blocks.join(',\n')}\n\t}`];
}

/** The enums and sequences, as the fourth argument of schema(). */
function emitExtras({ extras }: TranslatedSchema): string | undefined {
	if (extras === undefined) return undefined;
	const lists = [extras.enums, extras.sequences].map((items) =>
		Object.entries(items ?? {}).map(
			([name, value]) => `\t\t${quoteKey(name)}: ${emitValue('', value)}`,
		),
	);
	const blocks = ['enums', 'sequences'].flatMap((key, index) => {
		const items = lists[index] ?? [];
		return items.length === 0
			? []
			: [`\t${key}: {\n${items.join(',\n')},\n\t}`];
	});
	if (extras.boundTo !== undefined) {
		const { schema, uses } = extras.boundTo;
		blocks.push(
			[
				`\t// These items still use objects of the schema that was read. dbsp refuses to`,
				`\t// create another schema from this file while the list names them.`,
				`\tboundTo: {`,
				`\t\tschema: ${singleQuoteEscape(schema)},`,
				`\t\tuses: [`,
				...uses.map((use) => `\t\t\t${emitObject(use)},`),
				`\t\t],`,
				`\t}`,
			].join('\n'),
		);
	}
	return `{\n${blocks.join(',\n')},\n}`;
}

/** The row-level security of the tables, as the second argument of withRowSecurity(). */
function emitRowSecurity(
	tables: readonly TableIR[],
	casing: DbCasing,
): string | undefined {
	const entries = tables.flatMap((table) => {
		const entry = rowSecurityOf(table);
		if (entry === undefined) return [];
		const policies = entry.policies.map(
			(policy) => `\t\t\t${emitObject(policy)},\n`,
		);
		return [
			`\t${quoteKey(schemaName(table.name, casing))}: {\n${
				entry.enabled === false ? '\t\tenabled: false,\n' : ''
			}\t\tpolicies: [${policies.length === 0 ? '' : `\n${policies.join('')}\t\t`}],\n\t},`,
		];
	});
	return entries.length === 0 ? undefined : `{\n${entries.join('\n')}\n}`;
}

/** The policies that the DDL refuses, with the reason that it gives. */
function policyWarnings(tables: readonly TableIR[]): string[] {
	return tables.flatMap((table) =>
		(rowSecurityOf(table)?.policies ?? []).flatMap((policy) => {
			try {
				// Only the policy is checked here: the name of its table has its own check.
				generateCreatePolicy('t', policy, undefined);
				return [];
			} catch (error) {
				return [
					`dbsp generate ddl refuses the policy ${JSON.stringify(policy.name)} of table ${JSON.stringify(table.name)}: ${error instanceof Error ? error.message : String(error)}`,
				];
			}
		}),
	);
}

/** Refuse a name that dbCasing turns into the name of something else. */
function dbCasingWarnings(
	tables: readonly TableIR[],
	casing: DbCasing,
	catalog: SchemaCodegenOptions['catalogColumns'],
): string[] {
	const { refused, lost } = casingChanges(
		{ tables, catalog },
		casing,
		pgSchemaTranslationAnswers,
	);
	const subject = `dbCasing ${JSON.stringify(casing)}`;
	if (refused.length > 0)
		throw new Error(
			`${subject} gives two names of the database one name: ${refused.join('; ')}. Export with --db-casing preserve, or rename one of them in the database.`,
		);
	return lost.length === 0
		? []
		: [
				`${subject} does not give back these names, so a query cannot read them: ${lost.join('; ')}. Export with --db-casing preserve to use them, or leave a table out with --exclude.`,
			];
}

const sqliteTranslationAnswers: SchemaTranslationAnswers = {
	checkRefusal: () => undefined,
	unnamedForeignKeyIdentity: ({ columns }) => JSON.stringify(columns),
	columnType: ({ originalDbType, originalDbTypeSchemaScope }, enums) => {
		if (originalDbType === undefined) return {};
		if (originalDbTypeSchemaScope === 'target') {
			const declaration = enums.find(
				({ name }) => `"${name.replaceAll('"', '""')}"` === originalDbType,
			);
			if (declaration) return { dbType: { enum: declaration.name } };
		}
		return { dbType: originalDbType };
	},
};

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
	const sqlite = options.sqlite;
	const casing = sqlite ? 'preserve' : (options.dbCasing ?? 'preserve');
	const naming = getNamingPluginForDbCasing(casing);
	const databaseName = (name: string) =>
		truncatePgIdentifier(naming.toDatabase(schemaName(name, casing)));
	const tables = [...model.tables.values()];
	const casingWarnings = sqlite
		? []
		: dbCasingWarnings(tables, casing, options.catalogColumns);
	const translated = translateIntrospectedModel(
		model,
		casing,
		sqlite ? sqliteTranslationAnswers : pgSchemaTranslationAnswers,
	);
	if (sqlite && translated.notExpressed.length > 0)
		throw new Error(
			translated.notExpressed
				.map(notExpressedMessage)
				.map(warningLine)
				.join('\n'),
		);
	if (sqlite)
		sqlite.validateModel(
			schema(
				translated.definition,
				translated.constraints,
				undefined,
				translated.extras,
			).model,
		);
	if (!sqlite)
		assertPgExportedForeignKeyNames(
			tables.map((source) => ({
				...source,
				foreignKeys: source.foreignKeys.filter(
					(fk) => !translated.unreadForeignKeys.has(fk),
				),
			})),
			options.schemaName ?? 'public',
			databaseName,
		);
	const warnings = [
		...new Set([
			...introspectionWarnings(model),
			...translated.notExpressed.map(notExpressedMessage),
			...casingWarnings,
			...policyWarnings(tables),
			// The file declares the row-level security of the model.
			...translated.unsaid
				.filter(({ inModel }) => inModel !== true)
				.map(({ text }) => text),
		]),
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
	if (sqlite) {
		lines.push(
			' * Run `dbsp verify --db sqlite:<path> --schema <recovered-file>` to compare',
		);
		lines.push(' * these declarations with the existing database.');
		lines.push(' * Native storage options appear as catalogue observations.');
	} else {
		lines.push(
			' * This file is a starting point to complete. `dbsp verify` can report what it',
		);
		lines.push(
			' * does not declare, and `dbsp apply` can change or remove it: run `dbsp verify`',
		);
		lines.push(' * before `dbsp apply`.');
	}
	if (warnings.length > 0) {
		lines.push(' *');
		lines.push(' * Warnings of the export:');
		for (const warning of warnings)
			lines.push(` * - ${warningLine(warning).replaceAll('*/', '*\\/')}`);
	}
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
	const rowSecurity = emitRowSecurity(tables, casing);
	const adapterImports = [
		...(casing === 'preserve' ? [] : ['createPgAdapter']),
		...(rowSecurity === undefined ? [] : ['withRowSecurity']),
	];
	if (adapterImports.length > 0)
		lines.push(
			`import { ${adapterImports.join(', ')} } from '@dbsp/adapter-pgsql';`,
		);
	lines.push('');

	// Schema definition.
	lines.push(
		`export const dbSchema = ${rowSecurity === undefined ? '' : 'withRowSecurity('}schema({`,
	);

	// Generate each table
	lines.push(
		tables
			.map((table) => emitTable(table, translated, casing, options))
			.join(',\n\n'),
	);

	const constraintBlocks = tables.flatMap((table) =>
		emitTableConstraints(table, translated, casing),
	);
	const constraintsCode =
		constraintBlocks.length > 0
			? `{\n${constraintBlocks.join(',\n\n')}\n}`
			: undefined;
	const extrasCode = emitExtras(translated);
	const schemaEnd =
		extrasCode !== undefined
			? `}, ${constraintsCode ?? 'undefined'}, undefined, ${extrasCode})`
			: constraintsCode !== undefined
				? `}, ${constraintsCode})`
				: '})';
	lines.push(
		rowSecurity === undefined
			? `${schemaEnd};`
			: `${schemaEnd}, ${rowSecurity});`,
	);
	lines.push('');

	// Add a default export so schema-loader can load generated files directly.
	// schema-loader accepts module.schema || module.default; the named dbSchema
	// export is the canonical API, but the default export allows `loadSchema()`
	// to round-trip without the caller knowing the internal export name.
	lines.push('export default dbSchema;');
	lines.push('');

	// Usage hint with dbCasing
	if (!sqlite && options.dbCasing && options.dbCasing !== 'preserve') {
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
	}
	// Without it, `generate ddl` takes snake_case and the other commands preserve.
	// No `as const`: the file can be JavaScript.
	lines.push(`export const dbCasing = '${casing}';`);
	lines.push('');

	return {
		code: lines.join('\n'),
		warnings,
		rowSecurity: rowSecurity !== undefined,
	};
}
