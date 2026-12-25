/**
 * STREAMING-001: Cursor/Streaming Support E2E Tests
 *
 * Tests streaming functionality with real PostgreSQL database.
 * Uses the blog schema for comprehensive testing.
 */

import {
	PgTransactionOptionsError,
	PgTransactionTimeoutError,
} from '@dbsp/adapter-pgsql';
import { createOrm, type Dump, eq } from '@dbsp/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	blogModel,
	closeTestDb,
	createBlogSchema,
	dropBlogSchema,
	getPgsqlAdapter,
	getTestAdapter,
	getTestPool,
	seedBlogData,
	sql,
} from './testkit/index.js';

describe('STREAMING-001: Cursor/Streaming Support', () => {
	const SCHEMA = 'streaming_e2e';

	beforeAll(async () => {
		await dropBlogSchema(SCHEMA);
		await createBlogSchema(SCHEMA);
		await seedBlogData(SCHEMA);
	});

	afterAll(async () => {
		await dropBlogSchema(SCHEMA);
		await closeTestDb();
	});

	describe('Scenario 1: Basic streaming iteration', () => {
		it('should stream all rows one at a time', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			const results: unknown[] = [];
			for await (const row of orm
				.withSchema(SCHEMA)
				.select('authors')
				.stream()) {
				results.push(row);
			}

			// Blog seed has 2 authors
			expect(results).toHaveLength(2);
			expect(results[0]).toHaveProperty('name');
		});

		it('should yield correct data for each row', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			const names: string[] = [];
			for await (const row of orm
				.withSchema(SCHEMA)
				.select('authors')
				.columns(['name'])
				.stream()) {
				names.push((row as { name: string }).name);
			}

			expect(names).toContain('Alice Johnson');
			expect(names).toContain('Bob Smith');
		});
	});

	describe('Scenario 2: Streaming with chunkSize', () => {
		it('should accept chunkSize option', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			const results: unknown[] = [];
			for await (const row of orm
				.withSchema(SCHEMA)
				.select('posts')
				.stream({ chunkSize: 2 })) {
				results.push(row);
			}

			// Blog seed has 5 posts
			expect(results).toHaveLength(5);
		});
	});

	describe('Scenario 3: Early break releases connection', () => {
		it('should handle early break from iteration', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			const results: unknown[] = [];
			for await (const row of orm
				.withSchema(SCHEMA)
				.select('comments')
				.stream()) {
				results.push(row);
				if (results.length >= 3) {
					break; // Stop after 3 rows
				}
			}

			expect(results).toHaveLength(3);
		});

		it('should allow queries after early break', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			// First query with early break
			for await (const _row of orm
				.withSchema(SCHEMA)
				.select('posts')
				.stream()) {
				break; // Break immediately
			}

			// Second query should work fine
			const posts = await orm.withSchema(SCHEMA).select('posts').execute();
			expect(posts).toHaveLength(5);
		});
	});

	describe('Scenario 4: Streaming with onStart callback', () => {
		it('should invoke onStart before first row', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });
			const onStart = vi.fn();

			const iterator = orm
				.withSchema(SCHEMA)
				.select('authors')
				.stream({ onStart });

			// onStart should not be called yet
			expect(onStart).not.toHaveBeenCalled();

			// Consume first row
			const { value } = await iterator.next();

			// Now onStart should have been called
			expect(onStart).toHaveBeenCalledOnce();
			expect(value).toBeDefined();

			// Close the iterator to release the connection/cursor
			await iterator.return?.();
		});

		it('should pass dump to onStart with correct schema prefix', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });
			let receivedDump: Dump | undefined;

			for await (const _row of orm
				.withSchema(SCHEMA)
				.select('authors')
				.stream({
					onStart: (dump) => {
						receivedDump = dump;
					},
				})) {
				break; // Just need first iteration
			}

			expect(receivedDump).toBeDefined();
			expect(receivedDump!.sql).toContain(SCHEMA);
			expect(receivedDump!.plan).toBeDefined();
			expect(receivedDump!.params).toBeDefined();
		});
	});

	describe('Scenario 5: Multi-tenant streaming', () => {
		const TENANT_A = 'tenant_stream_a';
		const TENANT_B = 'tenant_stream_b';

		beforeAll(async () => {
			// Create two tenant schemas
			await dropBlogSchema(TENANT_A);
			await dropBlogSchema(TENANT_B);
			await createBlogSchema(TENANT_A);
			await createBlogSchema(TENANT_B);
			await seedBlogData(TENANT_A);
			await seedBlogData(TENANT_B);
		});

		afterAll(async () => {
			await dropBlogSchema(TENANT_A);
			await dropBlogSchema(TENANT_B);
		});

		it('should isolate streaming to tenant schema', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			// Stream from tenant A
			const tenantAResults: unknown[] = [];
			for await (const row of orm
				.withSchema(TENANT_A)
				.select('authors')
				.stream()) {
				tenantAResults.push(row);
			}

			// Stream from tenant B
			const tenantBResults: unknown[] = [];
			for await (const row of orm
				.withSchema(TENANT_B)
				.select('authors')
				.stream()) {
				tenantBResults.push(row);
			}

			// Both should have same count (same seed)
			expect(tenantAResults).toHaveLength(2);
			expect(tenantBResults).toHaveLength(2);
		});

		it('should include schema prefix in SQL', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });
			let sql = '';

			for await (const _row of orm
				.withSchema(TENANT_A)
				.select('authors')
				.stream({
					onStart: (dump) => {
						sql = dump.sql;
					},
				})) {
				break;
			}

			expect(sql).toContain(TENANT_A);
		});
	});

	describe('Scenario 6: Streaming with filters', () => {
		it('should stream only filtered rows', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			const publishedPosts: unknown[] = [];
			for await (const row of orm
				.withSchema(SCHEMA)
				.select('posts')
				.where(eq('published', true))
				.stream()) {
				publishedPosts.push(row);
			}

			// Blog seed has 3 published posts
			expect(publishedPosts).toHaveLength(3);
		});

		it('should pass filter params correctly', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });
			let params: readonly unknown[] = [];

			for await (const _row of orm
				.withSchema(SCHEMA)
				.select('posts')
				.where(eq('published', true))
				.stream({
					onStart: (dump) => {
						params = dump.params;
					},
				})) {
				break;
			}

			expect(params).toContain(true);
		});
	});

	describe('Scenario 7: Raw SQL streaming', () => {
		it('should stream raw SQL with parameters and chunkSize', async () => {
			const adapter = await getTestAdapter();
			const streamRaw = adapter.streamRaw?.bind(adapter);
			if (streamRaw === undefined)
				throw new Error('Expected raw streaming support');
			const rows: { name: string }[] = [];

			for await (const row of streamRaw<{ name: string }>(
				`SELECT name FROM "${SCHEMA}".authors WHERE name = $1 ORDER BY id`,
				['Alice Johnson'],
				{ chunkSize: 1 },
			)) {
				rows.push(row);
			}

			expect(rows).toEqual([{ name: 'Alice Johnson' }]);
		});

		it.each([
			{
				issue: 1436,
				sibling: false,
				scenario: 'after a nested cursor FETCH fails',
			},
			{
				issue: 1448,
				sibling: true,
				scenario: 'when a sibling cursor returns after recovery',
			},
		])(
			'preserves the parent transaction $scenario (#$issue)',
			async ({ issue, sibling }) => {
				const adapter = await getPgsqlAdapter();
				const observer = await (await getTestPool()).connect();
				const witness = `"${SCHEMA}"."cursor_recovery_${issue}"`;

				try {
					const failure = await adapter.transaction(async (parent) => {
						await parent.executeRaw(
							`CREATE TABLE ${witness} AS SELECT 42 AS value`,
						);
						const parentRows = parent.streamRaw?.<{ id: number }>(
							'SELECT id FROM generate_series(1, 3) AS s(id)',
							[],
							{ chunkSize: 1 },
						);
						if (parentRows === undefined)
							throw new Error('Expected raw streaming support');
						await expect(parentRows.next()).resolves.toEqual({
							done: false,
							value: { id: 1 },
						});
						const childFailure = await parent
							.transaction(async (child) => {
								const streamRaw = child.streamRaw?.bind(child);
								if (streamRaw === undefined)
									throw new Error('Expected raw streaming support');
								const other = sibling
									? streamRaw<{ id: number }>(
											'SELECT id FROM generate_series(1, 2) AS s(id)',
											[],
											{ chunkSize: 1 },
										)
									: undefined;
								if (other !== undefined) {
									await expect(other.next()).resolves.toEqual({
										done: false,
										value: { id: 1 },
									});
								}
								const rows = streamRaw<{ value: number }>(
									'SELECT 1 / (id - 2) AS value FROM generate_series(1, 2) AS s(id)',
									[],
									{ chunkSize: 1 },
								);
								await expect(rows.next()).resolves.toEqual({
									done: false,
									value: { value: -1 },
								});
								try {
									await rows.next();
								} finally {
									if (other !== undefined) {
										await expect(other.return?.()).resolves.toEqual({
											done: true,
											value: undefined,
										});
									}
								}
							})
							.catch((error: unknown) => error);

						await expect(
							parent.executeRaw('SELECT 1 AS alive'),
						).resolves.toEqual([{ alive: 1 }]);
						await expect(parentRows.next()).resolves.toEqual({
							done: false,
							value: { id: 2 },
						});
						await expect(parentRows.return?.()).resolves.toEqual({
							done: true,
							value: undefined,
						});
						await expect(
							parent.executeRaw('SELECT name FROM pg_cursors'),
						).resolves.toEqual([]);
						return childFailure;
					});

					expect(failure).toMatchObject({ code: '22012' });
					expect(
						(await observer.query(`SELECT value FROM ${witness}`)).rows,
					).toEqual([{ value: 42 }]);
				} finally {
					observer.release();
				}
			},
		);
	});

	describe('Scenario 8: Streaming transaction begin options', () => {
		it('repeatable read stream keeps a stable snapshot across FETCHes', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });
			const scoped = orm.withSchema(SCHEMA);
			const pool = await getTestPool();
			const s = sql.ref(SCHEMA);
			const marker = `Stream Snapshot ${Date.now()}`;
			let insertedId: number | undefined;
			let completed = false;
			const iterator = scoped
				.select('posts')
				.columns(['id', 'title'])
				.orderBy('id')
				.stream({
					chunkSize: 1,
					isolationLevel: 'repeatable read',
					readOnly: true,
				});

			try {
				const seenIds: number[] = [];
				const first = await iterator.next();
				expect(first.done).toBe(false);
				if (!first.done) {
					seenIds.push((first.value as { id: number }).id);
				}

				const inserted = await sql`
					INSERT INTO ${s}.posts (title, content, published, author_id)
					VALUES (${marker}, 'Concurrent stream commit', false, 1)
					RETURNING id
				`.execute(pool);
				insertedId = inserted.rows[0]?.id as number | undefined;
				expect(insertedId).toBeDefined();

				for await (const row of iterator) {
					seenIds.push((row as { id: number }).id);
				}
				completed = true;

				expect(seenIds).not.toContain(insertedId);
				const committed = await sql`
					SELECT count(*)::integer AS count_value
					FROM ${s}.posts
					WHERE id = ${insertedId}
				`.execute(pool);
				expect(committed.rows[0]?.count_value).toBe(1);
			} finally {
				if (!completed) {
					await iterator.return?.().catch(() => undefined);
				}
				if (insertedId !== undefined) {
					await sql`DELETE FROM ${s}.posts WHERE id = ${insertedId}`.execute(
						pool,
					);
				}
			}
		});

		it('lockTimeoutMs raises a typed timeout when a streamed row is locked', async () => {
			const pool = await getTestPool();
			const holder = await pool.connect();
			try {
				await holder.query('BEGIN');
				await holder.query(
					`SELECT * FROM "${SCHEMA}".posts WHERE id = 1 FOR UPDATE`,
				);

				const adapter = await getTestAdapter();
				const orm = createOrm({ model: blogModel, adapter });
				const error = await (async (): Promise<unknown> => {
					try {
						for await (const _row of orm
							.withSchema(SCHEMA)
							.select('posts')
							.where(eq('id', 1))
							.forUpdate()
							.stream({ lockTimeoutMs: 50 })) {
							// The DECLARE should time out before yielding.
						}
					} catch (caught) {
						return caught;
					}
					throw new Error('Expected stream lock timeout');
				})();

				expect(error).toBeInstanceOf(PgTransactionTimeoutError);
				expect((error as PgTransactionTimeoutError).timeout).toBe(
					'lock_timeout',
				);
			} finally {
				await holder.query('ROLLBACK').catch(() => undefined);
				holder.release();
			}
		});
	});

	describe('A stream with its own limits inside transaction() (#1852)', () => {
		const THREE = 'SELECT generate_series(1, 3) AS n';
		const LIMITS =
			"SELECT current_setting('statement_timeout') || ' ' || current_setting('lock_timeout') AS limits";
		type Raw = Awaited<ReturnType<typeof getPgsqlAdapter>>;
		const limits = async (tx: Raw) =>
			(await tx.executeRaw<{ limits: string }>(LIMITS))[0]?.limits;
		const collect = async (rows: AsyncIterable<unknown>) => {
			const seen: unknown[] = [];
			for await (const row of rows) seen.push(row);
			return seen;
		};

		it('limits only the stream, and leaves the transaction usable between rows', async () => {
			const adapter = await getPgsqlAdapter();
			const pool = await getTestPool();
			await pool.query(`CREATE TABLE "${SCHEMA}".seen (n integer)`);
			const inStream: unknown[] = [];
			const between: unknown[] = [];
			await adapter.transaction(
				async (scope) => {
					const tx = scope as Raw;
					for await (const row of tx.streamRaw<{ n: number; limits: string }>(
						`SELECT n, current_setting('statement_timeout') || ' ' || current_setting('lock_timeout') AS limits FROM generate_series(1, 2) n`,
						[],
						{ chunkSize: 1, statementTimeoutMs: 20_000, lockTimeoutMs: 7_000 },
					)) {
						inStream.push(row);
						between.push(await limits(tx));
						await tx.executeRaw(`INSERT INTO "${SCHEMA}".seen VALUES ($1)`, [
							row.n,
						]);
					}
					between.push(await limits(tx));
					for await (const _ of tx.streamRaw(THREE, [], {
						chunkSize: 1,
						lockTimeoutMs: 7_000,
					})) {
						await tx.executeRaw(`INSERT INTO "${SCHEMA}".seen VALUES (3)`);
						break;
					}
					between.push(await limits(tx));
				},
				{ statementTimeoutMs: 33_000 },
			);
			expect(inStream).toEqual([
				{ n: 1, limits: '20s 7s' },
				{ n: 2, limits: '20s 7s' },
			]);
			expect(between).toEqual(['33s 0', '33s 0', '33s 0', '33s 0']);
			const kept = await pool.query(
				`SELECT n FROM "${SCHEMA}".seen ORDER BY n`,
			);
			expect(kept.rows).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
		});

		it('keeps the limits of two streams and of a query at the same time apart', async () => {
			const adapter = await getPgsqlAdapter();
			const own = `SELECT current_setting('statement_timeout') AS own FROM generate_series(1, 3)`;
			const result = await adapter.transaction(async (scope) => {
				const tx = scope as Raw;
				const stream = (statementTimeoutMs: number) =>
					collect(tx.streamRaw(own, [], { chunkSize: 1, statementTimeoutMs }));
				const together = await Promise.all([
					stream(20_000),
					stream(9_000),
					limits(tx),
					limits(tx),
				]);
				return [...together, await limits(tx)];
			});
			const three = (value: string) => Array(3).fill({ own: value });
			expect(result).toEqual([three('20s'), three('9s'), '0 0', '0 0', '0 0']);
		});

		it('raises a typed timeout, which a nested transaction can recover from', async () => {
			const adapter = await getPgsqlAdapter();
			const slow = (scope: unknown) =>
				collect(
					(scope as Raw).streamRaw('SELECT pg_sleep(30)', [], {
						statementTimeoutMs: 50,
					}),
				);
			const error = await adapter.transaction(slow).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(PgTransactionTimeoutError);
			expect((error as PgTransactionTimeoutError).timeout).toBe(
				'statement_timeout',
			);
			const after = await adapter.transaction(async (scope) => {
				await expect(scope.transaction(slow)).rejects.toBeInstanceOf(
					PgTransactionTimeoutError,
				);
				return limits(scope as Raw);
			});
			expect(after).toBe('0 0');
		});

		it.each([
			['readOnly', { readOnly: true }],
			['readOnly', { readOnly: false }],
			['isolationLevel', { isolationLevel: 'serializable' as const }],
		])('refuses %s by its name: %o', async (name, options) => {
			const adapter = await getPgsqlAdapter();
			const error = await adapter
				.transaction((tx) => collect((tx as Raw).streamRaw(THREE, [], options)))
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(PgTransactionOptionsError);
			expect((error as Error).message).toBe(
				`The stream option ${name} applies to a whole transaction, and this stream runs inside transaction(). Set ${name} on the top-level transaction.`,
			);
		});
	});

	describe('Scenario 9: Empty result set', () => {
		it('should handle empty results gracefully', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			const results: unknown[] = [];
			// Filter that matches nothing
			for await (const row of orm
				.withSchema(SCHEMA)
				.select('authors')
				.where(eq('name', 'nonexistent_name_xyz'))
				.stream()) {
				results.push(row);
			}

			expect(results).toHaveLength(0);
		});

		it('should still invoke onStart for empty results', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });
			const onStart = vi.fn();

			for await (const _row of orm
				.withSchema(SCHEMA)
				.select('authors')
				.where(eq('name', 'nonexistent'))
				.stream({ onStart })) {
				// Should never enter this block
			}

			expect(onStart).toHaveBeenCalledOnce();
		});
	});

	describe('Scenario: Streaming preserves query builder chain', () => {
		it('should work with select fields', async () => {
			const adapter = await getTestAdapter();
			const orm = createOrm({ model: blogModel, adapter });

			const results: unknown[] = [];
			for await (const row of orm
				.withSchema(SCHEMA)
				.select('authors')
				.columns(['id', 'name'])
				.stream()) {
				results.push(row);
			}

			expect(results).toHaveLength(2);
			// Should have selected fields
			expect(results[0]).toHaveProperty('id');
			expect(results[0]).toHaveProperty('name');
		});
	});
});
