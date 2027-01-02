import type { DatabaseSync } from 'node:sqlite';
import type {
	CheckConstraintIR,
	ColumnIR,
	ForeignKeyIR,
	IndexIR,
	ModelIR,
	TableIR,
	UniqueConstraintIR,
} from '@dbsp/types';
import { prepareSqliteMetadata } from '../metadata-statement.js';
import { classifySqliteColumn } from '../values/column-type.js';
import { bindSqliteEnum } from '../values/enum.js';
import { compareSqliteCatalogue, type SqliteSchemaDiff } from './compare.js';
import { addColumnDefinition, type schemaStatements } from './ddl.js';
import {
	hasUniqueKey,
	introspect,
	primaryColumns,
	type SqliteIntrospectedModel,
} from './introspect.js';
import {
	type SqliteMigrateDdlStep,
	type SqliteMigrateOptions,
	SqliteMigrateRefusalError,
	type SqliteMigrationLoss,
} from './migration-types.js';
import {
	executeTableRebuild,
	prepareTableRebuild,
	type TableRebuild,
} from './rebuild.js';
import {
	proveTableDependencies,
	verifyTableProofs,
} from './rebuild-dependencies.js';
import {
	qualifiedTriggerOwner,
	quoteIdentifier,
	quoteText,
	readTableSql,
	sqliteName,
	sqlMentionsColumn,
	sqlMentionsName,
	sqlUsesIndex,
	tableClause,
	tableColumnDefinitions,
	tableDefinitions,
} from './sql.js';

export const RECEIPT_TABLE = '__dbsp_migration_steps';
const ROWID_NAMES = ['rowid', '_rowid_', 'oid'];

type Change = SqliteSchemaDiff['changes'][number];
export type CatalogObject = {
	readonly scope: 'main' | 'temp';
	readonly type: 'table' | 'index' | 'view' | 'trigger';
	readonly name: string;
	readonly tbl_name: string;
	readonly sql: string | null;
};

interface ColumnRemoval {
	readonly table: string;
	readonly column: string;
	readonly definition: string;
	readonly checks: readonly string[];
	readonly constraints: readonly SqliteMigrationLoss[];
	readonly needsRebuild: boolean;
}

interface NativeStep extends SqliteMigrateDdlStep {
	readonly needsEmptyTable?: true;
	readonly selfRestrictions?: readonly string[];
	readonly rebuild?: TableRebuild;
	readonly proofs?: ReturnType<typeof proveTableDependencies>;
	readonly verifyRetirement?: true;
}

export interface NativePlan {
	readonly ordinary: readonly NativeStep[];
	readonly removals: readonly NativeStep[];
	readonly unmanagedTables: readonly string[];
	readonly plannedNames: ReadonlySet<string>;
	readonly needsRebuild: boolean;
}

export type NativeMigrationOptions = SqliteMigrateOptions & {
	readonly reverseRemovals?: {
		readonly tables: readonly {
			readonly name: string;
			readonly columns: readonly string[];
		}[];
		readonly columns: NonNullable<SqliteMigrateOptions['allowDropColumns']>;
	};
};

function mainAddress(name: string): string {
	return `"main".${quoteIdentifier(name)}`;
}

export function migrationObjects(database: DatabaseSync): CatalogObject[] {
	return prepareSqliteMetadata(
		database,
		`SELECT 'main' AS scope, type, name, tbl_name, sql
		FROM main.sqlite_schema WHERE type IN ('table', 'index', 'view', 'trigger')
		UNION ALL SELECT 'temp' AS scope, type, name, tbl_name, sql
		FROM temp.sqlite_schema WHERE type IN ('view', 'trigger')
		ORDER BY scope, type, name`,
	).all() as unknown as CatalogObject[];
}

function fromNames<T extends { readonly name: string }>(
	values: Iterable<T>,
): Map<string, T> {
	return new Map(
		Array.from(values, (value) => [sqliteName(value.name), value]),
	);
}

function unsupported(table: string, detail: string, object?: string): never {
	throw new SqliteMigrateRefusalError('unsupported-change', detail, {
		table,
		object,
	});
}

function rebuild(table: string, detail: string, object?: string): never {
	throw new SqliteMigrateRefusalError(
		'table-rebuild-required',
		`SQLite table ${quoteIdentifier(table)} needs a rebuild: ${detail}.`,
		{ table, object },
	);
}

function dependent(table: string, object: string, detail: string): never {
	throw new SqliteMigrateRefusalError('unsupported-dependency', detail, {
		table,
		object,
	});
}

function checkExact(expected: string, name: string, table: string): void {
	if (expected !== name)
		unsupported(
			table,
			`Use the exact physical SQLite name ${quoteIdentifier(name)} for removal.`,
			name,
		);
}

function refuseRowidChange(table: string, column: string): void {
	if (ROWID_NAMES.includes(sqliteName(column)))
		unsupported(
			table,
			`SQLite migration cannot add or remove a rowid spelling on existing table ${quoteIdentifier(table)}: ${quoteIdentifier(column)}. Use a new table with a different column name.`,
			column,
		);
}

function tableRemovals(
	options: NativeMigrationOptions,
	wanted: ReadonlyMap<string, TableIR>,
	external: ReadonlySet<string>,
	live: ReadonlyMap<string, CatalogObject>,
	observed: SqliteIntrospectedModel,
): ReadonlySet<string> {
	const result = new Set<string>();
	const implicit = new Map(
		(options.reverseRemovals?.tables ?? []).map(({ name, columns }) => [
			live.get(sqliteName(name))?.name ?? name,
			new Set(columns),
		]),
	);
	for (const name of [...(options.allowDropTables ?? []), ...implicit.keys()]) {
		const key = sqliteName(name);
		if (
			wanted.has(key) ||
			external.has(key) ||
			key === RECEIPT_TABLE ||
			key.startsWith('sqlite_')
		)
			unsupported(
				name,
				`SQLite table ${quoteIdentifier(name)} is reserved or retained by the schema.`,
			);
		const found = live.get(key);
		if (!found) continue;
		checkExact(name, found.name, found.name);
		if (
			!observed.tables.has(found.name) ||
			!found.sql ||
			observed.warnings.some(
				(warning) => warning.table === found.name && !warning.advisory,
			)
		)
			unsupported(
				name,
				`Cannot establish the definition of SQLite table ${quoteIdentifier(name)} for removal.`,
			);
		const authorized = implicit.get(name);
		if (authorized) {
			const extra = [
				...(observed.sqlite.get(found.name)?.columns.keys() ?? []),
			].find((column) => !authorized.has(sqliteName(column)));
			if (extra !== undefined)
				unsupported(
					name,
					`SQLite table ${quoteIdentifier(name)} has column ${quoteIdentifier(extra)} outside the reversed schema. To remove the whole table, name it in allowDropTables.`,
					extra,
				);
		}
		result.add(key);
	}
	return result;
}

function columnRemovals(
	options: NativeMigrationOptions,
	wanted: ReadonlyMap<string, TableIR>,
	live: ReadonlyMap<string, CatalogObject>,
	observed: SqliteIntrospectedModel,
): ColumnRemoval[] {
	const result: ColumnRemoval[] = [];
	const implicit = (options.reverseRemovals?.columns ?? []).map(
		({ table, column }) => {
			const physical = live.get(sqliteName(table))?.name ?? table;
			const facts = observed.sqlite.get(physical);
			const field =
				facts &&
				[...facts.columns.keys()].find(
					(name) => sqliteName(name) === sqliteName(column),
				);
			return { table: physical, column: field ?? column };
		},
	);
	for (const { table, column } of [
		...(options.allowDropColumns ?? []),
		...implicit,
	]) {
		const key = sqliteName(table);
		const columnKey = sqliteName(column);
		const declared = wanted.get(key);
		const found = live.get(key);
		if (!declared)
			unsupported(
				table,
				`Column removal must name a retained declared table. Use allowDropTables to remove an unmanaged table.`,
				column,
			);
		if (declared.columns.some(({ name }) => sqliteName(name) === columnKey))
			unsupported(
				table,
				`SQLite column ${quoteIdentifier(column)} is retained by the schema.`,
				column,
			);
		if (!found) continue;
		checkExact(table, found.name, found.name);
		const facts = observed.sqlite.get(found.name);
		if (!facts?.sql)
			unsupported(
				table,
				'Cannot read the SQLite table columns for removal.',
				column,
			);
		const physical = [...facts.columns.keys()].find(
			(name) => sqliteName(name) === columnKey,
		);
		if (!physical) continue;
		checkExact(column, physical, table);
		refuseRowidChange(table, column);
		const definitions = tableColumnDefinitions(facts.sql);
		const definition = definitions.get(columnKey);
		if (definition === undefined)
			rebuild(table, 'could not read the removed column definition', column);
		const checks = readTableSql(`CREATE TABLE t (${definition})`).checks;
		const retainedChecks = readTableSql(facts.sql).checks;
		for (const removed of checks) {
			const match = retainedChecks.findIndex(
				(check) =>
					check.name === removed.name &&
					check.expression === removed.expression,
			);
			if (match !== -1) retainedChecks.splice(match, 1);
		}
		for (const check of retainedChecks) {
			if (
				sqlMentionsColumn(
					check.expression.slice('CHECK ('.length, -1),
					column,
				) &&
				declared.checkConstraints?.some(
					({ name }) => sqliteName(name) === sqliteName(check.name ?? ''),
				)
			)
				dependent(
					table,
					check.name ?? column,
					`Retained SQLite CHECK ${quoteIdentifier(check.name ?? column)} refers to ${quoteIdentifier(column)}. Change the constraint before removing the column.`,
				);
		}
		for (const check of checks) {
			const expression = check.expression.slice('CHECK ('.length, -1);
			if (
				!sqlMentionsColumn(expression, column) ||
				ROWID_NAMES.some(
					(alias) =>
						alias !== columnKey && sqlMentionsColumn(expression, alias),
				)
			)
				dependent(
					table,
					check.name ?? column,
					`The inline CHECK on SQLite column ${quoteIdentifier(column)} may protect retained data. Preserve it in a separate migration.`,
				);
		}
		for (const [other, otherDefinition] of definitions) {
			if (other === columnKey) continue;
			const retainedChecks = readTableSql(
				`CREATE TABLE t (${otherDefinition})`,
			).checks;
			if (
				retainedChecks.some(({ expression }) =>
					sqlMentionsColumn(expression, column),
				) ||
				checks.some(({ expression }) => sqlMentionsColumn(expression, other))
			)
				dependent(
					table,
					column,
					`SQLite columns ${quoteIdentifier(column)} and ${quoteIdentifier(other)} have a dependency that cannot be preserved by this native removal. Separate the removals or rebuild the table.`,
				);
		}
		const constraints = tableDefinitions(facts.sql).flatMap(
			({ column: owner, definition }): SqliteMigrationLoss[] => {
				if (owner !== undefined) return [];
				const clause = tableClause(definition);
				const depends =
					clause.kind === 'check'
						? sqlMentionsColumn(definition, column)
						: clause.columns.some((field) => sqliteName(field) === columnKey);
				return depends
					? [
							{
								type: 'constraint',
								table,
								name: clause.name ?? clause.kind,
								definition,
							},
						]
					: [];
			},
		);
		const source = observed.tables.get(table);
		const needsRebuild =
			constraints.length > 0 ||
			(source !== undefined &&
				(primaryColumns(source).some(
					(field) => sqliteName(field) === columnKey,
				) ||
					source.columns.some(
						({ name, unique }) =>
							sqliteName(name) === columnKey && unique === true,
					) ||
					source.foreignKeys.some(({ columns }) =>
						columns.some((field) => sqliteName(field) === columnKey),
					)));
		result.push({
			table,
			column,
			definition,
			constraints,
			needsRebuild,
			checks: checks.flatMap(({ name }) =>
				name === undefined ? [] : [sqliteName(name)],
			),
		});
	}
	return result;
}

function causedByRetirement(
	change: Change,
	retired: readonly ColumnRemoval[],
	current: TableIR | undefined,
) {
	const name = (column: string) =>
		retired.some(
			({ column: removed }) => sqliteName(removed) === sqliteName(column),
		);
	switch (change.kind) {
		case 'drop_primary_key':
			return current !== undefined && primaryColumns(current).some(name);
		case 'drop_unique_constraint':
			return (
				(
					change.meta?.uniqueConstraint as UniqueConstraintIR | undefined
				)?.columns.some(name) === true
			);
		case 'drop_foreign_key':
			return (
				(change.meta?.fk as ForeignKeyIR | undefined)?.columns.some(name) ===
				true
			);
		case 'drop_check_constraint': {
			const check = change.meta?.check as CheckConstraintIR | undefined;
			return (
				check !== undefined &&
				retired.some(({ column }) =>
					sqlMentionsColumn(check.expression, column),
				)
			);
		}
		default:
			return false;
	}
}

function verifyTableDependencies(
	objects: readonly CatalogObject[],
	table: string,
	dropping: ReadonlySet<string>,
): void {
	for (const object of objects) {
		if (object.type !== 'view' && object.type !== 'trigger') continue;
		if (
			object.type === 'trigger' &&
			object.scope === 'main' &&
			dropping.has(sqliteName(object.tbl_name))
		)
			continue;
		const owner =
			object.type === 'trigger' && object.sql
				? qualifiedTriggerOwner(object.sql, object.tbl_name)
				: undefined;
		if (
			object.sql === null ||
			triggerOwnsMainTable(object, table) ||
			sqlMentionsName(owner?.suffix ?? object.sql, table)
		)
			dependent(
				table,
				object.name,
				`Cannot prove that SQLite ${object.scope} ${object.type} ${quoteIdentifier(object.name)} survives the change to ${quoteIdentifier(table)}. Move the dependent definition in a separate migration.`,
			);
	}
}

export function triggerOwnsMainTable(
	object: CatalogObject,
	table: string,
): boolean {
	if (
		object.type !== 'trigger' ||
		sqliteName(object.tbl_name) !== sqliteName(table)
	)
		return false;
	if (object.scope === 'main' || object.sql === null) return true;
	const owner = qualifiedTriggerOwner(object.sql, object.tbl_name);
	return owner === undefined || owner.schema === 'main';
}

function verifyIndexDependencies(
	objects: readonly CatalogObject[],
	table: string,
	index: string,
) {
	for (const object of objects) {
		if (object.type !== 'view' && object.type !== 'trigger') continue;
		// Retirement runs after application steps. These triggers can still run
		// after ordinary DDL removes an index.
		if (object.sql === null || sqlUsesIndex(object.sql, index))
			dependent(
				table,
				object.name,
				`SQLite ${object.type} ${quoteIdentifier(object.name)} may require index ${quoteIdentifier(index)}. Change the dependent definition before retiring or replacing the index.`,
			);
	}
}

function orderedTableDrops(
	dropping: ReadonlySet<string>,
	live: ReadonlyMap<string, CatalogObject>,
	observed: SqliteIntrospectedModel,
	wanted: ReadonlyMap<string, TableIR>,
): string[] {
	if (!dropping.size) return [];
	const children = new Map(Array.from(dropping, (key) => [key, 0]));
	const parents = new Map<string, readonly string[]>();
	for (const [source, references] of observed.foreignKeyReferences) {
		const key = sqliteName(source);
		if (!references)
			dependent(
				source,
				source,
				`Cannot read foreign keys of SQLite table ${quoteIdentifier(source)} before removing tables.`,
			);
		// A schema cannot declare a reference to a table that it omits, so a
		// declared table loses this one in its replacement, before the table goes.
		if (wanted.has(key)) continue;
		const targets = [...new Set(references.map(sqliteName))].filter(
			(target) => target !== key && dropping.has(target),
		);
		for (const parent of targets) {
			const name = live.get(parent)?.name ?? parent;
			if (!dropping.has(key))
				dependent(
					name,
					source,
					`Retained SQLite table ${quoteIdentifier(source)} references ${quoteIdentifier(name)}.`,
				);
			children.set(parent, (children.get(parent) ?? 0) + 1);
		}
		parents.set(key, targets);
	}
	const queue = [...children.keys()]
		.filter((key) => children.get(key) === 0)
		.sort();
	for (const child of queue) {
		for (const parent of parents.get(child) ?? []) {
			const count = (children.get(parent) ?? 0) - 1;
			children.set(parent, count);
			if (count === 0) queue.push(parent);
		}
	}
	if (queue.length !== dropping.size) {
		const cycle = [...children]
			.filter(([, count]) => count > 0)
			.map(([key]) => live.get(key)?.name ?? key);
		const first = cycle[0] ?? 'main';
		dependent(
			first,
			first,
			`Cannot drop SQLite tables with a foreign-key removal cycle: ${cycle.map(quoteIdentifier).join(', ')}.`,
		);
	}
	return queue;
}

function verifyColumnReferences(
	database: DatabaseSync,
	observed: SqliteIntrospectedModel,
	removed: ColumnRemoval,
	dropping: ReadonlySet<string>,
): void {
	const key = sqliteName(removed.table);
	const column = sqliteName(removed.column);
	const table = observed.tables.get(removed.table);
	if (!table)
		unsupported(
			removed.table,
			'Cannot verify the SQLite table definition for column removal.',
			removed.column,
		);
	for (const [source, targets] of observed.foreignKeyReferences) {
		if (dropping.has(sqliteName(source))) continue;
		if (targets && !targets.some((target) => sqliteName(target) === key))
			continue;
		if (targets) {
			const keys = prepareSqliteMetadata(
				database,
				`PRAGMA main.foreign_key_list(${quoteText(source)})`,
			).all();
			const keysById = new Map<number, (string | null)[]>();
			for (const fk of keys) {
				if (
					typeof fk.table !== 'string' ||
					sqliteName(fk.table) !== key ||
					typeof fk.id !== 'number' ||
					(fk.to !== null && typeof fk.to !== 'string')
				)
					continue;
				const components = keysById.get(fk.id);
				if (components) components.push(fk.to);
				else keysById.set(fk.id, [fk.to]);
			}
			let referenced = false;
			for (const components of keysById.values()) {
				const implicit = components.every((name) => name === null);
				const parentKey = implicit
					? primaryColumns(table)
					: components.filter((name) => name !== null);
				if (
					parentKey.length !== components.length ||
					!hasUniqueKey(table, parentKey)
				)
					dependent(
						removed.table,
						source,
						`SQLite table ${quoteIdentifier(source)} references an unresolved key on ${quoteIdentifier(removed.table)}${implicit ? ' (implicit primary key)' : ` (${parentKey.map(quoteIdentifier).join(', ')})`}.`,
					);
				referenced ||= parentKey.some((name) => sqliteName(name) === column);
			}
			if (keysById.size > 0 && !referenced) continue;
		}
		dependent(
			removed.table,
			source,
			`Cannot remove ${quoteIdentifier(removed.column)} while retained SQLite table ${quoteIdentifier(source)} references it or has an unread foreign-key inventory.`,
		);
	}
}

function associatedCheck(
	change: Change,
	candidates: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
	const check = change.meta?.check as CheckConstraintIR | undefined;
	return (
		check !== undefined &&
		candidates.get(sqliteName(change.table))?.has(sqliteName(check.name)) ===
			true
	);
}

function trackCheck(
	checks: Map<string, Set<string>>,
	table: string,
	check: string,
) {
	const key = sqliteName(table);
	const names = checks.get(key) ?? new Set<string>();
	names.add(sqliteName(check));
	checks.set(key, names);
}

export function planNativeMigration(
	database: DatabaseSync,
	model: ModelIR,
	ddl: ReturnType<typeof schemaStatements>,
	options: NativeMigrationOptions,
	hasSteps: boolean,
): NativePlan {
	const observed = introspect(database);
	const objects = migrationObjects(database);
	const occupied = fromNames(
		objects.filter(
			(object) => object.scope === 'main' && object.type !== 'trigger',
		),
	);
	const live = fromNames(
		objects.filter(
			(object) => object.scope === 'main' && object.type === 'table',
		),
	);
	const wanted = fromNames(model.tables.values());
	const external = new Set(Array.from(model.externalTables ?? [], sqliteName));
	const dropping = tableRemovals(options, wanted, external, live, observed);
	const dropOrder = orderedTableDrops(dropping, live, observed, wanted);
	const columns = columnRemovals(options, wanted, live, observed);
	const unmanaged = [...live].filter(
		([key]) =>
			!wanted.has(key) && key !== RECEIPT_TABLE && !key.startsWith('sqlite_'),
	);
	const retained = unmanaged
		.filter(([key]) => !dropping.has(key))
		.map(([, object]) => object.name);
	const diff = compareSqliteCatalogue(model, observed, [
		...retained,
		RECEIPT_TABLE,
	]);
	const refusal = diff.refusals[0];
	if (refusal) unsupported(refusal.table, refusal.reason, refusal.object);
	const creating = new Set(
		diff.changes
			.filter(({ kind }) => kind === 'create_table')
			.map(({ table }) => sqliteName(table)),
	);
	const indexDrops: NativeStep[] = [];
	const createTables: NativeStep[] = [];
	const additions: NativeStep[] = [];
	const createIndexes: NativeStep[] = [];
	const early = new Map<string, Change[]>();
	const late = new Map<string, Change[]>();
	const addRebuild = (plans: Map<string, Change[]>, change: Change) => {
		const key = sqliteName(change.table);
		const list = plans.get(key);
		if (list) list.push(change);
		else plans.set(key, [change]);
	};
	const addChecks = new Map<string, Set<string>>();
	const dropChecks = new Map<string, Set<string>>();
	const allowColumns = new Map(
		columns.map((column) => [
			JSON.stringify([sqliteName(column.table), sqliteName(column.column)]),
			column,
		]),
	);
	for (const { table, checks } of columns)
		for (const check of checks) trackCheck(dropChecks, table, check);

	for (const change of diff.changes) {
		const { kind, table, column, meta } = change;
		const key = sqliteName(table);
		if (dropping.has(key)) continue;
		if (kind === 'create_table') {
			const sql = ddl.tables.get(key);
			if (!sql)
				unsupported(
					table,
					'SQLite migration could not resolve the declared table definition.',
				);
			createTables.push({ kind, table, sql });
		} else if (kind === 'create_index' || kind === 'drop_index') {
			const index = meta?.index as IndexIR | undefined;
			if (!index?.name)
				unsupported(
					table,
					'SQLite migration could not resolve the index name.',
				);
			const object = index.name;
			if (kind === 'drop_index') {
				const lost = occupied.get(sqliteName(object));
				if (
					lost?.type !== 'index' ||
					sqliteName(lost.tbl_name) !== key ||
					lost.sql === null
				)
					unsupported(
						table,
						'SQLite migration could not verify the index definition for removal.',
						object,
					);
				verifyIndexDependencies(objects, table, lost.name);
				indexDrops.push({
					kind,
					table,
					object: lost.name,
					sql: `DROP INDEX ${mainAddress(lost.name)};`,
					losses: [
						{ type: 'index', table, name: lost.name, definition: lost.sql },
					],
				});
			} else {
				const sql = ddl.indexes.get(sqliteName(object));
				if (!sql)
					unsupported(
						table,
						'SQLite migration could not resolve the declared index definition.',
						object,
					);
				createIndexes.push({ kind, table, object, sql });
			}
		} else if (kind === 'add_column') {
			if (column === undefined)
				unsupported(
					table,
					'SQLite migration could not resolve the new column name.',
				);
			const declaration = wanted.get(key);
			const field = declaration?.columns.find(
				(item) => sqliteName(item.name) === sqliteName(column),
			);
			if (!declaration || !field)
				unsupported(
					table,
					'SQLite migration could not resolve the declared column.',
					column,
				);
			refuseRowidChange(table, field.name);
			if (
				field.unique ||
				primaryColumns(declaration).some(
					(name) => sqliteName(name) === sqliteName(column),
				)
			) {
				addRebuild(early, change);
				continue;
			}
			const definition = addColumnDefinition(
				table,
				bindSqliteEnum(field, model.enums),
			);
			if (
				observed.sqlite.get(table)?.strict &&
				!['int', 'integer', 'real', 'text', 'blob', 'any'].includes(
					sqliteName(definition.declaration),
				)
			)
				unsupported(
					table,
					`SQLite STRICT table ${quoteIdentifier(table)} cannot represent type ${definition.declaration} for ${quoteIdentifier(field.name)}. Choose a STRICT storage type.`,
					field.name,
				);
			if (definition.needsEmptyTable && !isEmpty(database, table)) {
				addRebuild(early, change);
				continue;
			}
			if (definition.guard) trackCheck(addChecks, table, definition.guard);
			additions.push({
				kind,
				table,
				column: field.name,
				sql: `ALTER TABLE ${mainAddress(table)} ADD COLUMN ${definition.sql};`,
				...(definition.needsEmptyTable && { needsEmptyTable: true }),
			});
		} else if (kind === 'drop_column') {
			if (column === undefined)
				unsupported(
					table,
					'SQLite migration could not resolve the column name for removal.',
				);
			if (!allowColumns.has(JSON.stringify([key, sqliteName(column)])))
				unsupported(
					table,
					`To remove SQLite column ${quoteIdentifier(column)}, name it in allowDropColumns. To keep it, declare it in the target schema.`,
					column,
				);
			const removed = allowColumns.get(
				JSON.stringify([key, sqliteName(column)]),
			);
			if (removed?.needsRebuild) addRebuild(late, change);
		}
	}
	for (const change of diff.changes) {
		const { kind, table, column, details } = change;
		const key = sqliteName(table);
		if (
			creating.has(key) ||
			dropping.has(key) ||
			kind === 'create_index' ||
			kind === 'drop_index' ||
			kind === 'add_column' ||
			kind === 'drop_column'
		)
			continue;
		if (
			(kind === 'add_check_constraint' && associatedCheck(change, addChecks)) ||
			(kind === 'drop_check_constraint' && associatedCheck(change, dropChecks))
		)
			continue;
		const check = change.meta?.check as CheckConstraintIR | undefined;
		const canRebuild = [
			'alter_column_type',
			'alter_column_nullable',
			'alter_column_default',
			'alter_column_unique',
			'alter_column_auto_increment',
			'add_primary_key',
			'drop_primary_key',
			'add_foreign_key',
			'drop_foreign_key',
			'alter_foreign_key',
			'add_check_constraint',
			'drop_check_constraint',
			'add_unique_constraint',
			'drop_unique_constraint',
		].includes(kind);
		if (!canRebuild) rebuild(table, details, column ?? check?.name);
		const retired = columns.filter(
			(removed) => sqliteName(removed.table) === key,
		);
		addRebuild(
			causedByRetirement(change, retired, observed.tables.get(table))
				? late
				: early,
			change,
		);
	}
	const droppedIndexes = new Set(
		indexDrops.flatMap(({ object }) =>
			object === undefined ? [] : [sqliteName(object)],
		),
	);
	const rebuildStep = (
		key: string,
		changes: readonly Change[],
		retirement: boolean,
	): NativeStep => {
		const name = changes[0]?.table ?? key;
		const declared = wanted.get(key);
		const current = observed.tables.get(name);
		const facts = observed.sqlite.get(name);
		const sql = ddl.tables.get(key);
		if (!declared || !current || !facts || !sql)
			unsupported(name, 'Cannot read SQLite replacement table facts.');
		const tableColumns = columns.filter(
			(column) => sqliteName(column.table) === key,
		);
		if (!retirement && late.has(key))
			dependent(
				name,
				tableColumns[0]?.column ?? name,
				`SQLite table ${quoteIdentifier(name)} needs a rebuild both before application steps and to retire ${tableColumns.map(({ column }) => quoteIdentifier(column)).join(', ')}. Use two migrations.`,
			);
		const delayed = new Set(
			retirement ? [] : tableColumns.map(({ column }) => sqliteName(column)),
		);
		const replacement = prepareTableRebuild(
			database,
			facts,
			current,
			declared,
			sql,
			changes,
			delayed,
			objects,
			droppedIndexes,
		);
		const losses: SqliteMigrationLoss[] = retirement
			? tableColumns.flatMap((column) => [
					{
						type: 'column',
						table: name,
						name: column.column,
						definition: column.definition,
					},
					...column.constraints,
				])
			: [];
		const definitions = tableColumnDefinitions(facts.sql ?? '');
		for (const column of roundedDecimals(current, declared, changes))
			losses.push({
				type: 'values',
				table: name,
				name: column,
				definition: definitions.get(sqliteName(column)) ?? null,
			});
		return {
			kind: 'rebuild_table',
			table: name,
			sql: `CREATE TABLE ${mainAddress(name)} ${replacement.definition}`,
			changes: changes.map(({ kind, column, details }) => ({
				kind,
				...(column === undefined ? {} : { column }),
				details,
			})),
			foreignKeyActions: 'guarded-until-commit',
			foreignKeyChecks: 'before-commit',
			...(losses.length && { losses }),
			rebuild: replacement,
		};
	};
	for (const change of diff.changes) {
		const key = sqliteName(change.table);
		if (change.kind === 'add_column' && late.has(key) && !early.has(key))
			addRebuild(early, change);
	}
	// A step can read a retired column, so the changes before it and the removal
	// need a replacement each. Without steps, one replacement makes them all.
	const merged = new Set<string>();
	if (!hasSteps)
		for (const [key, changes] of late) {
			const first = early.get(key);
			if (!first) continue;
			late.set(key, [...first, ...changes]);
			early.delete(key);
			merged.add(key);
		}
	const nativeAdditions = additions.filter(
		({ table }) =>
			!early.has(sqliteName(table)) && !merged.has(sqliteName(table)),
	);
	for (const { table } of nativeAdditions)
		verifyTableDependencies(objects, table, dropping);
	const earlyRebuilds = [...early].map(([key, changes]) =>
		rebuildStep(
			key,
			[
				...diff.changes.filter(
					(change) =>
						sqliteName(change.table) === key &&
						change.kind === 'add_column' &&
						!changes.includes(change),
				),
				...changes,
			],
			false,
		),
	);
	const lateRebuilds = [...late].map(([key, changes]) =>
		rebuildStep(
			key,
			[
				...diff.changes.filter(
					(change) =>
						sqliteName(change.table) === key &&
						(change.kind === 'drop_column' ||
							(change.kind === 'add_column' && merged.has(key))) &&
						!changes.includes(change),
				),
				...changes,
			],
			true,
		),
	);
	// Such an index can need a column that only the one replacement adds.
	const waitsForReplacement = ({ table }: NativeStep) =>
		merged.has(sqliteName(table));
	const ordinary = [
		...indexDrops,
		...createTables,
		...nativeAdditions,
		...earlyRebuilds,
		...createIndexes.filter((step) => !waitsForReplacement(step)),
	];
	for (const step of [...createTables, ...createIndexes]) {
		const object = occupied.get(sqliteName(step.object ?? step.table));
		if (object && dropping.has(sqliteName(object.tbl_name)))
			dependent(
				step.table,
				object.name,
				`SQLite name ${quoteIdentifier(object.name)} will be freed only after removing ${quoteIdentifier(object.tbl_name)}. Use two migrations.`,
			);
	}
	const removals: NativeStep[] = [];
	// A declared table loses its reference to these in its replacement.
	const referenced = new Set(
		[...observed.foreignKeyReferences].flatMap(([source, references]) =>
			wanted.has(sqliteName(source)) ? (references ?? []).map(sqliteName) : [],
		),
	);
	const dropsAfterReplacement: NativeStep[] = [];
	for (const key of dropOrder) {
		const table = live.get(key)?.name;
		if (table === undefined)
			unsupported(
				key,
				'SQLite migration could not resolve the table name for removal.',
			);
		verifyTableDependencies(objects, table, dropping);
		const losses = objects.flatMap(
			({ type, scope, name, tbl_name, sql }): SqliteMigrationLoss[] =>
				scope === 'main' && sqliteName(tbl_name) === key && type !== 'view'
					? [{ type, table, name, definition: sql }]
					: [],
		);
		const selfRestrictions = (observed.tables.get(table)?.foreignKeys ?? [])
			.filter(
				(key) =>
					sqliteName(key.references.table) === sqliteName(table) &&
					key.onDelete === 'RESTRICT',
			)
			.map(
				(key) =>
					`FOREIGN KEY (${key.columns.map(quoteIdentifier).join(', ')}) REFERENCES ${quoteIdentifier(table)} (${key.references.columns.map(quoteIdentifier).join(', ')}) ON DELETE RESTRICT`,
			);
		(referenced.has(key) ? dropsAfterReplacement : removals).push({
			kind: 'drop_table',
			table,
			sql: `DROP TABLE ${mainAddress(table)};`,
			losses,
			...(selfRestrictions.length > 0 && { selfRestrictions }),
		});
	}
	for (const removed of columns) {
		const { table, column, definition } = removed;
		verifyColumnReferences(database, observed, removed, dropping);
		if (late.has(sqliteName(table))) continue;
		const proofs = proveTableDependencies(
			database,
			objects.filter(
				(object) =>
					object.type !== 'trigger' ||
					!dropping.has(sqliteName(object.tbl_name)) ||
					object.scope !== 'main',
			),
			table,
			true,
			false,
		);
		removals.push({
			kind: 'drop_column',
			table,
			column,
			sql: `ALTER TABLE ${mainAddress(table)} DROP COLUMN ${quoteIdentifier(column)};`,
			losses: [{ type: 'column', table, name: column, definition }],
			proofs,
			...(early.has(sqliteName(table)) && { verifyRetirement: true }),
		});
	}
	removals.push(
		...lateRebuilds,
		...createIndexes.filter(waitsForReplacement),
		...dropsAfterReplacement,
	);
	const needsRebuild = earlyRebuilds.length > 0 || lateRebuilds.length > 0;
	if (needsRebuild) {
		const selfRestricted = removals.find(
			({ selfRestrictions }) => selfRestrictions?.length,
		);
		if (selfRestricted)
			dependent(
				selfRestricted.table,
				selfRestricted.table,
				'Retire the self-referencing SQLite table in a separate migration with foreign-key actions enabled.',
			);
	}
	return {
		ordinary,
		removals,
		unmanagedTables: retained,
		needsRebuild,
		plannedNames: new Set([...ddl.tables.keys(), ...ddl.indexes.keys()]),
	};
}

export function decimalScale(column: ColumnIR | undefined): number | undefined {
	if (!column || column.originalDbTypeSchemaScope === 'target') return;
	const type = classifySqliteColumn(column);
	return type.kind === 'decimal' ? (type.scale ?? Infinity) : undefined;
}

/** The decimal columns whose stored values are rounded to a smaller scale. */
function roundedDecimals(
	current: TableIR,
	declared: TableIR,
	changes: readonly Change[],
): string[] {
	const field = (table: TableIR, name: string) =>
		table.columns.find(
			(column) => sqliteName(column.name) === sqliteName(name),
		);
	return changes.flatMap(({ kind, column }) => {
		if (kind !== 'alter_column_type' || column === undefined) return [];
		const before = decimalScale(field(current, column));
		const after = decimalScale(field(declared, column));
		return before !== undefined && after !== undefined && after < before
			? [column]
			: [];
	});
}

function isEmpty(database: DatabaseSync, table: string): boolean {
	return (
		database.prepare(`SELECT 1 FROM ${mainAddress(table)} LIMIT 1`).get() ===
		undefined
	);
}

export function executeNativeStep(
	database: DatabaseSync,
	step: NativeStep,
	plannedNames: ReadonlySet<string>,
): void {
	if (step.rebuild) {
		executeTableRebuild(database, step.rebuild, plannedNames);
		return;
	}
	if (step.needsEmptyTable && !isEmpty(database, step.table))
		rebuild(
			step.table,
			'the table now has rows and its new column needs an empty table',
			step.column,
		);
	try {
		if (step.verifyRetirement && step.column !== undefined) {
			const definition = database
				.prepare(
					'SELECT sql FROM main.sqlite_schema WHERE type = ? AND name = ?',
				)
				.get('table', step.table)?.sql;
			const current =
				typeof definition === 'string'
					? tableColumnDefinitions(definition).get(sqliteName(step.column))
					: undefined;
			if (current === undefined || current !== step.losses?.[0]?.definition)
				dependent(
					step.table,
					step.column,
					'The replacement changed the approved SQLite column retirement. Use separate migrations.',
				);
		}
		database.exec(step.sql);
		if (step.proofs) verifyTableProofs(database, step.table, step.proofs);
	} catch (cause) {
		if (cause instanceof SqliteMigrateRefusalError) throw cause;
		// SQLite implements RESTRICT with an internal trigger (extended code 1811).
		const code =
			cause instanceof Error && 'errcode' in cause ? cause.errcode : undefined;
		const candidates =
			step.selfRestrictions && (code === 787 || code === 1811)
				? step.selfRestrictions
				: [];
		const foreignKey = candidates.length === 1 ? candidates[0] : undefined;
		const diagnostic =
			candidates.length > 1
				? ` (candidate foreign keys: ${candidates.join(', ')})`
				: foreignKey === undefined
					? ''
					: ` (${foreignKey})`;
		throw new SqliteMigrateRefusalError(
			'migration-failed',
			`SQLite ${step.kind} failed on ${quoteIdentifier(step.table)}: ${cause instanceof Error ? cause.message : String(cause)}${diagnostic}`,
			{ table: step.table, object: foreignKey ?? step.column ?? step.object },
			{ cause },
		);
	}
}

export function publicDdlStep({
	needsEmptyTable: _precondition,
	selfRestrictions: _restrictions,
	rebuild: _rebuild,
	proofs: _proofs,
	verifyRetirement: _verifyRetirement,
	...step
}: NativeStep): SqliteMigrateDdlStep {
	return step;
}
