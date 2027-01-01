/**
 * Translate an introspected model into what `schema()` takes, with the list of
 * what it cannot say. The CLI prints the result as a file.
 */

import { createHash } from 'node:crypto';
import type {
	ColumnIR,
	DbCasing,
	EnumIR,
	ForeignKeyIR,
	IndexIR,
	IntrospectionResult,
	ModelIR,
	SchemaBinding,
	SchemaUse,
	SequenceIR,
	TableIR,
	UniqueConstraintIR,
} from '@dbsp/types';
import type {
	SchemaTranslationAnswers,
	UnsaidFact,
} from '@dbsp/types/internal';
import { getNamingPluginForDbCasing } from '@dbsp/types/internal';
import { statedForeignKeyAttributes } from '../foreign-key-attributes.js';
import { copyForeignKeyName, readForeignKeyName } from '../foreign-key-name.js';
import { ModelIRImpl } from '../model-impl.js';
import {
	type ColumnDef,
	type DeclaredEnumType,
	inferPrimaryKey,
	isRef,
	isReferenceableColumn,
	type RefDefinition,
	type RefOptions,
	ref,
	type SchemaConstraints,
	type SchemaDefinition,
	type SchemaExtras,
	type SchemaIndexOptions,
	type SchemaTableOptions,
	type SchemaUniqueConstraintOptions,
	schema,
	validateSchemaIndexOptions,
} from './schema.js';
import { declaredKeyColumns, unsaidFacts } from './unsaid-facts.js';

/** A model whose introspection also gives the UNIQUE constraints it read. */
export type TranslatableModel = ModelIR & {
	readonly uniqueConstraints?: ReadonlyMap<
		string,
		readonly UniqueConstraintIR[]
	>;
	readonly checkConstraints?: IntrospectionResult['checkConstraints'];
	readonly defaultFacts?: IntrospectionResult['defaultFacts'];
	readonly schemaTypes?: IntrospectionResult['schemaTypes'];
	readonly unsaid?: IntrospectionResult['unsaid'];
	readonly unreadPrimaryKeys?: IntrospectionResult['unreadPrimaryKeys'];
};

/** An object of the database that the schema leaves out. */
export interface NotExpressed {
	readonly table?: string;
	readonly kind:
		| 'CHECK constraint'
		| 'Column'
		| 'Enum'
		| 'Sequence'
		| 'Type'
		| 'UNIQUE constraint'
		| 'Index'
		| 'Expression index'
		| 'Foreign key';
	readonly name?: string;
	readonly reason: string;
}

export interface TranslatedSchema {
	readonly definition: SchemaDefinition;
	readonly constraints: SchemaConstraints;
	/** The fourth argument of `schema()`, when there is something to declare. */
	readonly extras?: SchemaExtras;
	readonly notExpressed: readonly NotExpressed[];
	/** The foreign keys of the source with a column that was not read. */
	readonly unreadForeignKeys: ReadonlySet<ForeignKeyIR>;
	/** What else the database has, in the order of the warnings. */
	readonly unsaid: readonly UnsaidFact[];
}

/** The name that a schema gives to a table or a column of the database. */
export function schemaName(name: string, casing: DbCasing): string {
	return casing === 'snake_case'
		? name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
		: name;
}

/**
 * Whether `schema()` gives a primary key to the translated table, and its columns.
 * They are in database names, and their order may differ from the one of `schema()`.
 * A foreign key counts even when the model does not have its column, which a role
 * may not be allowed to read. `schema()` does not see that foreign key.
 */
function translatedPrimaryKey(
	table: TableIR,
	casing: DbCasing,
): TableIR['primaryKey'] {
	if (table.primaryKey !== undefined) return table.primaryKey;
	const constraints = new Set(tableLevelForeignKeys(table));
	return inferPrimaryKey(
		[],
		table.foreignKeys.filter((fk) => !constraints.has(fk)),
		table.columns.map((column) => ({
			...column,
			name: schemaName(column.name, casing),
		})),
	);
}

/** The primary key of a translated table: what `schema()` is told, and what it gives. */
export interface ExportedPrimaryKey {
	/** The option that corrects the key of the columns. */
	readonly option?: NonNullable<SchemaTableOptions['primaryKey']>;
	/** The columns to mark, in database names. */
	readonly marked: ReadonlySet<string>;
	/** The columns of the key of the schema, in database names and in their order. */
	readonly columns: readonly string[];
	readonly name?: string;
}

export function exportedPrimaryKey(
	source: TranslatableModel,
	table: TableIR,
	casing: DbCasing,
): ExportedPrimaryKey {
	const declaredName = (column: string) => schemaName(column, casing);
	const key = [table.primaryKey ?? []].flat();
	if (key.length > 0) {
		const columns = declaredKeyColumns(table, key, declaredName);
		const ordered = columns.every((column, index) => column === key[index]);
		const { primaryKeyName: name } = table;
		return {
			marked: new Set(key),
			columns: key,
			...((!ordered || name !== undefined) && {
				option: {
					...(!ordered && { columns: key.map(declaredName) }),
					...(name !== undefined && { name }),
				},
			}),
			...(name !== undefined && { name }),
		};
	}
	const inferred = translatedPrimaryKey(table, casing);
	// A key that the role cannot read is not "no key": the file says neither.
	if (!source.unreadPrimaryKeys?.includes(table.name))
		return {
			marked: new Set(),
			columns: [],
			...(inferred !== undefined && { option: false }),
		};
	return {
		marked: new Set(),
		columns: declaredKeyColumns(table, inferred, declaredName),
	};
}

export function notExpressedMessage(entry: NotExpressed): string {
	const name =
		entry.name === undefined ? '<unnamed>' : JSON.stringify(entry.name);
	const place =
		entry.table === undefined
			? ''
			: ` ${entry.kind === 'Column' ? 'of' : 'on'} table ${JSON.stringify(entry.table)}`;
	return `${entry.kind} ${name}${place} ${entry.reason}`;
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

type HierarchyNames = {
	parent: string;
	children: string;
	ancestors?: string;
	descendants?: string;
};

type ForeignKeyRelationNames =
	| { local: string; inverse: string }
	| HierarchyNames;

/** The possible names of a whole hierarchy that cannot have the usual name. */
function hierarchyNames(
	side: 'ancestors' | 'descendants',
	column: string,
	table: string,
	constraint = column,
): readonly string[] {
	const name = `${hierarchyRoles(column).parent}_${side}`;
	const constraintName = `${wordOf(constraint)}_${side}`;
	return [
		name,
		`${name}_ref`,
		constraintName,
		lastName(constraintName, table, constraint, side),
	].map(relationName);
}

/**
 * Name the relations of the exported foreign keys.
 *
 * Every relation has a list of possible names, built from its own foreign key. It
 * takes the first one that no other relation of the table has in its list. So a
 * foreign key added later can take a name away from a relation, and never gives
 * that name to another one.
 */
function allocateRelationNames(
	model: ModelIR,
	casing: DbCasing,
	unnamedIdentity: SchemaTranslationAnswers['unnamedForeignKeyIdentity'],
) {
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
				table: schemaName(table.name, casing),
				columns: new Set(
					table.columns.map(({ name }) => schemaName(name, casing)),
				),
				reserved: new Set([
					'*',
					...Object.getOwnPropertyNames(Object.prototype),
					...table.columns.map(({ name }) => schemaName(name, casing)),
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
				hierarchies: [] as {
					roles: HierarchyNames;
					column: string;
					constraint: string | undefined;
				}[],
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
		schemaName(column, casing).replace(/(?:Id|_id)$/, '');
	for (const table of model.tables.values()) {
		const source = scopes.get(table.name);
		if (!source) continue;
		const counts = new Map<string, number>();
		const constraints = new Set(tableLevelForeignKeys(table));
		for (const fk of table.foreignKeys) {
			const { table: target, schema } = fk.references;
			if (schema === undefined && scopes.has(target) && fk.columns.length > 0)
				counts.set(target, (counts.get(target) ?? 0) + 1);
		}
		for (const fk of table.foreignKeys) {
			if (fk.references.schema !== undefined) continue;
			const target = scopes.get(fk.references.table);
			const column = fk.columns[0];
			if (!target || column === undefined) continue;
			const self = target === source;
			const needsAlias = !self && (counts.get(target.name) ?? 0) > 1;
			const constraint =
				readForeignKeyName(fk)?.name ??
				fk.name ??
				(needsAlias ? unnamedIdentity?.(fk) : undefined);
			const base = stemOf(column);
			const stem = fk.columns.map(stemOf).join('_');
			if (self && !constraints.has(fk)) {
				const roles: HierarchyNames = hierarchyRoles(column);
				names.set(fk, roles);
				source.hierarchies.push({ roles, column, constraint });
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
			} else if (self && fk.columns.length === 1 && constraint) {
				// Another key shares its column. When this one was alone it had the
				// names of a hierarchy, so it asks for the same ones here, and no other
				// key takes those of the whole hierarchy.
				for (const side of ['ancestors', 'descendants'] as const)
					for (const name of hierarchyNames(
						side,
						column,
						source.name,
						constraint,
					))
						source.reserved.add(name);
				const aliases = { local: '', inverse: '' };
				names.set(fk, aliases);
				for (const [role, side] of [
					['parent', 'local'],
					['children', 'inverse'],
				] as const)
					claim(
						source,
						roleNames(role, column, source, constraint).filter(
							(name) => !ROLES_ONLY.has(name),
						),
						new Set(),
						(chosen) => {
							aliases[side] = chosen;
						},
					);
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
	for (const scope of scopes.values()) {
		const { hierarchies, columns } = scope;
		const usual =
			hierarchies.length < 2 &&
			!columns.has('ancestors') &&
			!columns.has('descendants');
		for (const { roles, column, constraint } of hierarchies)
			for (const side of ['ancestors', 'descendants'] as const) {
				const candidates = hierarchyNames(side, column, scope.name, constraint);
				if (usual) {
					// The table may have had another hierarchy, and this one a longer name.
					// No other key takes it.
					for (const name of candidates) scope.reserved.add(name);
					continue;
				}
				claim(scope, candidates, new Set(), (chosen) => {
					roles[side] = chosen;
				});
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

/** The keys that ref() cannot declare on a column. */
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

function hasGeneratedSequence(column: ColumnIR): boolean {
	return column.autoIncrement === true && column.default === undefined;
}

type DeclaredDbType = string | DeclaredEnumType | undefined;

function translateColumn(
	column: ColumnIR,
	isPrimaryKey: boolean,
	{ dbType, default: value }: { dbType: DeclaredDbType; default: unknown },
): ColumnDef {
	const generated = hasGeneratedSequence(column);
	if (
		dbType === undefined &&
		!isPrimaryKey &&
		!column.nullable &&
		column.default === undefined &&
		!generated &&
		!column.unique
	)
		return column.type;
	return {
		type: column.type,
		...(dbType !== undefined && { dbType }),
		...(isPrimaryKey && { primaryKey: true }),
		...(column.nullable && { nullable: true }),
		...(generated && { autoIncrement: true }),
		...(value !== undefined && { default: value }),
		...(column.unique && { unique: true }),
	};
}

/** The name and the attributes of a foreign key that are not at their default. */
function foreignKeyIdentity(fk: ForeignKeyIR, casing: DbCasing): RefOptions {
	const name = readForeignKeyName(fk)?.name ?? fk.name;
	const { match, onDeleteColumns, ...flags } = statedForeignKeyAttributes(fk);
	return {
		...(name !== undefined && { name }),
		...(match !== undefined && { match }),
		...(onDeleteColumns !== undefined && {
			onDeleteColumns: onDeleteColumns.map((column) =>
				schemaName(column, casing),
			),
		}),
		...flags,
	};
}

function foreignKeyActions(fk: ForeignKeyIR): RefOptions {
	return {
		...(fk.onDelete &&
			fk.onDelete !== 'NO ACTION' && { onDelete: fk.onDelete }),
		...(fk.onUpdate &&
			fk.onUpdate !== 'NO ACTION' && { onUpdate: fk.onUpdate }),
	};
}

function aliasesOf(names: ForeignKeyRelationNames | undefined): RefOptions {
	return names && 'local' in names
		? { as: names.local, inverse: names.inverse }
		: {};
}

function translateRef(
	column: ColumnIR,
	fk: ForeignKeyIR,
	isPrimaryKey: boolean,
	model: ModelIR,
	names: ForeignKeyRelationNames | undefined,
	casing: DbCasing,
	{ dbType, default: value }: { dbType: DeclaredDbType; default: unknown },
): RefDefinition {
	const referenced = fk.references.columns[0] as string;
	const generated = hasGeneratedSequence(column);
	return ref(schemaName(fk.references.table, casing), {
		...foreignKeyIdentity(fk, casing),
		...aliasesOf(names),
		// ref() references `id` by default.
		...(referenced !== 'id' && {
			references: [schemaName(referenced, casing)],
		}),
		...(isPrimaryKey && { isPrimaryKey: true }),
		...((generated ||
			!inheritsType(
				column,
				model.tables.get(fk.references.table),
				referenced,
			)) && { type: column.type }),
		...(dbType !== undefined && { dbType }),
		...(value !== undefined && { default: value }),
		...(generated && { autoIncrement: true }),
		...(column.nullable && { nullable: true }),
		...(column.unique && { unique: true }),
		...foreignKeyActions(fk),
		...(names && 'parent' in names && { roles: { ...names } }),
	});
}

function translateTableForeignKey(
	fk: ForeignKeyIR,
	names: ForeignKeyRelationNames | undefined,
	casing: DbCasing,
): RefDefinition {
	const { schema } = fk.references;
	// A target in another schema keeps its database names.
	const targetName = (name: string) =>
		schema === undefined ? schemaName(name, casing) : name;
	return ref(targetName(fk.references.table), {
		...foreignKeyIdentity(fk, casing),
		...aliasesOf(names),
		...(schema !== undefined && { schema }),
		columns: fk.columns.map((column) => schemaName(column, casing)),
		references: fk.references.columns.map(targetName),
		...foreignKeyActions(fk),
	});
}

function translateIndex(index: IndexIR, casing: DbCasing): SchemaIndexOptions {
	const names = (columns: readonly string[]) =>
		columns.map((column) => schemaName(column, casing));
	return {
		columns: names(index.columns),
		...(index.unique !== undefined && { unique: index.unique === true }),
		...(index.name !== undefined && { name: index.name }),
		...(index.method !== undefined && { method: index.method }),
		...(index.where !== undefined && { where: index.where }),
		...(index.opclass !== undefined && {
			opclass: Object.fromEntries(
				Object.entries(index.opclass).map(([column, opclass]) => [
					schemaName(column, casing),
					opclass,
				]),
			),
		}),
		...(index.with !== undefined && { with: { ...index.with } }),
		...(index.include !== undefined && { include: names(index.include) }),
		...(index.nullsNotDistinct !== undefined && {
			nullsNotDistinct: index.nullsNotDistinct === true,
		}),
	};
}

function translateUnique(
	constraint: UniqueConstraintIR,
	casing: DbCasing,
): SchemaUniqueConstraintOptions {
	const names = (columns: readonly string[]) =>
		columns.map((column) => schemaName(column, casing));
	return {
		name: constraint.name,
		columns: names(constraint.columns),
		...(constraint.include?.length && { include: names(constraint.include) }),
		...(constraint.nullsNotDistinct && { nullsNotDistinct: true }),
		...(constraint.deferrable && { deferrable: true }),
		...(constraint.initiallyDeferred && { initiallyDeferred: true }),
	};
}

const DRIFT =
	'It may be reported as destructive drift; list it in externalIndexes to keep it.';

function indexNotExpressed(
	table: string,
	index: IndexIR,
	answers: SchemaTranslationAnswers,
): NotExpressed | undefined {
	const entry = (kind: NotExpressed['kind'], cause: string): NotExpressed => ({
		table,
		kind,
		...(index.name !== undefined && { name: index.name }),
		reason: `cannot be represented in the schema${cause}. ${DRIFT}`,
	});
	if ((index.expressions?.length ?? 0) > 0)
		return entry('Expression index', '');
	try {
		validateSchemaIndexOptions(table, index);
	} catch (error) {
		return entry(
			'Index',
			` because schema() rejected it: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const refusal = answers.indexRefusal?.(table, index);
	return refusal === undefined
		? undefined
		: entry('Index', ` because the DDL emitter rejected it: ${refusal}`);
}

/** The schema cannot declare two constraints of one name (#1881). */
function uniqueNotExpressed(
	source: TranslatableModel,
	table: TableIR,
	constraint: UniqueConstraintIR,
	casing: DbCasing,
	answers: SchemaTranslationAnswers,
): NotExpressed | undefined {
	const written = (name: string) =>
		answers.databaseName?.(schemaName(name, casing), casing) ?? name;
	const tableName = written(table.name);
	const primaryKey = exportedPrimaryKey(source, table, casing);
	const column = table.columns.find(
		({ name, unique }) =>
			unique === true &&
			answers.uniqueConstraintName?.(tableName, written(name)) ===
				constraint.name,
	);
	const owner = column
		? `UNIQUE constraint of column ${JSON.stringify(column.name)}`
		: primaryKey.columns.length > 0 &&
				(primaryKey.name ?? answers.primaryKeyName?.(tableName)) ===
					constraint.name
			? 'primary key'
			: undefined;
	return owner === undefined
		? undefined
		: {
				table: table.name,
				kind: 'UNIQUE constraint',
				name: constraint.name,
				reason: `is left out of the schema: dbsp computes the same name for the ${owner}. A comparison with this schema can propose to drop the constraint. The DDL of this schema does not create it, and fails when a foreign key needs it. Rename it in the database and export again to keep it.`,
			};
}

function keepForeignKeys<T extends ModelIR>(
	source: T,
	keeps: (fk: ForeignKeyIR, table: TableIR) => boolean,
): T {
	const tables = new Map(
		[...source.tables].map(([name, table]) => [
			name,
			{
				...table,
				foreignKeys: table.foreignKeys.filter((fk) => keeps(fk, table)),
			},
		]),
	);
	return {
		...source,
		tables,
		getTable: (name: string) => tables.get(name),
	};
}

/** A schema cannot declare a temporal key; introspection warns about each one. */
export function withoutTemporalForeignKeys<T extends ModelIR>(source: T): T {
	return keepForeignKeys(source, (fk) => fk.period !== true);
}

/**
 * A foreign key can have a column that the role of the connection cannot read, or
 * refer to a key or unique constraint that information_schema does not show it.
 */
function foreignKeyEntry(
	table: TableIR,
	fk: ForeignKeyIR,
	reason: string,
): NotExpressed {
	const name = readForeignKeyName(fk)?.name ?? fk.name;
	return {
		table: table.name,
		kind: 'Foreign key',
		...(name !== undefined && { name }),
		reason: `is left out of the schema: ${reason}`,
	};
}

function foreignKeyColumnNotRead(
	model: ModelIR,
	table: TableIR,
	fk: ForeignKeyIR,
): NotExpressed | undefined {
	const { columns, references } = fk;
	const target =
		references.schema === undefined
			? model.getTable(references.table)
			: undefined;
	for (const [owner, names] of [
		[table, columns],
		[target, references.columns],
	] as const) {
		const known = new Set(owner?.columns.map(({ name }) => name));
		const missing = names.find((name) => !known.has(name));
		if (owner === undefined || missing === undefined) continue;
		return foreignKeyEntry(
			table,
			fk,
			`column ${JSON.stringify(missing)} of table ${JSON.stringify(owner.name)} was not read. The role of the connection needs a privilege on it.`,
		);
	}
	return undefined;
}

/**
 * schema() checks the target of a single-column foreign key only; PostgreSQL
 * guarantees it, so a target the model gives no key for was not read.
 */
function foreignKeyTargetNotRead(
	model: ModelIR,
	table: TableIR,
	fk: ForeignKeyIR,
	primaryKeyOf: (target: TableIR) => TableIR['primaryKey'],
): NotExpressed | undefined {
	const { references } = fk;
	const target =
		references.schema === undefined
			? model.getTable(references.table)
			: undefined;
	const [column] = references.columns;
	if (
		target === undefined ||
		column === undefined ||
		references.columns.length !== 1 ||
		isReferenceableColumn(target, primaryKeyOf(target), column)
	)
		return undefined;
	return foreignKeyEntry(
		table,
		fk,
		`table ${JSON.stringify(target.name)} has no primary key or unique constraint on (${JSON.stringify(column)}) that this role can read.`,
	);
}

/**
 * The foreign keys the schema leaves out, by foreign key. A target's inferred key
 * can rest on the target's own foreign keys, so leaving one out can take away the
 * key another one needs: the check repeats on what is kept until nothing changes.
 */
function unreadForeignKeysOf(
	source: TranslatableModel,
	casing: DbCasing,
): Map<ForeignKeyIR, NotExpressed> {
	const unread = new Map<ForeignKeyIR, NotExpressed>();
	for (const table of source.tables.values())
		for (const fk of table.foreignKeys) {
			if (fk.period === true) continue;
			const entry = foreignKeyColumnNotRead(source, table, fk);
			if (entry) unread.set(fk, entry);
		}
	for (;;) {
		const model = keepForeignKeys(
			source,
			(fk) => fk.period !== true && !unread.has(fk),
		);
		const keys = new Map<string, TableIR['primaryKey']>();
		const primaryKeyOf = (target: TableIR) => {
			if (!keys.has(target.name))
				keys.set(target.name, translatedPrimaryKey(target, casing));
			return keys.get(target.name);
		};
		const before = unread.size;
		for (const table of model.tables.values())
			for (const fk of table.foreignKeys) {
				const entry = foreignKeyTargetNotRead(model, table, fk, primaryKeyOf);
				if (entry) unread.set(fk, entry);
			}
		if (unread.size === before) return unread;
	}
}

const REMOVED = 'A comparison with this schema proposes to remove it.';

/** The CHECK constraints that the schema declares, and what it leaves out. */
function translateChecks(
	table: TableIR,
	model: TranslatableModel,
	casing: DbCasing,
	answers: SchemaTranslationAnswers,
	notExpressed: NotExpressed[],
): { name: string; expression: string }[] {
	const { checkRefusal } = answers;
	if (checkRefusal === undefined) return [];
	const written = (name: string) =>
		answers.databaseName?.(name, casing) ??
		getNamingPluginForDbCasing(casing).toDatabase(name);
	const columns = new Set(table.columns.map(({ name }) => name));
	const tableRenamed = written(schemaName(table.name, casing)) !== table.name;
	return (model.checkConstraints?.get(table.name) ?? []).flatMap((check) => {
		const { name, expression } = check;
		const say = (reason: string) =>
			notExpressed.push({
				table: table.name,
				kind: 'CHECK constraint',
				name,
				reason,
			});
		const unread = check.columns.find((column) => !columns.has(column));
		const renamed = check.columns.find(
			(column) => written(schemaName(column, casing)) !== column,
		);
		const refusal = checkRefusal(name, expression);
		const cause = check.notEnforced
			? 'it is NOT ENFORCED, which a schema cannot declare'
			: check.noInherit
				? 'it is NO INHERIT, which a schema cannot declare'
				: unread !== undefined
					? `column ${JSON.stringify(unread)} was not read, and the role of the connection needs a privilege on it`
					: renamed !== undefined
						? `dbCasing ${JSON.stringify(casing)} does not give back the name of column ${JSON.stringify(renamed)}`
						: check.wholeRow && tableRenamed
							? `it uses the whole row, and dbCasing ${JSON.stringify(casing)} does not give back the name of the table`
							: written(name) !== name
								? `dbCasing ${JSON.stringify(casing)} does not give back its name`
								: refusal === undefined
									? undefined
									: `the DDL emitter rejected it: ${refusal}`;
		if (cause !== undefined) {
			say(
				`is left out of the schema: ${cause}.${tableRenamed ? '' : ` ${REMOVED}`}`,
			);
			return [];
		}
		if (check.notValid)
			say(
				`is NOT VALID in the database, which a schema cannot declare.${
					tableRenamed
						? ''
						: ' A comparison with this schema proposes to validate it.'
				}`,
			);
		return [{ name, expression }];
	});
}

function translateEnums(
	model: ModelIR,
	answers: SchemaTranslationAnswers,
	notExpressed: NotExpressed[],
): readonly EnumIR[] {
	return [...(model.enums?.values() ?? [])].filter((item) => {
		const refusal = answers.enumRefusal?.(item);
		if (refusal === undefined) return true;
		notExpressed.push({
			kind: 'Enum',
			name: item.name,
			reason: `is left out of the schema: the DDL emitter rejected it: ${refusal}. ${REMOVED}`,
		});
		return false;
	});
}

function translateSequences(
	model: ModelIR,
	casing: DbCasing,
	answers: SchemaTranslationAnswers,
	notExpressed: NotExpressed[],
): NonNullable<SchemaExtras['sequences']> {
	const written = (name: string) =>
		answers.databaseName?.(name, casing) ??
		getNamingPluginForDbCasing(casing).toDatabase(name);
	return Object.fromEntries(
		[...(model.sequences?.values() ?? [])].flatMap((sequence) => {
			const name = schemaName(sequence.name, casing);
			const refusal = answers.sequenceRefusal?.(sequence.name);
			const cause =
				written(name) !== sequence.name
					? `dbCasing ${JSON.stringify(casing)} does not give back its name`
					: refusal === undefined
						? undefined
						: `the DDL emitter rejected it: ${refusal}`;
			if (cause !== undefined) {
				notExpressed.push({
					kind: 'Sequence',
					name: sequence.name,
					reason: `is left out of the schema: ${cause}. ${REMOVED}`,
				});
				return [];
			}
			const { startWith, incrementBy, minValue, maxValue, cycle } = sequence;
			return [
				[
					name,
					{
						...(startWith !== undefined && { startWith }),
						...(incrementBy !== undefined && { incrementBy }),
						...(minValue !== undefined && { minValue }),
						...(maxValue !== undefined && { maxValue }),
						...(cycle !== undefined && { cycle }),
					},
				],
			];
		}),
	);
}

/** What a schema says of the type of each column, and what it cannot say. */
function columnTypes(
	enums: readonly EnumIR[],
	answers: SchemaTranslationAnswers,
	notExpressed: NotExpressed[],
) {
	const missing = new Set<string>();
	return (table: string, column: ColumnIR): DeclaredDbType => {
		const answer = answers.columnType?.(column, enums);
		if (answer?.refusal !== undefined)
			notExpressed.push({
				table,
				kind: 'Column',
				name: column.name,
				reason: `has type ${JSON.stringify(column.originalDbType)}, which the schema does not declare because the DDL emitter rejected it: ${answer.refusal}. The DDL of this schema gives it another type.`,
			});
		if (answer?.missing !== undefined && !missing.has(answer.missing)) {
			missing.add(answer.missing);
			notExpressed.push({
				kind: 'Type',
				name: answer.missing,
				reason:
					'is not created by the DDL of this schema: it must exist before the tables that use it.',
			});
		}
		return answer?.dbType;
	};
}

/** The items of `uses` that `keeps` accepts, with the names of the schema. */
function translateUses(
	uses: readonly SchemaUse[],
	casing: DbCasing,
	keeps: (use: SchemaUse) => boolean = () => true,
): SchemaUse[] {
	return uses.filter(keeps).map((use) => ({
		...use,
		table: schemaName(use.table, casing),
		...('default' in use && { default: schemaName(use.default, casing) }),
		...('type' in use && { type: schemaName(use.type, casing) }),
	}));
}

/** What the exported tables still use of the schema that was read. */
function translateBinding(
	source: TranslatableModel,
	casing: DbCasing,
	{
		definition,
		constraints,
	}: Pick<TranslatedSchema, 'definition' | 'constraints'>,
): SchemaBinding | undefined {
	const { boundTo, schemaTypes } = source;
	const schema = (boundTo ?? schemaTypes)?.schema;
	if (schema === undefined) return undefined;
	const options = (use: SchemaUse, column: string) => {
		const item =
			definition[schemaName(use.table, casing)]?.[schemaName(column, casing)];
		if (typeof item !== 'object') return {};
		return isRef(item) ? item.options : item;
	};
	const has = (
		use: SchemaUse,
		kind: 'checkConstraints' | 'indexes',
		name: string,
	) => {
		const table = schemaName(use.table, casing);
		return (
			Object.hasOwn(constraints, table) &&
			constraints[table]?.[kind]?.some((item) => item.name === name) === true
		);
	};
	const uses = translateUses(
		[...(boundTo?.uses ?? []), ...(schemaTypes?.uses ?? [])],
		casing,
		(use) => {
			if ('default' in use) {
				const value = options(use, use.default).default;
				return typeof value === 'object' && value !== null && 'sql' in value;
			}
			if ('type' in use)
				return typeof options(use, use.type).dbType === 'string';
			// A definition has no policy.
			if ('policy' in use) return false;
			return 'check' in use
				? has(use, 'checkConstraints', use.check)
				: has(use, 'indexes', use.index);
		},
	);
	return uses.length === 0 ? undefined : { schema, uses };
}

export function translateIntrospectedModel(
	source: TranslatableModel,
	casing: DbCasing,
	answers: SchemaTranslationAnswers = {},
): TranslatedSchema {
	const notExpressed: NotExpressed[] = [];
	const unread = unreadForeignKeysOf(source, casing);
	for (const table of source.tables.values())
		for (const fk of table.foreignKeys) {
			const entry = unread.get(fk);
			if (entry) notExpressed.push(entry);
		}
	const unreadForeignKeys: ReadonlySet<ForeignKeyIR> = new Set(unread.keys());
	const model = keepForeignKeys(
		source,
		(fk) => fk.period !== true && !unread.has(fk),
	);
	const relationNames = allocateRelationNames(
		model,
		casing,
		answers.unnamedForeignKeyIdentity,
	);
	const keep = <T>(
		items: readonly T[],
		refusal: (item: T) => NotExpressed | undefined,
	) =>
		items.filter((item) => {
			const entry = refusal(item);
			if (entry) notExpressed.push(entry);
			return entry === undefined;
		});
	const enums = translateEnums(source, answers, notExpressed);
	const dbTypeOf = columnTypes(enums, answers, notExpressed);
	const leftOutSequences: NotExpressed[] = [];
	const sequences = translateSequences(
		source,
		casing,
		answers,
		leftOutSequences,
	);
	const leftOut = new Set(leftOutSequences.map(({ name }) => name));
	const declaredSequences = new Set(
		[...(source.sequences?.values() ?? [])]
			.map(({ name }) => name)
			.filter((name) => !leftOut.has(name)),
	);
	const defaultOf = (table: string, column: ColumnIR): unknown => {
		const fact = source.defaultFacts?.get(table)?.get(column.name);
		const value = column.default as
			| { readonly sql?: unknown }
			| null
			| undefined;
		if (fact === undefined || value?.sql !== fact.sql) return column.default;
		// A text that ends with () is SQL in a declaration.
		if ('label' in fact)
			return fact.label.endsWith('()') ? column.default : fact.label;
		const sequence = schemaName(fact.sequence, casing);
		return fact.schema === undefined && declaredSequences.has(fact.sequence)
			? { sequence }
			: column.default;
	};
	const refDefault = (table: string, column: ColumnIR): unknown => {
		const value = defaultOf(table, column);
		if (value !== column.default) return value;
		if (column.default === undefined) return undefined;
		const refusal = answers.defaultRefusal?.(column.default);
		if (refusal === undefined) return column.default;
		notExpressed.push({
			table,
			kind: 'Column',
			name: column.name,
			reason: `has a default that is left out of the schema, because the DDL emitter rejected it: ${refusal}. ${REMOVED}`,
		});
		return undefined;
	};
	const definition: [string, SchemaDefinition[string]][] = [];
	const constraints: [string, SchemaTableOptions][] = [];
	for (const table of model.tables.values()) {
		const name = schemaName(table.name, casing);
		const tableLevel = tableLevelForeignKeys(table);
		const constraintKeys = new Set(tableLevel);
		const columnNames = new Set(table.columns.map((column) => column.name));
		const columnKeys = new Map(
			table.foreignKeys
				.filter((fk) => !constraintKeys.has(fk))
				.map((fk) => [fk.columns[0], fk]),
		);
		const primaryKey = exportedPrimaryKey(source, table, casing);
		definition.push([
			name,
			// An assignment would lose a column named __proto__.
			Object.fromEntries(
				table.columns.map((column) => {
					const fk = columnKeys.get(column.name);
					const isPrimaryKey = primaryKey.marked.has(column.name);
					const dbType = dbTypeOf(table.name, column);
					return [
						schemaName(column.name, casing),
						fk === undefined
							? translateColumn(column, isPrimaryKey, {
									dbType,
									default: defaultOf(table.name, column),
								})
							: translateRef(
									column,
									fk,
									isPrimaryKey,
									model,
									relationNames.get(fk),
									casing,
									{ dbType, default: refDefault(table.name, column) },
								),
					];
				}),
			),
		]);
		const uniqueConstraints = [
			...(table.uniqueConstraints ?? []),
			...keep(
				// The caller may have removed a column since the introspection.
				(model.uniqueConstraints?.get(table.name) ?? []).filter(
					({ columns, include = [] }) =>
						[...columns, ...include].every((column) => columnNames.has(column)),
				),
				(constraint) =>
					uniqueNotExpressed(source, table, constraint, casing, answers),
			),
		].map((constraint) => translateUnique(constraint, casing));
		const indexes = keep(table.indexes, (index) =>
			indexNotExpressed(table.name, index, answers),
		).map((index) => translateIndex(index, casing));
		const foreignKeys = tableLevel.map((fk) =>
			translateTableForeignKey(fk, relationNames.get(fk), casing),
		);
		const checkConstraints = translateChecks(
			table,
			source,
			casing,
			answers,
			notExpressed,
		);
		if (
			primaryKey.option !== undefined ||
			indexes.length +
				uniqueConstraints.length +
				foreignKeys.length +
				checkConstraints.length >
				0
		)
			constraints.push([
				name,
				{
					...(primaryKey.option !== undefined && {
						primaryKey: primaryKey.option,
					}),
					...(indexes.length > 0 && { indexes }),
					...(uniqueConstraints.length > 0 && { uniqueConstraints }),
					...(foreignKeys.length > 0 && { foreignKeys }),
					...(checkConstraints.length > 0 && { checkConstraints }),
				},
			]);
	}
	notExpressed.push(...leftOutSequences);
	const translated = {
		definition: Object.fromEntries(definition),
		constraints: Object.fromEntries(constraints),
	};
	const boundTo = translateBinding(source, casing, translated);
	const extras: SchemaExtras = {
		...(enums.length > 0 && {
			enums: Object.fromEntries(
				enums.map(({ name, values }) => [name, values]),
			),
		}),
		...(Object.keys(sequences).length > 0 && { sequences }),
		...(boundTo !== undefined && { boundTo }),
	};
	return {
		...translated,
		...(Object.keys(extras).length > 0 && { extras }),
		notExpressed,
		unreadForeignKeys,
		unsaid: unsaidFacts(
			model.tables.values(),
			source.unsaid,
			(table) => exportedPrimaryKey(source, table, casing).columns,
		),
	};
}

/** The warnings of an introspection that are true of the translated schema. */
export function introspectionWarnings(
	model: Partial<IntrospectionResult>,
): readonly string[] {
	// The translated schema has other relations than the introspected model.
	const replaced = new Set(model.relationWarnings);
	return (model.warnings ?? []).filter((warning) => !replaced.has(warning));
}

/** What a casing does to the names of the database that it does not give back. */
export interface CasingChanges {
	/** The names that become the name of something else. */
	readonly refused: readonly string[];
	/** The names that become a name the database does not have. */
	readonly lost: readonly string[];
}

export function casingChanges(
	names: {
		readonly tables: Iterable<TableIR>;
		readonly sequences?: Iterable<string>;
		readonly catalog?: ReadonlyMap<string, readonly string[]> | undefined;
	},
	casing: DbCasing,
	answers: SchemaTranslationAnswers = {},
): CasingChanges {
	const written =
		answers.databaseName ??
		((name: string) => getNamingPluginForDbCasing(casing).toDatabase(name));
	const refused: string[] = [];
	const lost: string[] = [];
	const check = (
		items: readonly { readonly name: string; readonly kind: string }[],
		place: string,
		taken: ReadonlySet<string>,
		owner: string,
	) => {
		const claims = new Map<string, string>();
		for (const { name, kind } of items) {
			const becomes = written(schemaName(name, casing), casing);
			if (becomes === name) continue;
			const item = `${kind} ${JSON.stringify(name)}`;
			const change = `${item}${place} becomes ${JSON.stringify(becomes)}`;
			const other = claims.get(becomes);
			if (taken.has(becomes)) refused.push(`${change}, the name of ${owner}`);
			else if (other !== undefined) refused.push(`${change}, like ${other}`);
			else {
				claims.set(becomes, item);
				lost.push(change);
			}
		}
	};
	const tables = [...names.tables];
	const relations = [
		...tables.map(({ name }) => ({ name, kind: 'table' })),
		...[...(names.sequences ?? [])].map((name) => ({ name, kind: 'sequence' })),
	];
	check(
		relations,
		'',
		new Set([
			...relations.map(({ name }) => name),
			...(names.catalog?.keys() ?? []),
		]),
		'another relation of the schema',
	);
	for (const table of tables)
		check(
			table.columns.map(({ name }) => ({ name, kind: 'column' })),
			` of table ${JSON.stringify(table.name)}`,
			new Set([
				...table.columns.map(({ name }) => name),
				...(names.catalog?.get(table.name) ?? []),
			]),
			'another column',
		);
	return { refused, lost };
}

/** A copy with other values, which keeps the properties that a spread loses. */
function copyWith<T extends object>(source: T, values: Partial<T>): T {
	return Object.defineProperties({} as T, {
		...Object.getOwnPropertyDescriptors(source),
		...Object.getOwnPropertyDescriptors(values),
	});
}

/**
 * The introspected model under the names of its translated schema, with the
 * relations of that schema. Expressions stay the text of the database.
 */
export function renameIntrospectedModel(
	source: ModelIR & {
		readonly hierarchies?: IntrospectionResult['hierarchies'];
		readonly defaultFacts?: IntrospectionResult['defaultFacts'];
		readonly unreadPrimaryKeys?: IntrospectionResult['unreadPrimaryKeys'];
	},
	{ definition, constraints, extras, unreadForeignKeys }: TranslatedSchema,
	casing: DbCasing,
): ModelIR {
	const declared = schema(definition, constraints, undefined, extras).model;
	const rename = (name: string) => schemaName(name, casing);
	const foreignKey = (fk: ForeignKeyIR): ForeignKeyIR => {
		const { references } = fk;
		const renamed = copyWith<ForeignKeyIR>(fk, {
			columns: fk.columns.map(rename),
			// A target in another schema keeps its database names.
			references:
				references.schema === undefined
					? {
							table: rename(references.table),
							columns: references.columns.map(rename),
						}
					: references,
			...(fk.onDeleteColumns && {
				onDeleteColumns: fk.onDeleteColumns.map(rename),
			}),
		});
		copyForeignKeyName(fk, renamed);
		return renamed;
	};
	const table = (item: TableIR): TableIR => {
		const columnNames = new Set(item.columns.map(({ name }) => name));
		// These lists can also have expressions, which are not names.
		const column = (name: string) =>
			columnNames.has(name) ? rename(name) : name;
		const { primaryKey, partition } = item;
		const declaredTable = declared.getTable(rename(item.name));
		return copyWith<TableIR>(item, {
			name: rename(item.name),
			columns: item.columns.map((value) =>
				copyWith(value, { name: rename(value.name) }),
			),
			...(primaryKey !== undefined && {
				primaryKey:
					typeof primaryKey === 'string'
						? rename(primaryKey)
						: primaryKey.map(rename),
			}),
			foreignKeys: item.foreignKeys
				.filter((fk) => !unreadForeignKeys.has(fk))
				.map(foreignKey),
			indexes: item.indexes.map((index) =>
				copyWith(index, {
					columns: index.columns.map(column),
					...(index.include && { include: index.include.map(column) }),
					...(index.opclass && {
						opclass: Object.fromEntries(
							Object.entries(index.opclass).map(([name, opclass]) => [
								column(name),
								opclass,
							]),
						),
					}),
				}),
			),
			...(partition && {
				partition: { ...partition, columns: partition.columns.map(column) },
			}),
			...(declaredTable?.uniqueConstraints && {
				uniqueConstraints: declaredTable.uniqueConstraints,
			}),
			...(declaredTable?.pseudoColumns && {
				pseudoColumns: declaredTable.pseudoColumns,
			}),
		});
	};
	const tables = new Map(
		[...source.tables.values()].map((item) => [rename(item.name), table(item)]),
	);
	const sequences =
		source.sequences &&
		new Map(
			[...source.sequences.values()].map((item): [string, SequenceIR] => [
				rename(item.name),
				copyWith(item, { name: rename(item.name) }),
			]),
		);
	const model = new ModelIRImpl(
		tables,
		new Map(declared.relations),
		source.enums && new Map(source.enums),
		source.extensions,
		sequences,
		// The foreign key has the full address of a table of another schema.
		[...(source.externalTables ?? [])].filter((name) => !tables.has(name)),
		source.boundTo && {
			...source.boundTo,
			uses: translateUses(source.boundTo.uses, casing),
		},
	);
	const defaultFacts =
		source.defaultFacts &&
		new Map(
			[...source.defaultFacts].map(([table, facts]) => [
				rename(table),
				new Map([...facts].map(([column, fact]) => [rename(column), fact])),
			]),
		);
	const hierarchies = source.hierarchies?.map((hierarchy) => ({
		...hierarchy,
		nodeTable: rename(hierarchy.nodeTable),
		...(hierarchy.edgeTable !== undefined && {
			edgeTable: rename(hierarchy.edgeTable),
		}),
		parentColumn: rename(hierarchy.parentColumn),
		...(hierarchy.childColumn !== undefined && {
			childColumn: rename(hierarchy.childColumn),
		}),
		nodeIdColumn: rename(hierarchy.nodeIdColumn),
	}));
	return Object.assign(model, {
		...(source.unreadPrimaryKeys && {
			unreadPrimaryKeys: source.unreadPrimaryKeys.map(rename),
		}),
		...(hierarchies && { hierarchies }),
		...(defaultFacts && { defaultFacts }),
	});
}
