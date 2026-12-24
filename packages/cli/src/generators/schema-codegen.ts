/**
 * CLI-DDL: Schema Codegen Module
 *
 * Generates TypeScript schema files from IntrospectedModelIR.
 * Used by `dbsp introspect` to create dbsp.schema.ts from a database.
 */

import { createHash } from 'node:crypto';
import {
	canGenerateCreateIndex,
	generateCreateIndex,
	getNamingPluginForDbCasing,
} from '@dbsp/adapter-pgsql';
import {
	assertPgExportedForeignKeyNames,
	observedPgUniqueConstraintsByTable,
	pgUniqueConstraintName,
	truncatePgIdentifier,
} from '@dbsp/adapter-pgsql/internal';
import type { ModelIR, TableIR } from '@dbsp/core';
import {
	readForeignKeyName,
	statedForeignKeyAttributes,
	validateSchemaIndexOptions,
} from '@dbsp/core/internal';
import type {
	ColumnIR,
	ForeignKeyIR,
	IndexIR,
	UniqueConstraintIR,
} from '@dbsp/types';
import { redactDbUrl } from '../utils/db-utils.js';

/**
 * Convert a snake_case string to camelCase.
 * @example 'author_id' → 'authorId'
 */
function snakeToCamelCase(name: string): string {
	return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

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

function hasGeneratedSequence(
	column: TableIR['columns'][number] | undefined,
): boolean {
	return column?.autoIncrement === true && column.default === undefined;
}

function foreignKeyAttributeOptions(
	fk: ForeignKeyIR,
	options: SchemaCodegenOptions,
): readonly string[] {
	const { match, onDeleteColumns, ...flags } = statedForeignKeyAttributes(fk);
	return [
		...(match === undefined ? [] : [`match: ${singleQuoteEscape(match)}`]),
		...(onDeleteColumns === undefined
			? []
			: [
					`onDeleteColumns: ${stringArrayLiteral(onDeleteColumns.map((column) => generatedName(column, options)))}`,
				]),
		...Object.keys(flags).map((flag) => `${flag}: true`),
	];
}

/**
 * Generate column definition object code.
 */
interface ColumnForeignKey {
	table: string;
	column?: string;
	nullable?: boolean;
	unique?: boolean;
	onDelete?: string;
	onUpdate?: string;
	name?: string;
	/** The options of `ref()` for the attributes that are not at their default. */
	attributes: readonly string[];
	relationNames?: ForeignKeyRelationNames;
	/** Whether schema() could give the column another type than its own. */
	statesType: boolean;
}

function generateColumnCode(
	column: TableIR['columns'][number],
	isPrimaryKey: boolean,
	fkInfo: ColumnForeignKey | undefined,
	options: SchemaCodegenOptions,
): string {
	// CODEX-13: FK + PK overlap — a column can be both FK and PK (e.g. shared-PK 1:1).
	// We must preserve isPrimaryKey even when fkInfo is present.
	if (fkInfo) {
		return generateRefCode(column, fkInfo, isPrimaryKey, options);
	}

	// Check if we can use short form (just 'type' string)
	const canUseShortForm =
		!isPrimaryKey &&
		!column.nullable &&
		column.default === undefined &&
		!hasGeneratedSequence(column) &&
		!column.unique;

	if (canUseShortForm) {
		// Short form: 'type'
		let code = singleQuoteEscape(column.type);
		if (options.includeDbTypeComments && column.originalDbType) {
			code += ` /* from: ${blockCommentText(column.originalDbType)} */`;
		}
		return code;
	}

	// Long form: { type, primaryKey?, nullable?, autoIncrement?, default?, unique? }
	const props: string[] = [];
	props.push(`type: ${singleQuoteEscape(column.type)}`);

	if (isPrimaryKey) {
		props.push('primaryKey: true');
	}

	if (column.nullable) {
		props.push('nullable: true');
	}

	if (hasGeneratedSequence(column)) {
		props.push('autoIncrement: true');
	}

	if (column.default !== undefined) {
		props.push(`default: ${emitDefault(column.default)}`);
	}

	if (column.unique) {
		props.push('unique: true');
	}

	let code = `{ ${props.join(', ')} }`;

	if (options.includeDbTypeComments && column.originalDbType) {
		code += ` /* from: ${blockCommentText(column.originalDbType)} */`;
	}

	return code;
}

/**
 * A ref() without `type` takes the type of the column it references. A column
 * that is itself a ref() may lead back to this one, so it does not count.
 */
function inheritsType(
	column: ColumnIR,
	target: TableIR | undefined,
	referenced: string,
): boolean {
	return (
		target === undefined ||
		(target.columns.find(({ name }) => name === referenced)?.type ===
			column.type &&
			!target.foreignKeys.some((fk) => fk.columns.includes(referenced)))
	);
}

/**
 * Generate ref() call for a foreign key column.
 * ARCH-005: Use ref() instead of references: { table, column }
 */
function generateRefCode(
	column: TableIR['columns'][number],
	fkInfo: ColumnForeignKey,
	isPrimaryKey: boolean,
	options: SchemaCodegenOptions,
): string {
	const refOptions: string[] = [];
	if (fkInfo.name !== undefined)
		refOptions.push(`name: ${singleQuoteEscape(fkInfo.name)}`);
	refOptions.push(...fkInfo.attributes);
	const names = fkInfo.relationNames;
	if (names && 'local' in names) {
		refOptions.push(`as: ${singleQuoteEscape(names.local)}`);
		refOptions.push(`inverse: ${singleQuoteEscape(names.inverse)}`);
	}

	// C2: emit references option for non-PK FK target columns.
	// Now that buildRefColumn plumbs options.references into ModelIR,
	// emitting ref('table', { references: ['col'] }) round-trips correctly.
	// L1-followup-4: apply snake→camel transform to the target column name when
	// dbCasing='snake_case' so the generated references array round-trips correctly.
	if (fkInfo.column) {
		const refColName =
			options.dbCasing === 'snake_case'
				? snakeToCamelCase(fkInfo.column)
				: fkInfo.column;
		refOptions.push(`references: [${singleQuoteEscape(refColName)}]`);
	}

	// CODEX-13: FK column that is also PK — emit isPrimaryKey inside ref() options
	if (isPrimaryKey) {
		refOptions.push('isPrimaryKey: true');
	}

	const generated = hasGeneratedSequence(column);
	if (generated || fkInfo.statesType)
		refOptions.push(`type: ${singleQuoteEscape(column.type)}`);
	if (generated) refOptions.push('autoIncrement: true');

	// Nullable FK
	if (fkInfo.nullable || column.nullable) {
		refOptions.push('nullable: true');
	}

	// Unique FK → hasOne (1:1 relation)
	if (fkInfo.unique || column.unique) {
		refOptions.push('unique: true');
	}

	// onDelete action
	if (fkInfo.onDelete && fkInfo.onDelete !== 'NO ACTION') {
		refOptions.push(`onDelete: ${singleQuoteEscape(fkInfo.onDelete)}`);
	}

	// CODEX-12: onUpdate action
	if (fkInfo.onUpdate && fkInfo.onUpdate !== 'NO ACTION') {
		refOptions.push(`onUpdate: ${singleQuoteEscape(fkInfo.onUpdate)}`);
	}

	// Self-referential FK needs roles
	if (names && 'parent' in names) {
		const { parent, children } = names;
		refOptions.push(
			`roles: { parent: ${singleQuoteEscape(parent)}, children: ${singleQuoteEscape(children)} }`,
		);
	}

	// Build the ref() call — table name converted if dbCasing applies.
	// Route through singleQuoteEscape so a table name containing a single quote,
	// backslash, or newline produces valid TypeScript instead of a syntax error.
	const refTable =
		options.dbCasing === 'snake_case'
			? snakeToCamelCase(fkInfo.table)
			: fkInfo.table;
	let code: string;
	if (refOptions.length === 0) {
		code = `ref(${singleQuoteEscape(refTable)})`;
	} else {
		code = `ref(${singleQuoteEscape(refTable)}, { ${refOptions.join(', ')} })`;
	}

	// Add comment for original DB type if requested
	if (options.includeDbTypeComments && column.originalDbType) {
		code += ` /* from: ${blockCommentText(column.originalDbType)} */`;
	}

	return code;
}

/**
 * Generate table definition code.
 */
function generateTableCode(
	table: TableIR,
	model: ModelIR,
	options: SchemaCodegenOptions,
	relationNames: ReadonlyMap<
		TableIR['foreignKeys'][number],
		ForeignKeyRelationNames
	>,
): string {
	// ARCH-005: Build FK info map with extended properties
	const fkMap = new Map<string, ColumnForeignKey>();
	const tableLevel = new Set(tableLevelForeignKeys(table));

	for (const fk of table.foreignKeys) {
		if (tableLevel.has(fk)) continue;
		const localCol = fk.columns[0];
		const refCol = fk.references.columns[0];
		if (
			fk.columns.length === 1 &&
			fk.references.columns.length === 1 &&
			fk.references.schema === undefined &&
			localCol &&
			refCol
		) {
			// Find the column to check nullable/unique
			// FK column names may be snake_case (from raw SQL) while column.name
			// is camelCase (when CamelCasePlugin is active)
			const colDef =
				table.columns.find((c) => c.name === localCol) ??
				table.columns.find((c) => c.name === snakeToCamelCase(localCol));

			const fkName = readForeignKeyName(fk)?.name ?? fk.name;
			const names = relationNames.get(fk);
			const entry: ColumnForeignKey = {
				table: fk.references.table,
				...(fkName === undefined ? {} : { name: fkName }),
				attributes: foreignKeyAttributeOptions(fk, options),
				...(names ? { relationNames: names } : {}),
				statesType:
					colDef !== undefined &&
					!inheritsType(colDef, model.tables.get(fk.references.table), refCol),
			};

			// Only include column if not 'id' (the default)
			if (refCol !== 'id') {
				entry.column = refCol;
			}

			// Include nullable if true
			if (colDef?.nullable) {
				entry.nullable = true;
			}

			// Include unique if true
			if (colDef?.unique) {
				entry.unique = true;
			}

			// Include onDelete if not the default
			if (fk.onDelete && fk.onDelete !== 'NO ACTION') {
				entry.onDelete = fk.onDelete;
			}

			// CODEX-12: Include onUpdate if not the default
			if (fk.onUpdate && fk.onUpdate !== 'NO ACTION') {
				entry.onUpdate = fk.onUpdate;
			}

			if (colDef) fkMap.set(colDef.name, entry);
		}
	}

	const shouldCamelCase = options.dbCasing === 'snake_case';

	const columnLines = table.columns.map((col) => {
		const isPrimaryKey = table.primaryKey
			? typeof table.primaryKey === 'string'
				? col.name === table.primaryKey
				: table.primaryKey.includes(col.name)
			: false;
		const fkInfo = fkMap.get(col.name);
		const code = generateColumnCode(col, isPrimaryKey, fkInfo, options);
		const rawColName = shouldCamelCase ? snakeToCamelCase(col.name) : col.name;
		// C7: quote the key if it's not a valid JS identifier (e.g. contains hyphens)
		const colKey = quoteKey(rawColName);
		return `\t\t${colKey}: ${code}`;
	});

	const rawTableName = shouldCamelCase
		? snakeToCamelCase(table.name)
		: table.name;
	// C7: quote the table key if it's not a valid JS identifier
	const tableKey = quoteKey(rawTableName);
	if (columnLines.length === 0) return `\t${tableKey}: {}`;
	return `\t${tableKey}: {\n${columnLines.join(',\n')},\n\t}`;
}

function generatedName(name: string, options: SchemaCodegenOptions): string {
	return options.dbCasing === 'snake_case' ? snakeToCamelCase(name) : name;
}

function hierarchyRoles(column: string) {
	const parent = column.replace(/_?[iI]d$/, '');
	return { parent, children: parent === 'parent' ? 'children' : `${parent}s` };
}

/** A name that depends on this foreign key only, for when the others are taken. */
function lastName(
	name: string,
	table: string,
	constraint: string,
	side: string,
): string {
	const identity = JSON.stringify([table, constraint, side]);
	return `${name}_${createHash('sha256').update(identity).digest('hex').slice(0, 8)}`;
}

function roleNames(
	role: 'parent' | 'children',
	column: string,
	source: { readonly name: string; readonly table: string },
	constraint = column,
): readonly string[] {
	const name = hierarchyRoles(column)[role];
	const constraintName = `${wordOf(constraint)}_${role}`;
	return [
		name,
		`${name}_ref`,
		`${name}_${source.table}`,
		constraintName,
		lastName(constraintName, source.name, constraint, role),
	].map(relationName);
}

/** join() refuses other characters, which a constraint name may have. */
function wordOf(constraint: string): string {
	return constraint.replace(/[^\w$]/g, '_');
}

/** A dot separates relations in a path. */
function relationName(name: string): string {
	return name.replaceAll('.', '_') || 'relation';
}

/** Names that the export gives to the roles of a hierarchy only. */
const ROLES_ONLY: ReadonlySet<string> = new Set(['prototype', '_type']);

type ForeignKeyRelationNames =
	| { local: string; inverse: string }
	| { parent: string; children: string };

/**
 * Name the relations of the exported foreign keys.
 *
 * Every relation has a list of possible names, built from its own foreign key. It
 * takes the first one that no other relation of the table has in its list. So a
 * foreign key added later can take a name away from a relation, and never gives
 * that name to another one.
 */
function allocateRelationNames(model: ModelIR, options: SchemaCodegenOptions) {
	type Claim = {
		names: ReadonlySet<string>;
		reserved: ReadonlySet<string>;
		assign: (name: string) => void;
	};
	const scopes = new Map(
		[...model.tables.values()].map((table) => [
			table.name,
			{
				name: table.name,
				table: generatedName(table.name, options),
				reserved: new Set([
					'*',
					...Object.getOwnPropertyNames(Object.prototype),
					...table.columns.map(({ name }) => generatedName(name, options)),
					'truncate',
					'vacuum',
					'storageSize',
					'alterColumn',
					'indexes',
					// The relations of a hierarchy
					'ancestors',
					'descendants',
				]),
				shortcuts: new Set<string>(),
				claims: [] as Claim[],
			},
		]),
	);
	type Scope = NonNullable<ReturnType<typeof scopes.get>>;
	const claim = (
		scope: Scope,
		names: readonly string[],
		reserved: ReadonlySet<string>,
		assign: (name: string) => void,
	) =>
		scope.claims.push({
			names: new Set(names),
			reserved,
			assign,
		});
	const names = new Map<
		TableIR['foreignKeys'][number],
		ForeignKeyRelationNames
	>();
	const stemOf = (column: string) =>
		generatedName(column, options).replace(/(?:Id|_id)$/, '');
	for (const table of model.tables.values()) {
		const source = scopes.get(table.name);
		if (!source) continue;
		const counts = new Map<string, number>();
		const constraints = new Set(tableLevelForeignKeys(table));
		for (const fk of table.foreignKeys) {
			if (fk.references.schema !== undefined) continue;
			const target = scopes.get(fk.references.table);
			const column = fk.columns[0];
			if (!target || column === undefined) continue;
			counts.set(
				fk.references.table,
				(counts.get(fk.references.table) ?? 0) + 1,
			);
			const constraint = readForeignKeyName(fk)?.name ?? fk.name;
			const base = stemOf(column);
			const stem = fk.columns.map(stemOf).join('_');
			const self = target === source;
			if (self && !constraints.has(fk)) {
				const roles = hierarchyRoles(column);
				names.set(fk, roles);
				for (const role of ['parent', 'children'] as const) {
					claim(
						source,
						roleNames(role, column, source, constraint),
						new Set(),
						(chosen) => {
							roles[role] = chosen;
						},
					);
				}
			} else if (self && fk.columns.length === 1) {
				// Another key shares its column, so listAncestors() could not tell
				// which one to follow. It has no relation, and keeps its names from
				// the other keys: it had them when it was alone.
				for (const role of ['parent', 'children'] as const)
					for (const name of roleNames(role, column, source, constraint))
						source.reserved.add(name);
			} else if (constraint) {
				const aliases = { local: '', inverse: '' };
				names.set(fk, aliases);
				const word = wordOf(constraint);
				const local = [
					base,
					`${base}_ref`,
					stem,
					`${stem}_ref`,
					`${stem}_${target.table}`,
					word,
					lastName(word, table.name, constraint, 'local'),
				]
					.map(relationName)
					.filter((name) => !ROLES_ONLY.has(name));
				claim(source, local, source.shortcuts, (chosen) => {
					aliases.local = chosen;
				});
				// Without aliases, core names the inverse of a composite key to its own
				// table after the table.
				const inverse = self ? source.table : `${base}_${source.table}`;
				claim(
					target,
					[
						inverse,
						`${inverse}_ref`,
						`${stem}_${source.table}`,
						`${stem}_${source.table}_ref`,
						`${word}_${source.table}`,
						lastName(
							`${word}_${source.table}`,
							table.name,
							constraint,
							'inverse',
						),
					].map(relationName),
					target.shortcuts,
					(chosen) => {
						aliases.inverse = chosen;
					},
				);
			} else {
				// Core names these relations when it loads the schema.
				const composite =
					fk.columns.length > 1 || fk.references.columns.length > 1;
				if (!composite && constraints.has(fk)) continue;
				source.reserved.add(base);
				target.reserved.add(
					composite ? source.table : `${base}_${source.table}`,
				);
			}
		}
		// The name of the other table could mean any of these relations.
		for (const [name, count] of counts) {
			const target = scopes.get(name);
			if (target === undefined || target === source || count < 2) continue;
			source.shortcuts.add(target.table);
			target.shortcuts.add(source.table);
		}
	}
	for (const { name: table, reserved: taken, claims } of scopes.values()) {
		const holders = new Map<string, number>();
		for (const { names: possible } of claims)
			for (const name of possible)
				holders.set(name, (holders.get(name) ?? 0) + 1);
		// Exports before this rule numbered a name that was taken: owner_ref2, when
		// owner was not free. Such a name must not reach another foreign key when the
		// schema is exported again.
		const wasNumbered = (name: string, reserved: ReadonlySet<string>) => {
			const base = /^(.*)_ref\d+$/.exec(name)?.[1];
			if (base === undefined) return false;
			const count = holders.get(base) ?? 0;
			return (
				count > 1 || (count === 1 && (taken.has(base) || reserved.has(base)))
			);
		};
		for (const { names: possible, reserved, assign } of claims) {
			const name = [...possible].find(
				(candidate) =>
					holders.get(candidate) === 1 &&
					!taken.has(candidate) &&
					!reserved.has(candidate) &&
					!wasNumbered(candidate, reserved),
			);
			if (name === undefined)
				throw new Error(
					`No relation name is left on table ${JSON.stringify(table)} for one of its foreign keys. These names are not free: ${[...possible].join(', ')}. Rename the constraint of the foreign key: the last name comes from it.`,
				);
			assign(name);
		}
	}
	return names;
}

function stringArrayLiteral(values: readonly string[]): string {
	return `[${values.map(singleQuoteEscape).join(', ')}]`;
}

/**
 * Emit a strict boolean literal. Interpolating the value itself would run a
 * foreign object's toString into the generated source, which is later imported.
 */
function booleanLiteral(value: unknown): 'true' | 'false' {
	return value === true ? 'true' : 'false';
}

function stringRecordLiteral(
	values: Readonly<Record<string, string>>,
	keyName: (name: string) => string = (name) => name,
): string {
	const entries = Object.entries(values).map(
		([key, value]) =>
			`[${singleQuoteEscape(keyName(key))}]: ${singleQuoteEscape(value)}`,
	);
	return `{ ${entries.join(', ')} }`;
}

function tableLevelForeignKeys(table: TableIR): TableIR['foreignKeys'] {
	const localCounts = new Map<string, number>();
	for (const fk of table.foreignKeys) {
		const column = fk.columns[0];
		if (
			column !== undefined &&
			fk.columns.length === 1 &&
			fk.references.columns.length === 1 &&
			fk.references.schema === undefined
		) {
			localCounts.set(column, (localCounts.get(column) ?? 0) + 1);
		}
	}
	return table.foreignKeys.filter(
		(fk) =>
			fk.references.schema !== undefined ||
			fk.columns.length > 1 ||
			fk.references.columns.length > 1 ||
			(localCounts.get(fk.columns[0] ?? '') ?? 0) > 1,
	);
}

function withGeneratedPrimaryKey(
	table: TableIR,
	options: SchemaCodegenOptions,
): TableIR {
	if (table.primaryKey !== undefined) return table;
	if (table.columns.some(({ name }) => generatedName(name, options) === 'id'))
		return { ...table, primaryKey: 'id' };
	// The DSL infers its fallback key from column refs only.
	const constraints = new Set(tableLevelForeignKeys(table));
	const columns = table.foreignKeys.flatMap((fk) =>
		constraints.has(fk) ? [] : fk.columns,
	);
	return columns.length ? { ...table, primaryKey: columns } : table;
}

function hasExpressions(idx: IndexIR): boolean {
	return (idx.expressions?.length ?? 0) > 0;
}

function tableLevelIndexes(table: TableIR): readonly IndexIR[] {
	return table.indexes.filter(
		(idx) => indexRepresentationWarning(table.name, idx) === undefined,
	);
}

function warningName(name: string | undefined): string {
	return name === undefined ? '<unnamed>' : JSON.stringify(name);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function indexRepresentationWarning(
	tableName: string,
	idx: IndexIR,
): string | undefined {
	if (hasExpressions(idx)) {
		return `Expression index ${warningName(idx.name)} on table ${warningName(tableName)} cannot be represented in the schema. It may be reported as destructive drift; list it in externalIndexes to keep it.`;
	}
	const schemaWarning = schemaIndexRepresentationWarning(tableName, idx);
	const ddlWarning = ddlIndexRepresentationWarning(tableName, idx);
	return schemaWarning ?? ddlWarning;
}

function ddlIndexRepresentationWarning(
	tableName: string,
	idx: IndexIR,
): string | undefined {
	if (canGenerateCreateIndex(tableName, idx, undefined)) {
		return undefined;
	}
	try {
		generateCreateIndex(tableName, idx, undefined);
	} catch (error) {
		return `Index ${warningName(idx.name)} on table ${warningName(tableName)} cannot be represented in the schema because the DDL emitter rejected it: ${errorMessage(error)}. It may be reported as destructive drift; list it in externalIndexes to keep it.`;
	}
	return undefined;
}

function schemaIndexRepresentationWarning(
	tableName: string,
	idx: IndexIR,
): string | undefined {
	try {
		validateSchemaIndexOptions(tableName, idx);
	} catch (error) {
		return `Index ${warningName(idx.name)} on table ${warningName(tableName)} cannot be represented in the schema because schema() rejected it: ${errorMessage(error)}. It may be reported as destructive drift; list it in externalIndexes to keep it.`;
	}
	return undefined;
}

/**
 * The column whose UNIQUE constraint gets, by dbsp's computation, the name that another constraint has.
 * The schema cannot declare both (#1881).
 */
function columnWithUniqueName(
	table: TableIR,
	constraintName: string,
): ColumnIR | undefined {
	return table.columns.find(
		(column) =>
			column.unique === true &&
			pgUniqueConstraintName(table.name, column.name) === constraintName,
	);
}

function schemaCodegenWarnings(model: ModelIR): string[] {
	const warnings: string[] = [];
	const observedUnique = observedPgUniqueConstraintsByTable(model);
	for (const table of model.tables.values()) {
		for (const { name } of observedUnique.get(table.name) ?? []) {
			const column = columnWithUniqueName(table, name);
			if (column !== undefined)
				warnings.push(
					`UNIQUE constraint ${warningName(name)} on table ${warningName(table.name)} is left out of the schema: dbsp computes the same name for the UNIQUE constraint of column ${warningName(column.name)}. Rename it in the database and export again to keep it.`,
				);
		}
		for (const idx of table.indexes) {
			const warning = indexRepresentationWarning(table.name, idx);
			if (warning !== undefined) {
				warnings.push(warning);
			}
		}
	}
	return warnings;
}

function modelWarnings(model: ModelIR): readonly string[] {
	const warnings = (model as ModelIR & { readonly warnings?: unknown })
		.warnings;
	return Array.isArray(warnings) && warnings.every((w) => typeof w === 'string')
		? warnings
		: [];
}

function generateIndexCode(
	idx: IndexIR,
	options: SchemaCodegenOptions,
): string {
	const indexOptions = [
		`columns: ${stringArrayLiteral(idx.columns.map((col) => generatedName(col, options)))}`,
	];
	if (idx.unique !== undefined) {
		indexOptions.push(`unique: ${booleanLiteral(idx.unique)}`);
	}
	if (idx.name !== undefined) {
		indexOptions.push(`name: ${singleQuoteEscape(idx.name)}`);
	}
	if (idx.method !== undefined) {
		indexOptions.push(`method: ${singleQuoteEscape(idx.method)}`);
	}
	if (idx.where !== undefined) {
		indexOptions.push(`where: ${singleQuoteEscape(idx.where)}`);
	}
	if (idx.opclass !== undefined) {
		indexOptions.push(
			`opclass: ${stringRecordLiteral(idx.opclass, (key) => generatedName(key, options))}`,
		);
	}
	if (idx.with !== undefined) {
		indexOptions.push(`with: ${stringRecordLiteral(idx.with)}`);
	}
	if (idx.include !== undefined) {
		indexOptions.push(
			`include: ${stringArrayLiteral(idx.include.map((col) => generatedName(col, options)))}`,
		);
	}
	if (idx.nullsNotDistinct !== undefined) {
		indexOptions.push(
			`nullsNotDistinct: ${booleanLiteral(idx.nullsNotDistinct)}`,
		);
	}
	return `\t\t\t{ ${indexOptions.join(', ')} }`;
}

function generateUniqueConstraintCode(
	constraint: UniqueConstraintIR,
	options: SchemaCodegenOptions,
): string {
	const columnNames = (columns: readonly string[]) =>
		stringArrayLiteral(columns.map((col) => generatedName(col, options)));
	const constraintOptions = [
		`name: ${singleQuoteEscape(constraint.name)}`,
		`columns: ${columnNames(constraint.columns)}`,
		...(constraint.include?.length
			? [`include: ${columnNames(constraint.include)}`]
			: []),
		...(constraint.nullsNotDistinct ? ['nullsNotDistinct: true'] : []),
		...(constraint.deferrable ? ['deferrable: true'] : []),
		...(constraint.initiallyDeferred ? ['initiallyDeferred: true'] : []),
	];
	return `\t\t\t{ ${constraintOptions.join(', ')} }`;
}

function generateTableConstraintCode(
	model: ModelIR,
	options: SchemaCodegenOptions,
	relationNames: ReadonlyMap<
		TableIR['foreignKeys'][number],
		ForeignKeyRelationNames
	>,
): string | undefined {
	const tableBlocks: string[] = [];
	const observedUnique = observedPgUniqueConstraintsByTable(model);
	for (const table of model.tables.values()) {
		const fks = tableLevelForeignKeys(table);
		const indexes = tableLevelIndexes(table);
		const uniqueConstraints = [
			...(table.uniqueConstraints ?? []),
			...(observedUnique.get(table.name) ?? []).filter(
				({ name }) => columnWithUniqueName(table, name) === undefined,
			),
		];
		if (
			fks.length === 0 &&
			indexes.length === 0 &&
			uniqueConstraints.length === 0
		)
			continue;
		const tableOptions: string[] = [];
		if (indexes.length > 0) {
			const indexLines = indexes.map((idx) => generateIndexCode(idx, options));
			tableOptions.push(`\t\tindexes: [\n${indexLines.join(',\n')}\n\t\t]`);
		}
		if (uniqueConstraints.length > 0) {
			const constraintLines = uniqueConstraints.map((constraint) =>
				generateUniqueConstraintCode(constraint, options),
			);
			tableOptions.push(
				`\t\tuniqueConstraints: [\n${constraintLines.join(',\n')}\n\t\t]`,
			);
		}
		if (fks.length > 0) {
			const fkLines = fks.map((fk) => {
				const fkName = readForeignKeyName(fk)?.name ?? fk.name;
				const aliases = relationNames.get(fk);
				// A target in another schema keeps its database names.
				const targetName = (name: string) =>
					fk.references.schema === undefined
						? generatedName(name, options)
						: name;
				const refOptions = [
					...(fkName === undefined
						? []
						: [`name: ${singleQuoteEscape(fkName)}`]),
					...foreignKeyAttributeOptions(fk, options),
					...(aliases && 'local' in aliases
						? [
								`as: ${singleQuoteEscape(aliases.local)}`,
								`inverse: ${singleQuoteEscape(aliases.inverse)}`,
							]
						: []),
					...(fk.references.schema !== undefined
						? [`schema: ${singleQuoteEscape(fk.references.schema)}`]
						: []),
					`columns: ${stringArrayLiteral(fk.columns.map((col) => generatedName(col, options)))}`,
					`references: ${stringArrayLiteral(fk.references.columns.map(targetName))}`,
				];
				if (fk.onDelete && fk.onDelete !== 'NO ACTION') {
					refOptions.push(`onDelete: ${singleQuoteEscape(fk.onDelete)}`);
				}
				if (fk.onUpdate && fk.onUpdate !== 'NO ACTION') {
					refOptions.push(`onUpdate: ${singleQuoteEscape(fk.onUpdate)}`);
				}
				return `\t\t\tref(${singleQuoteEscape(targetName(fk.references.table))}, { ${refOptions.join(', ')} })`;
			});
			tableOptions.push(`\t\tforeignKeys: [\n${fkLines.join(',\n')}\n\t\t]`);
		}
		tableBlocks.push(
			`\t${quoteKey(generatedName(table.name, options))}: {\n${tableOptions.join(',\n')}\n\t}`,
		);
	}
	if (tableBlocks.length === 0) return undefined;
	return `{\n${tableBlocks.join(',\n\n')}\n}`;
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
	const naming = getNamingPluginForDbCasing(options.dbCasing ?? 'preserve');
	const databaseName = (name: string) =>
		truncatePgIdentifier(naming.toDatabase(generatedName(name, options)));
	const casingWarnings = dbCasingWarnings(model, options, databaseName);
	assertPgExportedForeignKeyNames(
		[...model.tables.values()].map((table) =>
			withGeneratedPrimaryKey(table, options),
		),
		options.schemaName ?? 'public',
		databaseName,
	);
	const warnings = [
		...modelWarnings(model),
		...schemaCodegenWarnings(model),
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
	const hasForeignKeys = Array.from(model.tables.values()).some(
		(table) => table.foreignKeys.length > 0,
	);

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
	const tables = Array.from(model.tables.values());
	const relationNames = allocateRelationNames(model, options);
	const tableLines = tables.map((table) =>
		generateTableCode(table, model, options, relationNames),
	);
	lines.push(tableLines.join(',\n\n'));

	const tableConstraints = generateTableConstraintCode(
		model,
		options,
		relationNames,
	);
	if (tableConstraints) {
		lines.push(`}, ${tableConstraints});`);
	} else {
		lines.push('});');
	}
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
