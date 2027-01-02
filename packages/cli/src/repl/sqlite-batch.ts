import type { BigIntStats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createRequire, findPackageJSON } from 'node:module';
import { basename, dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { TableDDL } from '@dbsp/core';
import type { Adapter, ModelIR } from '@dbsp/types';
import {
	existingSqliteFile,
	loadProjectSqliteAdapter,
	SQLITE_ADAPTER_PACKAGE,
} from '../utils/sqlite-database.js';
import { isExitCommand } from './batch-internals.js';
import type {
	ExecutionResult,
	TransferConnection,
	TransferSession,
} from './db-connection.js';
import { dotCommandEvent, processTransferCommand } from './dot-commands.js';
import type { EngineEvent } from './engine/engine-types.js';
import { readNqlConfirmation } from './mode-escape.js';
import { describeNqlStatement } from './nql-executor.js';
import {
	presentSqliteValue,
	sqliteErrorMessage,
} from './sqlite-presentation.js';
import {
	FileFailure,
	failureOf,
	firstFailure,
	isInvalidOperation,
	TransferFailure,
} from './transfer.js';
import type { QueryResult } from './types.js';

interface SqliteBatchAdapter {
	openSqliteDatabase(path: string): DatabaseSync;
	createSqliteAdapter(
		database: DatabaseSync,
		options: {
			readonly onEmptyResultColumns: (columns: readonly string[]) => void;
			readonly storedDates: true;
		},
	): SqliteNativeAdapter;
	createSqliteAdapter(
		path: string,
		options: {
			readonly existingOnly: true;
			readonly onEmptyResultColumns: (columns: readonly string[]) => void;
			readonly storedDates: true;
		},
	): SqliteSessionAdapter;
	createSqliteCompileOnlyAdapter(): Adapter;
}

interface SqliteNativeAdapter extends Adapter {
	executeRawStatement<T>(
		sql: string,
		parameters?: readonly unknown[],
	): Promise<{
		rows: T[];
		columns?: readonly string[];
		columnValues?: unknown[][];
	}>;
}

interface SqliteSessionAdapter extends SqliteNativeAdapter {
	close(): Promise<void>;
}

type SqliteBatchCore = Pick<
	typeof import('@dbsp/core'),
	'createHookManager' | 'createOrm' | 'nqlRaw'
>;

async function loadSqliteBatchDependencies(interactive: boolean) {
	const { driver, entry: adapterUrl } =
		await loadProjectSqliteAdapter<SqliteBatchAdapter>(
			interactive ? 'SQLite sessions' : 'SQLite batches',
		);
	// An adapter accepts plans issued by the same installed copy of core.
	const coreManifest = findPackageJSON('@dbsp/core', adapterUrl);
	const corePackage = coreManifest
		? (createRequire(adapterUrl)(coreManifest) as {
				readonly exports?: { readonly '.'?: { readonly import?: string } };
			})
		: undefined;
	const coreEntry = corePackage?.exports?.['.']?.import;
	if (!coreManifest || !coreEntry)
		throw new Error(
			`The @dbsp/core dependency of ${SQLITE_ADAPTER_PACKAGE} has no ESM entry.`,
		);
	const core = (await import(
		new URL(coreEntry, pathToFileURL(coreManifest)).href
	)) as SqliteBatchCore;
	return { driver, core };
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The files that SQLite can open beside a database, after its name. */
const AUXILIARY_SUFFIXES = ['-wal', '-shm', '-journal'];

/** The identity of a file, or of the one that a link leads to, if it is there. */
async function identify(path: string): Promise<BigIntStats | undefined> {
	try {
		return await stat(path, { bigint: true });
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
		throw error;
	}
}

function isSame(one: BigIntStats | undefined, other: BigIntStats | undefined) {
	return one !== undefined && one.dev === other?.dev && one.ino === other.ino;
}

/**
 * Refuse a path that is a file of an open database, or that would become one.
 * Nothing is opened: closing such a file cancels the locks of SQLite.
 */
async function refuseDatabaseFile(
	path: string,
	file: string,
	databases: readonly string[],
): Promise<void> {
	let target: BigIntStats | undefined;
	let folder: BigIntStats | undefined;
	try {
		target = await identify(path);
		if (!target) folder = await identify(dirname(path));
	} catch (error) {
		throw failureOf(file, error);
	}
	for (const database of databases) {
		const own = [database, ...AUXILIARY_SUFFIXES.map((end) => database + end)];
		let identities: (BigIntStats | undefined)[];
		let databaseFolder: BigIntStats | undefined;
		try {
			identities = await Promise.all(own.map(identify));
			if (!target) databaseFolder = await identify(dirname(database));
			if (!identities[0]) throw new Error('the file is not there');
		} catch (cause) {
			throw new FileFailure(
				`'${file}' cannot be compared with the open database '${database}': ${message(cause)}`,
				{ cause },
			);
		}
		const reserved =
			target === undefined &&
			isSame(folder, databaseFolder) &&
			own.some(
				(name) => basename(name).toLowerCase() === basename(path).toLowerCase(),
			);
		if (reserved || identities.some((identity) => isSame(identity, target)))
			throw new FileFailure(
				`'${file}' is a file of the open database '${database}'`,
			);
	}
}

export async function openSqliteSession(
	path: string | undefined,
	model: ModelIR,
	mode: 'batch' | 'interactive',
) {
	const errorMessage = mode === 'interactive' ? sqliteErrorMessage : message;
	const file = path === undefined ? undefined : existingSqliteFile(path, 'rw');
	const {
		driver,
		core: { createHookManager, createOrm, nqlRaw },
	} = await loadSqliteBatchDependencies(mode === 'interactive');
	const database =
		file && mode === 'batch' ? driver.openSqliteDatabase(file.uri) : undefined;
	let worker: SqliteSessionAdapter | undefined;
	let closing = false;
	let closed: Promise<void> | undefined;
	const transfers = new Set<Promise<unknown>>();
	function close(): Promise<void> {
		closed ??= endSession();
		return closed;
	}
	async function endSession(): Promise<void> {
		closing = true;
		try {
			if (worker) await worker.close();
			else database?.close();
		} finally {
			// A transfer goes on with its files once the connection is closed.
			await Promise.allSettled(transfers);
		}
	}

	/** Say what ended a transfer, from its first failure. */
	function transferFailure(
		error: unknown,
		refusesColumns = () => false,
	): TransferFailure {
		const first = firstFailure(error);
		const { where, errcode, outcomeUnknown } = (first ?? {}) as {
			readonly where?: string;
			readonly errcode?: number;
			readonly outcomeUnknown?: boolean;
		};
		// A refusal of dbsp that has a place is about a record of the file.
		const answered =
			where !== undefined || errcode !== undefined || outcomeUnknown === true;
		const stopped =
			first instanceof FileFailure ||
			(!answered && (isInvalidOperation(first) || refusesColumns()));
		const closedFirst = closing && !stopped && !answered;
		const recovery: unknown =
			error instanceof AggregateError ? error.errors[1] : undefined;
		const reason = sqliteErrorMessage(first);
		return new TransferFailure(
			closedFirst
				? 'The connection is closed'
				: recovery === undefined
					? reason
					: `${reason}\nSQLite could not recover from it: ${sqliteErrorMessage(recovery)}. Open another session.`,
			first,
			{
				byDatabase: !stopped && !closedFirst,
				unanswered: outcomeUnknown === true,
			},
		);
	}
	try {
		let affectedRows: number | undefined;
		let emptyResultColumns: readonly string[] = [];
		const hooks = createHookManager().afterMutation((context, rows) => {
			if (context.affectedRows !== undefined)
				affectedRows = (affectedRows ?? 0) + context.affectedRows;
			return rows;
		});
		const onEmptyResultColumns = (columns: readonly string[]) => {
			emptyResultColumns = columns;
		};
		if (file && mode === 'interactive') {
			worker = driver.createSqliteAdapter(file.path, {
				existingOnly: true,
				onEmptyResultColumns,
				storedDates: true,
			});
			await worker.executeRawStatement('SELECT 1');
		}
		const connected =
			worker ??
			(database &&
				driver.createSqliteAdapter(database, {
					onEmptyResultColumns,
					storedDates: true,
				}));
		const adapter = connected ?? driver.createSqliteCompileOnlyAdapter();
		const orm = createOrm({ model, adapter, hooks });

		/** Whether the adapter refuses a declared type of this table. */
		const refusesColumns = (table: string): boolean => {
			try {
				orm.select(table).dump();
				return false;
			} catch {
				return true;
			}
		};
		const transfersOf = (native: SqliteNativeAdapter): TransferConnection => {
			const session: TransferSession = {
				assertOpen() {
					if (closing) throw new Error('The connection is closed');
				},
				async onTable(_model, table, _options, use) {
					try {
						return await use(orm.tables[table] as TableDDL);
					} catch (error) {
						throw transferFailure(error, () => refusesColumns(table));
					}
				},
				async refuseOwnFile(path, file) {
					const { rows } = await native
						.executeRawStatement<{ file: string | null }>(
							'PRAGMA database_list',
						)
						.catch((error) => {
							throw transferFailure(error);
						});
					await refuseDatabaseFile(
						path,
						file,
						// A temporary database and one in memory have no file.
						rows.flatMap((row) => row.file || []),
					);
				},
			};
			return {
				async runTransfer(run) {
					session.assertOpen();
					const transfer = run(session);
					transfers.add(transfer);
					try {
						return await transfer;
					} finally {
						transfers.delete(transfer);
					}
				},
			};
		};
		const transferConnection = connected && transfersOf(connected);
		return {
			close,
			/** Runs `.dump` and `.load`, when a database is open. */
			transfers: transferConnection,
			get transferring(): boolean {
				return transfers.size > 0;
			},
			async executeRaw(
				sql: string,
				parameters: readonly unknown[] = [],
			): Promise<ExecutionResult> {
				if (!worker) throw new Error('Use --db sqlite:<path> to execute SQL.');
				const start = performance.now();
				const raw = await worker.executeRawStatement<Record<string, unknown>>(
					sql,
					parameters,
				);
				const columns = [...(raw.columns ?? [])];
				const repeated =
					raw.columnValues && new Set(columns).size !== columns.length
						? {
								rows: raw.columnValues,
								texts: [],
							}
						: undefined;
				return {
					rows: raw.rows,
					columns,
					rowCount: raw.rows.length,
					executionTimeMs: performance.now() - start,
					...(repeated && { repeated }),
				};
			},
			async submit(input: string, execute = true): Promise<EngineEvent[]> {
				const statement = input.trimStart();
				if (isExitCommand(statement)) return [{ type: 'exit' }];
				const transferred = await processTransferCommand(statement, model, {
					dbConnection: undefined,
					sqliteTransfers: transferConnection,
					schemaName: undefined,
				});
				if (transferred) return [dotCommandEvent(transferred)];
				if (statement.startsWith('.') || statement.startsWith('!'))
					return [
						{
							type: 'error',
							message:
								'SQLite batch mode accepts NQL, .dump, .load, and .exit or .quit. Confirm NQL writes with a trailing !.',
						},
					];
				const { source, confirmed } = readNqlConfirmation(statement);
				const read = orm.nql<Record<string, unknown>>`${nqlRaw(source)}`;
				let result: QueryResult;
				let writes: boolean;
				try {
					const description = describeNqlStatement(source, model);
					writes = description.writes;
					const { sql, params, sequence } = read.dump();
					result = {
						sql,
						params: params.map(presentSqliteValue),
						boundParameters: params,
						intent: description.intent,
						...(writes && { hasWrites: true }),
						...(writes && !confirmed && { requiresConfirmation: true }),
						...(sequence && {
							sequence: sequence.map((step) => ({
								...step,
								params: step.params.map(presentSqliteValue),
							})),
						}),
					};
				} catch (error) {
					return [
						{
							type: 'query-result',
							result: { sql: '', params: [], error: errorMessage(error) },
						},
					];
				}
				const events: EngineEvent[] = [{ type: 'query-result', result }];
				if (!file || !execute || result.requiresConfirmation) return events;
				affectedRows = undefined;
				emptyResultColumns = [];
				const start = performance.now();
				try {
					const rows = await read.all();
					const first = rows[0];
					events.push({
						type: 'execution-result',
						query: result,
						result: {
							rows,
							rowCount: rows.length,
							columns:
								first === undefined
									? [...emptyResultColumns]
									: Object.keys(first),
							executionTimeMs: performance.now() - start,
							...(writes && affectedRows !== undefined && { affectedRows }),
						},
					});
				} catch (error) {
					events.push({
						type: 'execution-result',
						query: result,
						result: {
							rows: [],
							rowCount: 0,
							columns: [],
							executionTimeMs: performance.now() - start,
							error: errorMessage(error),
						},
					});
				}
				return events;
			},
		};
	} catch (error) {
		try {
			await close();
		} catch (closeError) {
			throw new AggregateError(
				[error, closeError],
				`${message(error)}. Closing SQLite also failed: ${message(closeError)}`,
			);
		}
		throw error;
	}
}
