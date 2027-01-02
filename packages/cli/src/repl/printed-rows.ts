import type { ExecutionResult } from './db-connection.js';
import { exactValue, holdsNumbers } from './exact-values.js';

/** A result by position. A row can have no value (`undefined`) in a column. */
export interface PrintedTable {
	columns: string[];
	rows: unknown[][];
	texts?: (string | null)[][];
	/** Whether columns have the same name. */
	repeated: boolean;
}

/** The values to print. */
export function printedTable({
	rows,
	columns: names,
	texts,
	repeated,
	types = [],
}: Pick<
	ExecutionResult,
	'rows' | 'columns' | 'texts' | 'repeated' | 'types'
>): PrintedTable {
	if (repeated)
		return {
			columns: names,
			rows: printedRows(repeated.rows, repeated.texts, types),
			texts: repeated.texts,
			repeated: true,
		};
	const all = new Set(names);
	for (const row of rows) for (const name of Object.keys(row)) all.add(name);
	const columns = [...all];
	const values = rows.map((row) =>
		columns.map((name) => (Object.hasOwn(row, name) ? row[name] : undefined)),
	);
	if (!texts) return { columns, rows: values, repeated: false };
	const cells = texts.map((row) => columns.map((name) => row[name] ?? null));
	return {
		columns,
		rows: printedRows(values, cells, types),
		texts: cells,
		repeated: false,
	};
}

function printedRows(
	rows: unknown[][],
	texts: (string | null)[][],
	types: readonly number[],
): unknown[][] {
	return types.some(holdsNumbers)
		? rows.map((row, i) =>
				row.map((value, column) =>
					exactValue(types[column], texts[i]?.[column] ?? null, value),
				),
			)
		: rows;
}
