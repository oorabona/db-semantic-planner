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
import { type PrintedTable, printedTable } from './printed-rows.js';

export type OutputMode = 'json' | 'table' | 'csv';

/**
 * Format rows according to the specified output mode.
 * `texts` holds the text that PostgreSQL sent for each value of `rows`.
 * `repeated` holds the values by position when columns have the same name. JSON
 * does not use it, because an object has one value for each name.
 */
export function formatOutput(
	rows: Record<string, unknown>[],
	columns: string[],
	mode: OutputMode,
	texts?: ExecutionResult['texts'],
	repeated?: ExecutionResult['repeated'],
): string {
	if (mode === 'json') return formatAsJson(rows);
	const table = printedTable({
		rows,
		columns,
		...(texts && { texts }),
		...(repeated && { repeated }),
	});
	return mode === 'table' ? formatAsTable(table) : formatAsCsv(table);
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
function formatAsTable(result: PrintedTable): string {
	if (result.rows.length === 0) {
		return '(empty result set)';
	}
	const { header, rows } = flattenTable(result);

	// Calculate column widths
	const widths = header.map((name, i) =>
		// Spreading a large result into Math.max() overflows the stack.
		rows.reduce(
			(width, row) => Math.max(width, row[i]?.length ?? 0),
			name.length,
		),
	);
	const line = (cells: string[]) =>
		cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | ');
	const separator = widths.map((w) => '-'.repeat(w)).join('-+-');

	return [line(header), separator, ...rows.map(line)].join('\n');
}

/**
 * Format as CSV (flattens nested objects)
 */
function formatAsCsv(result: PrintedTable): string {
	if (result.rows.length === 0) {
		return '';
	}
	const { header, rows } = flattenTable(result);
	return [header, ...rows]
		.map((cells) => cells.map(escapeCsvField).join(','))
		.join('\n');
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
 * flattened names is that of a column with another name, or comes twice in one
 * row.
 */
function flattenTable({ columns, rows, texts, repeated }: PrintedTable): {
	header: string[];
	rows: string[][];
} {
	const owners = new Map<string, Set<string>>();
	const whole = new Set<string>();
	const flattened = rows.map((row) =>
		row.flatMap((value, index) => {
			if (value === undefined) return [];
			const column = columns[index] ?? '';
			const cells = flattenValue(column, value);
			const names = cells.map(([name]) => name);
			if (new Set(names).size < names.length) whole.add(column);
			for (const name of [column, ...names]) {
				owners.set(name, (owners.get(name) ?? new Set()).add(column));
			}
			return [{ index, column, value, cells }];
		}),
	);
	for (const sources of owners.values()) {
		if (sources.size > 1) for (const column of sources) whole.add(column);
	}

	// A cell belongs to a column of the result, and then has its own name.
	const own = columns.map((): string | undefined => undefined);
	const nested = new Map<string, { index: number; name: string }>();
	const printed = flattened.map((row, i) => {
		const cells = new Map<string, string>();
		for (const { index, column, value, cells: flat } of row) {
			const isObject =
				typeof value === 'object' && value !== null && !Array.isArray(value);
			// A `json` value keeps its line ends, always outside its strings.
			const text = () =>
				texts?.[i]?.[index]?.replace(/[\r\n]\s*/g, ' ') ??
				JSON.stringify(value);
			for (const [name, cell] of isObject && whole.has(column)
				? [[column, text()] as const]
				: flat) {
				const key = `${index}:${name}`;
				if (name === column) own[index] = key;
				else nested.set(key, { index, name });
				cells.set(key, formatValue(cell));
			}
		}
		return cells;
	});

	const order = [
		...own.flatMap((key, index) =>
			key === undefined ? [] : [{ key, index, name: columns[index] ?? '' }],
		),
		...[...nested].map(([key, cell]) => ({ key, ...cell })),
	];
	// Only its position tells a column from another one with the same name.
	if (repeated) order.sort((a, b) => a.index - b.index);
	return {
		header: order.map(({ name }) => name),
		rows: printed.map((cells) =>
			order.map(({ key }) => cells.get(key) ?? formatValue(undefined)),
		),
	};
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
