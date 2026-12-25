/**
 * CLI-020: Database Connection Manager
 *
 * Manages PostgreSQL connection for REPL execution mode.
 */

import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
	connectPgCheckout,
	queryPgCheckout,
	releasePgCheckout,
} from '@dbsp/adapter-pgsql/internal';
import pg from 'pg';
import { from as copyFromStdin, to as copyToStdout } from 'pg-copy-streams';

const { Pool } = pg;

export interface DbConnection {
	/** Execute a raw SQL query */
	executeRaw(
		query: string,
		params?: readonly unknown[],
	): Promise<ExecutionResult>;
	/**
	 * Run a `COPY … TO STDOUT` and give its output to `write`, piece by piece.
	 * `write` must not reject: output left unread blocks the connection.
	 * Returns the number of rows.
	 */
	copyTo(sql: string, write: (chunk: Buffer) => Promise<void>): Promise<number>;
	/** Run a `COPY … FROM STDIN` on the bytes of a file. Returns the number of rows. */
	copyFrom(sql: string, filePath: string): Promise<number>;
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

export interface ExecutionResult {
	rows: Record<string, unknown>[];
	/** The text that PostgreSQL sent for each value of `rows`. */
	texts?: Record<string, string | null>[];
	columns: string[];
	rowCount: number;
	executionTimeMs: number;
	error?: string;
}

/** Read the rows as the driver does, from the text of their values. */
function parseRows(
	texts: Record<string, string | null>[],
	fields: readonly pg.FieldDef[],
): Record<string, unknown>[] {
	// Like the driver, keep the last of the columns that have the same name.
	const parsers = new Map(
		fields.map(({ name, dataTypeID }) => [
			name,
			pg.types.getTypeParser(dataTypeID),
		]),
	);
	return texts.map((row) =>
		Object.fromEntries(
			Object.entries(row).map(([name, text]) => [
				name,
				text === null ? null : (parsers.get(name)?.(text) ?? null),
			]),
		),
	);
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
		idleTimeoutMillis: 30000,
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
			const poolResult = await queryPgCheckout(target, () =>
				target.query({
					text: query,
					values: [...params],
					types: { getTypeParser: () => String },
				}),
			);
			const endTime = performance.now();
			const executionTimeMs = Math.round(endTime - startTime);

			const texts = (poolResult.rows ?? []) as Record<string, string | null>[];
			const rows = parseRows(texts, poolResult.fields ?? []);
			const columns = poolResult.fields?.map((f) => f.name) ?? [];
			const rowCount = poolResult.rowCount ?? rows?.length ?? 0;

			return { rows, texts, columns, rowCount, executionTimeMs };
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

	/** Run a COPY on the transaction client, or on a client of the pool. */
	async function runCopy(
		copy: (client: pg.PoolClient) => Promise<number>,
	): Promise<number> {
		if (txClient) {
			const client = txClient;
			return queryPgCheckout(client, () => copy(client));
		}
		const client = await connectPgCheckout(pool);
		try {
			return await queryPgCheckout(client, () => copy(client));
		} finally {
			releasePgCheckout(client);
		}
	}

	return {
		executeRaw,

		copyTo: (sql, write) =>
			runCopy(async (client) => {
				const output = client.query(copyToStdout(sql));
				let refusal: Error | undefined;
				output.on('error', (error) => {
					refusal = error;
				});
				for await (const chunk of output) await write(chunk);
				// The output ends before PostgreSQL confirms the command and gives its
				// number of rows, or refuses it. The next query waits for that.
				await client.query('');
				if (refusal) throw refusal;
				return output.rowCount;
			}),

		copyFrom: (sql, filePath) =>
			runCopy(async (client) => {
				const input = client.query(copyFromStdin(sql));
				await pipeline(createReadStream(filePath), input);
				return input.rowCount;
			}),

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
