/**
 * Translate an introspected model into what `schema()` takes, with the list of
 * what it cannot say. The CLI prints the result as a file.
 */

import { createHash } from 'node:crypto';
import type {
	ColumnIR,
	DbCasing,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	TableIR,
	UniqueConstraintIR,
} from '@dbsp/types';
import { statedForeignKeyAttributes } from '../foreign-key-attributes.js';
import { readForeignKeyName } from '../foreign-key-name.js';
import {
	type ColumnDef,
	inferPrimaryKey,
	type RefDefinition,
	type RefOptions,
	ref,
	type SchemaConstraints,
	type SchemaDefinition,
	type SchemaIndexOptions,
	type SchemaTableOptions,
	type SchemaUniqueConstraintOptions,
	validateSchemaIndexOptions,
} from './schema.js';

/** What the translation asks the database adapter, which alone knows its rules. */
export interface SchemaTranslationAnswers {
	/** The name computed for the UNIQUE constraint of a `unique: true` column. */
	readonly uniqueConstraintName?: (table: string, column: string) => string;
	/** Why the adapter cannot create this index, or nothing. */
	readonly indexRefusal?: (table: string, index: IndexIR) => string | undefined;
}

/** A model whose introspection also gives the UNIQUE constraints it read. */
export type TranslatableModel = ModelIR & {
	readonly uniqueConstraints?: ReadonlyMap<
		string,
		readonly UniqueConstraintIR[]
	>;
};

/** An object of the database that the schema leaves out. */
export interface NotExpressed {
	readonly table: string;
	readonly kind: 'UNIQUE constraint' | 'Index' | 'Expression index';
	readonly name?: string;
	readonly reason: string;
}

export interface TranslatedSchema {
	readonly definition: SchemaDefinition;
	readonly constraints: SchemaConstraints;
	readonly notExpressed: readonly NotExpressed[];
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
export function translatedPrimaryKey(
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

export function notExpressedMessage(entry: NotExpressed): string {
	const name =
		entry.name === undefined ? '<unnamed>' : JSON.stringify(entry.name);
	return `${entry.kind} ${name} on table ${JSON.stringify(entry.table)} ${entry.reason}`;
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
function allocateRelationNames(model: ModelIR, casing: DbCasing) {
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

function translateColumn(column: ColumnIR, isPrimaryKey: boolean): ColumnDef {
	const generated = hasGeneratedSequence(column);
	if (
		!isPrimaryKey &&
		!column.nullable &&
		column.default === undefined &&
		!generated &&
		!column.unique
	)
		return column.type;
	return {
		type: column.type,
		...(isPrimaryKey && { primaryKey: true }),
		...(column.nullable && { nullable: true }),
		...(generated && { autoIncrement: true }),
		...(column.default !== undefined && { default: column.default }),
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
		...(generated && { autoIncrement: true }),
		...(column.nullable && { nullable: true }),
		...(column.unique && { unique: true }),
		...foreignKeyActions(fk),
		...(names &&
			'parent' in names && {
				roles: { parent: names.parent, children: names.children },
			}),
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

/** The schema cannot declare two UNIQUE constraints of one name (#1881). */
function uniqueNotExpressed(
	table: TableIR,
	constraint: UniqueConstraintIR,
	answers: SchemaTranslationAnswers,
): NotExpressed | undefined {
	const column = table.columns.find(
		({ name, unique }) =>
			unique === true &&
			answers.uniqueConstraintName?.(table.name, name) === constraint.name,
	);
	return (
		column && {
			table: table.name,
			kind: 'UNIQUE constraint',
			name: constraint.name,
			reason: `is left out of the schema: dbsp computes the same name for the UNIQUE constraint of column ${JSON.stringify(column.name)}. Rename it in the database and export again to keep it.`,
		}
	);
}

/** `model` has no temporal foreign key: a schema cannot declare one. */
export function translateIntrospectedModel(
	model: TranslatableModel,
	casing: DbCasing,
	answers: SchemaTranslationAnswers = {},
): TranslatedSchema {
	const relationNames = allocateRelationNames(model, casing);
	const notExpressed: NotExpressed[] = [];
	const keep = <T>(
		items: readonly T[],
		refusal: (item: T) => NotExpressed | undefined,
	) =>
		items.filter((item) => {
			const entry = refusal(item);
			if (entry) notExpressed.push(entry);
			return entry === undefined;
		});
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
				.map((fk) => {
					const column = fk.columns[0] ?? '';
					// The model may already have the names of the schema.
					return [
						columnNames.has(column) ? column : schemaName(column, 'snake_case'),
						fk,
					];
				}),
		);
		const primaryKey = new Set([table.primaryKey ?? []].flat());
		definition.push([
			name,
			// An assignment would lose a column named __proto__.
			Object.fromEntries(
				table.columns.map((column) => {
					const fk = columnKeys.get(column.name);
					const isPrimaryKey = primaryKey.has(column.name);
					return [
						schemaName(column.name, casing),
						fk === undefined
							? translateColumn(column, isPrimaryKey)
							: translateRef(
									column,
									fk,
									isPrimaryKey,
									model,
									relationNames.get(fk),
									casing,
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
				(constraint) => uniqueNotExpressed(table, constraint, answers),
			),
		].map((constraint) => translateUnique(constraint, casing));
		const indexes = keep(table.indexes, (index) =>
			indexNotExpressed(table.name, index, answers),
		).map((index) => translateIndex(index, casing));
		const foreignKeys = tableLevel.map((fk) =>
			translateTableForeignKey(fk, relationNames.get(fk), casing),
		);
		if (indexes.length + uniqueConstraints.length + foreignKeys.length > 0)
			constraints.push([
				name,
				{
					...(indexes.length > 0 && { indexes }),
					...(uniqueConstraints.length > 0 && { uniqueConstraints }),
					...(foreignKeys.length > 0 && { foreignKeys }),
				},
			]);
	}
	return {
		definition: Object.fromEntries(definition),
		constraints: Object.fromEntries(constraints),
		notExpressed,
	};
}
