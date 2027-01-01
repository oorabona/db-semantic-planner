/**
 * CLI-020: Result Formatter Component
 *
 * Displays database query results in a formatted table using @oclif/table.
 */

import { makeTable } from '@oclif/table';
import { Box, Text as InkText, useApp } from 'ink';
import React, { createContext, useContext, useEffect, useState } from 'react';
import { config, type TableConfig } from '../config.js';
import { terminalText } from '../utils/output.js';
import { Text } from './components/Text.js';
import type { ExecutionResult } from './db-connection.js';
import { formatOutput } from './output-formatter.js';
import { printedTable } from './printed-rows.js';
import { presentSqliteTerminalCell } from './sqlite-presentation.js';

/** Rows the interactive table shows. This limit does not apply to exports and batch reports. */
export const MAX_DISPLAYED_ROWS = 100;
export const ResultTableWidth = createContext<number | undefined>(undefined);

/** Format a cell value for display */
function formatValue(value: unknown): string {
	if (value === null) return 'NULL';
	if (value === undefined) return '';
	if (typeof value === 'string') return value;
	if (typeof value === 'number') return String(value);
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (Array.isArray(value)) return JSON.stringify(value);
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

/** Text of a table cell. A table that cuts its lines turns `\n` into a space, and would leave `\r` alone. */
const cellText = (text: string): string =>
	terminalText(text).replaceAll('\r\n', '\n');

/** Text for a database error, which can come without a message. */
export function describeError(error: string): string {
	return error || 'PostgreSQL gave no message';
}

const countRows = (count: number): string =>
	`${count} row${count !== 1 ? 's' : ''}`;

/** What a successful statement did: rows returned, rows written, or neither. */
export function describeOutcome(result: ExecutionResult): string {
	if (result.rawSql) return 'Completed';
	// A read has columns even when it finds nothing, and `SELECT FROM t` has rows
	// without columns. Without either, a read looks like any other statement.
	if (result.columns.length > 0 || result.rows.length > 0) {
		const returned = countRows(result.rowCount);
		return result.dialect === 'sqlite' && result.affectedRows !== undefined
			? `${returned}, ${countRows(result.affectedRows)} affected`
			: returned;
	}
	return result.affectedRows === undefined
		? 'Done'
		: `${countRows(result.affectedRows)} affected`;
}

function sqliteCellText(text: string): string {
	return terminalText(
		text
			.replaceAll('\n', '\\n')
			.replaceAll('\r', '\\r')
			.replaceAll('\t', '\\t')
			.replace(
				/[^\S ]/gu,
				(character) =>
					`\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
			)
			.replaceAll('|', '\\u007c'),
	);
}

function formatSqliteTable(result: ExecutionResult): string {
	const cell = (value: unknown) => {
		const text = presentSqliteTerminalCell(value);
		return typeof text === 'string' ? sqliteCellText(text) : text;
	};
	const rows = result.rows.slice(0, MAX_DISPLAYED_ROWS);
	const { columns, rows: positional } = result.repeated
		? {
				columns: result.columns,
				rows: result.repeated.rows.slice(0, MAX_DISPLAYED_ROWS),
			}
		: printedTable({ rows, columns: result.columns });
	// Keep column positions even when names look the same in the terminal.
	return formatOutput(
		rows,
		columns.map((name) => String(cell(name))),
		'table',
		{ repeated: { rows: positional.map((row) => row.map(cell)), texts: [] } },
	);
}

function SqliteResultTable({ result }: { result: ExecutionResult }) {
	try {
		return <Text>{formatSqliteTable(result)}</Text>;
	} catch (error) {
		return (
			<Text color="red">Unable to display SQLite rows: {String(error)}</Text>
		);
	}
}

export function ExecutionResultDisplay({
	result,
}: {
	result: ExecutionResult;
}) {
	// Handle error
	if (result.error !== undefined) {
		return (
			<Box flexDirection="column" marginY={1}>
				<Text bold color="red">
					❌ Database Error
				</Text>
				<Text color="red">{describeError(result.error)}</Text>
				<Text color="gray" dimColor>
					({result.executionTimeMs}ms)
				</Text>
			</Box>
		);
	}

	// Handle empty result
	if (result.rows.length === 0) {
		return (
			<Box flexDirection="column" marginY={1}>
				<Text color="gray">
					{describeOutcome(result)} ({result.executionTimeMs}ms)
				</Text>
				{result.dialect === 'sqlite' && result.columns.length > 0 && (
					<Text color="gray">
						Columns:{' '}
						{result.columns
							.map((name) =>
								!name || /[",]/.test(name)
									? JSON.stringify(sqliteCellText(name))
									: sqliteCellText(name),
							)
							.join(', ')}
					</Text>
				)}
			</Box>
		);
	}

	const { rowCount, executionTimeMs } = result;
	return (
		<Box flexDirection="column" marginY={1}>
			{result.dialect === 'sqlite' ? (
				<SqliteResultTable result={result} />
			) : (
				<PostgresResultTable result={result} />
			)}
			<Text color="green">
				{describeOutcome(result)} ({executionTimeMs}ms)
				{rowCount > MAX_DISPLAYED_ROWS && (
					<Text color="yellow">
						{' '}
						(truncated, showing first {MAX_DISPLAYED_ROWS})
					</Text>
				)}
			</Text>
		</Box>
	);
}

function PostgresResultTable({ result }: { result: ExecutionResult }) {
	const options = config.getTable();
	const width = useContext(ResultTableWidth);
	const { exit } = useApp();
	const [prepared, setPrepared] = useState<{
		result: ExecutionResult;
		options: TableConfig;
		width: number | undefined;
		text: string;
	}>();
	useEffect(() => {
		// makeTable renders with Ink. Run it outside this app's render and effects.
		const task = setImmediate(() => {
			try {
				setPrepared({
					result,
					options,
					width,
					text: formatPostgresTable(result, options, width),
				});
			} catch (error) {
				exit(error instanceof Error ? error : new Error(String(error)));
			}
		});
		return () => clearImmediate(task);
	}, [result, options, width, exit]);
	return prepared?.result === result &&
		prepared.options === options &&
		prepared.width === width ? (
		<InkText>{prepared.text}</InkText>
	) : null;
}

function formatPostgresTable(
	result: ExecutionResult,
	tableConfig: TableConfig,
	width: number | undefined,
): string {
	const { repeated, texts, types } = result;
	const shown = <T,>(rows: T[]) => rows.slice(0, MAX_DISPLAYED_ROWS);
	const { columns, rows } = printedTable({
		columns: result.columns,
		rows: shown(result.rows),
		...(texts && { texts: shown(texts) }),
		...(types && { types }),
		...(repeated && {
			repeated: { rows: shown(repeated.rows), texts: shown(repeated.texts) },
		}),
	});

	// Format data for @oclif/table
	const formattedData = rows.map((row) =>
		Object.fromEntries(
			columns.map((_, i) => [`column${i}`, cellText(formatValue(row[i]))]),
		),
	);

	// Build column config with configured overflow
	const columnConfig = columns.map((name, i) => ({
		key: `column${i}`,
		name: cellText(name),
		overflow: tableConfig.overflow,
	}));

	// Generate table string using @oclif/table
	// Map 'none' formatter to identity function (oclif/table doesn't have 'none')
	const headerFormatter =
		tableConfig.headerFormatter === 'none'
			? (h: string) => h
			: tableConfig.headerFormatter;

	return makeTable({
		data: formattedData,
		columns: columnConfig,
		...(width !== undefined && { maxWidth: width }),
		borderStyle: tableConfig.borderStyle,
		headerOptions: {
			formatter: headerFormatter,
		},
		padding: tableConfig.padding,
	});
}
