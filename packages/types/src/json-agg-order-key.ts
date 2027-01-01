import { toColumnList } from './column-list.js';
import type { TableIR } from './model-ir.js';

/**
 * Dialect-neutral json_agg order intent.
 *
 * `fallback` means the table has no declared primary key, so adapters should
 * realize the all-column deterministic fallback in their own dialect.
 */
export interface JsonAggOrderKey {
	readonly columns: readonly string[];
	readonly fallback: boolean;
}

/**
 * Use the declared primary-key columns when present (fallback: false).
 * Otherwise use every declared column in table order (fallback: true), which
 * adapters realize as their dialect's deterministic all-column ordering.
 */
export function resolveJsonAggOrderKey(table: TableIR): JsonAggOrderKey {
	const pkColumns = toColumnList(table.primaryKey);
	return pkColumns.length > 0
		? { columns: pkColumns, fallback: false }
		: { columns: table.columns.map((col) => col.name), fallback: true };
}

/**
 * Whether the model says that no two rows of a table are equal on all the ordered
 * columns, by a UNIQUE column, constraint or index. NULLs are distinct from each
 * other unless the constraint or index says otherwise, so a nullable column does
 * not count. A constraint the model gives as deferrable does not count: its rows
 * can be equal until the commit. `ColumnIR.unique` does not say these options.
 */
export function isUniqueOrder(
	table: TableIR,
	ordered: ReadonlySet<string>,
): boolean {
	const covers = (columns: readonly string[], nullsNotDistinct = false) =>
		columns.length > 0 &&
		columns.every(
			(name) =>
				ordered.has(name) &&
				(nullsNotDistinct ||
					table.columns.some(
						(column) => column.name === name && !column.nullable,
					)),
		);
	return (
		table.columns.some(
			(column) => column.unique && !column.nullable && ordered.has(column.name),
		) ||
		(table.uniqueConstraints ?? []).some(
			(constraint) =>
				!constraint.deferrable &&
				covers(constraint.columns, constraint.nullsNotDistinct),
		) ||
		table.indexes.some(
			(index) =>
				index.unique &&
				index.valid !== false &&
				index.ready !== false &&
				index.where === undefined &&
				!index.expressions?.length &&
				covers(index.columns, index.nullsNotDistinct),
		)
	);
}
