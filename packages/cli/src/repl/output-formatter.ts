/**
 * NQL v2.1: Output formatters for REPL results
 *
 * Formats query results according to the selected output mode:
 * - json: Nested JSON structure (default, preserves relations)
 * - table: Flattened tabular format (nested objects become columns)
 * - csv: CSV export format (same flattening as table)
 */

import { escapeCsvField } from './csv.js';
import type { ExecutionResult } from './db-connection.js';
import {
	columnLabel,
	printedRows,
	withRepeatedColumns,
} from './printed-rows.js';

export type OutputMode = 'json' | 'table' | 'csv';

/**
 * Format rows according to the specified output mode.
 * `texts` holds the text that PostgreSQL sent for each value of `rows`.
 * `repeated` holds the values of the columns whose name comes again. JSON
 * leaves them out, because an object has one value for each name.
 */
export function formatOutput(
	rows: Record<string, unknown>[],
	columns: string[],
	mode: OutputMode,
	texts?: ExecutionResult['texts'],
	repeated?: ExecutionResult['repeated'],
): string {
	if (mode === 'json') return formatAsJson(rows);
	const all = withRepeatedColumns({
		rows,
		columns,
		...(texts && { texts }),
		...(repeated && { repeated }),
	});
	return mode === 'table'
		? formatAsTable(all.rows, all.columns, all.texts)
		: formatAsCsv(all.rows, all.columns, all.texts);
}

/**
 * Format as nested JSON (default mode)
 */
function formatAsJson(rows: Record<string, unknown>[]): string {
	if (rows.length === 0) {
		return '[]';
	}
	return JSON.stringify(rows, null, 2);
}

/**
 * Format as ASCII table (flattens nested objects)
 */
function formatAsTable(
	rows: Record<string, unknown>[],
	columns: string[],
	texts: ExecutionResult['texts'],
): string {
	if (rows.length === 0) {
		return '(empty result set)';
	}

	// Flatten nested objects and get all columns
	const flattenedRows = flattenRows(printedRows({ rows, texts }), texts);
	const allColumns = getAllColumns(flattenedRows, columns);

	// Calculate column widths
	const widths = allColumns.map((col) => {
		// Spreading a large result into Math.max() overflows the stack.
		return flattenedRows.reduce(
			(width, row) => Math.max(width, formatValue(row[col]).length),
			columnLabel(col).length,
		);
	});

	// Header row
	const header = allColumns
		.map((col, i) => columnLabel(col).padEnd(widths[i] ?? 0))
		.join(' | ');
	const separator = widths.map((w) => '-'.repeat(w)).join('-+-');

	// Data rows
	const dataRows = flattenedRows.map((row) =>
		allColumns
			.map((col, i) => formatValue(row[col]).padEnd(widths[i] ?? 0))
			.join(' | '),
	);

	return [header, separator, ...dataRows].join('\n');
}

/**
 * Format as CSV (flattens nested objects)
 */
function formatAsCsv(
	rows: Record<string, unknown>[],
	columns: string[],
	texts: ExecutionResult['texts'],
): string {
	if (rows.length === 0) {
		return '';
	}

	// Flatten nested objects and get all columns
	const flattenedRows = flattenRows(printedRows({ rows, texts }), texts);
	const allColumns = getAllColumns(flattenedRows, columns);

	// Header row
	const header = allColumns
		.map((col) => escapeCsvField(columnLabel(col)))
		.join(',');

	// Data rows
	const dataRows = flattenedRows.map((row) =>
		allColumns.map((col) => escapeCsvField(formatValue(row[col]))).join(','),
	);

	return [header, ...dataRows].join('\n');
}

/**
 * Flatten the value of a column into named cells.
 * Uses underscore convention: { a: { b: 1 } } → { "a_b": 1 }
 */
function flattenValue(
	name: string,
	value: unknown,
	cells: [string, unknown][] = [],
): [string, unknown][] {
	const before = cells.length;
	if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
		for (const [key, nested] of Object.entries(value)) {
			flattenValue(`${name}_${key}`, nested, cells);
		}
	}
	if (cells.length === before) {
		const isObject = typeof value === 'object' && value !== null;
		cells.push([name, isObject ? JSON.stringify(value) : value]);
	}
	return cells;
}

/**
 * Flatten the nested objects of each row.
 * A column keeps its objects whole, as PostgreSQL writes them, when one of its
 * flattened names is that of another column, or comes twice in one row.
 */
function flattenRows(
	rows: Record<string, unknown>[],
	texts: ExecutionResult['texts'],
): Record<string, unknown>[] {
	const owners = new Map<string, Set<string>>();
	const whole = new Set<string>();
	const flattened = rows.map((row) =>
		Object.entries(row).map(([column, value]) => {
			const cells = flattenValue(column, value);
			const names = cells.map(([name]) => name);
			if (new Set(names).size < names.length) whole.add(column);
			for (const name of [column, ...names]) {
				owners.set(name, (owners.get(name) ?? new Set()).add(column));
			}
			return { column, value, cells };
		}),
	);
	for (const columns of owners.values()) {
		if (columns.size > 1) for (const column of columns) whole.add(column);
	}
	return flattened.map((row, i) =>
		Object.fromEntries(
			row.flatMap(({ column, value, cells }) => {
				const isObject =
					typeof value === 'object' && value !== null && !Array.isArray(value);
				if (!isObject || !whole.has(column)) return cells;
				// A `json` value keeps its line ends, always outside its strings.
				const text = texts?.[i]?.[column]?.replace(/[\r\n]\s*/g, ' ');
				return [[column, text ?? JSON.stringify(value)]];
			}),
		),
	);
}

/**
 * Get all unique column names from flattened rows
 * Preserves original column order when possible
 */
function getAllColumns(
	flattenedRows: Record<string, unknown>[],
	baseColumns: string[],
): string[] {
	const allKeys = new Set<string>();

	// First add base columns that exist in flattened data
	for (const col of baseColumns) {
		if (flattenedRows.some((row) => col in row)) {
			allKeys.add(col);
		}
	}

	// Then add any new columns from flattening
	for (const row of flattenedRows) {
		for (const key of Object.keys(row)) {
			allKeys.add(key);
		}
	}

	return Array.from(allKeys);
}

/**
 * Format a value for display
 */
function formatValue(value: unknown): string {
	if (value === null || value === undefined) {
		return 'null';
	}
	if (typeof value === 'string') {
		return value;
	}
	return String(value);
}
