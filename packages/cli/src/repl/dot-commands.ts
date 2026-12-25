/**
 * @module dot-commands
 * Interactive REPL dot-command processing (`.tables`, `.schema`, `.exec`, etc.).
 *
 * Extracted from batch.ts for SRP (Phase 5.5).
 */

import {
	createReadStream,
	createWriteStream,
	existsSync,
	readFileSync,
} from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ModelIR } from '@dbsp/core';
import {
	InvalidIdentifierError,
	validateIdentifier,
} from '../utils/identifier-validation.js';
import {
	PathEscapeError,
	validatePathInCwd,
} from '../utils/path-containment.js';
import type { LoadedSchema } from '../utils/schema-loader.js';
import { CsvParseError, parseCsvFile, readCopyCsvHeader } from './csv.js';
import type { DbConnection } from './db-connection.js';
import type { QueryMode } from './types.js';

/** Shared state interface used by dot-commands and batch mode. */
export interface BatchState {
	mode: QueryMode;
	execEnabled: boolean;
	schemaName: string | undefined;
	dbConnection: DbConnection | undefined;
	/** CLI-MUT: Show EXPLAIN output with query results */
	explainMode: boolean;
	/** CLI-NQL: Show parse tree (AST) for queries */
	parseMode: boolean;
	/** NQL v2: ModelIR built from schema for NQL compilation */
	model: ModelIR | undefined;
	/** NQL v2.1: Output display format (json|table|csv) */
	outputMode: 'json' | 'table' | 'csv';
	/** DB column casing (intuitive). */
	dbCasing?: 'snake_case' | 'camelCase' | 'preserve';
	/** E16c: Whether a transaction is currently active */
	inTransaction: boolean;
}

// ============================================================================
// Format Helpers
// ============================================================================

/**
 * Format table list as text
 * Uses schema.model (ModelIR) from the loaded schema.
 */
function formatTables(schema: LoadedSchema): string {
	const tables = schema.tableNames;
	return `Tables (${tables.length}):\n${tables.map((t) => `  - ${t}`).join('\n')}`;
}

/**
 * Format table schema as text
 * Uses schema.model (ModelIR) from the loaded schema.
 */
function formatTableSchema(schema: LoadedSchema, tableName: string): string {
	const table = schema.model.tables.get(tableName);
	if (!table) {
		return `❌ Table not found: ${tableName}`;
	}

	const lines = [`Table: ${tableName}`, 'Columns:'];
	for (const col of table.columns) {
		const nullable = col.nullable ? '' : ' (NOT NULL)';
		lines.push(`  - ${col.name}: ${col.type}${nullable}`);
	}
	return lines.join('\n');
}

/**
 * Get relation description
 * ARCH-005: RelationIR has 'type' and 'target' fields
 */
function getRelationDescription(rel: { type: string; target: string }): string {
	return `${rel.type} → ${rel.target}`;
}

/**
 * Format relations as text
 * Uses schema.model (ModelIR) from the loaded schema.
 */
function formatRelations(schema: LoadedSchema, tableName?: string): string {
	const relations = Array.from(schema.model.relations.entries());

	if (tableName) {
		// Filter relations involving this table
		const tableRelations = relations.filter(
			([, rel]) => rel.target === tableName || rel.source === tableName,
		);
		if (tableRelations.length === 0) {
			return `No relations found for table: ${tableName}`;
		}
		const lines = [`Relations for ${tableName}:`];
		for (const [name, rel] of tableRelations) {
			lines.push(`  - ${name}: ${getRelationDescription(rel)}`);
		}
		return lines.join('\n');
	}

	const lines = [`Relations (${relations.length}):`];
	for (const [name, rel] of relations) {
		lines.push(`  - ${name}: ${getRelationDescription(rel)}`);
	}
	return lines.join('\n');
}

/**
 * [SC-11] Shared helper for boolean-toggle dot-commands (.exec/.explain/.parse).
 *
 * Handles three argument forms:
 *  - `"on"`  → force true  (for .exec: requires dbConnection)
 *  - `"off"` → force false
 *  - `""`    → toggle current value (for .exec: requires dbConnection)
 *
 * @param arg          - Cleaned argument string (already NUL-stripped)
 * @param key          - The BatchState boolean key to change
 * @param label        - Human-readable name used in output (e.g. "EXPLAIN mode")
 * @param state        - Current BatchState
 */
function handleBooleanToggle(
	arg: string,
	key: 'execEnabled' | 'explainMode' | 'parseMode',
	label: string,
	state: BatchState,
): { output: string; stateChange?: Partial<BatchState> } {
	// execEnabled requires a live database connection
	const requiresDb = key === 'execEnabled';

	if (arg === 'on') {
		if (requiresDb && !state.dbConnection) {
			return { output: '❌ No database connection. Use --db option.' };
		}
		return {
			output: `✓ ${label}: ON`,
			stateChange: { [key]: true } as Partial<BatchState>,
		};
	}
	if (arg === 'off') {
		return {
			output: `✓ ${label}: OFF`,
			stateChange: { [key]: false } as Partial<BatchState>,
		};
	}
	// Toggle (no argument)
	if (requiresDb && !state.dbConnection) {
		return { output: '❌ No database connection. Use --db option.' };
	}
	const newValue = !state[key];
	return {
		output: `✓ ${label}: ${newValue ? 'ON' : 'OFF'}`,
		stateChange: { [key]: newValue } as Partial<BatchState>,
	};
}

// ============================================================================
// Dot Command Handler Types
// ============================================================================

type DotCommandResult = {
	output: string;
	stateChange?: Partial<BatchState>;
	success?: boolean;
	dbSuccess?: boolean;
	error?: string;
};

type DotCommandHandler = (
	arg: string,
	schema: LoadedSchema,
	state: BatchState,
) => Promise<DotCommandResult> | DotCommandResult;

// ============================================================================
// Transaction Helper
// ============================================================================

async function runTransactionAction(
	state: BatchState,
	action: 'begin' | 'commit' | 'rollback',
): Promise<DotCommandResult> {
	if (!state.dbConnection) {
		return { output: '❌ No database connection. Use --db option.' };
	}
	const methodMap = {
		begin: {
			method: 'beginTransaction' as const,
			expectInTx: false,
			errorMsg: 'Transaction already active. Use .commit or .rollback first.',
			okOutput: '✓ Transaction started (BEGIN)',
			failPrefix: 'Failed to begin transaction',
			stateChange: { inTransaction: true },
		},
		commit: {
			method: 'commitTransaction' as const,
			expectInTx: true,
			errorMsg: 'No active transaction. Use .begin first.',
			okOutput: '✓ Transaction committed (COMMIT)',
			failPrefix: 'Commit failed',
			stateChange: { inTransaction: false },
		},
		rollback: {
			method: 'rollbackTransaction' as const,
			expectInTx: true,
			errorMsg: 'No active transaction. Use .begin first.',
			okOutput: '✓ Transaction rolled back (ROLLBACK)',
			failPrefix: 'Rollback failed',
			stateChange: { inTransaction: false },
		},
	};
	const cfg = methodMap[action];
	if (state.dbConnection.inTransaction !== cfg.expectInTx) {
		return { output: `❌ ${cfg.errorMsg}` };
	}
	try {
		await state.dbConnection[cfg.method]();
		return {
			output: cfg.okOutput,
			stateChange: cfg.stateChange,
			dbSuccess: true,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			output: `❌ ${cfg.failPrefix}: ${message}`,
			// The connection gives its client back even when the command fails.
			stateChange: { inTransaction: state.dbConnection.inTransaction },
			dbSuccess: false,
		};
	}
}

// ============================================================================
// Individual Command Handlers
// ============================================================================

function handleHelp(): DotCommandResult {
	return {
		output: `Available commands:
  .tables           - List all tables
  .schema <table>   - Show table schema
  .relations [table]- Show relations (optionally for a specific table)
  .use [schema]     - Set/clear PostgreSQL schema for multi-tenant
  .exec [on|off]    - Toggle or set execution mode (requires --db)
  .explain [on|off] - Toggle EXPLAIN output for queries
  .parse [on|off]   - Toggle parse tree (AST) output for queries
  .natural          - Switch to natural query mode
  .sql              - Switch to SQL mode
  .output [mode]    - Set output format (json|table|csv)
  .import <file>    - Execute SQL file (DDL, seed data)
  .load <table> <f> - Import CSV file, in the format of PostgreSQL, into table
  .load --detect <table> <f> - Import CSV file of another tool, guessing its format
  .dump <table> <f> - Export table to CSV file, in the format of PostgreSQL
  .begin            - Start a transaction
  .commit           - Commit the active transaction
  .rollback         - Rollback the active transaction
  .help             - Show this help`,
	};
}

function handleTables(_arg: string, schema: LoadedSchema): DotCommandResult {
	return { output: formatTables(schema) };
}

function handleSchema(arg: string, schema: LoadedSchema): DotCommandResult {
	if (!arg) {
		const tableCount = schema.tableNames.length;
		const relationCount = schema.model.relations.size;
		return {
			output: `Schema Summary:\n  - Tables: ${tableCount}\n  - Relations: ${relationCount}\n  Use .schema <table> for details`,
		};
	}
	return { output: formatTableSchema(schema, arg) };
}

function handleRelations(arg: string, schema: LoadedSchema): DotCommandResult {
	return { output: formatRelations(schema, arg || undefined) };
}

function handleUse(arg: string): DotCommandResult {
	if (!arg) {
		return {
			output: 'Cleared schema scope. Queries now use default schema.',
			stateChange: { schemaName: undefined },
		};
	}
	// [SEC-S1] Validate schema name at set-time to prevent injection
	// via SET search_path TO "${schemaName}" in .import
	try {
		validateIdentifier(arg, 'schema');
	} catch (err) {
		const reason =
			err instanceof InvalidIdentifierError ? err.message : String(err);
		return { output: `❌ ${reason}` };
	}
	return {
		output: `Using schema: ${arg}`,
		stateChange: { schemaName: arg },
	};
}

function handleExec(
	arg: string,
	_schema: LoadedSchema,
	state: BatchState,
): DotCommandResult {
	return handleBooleanToggle(arg, 'execEnabled', 'Execution mode', state);
}

function handleNatural(): DotCommandResult {
	return {
		output: 'Switched to natural query mode',
		stateChange: { mode: 'natural' },
	};
}

function handleSql(): DotCommandResult {
	return {
		output: 'Switched to SQL mode',
		stateChange: { mode: 'sql' },
	};
}

function handleExplain(
	arg: string,
	_schema: LoadedSchema,
	state: BatchState,
): DotCommandResult {
	return handleBooleanToggle(arg, 'explainMode', 'EXPLAIN mode', state);
}

function handleParse(
	arg: string,
	_schema: LoadedSchema,
	state: BatchState,
): DotCommandResult {
	return handleBooleanToggle(arg, 'parseMode', 'Parse mode', state);
}

function handleOutput(
	arg: string,
	_schema: LoadedSchema,
	state: BatchState,
): DotCommandResult {
	const validModes = ['json', 'table', 'csv'] as const;
	type OutputMode = (typeof validModes)[number];

	if (!arg) {
		return {
			output: `Current output mode: ${state.outputMode}`,
		};
	}

	const requestedMode = arg.toLowerCase();
	if (!validModes.includes(requestedMode as OutputMode)) {
		return {
			output: `❌ Invalid output mode: ${arg}. Use: json, table, csv`,
		};
	}

	return {
		output: `✓ Output mode: ${requestedMode}`,
		stateChange: { outputMode: requestedMode as OutputMode },
	};
}

const handleBegin: DotCommandHandler = (_arg, _schema, state) =>
	runTransactionAction(state, 'begin');

const handleCommit: DotCommandHandler = (_arg, _schema, state) =>
	runTransactionAction(state, 'commit');

const handleRollback: DotCommandHandler = (_arg, _schema, state) =>
	runTransactionAction(state, 'rollback');

async function handleImport(
	arg: string,
	_schema: LoadedSchema,
	state: BatchState,
): Promise<DotCommandResult> {
	if (!arg) {
		return { output: '❌ Usage: .import <file.sql>' };
	}

	if (!state.dbConnection) {
		return { output: '❌ .import requires database connection (--db)' };
	}

	// [SEC-M2] Path containment — rejects ../ escapes; NUL already stripped
	let resolvedPath: string;
	try {
		resolvedPath = validatePathInCwd(arg);
	} catch (err) {
		const reason = err instanceof PathEscapeError ? err.message : String(err);
		return { output: `❌ ${reason}` };
	}

	if (!existsSync(resolvedPath)) {
		return { output: `❌ File not found: ${arg}` };
	}

	let dbSuccess: boolean | undefined;
	try {
		let sqlContent = readFileSync(resolvedPath, 'utf-8');

		// [SEC-S1] schemaName is already validated at .use time —
		// safe to interpolate here (double-quoted, no injection path)
		if (state.schemaName) {
			sqlContent = `SET search_path TO "${state.schemaName}", public;\n${sqlContent}`;
		}

		dbSuccess = false;
		const result = await state.dbConnection.executeRaw(sqlContent, []);

		if (result.error !== undefined) {
			return {
				output: `❌ Import failed: ${result.error}`,
				success: false,
				dbSuccess,
				error: result.error,
			};
		}
		dbSuccess = true;

		const rowInfo =
			result.rowCount !== undefined
				? ` (${result.rowCount} rows affected)`
				: '';
		const schemaInfo = state.schemaName ? ` (schema: ${state.schemaName})` : '';
		return {
			output: `✅ Imported: ${arg}${rowInfo}${schemaInfo}`,
			success: true,
			dbSuccess,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			output: `❌ Import failed: ${message}`,
			success: false,
			...(dbSuccess !== undefined && { dbSuccess }),
			error: message,
		};
	}
}

/** Split a text after its first word. The rest keeps its inner spaces. */
function splitFirstWord(text: string): [word: string, rest: string] {
	const trimmed = text.trim();
	const word = trimmed.split(/\s/, 1)[0] ?? '';
	return [word, trimmed.slice(word.length).trim()];
}

/** Errors on the format of the file, or on a target that COPY cannot write to. */
const LOAD_DETECT_SQLSTATES = new Set([
	'0A000', // feature_not_supported: row-level security
	'22007', // invalid_datetime_format
	'22P02', // invalid_text_representation
	'22P04', // bad_copy_file_format
	'42601', // syntax_error: a column without a name
	'42703', // undefined_column
	'42809', // wrong_object_type: a view
]);

/** Say why a load failed, and name the other reader when it may read the file. */
function loadErrorMessage(err: unknown): string {
	if (!(err instanceof Error)) return String(err);
	const { code, where } = err as { code?: unknown; where?: unknown };
	// "COPY employees, line 3, column hired: "…"": the text of the file is left out.
	const place = typeof where === 'string' ? where.split(': "')[0] : '';
	const message = place ? `${err.message} (${place})` : err.message;
	return err instanceof CsvParseError ||
		(typeof code === 'string' && LOAD_DETECT_SQLSTATES.has(code))
		? `${message}. For a file of another tool, or a view or a table that COPY refuses, use .load --detect`
		: message;
}

/** Load a file with one `COPY`: if PostgreSQL refuses a row, it inserts none. */
async function loadWithCopy(
	connection: DbConnection,
	table: string,
	target: string,
	filePath: string,
): Promise<DotCommandResult> {
	let dbSuccess: boolean | undefined;
	try {
		const columns = await readCopyCsvHeader(filePath);
		if (columns === undefined) {
			return { output: '⚠️ CSV file is empty — no rows to import' };
		}
		// COPY skips the header without reading it, so the names have to say where
		// each value goes.
		const columnList = columns
			.map((name) => `"${name.replaceAll('"', '""')}"`)
			.join(', ');
		dbSuccess = false;
		const rowCount = await connection.copyFrom(
			`COPY ${target} (${columnList}) FROM STDIN (FORMAT csv, HEADER, ENCODING 'UTF8')`,
			filePath,
		);
		return {
			output: `✅ Loaded ${rowCount} rows into ${table}`,
			success: true,
			dbSuccess: true,
		};
	} catch (err) {
		const error = loadErrorMessage(err);
		return {
			output: `❌ Load failed: ${error}`,
			success: false,
			...(dbSuccess !== undefined && { dbSuccess }),
			error,
		};
	}
}

async function handleLoad(
	arg: string,
	schema: LoadedSchema,
	state: BatchState,
): Promise<DotCommandResult> {
	const [firstWord, afterFirstWord] = splitFirstWord(arg);
	const detect = firstWord === '--detect';
	const [tableName, filePath] = detect
		? splitFirstWord(afterFirstWord)
		: [firstWord, afterFirstWord];

	if (!tableName || !filePath) {
		return { output: '❌ Usage: .load [--detect] <table> <file.csv>' };
	}

	if (!state.dbConnection) {
		return { output: '❌ .load requires database connection (--db)' };
	}

	// [SEC-S2] Validate table identifier before any SQL interpolation
	try {
		validateIdentifier(tableName, 'table');
	} catch (err) {
		const reason =
			err instanceof InvalidIdentifierError ? err.message : String(err);
		return { output: `❌ ${reason}` };
	}

	// [SEC-M2] Path containment for file argument
	let loadFilePath: string;
	try {
		loadFilePath = validatePathInCwd(filePath);
	} catch (err) {
		const reason = err instanceof PathEscapeError ? err.message : String(err);
		return { output: `❌ ${reason}` };
	}

	if (!existsSync(loadFilePath)) {
		return { output: `❌ File not found: ${filePath}` };
	}

	const schemaPrefix = state.schemaName ? `"${state.schemaName}".` : '';
	const target = `${schemaPrefix}"${tableName}"`;
	if (!detect) {
		return loadWithCopy(state.dbConnection, tableName, target, loadFilePath);
	}

	// Check schema for column hints (optional — table may exist only in DB)
	const loadTable = schema.model.tables.get(tableName);
	const schemaColumns = loadTable
		? loadTable.columns.map((c) => c.name)
		: undefined;

	let dbSuccess: boolean | undefined;
	try {
		const csvData = await parseCsvFile(loadFilePath, schemaColumns);

		if (csvData.rows.length === 0) {
			return { output: '⚠️ CSV file is empty — no rows to import' };
		}

		// Use CSV columns, optionally filtered to schema columns
		const csvColumns = [...csvData.format.columns];

		// [SEC-S2] Validate every CSV column name before SQL interpolation
		for (const col of csvColumns) {
			try {
				validateIdentifier(col, 'column');
			} catch (err) {
				const reason =
					err instanceof InvalidIdentifierError ? err.message : String(err);
				return {
					output: `❌ CSV header contains invalid column: ${reason}`,
				};
			}
		}

		const validColumns = schemaColumns
			? csvColumns.filter((c) => schemaColumns.includes(c))
			: csvColumns;
		if (validColumns.length === 0) {
			return {
				output: `❌ No matching columns found in CSV: ${csvColumns.join(', ')}`,
			};
		}

		// Batch insert (100 rows per batch to avoid parameter limit)
		const BATCH_SIZE = 100;
		let totalInserted = 0;

		for (let i = 0; i < csvData.rows.length; i += BATCH_SIZE) {
			const batch = csvData.rows.slice(i, i + BATCH_SIZE);
			const params: unknown[] = [];
			const valueRows: string[] = [];

			for (const row of batch) {
				const placeholders: string[] = [];
				for (const col of validColumns) {
					params.push(row[col] ?? null);
					placeholders.push(`$${params.length}`);
				}
				valueRows.push(`(${placeholders.join(', ')})`);
			}

			const quotedCols = validColumns.map((c) => `"${c}"`).join(', ');
			const sql = `INSERT INTO ${target} (${quotedCols}) VALUES ${valueRows.join(', ')}`;

			dbSuccess = false;
			const result = await state.dbConnection.executeRaw(sql, params);
			if (result.error !== undefined) {
				return {
					output: `❌ Insert failed in the batch that starts at row ${i + 1}: ${result.error}`,
					success: false,
					dbSuccess,
					error: result.error,
				};
			}
			dbSuccess = true;
			totalInserted += result.rowCount;
		}

		const formatInfo = `separator: '${csvData.format.separator === '\t' ? '\\t' : csvData.format.separator}', header: ${csvData.format.hasHeader ? 'yes' : 'no'}`;
		return {
			output: `✅ Loaded ${totalInserted} rows into ${tableName} (${formatInfo})`,
			success: true,
			dbSuccess: true,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			output: `❌ Load failed: ${message}`,
			success: false,
			...(dbSuccess !== undefined && { dbSuccess }),
			error: message,
		};
	}
}

async function handleDump(
	arg: string,
	schema: LoadedSchema,
	state: BatchState,
): Promise<DotCommandResult> {
	const [dumpTableName, dumpFilePath] = splitFirstWord(arg);

	if (!dumpTableName || !dumpFilePath) {
		return { output: '❌ Usage: .dump <table> <file.csv>' };
	}

	if (!state.dbConnection) {
		return { output: '❌ .dump requires database connection (--db)' };
	}

	// [SEC-S2] Validate table identifier before any SQL interpolation
	try {
		validateIdentifier(dumpTableName, 'table');
	} catch (err) {
		const reason =
			err instanceof InvalidIdentifierError ? err.message : String(err);
		return { output: `❌ ${reason}` };
	}

	// Verify table exists in schema
	const dumpTable = schema.model.tables.get(dumpTableName);
	if (!dumpTable) {
		return { output: `❌ Table not found: ${dumpTableName}` };
	}

	// [SEC-M2] Path containment for output file
	let resolvedDumpPath: string;
	try {
		resolvedDumpPath = validatePathInCwd(dumpFilePath);
	} catch (err) {
		const reason = err instanceof PathEscapeError ? err.message : String(err);
		return { output: `❌ ${reason}` };
	}

	const schemaPrefix = state.schemaName ? `"${state.schemaName}".` : '';
	let dbSuccess: boolean | undefined;
	let directory: string | undefined;
	try {
		// The rows go through a temporary file, so that an earlier file stays as it
		// was when PostgreSQL refuses the dump.
		directory = await mkdtemp(join(tmpdir(), 'dbsp-dump-'));
		const temporaryPath = join(directory, 'rows.csv');
		const file = await open(temporaryPath, 'w');
		let fileError: unknown;
		let rowCount: number;
		try {
			dbSuccess = false;
			rowCount = await state.dbConnection.copyTo(
				`COPY (SELECT * FROM ${schemaPrefix}"${dumpTableName}") TO STDOUT (FORMAT csv, HEADER, ENCODING 'UTF8')`,
				async (chunk) => {
					if (fileError !== undefined) return;
					try {
						await file.appendFile(chunk);
					} catch (err) {
						fileError = err;
					}
				},
			);
			dbSuccess = true;
		} finally {
			await file.close();
		}
		if (fileError !== undefined) throw fileError;
		await pipeline(
			createReadStream(temporaryPath),
			createWriteStream(resolvedDumpPath),
		);

		return {
			output: `✅ Dumped ${rowCount} rows from ${dumpTableName} to ${dumpFilePath}`,
			success: true,
			dbSuccess,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			output: `❌ Dump failed: ${message}`,
			success: false,
			...(dbSuccess !== undefined && { dbSuccess }),
			error: message,
		};
	} finally {
		if (directory) await rm(directory, { recursive: true, force: true });
	}
}

function handleExit(): DotCommandResult {
	return { output: 'Exiting...' };
}

// ============================================================================
// Dispatch Table
// ============================================================================

const DOT_COMMAND_HANDLERS: Map<string, DotCommandHandler> = new Map([
	['.help', handleHelp],
	['.tables', handleTables],
	['.schema', handleSchema],
	['.relations', handleRelations],
	['.use', handleUse],
	['.exec', handleExec],
	['.natural', handleNatural],
	['.sql', handleSql],
	['.explain', handleExplain],
	['.parse', handleParse],
	['.output', handleOutput],
	['.begin', handleBegin],
	['.commit', handleCommit],
	['.rollback', handleRollback],
	['.import', handleImport],
	['.load', handleLoad],
	['.dump', handleDump],
	['.exit', handleExit],
	['.quit', handleExit], // alias — same handler instance
]);

// ============================================================================
// Dot Command Processor
// ============================================================================

/**
 * Process a dot command (async to support .import)
 * Uses the loaded schema for dot-command metadata.
 * @internal - Exported for testing
 */
export async function processDotCommand(
	input: string,
	schema: LoadedSchema,
	state: BatchState,
): Promise<DotCommandResult> {
	const [name, rest] = splitFirstWord(input);
	const command = name.toLowerCase();
	// [SEC-M2] Strip NUL bytes from arg before any use
	const arg = rest.replace(/\0/g, '');

	const handler = DOT_COMMAND_HANDLERS.get(command);
	if (!handler) {
		return { output: `❌ Unknown command: ${command}` };
	}
	return handler(arg, schema, state);
}
