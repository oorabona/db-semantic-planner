import {
	copyDeclaredExtensions,
	describeForeignKeyProblem,
	foreignKeyAttributeProblem,
	readForeignKeyName,
	recordForeignKeyName,
} from '@dbsp/core/internal';
import type {
	CheckConstraintIR,
	ColumnIR,
	DbCasing,
	EnumIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	RelationIR,
	SchemaBinding,
	SequenceIR,
	TableIR,
} from '@dbsp/types';
import {
	type ColumnDefaultFacts,
	createPhysicalNameInventory,
	type PhysicalNameEntry,
	type PhysicalNameInventory,
} from '@dbsp/types/internal';
import {
	refuseNullableSerial,
	withoutSerialWord,
} from '../ddl/column-emission-decision.js';
import { quoteCatalogIdentifier } from '../ddl/index-operations.js';
import {
	getNamingPluginForDbCasing,
	identityNaming,
	type NamingPlugin,
} from '../naming-plugin.js';
import {
	checkedRowSecurity,
	type PgPolicy,
	type PgTableIR,
} from '../row-security.js';
import {
	assertModelTarget,
	defaultFactsOf,
	sequenceOfDefault,
} from '../schema-binding.js';
import {
	physicalizeDeclaredSequences,
	SequenceNameMapKeyMismatchError,
} from '../sequence-name.js';
import { validateIdentifier } from '../validate.js';
import {
	allocatePgAutomaticIndexes,
	applyPgAutomaticIndexProjection,
	observedPgIndexes,
	type PgAutomaticIndex,
	type PgIndexInventory,
	pgIndexInventory,
} from './automatic-indexes.js';
import {
	assertPgKeyConstraintName,
	pgObservedConstraints,
	physicalizeObservedPgConstraints,
} from './observed-constraints.js';

export type PgPhysicalModelInput =
	| {
			readonly mode: 'logical';
			readonly model: ModelIR;
			readonly schema: string;
			readonly dbCasing?: DbCasing;
			readonly naming?: NamingPlugin;
			readonly fkAutoIndex?: boolean;
	  }
	| {
			readonly mode: 'physical';
			readonly model: ModelIR;
			readonly schema: string;
			readonly fkAutoIndex?: boolean;
	  };

export type PgPhysicalNamespace =
	| 'pg_class'
	| 'pg_type'
	| 'column'
	| 'constraint';

export interface PgPhysicalNameClaim {
	readonly namespace: PgPhysicalNamespace;
	readonly schema: string;
	readonly table?: string;
	readonly physicalName: string;
	readonly logicalOrigin: string;
}

export interface PgPhysicalNameCollision {
	readonly namespace: PgPhysicalNamespace;
	readonly schema: string;
	readonly table?: string;
	readonly physicalName: string;
	readonly first: PgPhysicalNameClaim;
	readonly second: PgPhysicalNameClaim;
}

export class PgPhysicalNameCollisionError extends Error {
	constructor(
		public readonly collision: PgPhysicalNameCollision,
		remedy?: string,
	) {
		const scope = collision.table
			? ` schema "${collision.schema}" table "${collision.table}"`
			: ` schema "${collision.schema}"`;
		super(
			`PostgreSQL physical name collision in ${collision.namespace}${scope}: ` +
				`"${collision.physicalName}" is claimed by ${collision.first.logicalOrigin} and ${collision.second.logicalOrigin}` +
				(remedy === undefined ? '' : `. ${remedy}`),
		);
		this.name = 'PgPhysicalNameCollisionError';
	}

	get namespace(): PgPhysicalNamespace {
		return this.collision.namespace;
	}
	get schema(): string {
		return this.collision.schema;
	}
	get table(): string | undefined {
		return this.collision.table;
	}
	get physicalName(): string {
		return this.collision.physicalName;
	}
	get first(): PgPhysicalNameClaim {
		return this.collision.first;
	}
	get second(): PgPhysicalNameClaim {
		return this.collision.second;
	}
}

/** Refusal raised before a physical model starts inspecting its input model. */
export class PgPhysicalModelInputError extends Error {
	constructor(public readonly reason: 'schema' | 'mode-options') {
		super(
			reason === 'schema'
				? 'PgPhysicalModel schema must be a non-empty string.'
				: 'PgPhysicalModel input has incompatible naming options for its mode.',
		);
		this.name = 'PgPhysicalModelInputError';
	}
}

/** The object that gets a name computed by dbsp: the UNIQUE constraint of a column, or the primary key of a table. */
export interface PgComputedNameOwner {
	readonly table: string;
	readonly column?: string;
}

/** A collision where dbsp computed at least one of the two names. */
export interface PgComputedNameCollision {
	readonly collision: PgPhysicalNameCollision;
	readonly remedy?: string;
	/** The objects of the computed names. */
	readonly owners: readonly PgComputedNameOwner[];
}

/**
 * Refuse a change that creates an object under a computed name that another object of the model has.
 * An object that the database already has keeps its own name, which the model does not know.
 */
export function assertPgComputedNamesAreFree(
	physical: PgPhysicalModel,
	creates: (owner: PgComputedNameOwner) => boolean,
): void {
	const refused = physical.computedNameCollisions.find(({ owners }) =>
		owners.some(creates),
	);
	if (refused !== undefined)
		throw new PgPhysicalNameCollisionError(refused.collision, refused.remedy);
}

const physicalIndexInputs = Symbol('PostgreSQL index allocation inputs');
const physicalModelOrigins = new WeakMap<
	ReadonlyMap<string, TableIR>,
	PgPhysicalModel
>();

/** A model whose tables can have row-level security. */
export interface PgModelIR extends ModelIR {
	readonly tables: ReadonlyMap<string, PgTableIR>;
	getTable(name: string): PgTableIR | undefined;
}

export interface PgPhysicalModel {
	readonly mode: 'logical' | 'physical';
	readonly schema: string;
	readonly fkAutoIndex: boolean;
	readonly automaticIndexes: readonly PgAutomaticIndex[];
	readonly [physicalIndexInputs]?: ReadonlyMap<string, TableIR>;
	readonly model: PgModelIR;
	readonly inventory: PhysicalNameInventory;
	readonly claims: readonly PgPhysicalNameClaim[];
	/** Refused only by a change that creates the object of the computed name. */
	readonly computedNameCollisions: readonly PgComputedNameCollision[];
}

/** Recover the immutable factory model from a coherent copy at migration admission. */
export function resolvePgMigrationSnapshot(
	physical: PgPhysicalModel,
	admittedSchema: string,
): PgPhysicalModel | undefined {
	if (!Object.hasOwn(physical, physicalIndexInputs)) return undefined;
	const inputs = physical[physicalIndexInputs];
	const original =
		inputs === undefined ? undefined : physicalModelOrigins.get(inputs);
	if (
		original === undefined ||
		original.schema !== admittedSchema ||
		original.mode !== physical.mode ||
		original.fkAutoIndex !== physical.fkAutoIndex ||
		original.automaticIndexes !== physical.automaticIndexes ||
		original.model !== physical.model ||
		original.inventory !== physical.inventory ||
		original.claims !== physical.claims ||
		original.computedNameCollisions !== physical.computedNameCollisions
	)
		return undefined;
	return original;
}

/** Resolve the desired allocation against the namespace that will execute it. */
export function resolvePgAutomaticIndexes(
	desired: ModelIR,
	database: ModelIR,
	options?: {
		readonly physicalIndexModel?: PgPhysicalModel;
		readonly observedIndexInventory?: PgIndexInventory;
		readonly withdrawnIndexNames?: ReadonlySet<string>;
		readonly skipExistingFkIndexCreates?: boolean;
	},
	authored = logicalIndexSources(options?.physicalIndexModel),
): readonly PgAutomaticIndex[] {
	const physical = options?.physicalIndexModel;
	const tables =
		physical?.[physicalIndexInputs] ?? physical?.model.tables ?? desired.tables;
	if (
		physical?.fkAutoIndex === false ||
		observedPgIndexes(physical?.model ?? desired) !== undefined ||
		![...tables.values()].some((table) =>
			table.foreignKeys.some((key) => key.columns.length === 1),
		)
	)
		return [];
	if (
		physical &&
		database.tables.size === 0 &&
		!database.sequences?.size &&
		!options?.observedIndexInventory &&
		!observedPgIndexes(database)
	)
		return physical.automaticIndexes;
	const generated = new Set(
		physical?.automaticIndexes.map((item) => item.index.name),
	);
	const names = new Set(
		physical?.claims
			.filter(
				(claim) =>
					claim.namespace === 'pg_class' &&
					claim.schema === physical.schema &&
					!generated.has(claim.physicalName),
			)
			.map((claim) => claim.physicalName),
	);
	for (const table of [...tables.values(), ...database.tables.values()]) {
		names.add(table.name);
		if (table.primaryKey !== undefined)
			names.add(table.primaryKeyName ?? pgPrimaryKeyName(table.name));
		for (const col of table.columns) {
			if (col.unique)
				names.add(
					col.uniqueConstraintName ??
						pgUniqueConstraintName(table.name, col.name),
				);
			if (col.autoIncrement || col.identity)
				names.add(makeObjectName(table.name, col.name, 'seq'));
		}
	}
	for (const table of tables.values()) {
		for (const index of table.indexes)
			names.add(
				index.name ?? pgIndexName(table.name, index.columns, undefined),
			);
	}
	for (const name of desired.sequences?.keys() ?? []) names.add(name);
	for (const name of database.sequences?.keys() ?? []) names.add(name);
	const facts = options?.observedIndexInventory ?? observedPgIndexes(database);
	return allocatePgAutomaticIndexes({
		enabled: physical?.fkAutoIndex ?? true,
		desired: tables,
		authored,
		occupied: names,
		observed: database.tables,
		...(facts === undefined ? {} : { facts }),
		...(options?.withdrawnIndexNames === undefined
			? {}
			: { withdrawn: options.withdrawnIndexNames }),
		...(options?.skipExistingFkIndexCreates === undefined
			? {}
			: { skipExistingCreates: options.skipExistingFkIndexCreates }),
	});
}

export function logicalIndexSources(physical: PgPhysicalModel | undefined) {
	const logicalTables = new Map<string, string>();
	const logicalColumns = new Map<string, Map<string, string>>();
	const logicalIndexes = new Map<string, string>();
	for (const { logical, physical: name } of physical?.inventory.entries ?? []) {
		if (logical.kind === 'table') logicalTables.set(name, logical.name);
		if (logical.kind === 'index') logicalIndexes.set(name, logical.name);
		if (logical.kind === 'column') {
			const columns =
				logicalColumns.get(logical.table) ?? new Map<string, string>();
			columns.set(name, logical.name);
			logicalColumns.set(logical.table, columns);
		}
	}
	const authored = new Map<string, TableIR>();
	for (const table of physical?.model.tables.values() ?? []) {
		const name = logicalTables.get(table.name);
		if (name === undefined) continue;
		const columns = logicalColumns.get(name);
		authored.set(table.name, {
			...table,
			name,
			columns: table.columns.map((column) => ({
				...column,
				name: columns?.get(column.name) ?? column.name,
			})),
			indexes: table.indexes.map((index) => {
				const logicalName =
					index.name === undefined ? undefined : logicalIndexes.get(index.name);
				return logicalName === undefined
					? index
					: { ...index, name: logicalName };
			}),
			foreignKeys: table.foreignKeys.map((fk) => ({
				...fk,
				columns: fk.columns.map((column) => columns?.get(column) ?? column),
			})),
		});
	}
	return authored;
}

/** The name that the database gives to a table or a column of a schema. */
export function pgDatabaseName(name: string, casing: DbCasing): string {
	return truncateIdentifier(
		getNamingPluginForDbCasing(casing).toDatabase(name),
	);
}

/** The only PostgreSQL templates for dbsp-selected constraint names. */
export function pgPrimaryKeyName(table: string): string {
	return truncateIdentifier(`pk_${table}`);
}
/**
 * The name that a primary key with a declared name had before: a table created
 * then can still have it, so an upsert may name it.
 */
export function pgReplacedPrimaryKeyName(
	physical: PgPhysicalModel,
	physicalTable: string,
): string | undefined {
	return physical.model.getTable(physicalTable)?.primaryKeyName === undefined
		? undefined
		: pgPrimaryKeyName(physicalTable);
}
export function pgForeignKeyName(
	table: string,
	columns: readonly string[],
): string {
	return truncateIdentifier(`fk_${table}_${columns.join('_')}`);
}
export function pgUniqueConstraintName(table: string, column: string): string {
	return makeObjectName(table, column, 'key');
}

/** Check the fresh constraint addresses a catalog export will claim. */
export function assertPgExportedForeignKeyNames(
	tables: Iterable<TableIR>,
	schema: string,
	physicalName: (logicalName: string) => string,
): void {
	const claims = new ClaimCollector();
	for (const table of tables) {
		const physicalTable = truncateIdentifier(physicalName(table.name));
		for (const fk of table.foreignKeys) {
			const name = readForeignKeyName(fk)?.name ?? fk.name;
			if (name === undefined) continue;
			quoteCatalogIdentifier(name);
			claims.add(
				'constraint',
				schema,
				physicalTable,
				name,
				foreignKeyClaim(table.name, fk),
			);
		}
	}
}

/** The introspected foreign keys whose catalogue name no other constraint of the modelled table claims. */
function availableCatalogueForeignKeyNames(
	table: TableIR,
	physicalTable: string,
	isClaimed: (constraint: string) => boolean,
	name: (value: string) => string,
): ReadonlySet<ForeignKeyIR> {
	const derived = (fk: ForeignKeyIR) =>
		pgForeignKeyName(physicalTable, fk.columns.map(name));
	const taken = new Set(
		(table.checkConstraints ?? []).map((check) => name(check.name)),
	);
	const kept = new Map<ForeignKeyIR, string>();
	for (const fk of table.foreignKeys) {
		const recorded = readForeignKeyName(fk);
		if (recorded?.source === 'catalog') kept.set(fk, recorded.name);
		else taken.add(recorded?.name ?? derived(fk));
	}
	// A foreign key that gives up its name takes its derived one, which another may hold.
	for (let changed = true; changed; ) {
		changed = false;
		for (const [fk, recorded] of kept) {
			if (!taken.has(recorded) && !isClaimed(recorded)) continue;
			kept.delete(fk);
			taken.add(derived(fk));
			changed = true;
		}
	}
	return new Set(kept.keys());
}

function foreignKeyClaim(table: string, fk: ForeignKeyIR): string {
	return `foreign key ${table}.${fk.columns.join(',')} to ${fk.references.table}.${fk.references.columns.join(',')}`;
}

export function pgIndexName(
	table: string,
	columns: readonly string[],
	declaredName: string | undefined,
): string {
	return truncateIdentifier(
		declaredName ?? `idx_${table}_${columns.join('_')}`,
	);
}

/** Builds the sole PostgreSQL physical spelling of one model without rendering SQL. */
export function createPgPhysicalModel(
	input: PgPhysicalModelInput,
): PgPhysicalModel {
	assertInput(input);
	assertModelTarget(input.model, input.schema);
	for (const table of input.model.tables.values())
		for (const column of table.columns)
			refuseNullableSerial(column, input.schema);
	return buildPgPhysicalModel(input);
}

/** The physical model for queries, which read the tables of any schema that has them. */
export function buildPgPhysicalModel(
	input: PgPhysicalModelInput,
): PgPhysicalModel {
	assertInput(input);
	const physical = input.mode === 'logical';
	const naming = physical
		? (input.naming ??
			(input.dbCasing
				? getNamingPluginForDbCasing(input.dbCasing)
				: identityNaming))
		: identityNaming;
	const mappedNames = new Map<string, string>();
	const name = (value: string): string => {
		if (!physical) return value;
		const existing = mappedNames.get(value);
		if (existing !== undefined) return existing;
		const mapped = truncateIdentifier(naming.toDatabase(value));
		mappedNames.set(value, mapped);
		return mapped;
	};
	const derived = (value: string): string => truncateIdentifier(value);
	const fkAutoIndex = input.fkAutoIndex ?? true;
	const entries: PhysicalNameEntry[] = [];
	/** Constraints under a computed name: a declared constraint of that name comes first. */
	const computedEntries: PhysicalNameEntry[] = [];
	const claims = new ClaimCollector();
	/** The sequences of SERIAL and identity columns, by the name that PostgreSQL gives when it is free. */
	const generatedSequences = new Map<string, string>();
	/** The constraint names declared as the database's, by table: the renderers quote any of them. */
	const catalogueConstraintNames = new Map<string, Set<string>>();
	const keepCatalogueName = (table: string, constraint: string) => {
		const names = catalogueConstraintNames.get(table) ?? new Set<string>();
		names.add(constraint);
		catalogueConstraintNames.set(table, names);
	};
	/** The index of a primary key has the name declared for its constraint. */
	const catalogueIndexNames = new Set<string>();
	const indexAddress = (schema: string, index: string) =>
		`${schema}\u0000${index}`;
	const tableNames = new Map<string, string>();
	for (const table of input.model.tables.values())
		tableNames.set(table.name, name(table.name));

	const tables = new Map<string, TableIR>();
	const authoredTables = new Map<string, TableIR>();
	for (const [tableKey, table] of input.model.tables) {
		const physicalTable = tableNames.get(table.name)!;
		authoredTables.set(physicalTable, table);
		const tableSchema = input.schema;
		entries.push(entry('table', tableSchema, table.name, physicalTable));
		claims.add(
			'pg_class',
			tableSchema,
			undefined,
			physicalTable,
			`table ${table.name}`,
		);
		claims.add(
			'pg_type',
			tableSchema,
			undefined,
			physicalTable,
			`table row type ${table.name}`,
		);
		if (physical)
			claims.add(
				'pg_type',
				tableSchema,
				undefined,
				derived(`_${physicalTable}`),
				`table array type ${table.name}`,
			);

		const columnNames = new Map<string, string>();
		for (const column of table.columns)
			columnNames.set(column.name, name(column.name));
		const columns = table.columns.map((declared) => {
			const column = withoutSerialWord(declared, tableSchema);
			const physicalColumn = columnNames.get(column.name)!;
			let uniqueConstraintName: string | undefined;
			entries.push(
				entry('column', tableSchema, table.name, column.name, physicalColumn),
			);
			claims.add(
				'column',
				tableSchema,
				physicalTable,
				physicalColumn,
				`column ${table.name}.${column.name}`,
			);
			if (
				column.unique &&
				(physical || column.uniqueConstraintName !== undefined)
			) {
				const logicalUnique = physical
					? `${table.name}_${column.name}_key`
					: column.uniqueConstraintName!;
				const physicalUnique = physical
					? pgUniqueConstraintName(physicalTable, physicalColumn)
					: column.uniqueConstraintName!;
				uniqueConstraintName = physicalUnique;
				const owner = Object.freeze({
					table: physicalTable,
					column: physicalColumn,
				});
				computedEntries.push(
					entry(
						'constraint',
						tableSchema,
						table.name,
						logicalUnique,
						physicalUnique,
					),
				);
				claims.add(
					'constraint',
					tableSchema,
					physicalTable,
					physicalUnique,
					`column-UNIQUE ${table.name}.${column.name}`,
					undefined,
					owner,
				);
				claims.add(
					'pg_class',
					tableSchema,
					undefined,
					physicalUnique,
					`column-UNIQUE backing index ${table.name}.${column.name}`,
					undefined,
					owner,
				);
			}
			if (physical && (column.autoIncrement || column.identity)) {
				const logicalSequence = `${table.name}_${column.name}_seq`;
				const physicalSequence = makeObjectName(
					physicalTable,
					physicalColumn,
					'seq',
				);
				entries.push({
					...entry('sequence', tableSchema, logicalSequence, physicalSequence),
					sequenceProvenance: 'generated',
				});
				generatedSequences.set(
					physicalSequence,
					`generated sequence ${table.name}.${column.name}`,
				);
			}
			return physicalizeColumn(
				column,
				physicalColumn,
				uniqueConstraintName,
				name,
			);
		});

		const primaryKey = mapColumnList(table.primaryKey, columnNames, name);
		if (
			primaryKey !== undefined &&
			(physical || table.primaryKeyName !== undefined)
		) {
			// A declared name is the database's as written, a fact and not a prediction.
			const declaredPk = table.primaryKeyName;
			if (physical && declaredPk !== undefined) {
				assertPgKeyConstraintName('PRIMARY KEY', table.name, declaredPk);
				keepCatalogueName(physicalTable, declaredPk);
				catalogueIndexNames.add(indexAddress(tableSchema, declaredPk));
			}
			const logicalPk = declaredPk ?? `pk_${table.name}`;
			const physicalPk = declaredPk ?? pgPrimaryKeyName(physicalTable);
			// A physical model does not say which names were declared.
			const isDeclared = physical && declaredPk !== undefined;
			const owner = isDeclared
				? undefined
				: Object.freeze({ table: physicalTable });
			(isDeclared ? entries : computedEntries).push(
				entry('constraint', tableSchema, table.name, logicalPk, physicalPk),
			);
			claims.add(
				'constraint',
				tableSchema,
				physicalTable,
				physicalPk,
				`primary key ${table.name}`,
				undefined,
				owner,
			);
			claims.add(
				'pg_class',
				tableSchema,
				undefined,
				physicalPk,
				`primary-key index ${table.name}`,
				undefined,
				owner,
			);
		}

		const catalogueNames = physical
			? availableCatalogueForeignKeyNames(
					table,
					physicalTable,
					(constraint) =>
						claims.has('constraint', tableSchema, physicalTable, constraint),
					name,
				)
			: undefined;
		const foreignKeys = table.foreignKeys.map((foreignKey) => {
			const problem = foreignKeyAttributeProblem(foreignKey);
			if (problem !== undefined)
				throw new Error(
					describeForeignKeyProblem(table.name, foreignKey, problem),
				);
			const nameMetadata = readForeignKeyName(foreignKey);
			const explicit =
				physical &&
				(nameMetadata?.source === 'declaration' ||
					catalogueNames?.has(foreignKey))
					? nameMetadata
					: undefined;
			if (explicit !== undefined) {
				quoteCatalogIdentifier(explicit.name);
				keepCatalogueName(physicalTable, explicit.name);
			}
			const columnsForFk = foreignKey.columns.map(
				(column) => columnNames.get(column) ?? name(column),
			);
			const logicalFk = physical
				? (explicit?.name ?? `fk_${table.name}_${foreignKey.columns.join('_')}`)
				: foreignKey.name;
			const physicalFk = physical
				? (explicit?.name ?? pgForeignKeyName(physicalTable, columnsForFk))
				: foreignKey.name;
			if (physicalFk !== undefined) {
				entries.push(
					entry('constraint', tableSchema, table.name, logicalFk!, physicalFk),
				);
				claims.add(
					'constraint',
					tableSchema,
					physicalTable,
					physicalFk,
					foreignKeyClaim(table.name, foreignKey),
				);
			}
			const copiedForeignKey = Object.freeze({
				...cloneRecord(foreignKey),
				columns: Object.freeze(columnsForFk),
				references: Object.freeze({
					...cloneRecord(foreignKey.references),
					// A target with its schema is outside the model: its names are the database's.
					...(foreignKey.references.schema === undefined
						? {
								table:
									tableNames.get(foreignKey.references.table) ??
									name(foreignKey.references.table),
								columns: Object.freeze(foreignKey.references.columns.map(name)),
							}
						: {}),
				}),
				...(foreignKey.onDeleteColumns === undefined
					? {}
					: {
							onDeleteColumns: Object.freeze(
								foreignKey.onDeleteColumns.map(
									(column) => columnNames.get(column) ?? name(column),
								),
							),
						}),
				...(physicalFk === undefined ? {} : { name: physicalFk }),
			});
			return recordForeignKeyName(
				copiedForeignKey,
				explicit ??
					(nameMetadata?.source === 'catalog' ? nameMetadata : undefined),
			);
		});

		const indexes = table.indexes.map((index) => {
			const physicalColumns = index.columns.map(
				(column) => columnNames.get(column) ?? name(column),
			);
			const logicalIndex =
				index.name ?? `idx_${table.name}_${index.columns.join('_')}`;
			const named = index.name === undefined ? undefined : name(index.name);
			const physicalIndex = physical
				? pgIndexName(physicalTable, physicalColumns, named)
				: named;
			if (physicalIndex !== undefined) {
				entries.push(
					entry('index', tableSchema, table.name, logicalIndex, physicalIndex),
				);
			}
			claims.add(
				'pg_class',
				tableSchema,
				undefined,
				physicalIndex ?? pgIndexName(physicalTable, physicalColumns, undefined),
				`declared index ${table.name}.${logicalIndex}`,
			);
			return physicalizeIndex(
				index,
				physicalColumns,
				physicalIndex,
				columnNames,
				name,
			);
		});

		const checkConstraints = table.checkConstraints?.map((check) => {
			const physicalCheck = name(check.name);
			entries.push(
				entry('constraint', tableSchema, table.name, check.name, physicalCheck),
			);
			claims.add(
				'constraint',
				tableSchema,
				physicalTable,
				physicalCheck,
				`CHECK ${table.name}.${check.name}`,
			);
			return Object.freeze({ ...cloneRecord(check), name: physicalCheck });
		});
		// The name is the database's as written.
		const uniqueConstraints = table.uniqueConstraints?.map((constraint) => {
			assertPgKeyConstraintName('UNIQUE', table.name, constraint.name);
			keepCatalogueName(physicalTable, constraint.name);
			claims.add(
				'constraint',
				tableSchema,
				physicalTable,
				constraint.name,
				`UNIQUE constraint ${table.name}.${constraint.name}`,
				`Remove the declaration of UNIQUE constraint "${constraint.name}", or rename it in the database and in the schema`,
			);
			entries.push(
				entry(
					'constraint',
					tableSchema,
					table.name,
					constraint.name,
					constraint.name,
				),
			);
			const physicalColumns = (names: readonly string[]) =>
				Object.freeze(
					names.map((column) => columnNames.get(column) ?? name(column)),
				);
			return Object.freeze({
				...constraint,
				columns: physicalColumns(constraint.columns),
				...(constraint.include === undefined
					? {}
					: { include: physicalColumns(constraint.include) }),
			});
		});
		// Its names and its SQL are the database's as written.
		const rowSecurity = checkedRowSecurity(table);

		const partition = table.partition
			? Object.freeze({
					...cloneRecord(table.partition),
					columns: Object.freeze(
						table.partition.columns.map(
							(column) => columnNames.get(column) ?? name(column),
						),
					),
				})
			: undefined;
		const readdress = table.readdress
			? Object.freeze({
					from: Object.freeze({
						...cloneRecord(table.readdress.from),
						name: name(table.readdress.from.name),
					}),
					to: Object.freeze({
						...cloneRecord(table.readdress.to),
						name: name(table.readdress.to.name),
					}),
				})
			: undefined;
		const pseudoColumns = table.pseudoColumns?.map((pseudoColumn) =>
			Object.freeze({
				...cloneRecord(pseudoColumn),
				table: physicalTable,
				foreignKeyColumn:
					columnNames.get(pseudoColumn.foreignKeyColumn) ??
					name(pseudoColumn.foreignKeyColumn),
				targetColumn:
					columnNames.get(pseudoColumn.targetColumn) ??
					name(pseudoColumn.targetColumn),
			}),
		);
		const copiedTable: PgTableIR = {
			...cloneRecord(table),
			name: physicalTable,
			columns: Object.freeze(columns),
			foreignKeys: Object.freeze(foreignKeys),
			indexes: Object.freeze(indexes),
			...(primaryKey === undefined ? {} : { primaryKey }),
			...(primaryKey === undefined ||
			(!physical && table.primaryKeyName === undefined)
				? {}
				: {
						primaryKeyName:
							table.primaryKeyName ?? pgPrimaryKeyName(physicalTable),
					}),
			...(checkConstraints === undefined
				? {}
				: { checkConstraints: Object.freeze(checkConstraints) }),
			...(uniqueConstraints === undefined
				? {}
				: { uniqueConstraints: Object.freeze(uniqueConstraints) }),
			...(rowSecurity === undefined ? {} : { rowSecurity }),
			...(partition === undefined ? {} : { partition }),
			...(readdress === undefined ? {} : { readdress }),
			...(pseudoColumns === undefined
				? {}
				: { pseudoColumns: Object.freeze(pseudoColumns) }),
		};
		tables.set(physical ? physicalTable : tableKey, Object.freeze(copiedTable));
	}

	const enums = new Map<string, EnumIR>();
	for (const [key, value] of input.model.enums ?? []) {
		const enumSchema = physical ? input.schema : (value.schema ?? input.schema);
		const copied = Object.freeze(cloneRecord(value));
		enums.set(key, copied);
		entries.push(entry('enum', enumSchema, value.name, value.name));
		claims.add(
			'pg_type',
			enumSchema,
			undefined,
			value.name,
			`enum ${value.name}`,
		);
		if (physical)
			claims.add(
				'pg_type',
				enumSchema,
				undefined,
				derived(`_${value.name}`),
				`enum array type ${value.name}`,
			);
	}
	const sequenceNaming: NamingPlugin = {
		toDatabase: (value) => truncateIdentifier(naming.toDatabase(value)),
		toModel: (value) => naming.toModel(value),
	};
	const authoredSequences = physicalizeDeclaredSequences(
		input.model.sequences,
		sequenceNaming,
	);
	const sequences = new Map<string, SequenceIR>();
	for (const [key, sequence] of input.model.sequences ?? []) {
		if (key !== sequence.name)
			throw new SequenceNameMapKeyMismatchError(key, sequence.name);
		const sequenceSchema = physical
			? input.schema
			: (sequence.schema ?? input.schema);
		const physicalSequence = name(sequence.name);
		const physicalSequenceDefinition = authoredSequences.get(physicalSequence);
		if (physicalSequenceDefinition === undefined)
			throw new Error(`physical sequence ${sequence.name} was not resolved`);
		const copied = Object.freeze({
			...cloneRecord(physicalSequenceDefinition),
		});
		sequences.set(physicalSequence, copied);
		entries.push({
			...entry('sequence', sequenceSchema, sequence.name, physicalSequence),
			sequenceProvenance: 'declared',
		});
		claims.add(
			'pg_class',
			sequenceSchema,
			undefined,
			physicalSequence,
			`standalone sequence ${sequence.name}`,
		);
	}

	// PostgreSQL takes another name when this one is used, so it is only kept
	// from the names that dbsp computes.
	for (const [sequence, origin] of generatedSequences)
		if (!claims.has('pg_class', input.schema, undefined, sequence))
			claims.add('pg_class', input.schema, undefined, sequence, origin);

	const indexInputTables = readOnlyMap(new Map(tables));
	const observed = observedPgIndexes(input.model);
	const automaticIndexes =
		observed === undefined
			? allocatePgAutomaticIndexes({
					enabled: fkAutoIndex,
					desired: tables,
					authored: authoredTables,
					occupied: new Set(
						claims.values
							.filter(
								(claim) =>
									claim.namespace === 'pg_class' &&
									claim.schema === input.schema,
							)
							.map((claim) => claim.physicalName),
					),
				})
			: [];
	applyPgAutomaticIndexProjection(tables, automaticIndexes);
	for (const item of automaticIndexes) {
		const authored = authoredTables.get(item.table)!;
		entries.push(
			entry(
				'index',
				input.schema,
				authored.name,
				item.logicalName,
				item.index.name,
			),
		);
		claims.add(
			'pg_class',
			input.schema,
			undefined,
			item.index.name,
			`automatic foreign-key index ${authored.name}.${item.column}`,
		);
	}

	// A logical model is dbsp's emitted vocabulary, so reject a claimed name
	// (schema or object) its renderers cannot represent before returning it.
	// Other identifiers the renderers read (referenced schemas, roles,
	// collations, opclasses, methods, storage keys) are validated when SQL is
	// rendered, before any statement runs.  Physical input is an
	// introspected PostgreSQL catalogue: building its model does not narrow
	// the quoted identifiers PostgreSQL accepted, so comparison can read any
	// catalogue.  Rendering SQL from such a model still applies the renderers'
	// identifier rule.
	if (physical) {
		validateIdentifier(input.schema, 'schema');
		for (const claim of claims.values) {
			if (
				claim.namespace === 'constraint'
					? claim.table !== undefined &&
						catalogueConstraintNames.get(claim.table)?.has(claim.physicalName)
					: claim.namespace === 'pg_class' &&
						catalogueIndexNames.has(
							indexAddress(claim.schema, claim.physicalName),
						)
			)
				continue;
			validateIdentifier(claim.physicalName, 'alias');
		}
	}
	const copiedModel = createModel(
		input.model,
		tables,
		enums,
		sequences,
		physical ? name : (value) => value,
	);
	// A computed name that another constraint of the table has, as written or in the database, could lead
	// to that one. The names of another table cannot: PostgreSQL looks in the target table only.
	const disputedNames = new Set(
		claims.computedCollisions.flatMap(({ collision }) =>
			collision.namespace === 'constraint'
				? [`${collision.table}\0${collision.physicalName}`]
				: [],
		),
	);
	const declaredNames = new Set(
		entries.flatMap(({ logical }) =>
			logical.kind === 'constraint'
				? [`${logical.table}\0${logical.name}`]
				: [],
		),
	);
	const inventory = createPhysicalNameInventory([
		...entries,
		...computedEntries.filter(
			({ logical, physical }) =>
				logical.kind !== 'constraint' ||
				(!disputedNames.has(`${tableNames.get(logical.table)}\0${physical}`) &&
					!declaredNames.has(`${logical.table}\0${logical.name}`)),
		),
	]);
	const physicalModel: PgPhysicalModel = Object.freeze({
		mode: input.mode,
		schema: input.schema,
		fkAutoIndex,
		automaticIndexes: Object.freeze(automaticIndexes),
		[physicalIndexInputs]: indexInputTables,
		model: copiedModel,
		inventory,
		claims: Object.freeze(claims.values),
		computedNameCollisions: Object.freeze(claims.computedCollisions),
	});
	physicalModelOrigins.set(indexInputTables, physicalModel);
	return physicalModel;
}

const tableFields = {
	name: 'map',
	readdress: 'map',
	adopt: 'preserve',
	replace: 'preserve',
	logicalIdentity: 'preserve',
	columns: 'map',
	primaryKey: 'map',
	primaryKeyName: 'map',
	foreignKeys: 'map',
	indexes: 'map',
	checkConstraints: 'map',
	uniqueConstraints: 'map',
	pseudoColumns: 'map',
	comment: 'preserve',
	partition: 'map',
	catalog: 'preserve',
	rowSecurity: 'preserve',
} satisfies Record<keyof PgTableIR, 'map' | 'preserve'>;
const columnFields = {
	name: 'map',
	logicalIdentity: 'preserve',
	type: 'preserve',
	js: 'preserve',
	nullable: 'preserve',
	default: 'preserve',
	originalDbType: 'preserve',
	originalDbTypeKind: 'omit',
	originalCompositeColumnSchema: 'omit',
	originalPgCatalogTypeName: 'omit',
	originalDbTypeSchema: 'preserve',
	originalDbTypeSchemaScope: 'preserve',
	unique: 'preserve',
	uniqueConstraintName: 'preserve',
	autoIncrement: 'preserve',
	collation: 'preserve',
	comment: 'preserve',
	identity: 'preserve',
} satisfies Record<keyof ColumnIR, 'map' | 'preserve' | 'omit'>;
const indexFields = {
	name: 'map',
	columns: 'map',
	unique: 'preserve',
	valid: 'preserve',
	ready: 'preserve',
	nullsNotDistinct: 'preserve',
	method: 'preserve',
	where: 'preserve',
	expressions: 'preserve',
	include: 'map',
	opclass: 'map',
	with: 'preserve',
} satisfies Record<keyof IndexIR, 'map' | 'preserve'>;
const foreignKeyFields = {
	name: 'map',
	autoIndexName: 'map',
	columns: 'map',
	references: 'map',
	onDelete: 'preserve',
	match: 'preserve',
	onDeleteColumns: 'map',
	onUpdate: 'preserve',
	deferrable: 'preserve',
	deferred: 'preserve',
	notEnforced: 'preserve',
	notValid: 'preserve',
	period: 'preserve',
} satisfies Record<keyof ForeignKeyIR, 'map' | 'preserve'>;
const checkConstraintFields = {
	name: 'map',
	expression: 'preserve',
	notValid: 'preserve',
	requiresEnumLabels: 'preserve',
} satisfies Record<keyof CheckConstraintIR, 'map' | 'preserve'>;
const policyFields = {
	name: 'preserve',
	command: 'preserve',
	roles: 'preserve',
	permissive: 'preserve',
	using: 'preserve',
	withCheck: 'preserve',
	boundTo: 'preserve',
} satisfies Record<keyof PgPolicy, 'preserve'>;
const sequenceFields = {
	name: 'map',
	adopt: 'preserve',
	startWith: 'preserve',
	incrementBy: 'preserve',
	minValue: 'preserve',
	maxValue: 'preserve',
	cycle: 'preserve',
	schema: 'preserve',
} satisfies Record<keyof SequenceIR, 'map' | 'preserve'>;
void [
	tableFields,
	columnFields,
	indexFields,
	foreignKeyFields,
	checkConstraintFields,
	policyFields,
	sequenceFields,
];

function assertInput(input: PgPhysicalModelInput): void {
	if (typeof input.schema !== 'string' || input.schema.length === 0)
		throw new PgPhysicalModelInputError('schema');
	if (
		(input.mode === 'physical' && ('naming' in input || 'dbCasing' in input)) ||
		(input.mode === 'logical' && 'naming' in input && 'dbCasing' in input)
	)
		throw new PgPhysicalModelInputError('mode-options');
}

function physicalizeColumn(
	column: ColumnIR,
	name: string,
	uniqueConstraintName: string | undefined,
	map: (value: string) => string,
): ColumnIR {
	const sequence = sequenceOfDefault(column.default);
	return Object.freeze({
		...cloneRecord(column),
		name,
		...(sequence !== undefined && {
			default: Object.freeze({ sequence: map(sequence) }),
		}),
		...(uniqueConstraintName === undefined ? {} : { uniqueConstraintName }),
	});
}

function physicalizeIndex(
	index: IndexIR,
	columns: readonly string[],
	name: string | undefined,
	columnNames: ReadonlyMap<string, string>,
	map: (value: string) => string,
): IndexIR {
	const opclass = index.opclass
		? Object.freeze(
				Object.fromEntries(
					Object.entries(index.opclass).map(([key, value]) => [
						columnNames.get(key) ?? map(key),
						value,
					]),
				),
			)
		: undefined;
	return Object.freeze({
		...cloneRecord(index),
		...(name === undefined ? {} : { name }),
		columns: Object.freeze([...columns]),
		...(index.include === undefined
			? {}
			: {
					include: Object.freeze(
						index.include.map(
							(column) => columnNames.get(column) ?? map(column),
						),
					),
				}),
		...(opclass === undefined ? {} : { opclass }),
	});
}

/** Possible PostgreSQL spellings of a historical, explicitly named declaration. */
export function recordedIndexSpellings(
	tableName: string,
	table: string,
	index: IndexIR,
	includeUnnamed = false,
): readonly (IndexIR & { readonly name: string })[] {
	const indexName = index.name;
	if (indexName === '' || (indexName === undefined && !includeUnnamed))
		return [];
	const results: (IndexIR & { readonly name: string })[] = [];
	for (const casing of ['preserve', 'snake_case', 'camelCase'] as const) {
		const naming = getNamingPluginForDbCasing(casing);
		const map = (value: string) => truncateIdentifier(naming.toDatabase(value));
		if (map(tableName) !== table) continue;
		const columns = index.columns.map(map);
		const name = pgIndexName(
			table,
			columns,
			indexName === undefined ? undefined : map(indexName),
		);
		results.push({
			...physicalizeIndex(index, columns, name, new Map(), map),
			name,
		});
	}
	return results;
}

function physicalizeBinding(
	{ schema, uses }: SchemaBinding,
	map: (value: string) => string,
): SchemaBinding {
	return Object.freeze({
		schema,
		uses: Object.freeze(
			uses.map((use) =>
				Object.freeze({
					...cloneRecord(use),
					table: map(use.table),
					...('default' in use && { default: map(use.default) }),
					...('type' in use && { type: map(use.type) }),
					...('check' in use && { check: map(use.check) }),
					...('index' in use && { index: map(use.index) }),
				}),
			),
		),
	});
}

function mapColumnList(
	primaryKey: TableIR['primaryKey'],
	columns: ReadonlyMap<string, string>,
	map: (value: string) => string,
): TableIR['primaryKey'] {
	if (primaryKey === undefined) return undefined;
	if (typeof primaryKey === 'string')
		return columns.get(primaryKey) ?? map(primaryKey);
	return Object.freeze(
		primaryKey.map((column) => columns.get(column) ?? map(column)),
	);
}

function createModel(
	model: ModelIR,
	tables: ReadonlyMap<string, TableIR>,
	enums: ReadonlyMap<string, EnumIR>,
	sequences: ReadonlyMap<string, SequenceIR>,
	map: (value: string) => string,
): PgModelIR {
	const relations = new Map<string, RelationIR>();
	for (const [key, relation] of model.relations ?? []) {
		void key;
		const copiedRelation = Object.freeze({
			...cloneRecord(relation),
			source: map(relation.source),
			target: map(relation.target),
			...(relation.through === undefined
				? {}
				: { through: map(relation.through) }),
			...(relation.foreignKey === undefined
				? {}
				: { foreignKey: mapNameList(relation.foreignKey, map) }),
			...(relation.otherKey === undefined
				? {}
				: { otherKey: mapNameList(relation.otherKey, map) }),
			...(relation.throughSourceKey === undefined
				? {}
				: { throughSourceKey: mapNameList(relation.throughSourceKey, map) }),
			...(relation.throughTargetKey === undefined
				? {}
				: { throughTargetKey: mapNameList(relation.throughTargetKey, map) }),
			...(relation.sourceKey === undefined
				? {}
				: { sourceKey: mapNameList(relation.sourceKey, map) }),
			...(relation.targetKey === undefined
				? {}
				: { targetKey: mapNameList(relation.targetKey, map) }),
		});
		relations.set(
			`${copiedRelation.source}.${copiedRelation.name}`,
			copiedRelation,
		);
	}
	const readonlyTables = readOnlyMap(tables);
	const readonlyRelations = readOnlyMap(relations);
	// Match introspection and keep an implicit-only declaration unmanaged.
	const extensions =
		model.extensions &&
		copyDeclaredExtensions(model.extensions).filter(
			({ name }) => name !== 'plpgsql',
		);
	const indexInventory = observedPgIndexes(model);
	const constraints = physicalizeObservedPgConstraints(model, map);
	const defaultFacts = defaultFactsOf(model);
	const copied: PgModelIR & {
		defaultFacts?: ColumnDefaultFacts;
		[pgIndexInventory]?: typeof indexInventory;
		[pgObservedConstraints]?: typeof constraints;
	} = {
		tables: readonlyTables,
		relations: readonlyRelations,
		...(indexInventory === undefined
			? {}
			: { [pgIndexInventory]: indexInventory }),
		...(constraints === undefined
			? {}
			: { [pgObservedConstraints]: constraints }),
		...(defaultFacts === undefined
			? {}
			: {
					defaultFacts: readOnlyMap(
						new Map(
							[...defaultFacts].map(([table, facts]) => [
								map(table),
								readOnlyMap(
									new Map([...facts].map(([key, fact]) => [map(key), fact])),
								),
							]),
						),
					),
				}),
		...(model.boundTo === undefined
			? {}
			: { boundTo: physicalizeBinding(model.boundTo, map) }),
		...(extensions === undefined ||
		(extensions.length === 0 && model.extensions?.length !== 0)
			? {}
			: { extensions: Object.freeze(extensions) }),
		...(model.enums === undefined ? {} : { enums: readOnlyMap(enums) }),
		...(model.sequences === undefined
			? {}
			: { sequences: readOnlyMap(sequences) }),
		...(model.externalTables === undefined
			? {}
			: {
					externalTables: readOnlySet(
						new Set([...model.externalTables].map(map)),
					),
				}),
		getTable(name: string) {
			return readonlyTables.get(name);
		},
		getRelation(qualifiedName: string) {
			return readonlyRelations.get(qualifiedName);
		},
		getRelationsFrom(source: string) {
			return Object.freeze(
				[...relations.values()].filter(
					(relation) => relation.source === source,
				),
			);
		},
		getRelationsTo(target: string) {
			return Object.freeze(
				[...relations.values()].filter(
					(relation) => relation.target === target,
				),
			);
		},
		isAmbiguous(source: string, target: string) {
			const options = [...relations.values()]
				.filter(
					(relation) =>
						relation.source === source && relation.target === target,
				)
				.map((relation) => relation.name);
			return Object.freeze({
				ambiguous: options.length > 1,
				options: Object.freeze(options),
			});
		},
	};
	return Object.freeze(copied);
}

/** Expose only known collection reads; the mutable backing has no public receiver. */
function readOnlyMap<K, V>(source: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
	const values = new Map(source);
	let facade: ReadonlyMap<K, V>;
	facade = Object.freeze({
		get size() {
			return values.size;
		},
		get: (key: K) => values.get(key),
		has: (key: K) => values.has(key),
		keys: () => values.keys(),
		values: () => values.values(),
		entries: () => values.entries(),
		[Symbol.iterator]: () => values[Symbol.iterator](),
		forEach(
			callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
			thisArg?: unknown,
		) {
			values.forEach((value, key) => {
				callback.call(thisArg, value, key, facade);
			});
		},
	});
	return facade;
}

function readOnlySet<T>(source: ReadonlySet<T>): ReadonlySet<T> {
	const values = new Set(source);
	const setReadMethods = [
		'union',
		'intersection',
		'difference',
		'symmetricDifference',
		'isSubsetOf',
		'isSupersetOf',
		'isDisjointFrom',
	] as const;
	let facade: ReadonlySet<T>;
	facade = Object.freeze({
		get size() {
			return values.size;
		},
		has: (value: T) => values.has(value),
		keys: () => values.keys(),
		values: () => values.values(),
		entries: () => values.entries(),
		[Symbol.iterator]: () => values[Symbol.iterator](),
		...Object.fromEntries(
			setReadMethods.flatMap((name) => {
				const read = Reflect.get(values, name);
				return typeof read === 'function'
					? [[name, (...args: unknown[]) => Reflect.apply(read, values, args)]]
					: [];
			}),
		),
		forEach(
			callback: (value: T, key: T, set: ReadonlySet<T>) => void,
			thisArg?: unknown,
		) {
			values.forEach((value, key) => {
				callback.call(thisArg, value, key, facade);
			});
		},
	}) as ReadonlySet<T>;
	return facade;
}

function mapNameList(
	value: string | readonly string[],
	map: (value: string) => string,
): string | readonly string[] {
	return typeof value === 'string' ? map(value) : Object.freeze(value.map(map));
}

function entry(
	kind: 'table' | 'enum' | 'sequence',
	schema: string,
	name: string,
	physical: string,
): PhysicalNameEntry;
function entry(
	kind: 'column' | 'index' | 'constraint',
	schema: string,
	table: string,
	name: string,
	physical: string,
): PhysicalNameEntry;
function entry(
	kind: PhysicalNameEntry['logical']['kind'],
	schema: string,
	a: string,
	b: string,
	c?: string,
): PhysicalNameEntry {
	return c === undefined
		? {
				logical: {
					kind: kind as 'table' | 'enum' | 'sequence',
					schema,
					name: a,
				},
				physical: b,
			}
		: {
				logical: {
					kind: kind as 'column' | 'index' | 'constraint',
					schema,
					table: a,
					name: b,
				},
				physical: c,
			};
}

function claimKey(
	namespace: PgPhysicalNamespace,
	schema: string,
	table: string | undefined,
	physicalName: string,
): string {
	return `${namespace}\u0000${schema}\u0000${table ?? ''}\u0000${physicalName}`;
}

class ClaimCollector {
	readonly values: PgPhysicalNameClaim[] = [];
	readonly computedCollisions: PgComputedNameCollision[] = [];
	#seen = new Map<
		string,
		{
			readonly claim: PgPhysicalNameClaim;
			readonly owner?: PgComputedNameOwner;
		}
	>();
	has(
		namespace: PgPhysicalNamespace,
		schema: string,
		table: string | undefined,
		physicalName: string,
	): boolean {
		return this.#seen.has(claimKey(namespace, schema, table, physicalName));
	}
	/** With an owner the name is computed: a collision matters only when a change creates the owner. */
	add(
		namespace: PgPhysicalNamespace,
		schema: string,
		table: string | undefined,
		physicalName: string,
		logicalOrigin: string,
		remedy?: string,
		owner?: PgComputedNameOwner,
	): void {
		const claim = Object.freeze({
			namespace,
			schema,
			...(table === undefined ? {} : { table }),
			physicalName,
			logicalOrigin,
		});
		const added = { claim, ...(owner === undefined ? {} : { owner }) };
		const key = claimKey(namespace, schema, table, physicalName);
		const first = this.#seen.get(key);
		if (first === undefined) {
			this.#seen.set(key, added);
			this.values.push(claim);
			return;
		}
		const collision = Object.freeze({
			namespace,
			schema,
			...(table === undefined ? {} : { table }),
			physicalName,
			first: first.claim,
			second: claim,
		});
		const owners = [first.owner, owner].filter((item) => item !== undefined);
		if (owners.length === 0)
			throw new PgPhysicalNameCollisionError(collision, remedy);
		this.values.push(claim);
		this.computedCollisions.push(
			Object.freeze({
				collision,
				...(remedy === undefined ? {} : { remedy }),
				owners: Object.freeze(owners),
			}),
		);
		// A later claim of a declared object is compared with this one.
		if (owner === undefined) this.#seen.set(key, added);
	}
}

/** PostgreSQL's NAMEDATALEN-1 byte truncation, without splitting UTF-8 code points. */
function truncateIdentifier(value: string): string {
	return utf8ByteLength(value) <= 63 ? value : truncateBytes(value, 63);
}

function utf8ByteLength(value: string): number {
	return typeof Buffer === 'undefined'
		? new TextEncoder().encode(value).byteLength
		: Buffer.byteLength(value, 'utf8');
}

/** Faithful port of PostgreSQL makeObjectName's two-name-part shortening rule. */
export function makeObjectName(
	name1: string,
	name2: string,
	label: string,
): string {
	let first = name1;
	let second = name2;
	while (utf8ByteLength(`${first}_${second}_${label}`) > 63) {
		const firstBytes = utf8ByteLength(first);
		const secondBytes = utf8ByteLength(second);
		if (firstBytes >= secondBytes) first = truncateBytes(first, firstBytes - 1);
		else second = truncateBytes(second, secondBytes - 1);
	}
	return `${first}_${second}_${label}`;
}

function truncateBytes(value: string, maximum: number): string {
	let bytes = 0;
	let result = '';
	for (const character of value) {
		const size = utf8ByteLength(character);
		if (bytes + size > maximum) break;
		result += character;
		bytes += size;
	}
	return result;
}

function cloneRecord<T extends object>(value: T): T {
	return clone(value) as T;
}
function clone(value: unknown): unknown {
	if (Array.isArray(value)) return Object.freeze(value.map(clone));
	if (value instanceof Map)
		return new Map([...value].map(([key, item]) => [clone(key), clone(item)]));
	if (value instanceof Set) return new Set([...value].map(clone));
	if (value !== null && typeof value === 'object')
		return Object.freeze(
			Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, clone(item)]),
			),
		);
	return value;
}
