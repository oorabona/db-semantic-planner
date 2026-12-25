/**
 * CLI-020: Database Connection Manager
 *
 * Manages PostgreSQL connection for REPL execution mode.
 */

import {
	connectPgCheckout,
	queryPgCheckout,
	releasePgCheckout,
} from '@dbsp/adapter-pgsql/internal';
import pg from 'pg';

const { Pool } = pg;

/** Commands whose tag gives the number of rows written. */
const ROW_WRITING_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

export interface DbConnection {
	/** Execute a raw SQL query */
	executeRaw(
		query: string,
		params?: readonly unknown[],
	): Promise<ExecutionResult>;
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

/** Read the rows as the driver does, from the text of their values. */
function readRows(
	texts: (string | null)[][],
	fields: readonly pg.FieldDef[],
): Pick<ExecutionResult, 'rows' | 'texts' | 'repeated'> {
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
		// A raw BEGIN leaves its transaction on the idle connection.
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

	// Transaction state: dedicated client held for the duration of .begin → .commit/.rollback
	let txClient: pg.PoolClient | null = null;

	/**
	 * Execute COMMIT or ROLLBACK on the active transaction client, then release it.
	 * Extracted to avoid structural clone between commitTransaction and rollbackTransaction (SC-7).
	 */
	async function runTransactionControl(
		sql: 'COMMIT' | 'ROLLBACK',
	): Promise<void> {
		if (!txClient) {
			throw new Error('No active transaction. Use .begin first.');
		}
		try {
			const client = txClient;
			const result = await queryPgCheckout(client, () => client.query(sql));
			// PostgreSQL answers COMMIT with ROLLBACK when a statement has failed.
			if (sql === 'COMMIT' && result.command === 'ROLLBACK') {
				throw new Error(
					'PostgreSQL rolled the transaction back because one of its statements failed',
				);
			}
		} finally {
			releasePgCheckout(txClient);
			txClient = null;
		}
	}

	/**
	 * Execute a query on the active target (transaction client or pool).
	 */
	async function executeRaw(
		query: string,
		params: readonly unknown[] = [],
	): Promise<ExecutionResult> {
		const startTime = performance.now();
		const target = txClient ?? pool;

		try {
			const answer: pg.QueryArrayResult | pg.QueryArrayResult[] =
				await queryPgCheckout(target, () =>
					target.query({
						text: query,
						values: [...params],
						rowMode: 'array',
						types: { getTypeParser: () => String },
					}),
				);
			// A text with several statements gets one result for each.
			// The rows shown are those of the last one.
			const results = Array.isArray(answer) ? answer : [answer];
			const poolResult = results.at(-1) as pg.QueryArrayResult;
			const writes = results.filter(({ command }) =>
				ROW_WRITING_COMMANDS.has(command),
			);
			const endTime = performance.now();
			const executionTimeMs = Math.round(endTime - startTime);

			const result = readRows(poolResult.rows ?? [], poolResult.fields ?? []);
			const columns = poolResult.fields?.map((f) => f.name) ?? [];
			const types = poolResult.fields?.map((f) => f.dataTypeID) ?? [];
			const rowCount = poolResult.rowCount ?? result.rows.length;

			return {
				...result,
				columns,
				types,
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
			const endTime = performance.now();
			const executionTimeMs = Math.round(endTime - startTime);
			const message = error instanceof Error ? error.message : String(error);

			return {
				rows: [],
				columns: [],
				rowCount: 0,
				executionTimeMs,
				error: message,
			};
		}
	}

	return {
		executeRaw,

		async ping(): Promise<boolean> {
			try {
				await pool.query('SELECT 1');
				return true;
			} catch {
				return false;
			}
		},

		async close(): Promise<void> {
			if (txClient) {
				const client = txClient;
				try {
					await queryPgCheckout(client, () => client.query('ROLLBACK'));
				} catch {
					// Best-effort rollback on close
				}
				releasePgCheckout(txClient);
				txClient = null;
			}
			await pool.end();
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
			const client = await connectPgCheckout(pool);
			txClient = client;
			try {
				await queryPgCheckout(client, () => client.query('BEGIN'));
			} catch (err) {
				// M4: release client on BEGIN failure to avoid pool deadlock (max: 1)
				releasePgCheckout(txClient);
				txClient = null;
				throw err;
			}
		},

		async commitTransaction(): Promise<void> {
			return runTransactionControl('COMMIT');
		},

		async rollbackTransaction(): Promise<void> {
			return runTransactionControl('ROLLBACK');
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
