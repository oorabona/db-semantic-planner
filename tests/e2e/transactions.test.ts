/**
 * Transactions E2E Tests
 *
 * Tests transaction support: basic commit/rollback, nested, and schema-scoped.
 */

import {
	connectionParameters,
	createPgAdapter,
	PgAdapter,
	PgTransactionAbortedError,
	PgTransactionOptionsError,
	setTransactionParameters,
} from '@dbsp/adapter-pgsql';
import {
	createHookManager,
	createOrm,
	eq,
	literal,
	type OnErrorHook,
	type OrmInstance,
	schema,
} from '@dbsp/core';
import pg from 'pg';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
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

	describe('stages reported to onError', () => {
		const entries = schema({
			raw_statements: {
				id: { type: 'integer', primaryKey: true },
				title: 'string',
			},
			missing_entries: { id: { type: 'integer', primaryKey: true } },
		});
		const setup = async (hooks = createHookManager()) => {
			const errors: ErrorReceipt[] = [];
			const orm = createOrm({
				schema: entries,
				adapter: createPgAdapter(await getTestPool()),
				hooks: hooks.onError((ctx) => {
					errors.push(ctx);
					return undefined;
				}),
			}).withSchema(SCHEMA);
			return { orm, errors };
		};
		type ErrorReceipt = Parameters<OnErrorHook>[0];
		const stage = (ctx: ErrorReceipt) => [
			ctx.phase,
			ctx.sql,
			'inTransaction' in ctx ? ctx.inTransaction : 'absent',
		];
		const caught = (promise: Promise<unknown>) =>
			promise.then(
				() => undefined,
				(error: unknown) => error,
			);

		beforeEach(async () => {
			await (await getTestPool()).query(
				`TRUNCATE ${rawTable}; INSERT INTO ${rawTable} VALUES (1, 'kept')`,
			);
		});
		afterEach(async () => {
			await (await getTestPool()).query(`TRUNCATE ${rawTable}`);
		});

		it('reports a duplicate key as a failed execution, in and out of a transaction', async () => {
			const { orm, errors } = await setup();
			const insert = `INSERT INTO ${SCHEMA}.raw_statements (id, title) VALUES ($1, $2)`;
			const write = (target: Pick<typeof orm, 'insert'>) =>
				target
					.insert('raw_statements')
					.values({ id: 1, title: 'duplicate' })
					.execute();

			const outside = await caught(write(orm));
			let inside: unknown;
			await caught(
				orm.transaction(async (tx) => {
					inside = await caught(write(tx));
					throw inside;
				}),
			);

			expect(outside).toMatchObject({ code: '23505' });
			expect(inside).toMatchObject({ code: '23505' });
			expect(errors.map(stage)).toStrictEqual([
				['execute', insert, 'absent'],
				['execute', insert, true],
			]);
			expect(errors[0]?.error).toBe(outside);
			expect(errors[1]?.error).toBe(inside);
			expect(errors[0]).toMatchObject({ schemaName: SCHEMA });
		});

		it('reports an afterMutation hook that throws after a delete that was stored', async () => {
			const failure = new Error('after hook failed');
			const { orm, errors } = await setup(
				createHookManager().afterMutation(() => {
					throw failure;
				}),
			);

			await expect(
				orm.delete('raw_statements').where(eq('id', 1)).execute(),
			).rejects.toBe(failure);

			expect(errors.map(stage)).toStrictEqual([
				[
					'afterMutation',
					`DELETE FROM ${SCHEMA}.raw_statements WHERE raw_statements.id = $1`,
					'absent',
				],
			]);
			expect(errors[0]?.error).toBe(failure);
			const { rows } = await (await getTestPool()).query(
				`SELECT id FROM ${rawTable}`,
			);
			expect(rows).toEqual([]);
		});

		it('reports the server error of exists(), in and out of a transaction', async () => {
			const { orm, errors } = await setup();
			const outside = await caught(orm.select('missing_entries').exists());
			let inside: unknown;
			await caught(
				orm.transaction(async (tx) => {
					inside = await caught(tx.select('missing_entries').exists());
					throw inside;
				}),
			);
			const exists = `SELECT EXISTS (SELECT 1 FROM ${SCHEMA}.missing_entries LIMIT 1) AS "exists"`;
			expect(outside).toMatchObject({ code: '42P01' });
			expect(errors.map(stage)).toStrictEqual([
				['execute', exists, 'absent'],
				['execute', exists, true],
			]);
			expect(errors[0]?.error).toBe(outside);
			expect(errors[1]?.error).toBe(inside);
		});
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

	describe('setTransactionParameters', () => {
		let pool: pg.Pool;
		let submitted: { text: string; values: unknown }[];

		const setup = () =>
			createOrm({ schema: blogSchema, adapter: createPgAdapter(pool) });
		const settings = (text: string, values: unknown) => [{ text, values }];
		const three = {
			plan_cache_mode: 'force_custom_plan',
			work_mem: '8MB',
			'demo.setting': "it's",
		};
		const threeSent = {
			value: undefined,
			sent: settings(
				'SELECT pg_catalog.set_config($1, $2, true), pg_catalog.set_config($3, $4, true), pg_catalog.set_config($5, $6, true)',
				[
					'plan_cache_mode',
					'force_custom_plan',
					'work_mem',
					'8MB',
					'demo.setting',
					"it's",
				],
			),
		};
		/** What reaches PostgreSQL during `call` alone. */
		const trace = async (call: () => Promise<unknown>) => {
			submitted = [];
			const error = await call().then(
				(value) => ({ value }),
				(reason: unknown) => ({ reason }),
			);
			const sent = [...submitted];
			return { ...error, sent };
		};
		const show = async (tx: Pick<OrmInstance, 'sql'>, ...names: string[]) =>
			(
				await tx
					.sql<{ v: string }>(
						'SELECT pg_catalog.current_setting(n, true) AS v FROM pg_catalog.unnest($1::pg_catalog.text[]) WITH ORDINALITY AS s(n, i) ORDER BY i',
						[names],
					)
					.all()
			).map(({ v }) => v);

		beforeAll(() => {
			pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				max: 1,
				options: '-c plan_cache_mode=auto -c work_mem=4MB',
			});
			pool.on('connect', (client) => {
				const query = client.query.bind(client) as (
					...args: unknown[]
				) => unknown;
				client.query = ((...args: unknown[]) => {
					const [first, values] = args;
					submitted?.push(
						typeof first === 'string'
							? { text: first, values }
							: (first as { text: string; values: unknown }),
					);
					return query(...args);
				}) as typeof client.query;
			});
		});

		afterAll(async () => {
			await pool.end();
		});

		it('sets built-in and custom parameters until the transaction ends', async () => {
			const orm = setup();
			const pid = async (on: Pick<OrmInstance, 'sql'>) =>
				(await on.sql('SELECT pg_catalog.pg_backend_pid() AS pid').all())[0];
			const names = Object.keys(three);
			const before = await pid(orm);
			expect(before).toEqual({ pid: expect.any(Number) });
			expect((await show(orm, ...names)).slice(0, 2)).toEqual(['auto', '4MB']);
			await orm.transaction(async (tx) => {
				expect(
					await trace(() => setTransactionParameters(tx, three)),
				).toStrictEqual(threeSent);
				expect(await show(tx, ...names)).toEqual([
					'force_custom_plan',
					'8MB',
					"it's",
				]);
				expect(await pid(tx)).toEqual(before);
			});
			expect((await show(orm, ...names)).slice(0, 2)).toEqual(['auto', '4MB']);
			expect(await pid(orm)).toEqual(before);
		});

		it('accepts booleans and numbers, also in a nested transaction', async () => {
			const names = ['enable_seqscan', 'random_page_cost', 'work_mem'];
			await setup().transaction(async (tx) => {
				await setTransactionParameters(tx, {
					enable_seqscan: true,
					random_page_cost: 3,
					work_mem: '5MB',
				});
				expect(await show(tx, ...names)).toEqual(['on', '3', '5MB']);
				await tx.transaction((nested) =>
					setTransactionParameters(nested, {
						enable_seqscan: false,
						random_page_cost: 1.1,
						work_mem: 8192,
					}),
				);
				expect(await show(tx, ...names)).toEqual(['off', '1.1', '8MB']);

				await setTransactionParameters(tx, { statement_timeout: '7s' });
				await tx.transaction(
					async (nested) => {
						await setTransactionParameters(nested, { statement_timeout: '8s' });
						expect(await show(nested, 'statement_timeout')).toEqual(['8s']);
					},
					{ statementTimeoutMs: 9000 },
				);
				expect(await show(tx, 'statement_timeout')).toEqual(['7s']);
				await tx.transaction((nested) =>
					setTransactionParameters(nested, { statement_timeout: '8s' }),
				);
				expect(await show(tx, 'statement_timeout')).toEqual(['8s']);
			});
		});

		it('sends nothing without an own enumerable string key', async () => {
			const get = () => {
				throw new Error('an ignored entry was read');
			};
			const ignored = Object.create(
				Object.create(null, { transaction_timeout: { get, enumerable: true } }),
				{
					client_encoding: { get, enumerable: false },
					[Symbol('client_encoding')]: { get, enumerable: true },
				},
			) as Record<string, string>;
			await setup().transaction(async (tx) => {
				for (const parameters of [{}, ignored])
					expect(
						await trace(() => setTransactionParameters(tx, parameters)),
					).toStrictEqual({ value: undefined, sent: [] });
				ignored.work_mem = '8MB';
				expect(
					await trace(() => setTransactionParameters(tx, ignored)),
				).toStrictEqual({
					value: undefined,
					sent: settings('SELECT pg_catalog.set_config($1, $2, true)', [
						'work_mem',
						'8MB',
					]),
				});
			});
		});

		it('does not depend on search_path', async () => {
			const undo = new Error('undo the schema');
			await expect(
				setup().transaction(async (tx) => {
					for (const text of [
						'CREATE SCHEMA transaction_parameters_e2e',
						"CREATE DOMAIN transaction_parameters_e2e.text AS pg_catalog.text CHECK (VALUE <> '8MB')",
						'SET LOCAL search_path = transaction_parameters_e2e, pg_catalog',
					])
						await tx.sql(text).execute();
					expect(await show(tx, 'search_path')).toEqual([
						'transaction_parameters_e2e, pg_catalog',
					]);
					expect(
						await trace(() => setTransactionParameters(tx, three)),
					).toStrictEqual(threeSent);
					expect(await show(tx, ...Object.keys(three))).toEqual([
						'force_custom_plan',
						'8MB',
						"it's",
					]);
					throw undo;
				}),
			).rejects.toBe(undo);
		});

		it('keeps the string constants of dbsp when standard_conforming_strings is off', async () => {
			await setup()
				.withSchema(SCHEMA)
				.transaction(async (tx) => {
					await setTransactionParameters(tx, {
						standard_conforming_strings: false,
					});
					expect(await show(tx, 'standard_conforming_strings')).toEqual([
						'off',
					]);
					expect(
						await tx
							.select('posts')
							.columns([literal('a\\tb').as('constant')])
							.limit(1)
							.all(),
					).toEqual([{ constant: 'a\\tb' }]);
				});
		});

		it('refuses an instance outside a transaction before sending anything', async () => {
			const orm = setup();
			const refuse = async (instance: typeof orm) => {
				for (const parameters of [{ work_mem: '8MB' }, {}]) {
					const outcome = await trace(() =>
						setTransactionParameters(instance, parameters),
					);
					expect(outcome).toStrictEqual({
						reason: expect.any(PgTransactionOptionsError),
						sent: [],
					});
					expect(outcome).toHaveProperty(
						'reason.message',
						expect.stringContaining('orm.transaction()'),
					);
				}
			};
			await refuse(orm);
			await orm.withPinnedConnection(refuse);
		});

		it.each([
			['undefined', { 'demo.secret': undefined }],
			['null', { 'demo.secret': null }],
			['an object', { 'demo.secret': { token: 's3cret' } }],
			['client_encoding', { client_encoding: 'LATIN1' }],
			['client_encoding, working value', { client_encoding: 'UTF8' }],
			['CLIENT_ENCODING', { CLIENT_ENCODING: 'UTF8' }],
			['transaction_timeout', { transaction_timeout: '500ms' }],
			['TRANSACTION_TIMEOUT', { TRANSACTION_TIMEOUT: 0 }],
			[
				'idle_in_transaction_session_timeout',
				{ idle_in_transaction_session_timeout: 300 },
			],
			[
				'Idle_In_Transaction_Session_Timeout',
				{ Idle_In_Transaction_Session_Timeout: 0 },
			],
		])(
			'refuses %s after a valid entry before sending anything',
			async (_, refused) => {
				const [name = ''] = Object.keys(refused);
				const message = {
					'demo.secret':
						'setTransactionParameters() needs a string, number or boolean for "demo.secret".',
					client_encoding: `setTransactionParameters() cannot change "${name}": the driver always writes UTF-8.`,
					transaction_timeout: `setTransactionParameters() cannot change "${name}": use the transactionTimeoutMs option of the outermost orm.transaction(), so that dbsp handles its expiry.`,
					idle_in_transaction_session_timeout: `setTransactionParameters() cannot change "${name}": use the idleInTransactionTimeoutMs option of orm.transaction(), so that dbsp handles its expiry.`,
				}[name.toLowerCase()];
				await setup().transaction(async (tx) => {
					const outcome = await trace(() =>
						setTransactionParameters(tx, {
							work_mem: '8MB',
							...(refused as unknown as Record<string, string>),
						}),
					);
					expect(outcome).toStrictEqual({
						reason: expect.any(PgTransactionOptionsError),
						sent: [],
					});
					expect(outcome).toHaveProperty('reason.message', message);
				});
			},
		);

		it('passes on the error of an unknown name', async () => {
			let raised: unknown;
			let received: unknown;
			let later: unknown;
			await expect(
				setup().transaction(async (tx) => {
					const observed: Pick<OrmInstance, 'inTransaction' | 'sql'> = {
						inTransaction: tx.inTransaction === true,
						sql: ((text: string, values?: readonly unknown[]) => {
							const statement = tx.sql(text, values);
							return {
								execute: () =>
									statement.execute().catch((error: unknown) => {
										raised = error;
										throw error;
									}),
							};
						}) as OrmInstance['sql'],
					};
					await setTransactionParameters(observed, {
						enable_seqscn: 'off',
					}).catch((error: unknown) => {
						received = error;
					});
					later = await trace(() => tx.sql('SELECT 1').all());
				}),
			).rejects.toThrow();
			expect(raised).toMatchObject({ code: '42704' });
			expect(received).toBe(raised);
			expect(later).toStrictEqual({
				reason: expect.any(PgTransactionAbortedError),
				sent: [],
			});
		});

		it('sends a name holding SQL as data', async () => {
			const name = "work_mem', '1MB', true); SELECT 1; --";
			let outcome: unknown;
			await expect(
				setup().transaction(async (tx) => {
					outcome = await trace(() =>
						setTransactionParameters(tx, { [name]: '8MB' }),
					);
				}),
			).rejects.toThrow();
			expect(outcome).toStrictEqual({
				reason: expect.objectContaining({ code: '42704' }),
				sent: settings('SELECT pg_catalog.set_config($1, $2, true)', [
					name,
					'8MB',
				]),
			});
		});
	});

	describe('connectionParameters', () => {
		const open = async <T>(
			options: string,
			read: (pool: pg.Pool) => Promise<T>,
			max = 1,
		) => {
			const pool = new pg.Pool({
				connectionString: process.env.DATABASE_URL,
				max,
				options,
			});
			try {
				return await read(pool);
			} finally {
				await pool.end();
			}
		};
		const show = async (on: pg.Pool | pg.PoolClient, name: string) =>
			(
				await on.query<{ v: string }>(
					'SELECT pg_catalog.current_setting($1, true) AS v',
					[name],
				)
			).rows[0]?.v;

		it.each([
			'a b',
			'a\\b',
			'a\\ b',
			'x -c work_mem=77MB',
			' \t\n\v\f\r ',
			`'"`,
			'é\u00a0\u2003',
			'a=b',
			'',
			'\\',
		])(
			'gives the value %j back as it is, and keeps the other parameter',
			async (value) => {
				await open(
					connectionParameters({ work_mem: '5MB', 'demo.tenant': value }),
					async (pool) => {
						expect(await show(pool, 'demo.tenant')).toBe(value);
						expect(await show(pool, 'work_mem')).toBe('5MB');
					},
				);
			},
		);

		it('escapes a name, and takes only the own properties of the object', () => {
			expect(
				connectionParameters(
					Object.assign(Object.create({ work_mem: '77MB' }), {
						'demo.a b\\c': 'x',
					}),
				),
			).toBe('-c demo.a\\ b\\\\c=x');
		});

		it('accepts numbers, booleans, and a limit that ends a session', async () => {
			await open(
				connectionParameters({
					enable_seqscan: false,
					quote_all_identifiers: true,
					max_parallel_workers_per_gather: 0,
					random_page_cost: 1.1,
					idle_in_transaction_session_timeout: 5000,
				}),
				async (pool) => {
					expect(await show(pool, 'enable_seqscan')).toBe('off');
					expect(await show(pool, 'quote_all_identifiers')).toBe('on');
					expect(await show(pool, 'max_parallel_workers_per_gather')).toBe('0');
					expect(await show(pool, 'random_page_cost')).toBe('1.1');
					expect(await show(pool, 'idle_in_transaction_session_timeout')).toBe(
						'5s',
					);
				},
			);
			expect(connectionParameters({})).toBe('');
		});

		it('leaves transaction_timeout to PostgreSQL, which has it from version 17', async () => {
			const version = await open('', (pool) =>
				show(pool, 'server_version_num'),
			);
			const timeout = open(
				connectionParameters({ transaction_timeout: '7s' }),
				(pool) => show(pool, 'transaction_timeout'),
			);
			if (Number(version) >= 170000) expect(await timeout).toBe('7s');
			else await expect(timeout).rejects.toMatchObject({ code: '42704' });
		});

		it('comes back after a transaction that replaced it', async () => {
			await open(connectionParameters({ work_mem: '5MB' }), async (pool) => {
				const session = async () =>
					(await pool.query('SELECT pg_catalog.pg_backend_pid() AS pid')).rows;
				const before = await session();
				await createOrm({
					schema: blogSchema,
					adapter: createPgAdapter(pool),
				}).transaction(async (tx) => {
					await setTransactionParameters(tx, { work_mem: '6MB' });
					expect(await tx.sql('SHOW work_mem').all()).toEqual([
						{ work_mem: '6MB' },
					]);
				});
				expect(await show(pool, 'work_mem')).toBe('5MB');
				expect(await session()).toEqual(before);
			});
		});

		it('opens each connection with the role', async () => {
			await open(
				connectionParameters({ role: 'pg_read_all_data' }),
				async (pool) => {
					const first = await pool.connect();
					try {
						// The first connection is in use, so this opens a second one.
						for (const on of [first, pool])
							expect(
								(await on.query('SELECT current_user::text AS role')).rows,
							).toEqual([{ role: 'pg_read_all_data' }]);
						expect(pool.totalCount).toBe(2);
					} finally {
						first.release();
					}
				},
				2,
			);
		});

		it.each([
			['an unknown name', { enable_seqscn: 'off' }, '42704'],
			['a wrong value', { enable_seqscan: 'maybe' }, '22023'],
		])('leaves %s to PostgreSQL', async (_, parameters, code) => {
			await expect(
				open(
					connectionParameters(parameters as unknown as Record<string, string>),
					(pool) => pool.query('SELECT 1'),
				),
			).rejects.toMatchObject({ code });
		});

		it.each([
			[
				{ Client_Encoding: 'LATIN1' },
				'connectionParameters() cannot change "Client_Encoding": the driver always writes UTF-8.',
			],
			[
				{ client_encoding: 'UTF8' },
				'connectionParameters() cannot change "client_encoding": the driver always writes UTF-8.',
			],
			[
				{ 'work-mem': '6MB' },
				'connectionParameters() cannot set "work-mem": PostgreSQL has no parameter name with "=" or "-".',
			],
			[
				{ 'demo.x': null },
				'connectionParameters() needs a string, number or boolean for "demo.x".',
			],
			[
				{ 'demo.x': undefined },
				'connectionParameters() needs a string, number or boolean for "demo.x".',
			],
			[
				{ 'demo.x': { secret: 's3cret' } },
				'connectionParameters() needs a string, number or boolean for "demo.x".',
			],
			[
				{ 'demo.x=y': 'z' },
				'connectionParameters() cannot set "demo.x=y": PostgreSQL has no parameter name with "=" or "-".',
			],
			[
				{ 'client-encoding': 'LATIN1' },
				'connectionParameters() cannot set "client-encoding": PostgreSQL has no parameter name with "=" or "-".',
			],
			[
				{ 'demo.x': 'a\0work_mem\x0077MB' },
				'connectionParameters() cannot set "demo.x": PostgreSQL text has no NUL character.',
			],
			[
				{ 'demo.\0x': 'a' },
				'connectionParameters() cannot set "demo.\\u0000x": PostgreSQL text has no NUL character.',
			],
		])('refuses %j', (refused, message) => {
			const refuse = () =>
				connectionParameters({
					work_mem: '5MB',
					...(refused as unknown as Record<string, string>),
				});
			expect(refuse).toThrow(PgTransactionOptionsError);
			expect(refuse).toThrow(new PgTransactionOptionsError(message));
		});
	});
});
