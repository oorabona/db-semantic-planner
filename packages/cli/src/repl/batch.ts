/**
 * CLI-022: Batch Mode for REPL
 *
 * Executes queries from files or command line without interactive UI.
 * Shares input, output and assertions across database sessions.
 */

import { readFileSync } from 'node:fs';
import type { IntentSummary } from '@dbsp/core';
import type { LoadedSchema } from '@dbsp/types';
import {
	parseAssertionFile,
	validateAssertionBlocks,
} from './assertion-parser.js';
import { type AssertionSummary, runAssertions } from './assertion-runner.js';
import { type BatchStatement, readStatements } from './batch-internals.js';
import type { EngineEvent } from './engine/engine-types.js';
import { ReplEngine } from './engine/repl-engine.js';
import { formatOutput } from './output-formatter.js';
import { describeStep, SEQUENCE_NOTE } from './program-statements.js';
import { presentSqliteRow } from './sqlite-presentation.js';
import type { QueryResult } from './types.js';

export interface BatchModeOptions {
	queries: string[];
	schema: LoadedSchema;
	schemaPath: string;
	format: 'text' | 'json';
	databaseUrl?: string;
	sqlite?: { readonly path: string | undefined };
	/** DEMO-E2E: Path to assertion file (.assert.dbsp) */
	assertFile?: string;
	/** DB column casing (intuitive: describes what the DB looks like). */
	dbCasing?: 'snake_case' | 'camelCase' | 'preserve';
}

/**
 * What became of a statement.
 *   executed: the database, or the REPL for a dot command, ran it
 *   compiled: it was compiled and not sent to the database
 *   failed:   it could not be read, compiled or executed
 *   not-run:  the batch ended before it
 */
export type BatchStatus = 'executed' | 'compiled' | 'failed' | 'not-run';

export interface BatchResult {
	query: string;
	status: BatchStatus;
	/** Successful query compilation or completion of a dot command. */
	success: boolean;
	/** Outcome of a database execution attempt, when one occurred. */
	dbSuccess?: boolean;
	output?: string;
	sql?: string;
	params?: readonly unknown[];
	/** Every statement of a program that writes: `sql` is the last one. */
	sequence?: QueryResult['sequence'];
	error?: string;
	/** The statement ran, but the result could not be formatted. */
	presentationError?: string;
	type: 'command' | 'query' | 'mutation';
	/** Execution of the NQL program is awaiting a trailing bang. */
	requiresConfirmation?: true;
	/** Row count from DB execution (for db.* assertions) */
	rowCount?: number;
	/** Confirmed SQLite changes, separate from the final row count. */
	affectedRows?: number;
	/** Column names from DB result (for db.column.exists) */
	columns?: string[];
	/** Row data from DB result (for db.value.equals) */
	rows?: unknown[];
	/** Intent summary for intent.* assertions */
	intent?: IntentSummary;
}

/** Statement results and assertions for a completed batch. */
export interface BatchExecutionResult {
	results: BatchResult[];
	assertionSummary?: AssertionSummary | undefined;
	/** The batch ended in a transaction whose writes PostgreSQL rolled back. */
	uncommittedWrites?: true;
}

// Re-export BatchState type for dot-commands compatibility
export type { BatchState } from './dot-commands.js';
// Re-export processDotCommand from dot-commands (used by batch.test.ts)
export { processDotCommand } from './dot-commands.js';

/**
 * Map collected engine events to a BatchResult for a single query.
 *
 * Event patterns:
 *   NQL success:  query-result → [execution-result]
 *   NQL error:    query-result (with .error)
 *   Raw SQL:      query-result → [execution-result]
 *   Dot command:  info | error [+ state-change]
 *
 * @internal Exported for unit testing — not part of the public API.
 */
export function mapEventsToBatchResult(
	query: string,
	events: EngineEvent[],
	outputMode: 'json' | 'table' | 'csv',
	reportAffectedRows = false,
): BatchResult {
	// A statement that fails after its compilation emits a second query result.
	const queryResultEvent =
		events.find(
			(e) => e.type === 'query-result' && e.result.error !== undefined,
		) ?? events.find((e) => e.type === 'query-result');
	const execResultEvent = events.find((e) => e.type === 'execution-result');
	const infoEvent = events.find((e) => e.type === 'info');
	const errorEvent = events.find((e) => e.type === 'error');

	// --- Query result (NQL or raw SQL) ---
	if (queryResultEvent?.type === 'query-result') {
		const qr = queryResultEvent.result;

		// Compilation error
		if (qr.error !== undefined) {
			return {
				query,
				status: 'failed',
				success: false,
				error: qr.error,
				output: qr.error,
				type: 'query',
			};
		}

		// A program can write while its last statement reads rows.
		const resultType: 'query' | 'mutation' =
			qr.hasWrites ||
			(qr.intent &&
				qr.intent.type !== 'query' &&
				qr.intent.type !== 'setOperation')
				? 'mutation'
				: 'query';

		// Build output text (compile-only display)
		const opLabel = qr.plan?.strategy ?? 'QUERY';
		const outputLines = [`[${opLabel}]`, '', 'SQL:'];
		if (reportAffectedRows && qr.requiresConfirmation)
			outputLines.unshift('DRY-RUN (add ! to execute)');
		const showStatement = ({
			sql,
			params,
		}: Pick<QueryResult, 'sql' | 'params'>) => {
			outputLines.push(sql);
			if (params.length > 0)
				outputLines.push(
					'',
					`Parameters: [${params.map((p) => JSON.stringify(p)).join(', ')}]`,
				);
		};
		const { sequence } = qr;
		if (sequence === undefined) showStatement(qr);
		else {
			for (const [index, step] of sequence.entries()) {
				outputLines.push(`${describeStep(sequence, index)}:`);
				showStatement(step);
				outputLines.push('');
			}
			outputLines.push(SEQUENCE_NOTE);
		}

		const base: BatchResult = {
			query,
			status: 'compiled',
			success: true,
			output: outputLines.join('\n'),
			sql: qr.sql,
			params: qr.params,
			...(sequence && { sequence }),
			type: resultType,
			...(qr.requiresConfirmation && {
				requiresConfirmation: qr.requiresConfirmation,
			}),
			...(qr.intent && { intent: qr.intent }),
		};
		if (qr.boundParameters !== undefined)
			Object.defineProperty(base, 'boundParameters', {
				value: qr.boundParameters,
			});

		// Augment with execution result if present
		if (execResultEvent?.type === 'execution-result') {
			const er = execResultEvent.result;

			if (er.error !== undefined) {
				// Keep the successful compilation and record the execution failure.
				base.status = 'failed';
				base.dbSuccess = false;
				base.error = `Database error: ${er.error}`;
				base.output = `❌ Error: Database error: ${er.error}`;
			} else {
				base.status = 'executed';
				base.dbSuccess = true;
				base.rowCount = er.rowCount;
				base.columns = er.columns;
				if (reportAffectedRows && er.affectedRows !== undefined)
					base.affectedRows = er.affectedRows;
				const receiptLines = [
					...outputLines,
					'',
					`Rows: ${er.rowCount}`,
					...(base.affectedRows !== undefined
						? [`Affected rows: ${base.affectedRows}`]
						: []),
				];
				try {
					const rows = reportAffectedRows
						? er.rows.map(presentSqliteRow)
						: er.rows;
					const rendered = formatOutput(rows, er.columns, outputMode, er);
					base.rows = rows;
					base.output = [...receiptLines, rendered].join('\n');
				} catch (error) {
					if (!reportAffectedRows) throw error;
					const message =
						error instanceof Error ? error.message : String(error);
					base.presentationError = `Executed, the result cannot be shown: ${message}`;
					base.output = [...receiptLines, base.presentationError].join('\n');
				}
			}
		}

		return base;
	}

	// --- Dot command (info/error events) ---
	const commandEvent = errorEvent ?? infoEvent;
	if (commandEvent) {
		return {
			query,
			status:
				commandEvent.type === 'error' || commandEvent.dbSuccess === false
					? 'failed'
					: 'executed',
			success: commandEvent.type === 'info',
			...(commandEvent.type === 'error' && { error: commandEvent.message }),
			output: commandEvent.message,
			type: 'command',
			...(commandEvent.dbSuccess !== undefined && {
				dbSuccess: commandEvent.dbSuccess,
			}),
		};
	}

	if (events.length === 0) {
		const error = 'The statement ended without a result.';
		return {
			query,
			status: 'failed',
			success: false,
			error,
			output: error,
			type: 'query',
		};
	}

	// Fallback: events we don't map (exit, clear, show-panel, etc.)
	return {
		query,
		status: 'executed',
		success: true,
		output: '',
		type: 'command',
	};
}

function resultOfUnsubmitted({ text, error }: BatchStatement): BatchResult {
	return {
		query: text,
		status: error === undefined ? 'not-run' : 'failed',
		success: false,
		...(error !== undefined && { error }),
		output: error ?? '',
		type: text.startsWith('.') ? 'command' : 'query',
	};
}

/**
 * Core batch execution logic — runs queries and optional assertions,
 * returning structured results without printing or calling process.exit().
 *
 * All input is routed through ReplEngine.submit() for a single processing path.
 */
async function openPostgresBatch({
	schema,
	schemaPath,
	databaseUrl,
	dbCasing,
}: BatchModeOptions): Promise<ReplEngine> {
	// Create engine with same config as interactive REPL
	const engine = new ReplEngine({
		schema,
		schemaPath,
		...(databaseUrl && { databaseUrl }),
		...(dbCasing && { dbCasing }),
		initialExecMode: !!databaseUrl,
	});

	// Initialize (connects to DB if configured)
	// Suppress init events (connection messages) — batch doesn't display them
	const initEvents: EngineEvent[] = [];
	const unsubInit = engine.on((e) => initEvents.push(e));
	await engine.init();
	unsubInit();

	// Check for DB connection failure during init (typed event check)
	const initError = initEvents.find((e) => e.type === 'init-error');
	if (initError) {
		await engine.destroy();
		throw new Error(`Database connection failed: ${initError.message}`);
	}
	return engine;
}

function parseBatchAssertions(
	assertFile: string,
	assertionQueries: string[],
): Parameters<typeof runAssertions>[0] {
	let assertContent: string;
	try {
		assertContent = readFileSync(assertFile, 'utf-8');
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Failed to read assertion file: ${assertFile} — ${message}`,
		);
	}
	const parseResult = parseAssertionFile(assertContent);

	if (parseResult.errors.length > 0) {
		const errorMessages = parseResult.errors
			.map((err) => `Line ${err.line}: ${err.message}`)
			.join('\n');
		throw new Error(`Assertion file parse errors:\n${errorMessages}`);
	}

	const validationErrors = validateAssertionBlocks(
		parseResult.blocks,
		assertionQueries.length,
		assertionQueries,
	);
	if (validationErrors.length > 0) {
		const errorMessages = validationErrors
			.map((err) => `Line ${err.line}: ${err.message}`)
			.join('\n');
		throw new Error(`Assertion validation errors:\n${errorMessages}`);
	}

	return parseResult.blocks;
}

export async function executeBatch(
	options: BatchModeOptions,
): Promise<BatchExecutionResult> {
	const { queries, schema, databaseUrl, assertFile } = options;
	const statements = readStatements(queries);
	const assertionQueries = statements.map(({ text }) => text);
	const sqlite =
		options.sqlite &&
		(await (
			await import('./sqlite-batch.js')
		).openSqliteSession(options.sqlite.path, schema.model, 'batch'));
	const engine =
		sqlite === undefined ? await openPostgresBatch(options) : undefined;
	let assertionBlocks: Parameters<typeof runAssertions>[0] | undefined;

	const results: BatchResult[] = [];
	// Track output mode from engine state for formatting
	let outputMode: 'json' | 'table' | 'csv' =
		engine?.getState().outputMode ?? 'json';

	let uncommittedWrites = false;
	// Running the rest of an input that cannot be read could execute the second
	// half of a cut statement on its own.
	const readable = statements.every(({ error }) => error === undefined);

	try {
		if (assertFile)
			assertionBlocks = parseBatchAssertions(assertFile, assertionQueries);
		for (const { text } of readable ? statements : []) {
			const events: EngineEvent[] = [];
			if (sqlite) {
				events.push(...(await sqlite.submit(text)));
			} else if (engine) {
				const unsub = engine.on((e) => {
					events.push(e);
					// Track output mode changes from .output command
					if (e.type === 'state-change') {
						outputMode = e.state.outputMode ?? outputMode;
					}
				});
				try {
					await engine.submit(text);
				} finally {
					unsub();
				}
			}
			results.push(
				mapEventsToBatchResult(text, events, outputMode, sqlite !== undefined),
			);

			// '.exit' and '.quit' end the batch.
			if (events.some((e) => e.type === 'exit')) {
				break;
			}
			// The rest would run without the settings that the batch gave the session.
			if (engine?.connectionReplaced) break;
		}
		uncommittedWrites = (await engine?.mayHoldUncommittedWrites()) ?? false;
	} finally {
		await sqlite?.close();
		await engine?.destroy();
	}

	// Selectors count statements, and those that ran come first.
	const assertionSummary = assertionBlocks
		? runAssertions(
				assertionBlocks,
				results,
				assertionQueries,
				!!databaseUrl || options.sqlite?.path !== undefined,
				...(sqlite ? ([{ requireObservedDatabaseResult: true }] as const) : []),
			)
		: undefined;

	return {
		results: [
			...results,
			...statements.slice(results.length).map(resultOfUnsubmitted),
		],
		assertionSummary,
		...(uncommittedWrites && { uncommittedWrites }),
	};
}

const UNCOMMITTED_WRITES =
	'The input ended in an open transaction: PostgreSQL rolled back any write it held. End it with .commit or .rollback, or with !COMMIT or !ROLLBACK if !BEGIN opened it.';

export async function runBatchMode(options: BatchModeOptions): Promise<void> {
	const { format } = options;

	let execution: BatchExecutionResult;
	try {
		execution = await executeBatch(options);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// EH-11: In JSON mode, errors go to stdout as JSON (not plain text to stderr)
		if (format === 'json') {
			console.log(JSON.stringify({ error: message, status: 'error' }));
		} else {
			console.error(`❌ ${message}`);
		}
		process.exit(1);
	}

	const { results, assertionSummary, uncommittedWrites } = execution;
	const count = (status: BatchStatus): number =>
		results.filter((r) => r.status === status).length;
	const summary = {
		executed: count('executed'),
		compiled: count('compiled'),
		failed: count('failed'),
		notRun: count('not-run'),
	};

	// Output results in text format
	if (format === 'text') {
		for (const result of results) {
			console.log(`\n> ${result.query}`);
			if (result.status === 'not-run') {
				console.log('Not run: the batch ended before this statement.');
			} else if (result.success) {
				console.log(result.output);
				if (result.status === 'compiled') {
					console.log('\nCompiled only: not sent to the database.');
				}
			} else {
				console.error(
					result.error ? `❌ Error: ${result.error}` : result.output,
				);
			}
		}
	}

	// Output assertion results in text format
	if (assertionSummary && format === 'text') {
		console.log('\n─────────────────────────────────');
		console.log('ASSERTION RESULTS');
		console.log('─────────────────────────────────');

		for (const qResult of assertionSummary.results) {
			const icon = qResult.passed ? '✅' : '❌';
			console.log(
				`\n${icon} Query ${qResult.queryIndex}: ${qResult.query.slice(0, 50)}${qResult.query.length > 50 ? '...' : ''}`,
			);

			for (const assertion of qResult.assertions) {
				if (assertion.skipped) {
					console.log(
						`  ⏭ ${assertion.type} (skipped: ${assertion.skipReason})`,
					);
				} else if (assertion.passed) {
					console.log(`  ✓ ${assertion.type}`);
				} else {
					// Vitest-style expected vs actual output
					console.log(`  ✗ ${assertion.type}`);
					console.log('');
					console.log(`    Expected: ${JSON.stringify(assertion.expected)}`);
					if (assertion.actual !== undefined) {
						const actualStr =
							typeof assertion.actual === 'string'
								? assertion.actual
								: JSON.stringify(assertion.actual);
						console.log(`    Actual:   ${actualStr}`);
					} else if (assertion.message) {
						console.log(`    ${assertion.message}`);
					}
					console.log('');
				}
			}
		}

		console.log('\n─────────────────────────────────');
		console.log(
			`Summary: ${assertionSummary.passed}/${assertionSummary.total} passed`,
		);
		if (assertionSummary.failed > 0) {
			console.log(`         ${assertionSummary.failed} FAILED`);
		}
		if (assertionSummary.skipped > 0) {
			console.log(`         ${assertionSummary.skipped} skipped (no DB)`);
		}
		console.log('─────────────────────────────────');
	}

	// Output in JSON format (all at once)
	if (format === 'json') {
		const output: {
			queries: BatchResult[];
			summary: typeof summary;
			error?: string;
			assertions?: AssertionSummary;
		} = {
			queries: results,
			summary,
			...(uncommittedWrites && { error: UNCOMMITTED_WRITES }),
		};
		if (assertionSummary) {
			output.assertions = assertionSummary;
		}
		console.log(JSON.stringify(output, null, 2));
	}

	if (format === 'text') {
		if (uncommittedWrites) console.error(`\n❌ ${UNCOMMITTED_WRITES}`);
		console.log(
			`\nStatements: ${summary.executed} executed, ${summary.compiled} compiled only, ${summary.failed} failed, ${summary.notRun} not run`,
		);
	}

	const failed =
		summary.failed > 0 ||
		uncommittedWrites === true ||
		(assertionSummary !== undefined && assertionSummary.failed > 0);
	if (failed) {
		// A forced exit can discard reports queued on piped output streams.
		await Promise.all(
			[process.stdout, process.stderr].map(
				(stream) =>
					new Promise<void>((resolve) => stream.write('', () => resolve())),
			),
		);
		process.exit(1);
	}
}
