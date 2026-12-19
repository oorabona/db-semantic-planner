/**
 * Transactions E2E Tests
 *
 * Tests transaction support: basic commit/rollback, nested, and schema-scoped.
 */

import { PgAdapter } from '@dbsp/adapter-pgsql';
import { createHookManager, createOrm } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	blogSchema,
	closeTestDb,
	createBlogSchema,
	dropBlogSchema,
	getTestAdapter,
	getTestPool,
	seedBlogData,
} from './testkit/index.js';
import { sql } from './testkit/sql.js';

describe('Transactions', () => {
	const SCHEMA = 'transactions_e2e';
	const rawTable = `"${SCHEMA}"."raw_statements"`;
	const insertRaw = `INSERT INTO ${rawTable} (id, title) VALUES ($1, $2)`;
	const selectRaw = `SELECT id, title FROM ${rawTable} WHERE id = $1`;

	beforeAll(async () => {
		await dropBlogSchema(SCHEMA);
		await createBlogSchema(SCHEMA);
		await seedBlogData(SCHEMA);

		// Advance sequences past seed data to avoid PK conflicts
		const pool = await getTestPool();
		await pool.query(
			`CREATE TABLE ${rawTable} (id integer PRIMARY KEY, title text NOT NULL)`,
		);
		const s = sql.ref(SCHEMA);
		await sql`SELECT setval(pg_get_serial_sequence('${s}.posts', 'id'), (SELECT MAX(id) FROM ${s}.posts))`.execute(
			pool,
		);
		await sql`SELECT setval(pg_get_serial_sequence('${s}.authors', 'id'), (SELECT MAX(id) FROM ${s}.authors))`.execute(
			pool,
		);
	});

	afterAll(async () => {
		await dropBlogSchema(SCHEMA);
		await closeTestDb();
	});

	it('rejects a legacy raw call before it can reach PostgreSQL', async () => {
		const adapter = await getTestAdapter();
		const executeRaw = vi.spyOn(adapter, 'executeRaw');
		const orm = createOrm({ schema: blogSchema, adapter });
		const legacy = orm as unknown as {
			raw(text: string, values: readonly unknown[]): Promise<unknown>;
		};
		const invoke = vi.fn(() => legacy.raw('SELECT $1::integer AS id', [17]));
		try {
			expect(invoke).toThrow(/raw is not a function/);
			expect(invoke.mock.results[0]?.value).toBeInstanceOf(TypeError);
			expect('raw' in orm).toBe(false);
			expect(executeRaw).not.toHaveBeenCalled();
		} finally {
			const outcome = invoke.mock.results[0];
			executeRaw.mockRestore();
			if (outcome?.type === 'return') await outcome.value;
		}
	});

	it('inspects SQL before any execution', async () => {
		const adapter = await getTestAdapter();
		const executeRaw = vi.spyOn(adapter, 'executeRaw');
		const beforeRead = vi.fn();
		const afterRead = vi.fn();
		const hooks = createHookManager()
			.beforeQuery(() => {
				beforeRead();
			})
			.afterQuery((_ctx, rows) => {
				afterRead();
				return rows;
			});
		const orm = createOrm({ schema: blogSchema, adapter, hooks });
		const observer = await (await getTestPool()).connect();
		try {
			await orm.withSchema(SCHEMA).select('posts').limit(1).all();
			expect(beforeRead).toHaveBeenCalledTimes(1);
			expect(afterRead).toHaveBeenCalledTimes(1);

			const text = ` ${insertRaw} RETURNING id, title\n`;
			const params = [1, 'submitted'];
			const statement = orm.sql<{ id: number; title: string }>(text, params);
			expect(executeRaw).not.toHaveBeenCalled();
			params[1] = 'changed input';
			expect(await statement).toBe(statement);
			expect(executeRaw).not.toHaveBeenCalled();
			const dump = statement.dump();
			expect(dump).toEqual({ sql: text, params: [1, 'submitted'] });
			expect(Reflect.set(dump.params, 1, 'changed dump')).toBe(true);
			expect(executeRaw).not.toHaveBeenCalled();
			expect((await observer.query(selectRaw, [1])).rows).toEqual([]);

			await expect(statement.all()).resolves.toEqual([
				{ id: 1, title: 'submitted' },
			]);
			expect(executeRaw).toHaveBeenCalledExactlyOnceWith(text, [
				1,
				'submitted',
			]);
			expect((await observer.query(selectRaw, [1])).rows).toEqual([
				{ id: 1, title: 'submitted' },
			]);

			const update = `UPDATE ${rawTable} SET title = $1 WHERE id = $2 RETURNING 9007199254740993::bigint AS n`;
			await expect(
				orm
					.sql(update, ['updated', 1], { bigintReads: { n: 'number' } })
					.execute(),
			).resolves.toBeUndefined();
			expect(executeRaw).toHaveBeenCalledTimes(2);
			expect(executeRaw).toHaveBeenNthCalledWith(2, update, ['updated', 1]);
			expect((await observer.query(selectRaw, [1])).rows).toEqual([
				{ id: 1, title: 'updated' },
			]);
			await expect(orm.sql(selectRaw, [1]).all()).resolves.toEqual([
				{ id: 1, title: 'updated' },
			]);
			await expect(orm.sql(selectRaw, [1]).execute()).resolves.toBeUndefined();
			expect(executeRaw).toHaveBeenCalledTimes(4);
			expect(executeRaw).toHaveBeenNthCalledWith(3, selectRaw, [1]);
			expect(executeRaw).toHaveBeenNthCalledWith(4, selectRaw, [1]);
			expect(beforeRead).toHaveBeenCalledTimes(1);
			expect(afterRead).toHaveBeenCalledTimes(1);
		} finally {
			executeRaw.mockRestore();
			observer.release();
		}
	});

	it('queues SQL on one pinned client in terminal order', async () => {
		const orm = createOrm({
			schema: blogSchema,
			adapter: await getTestAdapter(),
		});
		await orm.withPinnedConnection(async (pinned) => {
			const pid = (
				await pinned
					.sql<{ pid: number }>('SELECT pg_backend_pid() AS pid')
					.all()
			)[0]?.pid;
			expect(pid).toEqual(expect.any(Number));
			const writeText = `${insertRaw} RETURNING pg_backend_pid() AS pid, title`;
			const readText = `SELECT pg_backend_pid() AS pid, title FROM ${rawTable} WHERE id = $1`;
			const firstWrite = pinned.sql(writeText, [2, 'ordered']);
			const firstRead = pinned.sql(readText, [2]);
			const written = firstWrite.all();
			const observed = firstRead.all();
			await expect(written).resolves.toEqual([{ pid, title: 'ordered' }]);
			await expect(observed).resolves.toEqual([{ pid, title: 'ordered' }]);

			const builtFirst = pinned.sql(writeText, [3, 'read first']);
			const readFirst = pinned.sql(readText, [3]).all();
			await builtFirst.execute();
			await expect(readFirst).resolves.toEqual([]);
			await expect(pinned.sql(readText, [3]).all()).resolves.toEqual([
				{ pid, title: 'read first' },
			]);
		});
	});

	it('retains the ordinary rollback and output conversion behavior of SQL terminals', async () => {
		const orm = createOrm({
			schema: blogSchema,
			adapter: await getTestAdapter(),
		});
		const pool = await getTestPool();
		const rollback = new Error('ordinary raw SQL rollback');
		await expect(
			orm.transaction(async (tx) => {
				await expect(
					tx.sql(`${insertRaw} RETURNING id, title`, [4, 'rolled back']).all(),
				).resolves.toEqual([{ id: 4, title: 'rolled back' }]);
				throw rollback;
			}),
		).rejects.toBe(rollback);
		expect((await pool.query(selectRaw, [4])).rows).toEqual([]);

		const conversion = `${insertRaw} RETURNING 9007199254740993::bigint AS n`;
		const options = { bigintReads: { n: 'number' } } as const;
		await expect(
			orm.transaction((tx) =>
				tx.sql(conversion, [5, 'propagated'], options).all(),
			),
		).rejects.toBeInstanceOf(RangeError);
		expect((await pool.query(selectRaw, [5])).rows).toEqual([]);
		await orm.transaction(async (tx) => {
			await expect(
				tx.sql(conversion, [6, 'caught'], options).all(),
			).rejects.toBeInstanceOf(RangeError);
		});
		expect((await pool.query(selectRaw, [6])).rows).toEqual([
			{ id: 6, title: 'caught' },
		]);
	});

	it('keeps the existing transaction, pinned and nested SQL scope refusals', async () => {
		const orm = createOrm({
			schema: blogSchema,
			adapter: await getTestAdapter(),
		});
		const pool = await getTestPool();
		const closedTransaction = await orm.transaction(async (tx) =>
			tx.sql(insertRaw, [7, 'closed transaction']),
		);
		const closedPinned = await orm.withPinnedConnection(async (pinned) =>
			pinned.sql(insertRaw, [8, 'closed pinned']),
		);
		expect(closedTransaction.dump()).toEqual({
			sql: insertRaw,
			params: [7, 'closed transaction'],
		});
		expect(closedPinned.dump()).toEqual({
			sql: insertRaw,
			params: [8, 'closed pinned'],
		});
		for (const terminal of ['all', 'execute'] as const) {
			await expect(closedTransaction[terminal]()).rejects.toThrow(
				'This PostgreSQL transaction adapter belongs to a transaction that has ended.',
			);
			await expect(closedPinned[terminal]()).rejects.toThrow(
				'This PostgreSQL pinned connection adapter belongs to a withPinnedConnection() scope that has ended.',
			);
		}

		await orm.transaction(async (parent) => {
			const ancestor = parent.sql(insertRaw, [
				9,
				'parent while child owns the scope',
			]);
			const endedChild = await parent.transaction(async (child) => {
				await expect(ancestor.execute()).rejects.toThrow(
					'owned by another transaction adapter',
				);
				return child.sql(insertRaw, [10, 'ended child']);
			});
			await expect(endedChild.execute()).rejects.toThrow(
				'This PostgreSQL transaction adapter belongs to a transaction that has ended.',
			);
		});
		expect(
			(await pool.query(`SELECT id FROM ${rawTable} WHERE id BETWEEN 7 AND 10`))
				.rows,
		).toEqual([]);
	});

	it('preserves the SQL refusal before and after aborted scope cleanup', async () => {
		const orm = createOrm({
			schema: blogSchema,
			adapter: await getTestAdapter(),
		});
		const pool = await getTestPool();
		const abort = new AbortController();
		let entered!: (statement: ReturnType<typeof orm.sql>) => void;
		const ready = new Promise<ReturnType<typeof orm.sql>>((resolve) => {
			entered = resolve;
		});
		let leave!: () => void;
		const held = new Promise<void>((resolve) => {
			leave = resolve;
		});
		const transaction = orm.transaction(
			async (tx) => {
				entered(tx.sql(insertRaw, [11, 'aborted']));
				await held;
			},
			{ signal: abort.signal },
		);
		let statement: ReturnType<typeof orm.sql>;
		try {
			statement = await Promise.race([
				ready,
				transaction.then(() => {
					throw new Error('Transaction finished before entering its callback');
				}),
			]);
			abort.abort();
			await expect(transaction).rejects.toThrow(
				'transaction aborted via AbortSignal',
			);
			const executeRaw = vi.spyOn(PgAdapter.prototype, 'executeRaw');
			try {
				const result = statement.execute().catch((error: unknown) => error);
				expect(executeRaw).toHaveBeenCalledExactlyOnceWith(insertRaw, [
					11,
					'aborted',
				]);
				const portResult = executeRaw.mock.results[0]?.value;
				await expect(portResult).rejects.toThrow(
					'Client was closed and is not queryable',
				);
				expect(await result).toBe(
					await portResult.catch((error: unknown) => error),
				);
			} finally {
				executeRaw.mockRestore();
			}
		} finally {
			leave();
		}
		await expect
			.poll(async () =>
				statement.execute().catch((error: unknown) => (error as Error).message),
			)
			.toBe(
				'This PostgreSQL transaction adapter belongs to a transaction that has ended.',
			);
		expect((await pool.query(selectRaw, [11])).rows).toEqual([]);
	});

	describe('Basic transaction', () => {
		it('should commit on success', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ schema: blogSchema, adapter });
			const scoped = orm.withSchema(SCHEMA);

			// Arrange
			const before = await scoped.select('posts').all();
			const countBefore = before.length;

			// Act
			await scoped.transaction(async (tx) => {
				await tx
					.into(tx.tables.posts)
					.values({
						title: 'Tx Post',
						content: 'Created in transaction',
						published: false,
						authorId: 1,
					})
					.execute();
			});

			// Assert
			const after = await scoped.select('posts').all();
			expect(after.length).toBe(countBefore + 1);
		});

		it('should rollback on error', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ schema: blogSchema, adapter });
			const scoped = orm.withSchema(SCHEMA);

			// Arrange
			const before = await scoped.select('posts').all();
			const countBefore = before.length;

			// Act
			await expect(
				scoped.transaction(async (tx) => {
					await tx
						.into(tx.tables.posts)
						.values({
							title: 'Rollback Post',
							content: 'Should not persist',
							published: false,
							authorId: 1,
						})
						.execute();
					throw new Error('Intentional failure');
				}),
			).rejects.toThrow('Intentional failure');

			// Assert — row NOT persisted
			const after = await scoped.select('posts').all();
			expect(after.length).toBe(countBefore);
		});

		it('should return callback result on commit', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ schema: blogSchema, adapter });
			const scoped = orm.withSchema(SCHEMA);

			const result = await scoped.transaction(async (tx) => {
				const posts = await tx.select('posts').all();
				return { count: posts.length };
			});

			expect(result).toHaveProperty('count');
			expect(typeof result.count).toBe('number');
		});

		it('repeatable read read-only transaction keeps a stable snapshot', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ schema: blogSchema, adapter });
			const scoped = orm.withSchema(SCHEMA);
			const pool = await getTestPool();
			const s = sql.ref(SCHEMA);
			const marker = `Snapshot Post ${Date.now()}`;

			const [before, after] = await scoped.transaction(
				async (tx) => {
					const beforeRows = await tx
						.sql<{ count_value: number }>(
							`SELECT count(*)::integer AS count_value FROM "${SCHEMA}".posts WHERE title LIKE 'Snapshot Post%'`,
						)
						.all();
					await sql`
						INSERT INTO ${s}.posts (title, content, published, author_id)
						VALUES (${marker}, 'Concurrent commit', false, 1)
					`.execute(pool);
					const afterRows = await tx
						.sql<{ count_value: number }>(
							`SELECT count(*)::integer AS count_value FROM "${SCHEMA}".posts WHERE title LIKE 'Snapshot Post%'`,
						)
						.all();
					return [
						beforeRows[0]?.count_value ?? 0,
						afterRows[0]?.count_value ?? 0,
					] as const;
				},
				{ isolationLevel: 'repeatable read', readOnly: true },
			);

			expect(after).toBe(before);

			const committed = await sql`
				SELECT count(*)::integer AS count_value
				FROM ${s}.posts
				WHERE title = ${marker}
			`.execute(pool);
			expect(committed.rows[0]?.count_value).toBe(1);
		});
	});

	describe('Nested transaction', () => {
		it('should reuse parent transaction context', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ schema: blogSchema, adapter });
			const scoped = orm.withSchema(SCHEMA);

			const before = await scoped.select('posts').all();
			const countBefore = before.length;

			// Outer with nested inner
			await scoped.transaction(async (outer) => {
				await outer
					.into(outer.tables.posts)
					.values({
						title: 'Outer Post',
						content: 'From outer tx',
						published: false,
						authorId: 1,
					})
					.execute();

				await outer.transaction(async (inner) => {
					await inner
						.into(inner.tables.posts)
						.values({
							title: 'Inner Post',
							content: 'From inner tx',
							published: false,
							authorId: 1,
						})
						.execute();
				});
			});

			// Assert — both rows persisted
			const after = await scoped.select('posts').all();
			expect(after.length).toBe(countBefore + 2);
		});

		it('should rollback all on inner error', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ schema: blogSchema, adapter });
			const scoped = orm.withSchema(SCHEMA);

			const before = await scoped.select('posts').all();
			const countBefore = before.length;

			await expect(
				scoped.transaction(async (outer) => {
					await outer
						.into(outer.tables.posts)
						.values({
							title: 'Will Rollback',
							content: 'Neither should persist',
							published: false,
							authorId: 1,
						})
						.execute();

					await outer.transaction(async (inner) => {
						await inner
							.into(inner.tables.posts)
							.values({
								title: 'Inner Will Rollback',
								content: 'Neither should persist',
								published: false,
								authorId: 1,
							})
							.execute();
						throw new Error('Inner failure');
					});
				}),
			).rejects.toThrow('Inner failure');

			// Assert — neither row persisted
			const after = await scoped.select('posts').all();
			expect(after.length).toBe(countBefore);
		});
	});
});
