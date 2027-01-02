/**
 * @module dot-commands
 * Interactive REPL dot-command processing (`.tables`, `.schema`, `.exec`, etc.).
 *
 * Extracted from batch.ts for SRP (Phase 5.5).
 */

import { existsSync, readFileSync } from 'node:fs';
import type { CsvOptions, ModelIR } from '@dbsp/core';
import {
	InvalidIdentifierError,
	validateIdentifier,
} from '../utils/identifier-validation.js';
import {
	PathEscapeError,
	validatePathInCwd,
} from '../utils/path-containment.js';
import type { LoadedSchema } from '../utils/schema-loader.js';
import type { DbConnection, TransferConnection } from './db-connection.js';
import type { EngineEvent } from './engine/engine-types.js';
import type { NqlCompileOptions } from './nql-executor.js';
import {
	isInvalidOperation,
	openSource,
	readBytes,
	TransferFailure,
	writeDump,
} from './transfer.js';
import type { QueryMode } from './types.js';

/** Shared state interface used by dot-commands and batch mode. */
export interface BatchState {
	connected?: boolean;
	mode: QueryMode;
	execEnabled: boolean;
	schemaName: string | undefined;
	dbConnection: DbConnection | undefined;
	/** The transfers of a SQLite session, which has no `dbConnection`. */
	sqliteTransfers?: TransferConnection | undefined;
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

export const SQLITE_UNAVAILABLE_DOT_COMMANDS: ReadonlySet<string> = new Set([
	'.aliasing',
	'.begin',
	'.commit',
	'.dialect',
	'.explain',
	'.import',
	'.output',
	'.parse',
	'.plan',
	'.rollback',
	'.split',
	'.strategy',
	'.table',
	'.use',
]);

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
	const missingDb =
		key === 'execEnabled' && !(state.connected ?? !!state.dbConnection);

	if (arg === 'on') {
		if (missingDb) {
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
	if (missingDb) {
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
	/** A temporary file that the command leaves, named in `output`. */
	leftFile?: string;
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
  .load [options] <table> <file> - Insert the rows of a CSV file into a table
  .dump [options] <table> <file> - Write the rows of a table to a CSV file
                      (options: ${TRANSFER_OPTIONS})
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

const IMPORT_PATH =
	'the search_path of the session is now the one of this import. To go back to the one of the connection: !RESET search_path';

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
		const { refusals } = state.dbConnection;
		const result = await state.dbConnection.executeRaw(sqlContent, []);

		if (result.error !== undefined) {
			// An error undoes the SET, unless the file had committed before.
			const note =
				state.schemaName && state.dbConnection.refusals === refusals
					? `\nIf the file committed before the error, ${IMPORT_PATH}`
					: '';
			return {
				output: `❌ Import failed: ${result.error}${note}`,
				success: false,
				dbSuccess,
				error: result.error,
			};
		}
		dbSuccess = true;

		const rowInfo =
			result.affectedRows !== undefined
				? ` (${result.affectedRows} rows affected)`
				: '';
		const schemaInfo = state.schemaName
			? ` (schema: ${state.schemaName})\nNote: ${IMPORT_PATH}`
			: '';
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

// The options of `.dump` and `.load` that take a value.
const VALUE_OPTIONS: ReadonlyMap<string, 'delimiter' | 'quote' | 'nullText'> =
	new Map([
		['--delimiter', 'delimiter'],
		['--quote', 'quote'],
		['--null-text', 'nullText'],
	]);

/** The options of `.dump` and `.load`, for a help or a refusal. */
export const TRANSFER_OPTIONS =
	'--delimiter <character>, --quote <character>, --null-text <text>, --no-header';

function refusal(reason: string): DotCommandResult {
	return { output: `❌ ${reason}`, success: false, error: reason };
}

/** Read the options before the table. Gives the reason when one is refused. */
function readTransferOptions(
	arg: string,
): { options: CsvOptions; rest: string } | string {
	const options: { -readonly [Name in keyof CsvOptions]: CsvOptions[Name] } =
		{};
	let rest = arg;
	for (;;) {
		const [word, after] = splitFirstWord(rest);
		if (!word.startsWith('--')) return { options, rest };
		const name = VALUE_OPTIONS.get(word);
		if (name === undefined && word !== '--no-header')
			return `Unknown option: ${word}`;
		if (options[name ?? 'header'] !== undefined)
			return `${word} is given twice`;
		rest = after;
		if (name === undefined) {
			options.header = false;
			continue;
		}
		const [value, afterValue] = splitFirstWord(after);
		if (!value || value.startsWith('--')) return `${word} needs a value`;
		options[name] = name === 'delimiter' && value === '\\t' ? '\t' : value;
		rest = afterValue;
	}
}

/** What `.dump` and `.load` read of a session. */
type TransferState = Pick<
	BatchState,
	'dbConnection' | 'sqliteTransfers' | 'schemaName' | 'dbCasing'
>;

interface Transfer {
	readonly connection: TransferConnection;
	readonly sqlite: boolean;
	readonly options: CsvOptions;
	readonly table: string;
	/** The table with its schema, for the messages. */
	readonly shownTable: string;
	readonly columns: readonly string[];
	/** The path that the user wrote, and the one to open. */
	readonly file: string;
	readonly path: string;
	readonly scope: NqlCompileOptions;
}

function readTransfer(
	command: '.dump' | '.load',
	arg: string,
	{ model }: Pick<LoadedSchema, 'model'>,
	state: TransferState,
): Transfer | DotCommandResult {
	const read = readTransferOptions(arg);
	if (typeof read === 'string')
		return refusal(`${read}\nOptions: ${TRANSFER_OPTIONS}`);
	const [table, file] = splitFirstWord(read.rest);
	if (!table || !file)
		return refusal(
			`Usage: ${command} [options] <table> <file>\nOptions: ${TRANSFER_OPTIONS}`,
		);
	const sqlite = state.sqliteTransfers !== undefined;
	const connection = state.sqliteTransfers ?? state.dbConnection;
	if (!connection)
		return refusal(`${command} requires database connection (--db)`);
	if (typeof connection.runTransfer !== 'function')
		return refusal(
			`${command} requires a database connection that has runTransfer()`,
		);
	const declared = model.tables.get(table);
	if (!declared) return refusal(`Table not found: ${table}`);
	try {
		return {
			connection,
			sqlite,
			options: read.options,
			table,
			shownTable: `${sqlite ? 'main' : (state.schemaName ?? 'public')}.${table}`,
			columns: declared.columns.map(({ name }) => name),
			file,
			// [SEC-M2] Path containment for file argument
			path: validatePathInCwd(file),
			scope: {
				...(state.schemaName !== undefined && {
					schemaName: state.schemaName,
				}),
				...(state.dbCasing !== undefined && { dbCasing: state.dbCasing }),
			},
		};
	} catch (err) {
		return refusal(err instanceof Error ? err.message : String(err));
	}
}

function failedTransfer(
	command: '.dump' | '.load',
	failure: unknown,
	...notes: string[]
): DotCommandResult {
	const reason = failure instanceof Error ? failure.message : String(failure);
	const error = [reason, ...notes].join('\n');
	return {
		output: `❌ ${command} failed: ${error}`,
		success: false,
		error,
		...(failure instanceof TransferFailure &&
			failure.byDatabase && { dbSuccess: false }),
	};
}

async function handleLoad(
	arg: string,
	schema: Pick<LoadedSchema, 'model'>,
	state: TransferState,
): Promise<DotCommandResult> {
	const transfer = readTransfer('.load', arg, schema, state);
	if ('output' in transfer) return transfer;
	const { connection, sqlite, options, table, file } = transfer;
	let allRead = false;
	try {
		const rowCount = await connection.runTransfer(async (session) => {
			await session.refuseOwnFile?.(transfer.path, file);
			session.assertOpen();
			const source = await openSource(transfer.path, file);
			async function* bytes() {
				yield* readBytes(source, file);
				allRead = true;
			}
			try {
				return await session.onTable(
					schema.model,
					table,
					transfer.scope,
					(helpers) => helpers.importCsv(bytes(), options),
				);
			} finally {
				// A read of a source that stays silent holds it open.
				void source.close().catch(() => undefined);
			}
		});
		return {
			output: `✅ Loaded ${rowCount} rows into ${transfer.shownTable}`,
			success: true,
			dbSuccess: true,
		};
	} catch (err) {
		const notes: string[] = [];
		if (err instanceof TransferFailure) {
			const { where } = (err.cause ?? {}) as { readonly where?: string };
			if (where) notes.push(where);
			if (where && options.header !== false)
				notes.push(
					`Any ${sqlite ? 'record' : 'COPY line'} number above is counted after the header.`,
				);
			if (err.unanswered && allRead)
				notes.push(
					`${sqlite ? 'SQLite' : 'PostgreSQL'} did not confirm the load: its rows may be in the table. Look at the table before you load the file again.`,
				);
			if (!err.byDatabase && isInvalidOperation(err.cause))
				notes.push(
					`Columns of ${table}: ${transfer.columns.join(', ')}`,
					`Options: ${TRANSFER_OPTIONS}`,
				);
		}
		return failedTransfer('.load', err, ...notes);
	}
}

async function handleDump(
	arg: string,
	schema: Pick<LoadedSchema, 'model'>,
	state: TransferState,
): Promise<DotCommandResult> {
	const transfer = readTransfer('.dump', arg, schema, state);
	if ('output' in transfer) return transfer;
	const { connection, options, table, file, columns } = transfer;
	try {
		const { rowCount, failure, left } = await connection.runTransfer(
			async ({ onTable, assertOpen, refuseOwnFile }) => {
				await refuseOwnFile?.(transfer.path, file);
				assertOpen();
				return writeDump(
					transfer.path,
					file,
					(write) =>
						onTable(schema.model, table, transfer.scope, async (helpers) => {
							const rows = helpers.exportCsv(options);
							for await (const chunk of rows) await write(chunk);
							return rows.rowCount ?? 0;
						}),
					assertOpen,
				);
			},
		);
		const leftFile = left && { leftFile: left.path };
		// The database has confirmed the export, whatever becomes of the file.
		const confirmed = rowCount !== undefined && { dbSuccess: true };
		if (failure !== undefined)
			return {
				...failedTransfer('.dump', failure, ...(left ? [left.note] : [])),
				...confirmed,
				...leftFile,
			};
		return {
			output: `✅ Dumped ${rowCount} rows, ${columns.length} columns from ${transfer.shownTable} to ${file}${left ? `\n⚠️ ${left.note}` : ''}`,
			success: true,
			...confirmed,
			...leftFile,
		};
	} catch (err) {
		return failedTransfer('.dump', err);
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

function readDotCommand(input: string): { command: string; arg: string } {
	const [name, rest] = splitFirstWord(input);
	// [SEC-M2] Strip NUL bytes from arg before any use
	return { command: name.toLowerCase(), arg: rest.replace(/\0/g, '') };
}

/** Run `.dump` or `.load`. Gives `undefined` for another command. */
export async function processTransferCommand(
	input: string,
	model: ModelIR,
	state: TransferState,
): Promise<DotCommandResult | undefined> {
	const { command, arg } = readDotCommand(input);
	if (command === '.dump') return handleDump(arg, { model }, state);
	if (command === '.load') return handleLoad(arg, { model }, state);
	return undefined;
}

/** What a session tells of a dot command. */
export function dotCommandEvent(result: DotCommandResult): EngineEvent {
	// A handler that does not give `success` says a failure by an error or by
	// the ❌ at the start of its output.
	const isFailure =
		result.success === undefined
			? !!result.error || result.output.startsWith('❌')
			: !result.success;
	return {
		type: isFailure ? 'error' : 'info',
		message: result.output,
		...(result.dbSuccess !== undefined && { dbSuccess: result.dbSuccess }),
		...(result.leftFile !== undefined && { leftFile: result.leftFile }),
	};
}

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
	const { command, arg } = readDotCommand(input);
	const handler = DOT_COMMAND_HANDLERS.get(command);
	if (!handler) {
		return { output: `❌ Unknown command: ${command}` };
	}
	return handler(arg, schema, state);
}
