/**
 * NQL v2.1: Output formatters for REPL results
 *
 * Formats query results according to the selected output mode:
 * - json: Nested JSON structure (default, preserves relations)
 * - table: Flattened tabular format (nested objects become columns)
 * - csv: CSV export format (same flattening as table)
 */

import { escapeCsvField } from './csv.js';

export type OutputMode = 'json' | 'table' | 'csv';

/**
 * Format rows according to the specified output mode
 */
export function formatOutput(
	rows: Record<string, unknown>[],
	columns: string[],
	mode: OutputMode,
): string {
	switch (mode) {
		case 'json':
			return formatAsJson(rows);
		case 'table':
			return formatAsTable(rows, columns);
		case 'csv':
			return formatAsCsv(rows, columns);
	}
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
): string {
	if (rows.length === 0) {
		return '(empty result set)';
	}

	// Flatten nested objects and get all columns
	const flattenedRows = flattenRows(rows);
	const allColumns = getAllColumns(flattenedRows, columns);

	// Calculate column widths
	const widths = allColumns.map((col) => {
		// Spreading a large result into Math.max() overflows the stack.
		return flattenedRows.reduce(
			(width, row) => Math.max(width, formatValue(row[col]).length),
			col.length,
		);
	});

	// Header row
	const header = allColumns
		.map((col, i) => col.padEnd(widths[i] ?? 0))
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
): string {
	if (rows.length === 0) {
		return '';
	}

	// Flatten nested objects and get all columns
	const flattenedRows = flattenRows(rows);
	const allColumns = getAllColumns(flattenedRows, columns);

	// Header row
	const header = allColumns.map((col) => escapeCsvField(col)).join(',');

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
function flattenValue(name: string, value: unknown): [string, unknown][] {
	if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
		const cells = Object.entries(value).flatMap(([key, nested]) =>
			flattenValue(`${name}_${key}`, nested),
		);
		if (cells.length > 0) return cells;
	}
	return [[name, toCell(value)]];
}

/** A value that fills one cell. */
function toCell(value: unknown): unknown {
	return typeof value === 'object' && value !== null
		? JSON.stringify(value)
		: value;
}

/**
 * Flatten the nested objects of each row.
 * A column stays whole, as JSON, when one of its flattened names is already taken.
 */
function flattenRows(
	rows: Record<string, unknown>[],
): Record<string, unknown>[] {
	const owners = new Map<string, string>();
	for (const row of rows) {
		for (const column of Object.keys(row)) owners.set(column, column);
	}
	const whole = new Set<string>();
	for (const row of rows) {
		for (const [column, value] of Object.entries(row)) {
			const names = flattenValue(column, value).map(([name]) => name);
			if (
				new Set(names).size < names.length ||
				names.some((name) => (owners.get(name) ?? column) !== column)
			) {
				whole.add(column);
				continue;
			}
			for (const name of names) owners.set(name, column);
		}
	}
	return rows.map((row) =>
		Object.fromEntries(
			Object.entries(row).flatMap(([column, value]) =>
				whole.has(column)
					? [[column, toCell(value)]]
					: flattenValue(column, value),
			),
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
