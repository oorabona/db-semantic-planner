/**
 * E15 — Row-Level Locking E2E Tests
 *
 * Tests concurrent job queue pattern with FOR UPDATE SKIP LOCKED:
 * - Two workers claim jobs concurrently → each gets a different row
 * - SKIP LOCKED prevents double-processing
 * - Lock strengths produce correct SQL and execute against real PostgreSQL
 */

import { setTimeout as delay } from 'node:timers/promises';
import {
	createPgAdapter,
	PgAdapter,
	PgPinnedConnectionAbortSignalError,
	PgTransactionAbortedError,
	PgTransactionAbortSignalError,
	PgTransactionOptionsError,
	PgTransactionSessionTimeoutError,
	PgTransactionTimeoutError,
} from '@dbsp/adapter-pgsql';
import {
	batchValues,
	createHookManager,
	createOrm,
	eq,
	exprRef,
	schema,
} from '@dbsp/core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSchema, dropSchema } from './testkit/db.js';
import {
	closeTestDb,
	getPgsqlAdapter,
	getTestAdapter,
	getTestPool,
} from './testkit/index.js';
import { sql } from './testkit/sql.js';
import { stringMutationOrm } from './testkit/test-compat/issue-441.js';

// ============================================================================
// Schema: job queue
// ============================================================================

const jobSchema = schema({
	jobs: {
		id: { type: 'integer', primaryKey: true, autoIncrement: true },
		status: 'string',
		priority: 'integer',
		workerId: { type: 'string', nullable: true },
	},
});

const SCHEMA = 'locking_e2e';

describe('E15 — Row-level locking', () => {
	beforeAll(async () => {
		await dropSchema(SCHEMA);
		await createSchema(SCHEMA);

		const pool = await getTestPool();
		const s = sql.ref(SCHEMA);

		// Create jobs table
		await sql`
			CREATE TABLE ${s}.jobs (
				id SERIAL PRIMARY KEY,
				status TEXT NOT NULL DEFAULT 'pending',
				priority INTEGER NOT NULL DEFAULT 0,
				worker_id TEXT
			)
		`.execute(pool);

		// Seed 5 pending jobs
		await sql`
			INSERT INTO ${s}.jobs (status, priority) VALUES
				('pending', 10),
				('pending', 20),
				('pending', 30),
				('pending', 40),
				('pending', 50)
		`.execute(pool);
	});

	afterAll(async () => {
		await dropSchema(SCHEMA);
		await closeTestDb();
	});

	// ========================================================================
	// Basic lock execution
	// ========================================================================

	it('FOR UPDATE executes without error', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: jobSchema.model, adapter });
		const scoped = orm.withSchema(SCHEMA);

		const jobs = await scoped.transaction(async (tx) => {
			return tx.select('jobs').forUpdate().all();
		});

		expect(jobs.length).toBe(5);
	});

	it.each(['builder', 'beforeQuery'] as const)(
		'first() preserves a two-row lock from %s',
		async (source) => {
			const pool = await getTestPool();
			const adapter = await getTestAdapter();
			const hooks =
				source === 'beforeQuery'
					? createHookManager().beforeQuery((ctx) => ({
							...ctx,
							intent: {
								...ctx.intent,
								lock: { strength: 'forUpdate', waitPolicy: 'block' },
							},
						}))
					: undefined;
			const orm = createOrm({
				model: jobSchema.model,
				adapter,
				...(hooks !== undefined && { hooks }),
			}).withSchema(SCHEMA);
			const execute = vi.spyOn(PgAdapter.prototype, 'execute');
			try {
				await orm.transaction(async (tx) => {
					const query = tx
						.select('jobs')
						.where(eq('status', 'pending'))
						.columns(['id'])
						.orderBy('id')
						.limit(2);
					await expect(
						(source === 'builder' ? query.forUpdate() : query).first(),
					).resolves.toEqual({ id: 1 });
					expect(execute).toHaveBeenCalledWith(
						expect.objectContaining({
							sql: 'SELECT jobs.id FROM locking_e2e.jobs WHERE jobs.status = $1 ORDER BY jobs.id ASC LIMIT 2 FOR UPDATE',
							parameters: ['pending'],
						}),
					);
					await expect(
						pool.query(
							'SELECT id FROM locking_e2e.jobs WHERE id = $1 FOR UPDATE NOWAIT',
							[2],
						),
					).rejects.toMatchObject({ code: '55P03' });
				});
			} finally {
				execute.mockRestore();
			}
		},
	);

	it('keeps session-level advisory locks on the pinned connection', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: jobSchema.model, adapter });
		const pool = await getTestPool();
		const key = [341, 1] as const;

		await orm.withPinnedConnection(async (pinned) => {
			let lockHeld = false;
			try {
				const [lock] = await pinned
					.sql<{ locked: boolean }>(
						'SELECT pg_try_advisory_lock($1, $2) AS locked',
						key,
					)
					.all();
				lockHeld = lock?.locked === true;
				expect(lockHeld).toBe(true);

				const second = await pool.query<{ locked: boolean }>(
					'SELECT pg_try_advisory_lock($1, $2) AS locked',
					[...key],
				);
				expect(second.rows[0]?.locked).toBe(false);
			} finally {
				if (lockHeld) {
					const [unlock] = await pinned
						.sql<{ unlocked: boolean }>(
							'SELECT pg_advisory_unlock($1, $2) AS unlocked',
							key,
						)
						.all();
					expect(unlock?.unlocked).toBe(true);
				}
			}
		});

		const reacquired = await pool.query<{ locked: boolean }>(
			'SELECT pg_try_advisory_lock($1, $2) AS locked',
			[...key],
		);
		try {
			expect(reacquired.rows[0]?.locked).toBe(true);
		} finally {
			await pool.query('SELECT pg_advisory_unlock($1, $2)', [...key]);
		}
	});

	it('withAdvisoryLock holds and releases an exclusive session-level lock', async () => {
		const adapter = await getPgsqlAdapter();
		const pool = await getTestPool();
		const key = 341_000_001n;

		const result = await adapter.withAdvisoryLock(key, async () => {
			const contender = await pool.connect();
			try {
				const second = await contender.query<{ locked: boolean }>(
					'SELECT pg_try_advisory_lock($1) AS locked',
					[key],
				);
				expect(second.rows[0]?.locked).toBe(false);
			} finally {
				contender.release();
			}
			return 'held';
		});

		expect(result).toBe('held');

		const after = await pool.connect();
		let reacquired = false;
		try {
			const lock = await after.query<{ locked: boolean }>(
				'SELECT pg_try_advisory_lock($1) AS locked',
				[key],
			);
			reacquired = lock.rows[0]?.locked === true;
			expect(reacquired).toBe(true);
		} finally {
			try {
				if (reacquired) {
					await after.query('SELECT pg_advisory_unlock($1)', [key]);
				}
			} finally {
				after.release();
			}
		}
	});

	it('withAdvisoryLock releases a lock whose grant the boolean parser hides (#1733)', async () => {
		const key = 341_001_733n;
		const received: string[] = [];
		const pool = new pg.Pool({
			connectionString: process.env.DATABASE_URL,
			max: 1,
			types: {
				getTypeParser: ((oid: number, format?: 'text') =>
					oid === 16
						? (value: string) => {
								received.push(value);
								return value === 't' ? 1 : 0;
							}
						: pg.types.getTypeParser(
								oid,
								format,
							)) as typeof pg.types.getTypeParser,
			},
		});
		const client = await pool.connect();
		const session = async () =>
			(await client.query('SELECT pg_backend_pid() AS pid')).rows;
		try {
			const before = await session();
			// Another lock of the same session, which the refusal must not free.
			const kept = 341_001_734n;
			await client.query('SELECT pg_advisory_lock($1)', [kept]);
			const callback = vi.fn();
			await expect(
				createPgAdapter(client, { borrowedClient: true }).withAdvisoryLock(
					key,
					callback,
					{ wait: 'try' },
				),
			).rejects.toThrow(
				/the database returned a boolean and the driver gave a value of type number/,
			);
			expect(callback).not.toHaveBeenCalled();
			// The session that failed is still open: only an unlock frees the lock.
			expect(received[0]).toBe('t');
			expect(await session()).toEqual(before);
			const contender = await (await getTestPool()).connect();
			try {
				const lock = await contender.query<{ locked: boolean }>(
					'SELECT pg_try_advisory_lock($1) AS locked',
					[key],
				);
				expect(lock.rows).toEqual([{ locked: true }]);
				const other = await contender.query<{ locked: boolean }>(
					'SELECT pg_try_advisory_lock($1) AS locked',
					[kept],
				);
				expect(other.rows).toEqual([{ locked: false }]);
			} finally {
				try {
					await contender.query('SELECT pg_advisory_unlock_all()');
				} finally {
					contender.release();
				}
			}
		} finally {
			client.release();
			await pool.end();
		}
	});

	it('FOR SHARE executes without error', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: jobSchema.model, adapter });
		const scoped = orm.withSchema(SCHEMA);

		const jobs = await scoped.transaction(async (tx) => {
			return tx.select('jobs').forShare().all();
		});

		expect(jobs.length).toBe(5);
	});

	it('FOR UPDATE SKIP LOCKED returns all rows when none locked', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: jobSchema.model, adapter });
		const scoped = orm.withSchema(SCHEMA);

		const jobs = await scoped.transaction(async (tx) => {
			return tx.select('jobs').forUpdate().skipLocked().all();
		});

		expect(jobs.length).toBe(5);
	});

	it('reports affected row counts for UPDATE and DELETE terminals', async () => {
		const adapter = await getTestAdapter();
		const orm = createOrm({ model: jobSchema.model, adapter });
		const scoped = orm.withSchema(SCHEMA);
		const rollback = new Error('rollback affectedRows probe');

		await expect(
			scoped.transaction(async (tx) => {
				const mutations = stringMutationOrm(tx);
				const updated = await mutations
					.update('jobs')
					.set({ workerId: 'affected-rows-probe' })
					.where(eq('status', 'pending'))
					.affectedRows();
				const deleted = await mutations
					.delete('jobs')
					.where(eq('workerId', 'affected-rows-probe'))
					.affectedRows();

				expect(updated).toBe(5);
				expect(deleted).toBe(5);
				throw rollback;
			}),
		).rejects.toBe(rollback);
	});

	// ========================================================================
	// Concurrent job claim (core pattern)
	// ========================================================================

	it('two concurrent workers each claim a different job', async () => {
		const pool = await getTestPool();
		const s = sql.ref(SCHEMA);

		// Reset all jobs to pending
		await sql`UPDATE ${s}.jobs SET status = 'pending', worker_id = NULL`.execute(
			pool,
		);

		// Worker function: claim highest-priority pending job
		async function claimJob(workerId: string): Promise<number | null> {
			const client = await pool.connect();
			try {
				await client.query('BEGIN');

				// SELECT ... FOR UPDATE SKIP LOCKED — concurrent-safe claim
				const result = await client.query(
					`SELECT id FROM "${SCHEMA}".jobs
					 WHERE status = 'pending'
					 ORDER BY priority DESC
					 LIMIT 1
					 FOR UPDATE SKIP LOCKED`,
				);

				if (result.rows.length === 0) {
					await client.query('ROLLBACK');
					return null;
				}

				const jobId = result.rows[0].id as number;

				// Claim the job
				await client.query(
					`UPDATE "${SCHEMA}".jobs SET status = 'running', worker_id = $1 WHERE id = $2`,
					[workerId, jobId],
				);

				await client.query('COMMIT');
				return jobId;
			} catch {
				await client.query('ROLLBACK');
				return null;
			} finally {
				client.release();
			}
		}

		// Run two workers concurrently
		const [job1, job2] = await Promise.all([
			claimJob('worker-1'),
			claimJob('worker-2'),
		]);

		// Both should have claimed a job
		expect(job1).not.toBeNull();
		expect(job2).not.toBeNull();

		// Each gets a DIFFERENT job (SKIP LOCKED prevents double-claim)
		expect(job1).not.toBe(job2);

		// Verify DB state: exactly 2 jobs are running
		const running = await sql`
			SELECT id, worker_id FROM ${s}.jobs WHERE status = 'running' ORDER BY id
		`.execute(pool);

		expect(running.rows.length).toBe(2);

		// Each worker owns exactly one job
		const workers = running.rows.map(
			(r: Record<string, unknown>) => r.worker_id,
		);
		expect(workers).toContain('worker-1');
		expect(workers).toContain('worker-2');
	});

	it('NOWAIT fails immediately when row is locked', async () => {
		const pool = await getTestPool();
		const s = sql.ref(SCHEMA);

		// Reset all jobs
		await sql`UPDATE ${s}.jobs SET status = 'pending', worker_id = NULL`.execute(
			pool,
		);

		const client1 = await pool.connect();
		const client2 = await pool.connect();

		try {
			// Worker 1: lock all rows
			await client1.query('BEGIN');
			await client1.query(`SELECT * FROM "${SCHEMA}".jobs FOR UPDATE`);

			// Worker 2: try NOWAIT — should fail immediately
			await client2.query('BEGIN');
			await expect(
				client2.query(`SELECT * FROM "${SCHEMA}".jobs FOR UPDATE NOWAIT`),
			).rejects.toThrow(/could not obtain lock/);

			await client2.query('ROLLBACK');
			await client1.query('ROLLBACK');
		} finally {
			client1.release();
			client2.release();
		}
	});

	it.each([false, true])(
		'locks the table rows a batch is joined to (#1225), guarded %s',
		async (guarded) => {
			const pool = await getTestPool();
			for (const scoped of [true, false]) {
				const reader = await pool.connect();
				const other = await pool.connect();
				try {
					if (!scoped) await reader.query(`SET search_path TO ${SCHEMA}`);
					const base = createOrm({
						schema: jobSchema,
						adapter: createPgAdapter(reader as never, {
							model: jobSchema.model,
							borrowedClient: true,
						}),
						suppressDxWarnings: true,
					});
					const orm = scoped ? base.withSchema(SCHEMA) : base;
					await reader.query('BEGIN');
					await reader.query('SET LOCAL array_nulls TO on');
					const batch = guarded
						? batchValues([[1], [null]], ['id', 'label'], ['integer', 'text'], {
								alias: 'b',
							})
						: batchValues([[1]], ['id'], ['integer'], { alias: 'b' });
					const locked = await orm
						.select('jobs')
						.join(batch, {
							on: eq('jobs.id', exprRef('b.id')),
						})
						.columns(['id'])
						.forUpdate()
						.all();
					expect(locked, `withSchema: ${scoped}`).toEqual([{ id: 1 }]);

					await other.query('BEGIN');
					await other.query(
						`SELECT id FROM "${SCHEMA}".jobs WHERE id = 2 FOR UPDATE NOWAIT`,
					);
					await expect(
						other.query(
							`SELECT id FROM "${SCHEMA}".jobs WHERE id = 1 FOR UPDATE NOWAIT`,
						),
					).rejects.toThrow(/could not obtain lock/);
				} finally {
					await other.query('ROLLBACK').catch(() => undefined);
					await reader.query('ROLLBACK').catch(() => undefined);
					if (!scoped) await reader.query('RESET search_path');
					reader.release();
					other.release();
				}
			}
		},
	);

	it('lock_timeout raises a typed transaction timeout under a held lock', async () => {
		const pool = await getTestPool();
		const holder = await pool.connect();
		try {
			await holder.query('BEGIN');
			await holder.query(
				`SELECT * FROM "${SCHEMA}".jobs WHERE id = 1 FOR UPDATE`,
			);

			const adapter = await getTestAdapter();
			const error = await (async (): Promise<unknown> => {
				try {
					await adapter.transaction(
						async (tx) => {
							await tx.executeRaw(
								`SELECT * FROM "${SCHEMA}".jobs WHERE id = 1 FOR UPDATE`,
							);
						},
						{ lockTimeoutMs: 50 },
					);
				} catch (caught) {
					return caught;
				}
				throw new Error('Expected lock timeout');
			})();

			expect(error).toBeInstanceOf(PgTransactionTimeoutError);
			expect((error as PgTransactionTimeoutError).timeout).toBe('lock_timeout');
		} finally {
			await holder.query('ROLLBACK').catch(() => undefined);
			holder.release();
		}
	});

	it('sets idle and whole-transaction timeouts locally and gates transaction_timeout by server version', async () => {
		const pool = await getTestPool();
		const adapter = createPgAdapter(pool);
		const orm = createOrm({ schema: jobSchema, adapter });
		const version = Number(
			(await pool.query('SHOW server_version_num')).rows[0].server_version_num,
		);
		const idleSql =
			"SELECT current_setting('idle_in_transaction_session_timeout') AS timeout";
		await expect(
			orm.transaction((tx) => tx.sql(idleSql).all(), {
				idleInTransactionTimeoutMs: 2345,
			}),
		).resolves.toEqual([{ timeout: '2345ms' }]);

		const callback = vi.fn(async () => undefined);
		if (version < 170000) {
			const refusal = orm.transaction(callback, { transactionTimeoutMs: 3456 });
			await expect(refusal).rejects.toBeInstanceOf(PgTransactionOptionsError);
			await expect(refusal).rejects.toThrow(
				'transactionTimeoutMs requires PostgreSQL 17 or newer',
			);
			expect(callback).not.toHaveBeenCalled();
		} else {
			const totalSql =
				"SELECT current_setting('transaction_timeout') AS timeout";
			await expect(
				orm.transaction((tx) => tx.sql(totalSql).all(), {
					transactionTimeoutMs: 3456,
				}),
			).resolves.toEqual([{ timeout: '3456ms' }]);
			await expect(adapter.executeRaw(totalSql)).resolves.toEqual([
				{ timeout: '0' },
			]);
		}
		await expect(adapter.executeRaw(idleSql)).resolves.toEqual([
			{ timeout: '0' },
		]);
		await orm.transaction(async (outer) => {
			await expect(
				outer.transaction((inner) => inner.sql(idleSql).all(), {
					idleInTransactionTimeoutMs: 2345,
				}),
			).resolves.toEqual([{ timeout: '2345ms' }]);
			await expect(outer.sql(idleSql).all()).resolves.toEqual([
				{ timeout: '0' },
			]);
		});
	});

	it('refuses to arm or replace the physical transaction deadline from a savepoint', async () => {
		const pool = await getTestPool();
		const orm = createOrm({
			schema: jobSchema,
			adapter: createPgAdapter(pool),
		});
		const version = Number(
			(await pool.query('SHOW server_version_num')).rows[0].server_version_num,
		);
		const callback = vi.fn(async () => undefined);
		for (const options of [
			undefined,
			...(version >= 170000 ? [{ transactionTimeoutMs: 2000 }] : []),
		]) {
			await orm.transaction(async (parent) => {
				await expect(
					parent.transaction(callback, { transactionTimeoutMs: 100 }),
				).rejects.toThrow(
					'transactionTimeoutMs applies to the physical transaction and cannot be set in a savepoint',
				);
				if (version >= 170000) {
					await expect(
						parent.sql('SHOW transaction_timeout').all(),
					).resolves.toEqual([
						{ transaction_timeout: options === undefined ? '0' : '2s' },
					]);
				}
			}, options);
		}
		expect(callback).not.toHaveBeenCalled();
	});

	it('rolls back the physical transaction even if its callback catches a savepoint failure and waits', async ({
		skip,
	}) => {
		const pool = await getTestPool();
		if (
			Number(
				(await pool.query('SHOW server_version_num')).rows[0]
					.server_version_num,
			) < 170000
		)
			skip();
		const orm = createOrm({
			schema: jobSchema,
			adapter: createPgAdapter(pool),
		});
		const rows = `SELECT status FROM "${SCHEMA}".jobs WHERE status = 'lost-deadline'`;
		let callbackFinished = false;
		let written: unknown;
		const observed = vi.fn<(error: unknown) => void>();
		const aborted = orm.transaction(
			async (parent) => {
				written = await parent
					.sql(
						`INSERT INTO "${SCHEMA}".jobs (status, priority) VALUES ('lost-deadline', 1) RETURNING status`,
					)
					.all();
				await parent
					.transaction((child) => child.sql('SELECT 1 / 0').all())
					.catch(observed);
				await delay(400);
				callbackFinished = true;
			},
			{ transactionTimeoutMs: 1000 },
		);
		const result = await aborted.catch((error: unknown) => error);
		expect(result).toBeInstanceOf(PgTransactionAbortedError);
		expect(result).toMatchObject({
			name: 'PgTransactionAbortedError',
			cause: {
				message:
					'PostgreSQL transaction_timeout could not be preserved during savepoint recovery',
				cause: { code: '22012' },
			},
		});
		await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
		expect(observed.mock.calls[0]?.[0]).toBe(result);
		expect(written).toEqual([{ status: 'lost-deadline' }]);
		expect(callbackFinished).toBe(false);
		expect((await pool.query(rows)).rows).toEqual([]);
	});

	it('rolls back a recovered SQL failure on a borrowed client and preserves a caller-owned transaction', async ({
		skip,
	}) => {
		const pool = await getTestPool();
		if (
			Number(
				(await pool.query('SHOW server_version_num')).rows[0]
					.server_version_num,
			) < 170000
		)
			skip();
		const client = await pool.connect();
		try {
			const adapter = createPgAdapter(client, {
				borrowedClient: true,
				managedTransactions: true,
			});
			await expect(
				adapter.transaction(
					async (parent) => {
						await parent.executeRaw(
							`INSERT INTO "${SCHEMA}".jobs (status, priority) VALUES ('borrowed-deadline', 1)`,
						);
						await parent
							.transaction((child) => child.executeRaw('SELECT 1 / 0'))
							.catch(() => undefined);
					},
					{ transactionTimeoutMs: 2000 },
				),
			).rejects.toBeInstanceOf(PgTransactionAbortedError);
			const rows = `SELECT status FROM "${SCHEMA}".jobs WHERE status = 'borrowed-deadline'`;
			expect((await client.query(rows)).rows).toEqual([]);
			await expect(
				adapter.transaction((tx) => tx.executeRaw('SHOW transaction_timeout'), {
					transactionTimeoutMs: 1000,
				}),
			).resolves.toEqual([{ transaction_timeout: '1s' }]);

			await client.query('BEGIN');
			await client.query("SET LOCAL transaction_timeout = '2s'");
			await client.query(
				`INSERT INTO "${SCHEMA}".jobs (status, priority) VALUES ('borrowed-deadline', 1)`,
			);
			const callback = vi.fn(async () => undefined);
			await expect(
				adapter.transaction(callback, { transactionTimeoutMs: 100 }),
			).rejects.toBeInstanceOf(PgTransactionOptionsError);
			expect(callback).not.toHaveBeenCalled();
			expect((await client.query('SHOW transaction_timeout')).rows).toEqual([
				{ transaction_timeout: '2s' },
			]);
			await client.query('COMMIT');
			expect((await client.query(rows)).rows).toEqual([
				{ status: 'borrowed-deadline' },
			]);
		} finally {
			await client.query('ROLLBACK').catch(() => undefined);
			client.release();
		}
	});

	it('preserves the armed deadline when a savepoint callback throws without a SQL error', async ({
		skip,
	}) => {
		const pool = await getTestPool();
		if (
			Number(
				(await pool.query('SHOW server_version_num')).rows[0]
					.server_version_num,
			) < 170000
		)
			skip();
		const orm = createOrm({
			schema: jobSchema,
			adapter: createPgAdapter(pool),
		});
		const failure = new Error('application failure');
		await expect(
			orm.transaction(
				async (parent) => {
					await expect(
						parent.transaction(async () => {
							throw failure;
						}),
					).rejects.toBe(failure);
					return parent.sql('SHOW transaction_timeout').all();
				},
				{ transactionTimeoutMs: 2000 },
			),
		).resolves.toEqual([{ transaction_timeout: '2s' }]);
	});

	it('reports a fatal idle transaction timeout and replaces the dead connection', async () => {
		const pool = await getTestPool();
		const adapter = createPgAdapter(pool);
		let endedPid: number | undefined;
		let callbackResumed = false;
		const expired = adapter.transaction(
			async (tx) => {
				const [row] = await tx.executeRaw<{ pid: number }>(
					'SELECT pg_backend_pid() AS pid',
				);
				endedPid = row?.pid;
				await delay(500);
				callbackResumed = true;
				await tx.executeRaw('SELECT 1');
			},
			{ idleInTransactionTimeoutMs: 100 },
		);
		await expect(expired).rejects.toBeInstanceOf(
			PgTransactionSessionTimeoutError,
		);
		await expect(expired).rejects.toMatchObject({
			timeout: 'idle_in_transaction_session_timeout',
			cause: { code: '25P03', severity: 'FATAL' },
		});
		expect(callbackResumed).toBe(false);
		expect(endedPid).toEqual(expect.any(Number));
		const result = await pool.query(
			'SELECT pg_backend_pid() AS pid, EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1) AS expired_backend_exists',
			[endedPid],
		);
		expect(result.rows).toEqual([
			{ pid: expect.any(Number), expired_backend_exists: false },
		]);
		expect(result.rows[0].pid).not.toBe(endedPid);
	});

	it('reports session expiry from a savepoint even if the outer callback handles it', async () => {
		const pool = await getTestPool();
		let callbackFinished = false;
		const orm = createOrm({
			schema: jobSchema,
			adapter: createPgAdapter(pool),
		});
		const expired = orm.transaction(async (outer) => {
			await outer
				.sql(
					`INSERT INTO "${SCHEMA}".jobs (status, priority) VALUES ('nested-idle-timeout', 1)`,
				)
				.execute();
			await expect(
				outer.transaction(
					async (inner) => {
						await inner.sql('SELECT 1').execute();
						await delay(500);
					},
					{ idleInTransactionTimeoutMs: 100 },
				),
			).rejects.toBeInstanceOf(PgTransactionSessionTimeoutError);
			await delay(400);
			callbackFinished = true;
			return 'handled';
		});
		await expect(expired).rejects.toMatchObject({
			name: 'PgTransactionSessionTimeoutError',
			timeout: 'idle_in_transaction_session_timeout',
			cause: { code: '25P03', severity: 'FATAL' },
		});
		expect(callbackFinished).toBe(false);
		expect(
			(
				await pool.query(
					`SELECT status FROM "${SCHEMA}".jobs WHERE status = 'nested-idle-timeout'`,
				)
			).rows,
		).toEqual([]);
	});

	it('reports a fatal whole-transaction timeout and rolls back its work', async ({
		skip,
	}) => {
		const pool = await getTestPool();
		if (
			Number(
				(await pool.query('SHOW server_version_num')).rows[0]
					.server_version_num,
			) < 170000
		)
			skip();

		const adapter = createPgAdapter(pool);
		let inserted: { status: string }[] | undefined;
		await expect(
			adapter.transaction(
				async (tx) => {
					inserted = await tx.executeRaw<{ status: string }>(
						`INSERT INTO "${SCHEMA}".jobs (status, priority) VALUES ('total-timeout', 1) RETURNING status`,
					);
					await tx.executeRaw('SELECT pg_sleep(1)');
				},
				{ transactionTimeoutMs: 300 },
			),
		).rejects.toMatchObject({
			name: 'PgTransactionSessionTimeoutError',
			timeout: 'transaction_timeout',
			cause: { code: '25P04', severity: 'FATAL' },
		});
		expect(inserted).toEqual([{ status: 'total-timeout' }]);
		expect(
			(
				await pool.query(
					`SELECT status FROM "${SCHEMA}".jobs WHERE status = 'total-timeout'`,
				)
			).rows,
		).toEqual([]);
	});

	it.for(['callback', 'savepoint'] as const)(
		'keeps the active-query timeout when the %s observes the failure',
		async (path, { skip }) => {
			const pool = await getTestPool();
			if (
				Number(
					(await pool.query('SHOW server_version_num')).rows[0]
						.server_version_num,
				) < 170000
			)
				skip();
			const adapter = createPgAdapter(pool);
			const observed = vi.fn<(error: unknown) => void>();
			const expired = adapter.transaction(
				async (outer) => {
					try {
						if (path === 'savepoint') {
							await outer.transaction((inner) =>
								inner.executeRaw('SELECT pg_sleep(1)'),
							);
						} else {
							await outer.executeRaw('SELECT pg_sleep(1)');
						}
					} catch (error) {
						observed(error);
					}
				},
				{ transactionTimeoutMs: 200 },
			);
			const failure = await expired.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(PgTransactionSessionTimeoutError);
			expect(failure).toMatchObject({
				timeout: 'transaction_timeout',
				cause: { code: '25P04', severity: 'FATAL' },
			});
			await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
			const result = observed.mock.calls[0]?.[0];
			if (path === 'savepoint') expect(result).toBe(failure);
			else expect(result).toBe((failure as Error).cause);
		},
	);

	it('AbortSignal destroys a pool-owned transaction blocked on a row lock', async () => {
		const pool = await getTestPool();
		const holder = await pool.connect();
		const adapter = await getTestAdapter();
		const controller = new AbortController();
		let abortTimer: ReturnType<typeof setTimeout> | undefined;

		try {
			await holder.query('BEGIN');
			await holder.query(
				`SELECT * FROM "${SCHEMA}".jobs WHERE id = 1 FOR UPDATE`,
			);

			abortTimer = setTimeout(() => controller.abort(), 50);
			const error = await (async (): Promise<unknown> => {
				try {
					await adapter.transaction(
						async (tx) => {
							await tx.executeRaw(
								`SELECT * FROM "${SCHEMA}".jobs WHERE id = 1 FOR UPDATE`,
							);
						},
						{ signal: controller.signal },
					);
				} catch (caught) {
					return caught;
				}
				throw new Error('Expected AbortSignal transaction abort');
			})();

			expect(error).toBeInstanceOf(PgTransactionAbortSignalError);
		} finally {
			if (abortTimer !== undefined) clearTimeout(abortTimer);
			await holder.query('ROLLBACK').catch(() => undefined);
			holder.release();
		}

		await expect(
			adapter.transaction(
				async (tx) => {
					await tx.executeRaw(
						`SELECT * FROM "${SCHEMA}".jobs WHERE id = 1 FOR UPDATE`,
					);
				},
				{ lockTimeoutMs: 100 },
			),
		).resolves.toBeUndefined();
	});

	it.each([
		{
			entryPoint: 'orm.transaction()',
			errorClass: PgTransactionAbortSignalError,
			run: (
				adapter: PgAdapter,
				fn: () => Promise<unknown>,
				signal: AbortSignal,
			): Promise<unknown> =>
				createOrm({ schema: jobSchema, adapter }).transaction(fn, { signal }),
		},
		{
			entryPoint: 'orm.withPinnedConnection()',
			errorClass: PgPinnedConnectionAbortSignalError,
			run: (
				adapter: PgAdapter,
				fn: () => Promise<unknown>,
				signal: AbortSignal,
			): Promise<unknown> =>
				createOrm({ schema: jobSchema, adapter }).withPinnedConnection(fn, {
					signal,
				}),
		},
		{
			entryPoint: 'withAdvisoryLock()',
			errorClass: PgPinnedConnectionAbortSignalError,
			run: (
				adapter: PgAdapter,
				fn: () => Promise<unknown>,
				signal: AbortSignal,
			): Promise<unknown> => adapter.withAdvisoryLock(1737n, fn, { signal }),
		},
		{
			entryPoint: "withAdvisoryLock({ wait: 'try' })",
			errorClass: PgPinnedConnectionAbortSignalError,
			run: (
				adapter: PgAdapter,
				fn: () => Promise<unknown>,
				signal: AbortSignal,
			): Promise<unknown> =>
				adapter.withAdvisoryLock(1737n, fn, { wait: 'try', signal }),
		},
	])(
		'AbortSignal ends the wait of $entryPoint for a busy pool and keeps the connection',
		async ({ errorClass, run }) => {
			const pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
			});
			const borrowed = new Set<pg.PoolClient>();
			pool.on('acquire', (client) => borrowed.add(client));
			pool.on('release', (_error, client) => borrowed.delete(client));
			try {
				const adapter = createPgAdapter(pool) as PgAdapter;
				const controller = new AbortController();
				const fn = vi.fn(async () => undefined);
				const holder = await pool.connect();
				const query = vi.spyOn(holder, 'query');
				let held: unknown;
				try {
					held = (await holder.query('SELECT pg_backend_pid() AS pid')).rows;
					const call = run(adapter, fn, controller.signal).then(
						() => 'resolved',
						(error: unknown) => error,
					);
					await vi.waitFor(() => expect(pool.waitingCount).toBe(1));
					controller.abort();
					expect(
						await Promise.race([call, delay(1000, 'still waiting')]),
					).toBeInstanceOf(errorClass);
					// pg cannot withdraw the request, as the transactions guide states.
					expect(pool.waitingCount).toBe(1);
				} finally {
					holder.release();
				}

				await vi.waitFor(() =>
					expect({
						total: pool.totalCount,
						idle: pool.idleCount,
						waiting: pool.waitingCount,
					}).toEqual({ total: 1, idle: 1, waiting: 0 }),
				);
				// The waiting request then received this same client: only the holder
				// has sent SQL on it.
				expect(query).toHaveBeenCalledOnce();
				expect(held).toEqual([{ pid: expect.any(Number) }]);
				expect(
					(await pool.query('SELECT pg_backend_pid() AS pid')).rows,
				).toEqual(held);
				expect(fn).not.toHaveBeenCalled();
			} finally {
				// A leaked client would keep end() pending and hide the failed assertion.
				for (const client of borrowed) client.release(true);
				await pool.end();
			}
		},
	);

	it('SKIP LOCKED returns empty when all rows are locked', async () => {
		const pool = await getTestPool();

		const client1 = await pool.connect();
		const client2 = await pool.connect();

		try {
			// Worker 1: lock all rows
			await client1.query('BEGIN');
			await client1.query(`SELECT * FROM "${SCHEMA}".jobs FOR UPDATE`);

			// Worker 2: SKIP LOCKED returns empty set
			await client2.query('BEGIN');
			const result = await client2.query(
				`SELECT * FROM "${SCHEMA}".jobs FOR UPDATE SKIP LOCKED`,
			);
			expect(result.rows.length).toBe(0);

			await client2.query('ROLLBACK');
			await client1.query('ROLLBACK');
		} finally {
			client1.release();
			client2.release();
		}
	});
});
