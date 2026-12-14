import type { TableIR } from '@dbsp/types';

/**
 * Whether a declared key can serve lookups through a single-column foreign key.
 *
 * This deliberately preserves key order. It is not a uniqueness check and must
 * not use canonicalColumnSet(), which sorts columns for a different purpose.
 */
export function hasDeclaredFkIndexCoverage(
	table: TableIR,
	fkColumn: string,
): boolean {
	if (primaryKeyColumns(table.primaryKey)[0] === fkColumn) return true;

	if (
		table.columns.some(
			(column) => column.name === fkColumn && column.unique === true,
		)
	) {
		return true;
	}

	return table.indexes.some(
		(index) =>
			index.columns[0] === fkColumn &&
			index.where === undefined &&
			(index.expressions === undefined || index.expressions.length === 0) &&
			(index.method === undefined || index.method === 'btree'),
	);
}

/**
 * Whether the legacy rules recognized a declared single-column key for this FK.
 * Admission and compatibility with existing names include indexes with
 * predicates, expressions, or a method other than B-tree.
 */
export function hasDeclaredSingleColumnFkIndex(
	table: TableIR,
	fkColumn: string,
): boolean {
	return table.indexes.some(
		(index) => index.columns.length === 1 && index.columns[0] === fkColumn,
	);
}

/**
 * Whether a declared key admits a fresh single-column foreign key.
 *
 * The existing admission policy also accepts a declared single-column index
 * when automatic indexes are disabled.
 */
export function hasDeclaredFkIndexAdmission(
	table: TableIR,
	fkColumn: string,
): boolean {
	return (
		hasDeclaredFkIndexCoverage(table, fkColumn) ||
		hasDeclaredSingleColumnFkIndex(table, fkColumn)
	);
}

/**
 * Whether generation should emit an automatic index for a single-column FK.
 *
 * Only a covering key can replace the automatic lookup index.
 */
export function shouldEmitAutoFkIndex(
	table: TableIR,
	fkColumn: string,
): boolean {
	return !hasDeclaredFkIndexCoverage(table, fkColumn);
}

function primaryKeyColumns(
	primaryKey: TableIR['primaryKey'],
): readonly string[] {
	if (primaryKey === undefined) return [];

	// Match generateCreateTable's defensive normalisation for introspected IR.
	const rawPrimaryKey = primaryKey as unknown;
	if (
		rawPrimaryKey !== null &&
		typeof rawPrimaryKey === 'object' &&
		'columns' in rawPrimaryKey &&
		Array.isArray((rawPrimaryKey as { columns: unknown }).columns)
	) {
		return (rawPrimaryKey as { columns: readonly string[] }).columns;
	}
	return Array.isArray(rawPrimaryKey)
		? rawPrimaryKey
		: [rawPrimaryKey as string];
}
