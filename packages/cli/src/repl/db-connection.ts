/**
 * CLI-020: Database Connection Manager
 *
 * Manages PostgreSQL connection for REPL execution mode.
 */

import {
	connectPgCheckout,
	keepPgCheckoutExclusive,
	lostPgCheckout,
	poolClientTransactionOpen,
	queryPgCheckout,
	readSqlKeyword,
	releasePgCheckout,
} from '@dbsp/adapter-pgsql/internal';
import {
	createOrm,
	InvalidOperationError,
	type ModelIR,
	type TableDDL,
} from '@dbsp/core';
import { createNqlProgram } from '@dbsp/core/internal';
import pg from 'pg';
import { showIncluded } from './exact-values.js';
import type { NqlCompileOptions } from './nql-executor.js';
import { FileFailure, firstFailure, TransferFailure } from './transfer.js';

const { Pool } = pg;

/** Commands whose tag gives the number of rows written. */
const ROW_WRITING_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

const COMMIT_ROLLED_BACK =
	'PostgreSQL rolled the transaction back because one of its statements failed';

const SEARCH_PATH_NOT_RESTORED =
	'The search_path can still be the one of the import: after .rollback, read it with !SHOW search_path.';

/** Said once, in place of what would have run on the new connection. */
const NEW_CONNECTION =
	'The connection to PostgreSQL was lost, and with it the settings of the session, such as a SET ROLE. ' +
	'Nothing was run. A new connection is open, with the role of --db: ' +
	'set what you need, then enter the statement again.';

/** What a `.dump` or a `.load` can ask of the session that runs it. */
export interface TransferSession {
	/**
	 * Use the CSV helpers of a table, in the open transaction if there is one.
	 *
	 * @throws TransferFailure when what `use` does fails.
	 */
	onTable<T>(
		model: ModelIR,
		table: string,
		options: NqlCompileOptions,
		use: (table: Pick<TableDDL, 'exportCsv' | 'importCsv'>) => Promise<T>,
	): Promise<T>;
	/** Refuse what would start once the session is being closed. */
	assertOpen(): void;
	/** Refuse a path that is a file of the database, without opening it. */
	refuseOwnFile?(path: string, file: string): Promise<void>;
}

/** The part of a session that `.dump` and `.load` use. */
export type TransferConnection = Pick<DbConnection, 'runTransfer'>;

export interface DbConnection {
	/**
	 * Execute a raw SQL query. With `keepSearchPath`, the `search_path` is after
	 * it what it was before.
	 */
	executeRaw(
		query: string,
		params?: readonly unknown[],
		options?: { keepSearchPath?: boolean },
	): Promise<ExecutionResult>;
	/**
	 * Run the statements of an NQL program that writes one after the other, as
	 * `orm.nql` does: in a transaction of its own, or in the open one. The
	 * result is the answer of the last statement.
	 */
	executeProgram(
		nql: string,
		model: ModelIR,
		options?: NqlCompileOptions,
	): Promise<ExecutionResult>;
	/**
	 * Run a transfer with its files. `close()` ends the connection that it uses,
	 * and waits until `run` has settled.
	 */
	runTransfer<T>(run: (session: TransferSession) => Promise<T>): Promise<T>;
	/** Test the connection */
	ping(): Promise<boolean>;
	/** Close the connection */
	close(): Promise<void>;
	/** Get the underlying pg Pool */
	getPool(): pg.Pool;
	/** Start a transaction (acquires dedicated client, sends BEGIN) */
	beginTransaction(): Promise<void>;
	/** Commit the active transaction and release the client */
	commitTransaction(): Promise<void>;
	/** Rollback the active transaction and release the client */
	rollbackTransaction(): Promise<void>;
	/** Whether a transaction is currently active */
	readonly inTransaction: boolean;
	/** Whether a new connection took the place of the one that had the settings. */
	readonly connectionReplaced?: boolean;
	/**
	 * Whether the session is in a transaction that may hold writes, which closing
	 * it would roll back. PostgreSQL also counts a transaction that locked rows,
	 * or that went back to a savepoint set before its writes.
	 */
	mayHoldUncommittedWrites(): Promise<boolean>;
}

/**
 * The values of every column, by position. `rows` cannot hold them all when
 * columns have the same name.
 */
export interface RepeatedColumns {
	rows: unknown[][];
	texts: (string | null)[][];
}

export interface ExecutionResult {
	/** SQLite results use the terminal's plain table formatter. */
	dialect?: 'sqlite';
	/** SQLite raw SQL reports completion and displays the rows it returned. */
	rawSql?: true;
	/** The rows by column name. A repeated name holds the last of its columns. */
	rows: Record<string, unknown>[];
	/** The text that PostgreSQL sent for each value of `rows`. */
	texts?: Record<string, string | null>[];
	/** Present when columns have the same name. */
	repeated?: RepeatedColumns;
	columns: string[];
	/** The PostgreSQL type (OID) of each of `columns`. */
	types?: number[];
	rowCount: number;
	/**
	 * Sum of the counts of the INSERT, UPDATE, DELETE and MERGE statements sent,
	 * 0 included. Absent when none of them was sent: a DO block, CREATE TABLE AS
	 * or COPY can write rows without a count here.
	 */
	affectedRows?: number;
	executionTimeMs: number;
	error?: string;
}

type ColumnDescription = Pick<pg.FieldDef, 'name' | 'dataTypeID'>;

/** Read the rows as the driver does, from the text of their values. */
function readRows(
	texts: (string | null)[][],
	fields: readonly ColumnDescription[],
): Pick<ExecutionResult, 'rows' | 'texts' | 'repeated' | 'columns' | 'types'> {
	const parsers = fields.map(({ dataTypeID }) =>
		pg.types.getTypeParser(dataTypeID),
	);
	const rows = texts.map((row) =>
		row.map((text, i) => (text === null ? null : parsers[i]?.(text))),
	);
	// Like the driver, put the last value of a name where the name comes first.
	const named = [...new Map(fields.map(({ name }, i) => [name, i]))];
	const byName = <V>(values: V[][]): Record<string, V>[] =>
		values.map((row) =>
			Object.fromEntries(named.map(([name, i]) => [name, row[i] as V])),
		);
	return {
		rows: byName(rows),
		texts: byName(texts),
		...(named.length < fields.length && { repeated: { rows, texts } }),
		columns: fields.map(({ name }) => name),
		types: fields.map(({ dataTypeID }) => dataTypeID),
	};
}

function failedExecution(startTime: number, error: unknown): ExecutionResult {
	return {
		rows: [],
		columns: [],
		rowCount: 0,
		executionTimeMs: Math.round(performance.now() - startTime),
		error: error instanceof Error ? error.message : String(error),
	};
}

/**
 * Create a database connection from a PostgreSQL URL.
 *
 * @param connectionString - PostgreSQL connection URL (e.g., postgres://localhost/mydb)
 * @returns Database connection instance
 * @throws Error if connection fails
 */
export async function createDbConnection(
	connectionString: string,
): Promise<DbConnection> {
	// Validate connection string format
	if (
		!connectionString.startsWith('postgres://') &&
		!connectionString.startsWith('postgresql://')
	) {
		throw new Error(
			`Invalid connection URL: must start with postgres:// or postgresql://`,
		);
	}

	// Create pg Pool
	const pool = new Pool({
		connectionString,
		max: 1, // Single connection for REPL
		connectionTimeoutMillis: 10000,
		// The settings of the session live as long as its connection.
		idleTimeoutMillis: 0,
	});

	// The pool drops an idle client whose connection is lost. The next query
	// opens another one.
	pool.on('error', () => {});

	// Test connection
	try {
		await pool.query('SELECT 1');
	} catch (error) {
		await pool.end();
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to connect to database: ${message}`);
	}

	// The client that has the settings of the session.
	let sessionClient: pg.PoolClient | undefined;
	let connectionReplaced = false;

	/** Take the client of the session from the pool, outside a transaction. */
	async function takeClient(): Promise<pg.PoolClient> {
		const client = await connectPgCheckout(pool);
		const replaced = sessionClient !== undefined && sessionClient !== client;
		sessionClient = client;
		if (replaced) {
			connectionReplaced = true;
			releasePgCheckout(client);
			throw new Error(NEW_CONNECTION);
		}
		return client;
	}

	// The client of an open transaction, whether `.begin` or a raw BEGIN opened
	// it. If the connection is lost once PostgreSQL has answered in the
	// transaction, the client stays: every statement is refused until the user
	// ends the transaction.
	let txClient: pg.PoolClient | null = null;
	let closing = false;
	let closed: Promise<void> | undefined;
	let programInTransaction: Promise<void> | undefined;
	// The transfers that run, and the clients that they use.
	const transfers = new Set<Promise<unknown>>();
	const transferClients = new Set<pg.PoolClient>();

	// The clients that did not answer after a failure: PostgreSQL can still work.
	const silentClients = new WeakSet<object>();

	/**
	 * Learn the state of a client after a failure. PostgreSQL sends an error
	 * before this state, which is known once the client answers again.
	 */
	async function learnState(client: pg.PoolClient): Promise<void> {
		try {
			await queryPgCheckout(client, () => client.query(''));
		} catch {
			silentClients.add(client);
		}
	}

	/**
	 * Give a client back to the pool. After a failure it stays, with the settings
	 * of the session such as its role, only when PostgreSQL says that it is idle
	 * outside a transaction. A lost one leaves the pool in every case.
	 */
	function giveBack(client: pg.PoolClient, failure?: unknown): void {
		const idle =
			!silentClients.has(client) && poolClientTransactionOpen(client) === false;
		releasePgCheckout(client, idle ? undefined : failure);
	}

	/**
	 * Keep the client while its transaction is open, or give it back. A driver
	 * that does not know the state leaves it to `begun`.
	 */
	function settle(client: pg.PoolClient, begun: boolean, failure?: unknown) {
		const open = !closing && (poolClientTransactionOpen(client) ?? begun);
		txClient = open ? client : null;
		if (!open) giveBack(client, failure);
	}

	/** Send on a client, and learn the state of the transaction from its answer. */
	async function ask<Result>(
		client: pg.PoolClient,
		query: () => Promise<Result>,
	): Promise<Result> {
		try {
			return await queryPgCheckout(client, query);
		} catch (error) {
			await learnState(client);
			throw error;
		}
	}

	/** End the open transaction, and give its client back. */
	async function runTransactionControl(
		sql: 'COMMIT' | 'ROLLBACK',
	): Promise<void> {
		if (!txClient) {
			throw new Error('No active transaction. Use .begin first.');
		}
		const client = txClient;
		let failure: unknown;
		try {
			const result = await queryPgCheckout(client, () => client.query(sql));
			// PostgreSQL answers COMMIT with ROLLBACK when a statement has failed.
			if (sql === 'COMMIT' && result.command === 'ROLLBACK') {
				throw new Error(COMMIT_ROLLED_BACK);
			}
		} catch (error) {
			failure = error;
			await learnState(client);
			throw error;
		} finally {
			// Whatever the answer, the transaction ends here. Without an answer,
			// closing the connection ends it.
			txClient = null;
			giveBack(client, failure);
		}
	}

	/** Say so when the open transaction was lost with its connection. */
	function describeLoss(client: pg.PoolClient, error: unknown): unknown {
		if (txClient === null || !lostPgCheckout(client)) return error;
		const reason = error instanceof Error ? error.message : String(error);
		return new Error(
			`${reason}. The transaction is lost: no statement runs before .rollback.`,
		);
	}

	/** Refuse what would run after the rollback of close(). */
	function assertNotClosing(): void {
		if (closing) throw new Error('The connection is closed');
	}

	/** Run on a client, and give back the search_path that `run` changes. */
	async function keepSearchPath<T>(
		client: pg.PoolClient,
		run: () => Promise<T>,
	): Promise<T> {
		const { rows } = await ask(client, () =>
			client.query("SELECT pg_catalog.current_setting('search_path') AS path"),
		);
		const [ran] = await Promise.allSettled([run()]);
		const [restored] = await Promise.allSettled([
			ask(client, () =>
				client.query("SELECT pg_catalog.set_config('search_path', $1, false)", [
					rows[0]?.path,
				]),
			),
		]);
		// A failed transaction refuses it. Its rollback gives the search_path back,
		// unless the text had committed before.
		if (restored.status === 'rejected' && !lostPgCheckout(client)) {
			const error = ran.status === 'rejected' ? ran.reason : restored.reason;
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(`${reason}\n${SEARCH_PATH_NOT_RESTORED}`);
		}
		if (ran.status === 'rejected') throw ran.reason;
		return ran.value;
	}

	/** Send a query on the client of the open transaction, or on one of the pool. */
	async function send(
		query: pg.QueryArrayConfig,
		keepsSearchPath = false,
	): Promise<pg.QueryArrayResult | pg.QueryArrayResult[]> {
		// This statement may have waited for the one in progress.
		assertNotClosing();
		const held = txClient !== null;
		const client = txClient ?? (await takeClient());
		try {
			const run = () => ask(client, () => client.query(query));
			const answer = await (keepsSearchPath
				? keepSearchPath(client, run)
				: run());
			settle(client, held);
			return answer;
		} catch (error) {
			settle(client, held, error);
			throw describeLoss(client, error);
		}
	}

	/**
	 * Execute a query and read its result.
	 */
	async function executeRaw(
		query: string,
		params: readonly unknown[] = [],
		options: { keepSearchPath?: boolean } = {},
	): Promise<ExecutionResult> {
		const startTime = performance.now();

		try {
			const answer = await send(
				{
					text: query,
					values: [...params],
					rowMode: 'array',
					types: { getTypeParser: () => String },
				},
				options.keepSearchPath,
			);
			// A text with several statements gets one result for each.
			// The rows shown are those of the last one.
			const results = Array.isArray(answer) ? answer : [answer];
			// PostgreSQL answers a COMMIT with ROLLBACK when a statement of its
			// transaction has failed. Such a COMMIT comes first in its text: any
			// other statement would have been refused.
			if (
				results[0]?.command === 'ROLLBACK' &&
				!['ROLLBACK', 'ABORT'].includes(readSqlKeyword(query)?.keyword ?? '')
			) {
				throw new Error(
					results.length === 1
						? COMMIT_ROLLED_BACK
						: `${COMMIT_ROLLED_BACK}. The statements after it in the same text ran`,
				);
			}
			const poolResult = results.at(-1) as pg.QueryArrayResult;
			const writes = results.filter(({ command }) =>
				ROW_WRITING_COMMANDS.has(command),
			);
			const endTime = performance.now();
			const executionTimeMs = Math.round(endTime - startTime);

			const result = readRows(poolResult.rows ?? [], poolResult.fields ?? []);
			const rowCount = poolResult.rowCount ?? result.rows.length;

			return {
				...result,
				rowCount,
				...(writes.length > 0 && {
					affectedRows: writes.reduce(
						(total, { rowCount }) => total + (rowCount ?? 0),
						0,
					),
				}),
				executionTimeMs,
			};
		} catch (error) {
			return failedExecution(startTime, error);
		}
	}

	/** Run on an adapter of the session: in its open transaction, if any. */
	async function onSession<T>(
		model: ModelIR,
		{ schemaName, dbCasing }: NqlCompileOptions,
		run: (
			adapter: ReturnType<typeof import('@dbsp/adapter-pgsql').createPgAdapter>,
			client: pg.PoolClient,
			held: boolean,
		) => Promise<T>,
	): Promise<T> {
		const { createPgAdapter } = await import('@dbsp/adapter-pgsql');
		assertNotClosing();
		// What runs opens no transaction that outlives it: a client of the pool
		// goes back at its end, the client of an open transaction stays.
		const held = txClient !== null;
		const client = txClient ?? (await takeClient());
		let failure: unknown;
		let ended = (): void => {};
		if (held)
			programInTransaction = new Promise((resolve) => {
				ended = resolve;
			});
		try {
			assertNotClosing();
			keepPgCheckoutExclusive(client);
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				managedTransactions: true,
				model,
				...(schemaName !== undefined && { schemaName }),
				...(dbCasing !== undefined && { dbCasing }),
			});
			return await run(adapter, client, held);
		} catch (error) {
			failure = error;
			if (!held) await learnState(client);
			throw error;
		} finally {
			ended();
			if (!held) giveBack(client, failure);
		}
	}

	async function executeProgram(
		nql: string,
		model: ModelIR,
		options: NqlCompileOptions = {},
	): Promise<ExecutionResult> {
		const startTime = performance.now();
		let shown: Omit<ExecutionResult, 'executionTimeMs'> | undefined;
		let affectedRows = 0;
		try {
			await onSession(model, options, async (adapter, client) => {
				try {
					await createNqlProgram(nql, model, adapter, options.schemaName, {
						beforeStatement: assertNotClosing,
						written(rowCount) {
							affectedRows += rowCount;
						},
						answer({ fields, rows, rowCount }, includes) {
							// Closed during the last statement: nothing is committed.
							assertNotClosing();
							shown = {
								...readRows(rows, fields),
								rowCount,
							};
							showIncluded({ ...shown, executionTimeMs: 0 }, includes);
						},
					}).run();
				} catch (error) {
					throw describeLoss(client, error);
				}
			});
			if (shown === undefined)
				throw new Error('The program ended without an answer.');
			return {
				...shown,
				affectedRows,
				executionTimeMs: Math.round(performance.now() - startTime),
			};
		} catch (error) {
			return failedExecution(startTime, error);
		}
	}

	/** Say what ended a transfer on this client, from its first failure. */
	function transferFailure(
		client: pg.PoolClient,
		held: boolean,
		error: unknown,
	): TransferFailure {
		const first = firstFailure(error);
		const lost = lostPgCheckout(client);
		const answered = first instanceof pg.DatabaseError && lost?.cause !== first;
		const stopped =
			first instanceof FileFailure || first instanceof InvalidOperationError;
		const closedFirst = closing && !answered && !stopped;
		const byDatabase =
			!closedFirst &&
			!stopped &&
			(first instanceof pg.DatabaseError || lost !== undefined);
		const reason = describeLoss(client, first);
		return new TransferFailure(
			closedFirst
				? 'The connection is closed'
				: reason instanceof Error
					? reason.message
					: String(reason),
			first,
			{ byDatabase, unanswered: byDatabase && !answered && !held },
		);
	}

	const transferSession: TransferSession = {
		assertOpen: assertNotClosing,
		async onTable(model, table, options, use) {
			let used: pg.PoolClient | undefined;
			try {
				return await onSession(
					model,
					options,
					async (adapter, client, held) => {
						used = client;
						transferClients.add(client);
						try {
							// Without the default filters: a file has every row.
							const orm = createOrm({ model, adapter });
							return await use(orm.tables[table] as TableDDL);
						} catch (error) {
							throw transferFailure(client, held, error);
						}
					},
				);
			} catch (error) {
				if (used || closing) throw error;
				const message = error instanceof Error ? error.message : String(error);
				throw new TransferFailure(message, error, { byDatabase: true });
			} finally {
				if (used) transferClients.delete(used);
			}
		},
	};

	async function runTransfer<T>(
		run: (session: TransferSession) => Promise<T>,
	): Promise<T> {
		assertNotClosing();
		const transfer = run(transferSession);
		transfers.add(transfer);
		try {
			return await transfer;
		} finally {
			transfers.delete(transfer);
		}
	}

	async function endSession(): Promise<void> {
		// A statement in progress gives its client back itself.
		closing = true;
		// A transfer would go on to its commit, or wait for a lock. The type of a
		// client of the pool leaves out `end()`, which closes its connection.
		for (const client of transferClients)
			void (client as unknown as pg.Client).end().catch(() => undefined);
		// A program ends its savepoint before the transaction is rolled back.
		await programInTransaction;
		const client = txClient;
		if (client) {
			try {
				await queryPgCheckout(client, () => client.query('ROLLBACK'));
			} catch {
				// Best-effort rollback on close
			}
			if (txClient === client) {
				txClient = null;
				releasePgCheckout(client);
			}
		}
		await Promise.allSettled(transfers);
		await pool.end();
	}

	return {
		executeRaw,
		executeProgram,
		runTransfer,

		async ping(): Promise<boolean> {
			try {
				await pool.query('SELECT 1');
				return true;
			} catch {
				return false;
			}
		},

		close(): Promise<void> {
			closed ??= endSession();
			return closed;
		},

		getPool(): pg.Pool {
			return pool;
		},

		async beginTransaction(): Promise<void> {
			if (txClient) {
				throw new Error(
					'Transaction already active. Use .commit or .rollback first.',
				);
			}
			const client = await takeClient();
			let begun = false;
			try {
				await ask(client, () => client.query('BEGIN'));
				begun = true;
			} finally {
				// Without a transaction the client goes back, or the pool (max: 1)
				// would have none left.
				settle(client, begun);
			}
		},

		async commitTransaction(): Promise<void> {
			return runTransactionControl('COMMIT');
		},

		async rollbackTransaction(): Promise<void> {
			return runTransactionControl('ROLLBACK');
		},

		get connectionReplaced(): boolean {
			return connectionReplaced;
		},

		get inTransaction(): boolean {
			return txClient !== null;
		},

		async mayHoldUncommittedWrites(): Promise<boolean> {
			// A statement that runs on its own gets no transaction id for a read.
			const result = await executeRaw(
				'SELECT pg_catalog.txid_current_if_assigned() IS NOT NULL AS open',
			);
			// A transaction in which a statement failed refuses the question.
			if (result.error !== undefined) return txClient !== null;
			return result.rows[0]?.open === true;
		},
	};
}

/**
 * Extract database name from connection URL for display.
 */
export function getDatabaseName(connectionString: string): string {
	try {
		const url = new URL(connectionString);
		// Remove leading slash from pathname
		return url.pathname.slice(1) || url.hostname;
	} catch {
		return 'database';
	}
}
