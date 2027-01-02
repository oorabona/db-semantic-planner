import type { ModelIR } from '@dbsp/types';
import { decimalScale } from './migration-plan.js';
import type {
	SqliteMigrateDdlStep,
	SqliteMigrateOptions,
} from './migration-types.js';
import { quoteIdentifier, sqliteName } from './sql.js';

const physicalTables = (model: ModelIR) =>
	new Map(
		Array.from(model.tables.values(), ({ name, columns }) => [
			sqliteName(name),
			{
				name,
				columns: new Map(
					columns.map((column) => [sqliteName(column.name), column]),
				),
			},
		]),
	);

export function migrationReversal(
	previous: ModelIR,
	current: ModelIR,
	options: SqliteMigrateOptions,
) {
	const previousTables = physicalTables(previous);
	const currentTables = physicalTables(current);
	const previousExternal = new Set(
		Array.from(previous.externalTables ?? [], sqliteName),
	);
	const currentExternal = new Set(
		Array.from(current.externalTables ?? [], sqliteName),
	);
	const tables: { name: string; columns: string[] }[] = [];
	const columns: { table: string; column: string }[] = [];
	const explicitTables = new Set(
		(options.allowDropTables ?? []).map(sqliteName),
	);
	const explicitColumns = new Set(
		(options.allowDropColumns ?? []).map(({ table, column }) =>
			JSON.stringify([sqliteName(table), sqliteName(column)]),
		),
	);
	for (const [key, table] of currentTables) {
		const before = previousTables.get(key);
		if (!before) {
			if (!previousExternal.has(key) && !explicitTables.has(key))
				tables.push({ name: table.name, columns: [...table.columns.keys()] });
			continue;
		}
		for (const [column, { name }] of table.columns) {
			if (
				!before.columns.has(column) &&
				!explicitColumns.has(JSON.stringify([key, column]))
			)
				columns.push({ table: table.name, column: name });
		}
	}
	return {
		removals: { tables, columns },
		warnings(steps: readonly SqliteMigrateDdlStep[]): string[] {
			return steps
				.flatMap((step) => {
					const key = sqliteName(step.table);
					const current = currentTables.get(key);
					const table = quoteIdentifier(step.table);
					if (
						step.kind === 'create_table' &&
						!current &&
						!currentExternal.has(key)
					)
						return [
							`Cannot reverse drop_table ${table}: SQLite creates an empty table and cannot restore earlier rows.`,
						];
					const previous = previousTables.get(key);
					const changes =
						step.kind === 'create_table'
							? Array.from(previous?.columns.values() ?? [], ({ name }) => ({
									kind: 'add_column',
									column: name,
								}))
							: (step.changes ?? [step]);
					return changes.flatMap(({ kind, column }) => {
						if (!current || column === undefined) return [];
						const address = `${table}.${quoteIdentifier(column)}`;
						const columnKey = sqliteName(column);
						const afterField = current.columns.get(columnKey);
						if (kind === 'add_column' && !afterField) {
							const restoration =
								step.kind === 'create_table'
									? 'SQLite recreates the table empty and cannot restore earlier values.'
									: 'SQLite uses the default or NULL where permitted and cannot restore earlier values.';
							return [`Cannot reverse drop_column ${address}: ${restoration}`];
						}
						if (kind !== 'alter_column_type' && kind !== 'add_column')
							return [];
						const before = decimalScale(previous?.columns.get(columnKey));
						const after = decimalScale(afterField);
						if (before === undefined || after === undefined || before <= after)
							return [];
						return [
							`Cannot reverse alter_column_type ${address}: any digits rounded at scale ${after} during the reversed migration cannot be recovered.`,
						];
					});
				})
				.sort();
		},
	};
}
