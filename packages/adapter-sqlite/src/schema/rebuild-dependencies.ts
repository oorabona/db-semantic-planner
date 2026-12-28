import type { DatabaseSync } from 'node:sqlite';
import { type ColumnRow, pragma } from './introspect.js';
import type { CatalogObject } from './migration-plan.js';
import { SqliteMigrateRefusalError } from './migration-types.js';
import {
	qualifiedTriggerOwner,
	quoteIdentifier,
	readTriggerEvent,
	simpleViewProjection,
	sqliteName,
	sqlMentionsName,
} from './sql.js';

type Dependent = CatalogObject & { readonly type: 'trigger' | 'view' };
interface DefinitionProof {
	readonly object: Dependent;
	readonly bindings: string;
}

function refuse(
	table: string,
	name: string,
	reason: string,
	cause?: unknown,
): never {
	throw new SqliteMigrateRefusalError(
		'unsupported-dependency',
		`SQLite cannot preserve ${quoteIdentifier(name)} while changing ${quoteIdentifier(table)}: ${reason}.`,
		{ table, object: name },
		{ cause },
	);
}

function definitionBindings(
	database: DatabaseSync,
	object: Dependent,
	table: string,
) {
	try {
		const address = `"${object.scope}".${quoteIdentifier(object.name)}`;
		if (object.type === 'view') {
			const columns = database
				.prepare(`SELECT * FROM ${address} LIMIT 0`)
				.columns();
			if (columns.length === 0) throw new Error('unread view columns');
			return JSON.stringify(
				columns.map(({ name, column, table, database }) => [
					name,
					database,
					table,
					column,
				]),
			);
		}
		const event = object.sql && readTriggerEvent(object.sql);
		const fields = pragma<ColumnRow>(database, 'table_xinfo', object.tbl_name);
		if (!event || !fields?.length)
			throw new Error('unread trigger event or owner');
		const owner = `"main".${quoteIdentifier(object.tbl_name)}`;
		const active = event.columns.filter((name) =>
			fields.some((field) => sqliteName(field.name) === sqliteName(name)),
		);
		const targets = fields
			.filter(({ hidden }) => hidden === 0)
			.map(({ name }) => {
				const column = quoteIdentifier(name);
				return `${column} = ${column}`;
			});
		const sql = {
			insert: `INSERT INTO ${owner} DEFAULT VALUES`,
			delete: `DELETE FROM ${owner} WHERE 0`,
			update: `UPDATE ${owner} SET ${targets.join(', ')} WHERE 0`,
		}[event.type];
		database.prepare(`EXPLAIN ${sql}`);
		return JSON.stringify([event.type, active]);
	} catch (cause) {
		refuse(
			table,
			object.name,
			'the current definition does not compile',
			cause,
		);
	}
}

export function proveTableDependencies(
	database: DatabaseSync,
	objects: readonly CatalogObject[],
	table: string,
	changesColumns: boolean,
	changesAffinity: boolean,
): readonly DefinitionProof[] {
	const objectsWithSql = objects.filter(
		(object): object is Dependent =>
			object.type === 'view' || object.type === 'trigger',
	);
	const known = new Set<Dependent>();
	const pending = [table];
	for (const source of pending) {
		for (const object of objectsWithSql) {
			if (known.has(object)) continue;
			if (object.sql === null) refuse(table, object.name, 'its SQL is unread');
			const owner =
				object.type === 'trigger'
					? qualifiedTriggerOwner(object.sql, object.tbl_name)
					: undefined;
			const ownsSource =
				object.type === 'trigger' &&
				sqliteName(object.tbl_name) === sqliteName(source) &&
				(object.scope === 'main' ||
					owner === undefined ||
					owner.schema === 'main');
			if (!ownsSource && !sqlMentionsName(owner?.suffix ?? object.sql, source))
				continue;
			if (object.type === 'trigger' && object.scope === 'temp')
				refuse(table, object.name, 'a temporary trigger may use the table');
			if (changesAffinity)
				refuse(
					table,
					object.name,
					'a retained column would change SQLite affinity',
				);
			if (
				changesColumns &&
				source === table &&
				(object.type === 'trigger' || !simpleViewProjection(object.sql, table))
			)
				refuse(
					table,
					object.name,
					'the changed column list may change its bindings',
				);
			known.add(object);
			if (object.type === 'view') pending.push(object.name);
		}
	}
	return [...known].map((object) => ({
		object,
		bindings: definitionBindings(database, object, table),
	}));
}

export function verifyTableProofs(
	database: DatabaseSync,
	table: string,
	proofs: readonly DefinitionProof[],
): void {
	for (const { object, bindings } of proofs) {
		const current = database
			.prepare(
				`SELECT tbl_name, sql FROM "${object.scope}".sqlite_schema WHERE type = ? AND name = ?`,
			)
			.get(object.type, object.name);
		if (current?.sql !== object.sql || current?.tbl_name !== object.tbl_name)
			refuse(table, object.name, 'its qualified definition changed');
		if (definitionBindings(database, object, table) !== bindings)
			refuse(table, object.name, 'its columns or event bindings changed');
	}
}
