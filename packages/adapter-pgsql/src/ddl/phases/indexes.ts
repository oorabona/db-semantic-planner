import { generateCreateIndex } from '../ddl-generator.js';
import type { PhaseContext } from './types.js';

/** Render the authored and materialized indexes of each table. */
export function generateIndexesPhase(ctx: PhaseContext): string[] {
	const { tables, schemaName, automaticIndexes, caps } = ctx;
	const indexContext = caps ? { caps } : undefined;
	const byTable = new Map<
		string,
		NonNullable<PhaseContext['automaticIndexes']>[number]['index'][]
	>();
	for (const { table, index } of automaticIndexes ?? []) {
		const indexes = byTable.get(table) ?? [];
		indexes.push(index);
		byTable.set(table, indexes);
	}
	return tables.flatMap((table) =>
		[...table.indexes, ...(byTable.get(table.name) ?? [])].map((index) =>
			generateCreateIndex(table.name, index, schemaName, indexContext),
		),
	);
}
