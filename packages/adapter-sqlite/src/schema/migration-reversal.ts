import type { ModelIR } from '@dbsp/types';
import { decimalScale } from './migration-plan.js';
import type {
	SqliteMigrateDdlStep,
	SqliteMigrateOptions,
} from './migration-types.js';
import { quoteIdentifier, sqliteName } from './sql.js';

const physicalTables = (model: ModelIR) =>
	new Map(
		Array.from(model.tables.values(), (table) => [
			sqliteName(table.name),
			table,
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
	const allowDropTables = [...(options.allowDropTables ?? [])];
	const allowDropColumns = [...(options.allowDropColumns ?? [])];
	const explicitTables = new Set(allowDropTables.map(sqliteName));
	for (const [key, table] of currentTables) {
		const before = previousTables.get(key);
		if (!before) {
			if (!previousExternal.has(key) && !explicitTables.has(key))
				allowDropTables.push(table.name);
			continue;
		}
		const retained = new Set([
			...before.columns.map(({ name }) => sqliteName(name)),
			...allowDropColumns
				.filter(({ table }) => sqliteName(table) === key)
				.map(({ column }) => sqliteName(column)),
		]);
		for (const { name } of table.columns) {
			if (!retained.has(sqliteName(name)))
				allowDropColumns.push({ table: table.name, column: name });
		}
	}
	return {
		options: { ...options, allowDropTables, allowDropColumns },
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
							`Cannot reverse drop_table ${table}: its rows were lost. The table comes back empty.`,
						];
					return (step.changes ?? [step]).flatMap(({ kind, column }) => {
						if (!current || column === undefined) return [];
						const address = `${table}.${quoteIdentifier(column)}`;
						if (
							kind === 'add_column' &&
							!current.columns.some(
								({ name }) => sqliteName(name) === sqliteName(column),
							)
						)
							return [
								`Cannot reverse drop_column ${address}: its values were lost. Every row gets the default of the column, or NULL.`,
							];
						if (kind !== 'alter_column_type') return [];
						const before = decimalScale(previousTables.get(key), column);
						const after = decimalScale(current, column);
						if (before === undefined || after === undefined || before <= after)
							return [];
						const loss =
							after === 2
								? 'digits after the second decimal were lost'
								: `rounding to scale ${after} lost digits`;
						return [`Cannot reverse alter_column_type ${address}: ${loss}.`];
					});
				})
				.sort();
		},
	};
}
